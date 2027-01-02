/**
 * @file cloud.test.cts
 * @brief Cloud protocol, permissions and command consistency tests.
 */
'use strict';
import type { WireObject, Channel, Scene, Dashboard } from '../model.js';
import type { mountTiles } from '../renderer/tiles.js';

const { test }: typeof import('node:test') = require('node:test');
const assert: typeof import('node:assert/strict') = require('node:assert/strict');
const {
  mkdtemp,
  readdir,
  readFile,
  rm,
  writeFile,
}: typeof import('node:fs/promises') = require('node:fs/promises');
const { tmpdir }: typeof import('node:os') = require('node:os');
const { join }: typeof import('node:path') = require('node:path');
const { HomeCloud, illustrations } = require('../cloud.cts');
const { securitySummary } = require('../renderer/security.mts');

const credentials = {
  origin: 'https://cloud.example.test:8443',
  username: 'operator',
  password: 'test-secret',
};
const token = 'c'.repeat(43),
  csrf = 'x'.repeat(43);
const cookie = '__Host-fcplcn_cloud=' + token;
const userId = 'c3466274-8240-40bb-9969-a9ce18fef344';
const homeId = '00ed6ad2-bd56-4bc4-86c7-ac1a813c6ca5';
const plcId = 'fcplcn-112233445566';
const base = '/homes/' + homeId + '/hub';
const device = base + '/devices/' + plcId;
const light = plcId + '/lights/kitchen';
const thermostat = plcId + '/thermostats/floor';
/** @brief Capture the same target the user would see in a dashboard card. */
function selected(view: Dashboard, id: string) {
  const entry = [...view.devices, ...view.scenes].find((item) => item.id === id);
  assert.ok(entry?.commandBase);
  return entry.commandBase;
}
/** @brief Keep the close button's displayed target across background refreshes. */
function closeTap(view: Dashboard) {
  const id = plcId + '/leaks/tap';
  const entry = view.devices.find((item) => item.id === id);
  assert.ok(entry);
  return { id, open: false, commandBase: entry.closeBase };
}
const layoutPath = '/homes/' + homeId + '/tile-layout';
const moduleView = (items: WireObject[], data?: WireObject) => ({
  fresh: true,
  data: { enabled: true, revision: 11, items, ...data },
});
const temperature = {
  id: 'floor',
  name: 'Пол',
  enabled: true,
  sensorAvailable: true,
  temperatureC: 20,
  setpointC: 22,
  meteoId: 'ntc',
  relayId: 'rly-0/2',
  inputId: '',
  mode: 'heating',
  hysteresisC: 2,
};

interface Access {
  role?: string;
  securityControl?: boolean;
  isAdmin?: boolean;
  userData?: string;
}
/** @brief Prepare isolated test state and controlled service responses. */
function fixture({
  role = 'operator',
  securityControl = false,
  isAdmin = false,
  userData,
}: Access = {}) {
  const account = { id: userId, username: credentials.username, isAdmin, totpEnabled: true };
  const home: WireObject = {
    id: homeId,
    name: 'Дом',
    role,
    securityControl,
    canConfigure: isAdmin,
  };
  const plc: WireObject = {
    id: plcId,
    room: 'Кухня',
    name: 'Первый',
    online: true,
    status: 'online',
    bootId: 'boot1',
    management: { supported: true, busy: false },
    controllers: {
      lights: moduleView([{ id: 'kitchen', name: 'Свет', available: true, actual: false }]),
      security: moduleView([], { armed: false, triggered: false, readyToArm: true }),
      thermostats: moduleView([temperature]),
      leaks: moduleView([
        { id: 'tap', available: true, latched: false, sensors: [{ wet: true }], valveOpen: false },
      ]),
      meteo: moduleView([{ id: 'room', available: true, temperatureC: 18, humidityPct: 32 }]),
    },
    monitoring: {
      power: {
        fresh: true,
        enabled: true,
        items: [{ id: 'three', phasePresent: [true, true, false] }],
      },
      heating: {
        fresh: true,
        enabled: true,
        boilerAssigned: true,
        boilerActual: false,
        pumpAssigned: true,
        pumpActual: true,
      },
    },
  };
  const snapshot: WireObject = {
    cloud: { online: true },
    broker: { connected: true },
    devices: [plc],
    scenes: {
      definitions: [
        { id: 'light', revision: 4, actions: [] },
        { id: 'away', actions: [] },
        { id: 'heat', actions: [{ controller: 'heating', value: true }] },
        { id: 'water', actions: [{ controller: 'leaks', value: true }] },
      ],
      activeRun: null,
    },
  };
  const calls: WireObject[] = [];
  const routes: Record<string, (body: WireObject) => unknown> = {
    'POST /auth/login': () => ({
      status: 200,
      cookies: [
        'irrelevant=123',
        cookie + '; Path=/; HttpOnly; SameSite=Strict; Max-Age=86400; Secure',
      ],
      data: { user: account, authenticated: true, csrfToken: csrf },
    }),
    'GET /homes': () => ({ status: 200, data: { homes: [home] } }),
    'GET /session': () => ({
      status: 200,
      cookies: [cookie + '; Path=/; HttpOnly; SameSite=Strict; Max-Age=31536000; Secure'],
      data: { authenticated: true, user: account, csrfToken: csrf },
    }),
    ['GET ' + base + '/overview']: () => ({ status: 200, data: snapshot }),
    'POST /auth/logout': () => ({ status: 200, data: { ok: true } }),
  };
  const api = new HomeCloud(async (url: URL, options: WireObject) => {
    const key = options.method + ' ' + url.pathname.replace(/^\/api\/v1/, '') + url.search;
    const call = {
      key,
      path: url.pathname,
      headers: options.headers,
      origin: url.origin,
      body: options.body && JSON.parse(options.body),
    };
    calls.push(call);
    return structuredClone(await routes[key](call.body));
  }, userData);
  return { api, calls, routes, plc, snapshot, home, account };
}

test('login confines the session to HTTPS, handles MFA, hides tokens and forgets the session on logout', async () => {
  const { api, calls, routes } = fixture();
  for (const origin of [
    'http://cloud.example.test',
    'https://user:pass@cloud.example.test',
    'https://cloud.example.test/api',
    'https://cloud.example.test?x',
  ]) {
    await assert.rejects(api.login({ ...credentials, origin }), { code: 'INVALID_ORIGIN' });
  }
  assert.equal(calls.length, 0);
  const login = routes['POST /auth/login'];
  routes['POST /auth/login'] = () => ({
    status: 401,
    data: { error: 'Введите код приложения-аутентификатора или резервный код' },
  });
  await assert.rejects(api.login(credentials), { code: 'TOTP_REQUIRED' });
  routes['POST /auth/login'] = login;
  const account = await api.login({ ...credentials, totp: '123456' });
  assert.deepEqual(calls[1].body, {
    username: 'operator',
    password: 'test-secret',
    totp: '123456',
  });
  assert.equal(calls[1].headers.Cookie, undefined);
  assert.equal(calls[2].headers.Cookie, cookie);
  assert.deepEqual(Object.keys(account), ['user', 'homes']);
  assert.equal(account.homes[0].id, homeId);
  assert.equal(account.user.totpEnabled, true);
  await api.logout();
  assert.equal(calls.at(-1)!.headers['X-FCPLCN-CSRF'], csrf);
  assert.ok(
    calls.every(
      (call) => call.origin === credentials.origin && call.headers.Origin === credentials.origin,
    ),
  );
  await assert.rejects(api.snapshot(homeId), { code: 'SESSION_EXPIRED' });
  assert.equal(calls.length, 4);
});

test('home illustrations use the shared fixed catalog and only a confirmed PATCH changes the selected home', async () => {
  const { api, routes, calls, home } = fixture({ isAdmin: true, role: 'owner' });
  const selected = 'PATCH /homes/' + homeId + '/illustration';
  const other = { ...home, id: '6601db2f-b5ab-4ea6-92ad-0a0a9a7ce708', illustration: 'office' };
  routes['GET /homes'] = () => ({ status: 200, data: { homes: [home, other] } });
  routes[selected] = ({ illustration }) => {
    home.illustration = illustration;
    return { status: 200, data: { home: { ...home, internal: 'ignored' } } };
  };
  assert.ok(Object.isFrozen(illustrations));
  assert.deepEqual(illustrations, require('../../cloud/shared/home-illustrations.json'));
  assert.equal((await api.login(credentials)).homes[0].illustration, 'house');
  for (const illustration of Object.keys(illustrations)) {
    const saved = await api.setIllustration(homeId, illustration);
    assert.deepEqual(saved, { ...home, illustration });
    assert.equal(calls.at(-1)!.key, selected);
    assert.equal(calls.at(-1)!.headers.Cookie, cookie);
    assert.equal(calls.at(-1)!.headers['X-FCPLCN-CSRF'], csrf);
    assert.deepEqual(calls.at(-1)!.body, { illustration });
    assert.deepEqual(await api.homes(), [saved, other]);
  }
  home.illustration = 'https://invalid.test/image.svg';
  assert.equal((await api.homes())[0].illustration, 'house');
  const count = calls.length;
  for (const bad of [
    null,
    '',
    '__proto__',
    'constructor',
    ['sauna'],
    '<svg/>',
    'https://invalid.test/',
  ]) {
    await assert.rejects(api.setIllustration(homeId, bad), { code: 'INVALID_ILLUSTRATION' });
  }
  await assert.rejects(api.setIllustration(userId, 'house'), { code: 'FORBIDDEN' });
  assert.equal(calls.length, count);
});

test('older cloud versions and mismatched approvals cannot silently confirm a home picture', async () => {
  const { api, routes, calls, home } = fixture({ isAdmin: true });
  const route = 'PATCH /homes/' + homeId + '/illustration';
  await api.login(credentials);
  routes[route] = () => ({ status: 404, data: { error: 'Метод API не найден' } });
  await assert.rejects(api.setIllustration(homeId, 'office'), { code: 'UPDATE_REQUIRED' });
  routes[route] = () => ({ status: 404, data: { error: 'Дом не найден' } });
  await assert.rejects(api.setIllustration(homeId, 'office'), { code: 'FORBIDDEN' });
  for (const response of [
    home,
    { ...home, illustration: 'office' },
    { ...home, illustration: 'house', id: userId },
    { ...home, illustration: 'house', role: 'owner' },
  ]) {
    routes[route] = () => ({ status: 200, data: { home: response } });
    await assert.rejects(api.setIllustration(homeId, 'house'), { code: 'UNCONFIRMED' });
  }
  routes[route] = () => {
    throw new Error('test response lost');
  };
  await assert.rejects(api.setIllustration(homeId, 'sauna'), { code: 'UNCONFIRMED' });
  assert.equal(calls.filter((c) => c.key === route).length, 7);
});

test('home refresh clears old snapshot grants and drops inaccessible homes', async () => {
  const ordinary = fixture({ role: 'owner' });
  ordinary.home.canConfigure = true;
  await ordinary.api.login(credentials);
  await assert.rejects(ordinary.api.setIllustration(homeId, 'office'), { code: 'FORBIDDEN' });
  assert.equal(ordinary.calls.length, 2);

  const { api, routes, home, calls } = fixture({ isAdmin: true });
  await assert.rejects(api.homes(), { code: 'SESSION_EXPIRED' });
  await api.login(credentials);
  await api.snapshot(homeId);
  home.canConfigure = false;
  await api.homes();
  await assert.rejects(api.setIllustration(homeId, 'office'), { code: 'FORBIDDEN' });
  await assert.rejects(api.command(homeId, { id: light, value: true }), { code: 'STALE' });
  routes['GET /homes'] = () => ({ status: 200, data: { homes: [] } });
  assert.deepEqual(await api.homes(), []);
  await assert.rejects(api.snapshot(homeId), { code: 'FORBIDDEN' });
  await assert.rejects(api.setIllustration(homeId, 'office'), { code: 'FORBIDDEN' });
  assert.equal(calls.length, 5);
});

test('refresh follows global access changes while keeping the session in the main process', async () => {
  const { api, account, home, calls, routes } = fixture({ role: 'viewer' });
  await assert.rejects(api.refreshAccount(), { code: 'SESSION_EXPIRED' });
  await api.login(credentials);
  assert.equal(
    (await api.snapshot(homeId)).devices.find((d: WireObject) => d.id === light).writable,
    false,
  );
  account.isAdmin = home.canConfigure = home.securityControl = true;
  const promoted = await api.refreshAccount();
  assert.equal(calls.at(-2)!.headers.Cookie, cookie);
  assert.equal(promoted.user.isAdmin, true);
  assert.equal(promoted.homes[0].role, 'owner');
  assert.equal(JSON.stringify(promoted).includes(csrf), false);
  assert.equal(JSON.stringify(promoted).includes(token), false);
  await assert.rejects(api.command(homeId, { id: light, value: true }), { code: 'STALE' });
  assert.equal(
    (await api.snapshot(homeId)).devices.find((d: WireObject) => d.id === light).writable,
    true,
  );
  routes['PATCH /homes/' + homeId + '/illustration'] = ({ illustration }) => ({
    status: 200,
    data: { home: { ...home, illustration } },
  });
  assert.equal((await api.setIllustration(homeId, 'garage')).role, 'owner');
  const pending = Promise.withResolvers();
  routes['GET /admin/users'] = () => pending.promise;
  const directory = api.users();
  account.isAdmin = home.canConfigure = home.securityControl = false;
  const demoted = await api.refreshAccount();
  assert.equal(demoted.user.isAdmin, false);
  assert.equal(demoted.homes[0].role, 'viewer');
  pending.resolve({ status: 200, data: { users: [account], homes: [home] } });
  await assert.rejects(directory, { code: 'FORBIDDEN' });
  await assert.rejects(api.users(), { code: 'FORBIDDEN' });
  await assert.rejects(api.command(homeId, { id: light, value: true }), { code: 'STALE' });
  assert.equal(
    (await api.snapshot(homeId)).devices.find((d: WireObject) => d.id === light).writable,
    false,
  );
});

test('an anonymous or mismatched HTTP 200 session cannot silently change the account', async () => {
  for (const data of [
    { authenticated: false, user: null, csrfToken: null },
    { authenticated: true, user: { id: homeId }, csrfToken: csrf },
    { authenticated: true, user: { id: userId }, csrfToken: 'stale' },
  ]) {
    const { api, routes, calls } = fixture();
    await api.login(credentials);
    routes['GET /session'] = () => ({ status: 200, data });
    await assert.rejects(api.refreshAccount(), { code: 'SESSION_EXPIRED' });
    await assert.rejects(api.snapshot(homeId), { code: 'SESSION_EXPIRED' });
    assert.equal(calls.length, 3);
    await api.login(credentials);
    await api.logout();
  }
});

test('late account refresh cannot restore administrator privileges after demotion', async () => {
  const { api, account, home, routes } = fixture({ isAdmin: true });
  await api.login(credentials);
  const pending = Promise.withResolvers();
  const old = structuredClone(routes['GET /session']({}));
  const current = routes['GET /session'];
  routes['GET /session'] = () => pending.promise;
  const slow = api.refreshAccount();
  account.isAdmin = home.canConfigure = false;
  routes['GET /session'] = current;
  const demoted = await api.refreshAccount();
  pending.resolve(old);
  assert.deepEqual(await slow, demoted);
  await assert.rejects(api.users(), { code: 'FORBIDDEN' });
});

test('an unavailable archive is distinct from an unknown home or an unpaired hub', async () => {
  const { api, routes } = fixture({ role: 'viewer' });
  await api.login(credentials);
  await api.snapshot(homeId);
  const path = 'GET ' + device + '/heating/history?period=day';
  for (const status of [404, 503]) {
    routes[path] = () => ({ status, data: { error: 'internal error' } });
    await assert.rejects(api.history(homeId, plcId + '/heating', 'day'), {
      code: 'HISTORY_UNAVAILABLE',
    });
  }
  routes[path] = () => ({ status: 404, data: { error: 'Дом не найден' } });
  await assert.rejects(api.history(homeId, plcId + '/heating', 'day'), { code: 'FORBIDDEN' });
  routes['GET ' + base + '/overview'] = () => ({
    status: 503,
    data: { error: 'Хаб ещё не передал состояния' },
  });
  await assert.rejects(api.snapshot(homeId), { code: 'NO_SNAPSHOT' });
});

test('a late list response does not overwrite a confirmed image', async () => {
  const { api, home, routes } = fixture({ isAdmin: true });
  await api.login(credentials);
  const { promise, resolve } = Promise.withResolvers();
  routes['GET /homes'] = () => promise;
  const refresh = api.homes();
  routes['PATCH /homes/' + homeId + '/illustration'] = () => ({
    status: 200,
    data: { home: { ...home, illustration: 'garage' } },
  });
  const saved = await api.setIllustration(homeId, 'garage');
  resolve({ status: 200, data: { homes: [home] } });
  assert.deepEqual(await refresh, [saved]);
  assert.equal(saved.illustration, 'garage');
});

test('a viewer can read and replace only their own home layout without hub access or control rights', async () => {
  const { api, calls, routes } = fixture({ role: 'viewer' });
  let saved = { order: [], revision: 0 };
  routes['GET ' + layoutPath] = () => ({ status: 200, data: { ...saved, secret: 'private' } });
  routes['PATCH ' + layoutPath] = ({ order, revision }) => {
    saved = { order, revision: revision + 1 };
    return { status: 200, data: { ...saved, canConfigure: true } };
  };
  await api.login(credentials);
  await assert.rejects(api.tileLayout(userId), { code: 'FORBIDDEN' });
  await assert.rejects(api.saveTileLayout(userId, saved), { code: 'FORBIDDEN' });
  assert.equal(calls.length, 2);
  assert.deepEqual(await api.tileLayout(homeId), saved);
  assert.equal(calls.at(-1)!.path, '/api/v1' + layoutPath);
  assert.equal(calls.at(-1)!.body, undefined);
  const order = [
    thermostat,
    light,
    plcId + '/security/alarm',
    plcId + '/meteo/room',
    plcId + '/power/three',
    plcId + '/heating/automation',
    plcId + '/leaks/tap',
    plcId + '/irrigation/garden',
    plcId + '/tanks/upper',
    'fcplcn-other/sockets/tv',
  ];
  assert.deepEqual(await api.saveTileLayout(homeId, { order, revision: 0 }), {
    order,
    revision: 1,
  });
  const write = calls.at(-1);
  assert.ok(write);
  assert.equal(write.key, 'PATCH ' + layoutPath);
  assert.equal(write.path, '/api/v1' + layoutPath);
  assert.equal(write.headers.Cookie, cookie);
  assert.equal(write.headers['X-FCPLCN-CSRF'], csrf);
  assert.deepEqual(write.body, { order, revision: 0 });
  assert.deepEqual(await api.tileLayout(homeId), { order, revision: 1 });
  assert.deepEqual(await api.saveTileLayout(homeId, { order: [], revision: 1 }), {
    order: [],
    revision: 2,
  });
  assert.ok(calls.every((call) => !call.path.includes('/hub')));
  const { devices } = await api.snapshot(homeId);
  assert.ok(devices.every((device: Channel) => !device.writable));
  await assert.rejects(api.command(homeId, { id: light, value: true }), { code: 'FORBIDDEN' });
});

test('tile layout validates the full list and revision in requests and replies', async () => {
  const { api, calls, routes } = fixture();
  await api.login(credentials);
  const order = Array.from({ length: 2048 }, (_, i) => plcId + '/lights/channel_' + i);
  order[0] = 'fcplcn-' + 'A'.repeat(96) + '/sockets/' + 'b'.repeat(32);
  const invalid = [
    null,
    {},
    { order: 'lights', revision: 0 },
    ...[-1, 0.1, '1', null, undefined, 2147483648].map((revision) => ({ order: [], revision })),
    ...[
      [light, light],
      [null],
      Array(1),
      [plcId + '/relay/1'],
      [plcId + '/lights/../admin'],
      [plcId + '/heating'],
      [plcId + '/lights/' + 'a'.repeat(33)],
      ['fcplcn-' + 'a'.repeat(97) + '/lights/x'],
      [...order, light],
    ].map((order) => ({ order, revision: 0 })),
  ];
  for (const payload of [
    ...invalid,
    { order: [], revision: 0, userId },
    { order: [], revision: 2147483647 },
  ])
    await assert.rejects(api.saveTileLayout(homeId, payload), { code: 'INVALID_LAYOUT' });
  assert.equal(calls.length, 2);
  for (const data of invalid) {
    routes['GET ' + layoutPath] = () => ({ status: 200, data });
    await assert.rejects(api.tileLayout(homeId), /порядок плиток/);
  }
  routes['PATCH ' + layoutPath] = () => ({ status: 200, data: { order, revision: 2147483647 } });
  assert.deepEqual(await api.saveTileLayout(homeId, { order, revision: 2147483646 }), {
    order,
    revision: 2147483647,
  });
});

test('layout requests distinguish an old cloud, revoked access, and concurrent edits', async () => {
  const { api, calls, routes } = fixture();
  await api.login(credentials);
  for (const [status, error, code] of [
    [404, 'Метод API не найден', 'UPDATE_REQUIRED'],
    [405, '', 'UPDATE_REQUIRED'],
    [501, '', 'UPDATE_REQUIRED'],
    [404, 'Дом не найден', 'FORBIDDEN'],
    [403, '', 'FORBIDDEN'],
    [409, '', 'STALE'],
  ]) {
    routes['GET ' + layoutPath] = routes['PATCH ' + layoutPath] = () => ({
      status,
      data: error ? { error } : undefined,
    });
    const count = calls.length;
    await assert.rejects(api.tileLayout(homeId), { code });
    await assert.rejects(api.saveTileLayout(homeId, { order: [light], revision: 1 }), { code });
    assert.equal(calls.length, count + 2);
  }
  routes['GET ' + layoutPath] = () => ({ status: 503 });
  await assert.rejects(api.tileLayout(homeId), /порядок плиток/);
});

test('a layout save needs the exact order and next revision, with no retry on ambiguous failure', async () => {
  const { api, calls, routes } = fixture();
  await api.login(credentials);
  const order = [light, thermostat];
  const payload = { order, revision: 3 };
  const patch = 'PATCH ' + layoutPath;
  for (const response of [
    { status: 200, data: { order: [light], revision: 4 } },
    { status: 200, data: { order: [thermostat, light], revision: 4 } },
    { status: 200, data: { order, revision: 3 } },
    { status: 200, data: { order, revision: 5 } },
    { status: 202, data: { order, revision: 4 } },
    { status: 503 },
    null,
  ]) {
    routes[patch] = () => {
      if (!response) throw new Error('test response lost');
      return response;
    };
    const count = calls.length;
    await assert.rejects(api.saveTileLayout(homeId, payload), {
      code: 'UNCONFIRMED',
      message: /порядок плиток/,
    });
    assert.equal(calls.length, count + 1);
  }
});

test('a delayed personal layout is discarded after membership or session loss', async () => {
  const { api, routes } = fixture();
  await api.login(credentials);
  const read = Promise.withResolvers();
  const write = Promise.withResolvers();
  routes['GET ' + layoutPath] = () => read.promise;
  routes['PATCH ' + layoutPath] = () => write.promise;
  const pendingRead = api.tileLayout(homeId);
  const pendingWrite = api.saveTileLayout(homeId, { order: [light], revision: 1 });
  routes['GET /homes'] = () => ({ status: 200, data: { homes: [] } });
  await api.homes();
  read.resolve({ status: 200, data: { order: [light], revision: 1 } });
  await assert.rejects(pendingRead, { code: 'FORBIDDEN' });
  await api.logout();
  write.resolve({ status: 200, data: { order: [light], revision: 2 } });
  await assert.rejects(pendingWrite, { code: 'SESSION_EXPIRED' });
});

test('scroll position stays local, persists across restarts and is scoped to cloud, user and home', async (t) => {
  const userData = await mkdtemp(join(tmpdir(), 'fcplcn-positions-'));
  t.after(() => rm(userData, { recursive: true, force: true }));
  const { api, home, routes, calls } = fixture({ userData, role: 'viewer' });
  const other = { ...home, id: 'cab81693-9073-460e-b008-2cf064abe142' };
  routes['GET /homes'] = () => ({ status: 200, data: { homes: [home, other] } });
  await api.login(credentials);
  assert.equal(await api.tilePosition(homeId), 0);
  await Promise.all([2, 0, 2047].map((position) => api.setTilePosition(homeId, position)));
  assert.equal(await api.tilePosition(homeId), 2047);
  assert.equal(await api.tilePosition(other.id), 0);
  assert.equal(calls.length, 2);
  const directory = join(userData, 'tile-positions');
  const files = await readdir(directory);
  assert.equal(files.length, 1);
  assert.match(files[0], /^[a-f0-9]{64}\.json$/);
  assert.equal(await readFile(join(directory, files[0]), 'utf8'), '2047');
  const lastScroll = api.setTilePosition(homeId, 17);
  await api.logout();
  assert.equal(await readFile(join(directory, files[0]), 'utf8'), '17');
  await lastScroll;
  await assert.rejects(api.tilePosition(homeId), { code: 'SESSION_EXPIRED' });
  const next = fixture({ userData });
  await next.api.login({ ...credentials, origin: 'https://other.example.test' });
  assert.equal(await next.api.tilePosition(homeId), 0);
  await next.api.logout();
  next.account.id = 'b3743573-0080-4b54-8341-96669ab2c324';
  await next.api.login(credentials);
  assert.equal(await next.api.tilePosition(homeId), 0);
  await next.api.setTilePosition(homeId, 99);
  await next.api.logout();
  next.account.id = userId;
  await next.api.login(credentials);
  assert.equal(await next.api.tilePosition(homeId), 17);
});

test('scroll positions reject invalid writes and fall back safely on damaged local data', async (t) => {
  const userData = await mkdtemp(join(tmpdir(), 'fcplcn-positions-'));
  t.after(() => rm(userData, { recursive: true, force: true }));
  const { api, calls } = fixture({ userData });
  await assert.rejects(api.setTilePosition(homeId, 10), { code: 'SESSION_EXPIRED' });
  await api.login(credentials);
  await assert.rejects(api.tilePosition(userId), { code: 'FORBIDDEN' });
  await assert.rejects(api.setTilePosition(userId, 5), { code: 'FORBIDDEN' });
  for (const bad of [null, undefined, '5', {}, [1], 0.1, -1, 2048, NaN, Infinity])
    await assert.rejects(api.setTilePosition(homeId, bad), { code: 'INVALID_POSITION' });
  assert.deepEqual(await readdir(userData), []);
  await api.setTilePosition(homeId, 3);
  const directory = join(userData, 'tile-positions');
  const [file] = await readdir(directory);
  for (const damaged of ['', '{}', '2048', '-2', '1.1', '"7"']) {
    await writeFile(join(directory, file), damaged);
    assert.equal(await api.tilePosition(homeId), 0);
  }
  await api.setTilePosition(homeId, 8);
  assert.equal(await api.tilePosition(homeId), 8);
  assert.equal(calls.length, 2);
});

test('viewer cannot act, browse the directory, or access an unrelated home', async () => {
  const { api, calls } = fixture({ role: 'viewer', securityControl: true });
  await api.login(credentials);
  const snapshot = await api.snapshot(homeId);
  assert.ok(
    snapshot.devices.length &&
      snapshot.devices.every((d: WireObject) => !d.writable && !d.setpointWritable),
  );
  assert.ok(snapshot.scenes.every((s: Scene) => !s.writable));
  await assert.rejects(api.command(homeId, { id: light, value: true }), { code: 'FORBIDDEN' });
  await assert.rejects(api.command(homeId, { sceneId: 'light' }), { code: 'FORBIDDEN' });
  await assert.rejects(api.events(userId), { code: 'FORBIDDEN' });
  await assert.rejects(api.snapshot(homeId + '/../../admin'), { code: 'FORBIDDEN' });
  await assert.rejects(api.users(), { code: 'FORBIDDEN' });
  assert.equal(calls.length, 3);
});

test('scene projection leaves defaults to the hub palette and preserves user overrides', async () => {
  const { api, snapshot } = fixture();
  snapshot.scenes.definitions = [
    { id: 'home', appearance: { icon: 'coffee', color: 'violet' } },
    { id: 'away' },
    { id: 'prepare', appearance: { color: 'cyan' } },
    { id: 'scene-week', schedule: { enabled: true } },
  ];
  await api.login(credentials);
  const { scenes } = await api.snapshot(homeId);
  assert.deepEqual(scenes[0].appearance, { icon: 'coffee', color: 'violet' });
  assert.deepEqual(scenes[1].appearance, { icon: '', color: '' });
  assert.deepEqual(scenes[2].appearance, { icon: '', color: 'cyan' });
  assert.equal(scenes[3].schedule.enabled, true);
});

test('the dashboard exposes only public house confirmations, token label and sensor type', async () => {
  const { api, plc, snapshot } = fixture({ role: 'viewer' });
  plc.controllers.security.data.items = [
    { id: 'door', sensorType: 'reed', active: true, available: true, private: 'private' },
  ];
  snapshot.houseSecurity = {
    desiredArmed: true,
    busy: false,
    devices: [{ deviceId: plc.id, status: 'pending', name: 'Этаж', secret: 'private' }],
    lastEvent: { deviceId: plc.id, keyName: 'Ключ 2', at: '2026-01-03T08:18:00Z', uid: 'private' },
    private: 'private',
  };
  await api.login(credentials);
  const data = await api.snapshot(homeId);
  assert.equal(data.houseSecurity.devices[0].status, 'pending');
  assert.equal(data.houseSecurity.lastEvent.keyName, 'Ключ 2');
  assert.doesNotMatch(JSON.stringify(data.houseSecurity), /private/);
  const guard = data.devices.find((channel: Channel) => channel.controller === 'security');
  assert.equal(guard.zones[0].sensorType, 'reed');
  assert.equal(guard.writable, false);
  snapshot.cloud.online = false;
  const stale = await api.snapshot(homeId);
  assert.equal(stale.online, false);
  assert.equal(
    stale.devices.find((d: WireObject) => d.controller === 'security').zones[0].active,
    null,
  );
});

test('security details include only fresh inputs and no private sensor metadata', async () => {
  const { api, plc } = fixture({ securityControl: true });
  const controller = plc.controllers.security;
  Object.assign(controller.data, {
    armed: true,
    phase: 'alarm',
    sirenActual: true,
    alarmReason: 'Дверь',
    items: [
      {
        id: 'door',
        name: 'Вход',
        inputId: 'in-0/1',
        available: true,
        active: true,
        latched: true,
        private: 'hidden',
      },
    ],
  });
  await api.login(credentials);
  const read = async () =>
    (await api.snapshot(homeId)).devices.find((d: WireObject) => d.controller === 'security');
  const active = await read();
  assert.equal(active.siren, true);
  assert.equal(active.reason, 'Дверь');
  assert.deepEqual(active.zones, [
    { id: 'door', name: 'Вход', input: 'in-0/1', active: true, latched: true, error: '' },
  ]);
  controller.fresh = false;
  const offline = await read();
  assert.equal(offline.writable, false);
  assert.equal(offline.zones[0].active, null);
  assert.equal(offline.siren, null);
});

test('security uses the PLC phase during entry and still prioritizes an alarm on another PLC', async () => {
  const { api, plc, snapshot } = fixture();
  const guard = plc.controllers.security.data;
  Object.assign(guard, { armed: true, phase: 'entry_delay', triggered: true, sirenActual: false });
  await api.login(credentials);
  const dashboard = await api.snapshot(homeId);
  const entry = dashboard.devices.find((channel: Channel) => channel.controller === 'security');
  assert.equal(entry.triggered, false);
  assert.equal(entry.tile.module.data.triggered, false);
  assert.equal(entry.phase, 'entry_delay');
  assert.equal(securitySummary(dashboard).label, 'Время на снятие');

  const second = structuredClone(plc);
  second.id = 'fcplcn-other';
  snapshot.devices.push(second);
  const other = second.controllers.security;
  Object.assign(other.data, { phase: 'alarm', triggered: false });
  const label = async () => securitySummary(await api.snapshot(homeId)).label;
  assert.equal(await label(), 'Тревога');
  other.fresh = false;
  assert.equal(await label(), 'Время на снятие');
  guard.phase = 'alarm';
  assert.equal(await label(), 'Тревога');
  Object.assign(guard, { phase: 'disarmed', armed: false });
  snapshot.devices.pop();
  assert.equal(await label(), 'Охрана снята');
  delete guard.phase;
  assert.equal(await label(), 'Тревога'); // Legacy PLC with triggered only.
});

test('a background poll cannot redirect a pending water, heating, relay or security confirmation', async () => {
  const { api, calls, plc, heat, snapshot } = heatingFixture();
  const leak = plc.controllers.leaks.data;
  const tap = leak.items[0];
  Object.assign(tap, {
    relayId: 'rly-0/1',
    error: null,
    sensors: [{ id: 'floor', inputId: 'in-0/1', contact: 'no', name: 'Пол', wet: false }],
  });
  const security = plc.controllers.security.data;
  snapshot.houseSecurity = { desiredArmed: false, revision: 1, devices: [] };
  await api.login(credentials);
  const original = await api.snapshot(homeId);
  const guard = plcId + '/security/alarm';
  const valve = plcId + '/leaks/tap';
  for (const [id, change, key, value] of [
    [valve, leak, 'revision', 12],
    [valve, tap, 'relayId', 'rly-0/3'],
    [valve, plc, 'bootId', 'boot2'],
    [light, plc.controllers.lights.data, 'revision', 12],
    [guard, plc, 'connectionGeneration', 4],
    [guard, security, 'revision', 12],
    [guard, snapshot.houseSecurity, 'revision', 2],
    [heatingId, heat, 'revision', 13],
  ] as const) {
    const channel = original.devices.find((d: Channel) => d.id === id);
    const action = {
      id,
      commandBase: channel.commandBase,
      ...(id === valve ? { open: true } : { value: !channel.value }),
    };
    const previous = change[key];
    change[key] = value;
    await api.snapshot(homeId);
    await assert.rejects(api.command(homeId, action), { code: 'STALE' });
    change[key] = previous;
  }
  const away = original.scenes.find((s: Scene) => s.id === 'away');
  snapshot.houseSecurity.revision++;
  await api.snapshot(homeId);
  await assert.rejects(api.command(homeId, { sceneId: 'away', commandBase: away.commandBase }), {
    code: 'STALE',
  });
  assert.ok(calls.every(({ key }) => !key.startsWith('POST /homes/')));
});

test('a single PLC disarm carries its displayed boot and generation on supporting hubs', async () => {
  const { api, routes, calls, plc } = fixture({ securityControl: true });
  const alarm = plc.controllers.security.data;
  Object.assign(alarm, { armed: true, triggered: true, phase: 'alarm' });
  plc.connectionGeneration = 3;
  const id = plcId + '/security/alarm';
  routes['POST ' + device + '/commands'] = (body) => ({
    status: 200,
    data: { ...body, deviceId: plcId, status: 'applied' },
  });
  await api.login(credentials);
  for (const version of [undefined, 1]) {
    alarm.commandRevisionVersion = version;
    const commandBase = selected(await api.snapshot(homeId), id);
    await api.command(homeId, { id, value: false, commandBase });
    assert.deepEqual(calls.at(-1)!.body, {
      controller: 'security',
      itemId: 'alarm',
      value: false,
      ...(version && {
        target: { bootId: 'boot1', baseRevision: 11, connectionGeneration: 3 },
      }),
    });
  }
});

test('automation switches send the displayed target only when the PLC supports revision checks', async () => {
  for (const controller of ['thermostats', 'tanks', 'irrigation']) {
    const { api, routes, calls, plc } = fixture();
    const data = moduleView([{ id: 'zone', enabled: false }]);
    plc.controllers[controller] = data;
    routes['POST ' + device + '/commands'] = (body) => ({
      status: 200,
      data: { ...body, deviceId: plcId, status: 'applied' },
    });
    await api.login(credentials);
    for (const version of [undefined, 1]) {
      plc.controllers[controller].data.commandRevisionVersion = version;
      const id = plcId + '/' + controller + '/zone';
      const view = await api.snapshot(homeId);
      const channel = view.devices.find((d: Channel) => d.id === id);
      const action = { id, value: true, commandBase: channel.commandBase };
      assert.deepEqual(await api.command(homeId, action), { status: 'applied' });
      assert.deepEqual(calls.at(-1)!.body, {
        controller,
        itemId: 'zone',
        value: true,
        ...(version && { target: { bootId: 'boot1', baseRevision: 11 } }),
      });
      plc.controllers[controller].data.revision++;
      await api.snapshot(homeId);
      await assert.rejects(api.command(homeId, action), { code: 'STALE' });
      plc.controllers[controller].data.revision--;
    }
  }
});

test('only an admin can reopen a dry valve, with fresh readings and relay confirmation', async () => {
  const { api, calls, routes, plc } = fixture({ isAdmin: true, role: 'owner' });
  const controller = plc.controllers.leaks;
  const item = controller.data.items[0];
  const id = plcId + '/leaks/tap';
  item.relayId = 'rly-0/1';
  item.error = null;
  const sensor = { id: 'floor', inputId: 'in-0/1', contact: 'no', name: 'Пол', wet: false };
  item.sensors = [sensor];
  const route = 'POST ' + device + '/service/controllers/leaks/valve';
  const reply = (valveOpen: boolean) => ({
    status: 200,
    data: { ok: true, revision: 11, items: [{ id: 'tap', valveOpen }] },
  });
  routes[route] = () => reply(false);
  await api.login(credentials);
  const action = { id, open: true, commandBase: selected(await api.snapshot(homeId), id) };
  await assert.rejects(api.command(homeId, { id, open: true }), { code: 'STALE' });
  sensor.wet = true;
  await assert.rejects(api.command(homeId, action), { code: 'FORBIDDEN' });
  sensor.wet = false;
  controller.data.revision++;
  await assert.rejects(api.command(homeId, action), { code: 'STALE' });
  assert.ok(!calls.some((call) => call.key === route));
  controller.data.revision--;
  await assert.rejects(api.command(homeId, action), { code: 'UNCONFIRMED' });
  routes[route] = () => reply(true);
  assert.deepEqual(await api.command(homeId, action), { status: 'applied' });
  assert.deepEqual(calls.at(-1)!.body, {
    id: 'tap',
    open: true,
    baseRevision: 11,
    expectedBootId: 'boot1',
  });
  item.latched = true;
  item.closeSequence = 0;
  const pending = { id, open: true, commandBase: selected(await api.snapshot(homeId), id) };
  item.closeSequence++;
  await assert.rejects(api.command(homeId, pending), { code: 'STALE' });
  const fresh = { id, open: true, commandBase: selected(await api.snapshot(homeId), id) };
  assert.deepEqual(await api.command(homeId, fresh), { status: 'applied' });
  assert.deepEqual(calls.at(-1)!.body, {
    id: 'tap',
    open: true,
    baseRevision: 11,
    closeSequence: 1,
    expectedBootId: 'boot1',
  });
});

test('operators can close water on a wet alarm, viewers cannot move the valve', async () => {
  for (const role of ['operator', 'viewer']) {
    const { api, calls, routes } = fixture({ role });
    const id = plcId + '/leaks/tap';
    const route = 'POST ' + device + '/service/controllers/leaks/valve';
    routes[route] = () => ({
      status: 200,
      data: { ok: true, items: [{ id: 'tap', valveOpen: false }] },
    });
    await api.login(credentials);
    const displayed = closeTap(await api.snapshot(homeId));
    await assert.rejects(api.command(homeId, { id, open: true }), { code: 'FORBIDDEN' });
    const closing = api.command(homeId, displayed);
    if (role === 'viewer') {
      await assert.rejects(closing, { code: 'FORBIDDEN' });
      assert.ok(!calls.some((call) => call.key === route));
    } else {
      assert.deepEqual(await closing, { status: 'applied' });
      assert.deepEqual(calls.at(-1)!.body, { id: 'tap', open: false, expectedBootId: 'boot1' });
    }
  }
});

test('a background refresh cannot retarget the displayed emergency close button', async () => {
  const { api, calls, routes, plc } = fixture();
  const leaks = plc.controllers.leaks.data;
  const tap = leaks.items[0];
  const route = 'POST ' + device + '/service/controllers/leaks/valve';
  routes[route] = () => ({
    status: 200,
    data: { ok: true, items: [{ id: 'tap', valveOpen: false }] },
  });
  plc.connectionGeneration = 3;
  tap.relayId = 'rly-0/1';
  await api.login(credentials);
  const displayed = closeTap(await api.snapshot(homeId));
  // The main process has cached the new overview, but the renderer still awaits tile layout.
  for (const [object, key, replacement] of [
    [plc, 'bootId', 'boot2'],
    [plc, 'connectionGeneration', 4],
    [leaks, 'revision', 12],
    [tap, 'relayId', 'rly-0/3'],
  ] as const) {
    const saved = object[key];
    object[key] = replacement;
    await api.snapshot(homeId);
    await assert.rejects(api.command(homeId, displayed), { code: 'STALE' }, key);
    object[key] = saved;
  }
  plc.bootId = 'boot2';
  const updated = closeTap(await api.snapshot(homeId));
  await assert.rejects(api.command(homeId, { id: updated.id, open: false }), { code: 'STALE' });
  assert.ok(!calls.some((call) => call.key === route));
  assert.deepEqual(await api.command(homeId, updated), { status: 'applied' });
  assert.deepEqual(calls.at(-1)!.body, { id: 'tap', open: false, expectedBootId: 'boot2' });
});

test('emergency close survives a scene opening the same valve and changing leak readings', async () => {
  const { api, calls, routes, plc, snapshot } = fixture();
  const leaks = plc.controllers.leaks.data;
  const tap = leaks.items[0];
  const route = 'POST ' + device + '/service/controllers/leaks/valve';
  routes[route] = () => ({
    status: 200,
    data: { ok: true, items: [{ id: 'tap', valveOpen: false }] },
  });
  plc.connectionGeneration = 3;
  tap.relayId = 'rly-0/1';
  tap.sensors[0].wet = false;
  await api.login(credentials);
  const displayed = closeTap(await api.snapshot(homeId));
  const close = () => api.command(homeId, displayed);
  snapshot.scenes.activeRun = { id: 'r1', status: 'running' };
  tap.valveOpen = true;
  assert.deepEqual(await close(), { status: 'applied' });
  assert.deepEqual(calls.at(-1)!.body, { id: 'tap', open: false, expectedBootId: 'boot1' });

  await api.snapshot(homeId);
  tap.sensors[0].wet = true;
  tap.latched = true;
  tap.closeSequence = 1;
  assert.deepEqual(await close(), { status: 'applied' });
  for (const [object, key, replacement] of [
    [plc, 'bootId', 'boot2'],
    [plc, 'connectionGeneration', 4],
    [leaks, 'revision', 12],
    [tap, 'relayId', 'rly-0/3'],
  ] as const) {
    const saved = object[key];
    object[key] = replacement;
    await assert.rejects(close(), { code: 'STALE' });
    object[key] = saved;
  }
  assert.equal(calls.filter((call) => call.key === route).length, 2);
});

test('during a scene only valve closing remains available with a valid PLC and role', async () => {
  for (const role of ['owner', 'operator', 'viewer']) {
    const { api, calls, routes, plc, snapshot } = fixture({ role, isAdmin: role === 'owner' });
    const id = plcId + '/leaks/tap';
    const controller = plc.controllers.leaks;
    if (role === 'owner')
      Object.assign(controller.data.items[0], {
        relayId: 'rly-0/1',
        error: null,
        sensors: [{ id: 'floor', inputId: 'in-0/1', contact: 'no', name: 'Пол', wet: false }],
      });
    const route = 'POST ' + device + '/service/controllers/leaks/valve';
    routes[route] = () => ({
      status: 200,
      data: { ok: true, items: [{ id: 'tap', valveOpen: false }] },
    });
    await api.login(credentials);
    const read = async () =>
      (await api.snapshot(homeId)).devices.find((d: WireObject) => d.id === id);
    assert.equal((await read()).canOpen, role === 'owner');
    snapshot.scenes.activeRun = { id: 'r1', status: 'running' };
    const valve = await read();
    assert.equal(valve.canClose, role !== 'viewer');
    assert.equal(valve.canOpen, false);
    await assert.rejects(api.command(homeId, { id, open: true }), { code: 'FORBIDDEN' });
    await assert.rejects(api.command(homeId, { id: light, value: true }), { code: 'FORBIDDEN' });
    const close = () => api.command(homeId, { id, open: false, commandBase: valve.closeBase });
    if (role === 'viewer') await assert.rejects(close(), { code: 'FORBIDDEN' });
    else assert.deepEqual(await close(), { status: 'applied' });
    controller.fresh = false;
    await assert.rejects(close(), { code: 'FORBIDDEN' });
    assert.equal((await read()).canClose, false);
    controller.fresh = true;
    plc.management.supported = false;
    assert.equal((await read()).canClose, false);
    plc.management.supported = true;
    delete plc.bootId;
    assert.equal((await read()).canClose, false);
    assert.equal(calls.filter((c) => c.key === route).length, role === 'viewer' ? 0 : 1);
  }
});

test('editor, controller and dashboard share the emergency close slot during a dashboard scene', async () => {
  const valve = '/devices/' + plcId + '/service/controllers/leaks/valve';
  for (const source of ['dashboard', 'controller', 'editor', 'legacy-panel']) {
    const panel = source !== 'dashboard';
    for (const sceneFirst of [true, false]) {
      const { api, calls, routes, snapshot, plc } = fixture({ isAdmin: panel });
      const body = {
        id: 'tap',
        open: false,
        ...(source !== 'legacy-panel' && { expectedBootId: plc.bootId }),
      };
      const submitted = Promise.withResolvers<void>();
      const sceneReply = Promise.withResolvers();
      const valveReply = Promise.withResolvers();
      routes['POST ' + base + '/scenes/light/run'] = () => {
        snapshot.scenes.activeRun = { id: 'r1', status: 'running' };
        submitted.resolve();
        return sceneReply.promise;
      };
      routes['POST ' + base + valve] = () => valveReply.promise;
      await api.login(credentials);
      const displayed = await api.snapshot(homeId);
      const commandBase = selected(displayed, 'light');
      const action = closeTap(displayed);
      const scene = api.command(homeId, { sceneId: 'light', commandBase });
      await submitted.promise;
      const post = (path: string, value: WireObject) =>
        api.portal(homeId, 'hub', path, 'POST', value);
      const blocked = /предыдущей команды/;
      if (panel) {
        await assert.rejects(post(valve, { ...body, open: true }), blocked);
        await assert.rejects(post(valve, { ...body, extra: true }), blocked);
        await assert.rejects(post(valve, { ...body, expectedBootId: '' }), blocked);
        await assert.rejects(post('/devices/' + plcId + '/commands', body), blocked);
      }
      const close = panel ? post(valve, body) : api.command(homeId, action);
      await assert.rejects(post(valve, body), blocked);
      await assert.rejects(api.command(homeId, action), blocked);
      const finishScene = () => {
        snapshot.scenes.activeRun = null;
        sceneReply.resolve({
          status: 200,
          data: { id: 'r1', sceneId: 'light', status: 'completed' },
        });
        return scene;
      };
      const finishClose = async () => {
        const data = { ok: true, items: [{ id: 'tap', valveOpen: false }] };
        valveReply.resolve({ status: 200, data });
        assert.deepEqual(await close, panel ? data : { status: 'applied' });
      };
      await (sceneFirst ? finishScene() : finishClose());
      await assert.rejects(api.command(homeId, { id: light, value: true }), blocked);
      await (sceneFirst ? finishClose() : finishScene());
      assert.deepEqual(
        calls.filter((call) => call.key.endsWith(valve)).map((c) => c.body),
        [body],
      );
      assert.deepEqual(await api.command(homeId, action), { status: 'applied' });
    }
  }
});

test('a scene in one home does not change emergency close permissions or targets in another', async () => {
  const { api, calls, routes, home, snapshot, plc } = fixture();
  const other = { ...home, id: '6601db2f-b5ab-4ea6-92ad-0a0a9a7ce708', role: 'viewer' };
  const otherBase = '/homes/' + other.id + '/hub';
  const valve = '/devices/' + plcId + '/service/controllers/leaks/valve';
  const body = { id: 'tap', open: false, expectedBootId: plc.bootId };
  const fromPanel = () => api.portal(other.id, 'hub', valve, 'POST', body);
  const sceneReply = Promise.withResolvers();
  routes['GET /homes'] = () => ({ status: 200, data: { homes: [home, other] } });
  routes['GET ' + otherBase + '/overview'] = () => ({ status: 200, data: snapshot });
  routes['POST ' + base + '/scenes/light/run'] = () => sceneReply.promise;
  const data = { ok: true, items: [{ id: 'tap', valveOpen: false }] };
  routes['POST ' + otherBase + valve] = () => ({ status: 200, data });
  await api.login(credentials);
  const displayed = await api.snapshot(homeId);
  const commandBase = selected(displayed, 'light');
  const scene = api.command(homeId, { sceneId: 'light', commandBase });
  const viewer = closeTap(await api.snapshot(other.id));
  await assert.rejects(fromPanel(), { code: 'FORBIDDEN' });
  await assert.rejects(api.command(other.id, viewer), { code: 'FORBIDDEN' });
  await assert.rejects(api.portal(homeId, 'hub', otherBase + valve, 'POST', body), {
    code: 'FORBIDDEN',
  });
  other.role = 'operator';
  await api.homes();
  const operator = closeTap(await api.snapshot(other.id));
  await assert.rejects(api.command(other.id, closeTap(displayed)), { code: 'STALE' });
  assert.deepEqual(await fromPanel(), data);
  assert.deepEqual(await api.command(other.id, operator), { status: 'applied' });
  const writes = calls.filter((call) => call.key.endsWith(valve));
  assert.equal(writes.length, 2);
  for (const write of writes) {
    assert.equal(write.key, 'POST ' + otherBase + valve);
    assert.deepEqual(write.body, body);
  }
  sceneReply.resolve({ status: 200, data: { id: 'r1', sceneId: 'light', status: 'completed' } });
  await scene;
});

test('projection respects security and owner-only actions and omits stale measurements', async () => {
  const { api, snapshot } = fixture();
  await api.login(credentials);
  const { devices, scenes } = await api.snapshot(homeId);
  const byKind = (kind: string) => devices.find((d: WireObject) => d.controller === kind);
  assert.equal(byKind('security').writable, false);
  assert.equal(byKind('lights').writable, true);
  assert.equal(byKind('thermostats').setpointWritable, false);
  assert.equal(byKind('leaks').value, true);
  assert.equal(byKind('power').value, false);
  assert.equal(byKind('heating').value, true);
  assert.equal(byKind('meteo').temperatureC, 18);
  assert.deepEqual(
    scenes.filter((s: Scene) => s.writable).map((s: Scene) => s.id),
    ['light'],
  );
  snapshot.cloud.online = false;
  const offline = await api.snapshot(homeId);
  assert.ok(offline.devices.every((d: WireObject) => !d.online && !d.writable && d.value === null));
  assert.equal(
    offline.devices.find((d: WireObject) => d.controller === 'meteo').temperatureC,
    null,
  );
  assert.ok(offline.scenes.every((s: Scene) => !s.writable));
});

const heatingId = plcId + '/heating/automation';
const heatingRead = 'GET ' + device + '/service/controllers/heating';
const heatingCommand = 'POST ' + device + '/service/controllers/heating/enabled';
/** @brief Start with a writable heating module and known revision. */
function heatingFixture(access: Access = { role: 'owner', isAdmin: true }) {
  const instance = fixture(access);
  instance.plc.connectionGeneration = 3;
  const heat: WireObject = instance.plc.monitoring.heating;
  Object.assign(heat, { sceneControl: true, revision: 12, pumpActual: false });
  instance.routes[heatingRead] = () => ({ status: 200, data: heat });
  return { ...instance, heat };
}

test('Home rejects a different boot behind a cached overview and pins both service writes', async () => {
  for (const id of [heatingId, thermostat]) {
    const { api, heat, plc, routes, calls } = heatingFixture();
    const read =
      id === heatingId ? heatingRead : 'GET ' + device + '/service/controllers/thermostats';
    const write =
      id === heatingId ? heatingCommand : 'POST ' + device + '/service/controllers/thermostats';
    const config = id === heatingId ? heat : plc.controllers.thermostats.data;
    if (id === heatingId) heat.enabled = false;
    await api.login(credentials);
    const commandBase = selected(await api.snapshot(homeId), id);
    const action =
      id === heatingId ? { id, commandBase, value: true } : { id, commandBase, setpointC: 23 };
    const live = { ...config, expectedBootId: plc.bootId };
    routes[read] = () => ({ status: 200, data: live });
    routes[write] = () => ({ status: 409, data: { error: 'Перезапуск после чтения' } });
    for (const change of [
      { expectedBootId: 'boot2' },
      { revision: config.revision + 1 },
      { enabled: !config.enabled },
    ]) {
      Object.assign(live, change);
      await assert.rejects(api.command(homeId, action), { code: 'STALE' });
      Object.assign(live, config, { expectedBootId: plc.bootId });
    }
    assert.equal(calls.filter(({ key }) => key === write).length, 0);
    await assert.rejects(api.command(homeId, action), { code: 'STALE' });
    const writes = calls.filter(({ key }) => key === write);
    assert.equal(writes.length, 1, 'never retry without the boot after a conflict');
    assert.equal(writes[0].body.expectedBootId, 'boot1');
    assert.equal(writes[0].body.baseRevision, config.revision);
  }
});

test('heating switches automation even while idle, independently of boiler demand', async () => {
  const { api, heat, routes, calls } = heatingFixture();
  routes[heatingCommand] = ({ value }) => {
    Object.assign(heat, { enabled: value, revision: heat.revision + 1, boilerActual: false });
    return { status: 200, data: { ok: true, ...heat } };
  };
  await api.login(credentials);
  for (const value of [false, true]) {
    const snapshot = await api.snapshot(homeId);
    const channel = snapshot.devices.find((d: WireObject) => d.id === heatingId);
    assert.equal(channel.online, true);
    assert.equal(channel.writable, true);
    assert.equal(channel.actual, false);
    assert.equal(channel.value, !value);
    assert.equal(channel.tile.module.enabled, !value);
    if (!value) heat.boilerActual = true; // Demand may change between display and click.
    const baseRevision = heat.revision;
    const action = { id: heatingId, value, commandBase: channel.commandBase };
    assert.deepEqual(await api.command(homeId, action), { status: 'applied' });
    assert.equal(calls.at(-1)!.key, heatingCommand);
    assert.deepEqual(calls.at(-1)!.body, { value, baseRevision });
  }
});

test('heating requires administrative control and an unchanged, fresh PLC configuration', async () => {
  const action = { id: heatingId, value: false };
  for (const access of [{ role: 'operator' }, { role: 'viewer' }, { role: 'owner' }]) {
    const { api } = heatingFixture(access);
    await api.login(credentials);
    await api.snapshot(homeId);
    await assert.rejects(api.command(homeId, action), { code: 'FORBIDDEN' });
  }
  const { api, calls, plc, heat, snapshot } = heatingFixture();
  await api.login(credentials);
  for (const [object, key, value, code] of [
    [plc, 'bootId', 'boot2', 'STALE'],
    [plc, 'connectionGeneration', 4, 'STALE'],
    [heat, 'revision', 13, 'STALE'],
    [heat, 'enabled', false, 'STALE'],
    [heat, 'fresh', false],
    [heat, 'sceneControl', undefined],
    [heat, 'boilerAssigned', false],
    [heat, 'revision', 0],
    [plc.management, 'busy', true],
    [plc.management, 'supported', false],
    [snapshot.scenes, 'activeRun', { id: 'run' }],
  ] as const) {
    const commandBase = selected(await api.snapshot(homeId), heatingId);
    const previous = object[key];
    object[key] = value;
    await assert.rejects(api.command(homeId, { ...action, commandBase }), {
      code: code || 'FORBIDDEN',
    });
    object[key] = previous;
  }
  assert.equal(calls.filter(({ key }) => key.startsWith('POST /homes/')).length, 0);
});

test('heating shutdown needs confirmed automation and outputs, without retrying', async () => {
  const { api, heat, calls, routes } = heatingFixture();
  await api.login(credentials);
  let commandBase = selected(await api.snapshot(homeId), heatingId);
  const shutdown = () => api.command(homeId, { id: heatingId, value: false, commandBase });
  const response = {
    ok: true,
    enabled: false,
    revision: 13,
    boilerActual: false,
    pumpActual: false,
  };
  const failures = [
    { ok: false },
    { enabled: true },
    { revision: 14 },
    { boilerActual: null },
    { boilerActual: true },
    { pumpActual: true },
    { pumpActual: null, pumpRelayId: '' },
  ];
  for (const change of failures) {
    routes[heatingCommand] = () => ({ status: 200, data: { ...response, ...change } });
    await assert.rejects(shutdown(), { code: 'UNCONFIRMED' });
  }
  assert.equal(calls.filter(({ key }) => key === heatingCommand).length, failures.length);
  heat.pumpAssigned = false;
  commandBase = selected(await api.snapshot(homeId), heatingId);
  assert.deepEqual(await shutdown(), { status: 'applied' });
});

for (const [first, second] of [
  ['dashboard', 'dashboard'],
  ['hub', 'dashboard'],
  ['dashboard', 'cloud'],
] as const) {
  test(
    'a late ' + first + ' overview cannot replace the newer ' + second + ' revision',
    async () => {
      const { api, routes, calls, snapshot, plc } = fixture({ isAdmin: true, role: 'owner' });
      await api.login(credentials);
      const read = {
        dashboard: () => api.snapshot(homeId),
        hub: () => api.portal(homeId, 'hub', '/overview'),
        cloud: () => api.portal(homeId, 'cloud', base + '/overview'),
      };
      Object.assign(snapshot, { product: { name: 'FCPLCn' }, commands: [] });
      const old = structuredClone(snapshot);
      plc.controllers.lights.data.revision = 12;
      plc.controllers.lights.data.items[0].actual = true;
      const commandBase = selected(await api.snapshot(homeId), light);
      const overview = 'GET ' + base + '/overview';
      const normal = routes[overview];
      const delayed = Promise.withResolvers();
      routes[overview] = () => delayed.promise;
      const pending = read[first]();
      routes[overview] = normal;
      await read[second]();
      delayed.resolve({ status: 200, data: old });
      await pending;

      routes['POST ' + device + '/commands'] = (body) => ({
        status: 200,
        data: { ...body, deviceId: plcId, status: 'applied' },
      });
      await api.command(homeId, { id: light, value: false, commandBase });
      assert.deepEqual(calls.at(-1)!.body.target, { bootId: 'boot1', baseRevision: 12 });
    },
  );
}

test('overview reads and failures for one home preserve confirmed data for the other', async () => {
  const { api, routes, snapshot, home } = fixture();
  const other = '8565e5ee-887b-4bbd-9039-749b41026eca';
  routes['GET /homes'] = () => ({ status: 200, data: { homes: [home, { ...home, id: other }] } });
  await api.login(credentials);
  const delayed = Promise.withResolvers();
  routes['GET /homes/' + other + '/hub/overview'] = () => delayed.promise;
  const pending = api.snapshot(other);
  await api.snapshot(homeId);
  delayed.resolve({ status: 200, data: snapshot });
  await pending;
  routes['GET ' + base + '/overview'] = () => ({ status: 503, data: {} });
  await assert.rejects(api.snapshot(homeId));
  for (const id of [homeId, other]) {
    const route = 'GET /homes/' + id + '/hub/devices/' + thermostat + '/history?period=day';
    routes[route] = () => ({
      status: 200,
      data: { period: 'day', to: new Date().toISOString(), points: [] },
    });
    assert.deepEqual(await api.history(id, thermostat, 24), []);
  }
});

test('a relay command uses the selected boot and revision, with no silent retry or optimistic success', async () => {
  const { api, routes, calls, plc } = fixture();
  await api.login(credentials);
  const commandBase = selected(await api.snapshot(homeId), light);
  const command = 'POST ' + device + '/commands';
  const action = { id: light, value: true, commandBase };
  routes[command] = (body: WireObject) => ({
    status: 200,
    data: { ...body, deviceId: plcId, status: 'applied' },
  });
  assert.deepEqual(await api.command(homeId, action), { status: 'applied' });
  assert.deepEqual(calls.at(-1)!.body, {
    controller: 'lights',
    itemId: 'kitchen',
    value: true,
    target: { bootId: 'boot1', baseRevision: 11 },
  });
  assert.equal(calls.at(-1)!.headers['X-FCPLCN-CSRF'], csrf);
  await assert.rejects(api.command(homeId, { ...action, path: '/evil' }), { code: 'FORBIDDEN' });
  routes[command] = (body: WireObject) => ({
    status: 200,
    data: { ...body, deviceId: plcId, status: 'pending' },
  });
  await assert.rejects(api.command(homeId, action), { code: 'UNCONFIRMED' });
  routes[command] = () => {
    throw Error('socket error with sensitive information');
  };
  await assert.rejects(api.command(homeId, action), { code: 'UNCONFIRMED' });
  plc.bootId = 'boot2';
  await assert.rejects(api.command(homeId, action), { code: 'STALE' });
  assert.equal(calls.filter((c) => c.key === command).length, 3);
});

test('a background poll cannot rebase an open thermostat editor onto a different PLC state', async () => {
  const { api, routes, calls, plc } = fixture({ role: 'owner', isAdmin: true });
  plc.connectionGeneration = 3;
  const config = plc.controllers.thermostats.data;
  const path = device + '/service/controllers/thermostats';
  routes['GET ' + path] = () => ({ status: 200, data: config });
  routes['POST ' + path] = (body: WireObject) => ({
    status: 200,
    data: { ...body, ok: true, revision: config.revision + 1 },
  });
  await api.login(credentials);
  const original = (await api.snapshot(homeId)).devices.find((d: Channel) => d.id === thermostat);
  const action = {
    id: thermostat,
    setpointC: 23,
    commandBase: original.commandBase,
  };
  for (const [object, key, value] of [
    [config, 'revision', 12],
    [config.items[0], 'setpointC', 18],
    [plc, 'bootId', 'boot2'],
    [plc, 'connectionGeneration', 4],
  ] as const) {
    const previous = object[key];
    object[key] = value;
    await api.snapshot(homeId);
    await assert.rejects(api.command(homeId, action), { code: 'STALE' });
    object[key] = previous;
  }
  assert.equal(calls.filter((c) => c.key === 'POST ' + path).length, 0);
});

test('only an administrator can save the fresh thermostat configuration without replacing sibling channels', async () => {
  const { api, routes, calls, plc } = fixture({
    role: 'owner',
    isAdmin: true,
    securityControl: true,
  });
  const path = device + '/service/controllers/thermostats';
  const config = {
    ...plc.controllers.thermostats.data,
    items: [
      { ...temperature, minOnSeconds: 0, minOffSeconds: 180 },
      {
        ...temperature,
        id: 'air',
        name: 'Воздух',
        inputId: 'in-0/5',
        setpointC: 24,
        minOnSeconds: 86400,
        minOffSeconds: 12,
        relayId: 'rly-0/7',
      },
    ],
  };
  plc.controllers.thermostats.data.items = [...config.items];
  await api.login(credentials);
  const snapshot = await api.snapshot(homeId);
  assert.equal(
    snapshot.devices.find((d: WireObject) => d.id === thermostat).setpointWritable,
    true,
  );
  routes['GET ' + path] = () => ({ status: 200, data: config });
  routes['POST ' + path] = (body: WireObject) => ({
    status: 200,
    data: { ...body, ok: true, revision: 12 },
  });
  const action = { id: thermostat, setpointC: 22.5, commandBase: selected(snapshot, thermostat) };
  assert.deepEqual(await api.command(homeId, action), { status: 'applied' });
  const saved = calls.at(-1)!.body;
  assert.equal(saved.baseRevision, 11);
  assert.equal(saved.items[0].setpointC, 22.5);
  assert.equal(saved.items[0].enabled, undefined);
  assert.equal(saved.items[0].temperatureC, undefined);
  assert.equal(saved.items[1].setpointC, 24);
  assert.equal(saved.items[1].inputId, 'in-0/5');
  assert.deepEqual(
    saved.items.map((row: WireObject) => [row.minOnSeconds, row.minOffSeconds]),
    [
      [0, 180],
      [86400, 12],
    ],
  );
  config.items[1] = { ...config.items[1], minOffSeconds: 0.5 };
  await assert.rejects(api.command(homeId, action), { code: 'STALE' });
  config.items.pop();
  await assert.rejects(api.command(homeId, action), { code: 'STALE' });
  config.items = [...plc.controllers.thermostats.data.items];
  config.revision++;
  await assert.rejects(api.command(homeId, action), { code: 'STALE' });
  assert.equal(calls.filter((c) => c.key === 'POST ' + path).length, 1);
});

test('scene runs use the displayed revision, reject a refreshed definition and never retry', async () => {
  const { api, routes, calls, snapshot } = fixture();
  await api.login(credentials);
  const sceneId = 'light';
  const start = 'POST ' + base + '/scenes/light/run';
  const entry = snapshot.scenes.definitions[0];
  snapshot.scenes.runRevisionVersion = 1;
  const commandBase = selected(await api.snapshot(homeId), sceneId);
  const run = () => api.command(homeId, { sceneId, commandBase });
  routes[start] = () => ({ status: 409, data: { error: 'Сценарий изменился.' } });
  await assert.rejects(run());
  assert.deepEqual(calls.at(-1)!.body, { baseRevision: 4 });
  entry.revision++;
  await api.snapshot(homeId);
  await assert.rejects(run(), { code: 'STALE' });
  entry.revision = 0;
  const invalid = await api.snapshot(homeId);
  assert.equal(invalid.scenes.find((s: Scene) => s.id === sceneId).writable, false);
  entry.revision = 4;
  delete snapshot.scenes.runRevisionVersion;
  await api.snapshot(homeId);
  await assert.rejects(run(), { code: 'STALE' });
  assert.equal(calls.filter(({ key }) => key === start).length, 1);
});

test('scenes are confirmed by matching the run ID, never by acceptance alone', async () => {
  const { api, routes, calls } = fixture();
  await api.login(credentials);
  const commandBase = selected(await api.snapshot(homeId), 'light');
  const start = 'POST ' + base + '/scenes/light/run';
  routes[start] = () => ({ status: 202, data: { sceneId: 'light', id: 'r1', status: 'running' } });
  routes['GET ' + base + '/scenes'] = () => ({
    status: 200,
    data: {
      runs: [
        { sceneId: 'light', id: 'r2', status: 'completed' },
        { sceneId: 'light', id: 'r1', status: 'partial' },
      ],
    },
  });
  await assert.rejects(api.command(homeId, { sceneId: 'light', commandBase }), /частично/);
  assert.equal(calls.filter((c) => c.key === start).length, 1);
  assert.deepEqual(calls.find((c) => c.key === start)!.body, {});
});

test('skipped configured actions cannot confirm a quick scene on older or current hubs', async () => {
  const { api, routes, calls, snapshot } = fixture({ isAdmin: true });
  const sceneId = 'prepare';
  const start = 'POST ' + base + '/scenes/prepare/run';
  const lamp = { deviceId: plcId, controller: 'lights', itemId: 'kitchen', value: true };
  const guard = { deviceId: plcId, controller: 'security', itemId: 'alarm', value: true };
  const valve = { deviceId: plcId, controller: 'leaks', itemId: 'tap', value: true };
  const scene = { id: sceneId, actions: [lamp, valve, guard] };
  snapshot.scenes.definitions.push(scene);
  await api.login(credentials);
  const run = async (status: string) => {
    const commandBase = selected(await api.snapshot(homeId), sceneId);
    const results = scene.actions.map((action) => ({
      ...action,
      source: 'configured',
      status: action === lamp ? 'applied' : 'skipped',
    }));
    routes[start] = () => ({ status: 202, data: { id: 'r1', sceneId, status, results } });
    return api.command(homeId, { sceneId, commandBase });
  };
  for (const status of ['completed', 'partial'])
    await assert.rejects(run(status), {
      code: 'UNCONFIRMED',
      message: /частично.*Постановка на охрану не подтверждена/,
    });
  scene.actions = [{ ...guard, value: false }];
  for (const status of ['empty', 'failed'])
    await assert.rejects(run(status), {
      code: 'UNCONFIRMED',
      message: /не выполнен.*Снятие с охраны не подтверждено/,
    });
  scene.actions = [lamp, valve];
  await assert.rejects(run('completed'), /частично/);
  scene.actions = [valve];
  await assert.rejects(run('empty'), /не выполнен/);
  assert.equal(calls.filter(({ key }) => key === start).length, 6);
});

test('house modes require the matching security acknowledgement, including with older hubs', async () => {
  const { api, routes, calls, snapshot } = fixture({ securityControl: true });
  snapshot.scenes.definitions.push({ id: 'home', actions: [] });
  await api.login(credentials);
  const view = await api.snapshot(homeId);
  for (const sceneId of ['home', 'away']) {
    const data: WireObject = { sceneId, id: 'r1', status: 'empty', results: [] };
    routes['POST ' + base + '/scenes/' + sceneId + '/run'] = () => ({ status: 202, data });
    const command = () => api.command(homeId, { sceneId, commandBase: selected(view, sceneId) });
    await assert.rejects(command(), /Хаб не видит ПЛК с охраной/);
    data.status = 'failed';
    await assert.rejects(command(), /Хаб не видит ПЛК с охраной/);
    const guard = {
      controller: 'security',
      itemId: 'alarm',
      value: sceneId === 'away',
      status: 'skipped',
    };
    data.results = [guard];
    await assert.rejects(command(), /модуль охраны/);
    data.status = 'completed';
    guard.status = 'applied';
    guard.value = !guard.value;
    await assert.rejects(command(), { code: 'UNCONFIRMED' });
    guard.value = !guard.value;
    assert.equal((await command()).status, 'applied');
    data.results.push({ ...guard, source: 'security', status: 'skipped' });
    if (sceneId === 'home')
      data.results.push({ source: 'water', controller: 'leaks', status: 'skipped' });
    assert.equal((await command()).status, 'applied');
  }
  assert.ok(calls.every((c) => !c.key.endsWith('/commands')));
  assert.ok(calls.filter((c) => c.key.endsWith('/run')).every((c) => !Object.keys(c.body).length));
  routes['POST ' + base + '/scenes/light/run'] = () => ({
    status: 202,
    data: { id: 'r2', sceneId: 'light', status: 'empty', results: [] },
  });
  await assert.rejects(
    api.command(homeId, { sceneId: 'light', commandBase: selected(view, 'light') }),
    /нет действий/,
  );
});

test('signing out during the preflight cannot send the pending action under a new session', async () => {
  const { api, routes, calls, snapshot } = fixture();
  await api.login(credentials);
  const commandBase = selected(await api.snapshot(homeId), light);
  const { promise, resolve } = Promise.withResolvers();
  routes['GET ' + base + '/overview'] = () => promise;
  const command = api.command(homeId, { id: light, value: true, commandBase });
  await api.logout();
  await api.login(credentials);
  resolve({ status: 200, data: snapshot });
  await assert.rejects(command, { code: 'SESSION_EXPIRED' });
  assert.ok(calls.every((call) => !call.key.endsWith('/commands')));
});

test('the 6-hour thermostat graph uses the cloud day range, keeps gaps and resolves setpoint intervals', async () => {
  const { api, routes } = fixture({ role: 'viewer' });
  await api.login(credentials);
  await api.snapshot(homeId);
  await assert.rejects(api.history(homeId, light, 6), { code: 'FORBIDDEN' });
  await assert.rejects(api.history(homeId, thermostat, 7), { code: 'FORBIDDEN' });
  const at = (hour: number) => new Date(Date.UTC(2026, 1, 1, hour)).toISOString();
  routes['GET ' + device + '/thermostats/floor/history?period=day'] = () => ({
    status: 200,
    data: {
      period: 'day',
      to: at(20),
      points: [
        { at: at(12), temperatureC: 18 },
        { at: at(15), temperatureC: 19 },
        { at: at(16), temperatureC: null },
        { at: at(20), temperatureC: 20 },
      ],
      intervals: [
        { from: at(12), to: at(16), setpointC: 21 },
        { from: at(16), to: at(19), setpointC: null },
        { from: at(19), to: at(20), setpointC: 22 },
      ],
    },
  });
  assert.deepEqual(await api.history(homeId, thermostat, 6), [
    { at: at(15), temperatureC: 19, setpointC: 21 },
    { at: at(16), temperatureC: null },
    { at: at(20), temperatureC: 20, setpointC: 22 },
  ]);
});

test('expired sessions stop further requests and the admin directory only exposes public data', async () => {
  const { api, account, home, routes, calls } = fixture({ isAdmin: true, role: 'owner' });
  await api.login(credentials);
  routes['GET /admin/users'] = () => ({
    status: 200,
    data: { homes: [home], users: [{ ...account, homeIds: [homeId], secret: 'ignored' }] },
  });
  const result = await api.users();
  assert.equal(result.users[0].secret, undefined);
  assert.deepEqual(result.users[0].homeIds, [homeId]);
  assert.deepEqual(result.homes, [{ id: homeId, name: 'Дом' }]);
  routes['GET /homes/' + homeId + '/history'] = () => ({
    status: 401,
    data: { error: 'Войдите в FCPLCn' },
  });
  await assert.rejects(api.events(homeId), { code: 'SESSION_EXPIRED' });
  await assert.rejects(api.users(), { code: 'SESSION_EXPIRED' });
  assert.equal(calls.length, 4);
});

test('hub tile entries include the fields used for display and omit the controller configuration', async () => {
  const { api, plc } = fixture({ role: 'viewer' });
  const secret = 'not-for-the-renderer';
  plc.controllers.irrigation = moduleView([
    {
      id: 'garden',
      enabled: true,
      days: [1, 3],
      startTime: '06:15',
      durationMinutes: 10,
      actual: false,
      tankId: 'fcplcn-abcdef/tank1',
      tankSourceLabel: 'Бак теплицы',
      waterAvailable: true,
      relayId: secret,
    },
  ]);
  plc.controllers.tanks = moduleView([
    {
      id: 'tank',
      enabled: true,
      available: true,
      levelPct: 67,
      levelsWet: [true, true, false],
      valveRelayId: 'rly-0/2',
      pumpRelayId: 'rly-0/3',
      pumpActual: true,
      valveActual: false,
      levelInputs: [secret, secret, secret],
    },
  ]);
  plc.controllers.meteo.data.items[0].sensorType = 'dht22';
  plc.controllers.meteo.data.items[0].address = secret;
  plc.controllers.thermostats.data.items = [
    { ...temperature, available: true, actual: true, mode: 'cooling', inputId: secret },
  ];
  plc.controllers.leaks.data.items[0].sensors = [
    { id: 'door', name: 'Дверь', wet: true, latched: true, inputId: secret },
  ];
  plc.monitoring.heating.supplyTemperatureC = 55;
  plc.monitoring.heating.pumpReturnTemperatureC = 28;
  plc.monitoring.heating.floorTemperatures = [
    { id: 'zone1', name: 'Зал', temperatureC: 19, secret },
  ];
  plc.management.secret = secret;
  await api.login(credentials);
  const { devices } = await api.snapshot(homeId);
  assert.ok(devices.every((d: WireObject) => !d.writable && !d.setpointWritable));
  assert.ok(!JSON.stringify(devices).includes(secret));
  for (const d of devices) {
    const { tile } = d;
    assert.equal(tile.kind, d.controller);
    assert.equal(tile.device.name, d.deviceName);
    assert.equal(tile.device.id, plcId);
    assert.equal(tile.device.status, 'online');
    assert.equal(tile.device.online, true);
    assert.equal(tile.device.management, undefined);
    assert.deepEqual(tile.device.controllers, {});
    assert.equal(tile.room, 'Кухня');
    assert.equal(tile.module.fresh, true);
    if (!['power', 'heating'].includes(tile.kind)) {
      assert.equal(tile.module.data.enabled, true);
      assert.equal(tile.item.id, d.itemId);
    }
  }
  const tile = (kind: string) => devices.find((d: WireObject) => d.controller === kind).tile;
  assert.equal(tile('lights').item.actual, false);
  assert.equal(tile('thermostats').item.mode, 'cooling');
  assert.equal(tile('thermostats').item.available, true);
  assert.equal(tile('thermostats').item.temperatureC, 20);
  assert.equal(tile('meteo').item.sensorType, 'dht22');
  assert.deepEqual(tile('irrigation').item.days, [1, 3]);
  assert.equal(tile('irrigation').item.tankSourceLabel, 'Бак теплицы');
  assert.equal(tile('tanks').item.pumpActual, true);
  assert.equal(tile('tanks').item.pumpRelayId, 'rly-0/3');
  assert.equal(tile('tanks').item.levelPct, 67);
  assert.deepEqual(tile('tanks').item.levelsWet, [true, true, false]);
  assert.deepEqual(tile('leaks').item.sensors, [
    { id: 'door', name: 'Дверь', wet: true, latched: true },
  ]);
  assert.deepEqual(tile('power').line.phasePresent, [true, true, false]);
  assert.equal(tile('heating').key, plcId + '/heating/automation');
  assert.equal(tile('heating').module.supplyTemperatureC, 55);
  assert.equal(tile('heating').module.pumpReturnTemperatureC, 28);
  assert.deepEqual(tile('heating').module.floorTemperatures, [
    { id: 'zone1', name: 'Зал', temperatureC: 19 },
  ]);
});

test('disabled modules remain distinct from stale telemetry, which hides all measured values', async () => {
  const { api, plc, snapshot } = fixture();
  plc.controllers.lights.data.enabled = false;
  plc.controllers.irrigation = moduleView([
    {
      id: 'garden',
      enabled: true,
      days: [3, 3],
      durationMinutes: 5000,
      startTime: '88:88',
      tankId: 'bad/path',
    },
  ]);
  plc.monitoring.heating.floorTemperatures = [{ id: 'zone1', temperatureC: 12 }];
  plc.controllers.meteo.data.items[0].humidityPct = 800;
  await api.login(credentials);
  let result = await api.snapshot(homeId);
  const tile = (kind: string) => result.devices.find((d: WireObject) => d.controller === kind).tile;
  assert.equal(tile('lights').module.fresh, true);
  assert.equal(tile('lights').module.data.enabled, false);
  assert.deepEqual(tile('irrigation').item.days, []);
  assert.equal(tile('irrigation').item.durationMinutes, null);
  assert.equal(tile('irrigation').item.startTime, '');
  assert.equal(tile('irrigation').item.tankId, null);
  assert.equal(tile('meteo').item.humidityPct, null);
  snapshot.broker.connected = false;
  result = await api.snapshot(homeId);
  assert.ok(result.devices.every((d: WireObject) => !d.tile.module.fresh && !d.tile.device.online));
  assert.equal(tile('lights').item.actual, null);
  assert.equal(tile('meteo').item.temperatureC, null);
  assert.equal(tile('thermostats').item.setpointC, null);
  assert.equal(tile('heating').module.boilerActual, null);
  assert.equal(tile('heating').module.floorTemperatures[0].temperatureC, null);
  assert.deepEqual(tile('power').line.phasePresent, [null, null, null]);
});

test('thermostat sensor availability is independent of relay readiness and tank switches must be coherent', async () => {
  const { api, plc } = fixture();
  plc.controllers.thermostats.data.items = [
    { ...temperature, id: 'disabled', available: false, enabled: false },
    { ...temperature, id: 'offline', available: false, sensorAvailable: false },
    { ...temperature, id: 'legacy', available: true, sensorAvailable: undefined },
    { ...temperature, id: 'sensor' },
  ];
  plc.controllers.tanks = moduleView([
    { id: 'tank', enabled: true, available: true, levelsWet: [false, true], levelPct: 50 },
  ]);
  await api.login(credentials);
  const { devices } = await api.snapshot(homeId);
  const item = (id: string) => devices.find((d: WireObject) => d.itemId === id).tile.item;
  assert.equal(item('disabled').available, false);
  assert.equal(item('disabled').sensorAvailable, true);
  assert.equal(item('disabled').temperatureC, 20);
  assert.equal(item('offline').temperatureC, null);
  assert.equal(item('legacy').temperatureC, 20);
  assert.equal(item('sensor').available, true);
  assert.equal(item('tank').levelPct, null);
});

test('Home and overview honor the exact hub sensor even when another PLC uses the same ID', async () => {
  const { homeTemperature } = await import('../renderer/temperature.mts');
  const { api, plc, snapshot } = fixture({ role: 'viewer' });
  const chosen = structuredClone(plc);
  chosen.id = 'fcplcn-2';
  chosen.controllers.meteo.data.items[0].temperatureC = 24;
  snapshot.devices.push(chosen);
  const source = { deviceId: chosen.id, itemId: 'room', deviceName: 'Второй', itemName: 'Спальня' };
  snapshot.pult = { revision: 1, temperatureSource: { ...source, extra: 'private' } };
  await api.login(credentials);
  const data = await api.snapshot(homeId);
  assert.deepEqual(data.pult, { revision: 1, temperatureSource: source });
  assert.equal(homeTemperature(data).inside!.temperatureC, 24);
  assert.equal(homeTemperature(data, true).inside!.temperatureC, 24);
  const second = { ...source, deviceId: plc.id, itemName: 'Улица' };
  snapshot.pult.secondaryTemperatureSource = { ...second, extra: 'private' };
  const pair = await api.snapshot(homeId);
  assert.deepEqual(pair.pult.secondaryTemperatureSource, second);
  assert.equal(homeTemperature(pair).secondary!.sensor!.temperatureC, 18);
  const sameNames = homeTemperature({
    devices: [],
    scenes: [],
    plcs: [],
    online: false,
    pult: {
      temperatureSource: source,
      secondaryTemperatureSource: { ...second, deviceName: 'Первый', itemName: source.itemName },
    },
  });
  assert.equal(sameNames.primary!.label, 'Второй');
  assert.equal(sameNames.secondary!.label, 'Первый');
  assert.equal(sameNames.secondary!.sensor, undefined);
  chosen.controllers.meteo.fresh = false;
  assert.equal(homeTemperature(await api.snapshot(homeId)).inside, undefined);
  snapshot.devices.pop();
  const missing = await api.snapshot(homeId);
  assert.equal(homeTemperature(missing, true).inside, undefined);
  assert.equal(homeTemperature(missing).name, 'Спальня');
  assert.equal(homeTemperature(missing, true).secondary!.sensor!.temperatureC, 18);
  snapshot.pult.temperatureSource = null;
  assert.equal(homeTemperature(await api.snapshot(homeId)).inside, undefined);
  snapshot.pult.secondaryTemperatureSource = null;
  assert.equal(homeTemperature(await api.snapshot(homeId)).secondary!.sensor, undefined);
  delete snapshot.pult;
  assert.equal(homeTemperature(await api.snapshot(homeId)).inside!.temperatureC, 18);
});

test('only an administrator of the selected home can change the dashboard sensor', async () => {
  const body = { baseRevision: 0, temperatureSource: { deviceId: plcId, itemId: 'room' } };
  for (const role of ['owner', 'viewer', 'operator']) {
    const { api, routes } = fixture({ role, isAdmin: role === 'owner' });
    await api.login(credentials);
    routes['PUT ' + base + '/pult/settings'] = (payload: WireObject) => {
      assert.deepEqual(payload, body);
      return { status: 200, data: { revision: 1, temperatureSource: payload.temperatureSource } };
    };
    const result = api.portal(homeId, 'hub', '/pult/settings', 'PUT', body);
    if (role === 'owner') assert.equal((await result).revision, 1);
    else await assert.rejects(result, { code: 'FORBIDDEN' });
  }
});

test('day and week chart requests use only existing meteo, thermostat and heating entries', async () => {
  const { api, routes, calls } = fixture({ role: 'viewer' });
  await api.login(credentials);
  await api.snapshot(homeId);
  const from = '2026-03-01T00:00:00.000Z',
    to = '2026-03-02T00:00:00.000Z';
  const meteo = {
    period: 'week',
    deviceName: 'Первый',
    sensorName: 'Воздух',
    points: [{ hour: from, temperatureC: null, humidityPct: 45 }],
  };
  const climate = {
    period: 'day',
    deviceName: 'Первый',
    thermostatName: 'Пол',
    from,
    to,
    points: [{ at: from, temperatureC: 20 }],
    intervals: [{ from, to, setpointC: 24, relayOn: true }],
  };
  const heating = {
    period: 'day',
    deviceName: 'Первый',
    from,
    to,
    sampleIntervalMs: 60000,
    circuits: [{ id: 'floor', name: 'Пол' }],
    points: [
      {
        at: from,
        boilerSupplyC: 55,
        boilerReturnC: 41,
        pumpSupplyC: null,
        pumpReturnC: null,
        floor: [{ id: 'floor', temperatureC: 23 }],
      },
    ],
    intervals: [{ from, to, boilerOn: true, pumpOn: false, alarmOn: null }],
  };
  routes['GET ' + device + '/meteo/room/history?period=week'] = () => ({
    status: 200,
    data: { ...meteo, password: 'ignore' },
  });
  routes['GET ' + device + '/thermostats/floor/history?period=day'] = () => ({
    status: 200,
    data: climate,
  });
  routes['GET ' + device + '/heating/history?period=day'] = () => ({ status: 200, data: heating });
  const tiles: typeof import('../tiles/bridge.ts') = require('../tiles/bridge.ts');
  const read: Parameters<typeof mountTiles>[2]['history'] = (id, period) =>
    api.history(homeId, id, period);
  const weatherPath = device + '/meteo/room/history';
  const climatePath = device + '/thermostats/floor/history';
  tiles.bindHistory(
    new Map([
      [weatherPath, plcId + '/meteo/room'],
      [climatePath, thermostat],
    ]),
    read,
  );
  try {
    assert.deepEqual(await tiles.api(weatherPath + '?period=week'), meteo);
    assert.deepEqual(await tiles.api(climatePath + '?period=day'), climate);
  } finally {
    tiles.bindHistory(new Map());
  }
  assert.deepEqual(await api.history(homeId, plcId + '/heating', 'day'), heating);
  assert.deepEqual(await api.history(homeId, plcId + '/heating/automation', 'day'), heating);
  const count = calls.length;
  for (const key of [
    light,
    plcId + '/meteo/other',
    plcId + '/heating/../service',
    plcId + '/security/alarm',
  ])
    await assert.rejects(api.history(homeId, key, 'day'), { code: 'FORBIDDEN' });
  await assert.rejects(api.history(homeId, thermostat, 'day&extra=1'), { code: 'FORBIDDEN' });
  assert.equal(calls.length, count);
});
