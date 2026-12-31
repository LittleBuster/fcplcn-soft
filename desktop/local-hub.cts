/**
 * @file local-hub.cts
 * @brief Discovery and isolated browser windows for local hubs.
 */
'use strict';

const { randomUUID }: typeof import('node:crypto') = require('node:crypto');
const { createSocket }: typeof import('node:dgram') = require('node:dgram');
const { once }: typeof import('node:events') = require('node:events');
const http: typeof import('node:http') = require('node:http');
const https: typeof import('node:https') = require('node:https');
const { BlockList, isIP }: typeof import('node:net') = require('node:net');
const { networkInterfaces }: typeof import('node:os') = require('node:os');
const { join }: typeof import('node:path') = require('node:path');
const { ClientError } = require('./cloud.cts');
const {
  cameraRoute,
  cameraArchiveDownloadQuery,
  cameraArchiveDownloadFilename,
} = require('./generated/cameras.cjs');

type Product = { id: string; name: string };
type LocalDeps = {
  app: Electron.App;
  BrowserWindow: typeof Electron.BrowserWindow;
  product: Product;
  owner: () => Electron.BrowserWindow | undefined;
};
const group = '239.255.42.73';
const announcementPort = 40737;
const ranges = new BlockList();
for (const [ip, bits] of [
  ['127.0.0.0', 8],
  ['10.0.0.0', 8],
  ['172.16.0.0', 12],
  ['192.168.0.0', 16],
  ['169.254.0.0', 16],
] as const) {
  ranges.addSubnet(ip, bits);
}
ranges.addAddress('::1', 'ipv6');
ranges.addSubnet('fc00::', 7, 'ipv6');
/** @brief Test a numeric host against supported local address ranges. */
function localIP(ip: string) {
  const version = isIP(ip);
  return !!version && ranges.check(ip, version === 6 ? 'ipv6' : 'ipv4');
}

// Numeric addresses keep both the preflight and the actual window pinned to the
// same LAN destination. No implicit DNS lookup, proxy, redirect or cloud fallback.
/** @brief Parse a local hub origin without DNS resolution. */
function localOrigin(input: unknown) {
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

/** @brief Validate a multicast announcement against its sender. */
function announcement(product: Product, bytes: Buffer, source: string) {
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
/** @brief Collect unique local hub announcements during the discovery window. */
function listen(product: Product) {
  return new Promise<string[]>((resolve) => {
    const socket = createSocket({ type: 'udp4', reuseAddr: true });
    const found = new Set<string>();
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

/** @brief Verify the product identity before opening a local browser window. */
function checkHub(origin: string, product: Product) {
  return new Promise<void>((resolve, reject) => {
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

/** @brief Enforce the selected hub origin for navigation. */
function sameOrigin(address: string, origin: string) {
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

/** @brief Check resource URLs used by the local hub window. */
function allowResource(address: string, type: string, origin: string) {
  if (type === 'image' && address.startsWith('data:image/')) return true;
  if (address.startsWith('blob:' + origin + '/')) return ['media', 'other', 'xhr'].includes(type);
  return sameOrigin(address, origin);
}

// Backups are Blob URLs created by the hub or the embedded PLC editor. Archive
// clips and logs have exact routes. Every permitted download still uses Save As.
/** @brief Accept only supported hub download types and filenames. */
function downloadName(
  address: string,
  name: string,
  mime: string,
  origin: string,
  product: Product,
) {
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

/** @brief Create a hub window with a temporary isolated session. */
async function showWindow(
  { app, BrowserWindow, product, owner }: LocalDeps,
  origin: string,
  target: string,
) {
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
  const fullscreen = (source: Electron.WebContents | null, permission: string) =>
    source === contents && permission === 'fullscreen';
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
  const guard = (details: Electron.Event & { url: string }) => {
    if (!sameOrigin(details.url, origin)) details.preventDefault();
  };
  contents.on('will-navigate', guard);
  contents.on('will-frame-navigate', guard);
  contents.on('will-redirect', guard);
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

/** @brief Coordinate discovery and reuse open hub windows. */
function createLocalHub(deps: LocalDeps) {
  let search: Promise<string[]> | undefined,
    opening = false;
  const windows = new Map<string, Electron.BrowserWindow>();
  return {
    discover() {
      search ??= listen(deps.product).finally(() => {
        search = undefined;
      });
      return search;
    },
    async open(input: unknown, destination: unknown) {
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
