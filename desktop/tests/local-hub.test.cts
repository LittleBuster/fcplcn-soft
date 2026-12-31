/**
 * @file local-hub.test.cts
 * @brief Local hub discovery and isolated window tests.
 */
'use strict';
import type { WireObject } from '../model.js';

const test: typeof import('node:test') = require('node:test');
const assert: typeof import('node:assert/strict') = require('node:assert/strict');
const { EventEmitter, once }: typeof import('node:events') = require('node:events');
const { createServer }: typeof import('node:http') = require('node:http');
const product = require('../../config/product.json');
const {
  createLocalHub,
  localOrigin,
  announcement,
  checkHub,
  allowResource,
  downloadName,
} = require('../local-hub.cts');

const health = { status: 'ok', product: product.name, mode: 'mqtt', brokerConnected: false };
/** @brief Run a local HTTP fixture until test teardown. */
async function serve(
  t: import('node:test').TestContext,
  handle: import('node:http').RequestListener,
) {
  const server = createServer(handle);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  return 'http://127.0.0.1:' + (server.address() as import('node:net').AddressInfo).port;
}

test('direct access accepts only local IP literals and explicit HTTP(S) ports', () => {
  assert.equal(localOrigin('192.168.10.3:3000'), 'http://192.168.10.3:3000');
  assert.equal(localOrigin(' http://172.31.0.2:80/ '), 'http://172.31.0.2');
  assert.equal(localOrigin('https://[fd00::1]'), 'https://[fd00::1]');
  assert.equal(localOrigin('localhost:3000'), 'http://127.0.0.1:3000');
  for (const input of [
    'example.com',
    '10.1',
    '172.32.0.2',
    '127.0.0.1:0',
    '127.0.0.1:65536',
    '8.8.8.8',
    '[2001:4860::1]',
    'file:///etc/hosts',
    'http://127.0.0.1@10.0.0.1',
    'http://10.0.0.1#remote',
    '10.0.0.1/?x=y',
    '10.0.0.1/token',
    '0x7f000001',
    '127.0.0.1.example.org',
    null,
    {},
  ]) {
    assert.throws(() => localOrigin(input), { code: 'INVALID_HUB' });
  }
});

test('passive discovery accepts only the local sender address and its announced numeric port', () => {
  const read = (msg: string, sender = '192.168.0.33') =>
    announcement(product, Buffer.from(msg), sender);
  const tag = product.id + '-hub/1 ';
  assert.equal(read(tag + '3000'), 'http://192.168.0.33:3000');
  assert.equal(read(tag + '80'), 'http://192.168.0.33');
  for (const sender of ['1.2.3.4', '::1', '192.168.1.1:3000', 'my-pc.local'])
    assert.equal(read(tag + '3000', sender), undefined);
  for (const msg of [
    tag + '192.168.0.55:3000',
    tag + '-1',
    tag + '1\n',
    tag + '3000/health',
    tag + '0',
    tag + '65536',
    tag + '001',
    tag + '9'.repeat(100),
    'other 3000',
  ]) {
    assert.equal(read(msg), undefined);
  }
});

test('health check needs the hub identity even when the MQTT broker is offline, without redirects or credentials', async (t) => {
  const requests: (string | undefined)[][] = [];
  let response: unknown = health;
  const origin = await serve(t, (req, res) => {
    requests.push([req.url, req.headers.authorization, req.headers.cookie]);
    res.writeHead(response ? 200 : 307, {
      'Content-Type': 'application/json; charset=utf-8',
      Location: '/another',
    });
    res.end(JSON.stringify(response));
  });
  await checkHub(origin, product);
  for (response of [
    null,
    { ...health, product: 'Other' },
    { ...health, mode: 'cloud' },
    { ...health, brokerConnected: null },
    { ...health, payload: 'x'.repeat(5000) },
  ]) {
    await assert.rejects(checkHub(origin, product), { code: 'HUB_UNAVAILABLE' });
  }
  assert.deepEqual(requests, Array(6).fill(['/health', undefined, undefined]));
});

test('isolated hub admits its own pages and media, and only the known download formats', () => {
  const origin = 'http://192.168.3.1:3000';
  const blob = 'blob:' + origin + '/id';
  assert.ok(allowResource(origin + '/plc', 'subFrame', origin));
  assert.ok(allowResource(blob, 'media', origin));
  assert.ok(allowResource('data:image/jpeg;base64,ZW8=', 'image', origin));
  for (const address of [
    blob,
    'javascript:void(0)',
    'file:///tmp/file',
    'https://example.com',
    'http://192.168.3.1',
    'http://user@192.168.3.1:3000',
    'data:text/html,test',
  ]) {
    assert.ok(!allowResource(address, 'mainFrame', origin));
  }
  const save = (url: string, name: string, mime: string) =>
    downloadName(url, name, mime, origin, product);
  const backup = product.name + '-Hub-20261212-123456.zip';
  const plc = product.name + '-Кухня-config.json';
  const clip = product.name + '-012345.ts';
  const camera =
    origin + '/api/v1/cameras/11223344-2233-4455-6677-889911223344/archive-download?at=1';
  assert.equal(save(blob, backup, 'application/zip'), backup);
  assert.equal(save(blob, plc, 'application/json'), plc);
  assert.equal(save(camera, clip, 'video/mp2t'), clip);
  assert.equal(
    save(origin + '/api/v1/system/logs/2026-12-01?download=1', 'ignored', 'text/plain'),
    '2026-12-01.log',
  );
  assert.equal(save(blob, backup, 'application/octet-stream'), undefined);
  assert.equal(save('blob:http://10.1.0.2/id', backup, 'application/zip'), undefined);
  assert.equal(
    save(blob, product.name + '-../../secret-config.json', 'application/json'),
    undefined,
  );
  assert.equal(save(origin + '/anything', backup, 'application/zip'), undefined);
  assert.equal(save(camera + '&unexpected=true', clip, 'video/mp2t'), undefined);
  assert.equal(save(camera, clip + '.app', 'video/mp2t'), undefined);
});

/** @brief Prepare a mock Electron window for direct hub access. */
async function localWindow(t: import('node:test').TestContext) {
  const origin = await serve(t, (req, res) => {
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify(health));
  });
  const windows: BrowserWindow[] = [];
  const parent = Object.assign(new EventEmitter(), {
    getBounds: () => ({ width: 980, height: 680 }),
    isDestroyed: () => false,
  });
  /** @brief Model an Electron hub window with an isolated session and a navigation log. */
  class BrowserWindow extends EventEmitter {
    options: WireObject;
    loads: string[];
    loading?: boolean;
    closed?: boolean;
    url?: string;
    webContents: WireObject;
    /** @brief Register a mock window and require its session to use a direct connection. */
    constructor(options: WireObject) {
      super();
      this.options = options;
      this.loads = [];
      const session = Object.assign(new EventEmitter(), {
        webRequest: { onBeforeRequest() {} },
        setPermissionCheckHandler() {},
        setPermissionRequestHandler() {},
        async setProxy(proxy: { mode: string }) {
          assert.equal(proxy.mode, 'direct');
        },
        async closeAllConnections() {},
        async clearStorageData() {},
      });
      this.webContents = Object.assign(new EventEmitter(), {
        session,
        getURL: () => this.url,
        isLoading: () => Boolean(this.loading),
        setWindowOpenHandler(this: WireObject, f: () => { action: string }) {
          this.newWindow = f;
        },
      });
      windows.push(this);
    }
    /** @brief Report whether the hub window has closed. */
    isDestroyed() {
      return Boolean(this.closed);
    }
    /** @brief Signal closure so the hub client can release the session. */
    destroy() {
      this.closed = true;
      this.emit('closed');
    }
    /** @brief Accept requests to show the hub without opening a native window. */
    show() {}
    /** @brief Ignore focus changes when the client reuses this window. */
    focus() {}
    /** @brief Record navigation and expose the last URL through the web contents mock. */
    async loadURL(url: string) {
      this.loads.push(url);
      this.url = url;
    }
  }
  const client = createLocalHub({ product, BrowserWindow, owner: () => parent });
  return { client, origin, windows, parent };
}

test('a hub login uses a fresh unprivileged partition per window and ends with its owner', async (t) => {
  const { client, origin, windows, parent } = await localWindow(t);
  await client.open(origin);
  await client.open(origin);
  assert.equal(windows.length, 1);
  const first = windows[0];
  const options = first.options.webPreferences;
  assert.equal(first.url, origin + '/');
  assert.equal(options.preload, undefined);
  assert.ok(
    !options.nodeIntegration && options.contextIsolation && options.sandbox && options.webSecurity,
  );
  assert.ok(!options.partition.startsWith('persist:'));
  assert.equal(first.webContents.newWindow().action, 'deny');
  for (const event of ['will-navigate', 'will-frame-navigate', 'will-redirect']) {
    let blocked = false;
    first.webContents.emit(event, {
      url: 'http://10.1.2.3/',
      preventDefault() {
        blocked = true;
      },
    });
    assert.ok(blocked);
  }
  first.destroy();
  await client.open(origin);
  assert.notEqual(windows[1].options.webPreferences.partition, options.partition);
  parent.emit('closed');
  assert.ok(windows[1].isDestroyed());
});

test('PLC discovery opens the fixed local route and reuses an existing hub session', async (t) => {
  const { client, origin, windows } = await localWindow(t);
  const target = origin + '/#new-devices';
  await client.open(origin, 'new-devices');
  assert.deepEqual(windows[0].loads, [target]);
  windows[0].destroy();
  await client.open(origin);
  windows[1].loading = true;
  const pending = client.open(origin + '/', 'new-devices');
  assert.deepEqual(windows[1].loads, [origin + '/']);
  windows[1].loading = false;
  windows[1].webContents.emit('did-stop-loading');
  await pending;
  await client.open(origin, 'new-devices');
  await client.open(origin);
  assert.equal(windows.length, 2);
  assert.deepEqual(windows[1].loads, [origin + '/', target]);
});

test('hub shortcuts reject arbitrary routes before opening a window or changing its page', async (t) => {
  const { client, origin, windows } = await localWindow(t);
  await assert.rejects(client.open(origin + '/#new-devices', 'new-devices'), {
    code: 'INVALID_HUB',
  });
  await assert.rejects(client.open(origin, 'https://example.com'), {
    code: 'INVALID_HUB_DESTINATION',
  });
  assert.equal(windows.length, 0);
  await client.open(origin);
  for (const destination of [
    '#new-devices',
    'new-devices?scan=1',
    '/backup',
    '',
    null,
    {},
    ['new-devices'],
  ]) {
    await assert.rejects(client.open(origin, destination), { code: 'INVALID_HUB_DESTINATION' });
  }
  assert.deepEqual(windows[0].loads, [origin + '/']);
});
