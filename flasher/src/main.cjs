'use strict';

const { app, BrowserWindow, Menu, clipboard, dialog, ipcMain } = require('electron');
const fs = require('node:fs/promises');
const path = require('node:path');
const { FirmwareService } = require('./firmware.cjs');
const { SerialService } = require('./serial.cjs');
const { checkProject, bundledProject } = require('./project.cjs');

let window;
let firmware;
let activeRun;
let currentRequest;
let selectingSource = false;
let reconnecting = false;
let closeDialog = false;
const repository = path.resolve(__dirname, '../..');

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
  if (activeRun || selectingSource) throw new Error('Дождитесь окончания текущей операции.');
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
        port = (await serial.list()).find((entry) => entry.path === options.port);
        if (!port) throw new Error('Выбранный порт недоступен. Подключите контроллер и обновите список.');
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
  handle('serial-open', async (port, baud) => {
    requireIdle();
    if (!(await serial.list()).some((entry) => entry.path === port))
      throw new Error('Последовательный порт недоступен.');
    requireIdle();
    return serial.open(port, baudRate(baud));
  });
  handle('serial-close', () => {
    if (activeRun && !reconnecting) throw new Error('Завершите текущую операцию.');
    serial.cancelReconnect();
    return serial.close();
  });
  handle('serial-send', (text, ending) => {
    if (currentRequest?.action === 'flash') throw new Error('Монитор порта недоступен во время записи прошивки.');
    if (typeof text !== 'string' || Buffer.byteLength(text) > 65536 || !['none', 'lf', 'cr', 'crlf'].includes(ending))
      throw new Error('Некорректная команда терминала.');
    return serial.send(text, ending);
  });
  handle('copy', (text) => {
    if (typeof text !== 'string' || text.length > 2000000) throw new Error('Слишком большой журнал.');
    clipboard.writeText(text);
  });
}

function createWindow() {
  window = new BrowserWindow({
    width: 994,
    height: 840,
    useContentSize: process.platform === 'win32',
    minWidth: 700,
    minHeight: 620,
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
  window.once('ready-to-show', () => window.show());
  window.on('close', (event) => {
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
    void serial.close().catch(() => {});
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
  app.whenReady().then(async () => {
    // Windows renders the native application menu inside the window, reducing
    // the space available for the firmware controls and console.
    Menu.setApplicationMenu(process.platform === 'win32' ? null : Menu.buildFromTemplate(process.platform === 'darwin'
      ? [{ role: 'appMenu' }, { role: 'editMenu' }, { role: 'windowMenu' }]
      : [{ role: 'editMenu' }, { role: 'windowMenu' }]));
    await useProject(await initialProject());
    registerHandlers();
    createWindow();
    app.on('activate', () => { if (!window) createWindow(); });
  }).catch((error) => {
    dialog.showErrorBox('FCPLCn Flasher', error.message);
    app.quit();
  });
  app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });
}
