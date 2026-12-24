'use strict';

const { app, BrowserWindow, Menu, clipboard, dialog, ipcMain, net, screen } = require('electron');
const fs = require('node:fs/promises');
const path = require('node:path');
const { FirmwareService } = require('./firmware.cjs');
const { readBinary } = require('./binary.cjs');
const { SerialService } = require('./serial.cjs');
const { checkProject, bundledProject } = require('./project.cjs');
const { findUpdate, downloadUpdate, createElectronFetch } = require('./update-release.cjs');
const { prepareUpdateInstall } = require('./update-install.cjs');

let window;
let firmware;
let activeRun;
let currentRequest;
let selectingSource = false;
let selectedBinary;
let reconnecting = false;
let closeDialog = false;
let releasingPort = false;
let availableUpdate;
let checkingUpdate;
let updateOperation;
let quittingForUpdate = false;
let rendererReady = false;
let windowShown = false;
let startupAcknowledged = false;
let installError = process.env.FCPLCN_UPDATE_ERROR?.slice(0, 1000);
delete process.env.FCPLCN_UPDATE_ERROR;
const updateReadyPath = process.env.FCPLCN_UPDATE_RELAUNCH_READY;
delete process.env.FCPLCN_UPDATE_RELAUNCH_READY;
const repository = path.resolve(__dirname, '../..');
const updateFetch = createElectronFetch(net);

function emit(channel, value) {
  if (window && !window.isDestroyed()) window.webContents.send(`flasher:${channel}`, value);
}

const serial = new SerialService({
  onData: (data) => emit('serial-data', data),
  onState: (state) => emit('serial-state', state),
});

function preferencesFile() {
  return path.join(app.getPath('userData'), 'source.json');
}

async function info() {
  const state = await firmware.info();
  const product = JSON.parse(await fs.readFile(path.join(state.source, 'config/product.json'), 'utf8'));
  return { ...state, product, platform: process.platform };
}

async function useProject(source) {
  firmware = new FirmwareService({
    sourceDir: source,
    onOutput: (data) => emit('output', data),
    onProgress: (progress) => emit('progress', progress),
  });
}

async function initialProject() {
  try {
    const saved = JSON.parse(await fs.readFile(preferencesFile(), 'utf8'));
    if (typeof saved.source === 'string') return await checkProject(saved.source);
  } catch {
    // A moved checkout can be selected again. Bundled sources are always available.
  }
  return app.isPackaged ? bundledProject(process.resourcesPath) : checkProject(repository);
}

function requireIdle() {
  if (!window) throw new Error('Приложение закрывается.');
  if (updateOperation) throw new Error('Дождитесь окончания обновления приложения.');
  if (activeRun || selectingSource) throw new Error('Дождитесь окончания текущей операции.');
}

function updateInfo(error) {
  const result = {
    currentVersion: app.getVersion(),
    available: Boolean(availableUpdate),
    ...(availableUpdate ? {
      version: availableUpdate.version,
      size: availableUpdate.asset.size,
      releaseUrl: availableUpdate.releaseUrl,
    } : {}),
    ...(error ? { error } : {}),
    ...(installError ? { installError } : {}),
  };
  installError = undefined;
  return result;
}

async function checkUpdate() {
  if (!app.isPackaged || updateOperation) return updateInfo();
  if (checkingUpdate) return checkingUpdate;
  checkingUpdate = (async () => {
    try {
      availableUpdate = await findUpdate({ currentVersion: app.getVersion(), fetchImpl: updateFetch });
      return updateInfo();
    } catch (error) {
      // An unavailable release feed must not prevent local firmware operations.
      return updateInfo(`Не удалось проверить обновления: ${error.message}`);
    } finally {
      checkingUpdate = undefined;
    }
  })();
  return checkingUpdate;
}

async function startUpdate() {
  requireIdle();
  if (!app.isPackaged || !availableUpdate) return { ok: false, error: 'Доступное обновление не найдено.' };
  const update = availableUpdate;
  const request = { controller: new AbortController(), installing: false, promise: null };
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
          if (progress.phase !== 'download' || progress.received === progress.total || now - lastProgress >= 100) {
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
        : { ok: false, error: error.message };
    } finally {
      if (!quittingForUpdate) {
        await plan?.cleanup().catch((error) => console.error(error.message));
        if (workDirectory) await fs.rm(workDirectory, { recursive: true, force: true }).catch((error) => console.error(error.message));
      }
      updateOperation = undefined;
    }
  })();
  return request.promise;
}

function cancelUpdate() {
  const request = updateOperation;
  if (request && !request.installing) request.controller.abort();
  return request?.promise;
}

async function acknowledgeUpdateStartup() {
  if (!windowShown || !rendererReady || startupAcknowledged || !app.isPackaged ||
      !updateReadyPath || path.basename(updateReadyPath) !== 'relaunch-ready') return;
  startupAcknowledged = true;
  try {
    const [temporary, directory] = await Promise.all([
      fs.realpath(app.getPath('temp')),
      fs.realpath(path.dirname(updateReadyPath)),
    ]);
    // The update helper may only request a new marker in its private directory.
    if (path.dirname(directory) !== temporary || !path.basename(directory).startsWith('fcplcn-update-')) return;
    await fs.writeFile(path.join(directory, 'relaunch-ready'), 'ready\n', { flag: 'wx', mode: 0o600 });
  } catch (error) {
    console.error(`FCPLCn: не удалось подтвердить запуск после обновления: ${error.message}`);
  }
}

function baudRate(value) {
  if (!Number.isInteger(value) || value < 1200 || value > 2000000)
    throw new Error('Некорректная скорость последовательного порта.');
  return value;
}

async function runOperation(action, options = {}) {
  requireIdle();
  if (!['tools', 'build', 'flash', 'clean'].includes(action)) throw new Error('Неизвестная операция.');
  if (options === null || typeof options !== 'object') throw new Error('Некорректные параметры.');
  // Only the main process can supply bytes and flash addresses to FirmwareService.
  if ('binary' in options || ('binaryId' in options && (action !== 'flash' || 'profile' in options)))
    throw new Error('Некорректный источник прошивки.');
  const request = { action, cancelled: false };
  currentRequest = request;
  const run = async () => {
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
            options = { binary, port: options.port, baud: options.baud, monitorBaud };
          } catch (error) {
            selectedBinary = undefined;
            return { ok: false, code: 1, binaryInvalid: true, error: error.message };
          }
        }
        port = (await serial.list()).find((entry) => entry.path === options.port);
        if (!port) throw new Error('Выбранный порт недоступен. Подключите контроллер и обновите список.');
        if (request.cancelled) return { ok: false, code: 130, error: 'Операция прервана.' };
        if (options.binary) emit('progress', { action: 'flash', label: 'Освобождение USB-порта', percent: 0 });
        emit('output', '\nОстанавливаю монитор и освобождаю USB-порт…\n');
        serial.cancelReconnect();
        try {
          await serial.close();
        } catch (error) {
          throw new Error(`Не удалось освободить USB-порт: ${error.message}`);
        }
        emit('output', 'USB-порт освобождён.\n');
      }
      if (request.cancelled) return { ok: false, code: 130, error: 'Операция прервана.' };
      const result = await firmware.execute(action, options);
      if (action === 'flash' && result.ok && !request.cancelled) {
        reconnecting = true;
        emit('flashed', { port: port.path, monitorBaud });
        try {
          await serial.reconnect(port, monitorBaud);
        } catch (error) {
          emit('output', `\nМонитор порта: ${error.message}\n`);
          return { ...result, monitorError: error.message };
        } finally {
          reconnecting = false;
        }
      }
      return result;
    } catch (error) {
      emit('output', `\n${error.message}\n`);
      return { ok: false, code: 1, error: error.message };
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

function stopOperation() {
  if (currentRequest?.action === 'clean') return firmware.stop();
  if (currentRequest) currentRequest.cancelled = true;
  serial.cancelReconnect();
  return firmware.stop();
}

function handle(name, handler) {
  ipcMain.handle(`flasher:${name}`, (event, ...args) => {
    if (!window || event.sender !== window.webContents || event.senderFrame !== window.webContents.mainFrame)
      throw new Error('Недоступный источник запроса.');
    return handler(...args);
  });
}

function registerHandlers() {
  handle('info', info);
  handle('ports', () => serial.list());
  handle('binary', async () => {
    requireIdle();
    selectingSource = true;
    try {
      const result = await dialog.showOpenDialog(window, {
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
      const result = await dialog.showOpenDialog(window, {
        title: 'Выберите каталог исходников FCPLCn',
        properties: ['openDirectory'],
      });
      if (result.canceled) return null;
      const source = await checkProject(result.filePaths[0]);
      await useProject(source);
      await fs.mkdir(app.getPath('userData'), { recursive: true });
      await fs.writeFile(preferencesFile(), JSON.stringify({ source }), { mode: 0o600 });
      return info();
    } finally {
      selectingSource = false;
    }
  });
  handle('run', runOperation);
  handle('stop', stopOperation);
  handle('update-check', checkUpdate);
  handle('update-start', startUpdate);
  handle('update-cancel', async () => { await cancelUpdate(); });
  handle('renderer-ready', () => {
    rendererReady = true;
    return acknowledgeUpdateStartup();
  });
  handle('serial-open', async (port, baud) => {
    requireIdle();
    if (!(await serial.list()).some((entry) => entry.path === port))
      throw new Error('Последовательный порт недоступен.');
    requireIdle();
    return serial.open(port, baudRate(baud));
  });
  handle('serial-close', () => {
    if (updateOperation) throw new Error('Дождитесь окончания обновления приложения.');
    if (activeRun && !reconnecting) throw new Error('Завершите текущую операцию.');
    serial.cancelReconnect();
    return serial.close();
  });
  handle('serial-send', (text, ending, sessionId) => {
    if (updateOperation) throw new Error('Монитор порта недоступен во время обновления приложения.');
    if (currentRequest?.action === 'flash') throw new Error('Монитор порта недоступен во время записи прошивки.');
    if (typeof text !== 'string' || Buffer.byteLength(text) > 65536 || !['none', 'lf', 'cr', 'crlf'].includes(ending))
      throw new Error('Некорректная команда терминала.');
    if (!Number.isSafeInteger(sessionId)) throw new Error('Последовательный порт не подключён.');
    return serial.send(text, ending, sessionId);
  });
  handle('copy', (text) => {
    if (typeof text !== 'string' || text.length > 2000000) throw new Error('Слишком большой журнал.');
    clipboard.writeText(text);
  });
}

function createWindow() {
  rendererReady = false;
  windowShown = false;
  const { workArea } = screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
  window = new BrowserWindow({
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
    icon: path.join(__dirname, '../renderer/assets/icon.png'),
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  window.webContents.on('will-navigate', (event) => event.preventDefault());
  window.once('ready-to-show', () => {
    // Measure the native frame in the same DIP coordinates as the usable display.
    const bounds = window.getBounds();
    const width = Math.min(bounds.width, workArea.width);
    const height = Math.min(bounds.height, workArea.height);
    window.setBounds({
      x: workArea.x + Math.round((workArea.width - width) / 2),
      y: workArea.y + Math.round((workArea.height - height) / 2),
      width,
      height,
    });
    window.show();
    windowShown = true;
    void acknowledgeUpdateStartup();
  });
  window.on('close', (event) => {
    if (quittingForUpdate) return;
    if (updateOperation) {
      event.preventDefault();
      void Promise.resolve(cancelUpdate()).finally(() => { if (!quittingForUpdate) window?.close(); });
      return;
    }
    if (!activeRun) return;
    event.preventDefault();
    if (closeDialog) return;
    closeDialog = true;
    const cleaning = currentRequest?.action === 'clean';
    void dialog.showMessageBox(window, {
      type: 'warning',
      message: 'Операция ещё выполняется',
      detail: cleaning
        ? 'Очистка каталога сборки ещё выполняется. Дождитесь её завершения.'
        : 'Прерывание записи может потребовать повторной прошивки контроллера.',
      buttons: ['Продолжить работу', cleaning ? 'Закрыть после очистки' : 'Прервать и закрыть'],
      defaultId: 0,
      cancelId: 0,
    }).then(async ({ response }) => {
      if (response !== 1) return;
      if (!cleaning) await stopOperation();
      await activeRun;
      window?.close();
    }).finally(() => { closeDialog = false; });
  });
  window.on('closed', () => {
    window = undefined;
    if (quittingForUpdate) return; // The installer already released the monitor.
    releasingPort = true;
    serial.cancelReconnect();
    void serial.close().catch((error) => console.error(error.message)).finally(() => {
      releasingPort = false;
      app.quit();
    });
  });
  void window.loadFile(path.join(__dirname, '../renderer/index.html'));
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
      void Promise.resolve(cancelUpdate()).finally(() => { if (!quittingForUpdate) app.quit(); });
    }
  });
  app.whenReady().then(async () => {
    // Windows renders the native application menu inside the window, reducing
    // the space available for the firmware controls and console.
    Menu.setApplicationMenu(process.platform === 'win32' ? null : Menu.buildFromTemplate(process.platform === 'darwin'
      ? [{ role: 'appMenu' }, { role: 'editMenu' }, { role: 'windowMenu' }]
      : [{ role: 'editMenu' }, { role: 'windowMenu' }]));
    await useProject(await initialProject());
    registerHandlers();
    createWindow();
  }).catch((error) => {
    dialog.showErrorBox('FCPLCn Flasher', error.message);
    app.quit();
  });
  // Cmd+Q can reach will-quit before the asynchronous serial close completes.
  app.on('will-quit', (event) => { if (releasingPort) event.preventDefault(); });
}
