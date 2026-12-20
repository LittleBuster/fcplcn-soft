'use strict';

const { randomUUID } = require('node:crypto');
const { createSocket } = require('node:dgram');
const { once } = require('node:events');
const http = require('node:http');
const https = require('node:https');
const { BlockList, isIP } = require('node:net');
const { networkInterfaces } = require('node:os');
const { join } = require('node:path');
const { ClientError } = require('./cloud.cjs');
const {
  cameraRoute,
  cameraArchiveDownloadQuery,
  cameraArchiveDownloadFilename,
} = require('./generated/cameras.cjs');

const group = '239.255.42.73';
const announcementPort = 40737;
const ranges = new BlockList();
for (const [ip, bits] of [
  ['127.0.0.0', 8],
  ['10.0.0.0', 8],
  ['172.16.0.0', 12],
  ['192.168.0.0', 16],
  ['169.254.0.0', 16],
]) {
  ranges.addSubnet(ip, bits);
}
ranges.addAddress('::1', 'ipv6');
ranges.addSubnet('fc00::', 7, 'ipv6');
function localIP(ip) {
  const version = isIP(ip);
  return !!version && ranges.check(ip, version === 6 ? 'ipv6' : 'ipv4');
}

// Numeric addresses keep both the preflight and the actual window pinned to the
// same LAN destination. No implicit DNS lookup, proxy, redirect or cloud fallback.
function localOrigin(input) {
  const match =
    typeof input === 'string' &&
    input.length <= 160 &&
    /^(?:(https?):\/\/)?(localhost|[0-9.]+|\[[a-fA-F0-9:]+\])(?::([0-9]{1,5}))?\/?$/i.exec(
      input.trim(),
    );
  if (match) {
    const [, scheme = 'http', host, port] = match;
    const ip = host.toLowerCase() === 'localhost' ? '127.0.0.1' : host.replace(/[\[\]]/g, '');
    if (localIP(ip) && (!port || (Number(port) > 0 && Number(port) < 65536))) {
      const address = isIP(ip) === 6 ? '[' + ip + ']' : ip;
      return new URL(scheme + '://' + address + (port ? ':' + port : '')).origin;
    }
  }
  throw new ClientError('Укажите локальный IP-адрес хаба и при необходимости порт.', 'INVALID_HUB');
}

function announcement(product, bytes, source) {
  if (isIP(source) !== 4 || !localIP(source) || bytes.length > 64) return;
  const prefix = product.id + '-hub/1 ';
  const message = bytes.toString('utf8');
  if (!message.startsWith(prefix)) return;
  const port = message.slice(prefix.length);
  if (!/^[1-9][0-9]{0,4}$/.test(port) || Number(port) > 65535) return;
  return localOrigin(source + ':' + port);
}

// Receive only advertisements. Never probe a subnet or contact a discovered
// address until the person at the keyboard confirms that address.
function listen(product) {
  return new Promise((resolve) => {
    const socket = createSocket({ type: 'udp4', reuseAddr: true });
    const found = new Set();
    const timeout = setTimeout(finish, 3400);
    function finish() {
      clearTimeout(timeout);
      try {
        socket.close();
      } catch {}
      resolve([...found].sort());
    }
    socket.on('error', finish);
    socket.on('message', (message, peer) => {
      if (found.size >= 32) return;
      const origin = announcement(product, message, peer.address);
      if (origin) found.add(origin);
    });
    socket.bind(announcementPort, '0.0.0.0', () => {
      let interfaces;
      try {
        interfaces = networkInterfaces();
      } catch {
        return finish();
      }
      for (const nic of Object.values(interfaces).flat()) {
        if (nic?.family !== 'IPv4' || nic.internal || !localIP(nic.address)) continue;
        try {
          socket.addMembership(group, nic.address);
        } catch {
          /* Other interfaces may work. */
        }
      }
    });
  });
}

function checkHub(origin, product) {
  return new Promise((resolve, reject) => {
    const fail = () =>
      reject(
        new ClientError(
          'Хаб не ответил. Проверьте адрес, порт и подключение к локальной сети.',
          'HUB_UNAVAILABLE',
        ),
      );
    const transport = origin.startsWith('https:') ? https : http;
    transport
      .get(
        origin + '/health',
        {
          agent: false,
          signal: AbortSignal.timeout(4500),
          headers: { Accept: 'application/json' },
        },
        (response) => {
          if (
            response.statusCode !== 200 ||
            response.headers['content-type']?.split(';')[0] !== 'application/json'
          ) {
            response.destroy();
            return fail();
          }
          let data = '';
          response.setEncoding('utf8');
          response.on('data', (chunk) => {
            data += chunk;
            if (data.length > 4096) {
              response.destroy();
              fail();
            }
          });
          response.once('error', fail);
          response.once('end', () => {
            try {
              const info = JSON.parse(data);
              if (
                info.status === 'ok' &&
                info.product === product.name &&
                ['mqtt', 'demo'].includes(info.mode) &&
                typeof info.brokerConnected === 'boolean'
              )
                return resolve();
            } catch {}
            fail();
          });
        },
      )
      .once('error', fail);
  });
}

function sameOrigin(address, origin) {
  try {
    const url = new URL(address);
    return (
      ['http:', 'https:'].includes(url.protocol) &&
      url.origin === origin &&
      !url.username &&
      !url.password
    );
  } catch {
    return false;
  }
}

function allowResource(address, type, origin) {
  if (type === 'image' && address.startsWith('data:image/')) return true;
  if (address.startsWith('blob:' + origin + '/')) return ['media', 'other', 'xhr'].includes(type);
  return sameOrigin(address, origin);
}

// Backups are Blob URLs created by the hub or the embedded PLC editor. Archive
// clips and logs have exact routes. Every permitted download still uses Save As.
function downloadName(address, name, mime, origin, product) {
  if (address.startsWith('blob:' + origin + '/')) {
    if (!name.startsWith(product.name + '-')) return;
    const suffix = name.slice(product.name.length + 1);
    if (mime === 'application/zip' && /^Hub-\d{8}-\d{6}\.zip$/.test(suffix)) return name;
    if (mime === 'application/json' && /^[\p{L}\p{N}._-]{1,160}-config\.json$/u.test(suffix))
      return name;
    return;
  }
  if (!sameOrigin(address, origin)) return;
  const url = new URL(address);
  const journal = /^\/api\/v1\/system\/logs\/(\d{4}-\d\d-\d\d)$/.exec(url.pathname);
  if (journal && url.search === '?download=1' && mime === 'text/plain') return journal[1] + '.log';
  if (
    mime === 'video/mp2t' &&
    url.pathname.startsWith('/api/v1/') &&
    cameraRoute('GET', url.pathname.slice(7))?.kind === 'archive-download' &&
    cameraArchiveDownloadQuery(url.searchParams) &&
    cameraArchiveDownloadFilename(name)
  )
    return name;
}

async function showWindow({ app, BrowserWindow, product, owner }, origin, target) {
  const parent = owner();
  if (!parent || parent.isDestroyed()) throw new ClientError('Окно приложения закрыто.');
  const view = new BrowserWindow({
    parent,
    title: product.name + ' · Локальный хаб · ' + origin,
    show: false,
    width: parent.getBounds().width,
    height: parent.getBounds().height,
    backgroundColor: '#101416',
    autoHideMenuBar: true,
    webPreferences: {
      partition: 'local-hub-' + randomUUID(),
      nodeIntegration: false,
      nodeIntegrationInSubFrames: false,
      contextIsolation: true,
      sandbox: true,
      webSecurity: true,
      webviewTag: false,
      devTools: false,
      navigateOnDragDrop: false,
    },
  });
  const contents = view.webContents;
  const session = contents.session;
  const closeWithParent = () => {
    if (!view.isDestroyed()) view.destroy();
  };
  parent.once('closed', closeWithParent);
  const fullscreen = (source, permission) => source === contents && permission === 'fullscreen';
  session.setPermissionCheckHandler(fullscreen);
  session.setPermissionRequestHandler((source, permission, callback) =>
    callback(fullscreen(source, permission)),
  );
  session.webRequest.onBeforeRequest((request, done) => {
    done({
      cancel:
        contents.isDestroyed() ||
        request.webContentsId !== contents.id ||
        !allowResource(request.url, request.resourceType, origin),
    });
  });
  contents.setWindowOpenHandler(() => ({ action: 'deny' }));
  for (const event of ['will-navigate', 'will-frame-navigate', 'will-redirect']) {
    contents.on(event, (details) => {
      if (!sameOrigin(details.url, origin)) details.preventDefault();
    });
  }
  contents.on('will-attach-webview', (event) => event.preventDefault());
  view.on('page-title-updated', (event) => event.preventDefault());
  session.on('will-download', (event, item, source) => {
    const filename =
      source === contents &&
      downloadName(item.getURL(), item.getFilename(), item.getMimeType(), origin, product);
    if (!filename) return event.preventDefault();
    item.setSaveDialogOptions({ defaultPath: join(app.getPath('downloads'), filename) });
  });
  view.once('closed', () => {
    parent.removeListener('closed', closeWithParent);
    session.webRequest.onBeforeRequest(null);
    session.removeAllListeners('will-download');
    session.setPermissionCheckHandler(null);
    session.setPermissionRequestHandler(null);
    void session.closeAllConnections().catch(() => {});
    void session.clearStorageData().catch(() => {});
  });
  const timeout = setTimeout(closeWithParent, 15000);
  try {
    await session.setProxy({ mode: 'direct' });
    await view.loadURL(target);
    view.show();
    return view;
  } catch {
    closeWithParent();
    throw new ClientError('Не удалось открыть панель хаба. Проверьте подключение.');
  } finally {
    clearTimeout(timeout);
  }
}

function createLocalHub(deps) {
  let search,
    opening = false;
  const windows = new Map();
  return {
    discover() {
      search ??= listen(deps.product).finally(() => {
        search = undefined;
      });
      return search;
    },
    async open(input, destination) {
      const origin = localOrigin(input);
      if (destination !== undefined && destination !== 'new-devices')
        throw new ClientError('Неизвестный раздел хаба.', 'INVALID_HUB_DESTINATION');
      const target = origin + (destination === 'new-devices' ? '/#new-devices' : '/');
      const current = windows.get(origin);
      if (current && !current.isDestroyed()) {
        // A regular open only raises the window, preserving the user's current page.
        if (destination && current.webContents.getURL() !== target) {
          // A previous load's did-stop-loading can reject a subsequent hash navigation.
          const contents = current.webContents;
          if (contents.isLoading())
            await once(contents, 'did-stop-loading', { signal: AbortSignal.timeout(4500) });
          await current.loadURL(target);
        }
        current.show();
        current.focus();
        return;
      }
      if (opening || windows.size >= 4)
        throw new ClientError('Дождитесь подключения или закройте одно из окон хаба.');
      opening = true;
      try {
        await checkHub(origin, deps.product);
        const view = await showWindow(deps, origin, target);
        windows.set(origin, view);
        view.once('closed', () => windows.delete(origin));
      } finally {
        opening = false;
      }
    },
  };
}

module.exports = {
  createLocalHub,
  localOrigin,
  announcement,
  checkHub,
  allowResource,
  downloadName,
};
