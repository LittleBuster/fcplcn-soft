/**
 * @file portal.test.cts
 * @brief Portal routing, payload validation and download tests.
 */
'use strict';
import type { WireObject } from '../model.js';

const { test }: typeof import('node:test') = require('node:test');
const assert: typeof import('node:assert/strict') = require('node:assert/strict');
const {
  mkdtemp,
  readFile,
  readdir,
  rm,
  stat,
  writeFile,
}: typeof import('node:fs/promises') = require('node:fs/promises');
const { tmpdir }: typeof import('node:os') = require('node:os');
const { join }: typeof import('node:path') = require('node:path');
const { HomeCloud } = require('../cloud.cts');
const product = require('../../config/product.json');

const home = '0b5405ab-6e59-4172-abb0-5d6592770042';
const id = '1c602743-4a46-4273-aa58-56dbf9f26f75';
const base = '/homes/' + home;
const origin = 'https://cloud.example.test:8443';
const cookie = '__Host-fcplcn_cloud=' + 'a'.repeat(43);
const csrf = 'x'.repeat(43);
const ok = (data: unknown) => ({ status: 200, data });
const session = (user: WireObject, token = cookie, csrfToken = csrf) => ({
  ...ok({ authenticated: true, user, csrfToken }),
  cookies: [token + '; Path=/; Secure; HttpOnly; SameSite=Strict'],
});

/** @brief Build a portal client with role-specific test routes. */
async function client(role = 'owner') {
  const account = { username: 'name', id, isAdmin: role === 'owner' };
  const membership: WireObject = { id: home, role, name: 'Дом', canConfigure: account.isAdmin };
  const calls: WireObject[] = [];
  const routes: Record<string, (request: WireObject) => unknown> = {
    'POST /auth/login': () => session(account),
    'GET /session': () => session(account),
    'GET /homes': () => ok({ homes: [membership] }),
    'POST /auth/logout': () => ok({ ok: true }),
  };
  const api = new HomeCloud(async (url: URL, request: WireObject) => {
    const key = request.method + ' ' + url.pathname.slice('/api/v1'.length) + url.search;
    calls.push({ key, url, ...request });
    return structuredClone(await (routes[key]?.(request) ?? ok({ ok: true })));
  });
  await api.login({ origin, username: account.username, password: 'pass' });
  calls.length = 0;
  const hub = (...args: unknown[]) => api.portal(home, 'hub', ...args);
  const cloud = (...args: unknown[]) => api.portal(home, 'cloud', ...args);
  return { api, calls, routes, account, membership, hub, cloud };
}

test('avatar requests are account scoped and editing other users requires an administrator', async () => {
  const { api, calls, cloud, hub } = await client('viewer');
  await api.portal(undefined, 'cloud', '/auth/avatar');
  await api.portal(undefined, 'cloud', '/auth/avatar', 'POST', { avatar: null });
  const route = '/admin/users/' + id + '/avatar';
  await assert.rejects(cloud(route), { code: 'FORBIDDEN' });
  await assert.rejects(cloud(route, 'POST', { avatar: null }), { code: 'FORBIDDEN' });
  await assert.rejects(hub('/auth/avatar'), { code: 'FORBIDDEN' });
  assert.deepEqual(
    calls.map((request) => request.key),
    ['GET /auth/avatar', 'POST /auth/avatar'],
  );
  const admin = await client();
  await admin.cloud(route);
  await admin.cloud(route, 'POST', { avatar: null });
  await assert.rejects(admin.cloud(route, 'DELETE', {}), { code: 'FORBIDDEN' });
  await assert.rejects(admin.cloud('/admin/users/invalid/avatar'), { code: 'FORBIDDEN' });
  assert.equal(admin.calls.length, 2);
});

test('portal only forwards supported method/path pairs for the selected home', async () => {
  const { api, calls, hub, cloud } = await client();
  for (const route of [
    '/session',
    '/auth/login',
    '/auth/logout',
    '/hubs/claim',
    '/system/logs/../session',
    '/system/logs/2026-03-03?download=1&x=1',
    '/system/logs/2026-03-03\n',
    '/homes/' + id,
    base + '/hub/devices/fcplcn-1/service/config',
    base + '/hub/session',
    '//other.example/path',
    'https://other.example',
    base + '/%2e%2e/session',
  ])
    await assert.rejects(cloud(route), { code: 'FORBIDDEN' });
  for (const route of [
    '/session',
    '/cameras',
    '/camera-streams',
    '/overview?period=day',
    '/scenes?x=y',
    '/devices/connection-history?period=month',
    '/devices/connection-history?period=day?extra',
    '/devices/fcplcn-1/service/config#extra',
    '/devices/fcplcn-1/service/config\n',
  ])
    await assert.rejects(hub(route), { code: 'FORBIDDEN' });
  for (const route of [
    '/devices/fcplcn-1/firmware/install',
    '/devices/fcplcn-1/service/firmware/chunk',
  ])
    await assert.rejects(hub(route, 'POST', {}), { code: 'FORBIDDEN' });
  await assert.rejects(hub('/scenes', 'GET', {}), { code: 'FORBIDDEN' });
  await assert.rejects(hub('/scenes', 'POST', { text: 'а'.repeat(42000) }), { code: 'FORBIDDEN' });
  await assert.rejects(api.portal(id, 'hub', '/overview'), { code: 'FORBIDDEN' });
  await assert.rejects(api.portal(null, 'cloud', base), { code: 'FORBIDDEN' });
  await assert.rejects(api.portal(home, 'http', '/notifications'), { code: 'FORBIDDEN' });
  assert.equal(calls.length, 0);
});

test('portal supports personal settings, admin, scenes, diagnostics, history and jobs', async () => {
  const { api, calls, cloud, hub } = await client();
  for (const route of ['/notifications', '/system/update', '/system/logs', '/admin/users'])
    await api.portal(null, 'cloud', route);
  for (const [method, path] of [
    ['GET', base],
    ['GET', base + '/history'],
    ['GET', base + '/firmware/jobs/active'],
    ['POST', base + '/firmware/' + id + '/install'],
    ['POST', '/system/update/check'],
    ['POST', '/system/update/install'],
    ['POST', '/homes'],
    ['PATCH', base],
    ['POST', '/auth/totp/setup'],
    ['POST', '/auth/totp/confirm'],
    ['POST', '/auth/totp/disable'],
    ['POST', '/admin/users'],
    ['PATCH', '/admin/users/' + id],
    ['PATCH', '/notifications/read'],
    ['POST', base + '/telegram'],
    ['POST', base + '/telegram/test'],
    ['POST', base + '/pairing'],
    ['POST', base + '/invites'],
    ['PATCH', base + '/members/' + id],
    ['DELETE', base + '/members/' + id],
    ['DELETE', base + '/hubs/' + id],
  ]) {
    await cloud(path, method, method === 'GET' ? undefined : {});
    assert.equal(calls.at(-1)!.key, method + ' ' + path);
  }
  for (const [method, path] of [
    ['GET', '/devices/connection-history?period=week'],
    ['GET', '/devices/fcplcn-1/heating/history?period=day'],
    ['GET', '/devices/fcplcn-1/service/network/rs485/diagnostics'],
    ['GET', '/devices/fcplcn-1/service/controllers/security'],
    ['GET', '/security/cameras'],
    ['POST', '/scenes'],
    ['PUT', '/scenes/test'],
    ['PUT', '/scenes/test/schedule'],
    ['DELETE', '/scenes/test'],
    ['PATCH', '/devices/fcplcn-1'],
    ['POST', '/devices/fcplcn-1/service/login'],
  ]) {
    await hub(path, method, method === 'GET' ? undefined : {});
    assert.equal(calls.at(-1)!.key, method + ' ' + base + '/hub' + path);
  }
  for (const { url, headers, method } of calls) {
    assert.equal(url.origin, origin);
    assert.equal(headers.Origin, origin);
    assert.equal(headers.Cookie, cookie);
    assert.equal(headers['X-FCPLCN-CSRF'], method === 'GET' ? undefined : csrf);
  }
});

test('PLC discovery is scoped to the current home and cannot set the address to scan', async () => {
  const { hub, calls } = await client();
  const prefix = '/plc-discovery/';
  const candidate = { deviceId: 'fcplcn-1', ip: '192.168.33.15' };
  await hub(prefix + 'network');
  await hub(prefix + 'scan', 'POST', {});
  await hub(prefix + 'add', 'POST', candidate);
  assert.deepEqual(
    calls.map(({ key }) => key),
    [
      'GET ' + base + '/hub/plc-discovery/network',
      'POST ' + base + '/hub/plc-discovery/scan',
      'POST ' + base + '/hub/plc-discovery/add',
    ],
  );
  await assert.rejects(hub(prefix + 'scan', 'POST', { address: candidate.ip }), { status: 403 });
  await assert.rejects(hub(prefix + 'add', 'POST', { ...candidate, host: candidate.ip }), {
    status: 403,
  });
  await assert.rejects(hub(prefix + 'network?address=10.10.1.1'), { status: 403 });
  assert.equal(calls.length, 3);
  for (const role of ['operator', 'viewer']) {
    const user = await client(role);
    await assert.rejects(user.hub(prefix + 'network'), { status: 403 });
    await assert.rejects(user.hub(prefix + 'scan', 'POST', {}), { status: 403 });
    await assert.rejects(user.hub(prefix + 'add', 'POST', candidate), { status: 403 });
    assert.equal(user.calls.length, 0);
  }
});

test('monitoring reads only an admin’s cloud and configured hubs for supported periods', async () => {
  const { api, calls, cloud, hub, routes, membership, account } = await client();
  const remote = '/homes/' + id + '/hub';
  const second: WireObject = { ...membership, id, name: 'Дача' };
  routes['GET /homes'] = () => ok({ homes: [membership, second] });
  await api.homes();
  for (const period of ['live', 'hour', 'day', 'week']) {
    const path = '/system/metrics?period=' + period;
    await api.portal(null, 'cloud', path);
    assert.equal(calls.at(-1)!.key, 'GET ' + path);
    await api.portal(id, 'cloud', remote + path);
    assert.equal(calls.at(-1)!.key, 'GET ' + remote + path);
  }
  const path = '/system/metrics?period=live';
  calls.length = 0;
  await assert.rejects(cloud(remote + path), { status: 403 });
  await assert.rejects(hub(path), { status: 403 });
  for (const prefix of ['', base + '/hub']) {
    for (const query of ['period=month', 'period=week?period=day', 'period=live&x=1', 'other=day'])
      await assert.rejects(cloud(prefix + '/system/metrics?' + query), { status: 403 });
    await assert.rejects(cloud(prefix + path, 'POST', {}), { status: 403 });
  }
  assert.equal(calls.length, 0);

  const pending = Promise.withResolvers();
  routes['GET ' + remote + path] = () => pending.promise;
  const delayed = api.portal(id, 'cloud', remote + path);
  second.canConfigure = false;
  await api.homes();
  pending.resolve(ok({ period: 'live' }));
  await assert.rejects(delayed, { status: 403 });
  await assert.rejects(api.portal(id, 'cloud', remote + path), { status: 403 });

  // Home ownership alone never grants global monitoring access.
  account.isAdmin = false;
  await api.refreshAccount();
  calls.length = 0;
  await assert.rejects(cloud(path), { status: 403 });
  await assert.rejects(cloud(base + '/hub' + path), { status: 403 });
  assert.equal(calls.length, 0);
});

test('roles restrict admin configuration, security, valve opening and custom scenes', async () => {
  for (const role of ['operator', 'viewer']) {
    const { api, calls, cloud, hub, routes, membership } = await client(role);
    for (const path of [
      '/admin/users',
      '/system/update',
      '/system/logs',
      '/system/metrics?period=live',
      base + '/hub/system/metrics?period=live',
      base + '/telegram',
    ])
      await assert.rejects(cloud(path), { status: 403 });
    await assert.rejects(cloud('/homes', 'POST', {}), { status: 403 });
    await assert.rejects(cloud(base + '/firmware', 'POST', new ArrayBuffer(300)), { status: 403 });
    await assert.rejects(hub('/scenes/test', 'PUT', {}), { status: 403 });
    await assert.rejects(hub('/devices/fcplcn-1/service/config'), { status: 403 });
    const valve = '/devices/fcplcn-1/service/controllers/leaks/valve';
    const arm = '/devices/fcplcn-1/commands';
    await assert.rejects(hub(valve, 'POST', { open: true }), { status: 403 });
    await assert.rejects(hub(arm, 'POST', { controller: 'security' }), { status: 403 });
    assert.equal(calls.length, 0);
    membership.securityControl = true;
    await api.homes();
    if (role === 'operator') {
      await hub(valve, 'POST', { open: false });
      await hub(arm, 'POST', { controller: 'security' });
    } else {
      await assert.rejects(hub(valve, 'POST', { open: false }), { status: 403 });
      await assert.rejects(hub(arm, 'POST', { controller: 'security' }), { status: 403 });
    }
    routes['GET ' + base + '/hub/overview'] = () =>
      ok({
        product: { name: 'FCPLCn' },
        broker: { connected: true, password: 'redact' },
        scenes: { definitions: [{ id: 'open', actions: [{ controller: 'leaks', value: true }] }] },
        commands: [],
        devices: [],
        private: 'redact',
      });
    const snapshot = await hub('/overview');
    assert.ok(!JSON.stringify(snapshot).includes('redact'));
    await assert.rejects(hub('/scenes/open/run', 'POST', {}), { status: 403 });
    await cloud('/notifications/read', 'PATCH', {});
  }
});

test('portal rejects a delayed response after losing membership, role or session', async () => {
  for (const loss of ['membership', 'admin', 'logout']) {
    const { api, routes, account, cloud } = await client();
    const pending = Promise.withResolvers();
    routes['GET ' + base + '/telegram'] = () => pending.promise;
    const delayed = cloud(base + '/telegram');
    if (loss === 'logout') await api.logout();
    else {
      if (loss === 'membership') routes['GET /homes'] = () => ok({ homes: [] });
      else account.isAdmin = false;
      await api.refreshAccount();
    }
    pending.resolve(ok({ value: 'redact' }));
    await assert.rejects(delayed, { status: loss === 'logout' ? 401 : 403 });
  }
});

test('account changes rotate native credentials, forget the saved password and ignore old 401s', async () => {
  const { routes, calls, cloud, account } = await client();
  const next = '__Host-fcplcn_cloud=' + 'b'.repeat(43);
  const nextCsrf = 'y'.repeat(43);
  const pending = Promise.withResolvers();
  routes['GET /notifications'] = () => pending.promise;
  const old = cloud('/notifications');
  routes['POST /auth/account'] = () => session({ ...account, username: 'changed' }, next, nextCsrf);
  let count = 0;
  const data = await cloud('/auth/account', 'POST', { username: 'changed' }, undefined, {
    forget: async () => count++,
  });
  assert.equal(data.user.username, 'changed');
  assert.equal(count, 1);
  assert.ok(!JSON.stringify(data).includes(nextCsrf));
  pending.resolve({ status: 401 });
  await assert.rejects(old, { code: 'ABORTED' });
  routes['POST /auth/totp/setup'] = () =>
    ok({
      secret: 'one-time',
      cookie: next,
      nested: { csrfToken: nextCsrf, echoed: next },
    });
  const reply = await cloud('/auth/totp/setup', 'POST', {});
  assert.equal(reply.secret, 'one-time');
  assert.ok(!JSON.stringify(reply).includes(nextCsrf));
  assert.ok(!JSON.stringify(reply).includes(next));
  assert.equal(calls.at(-1)!.headers.Cookie, next);
  assert.equal(calls.at(-1)!.headers['X-FCPLCN-CSRF'], nextCsrf);
});

test('a concurrent session poll does not expire an account rotating its cookie', async () => {
  const { api, cloud, account, routes, calls } = await client();
  const check = Promise.withResolvers(),
    change = Promise.withResolvers();
  routes['GET /session'] = () => check.promise;
  routes['POST /auth/account'] = () => change.promise;
  const pending = api.refreshAccount();
  const updating = cloud('/auth/account', 'POST', { username: 'changed' });
  check.resolve(ok({ authenticated: false }));
  assert.equal((await pending).user.id, id);
  assert.equal((await api.refreshAccount()).user.id, id);
  assert.equal(calls.filter((c) => c.key === 'GET /session').length, 1);
  change.resolve(
    session(
      { ...account, username: 'changed' },
      '__Host-fcplcn_cloud=' + 'c'.repeat(43),
      'b'.repeat(43),
    ),
  );
  assert.equal((await updating).user.username, 'changed');
});

test('invitations must belong to the current account server and pass explicit confirmation', async () => {
  const { api, calls } = await client();
  const token = 'i'.repeat(43);
  const other = 'https://other.example.test';
  await assert.rejects(api.invitation(other, token));
  await assert.rejects(api.enroll({ origin: other, token, mode: 'invite', existing: true }));
  await assert.rejects(api.enroll({ origin, token, mode: 'invite' }));
  await assert.rejects(api.invitation(origin, token + '?'));
  assert.equal(calls.length, 0);
});

test('binary upload enforces app size, preserves bytes, cancellation releases the write lock', async () => {
  const { cloud, calls, routes } = await client();
  const path = base + '/firmware';
  for (const value of [{}, [1, 2], new ArrayBuffer(287), new ArrayBuffer(6 * 1024 * 1024 + 1)])
    await assert.rejects(cloud(path, 'POST', value), { status: 403 });
  assert.equal(calls.length, 0);
  const bytes = new Uint8Array(300).fill(0xe9);
  const controller = new AbortController();
  const progress: number[] = [];
  routes['POST ' + path] = ({ progress, signal }) =>
    new Promise((_, reject) => {
      progress(15);
      signal.addEventListener('abort', () => reject(signal.reason));
    });
  const sending = cloud(path, 'POST', bytes.buffer, controller.signal, {
    progress: (value: number) => progress.push(value),
  });
  await assert.rejects(cloud('/admin/users', 'POST', {}), /Дождитесь/);
  assert.deepEqual(progress, [15]);
  assert.deepEqual(calls[0].body, Buffer.from(bytes));
  assert.equal(calls[0].headers['Content-Length'], String(bytes.length));
  assert.equal(calls[0].headers['Content-Type'], 'application/octet-stream');
  controller.abort();
  await assert.rejects(sending, { code: 'ABORTED' });
  await cloud('/admin/users', 'POST', {});
});

test('admin log preview is text, saving uses fixed names and never overwrites a file', async (t) => {
  const downloads = await mkdtemp(join(tmpdir(), 'home-logs-'));
  t.after(() => rm(downloads, { recursive: true, force: true }));
  const { cloud, routes } = await client();
  const path = '/system/logs/2026-12-10';
  routes['GET ' + path] = () => ok('text');
  routes['GET ' + path + '?download=1'] = () => ok('full log');
  assert.equal(await cloud(path), 'text');
  const existing = 'FCPLCn-cloud-2026-12-10.log';
  await writeFile(join(downloads, existing), 'old');
  const result = await cloud(path + '?download=1', 'GET', undefined, undefined, { downloads });
  assert.equal(result.filename, 'FCPLCn-cloud-2026-12-10 (1).log');
  assert.equal(await readFile(join(downloads, existing), 'utf8'), 'old');
  assert.equal(await readFile(join(downloads, result.filename), 'utf8'), 'full log');
});

test('only the dedicated PLC download saves the full private backup and returns a basename', async (t) => {
  const downloads = await mkdtemp(join(tmpdir(), 'home-plc-'));
  t.after(() => rm(downloads, { recursive: true, force: true }));
  const { api, hub, calls, routes } = await client();
  const deviceId = 'fcplcn-office';
  const path = '/devices/' + deviceId + '/service/config/backup';
  const key = 'GET ' + base + '/hub' + path;
  const boardId = 'kincony-b8';
  const document: WireObject = {
    format: 'fcplcn-config',
    product: product.name,
    version: 10,
    sourceDeviceId: deviceId,
    boardId,
    config: {
      device: { name: '../untrusted' },
      hardware: { boardId },
      wifi: { ap: { password: 'ap-secret' }, sta: { password: 'station-secret' } },
      linux: { password: 'broker-secret' },
      ethernet: {},
      time: {},
    },
    user: { username: 'admin', salt: '0123', hash: '4567' },
    controllers: { sockets: { enabled: false, items: [] } },
  };
  routes[key] = () => ok(document);
  const save = () => api.savePlcBackup(home, deviceId, downloads, product.name);
  await assert.rejects(hub(path), { status: 403 });
  assert.equal(calls.length, 0);
  await writeFile(join(downloads, 'FCPLCn-office-config.json'), 'old');
  const name = await save();
  assert.equal(name, 'FCPLCn-office-config (1).json');
  assert.equal(calls[0].key, key);
  assert.equal(await readFile(join(downloads, 'FCPLCn-office-config.json'), 'utf8'), 'old');
  const file = join(downloads, name);
  assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), document);
  if (process.platform !== 'win32') assert.equal((await stat(file)).mode & 0o077, 0);
  routes[key] = () => ok({ ...document, sourceDeviceId: 'fcplcn-other' });
  await assert.rejects(save(), /неполную конфигурацию/);
  routes[key] = () => ok({ ...document, extra: 'я'.repeat(17000) });
  await assert.rejects(save(), /32 КБ/);
  delete document.config.wifi.ap.password;
  routes[key] = () => ok(document);
  await assert.rejects(save(), /неполную конфигурацию/);
  assert.equal((await readdir(downloads)).length, 2);
});

test('PLC backup refuses invalid targets and revoked permissions before creating a file', async (t) => {
  const downloads = await mkdtemp(join(tmpdir(), 'home-plc-access-'));
  t.after(() => rm(downloads, { recursive: true, force: true }));
  const deviceId = 'fcplcn-demo';
  for (const role of ['operator', 'viewer']) {
    const { api, calls } = await client(role);
    await assert.rejects(api.savePlcBackup(home, deviceId, downloads, product.name), {
      status: 403,
    });
    assert.equal(calls.length, 0);
  }
  const { api, calls, routes, membership } = await client();
  const save = (target: unknown) => api.savePlcBackup(home, target, downloads, product.name);
  for (const target of [null, [deviceId], 'fcplcn-../demo', 'fcplcn-demo/other', 'fcplcn-\n'])
    await assert.rejects(save(target), { status: 403 });
  await assert.rejects(api.savePlcBackup(id, deviceId, downloads, product.name), { status: 403 });
  assert.equal(calls.length, 0);
  const pending = Promise.withResolvers();
  routes['GET ' + base + '/hub/devices/' + deviceId + '/service/config/backup'] = () =>
    pending.promise;
  const saving = save(deviceId);
  await assert.rejects(save(deviceId), /Дождитесь/);
  membership.canConfigure = false;
  await api.homes();
  pending.resolve(ok({}));
  await assert.rejects(saving, { status: 403 });
  await assert.rejects(save(deviceId), { status: 403 });
  assert.equal(calls.length, 2);
  assert.deepEqual(await readdir(downloads), []);
});

test('PLC profile arrays and controller authentication remain distinct from cloud login', async () => {
  const { hub, routes, cloud } = await client();
  const service = '/devices/fcplcn-1/service/';
  const profiles = [{ id: 'kincony-b8' }, { id: 'kincony-b16' }];
  routes['GET ' + base + '/hub' + service + 'board-profiles'] = () => ok(profiles);
  assert.deepEqual(await hub(service + 'board-profiles'), profiles);
  routes['GET ' + base + '/hub' + service + 'status'] = () => ({ status: 401 });
  await assert.rejects(hub(service + 'status'), { code: 'PLC_LOGIN', status: 401 });
  assert.deepEqual(await cloud('/notifications'), { ok: true });
  routes['GET /session'] = () => ok({ authenticated: false });
  await assert.rejects(hub(service + 'status'), { code: 'SESSION_EXPIRED' });
  await assert.rejects(cloud('/notifications'), { code: 'SESSION_EXPIRED' });
});
