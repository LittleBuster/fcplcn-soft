/**
 * @file main.cts
 * @brief Electron application lifecycle, firmware jobs, updates and IPC routing.
 */
'use strict';
import { errorMessage, portChangedMessage, PortSelectionError } from './errors.cjs';

import { app, BrowserWindow, Menu, clipboard, dialog, ipcMain, net, screen } from 'electron';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { FirmwareService } from './firmware.cjs';
import { readBinary } from './binary.cjs';
import { SerialService } from './serial.cjs';
import { checkProject, bundledProject } from './project.cjs';
import type {
  Action,
  BinaryInfo,
  FirmwareImage,
  Info,
  PortInfo,
  Progress,
  UpdateProgress,
  Operation,
  Result,
  RunOptions,
  SerialState,
  UpdateInfo,
  UpdateResult,
  Ending,
} from './contracts.cjs';
import type { UpdateApi, Update } from './update-release.cjs';
const {
  findUpdate,
  downloadUpdate,
  createElectronFetch,
}: UpdateApi = require('./update-release.cjs');
import { prepareUpdateInstall } from './update-install.cjs';

type UpdateRequest = {
  controller: AbortController;
  installing: boolean;
  promise?: Promise<UpdateResult>;
};
type Events = {
  output: string;
  progress: Progress;
  'update-progress': UpdateProgress;
  operation: Operation;
  'serial-data': string;
  'serial-state': SerialState;
  flashed: { port: string; monitorBaud: number };
};
let window: BrowserWindow | undefined;
let firmware: FirmwareService;
let activeRun: Promise<Result> | undefined;
let currentRequest: { action: Action; controller: AbortController } | undefined;
let selectingSource = false;
let selectedBinary: { file: string; sha256: BinaryInfo['sha256'] } | undefined;
let reconnecting = false;
let closeDialog = false;
let releasingPort = false;
let availableUpdate: Update | null;
let checkingUpdate: Promise<UpdateInfo> | undefined;
let updateOperation: UpdateRequest | undefined;
let quittingForUpdate = false;
let rendererReady = false;
let windowShown = false;
let startupAcknowledged = false;
let installError = process.env.FCPLCN_UPDATE_ERROR?.slice(0, 1000);
delete process.env.FCPLCN_UPDATE_ERROR;
const updateReadyPath = process.env.FCPLCN_UPDATE_RELAUNCH_READY;
delete process.env.FCPLCN_UPDATE_RELAUNCH_READY;
const repository = path.resolve(__dirname, '../../..');
const updateFetch = createElectronFetch(net);

/** @brief Send a typed event to the live application window. */
function emit<K extends keyof Events>(channel: K, value: Events[K]) {
  if (window && !window.isDestroyed()) window.webContents.send(`flasher:${channel}`, value);
}

const serial = new SerialService({
  inputFile: path.join(app.getPath('userData'), 'unfinished-input.json'),
  onData: (data) => emit('serial-data', data),
  onState: (state) => emit('serial-state', state),
});

/** @brief Locate the project preferences in the current Electron user profile. */
function preferencesFile() {
  return path.join(app.getPath('userData'), 'source.json');
}

/** @brief Report firmware capabilities together with product identity and host platform. */
async function info(service: FirmwareService): Promise<Info> {
  const state = await service.info();
  const product = JSON.parse(
    await fs.readFile(path.join(state.source, 'config/product.json'), 'utf8'),
  );
  if (
    ![product?.name, product?.fullName, product?.id].every(
      (field) => typeof field === 'string' && field.trim(),
    )
  )
    throw new Error('В исходниках некорректно заполнен config/product.json.');
  if (
    !state.profiles.length ||
    state.profiles.some(({ name }) => typeof name !== 'string' || !name.trim())
  )
    throw new Error('В исходниках не задан корректный список профилей плат.');
  return { ...state, product, platform: process.platform };
}

/** @brief Prepare a candidate without switching the active project. */
function createProject(source: string) {
  return new FirmwareService({
    sourceDir: source,
    verifyPort,
    onOutput: (data) => emit('output', data),
    onProgress: (progress) => emit('progress', progress),
  });
}

/** @brief Replace the saved source only after a complete write in the same directory. */
async function saveProject(source: string) {
  const destination = preferencesFile();
  await fs.mkdir(path.dirname(destination), { recursive: true });
  const temporary = `${destination}.${randomUUID()}.tmp`;
  try {
    await fs.writeFile(temporary, JSON.stringify({ source }), { flag: 'wx', mode: 0o600 });
    await fs.rename(temporary, destination);
  } catch (error) {
    await fs.rm(temporary, { force: true }).catch(() => {});
    throw error;
  }
}

/** @brief Choose the saved, bundled or development project during startup. */
async function initialProject() {
  try {
    const saved = JSON.parse(await fs.readFile(preferencesFile(), 'utf8'));
    if (typeof saved.source === 'string') return await checkProject(saved.source);
  } catch {
    // A moved checkout can be selected again. Bundled sources are always available.
  }
  return app.isPackaged ? bundledProject(process.resourcesPath) : checkProject(repository);
}

/** @brief Reject conflicting operations before changing project or monitor ownership. */
function requireIdle() {
  if (!window) throw new Error('Приложение закрывается.');
  if (updateOperation) throw new Error('Дождитесь окончания обновления приложения.');
  if (activeRun || selectingSource) throw new Error('Дождитесь окончания текущей операции.');
}

/** @brief Expose release status without handing internal download metadata to the renderer. */
function updateInfo(error?: string): UpdateInfo {
  const result = {
    currentVersion: app.getVersion(),
    available: Boolean(availableUpdate),
    ...(availableUpdate
      ? {
          version: availableUpdate.version,
          size: availableUpdate.asset.size,
          releaseUrl: availableUpdate.releaseUrl,
        }
      : {}),
    ...(error ? { error } : {}),
    ...(installError ? { installError } : {}),
  };
  installError = undefined;
  return result;
}

/** @brief Check for a newer native package and retain its verified release metadata. */
async function checkUpdate() {
  if (!app.isPackaged || updateOperation) return updateInfo();
  if (checkingUpdate) return checkingUpdate;
  checkingUpdate = (async () => {
    try {
      availableUpdate = await findUpdate({
        currentVersion: app.getVersion(),
        fetchImpl: updateFetch,
      });
      return updateInfo();
    } catch (error) {
      // An unavailable release feed must not prevent local firmware operations.
      return updateInfo(`Не удалось проверить обновления: ${errorMessage(error)}`);
    } finally {
      checkingUpdate = undefined;
    }
  })();
  return checkingUpdate;
}

/** @brief Download and prepare an update, then transfer control to its installer. */
async function startUpdate(): Promise<UpdateResult> {
  requireIdle();
  if (!app.isPackaged || !availableUpdate)
    return { ok: false, error: 'Доступное обновление не найдено.' };
  const update = availableUpdate;
  const request: UpdateRequest = { controller: new AbortController(), installing: false };
  updateOperation = request;
  request.promise = (async () => {
    let workDirectory;
    let plan;
    try {
      workDirectory = await fs.mkdtemp(path.join(app.getPath('temp'), 'fcplcn-update-'));
      let lastProgress = 0;
      const file = await downloadUpdate(update, {
        directory: workDirectory,
        signal: request.controller.signal,
        fetchImpl: updateFetch,
        onProgress: (progress) => {
          const now = Date.now();
          if (
            progress.phase !== 'download' ||
            progress.received === progress.total ||
            now - lastProgress >= 100
          ) {
            lastProgress = now;
            emit('update-progress', progress);
          }
        },
      });
      request.controller.signal.throwIfAborted();
      request.installing = true;
      emit('update-progress', { phase: 'install', detail: 'Подготовка приложения к обновлению…' });
      plan = await prepareUpdateInstall({ file, version: update.version, workDirectory });
      serial.cancelReconnect();
      await serial.close();
      emit('update-progress', { phase: 'install', detail: 'Перезапуск приложения…' });
      await plan.launch();
      // The detached installer now owns the staged files, and waits for this process.
      quittingForUpdate = true;
      app.quit();
      return { ok: true };
    } catch (error) {
      return request.controller.signal.aborted
        ? { ok: false, cancelled: true, error: 'Обновление отменено.' }
        : { ok: false, error: errorMessage(error) };
    } finally {
      if (!quittingForUpdate) {
        await plan?.cleanup().catch((error) => console.error(errorMessage(error)));
        if (workDirectory)
          await fs
            .rm(workDirectory, { recursive: true, force: true })
            .catch((error) => console.error(errorMessage(error)));
      }
      updateOperation = undefined;
    }
  })();
  return request.promise;
}

/** @brief Abort a pending transfer while cancellation is still possible. */
function cancelUpdate() {
  const request = updateOperation;
  if (request && !request.installing) request.controller.abort();
  return request?.promise;
}

/** @brief Confirm the replacement application has loaded so the installer can finish. */
async function acknowledgeUpdateStartup() {
  if (
    !windowShown ||
    !rendererReady ||
    startupAcknowledged ||
    !app.isPackaged ||
    !updateReadyPath ||
    path.basename(updateReadyPath) !== 'relaunch-ready'
  )
    return;
  startupAcknowledged = true;
  try {
    const [temporary, directory] = await Promise.all([
      fs.realpath(app.getPath('temp')),
      fs.realpath(path.dirname(updateReadyPath)),
    ]);
    // The update helper may only request a new marker in its private directory.
    if (
      path.dirname(directory) !== temporary ||
      !path.basename(directory).startsWith('fcplcn-update-')
    )
      return;
    await fs.writeFile(path.join(directory, 'relaunch-ready'), 'ready\n', {
      flag: 'wx',
      mode: 0o600,
    });
  } catch (error) {
    console.error(`FCPLCn: не удалось подтвердить запуск после обновления: ${errorMessage(error)}`);
  }
}

/** @brief Check a renderer-provided baud rate before passing it to a device helper. */
function baudRate(value: unknown) {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1200 || value > 2000000)
    throw new Error('Некорректная скорость последовательного порта.');
  return value;
}

/** @brief Bind a selection to its USB metadata, ignoring display labels and driver ordering. */
function portIdentity({ path, serialNumber, vendorId, productId, locationId, pnpId }: PortInfo) {
  return JSON.stringify({
    path,
    serialNumber: serialNumber || undefined,
    vendorId: vendorId || undefined,
    productId: productId || undefined,
    locationId: locationId || undefined,
    pnpId: pnpId || undefined,
  });
}

/** @brief Require a unique match for the selected device before opening the monitor or writer. */
async function verifyPort(path: string | undefined, identity: string | undefined) {
  const matches = (await serial.list(currentRequest?.controller.signal)).filter(
    (entry) => entry.path === path,
  );
  if (!matches.length)
    throw new PortSelectionError(
      'Выбранный порт недоступен. Подключите контроллер и обновите список.',
    );
  if (matches.length !== 1 || portIdentity(matches[0]) !== identity)
    throw new PortSelectionError(portChangedMessage);
  return matches[0];
}

/** @brief Coordinate serial handoff, firmware execution and monitor reconnection. */
async function runOperation(action: Action, options: RunOptions & { binary?: FirmwareImage } = {}) {
  requireIdle();
  if (!['tools', 'build', 'flash', 'clean'].includes(action))
    throw new Error('Неизвестная операция.');
  if (options === null || typeof options !== 'object') throw new Error('Некорректные параметры.');
  // Only the main process can supply bytes and flash addresses to FirmwareService.
  if (
    'binary' in options ||
    ('binaryId' in options && (action !== 'flash' || 'profile' in options))
  )
    throw new Error('Некорректный источник прошивки.');
  const request = { action, controller: new AbortController() };
  currentRequest = request;
  const run = async (): Promise<Result> => {
    emit('operation', { action, running: true });
    let port;
    let monitorBaud;
    try {
      if (action === 'flash') {
        monitorBaud = baudRate(options.monitorBaud ?? 115200);
        baudRate(options.baud);
        if ('binaryId' in options) {
          try {
            if (!selectedBinary || options.binaryId !== selectedBinary.sha256)
              throw new Error('Выберите файл прошивки заново.');
            const binary = await readBinary(selectedBinary.file);
            if (binary.sha256 !== selectedBinary.sha256)
              throw new Error('Файл прошивки изменился. Выберите его заново.');
            options = {
              binary,
              port: options.port,
              portIdentity: options.portIdentity,
              baud: options.baud,
              monitorBaud,
            };
          } catch (error) {
            selectedBinary = undefined;
            return { ok: false, code: 1, binaryInvalid: true, error: errorMessage(error) };
          }
        } else await firmware.verifyBundle(options);
        port = await verifyPort(options.port, options.portIdentity);
        if (request.controller.signal.aborted)
          return { ok: false, code: 130, error: 'Операция прервана.' };
        if (options.binary)
          emit('progress', { action: 'flash', label: 'Освобождение USB-порта', percent: 0 });
        emit('output', '\nОстанавливаю монитор и освобождаю USB-порт…\n');
        serial.cancelReconnect();
        try {
          await serial.close();
        } catch (error) {
          throw new Error(`Не удалось освободить USB-порт: ${errorMessage(error)}`);
        }
        emit('output', 'USB-порт освобождён.\n');
      }
      if (request.controller.signal.aborted)
        return { ok: false, code: 130, error: 'Операция прервана.' };
      const result = await firmware.execute(action, options);
      if (
        action === 'flash' &&
        port &&
        monitorBaud &&
        result.ok &&
        !request.controller.signal.aborted
      ) {
        reconnecting = true;
        emit('flashed', { port: port.path, monitorBaud });
        try {
          await serial.reconnect(port, monitorBaud);
        } catch (error) {
          emit('output', `\nМонитор порта: ${errorMessage(error)}\n`);
          return { ...result, monitorError: errorMessage(error) };
        } finally {
          reconnecting = false;
        }
      }
      return result;
    } catch (error) {
      if (request.controller.signal.aborted)
        return { ok: false, code: 130, error: 'Операция прервана.' };
      emit('output', `\n${errorMessage(error)}\n`);
      return {
        ok: false,
        code: 1,
        error: errorMessage(error),
        ...(error instanceof PortSelectionError ? { portInvalid: true } : {}),
      };
    } finally {
      emit('operation', { action, running: false });
    }
  };
  activeRun = run();
  try {
    return await activeRun;
  } finally {
    activeRun = undefined;
    currentRequest = undefined;
  }
}

/** @brief Forward cancellation to the currently active firmware operation. */
function stopOperation() {
  if (currentRequest?.action === 'clean') return firmware.stop();
  currentRequest?.controller.abort();
  serial.cancelReconnect();
  return firmware.stop();
}

/** @brief Register an IPC handler restricted to the application main frame. */
function handle<T extends unknown[]>(name: string, handler: (...args: T) => unknown) {
  ipcMain.handle(`flasher:${name}`, (event, ...args) => {
    if (
      !window ||
      event.sender !== window.webContents ||
      event.senderFrame !== window.webContents.mainFrame
    )
      throw new Error('Недоступный источник запроса.');
    return handler(...(args as T));
  });
}

/** @brief Route the preload API to project, serial and update services. */
function registerHandlers() {
  handle('info', () => info(firmware));
  handle('ports', async () =>
    (await serial.list()).map((port) => ({ ...port, identity: portIdentity(port) })),
  );
  handle('binary', async () => {
    requireIdle();
    selectingSource = true;
    try {
      const result = await dialog.showOpenDialog(window!, {
        title: 'Выберите прошивку FCPLCn',
        properties: ['openFile'],
        filters: [{ name: 'Прошивка FCPLCn', extensions: ['bin'] }],
      });
      if (result.canceled) return null;
      selectedBinary = undefined;
      const file = result.filePaths[0];
      const { name, size, kind, version, sha256 } = await readBinary(file);
      selectedBinary = { file, sha256 };
      return { name, size, kind, version, sha256 };
    } finally {
      selectingSource = false;
    }
  });
  handle('source', async () => {
    requireIdle();
    selectingSource = true;
    try {
      const result = await dialog.showOpenDialog(window!, {
        title: 'Выберите каталог исходников FCPLCn',
        properties: ['openDirectory'],
      });
      if (result.canceled) return null;
      const source = await checkProject(result.filePaths[0]);
      const candidate = createProject(source);
      const details = await info(candidate);
      await saveProject(source);
      firmware = candidate;
      return details;
    } finally {
      selectingSource = false;
    }
  });
  handle('run', runOperation);
  handle('stop', stopOperation);
  handle('update-check', checkUpdate);
  handle('update-start', startUpdate);
  handle('update-cancel', async () => {
    await cancelUpdate();
  });
  handle('renderer-ready', () => {
    rendererReady = true;
    return acknowledgeUpdateStartup();
  });
  handle('serial-open', async (port: string, baud: number, identity: string) => {
    requireIdle();
    return serial.open(port, baudRate(baud), async () => {
      const device = await verifyPort(port, identity);
      requireIdle();
      return device;
    });
  });
  handle('serial-close', () => {
    if (updateOperation) throw new Error('Дождитесь окончания обновления приложения.');
    if (activeRun && !reconnecting) throw new Error('Завершите текущую операцию.');
    serial.cancelReconnect();
    return serial.close();
  });
  handle('serial-send', (text: string, ending: Ending, sessionId: number) => {
    if (updateOperation)
      throw new Error('Монитор порта недоступен во время обновления приложения.');
    if (currentRequest?.action === 'flash')
      throw new Error('Монитор порта недоступен во время записи прошивки.');
    if (
      typeof text !== 'string' ||
      Buffer.byteLength(text) > 65536 ||
      !['none', 'lf', 'cr', 'crlf'].includes(ending)
    )
      throw new Error('Некорректная команда терминала.');
    if (!Number.isSafeInteger(sessionId)) throw new Error('Последовательный порт не подключён.');
    return serial.send(text, ending, sessionId);
  });
  handle('copy', (text: string) => {
    if (typeof text !== 'string' || text.length > 2000000)
      throw new Error('Слишком большой журнал.');
    clipboard.writeText(text);
  });
}

/** @brief Create the isolated renderer and constrain its native frame to the work area. */
function createWindow() {
  rendererReady = false;
  windowShown = false;
  const { workArea } = screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
  const frame = (window = new BrowserWindow({
    x: workArea.x,
    y: workArea.y,
    width: Math.min(994, workArea.width),
    height: Math.min(840, workArea.height),
    useContentSize: process.platform === 'win32',
    minWidth: Math.min(700, workArea.width),
    minHeight: Math.min(620, workArea.height),
    backgroundColor: '#101216',
    show: false,
    title: 'FCPLCn Flasher',
    icon: path.join(__dirname, '../../renderer/assets/icon.png'),
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  }));
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  window.webContents.on('will-navigate', (event) => event.preventDefault());
  window.once('ready-to-show', () => {
    // Measure the native frame in the same DIP coordinates as the usable display.
    const bounds = frame.getBounds();
    const width = Math.min(bounds.width, workArea.width);
    const height = Math.min(bounds.height, workArea.height);
    frame.setBounds({
      x: workArea.x + Math.round((workArea.width - width) / 2),
      y: workArea.y + Math.round((workArea.height - height) / 2),
      width,
      height,
    });
    frame.show();
    windowShown = true;
    void acknowledgeUpdateStartup();
  });
  window.on('close', (event) => {
    if (quittingForUpdate) return;
    if (updateOperation) {
      event.preventDefault();
      void Promise.resolve(cancelUpdate()).finally(() => {
        if (!quittingForUpdate) window?.close();
      });
      return;
    }
    if (!activeRun) return;
    event.preventDefault();
    if (closeDialog) return;
    closeDialog = true;
    const cleaning = currentRequest?.action === 'clean';
    void dialog
      .showMessageBox(frame, {
        type: 'warning',
        message: 'Операция ещё выполняется',
        detail: cleaning
          ? 'Очистка каталога сборки ещё выполняется. Дождитесь её завершения.'
          : 'Прерывание записи может потребовать повторной прошивки контроллера.',
        buttons: ['Продолжить работу', cleaning ? 'Закрыть после очистки' : 'Прервать и закрыть'],
        defaultId: 0,
        cancelId: 0,
      })
      .then(async ({ response }) => {
        if (response !== 1) return;
        if (!cleaning) await stopOperation();
        await activeRun;
        window?.close();
      })
      .finally(() => {
        closeDialog = false;
      });
  });
  window.on('closed', () => {
    window = undefined;
    if (quittingForUpdate) return; // The installer already released the monitor.
    releasingPort = true;
    serial.cancelReconnect();
    void serial
      .close()
      .catch((error) => console.error(errorMessage(error)))
      .finally(() => {
        releasingPort = false;
        app.quit();
      });
  });
  void window.loadFile(path.join(__dirname, '../../renderer/index.html'));
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (window?.isMinimized()) window.restore();
    window?.focus();
  });
  app.on('before-quit', (event) => {
    if (updateOperation && !quittingForUpdate) {
      event.preventDefault();
      void Promise.resolve(cancelUpdate()).finally(() => {
        if (!quittingForUpdate) app.quit();
      });
    }
  });
  app
    .whenReady()
    .then(async () => {
      // Windows renders the native application menu inside the window, reducing
      // the space available for the firmware controls and console.
      Menu.setApplicationMenu(
        process.platform === 'win32'
          ? null
          : Menu.buildFromTemplate(
              process.platform === 'darwin'
                ? [{ role: 'appMenu' }, { role: 'editMenu' }, { role: 'windowMenu' }]
                : [{ role: 'editMenu' }, { role: 'windowMenu' }],
            ),
      );
      firmware = createProject(await initialProject());
      registerHandlers();
      createWindow();
    })
    .catch((error) => {
      dialog.showErrorBox('FCPLCn Flasher', errorMessage(error));
      app.quit();
    });
  // Cmd+Q can reach will-quit before the asynchronous serial close completes.
  app.on('will-quit', (event) => {
    if (releasingPort) event.preventDefault();
  });
}
