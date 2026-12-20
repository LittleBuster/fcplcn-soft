'use strict';

const { join } = require('node:path');
const { pathToFileURL } = require('node:url');
const { cameraRoute } = require('./camera-client.cjs');
const { cameraIdPattern } = require('./generated/cameras.cjs');
const { ClientError } = require('./cloud.cjs');
const cameraId = new RegExp('^' + cameraIdPattern + '$');
const readOperations = new Set([
  'list',
  'status',
  'monitor',
  'playback-profiles',
  'archive',
  'snapshot',
  'stream',
  'stop',
]);

function monitorOperation(route, method, payload) {
  return readOperations.has(cameraRoute('api', route, method, payload, false)?.kind);
}

// Each viewer belongs to exactly one cloud session. Never grant a viewer the
// account, controller, export or camera configuration endpoints of the main page.
function createMonitors({ BrowserWindow, screen, root, cloud, preload, title }) {
  const page = join(root, 'renderer', 'monitor.html');
  const url = pathToFileURL(page).href;
  const viewers = new Map();
  const fail = () => {
    throw new ClientError('Нет доступа к монитору камер.');
  };
  function current(entry) {
    return (
      !!entry &&
      entry.session === cloud.session &&
      !entry.session.abort.signal.aborted &&
      entry.session.homes.some((h) => h.id === entry.homeId) &&
      !entry.view.isDestroyed()
    );
  }
  function trusted(sender) {
    return sender && current(viewers.get(sender.id)) && sender.mainFrame.url.split('#')[0] === url;
  }
  function prune() {
    for (const entry of viewers.values()) if (!current(entry)) entry.view.destroy();
  }
  function open(input) {
    const session = cloud.session;
    if (
      !session?.user ||
      !session.homes.some((h) => h.id === input?.homeId) ||
      (input.cameraId != null &&
        (typeof input.cameraId !== 'string' || !cameraId.test(input.cameraId)))
    )
      fail();
    prune();
    const used = new Set([...viewers.values()].map((v) => v.screenId));
    let screenId = 1;
    while (used.has(screenId)) ++screenId;
    if (screenId > 8) throw new ClientError('Открыто восемь окон монитора. Закройте одно из них.');
    const area = screen.getDisplayNearestPoint(screen.getCursorScreenPoint()).workArea;
    const view = new BrowserWindow({
      title: title + ' · Монитор ' + screenId,
      width: Math.min(area.width, 1200),
      height: Math.min(area.height, 790),
      minWidth: Math.min(780, area.width),
      minHeight: Math.min(480, area.height),
      show: false,
      backgroundColor: '#101317',
      autoHideMenuBar: true,
      webPreferences: preload,
    });
    const id = view.webContents.id;
    viewers.set(id, { view, session, screenId, homeId: input.homeId, cameraId: input.cameraId });
    view.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    for (const event of ['will-navigate', 'will-frame-navigate', 'will-attach-webview'])
      view.webContents.on(event, (e) => e.preventDefault());
    const end = () => {
      if (!view.isDestroyed()) view.destroy();
    };
    let closing;
    view.on('close', (event) => {
      if (closing || !current(viewers.get(id))) return;
      event.preventDefault();
      view.hide();
      closing = setTimeout(end, 4000);
      view.webContents.send('home:monitor-close');
    });
    session.abort.signal.addEventListener('abort', end, { once: true });
    view.once('closed', () => {
      clearTimeout(closing);
      viewers.delete(id);
      session.abort.signal.removeEventListener('abort', end);
    });
    view.once('ready-to-show', () => {
      if (current(viewers.get(id))) view.show();
    });
    return view.loadFile(page).catch(() => {
      end();
      throw new ClientError('Не удалось открыть монитор.');
    });
  }
  function context(sender) {
    const entry = viewers.get(sender.id);
    if (!current(entry)) fail();
    const { view, session, screenId, homeId, cameraId } = entry;
    return {
      screenId,
      homeId,
      cameraId,
      userId: session.user.id,
      origin: session.origin,
      homes: session.homes.map(({ id, name }) => ({ id, name })),
      displays: screen
        .getAllDisplays()
        .map(({ id, label }, i) => ({ id, label: label || 'Экран ' + (i + 1) })),
      displayId: screen.getDisplayMatching(view.getBounds()).id,
    };
  }
  function move(sender, id) {
    const entry = viewers.get(sender.id);
    const display = screen.getAllDisplays().find((d) => d.id === id);
    if (!display || !current(entry)) fail();
    const { view } = entry;
    const full = view.isFullScreen(),
      max = view.isMaximized();
    const place = () => {
      if (!current(entry)) return;
      if (max) view.unmaximize();
      const area = display.workArea;
      const bounds = view.getNormalBounds();
      const width = Math.min(area.width, bounds.width),
        height = Math.min(area.height, bounds.height);
      view.setBounds({
        x: area.x + Math.round((area.width - width) / 2),
        y: area.y + Math.round((area.height - height) / 2),
        width,
        height,
      });
      if (full) view.setFullScreen(true);
      else if (max) view.maximize();
      view.show();
    };
    if (full) {
      view.once('leave-full-screen', place);
      view.setFullScreen(false);
    } else place();
  }
  return { page, open, context, move, prune, trusted, has: (id) => current(viewers.get(id)) };
}

module.exports = { createMonitors, monitorOperation };
