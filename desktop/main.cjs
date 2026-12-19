'use strict';

const { app, BrowserWindow, Menu, ipcMain, session, net } = require('electron');
const { readFileSync } = require('node:fs');
const { writeFile } = require('node:fs/promises');
const { join, sep } = require('node:path');
const { fileURLToPath, pathToFileURL } = require('node:url');
const { HomeCloud, ClientError, illustrations } = require('./cloud.cjs');
const { createHomeUpdater } = require('./updates/index.cjs');

const root = app.getAppPath();
const product = JSON.parse(
  readFileSync(join(root, app.isPackaged ? 'product.json' : '../config/product.json'), 'utf8'),
);
const renderer = join(root, 'renderer');
const page = join(renderer, 'index.html');
const pageURL = pathToFileURL(page).href;
const title = product.name + ' Home';
app.setName(title);
const cloud = new HomeCloud(undefined, app.getPath('userData'));
const originFile = join(app.getPath('userData'), 'cloud-origin.txt');
const preview = !app.isPackaged && process.argv.includes('--preview');
let window;
let closing;
let writes = 0;
const updater = createHomeUpdater({
  app,
  net,
  onProgress(data) {
    if (window && !window.isDestroyed()) window.webContents.send('home:update-progress', data);
  },
});

function lastServer() {
  try {
    const saved = readFileSync(originFile, 'utf8');
    const url = new URL(saved);
    if (url.protocol === 'https:' && url.origin === saved) return saved;
  } catch {}
  return '';
}

function expose(method, invoke = (...args) => cloud[method](...args)) {
  ipcMain.handle('home:' + method, async (event, ...args) => {
    try {
      const sender = window?.webContents;
      if (
        !sender ||
        event.sender !== sender ||
        !event.senderFrame ||
        event.senderFrame !== sender.mainFrame ||
        event.senderFrame.url.split('#')[0] !== pageURL
      )
        throw new ClientError('Недоступная операция.');
      return { ok: true, data: await invoke(...args) };
    } catch (error) {
      // Neither transport exceptions nor authentication details belong in IPC logs.
      return error instanceof ClientError
        ? { ok: false, code: error.code, message: error.message }
        : {
            ok: false,
            code: 'FAILED',
            message: 'Не удалось выполнить операцию. Проверьте подключение.',
          };
    }
  });
}

// Do not restart while a command or a configuration change is awaiting a reply.
function exposeWrite(method, invoke = (...args) => cloud[method](...args)) {
  expose(method, async (...args) => {
    if (updater.busy) throw new ClientError('Дождитесь окончания обновления.');
    writes++;
    try {
      return await invoke(...args);
    } finally {
      writes--;
    }
  });
}

function createWindow() {
  const view = new BrowserWindow({
    title,
    width: 1344,
    height: 886,
    useContentSize: true,
    minWidth: 1040,
    minHeight: 710,
    backgroundColor: '#101416',
    icon: join(root, 'assets/icon.png'),
    autoHideMenuBar: true,
    show: false,
    webPreferences: {
      preload: join(root, 'preload.cjs'),
      additionalArguments: [
        '--home-product=' + JSON.stringify(product),
        '--home-illustrations=' + JSON.stringify(illustrations),
        '--home-config=' +
          JSON.stringify({
            version: app.getVersion(),
            preview,
            packaged: app.isPackaged,
            server: lastServer(),
          }),
      ],
      partition: 'home',
      nodeIntegration: false,
      sandbox: true,
      contextIsolation: true,
      webSecurity: true,
      webviewTag: false,
      devTools: !app.isPackaged,
    },
  });
  window = view;
  view.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  for (const name of ['will-navigate', 'will-frame-navigate', 'will-attach-webview'])
    view.webContents.on(name, (event) => event.preventDefault());
  view.once('ready-to-show', () => view.show());
  view.on('close', (event) => {
    if (updater.busy && !updater.quitting) {
      event.preventDefault();
      void updater.cancel().then(() => {
        if (!updater.busy && !view.isDestroyed()) view.close();
      });
    }
  });
  view.on('closed', () => {
    window = undefined;
    closing = cloud.logout();
  });
  void view.loadFile(page);
}

app.whenReady().then(() => {
  // A non-persistent renderer partition has no access to the HTTPS client or its session.
  const isolated = session.fromPartition('home');
  isolated.setPermissionCheckHandler(() => false);
  isolated.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
  isolated.on('will-download', (event) => event.preventDefault());
  isolated.webRequest.onBeforeRequest((request, done) => {
    let allowed = request.resourceType === 'image' && request.url.startsWith('data:image/');
    try {
      const file = fileURLToPath(request.url);
      allowed =
        request.resourceType === 'mainFrame'
          ? file === page
          : file.startsWith(renderer + sep) || file.startsWith(join(root, 'assets') + sep);
    } catch {}
    done({ cancel: !allowed });
  });
  Menu.setApplicationMenu(
    process.platform === 'darwin'
      ? Menu.buildFromTemplate([{ role: 'appMenu' }, { role: 'editMenu' }, { role: 'windowMenu' }])
      : null,
  );
  for (const method of [
    'refreshAccount',
    'homes',
    'tileLayout',
    'tilePosition',
    'snapshot',
    'users',
    'events',
    'history',
  ])
    expose(method);
  for (const method of [
    'logout',
    'setIllustration',
    'saveTileLayout',
    'setTilePosition',
    'command',
  ])
    exposeWrite(method);
  exposeWrite('login', async (credentials) => {
    const result = await cloud.login(credentials);
    // Remember only the validated URL after authentication, never the credentials or cookie.
    const server = new URL(
      credentials.origin.includes('://') ? credentials.origin : 'https://' + credentials.origin,
    ).origin;
    if (server !== lastServer())
      await writeFile(originFile, server, { mode: 0o600 }).catch(() => {});
    return result;
  });
  expose('ready', () => updater.ready());
  expose('check-update', () => updater.check());
  expose('start-update', (version) => {
    if (writes) throw new ClientError('Дождитесь завершения операции с облаком и повторите.');
    if (typeof version !== 'string') throw new ClientError('Проверьте версию приложения.');
    return updater.start(version);
  });
  expose('cancel-update', () => updater.cancel());
  createWindow();
  app.on('activate', () => {
    if (!window) createWindow();
  });
});

app.on('window-all-closed', async () => {
  if (process.platform !== 'darwin') {
    await Promise.race([closing, new Promise((resolve) => setTimeout(resolve, 1500))]);
    app.quit();
  }
});
