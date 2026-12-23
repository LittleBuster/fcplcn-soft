'use strict';

const {
  app,
  BrowserWindow,
  Menu,
  ipcMain,
  protocol,
  session,
  net,
  screen,
  safeStorage,
} = require('electron');
const { readFileSync } = require('node:fs');
const { join, sep } = require('node:path');
const { fileURLToPath, pathToFileURL } = require('node:url');
const { HomeCloud, ClientError, illustrations } = require('./cloud.cjs');
const { createLogin } = require('./login.cjs');
const { createShell } = require('./shell.cjs');
const { createMonitors, monitorOperation } = require('./windows.cjs');
const { createLocalHub } = require('./local-hub.cjs');
const { saveReport } = require('./reports.cjs');
const { scheme, mediaResponse, saveRecording } = require('./camera-media.cjs');
const { createHomeUpdater } = require('./updates/index.cjs');

const root = app.getAppPath();
const product = JSON.parse(
  readFileSync(join(root, app.isPackaged ? 'product.json' : '../config/product.json'), 'utf8'),
);
const renderer = join(root, 'renderer');
const page = join(renderer, 'index.html');
const pageURL = pathToFileURL(page).href;
const title = product.name + ' Home';
protocol.registerSchemesAsPrivileged([
  {
    scheme,
    privileges: {
      standard: true,
      secure: true,
      corsEnabled: true,
      supportFetchAPI: true,
      stream: true,
    },
  },
]);
app.setName(title);
const cloud = new HomeCloud(undefined, app.getPath('userData'));
const preview = !app.isPackaged && process.argv.includes('--preview');
const login = createLogin({
  directory: app.getPath('userData'),
  storage: safeStorage,
  cloud,
  preview,
});
let window;
let shell, monitors;
let closing;
let writes = 0;
const updater = createHomeUpdater({
  app,
  net,
  onProgress(data) {
    if (window && !window.isDestroyed()) window.webContents.send('home:update-progress', data);
  },
});

function expose(method, invoke = (...args) => cloud[method](...args), access = 'main') {
  ipcMain.handle('home:' + method, async (event, ...args) => {
    try {
      const sender = event.sender;
      const primary =
        sender === window?.webContents && sender.mainFrame.url.split('#')[0] === pageURL;
      const viewer = access !== 'main' && monitors.trusted(sender);
      if (
        !event.senderFrame ||
        event.senderFrame !== sender.mainFrame ||
        (!primary && !viewer) ||
        (access === 'monitor' && !viewer)
      )
        throw new ClientError('Недоступная операция.');
      return {
        ok: true,
        data: await (access === 'main' ? invoke(...args) : invoke(sender, ...args)),
      };
    } catch (error) {
      // Neither transport exceptions nor authentication details belong in IPC logs.
      return error instanceof ClientError
        ? { ok: false, code: error.code, message: error.message, status: error.status }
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
  expose(method, (...args) => duringWrite(() => invoke(...args)));
}

async function duringWrite(invoke) {
  if (updater.busy) throw new ClientError('Дождитесь окончания обновления.');
  writes++;
  try {
    return await invoke();
  } finally {
    writes--;
  }
}

function installCameras() {
  const requests = new Map();
  expose(
    'camera',
    async (sender, id, home, route, method, body) => {
      if (sender !== window?.webContents && !monitorOperation(route, method, body))
        throw new ClientError('Недоступная операция камеры.');
      if (typeof id !== 'string' || id.length !== 36 || requests.has(id) || requests.size >= 96)
        throw new ClientError('Не удалось начать запрос камеры.');
      const controller = new AbortController();
      requests.set(id, { sender, controller });
      try {
        const run = () => cloud.camera(home, route, method, body, controller.signal);
        const readOrRelease =
          method === 'GET' ||
          (method === 'DELETE' &&
            typeof route === 'string' &&
            route.startsWith('/camera-streams/'));
        return await (readOrRelease ? run() : duringWrite(run));
      } finally {
        requests.delete(id);
      }
    },
    'both',
  );
  expose(
    'cancel-camera',
    (sender, id) => {
      const request = requests.get(id);
      if (request?.sender === sender) request.controller.abort();
    },
    'both',
  );
  let downloading = false;
  exposeWrite('save-recording', async (home, route) => {
    if (downloading) throw new ClientError('Дождитесь загрузки текущего фрагмента.');
    downloading = true;
    try {
      const response = await cloud.cameraDownload(home, route);
      return await saveRecording(response, app.getPath('downloads'));
    } catch (error) {
      if (error instanceof ClientError) throw error;
      throw new ClientError(
        'Не удалось сохранить фрагмент. Проверьте соединение и место в загрузках.',
      );
    } finally {
      downloading = false;
    }
  });
}

function installPortal() {
  const requests = new Map();
  expose('portal', async (id, home, scope, route, method = 'GET', body) => {
    if (
      typeof id !== 'string' ||
      !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(id) ||
      requests.has(id) ||
      requests.size >= 48
    )
      throw new ClientError('Не удалось начать запрос.');
    const controller = new AbortController();
    requests.set(id, controller);
    const sender = window.webContents;
    try {
      const run = () =>
        cloud.portal(home, scope, route, method, body, controller.signal, {
          forget: login.forget,
          downloads: app.getPath('downloads'),
          progress(percent) {
            if (
              requests.get(id) === controller &&
              !controller.signal.aborted &&
              !sender.isDestroyed()
            )
              sender.send('home:upload-progress', { id, percent });
          },
        });
      const result = await (method === 'GET' && !String(route).endsWith('?download=1')
        ? run()
        : duringWrite(run));
      if (scope === 'cloud' && route === '/auth/account') shell.sync();
      return result;
    } finally {
      requests.delete(id);
    }
  });
  expose('cancel-portal', (id) => requests.get(id)?.abort());
}

function webPreferences() {
  return {
    preload: join(root, 'preload.cjs'),
    additionalArguments: [
      '--home-product=' + JSON.stringify(product),
      '--home-illustrations=' + JSON.stringify(illustrations),
      '--home-config=' +
        JSON.stringify({ version: app.getVersion(), preview, packaged: app.isPackaged }),
    ],
    partition: 'home',
    nodeIntegration: false,
    sandbox: true,
    contextIsolation: true,
    webSecurity: true,
    webviewTag: false,
    devTools: !app.isPackaged,
  };
}
function createWindow() {
  const { workArea } = screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
  const view = new BrowserWindow({
    title,
    x: workArea.x,
    y: workArea.y,
    width: Math.min(1344, workArea.width),
    height: Math.min(886, workArea.height),
    useContentSize: true,
    minWidth: Math.min(1040, workArea.width),
    minHeight: Math.min(710, workArea.height),
    backgroundColor: '#101416',
    icon: join(root, 'assets/icon.png'),
    autoHideMenuBar: true,
    show: false,
    webPreferences: webPreferences(),
  });
  window = view;
  view.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  for (const name of ['will-navigate', 'will-frame-navigate', 'will-attach-webview'])
    view.webContents.on(name, (event) => event.preventDefault());
  view.once('ready-to-show', () => {
    // Measure the outer window including the native title bar.
    const bounds = view.getBounds();
    const width = Math.min(bounds.width, workArea.width);
    const height = Math.min(bounds.height, workArea.height);
    view.setBounds({
      width,
      height,
      x: workArea.x + Math.round((workArea.width - width) / 2),
      y: workArea.y + Math.round((workArea.height - height) / 2),
    });
    view.show();
  });
  view.on('close', (event) => {
    if (!updater.quitting && shell.shouldHide()) {
      event.preventDefault();
      view.hide();
      return;
    }
    if (updater.busy && !updater.quitting) {
      event.preventDefault();
      void updater.cancel().then(() => {
        if (!updater.busy && !view.isDestroyed()) view.close();
      });
    }
  });
  view.on('closed', () => {
    shell.stopAlerts();
    window = undefined;
    closing = login.close().catch(() => {});
  });
  void view.loadFile(page);
}

app.whenReady().then(() => {
  // Only the monitor partition retains local mixed-home grids. Both use a
  // separate HTTPS client in the main process. Video is never disk cached.
  const monitorPartition = 'persist:home-monitor';
  if (process.platform === 'win32') app.setAppUserModelId('net.' + product.id + '.home');
  monitors = createMonitors({
    BrowserWindow,
    screen,
    root,
    cloud,
    preload: { ...webPreferences(), partition: monitorPartition },
    title,
  });
  shell = createShell({
    electron: require('electron'),
    title,
    root,
    owner: () => window,
    monitors,
    cloud,
    preview,
  });
  const localHub = createLocalHub({ app, BrowserWindow, product, owner: () => window });
  expose('local-discover', localHub.discover);
  expose('local-open', localHub.open);
  expose('shell-settings', shell.get);
  expose('shell-save', shell.save);
  exposeWrite('save-plc-backup', (homeId, deviceId) =>
    cloud.savePlcBackup(homeId, deviceId, app.getPath('downloads'), product.name),
  );
  exposeWrite('save-report', async (homeId, rows) => {
    if (!cloud.session?.homes.some((h) => h.id === homeId))
      throw new ClientError('Нет доступа к дому.');
    try {
      return await saveReport(app.getPath('downloads'), rows, product.name);
    } catch {
      throw new ClientError(
        'Не удалось сохранить CSV. Проверьте папку загрузок или сократите выборку.',
      );
    }
  });
  expose('open-monitor', (_sender, input) => monitors.open(input), 'both');
  expose('monitor-context', monitors.context, 'monitor');
  expose('move-monitor', monitors.move, 'monitor');
  // The main renderer pauses polling when hidden or editing a modal.
  let lastCheck = 0;
  setInterval(async () => {
    if (!window || !cloud.session?.user || Date.now() - lastCheck < 60000) return;
    try {
      await connected(cloud.refreshAccount());
    } catch (error) {
      if (error.code === 'SESSION_EXPIRED' && !cloud.session)
        window?.webContents.send('home:shell', { type: 'expired' });
    }
  }, 30000).unref();
  installCameras();
  installPortal();
  const fullscreen = (contents, permission) =>
    permission === 'fullscreen' && (contents === window?.webContents || monitors.trusted(contents));
  for (const isolated of [
    session.fromPartition('home'),
    session.fromPartition(monitorPartition, { cache: false }),
  ]) {
    isolated.protocol.handle(scheme, (request) => mediaResponse(cloud, request));
    isolated.setPermissionCheckHandler(fullscreen);
    isolated.setPermissionRequestHandler((contents, permission, callback) =>
      callback(fullscreen(contents, permission)),
    );
    isolated.on('will-download', (event) => event.preventDefault());
    isolated.webRequest.onBeforeRequest((request, done) => {
      if (request.url.startsWith(scheme + '://')) {
        const allowed =
          (request.webContentsId === window?.webContents.id ||
            monitors.has(request.webContentsId)) &&
          ['xhr', 'media'].includes(request.resourceType);
        return done({ cancel: !allowed });
      }
      if (request.resourceType === 'media' && request.url.startsWith('blob:'))
        return done({ cancel: false });
      let allowed = request.resourceType === 'image' && request.url.startsWith('data:image/');
      try {
        const file = fileURLToPath(request.url);
        allowed =
          request.resourceType === 'mainFrame'
            ? file === (monitors.has(request.webContentsId) ? monitors.page : page)
            : file.startsWith(renderer + sep) || file.startsWith(join(root, 'assets') + sep);
      } catch {}
      done({ cancel: !allowed });
    });
  }
  Menu.setApplicationMenu(
    process.platform === 'darwin'
      ? Menu.buildFromTemplate([{ role: 'appMenu' }, { role: 'editMenu' }, { role: 'windowMenu' }])
      : null,
  );
  for (const method of [
    'homes',
    'tileLayout',
    'tilePosition',
    'snapshot',
    'users',
    'events',
    'history',
  ])
    expose(method);
  for (const method of ['setIllustration', 'saveTileLayout', 'setTilePosition', 'command'])
    exposeWrite(method);
  expose('login-hint', login.hint);
  async function connected(pending) {
    const result = await pending;
    lastCheck = Date.now();
    shell.sync();
    return { ...result, origin: cloud.session?.origin };
  }
  exposeWrite('login', (input) => connected(login.login(input)));
  exposeWrite('restore-session', async () => {
    const restored = await login.restore();
    return restored ? connected(restored) : null;
  });
  exposeWrite('set-restore', (enabled) => login.setRestore(enabled));
  expose('invitation', (origin, token) => cloud.invitation(origin, token));
  exposeWrite('enroll', (input) => connected(login.enroll(input)));
  expose('refreshAccount', () => connected(cloud.refreshAccount()));
  exposeWrite('forget-login', login.forget);
  exposeWrite('logout', async () => {
    shell.stopAlerts();
    await Promise.all([cloud.logout(), login.forget()]);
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
});

app.on('window-all-closed', async () => {
  await Promise.race([closing, new Promise((resolve) => setTimeout(resolve, 1500))]);
  app.quit();
});
