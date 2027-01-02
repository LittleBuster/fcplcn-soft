/** @file Exercise the real HTTP boundary: LAN authentication, origin checks and durable labels. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { request as httpRequest } from 'node:http';
import type { HubEngine } from '../src/engine-types.js';
import type { HeatingHistory } from '../shared/heating-history.js';
import { createEngine } from '../src/engine.js';
import { ManagementClient } from '../src/protocol/management.js';
import type { PlcScanResult } from '../shared/plc-discovery.js';
import type { Product } from '../shared/types.js';
import { createHubServer } from '../server/http.js';
import { HubControl } from '../server/control.js';
import { dispatchHubRoute } from '../server/control-routes.js';
import { engineOptions, loadConfig } from '../server/config.js';
import { Scenes } from '../server/scenes.js';
import { LabelStore } from '../server/storage.js';
import { PlcMqttAccounts } from '../server/plc-mqtt.js';
import { hubLanAddress } from '../server/plc-network.js';

const product: Product = { name: 'FCPLCn', fullName: 'Future City PLC Next', id: 'fcplcn' };
/** @brief Construct the controller engine used by the HTTP route tests. */
function fixtureEngine(): HubEngine {
  return {
    async start() {},
    async stop() {},
    snapshot: () => ({ broker: { connected: false, error: null }, devices: [], commands: [] }),
    command: async (deviceId, controller, itemId, value) => ({
      id: 'request-1',
      deviceId,
      controller,
      itemId,
      value,
      sequence: 1,
      status: 'unknown',
      createdAt: new Date().toISOString(),
      completedAt: null,
      error: 'Нет подтверждения PLC',
    }),
    rename() {},
  };
}

test('LAN listener supports the default account and malformed broker settings fail before listening', () => {
  assert.equal(loadConfig({ FCPLCN_HUB_HOST: '0.0.0.0' }, []).password, '');
  assert.throws(() => loadConfig({ FCPLCN_HUB_PASSWORD: 'short' }, []), /Пароль/);
  assert.throws(() => loadConfig({ FCPLCN_HUB_MQTT_URL: 'https://example.com' }, []), /брокера/);
  const config = loadConfig({}, ['--demo']);
  assert.equal(config.host, '127.0.0.1');
  assert.equal(config.mode, 'demo');
});

test('operative permissions retain the displayed PLC boot and binding through the hub route', async (t) => {
  const engine = fixtureEngine();
  const command = engine.command;
  const target = { bootId: 'original-boot', baseRevision: 7 };
  const sent: string[] = [];
  engine.command = (...args) => {
    assert.deepEqual(args[6], target);
    sent.push(args[1]);
    return command(...args);
  };
  const control = new HubControl({ engine, scenes: new Scenes(engine), product, mode: 'mqtt' });
  t.after(() => control.close());
  const kinds = ['thermostats', 'tanks', 'irrigation'];
  for (const controller of kinds) {
    const send = (baseRevision: number) =>
      dispatchHubRoute(control, 'POST', '/devices/fcplcn-test/commands', {
        controller,
        itemId: 'one',
        value: true,
        target: { ...target, baseRevision },
      });
    await assert.rejects(send(0), { statusCode: 400 });
    assert.equal((await send(7)).status, 200);
  }
  assert.deepEqual(sent, kinds);
});

test('PLC service dispatch spends the original cloud budget even if the abort timer is late', async (t) => {
  let now = 100;
  t.mock.method(performance, 'now', () => now);
  const engine = fixtureEngine();
  const sent: (number | undefined)[] = [];
  engine.service = async (_id, _method, _path, _body, _signal, budget) => {
    sent.push(budget);
    return {
      schemaVersion: 1,
      requestId: 'reply',
      bootId: 'boot',
      sequence: 1,
      status: 200,
      data: {},
    };
  };
  const control = new HubControl({
    engine,
    scenes: new Scenes(engine),
    product,
    mode: 'mqtt',
    onBusy: (busy) => {
      if (busy) now += 350;
    },
  });
  t.after(() => control.close());
  const send = (remainingMs: number) =>
    dispatchHubRoute(
      control,
      'POST',
      '/devices/fcplcn-test/service/controllers/lights',
      {},
      { remainingMs, deadline: now + remainingMs, signal: new AbortController().signal },
    );
  assert.equal((await send(300)).status, 408);
  assert.equal((await send(900)).status, 200);
  assert.deepEqual(sent, [550]);
});

test('PLC module snapshots carry the reply boot through reads, saves and state changes', async (t) => {
  const engine = fixtureEngine();
  const id = 'fcplcn-test';
  const sockets = Object.freeze({ revision: 3, items: [{ id: 'desk', state: true }] });
  const lights = Object.freeze({ revision: 7, items: [] });
  const modules = Object.freeze({ sockets, lights });
  const expectedBootId = 'boot-at-reply';
  engine.service = async (_id, _method, path) => ({
    schemaVersion: 1,
    requestId: 'reply',
    bootId: expectedBootId,
    sequence: 1,
    status: 200,
    data: path === '/controllers' ? modules : sockets,
  });
  const control = new HubControl({ engine, scenes: new Scenes(engine), product, mode: 'mqtt' });
  t.after(() => control.close());
  const bound = { ...sockets, expectedBootId };
  assert.deepEqual((await control.service(id, 'GET', '/controllers')).data, {
    sockets: bound,
    lights: { ...lights, expectedBootId },
  });
  const path = '/controllers/sockets';
  assert.deepEqual((await control.service(id, 'GET', path)).data, bound);
  const save = { baseRevision: 2, enabled: true, items: sockets.items };
  assert.deepEqual((await control.service(id, 'POST', path, save)).data, bound);
  const state = { id: 'desk', value: true, baseRevision: 3 };
  assert.deepEqual((await control.service(id, 'POST', path + '/state', state)).data, bound);
});

test('security editor rejects a delayed disarm or module reset after a same-boot MQTT reconnect', async (t) => {
  const engine = fixtureEngine();
  const id = 'fcplcn-test';
  const expectedBootId = 'same-boot';
  const device = {
    id,
    bootId: expectedBootId,
    connectionGeneration: 0,
    name: 'Дом',
    room: '',
    boardId: '',
    firmwareVersion: '',
    status: 'online' as const,
    online: true,
    uptimeSec: 100,
    lastSeenAt: null,
    controllers: {},
    management: { supported: true, version: 1, sequence: 0, busy: false },
  };
  engine.snapshot = () => ({
    broker: { connected: true, error: null },
    devices: [device],
    commands: [],
  });
  const security = { revision: 3, armed: true, triggered: false };
  const writes: unknown[] = [];
  const client = new ManagementClient(engine.snapshot, async (_, request) => {
    if (request.method === 'POST') {
      writes.push(request.body);
      security.armed = request.body?.value === true;
      security.triggered = false;
    }
    client.receive(
      id,
      JSON.stringify({
        schemaVersion: 1,
        requestId: request.requestId,
        bootId: request.bootId,
        sequence: request.sequence,
        status: 200,
        data: request.path === '/controllers' ? { security } : security,
      }),
    );
  });
  engine.service = client.request.bind(client);
  const control = new HubControl({ engine, scenes: new Scenes(engine), product, mode: 'mqtt' });
  t.after(() => control.close());
  const path = `/devices/${id}/service/controllers`;
  const read = dispatchHubRoute(control, 'GET', path);
  // The PLC reconnects after its reply, before the editor receives the response.
  device.connectionGeneration++;
  security.triggered = true;
  const snapshot = (await read).data as { security: { expectedConnectionGeneration?: number } };
  const disarm = (expectedConnectionGeneration: unknown) =>
    dispatchHubRoute(control, 'POST', path + '/security/armed', {
      value: false,
      expectedBootId,
      expectedConnectionGeneration,
    });
  const reset = { enabled: false, baseRevision: security.revision, items: [], keys: [] };
  const disable = (expectedConnectionGeneration: unknown) =>
    dispatchHubRoute(control, 'POST', path + '/security', {
      ...reset,
      expectedBootId,
      expectedConnectionGeneration,
    });
  for (const stale of [snapshot.security.expectedConnectionGeneration, null, '1', -1]) {
    await assert.rejects(disarm(stale), { statusCode: 409 });
    await assert.rejects(disable(stale), { statusCode: 409 });
  }
  assert.deepEqual(writes, []);
  assert.equal(security.armed, true);
  assert.equal(security.triggered, true);
  assert.deepEqual(snapshot, {
    security: {
      revision: 3,
      armed: true,
      triggered: false,
      expectedBootId,
      expectedConnectionGeneration: 0,
    },
  });
  const current = { expectedBootId, expectedConnectionGeneration: 1 };
  assert.deepEqual((await dispatchHubRoute(control, 'GET', path + '/security')).data, {
    ...security,
    ...current,
  });
  const applied = await disarm(1);
  assert.deepEqual(applied.data, { ...security, ...current });
  assert.equal(security.armed, false);
  assert.deepEqual(writes, [{ value: false }]);
  // An older editor still sends only the boot, and the PLC only receives the explicit value.
  await dispatchHubRoute(control, 'POST', path + '/security/armed', {
    expectedBootId,
    value: true,
  });
  assert.deepEqual(writes, [{ value: false }, { value: true }]);
  // A fresh reset still works. Only PLC fields reach MQTT and its reply carries the new generation.
  assert.deepEqual((await disable(1)).data, { ...security, ...current });
  assert.equal(security.armed, false);
  assert.deepEqual(writes.at(-1), reset);
});

test('PLC module writes reject a changed or invalid boot before forwarding only PLC fields', async (t) => {
  const engine = fixtureEngine();
  const id = 'fcplcn-test';
  const bootId = 'current-boot';
  engine.snapshot = () => ({
    broker: { connected: true, error: null },
    devices: [
      {
        id,
        bootId,
        name: 'Дом',
        room: '',
        boardId: '',
        firmwareVersion: '',
        status: 'online',
        online: true,
        uptimeSec: 1,
        lastSeenAt: null,
        controllers: {},
      },
    ],
    commands: [],
  });
  const sent: unknown[] = [];
  engine.service = async (deviceId, method, path, body) => {
    sent.push({ deviceId, method, path, body });
    return { schemaVersion: 1, requestId: 'reply', bootId, sequence: 1, status: 200, data: {} };
  };
  const control = new HubControl({ engine, scenes: new Scenes(engine), product, mode: 'mqtt' });
  t.after(() => control.close());
  const state = { id: 'desk', value: true, baseRevision: 3 };
  const writes = [
    ['/controllers/sockets/state', state],
    ['/controllers/sockets', { baseRevision: 3, enabled: true, items: [] }],
    ['/controllers/lights/state', state],
    ['/controllers/thermostats/enabled', state],
    ['/controllers/thermostats', { enabled: true, baseRevision: 3, items: [] }],
    ['/controllers/tanks/enabled', state],
    ['/controllers/irrigation/enabled', state],
    ['/controllers/heating/enabled', { value: true, baseRevision: 3 }],
    ['/controllers/security/armed', { value: true, baseRevision: 3 }],
    ['/controllers/security', { enabled: false, baseRevision: 3, items: [] }],
    ['/hardware/relay', { id: 'rly-0/1', value: true }],
    ['/config', { baseRevision: 3, hardware: { boardId: 'fcplc-080806-3v1' } }],
    ['/config/restore', { baseRevision: 3, document: {} }],
    ['/config/factory-reset', { confirm: true }],
    ['/config-storage', { target: 'nvs', saveCurrent: true }],
  ] as const;
  for (const [path, body] of writes) {
    for (const expectedBootId of ['previous-boot', '', null, 123]) {
      await assert.rejects(
        control.service(id, 'POST', path, { ...body, expectedBootId }),
        { statusCode: 409 },
        `${path} with expectedBootId=${expectedBootId}`,
      );
    }
    assert.deepEqual(sent, [], path);
    const request = Object.freeze({ ...body, expectedBootId: bootId });
    assert.equal((await control.service(id, 'POST', path, request)).status, 200);
    assert.deepEqual(sent, [{ deviceId: id, method: 'POST', path, body }]);
    sent.length = 0;
  }
});

test('Managed PLC discovery uses a fresh host address, never the Docker bridge or client IP', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'fcplcn-hub-lan-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const config = loadConfig(
    {
      FCPLCN_HUB_UPDATE_DIR: directory,
      FCPLCN_HUB_HOST: '172.18.0.4',
      FCPLCN_HUB_LAN_ADDRESS: '172.18.0.5',
    },
    [],
  );
  await mkdir(join(directory, 'status'));
  const path = join(directory, 'status/hub-lan.json');
  const sample = (address: string, sampledAt = Date.now()) =>
    writeFile(path, JSON.stringify({ address, sampledAt }));
  const engine = fixtureEngine();
  const control = new HubControl({ engine, scenes: new Scenes(engine), product, mode: 'mqtt' });
  t.after(() => control.close());
  control.discovery.configure({ mqttPort: 1883, lanAddress: () => hubLanAddress(config) });
  const options = { actor: { role: 'owner' as const, userId: 'owner' }, localHost: '10.99.0.1' };
  const candidate = { deviceId: 'fcplcn-test', ip: '192.168.10.32', name: 'ПЛК' };
  // Stub the LAN boundary so even a failed assertion cannot reach physical devices.
  const lanProbe = control.discovery as unknown as {
    inspectSubnet(address: string): Promise<PlcScanResult['devices']>;
  };
  const inspect = t.mock.method(lanProbe, 'inspectSubnet', async () => [candidate]);
  const scan = (body = {}) =>
    dispatchHubRoute(control, 'POST', '/plc-discovery/scan', body, options);
  const network = () => dispatchHubRoute(control, 'GET', '/plc-discovery/network', {}, options);
  assert.deepEqual((await network()).data, { address: null, subnet: null });
  await assert.rejects(scan(), { statusCode: 409 });
  await writeFile(path, 'invalid');
  assert.equal(await hubLanAddress(config), null);
  for (const address of ['127.0.0.1', '203.0.113.1', '192.168.1.0', '10.0.1.255']) {
    await sample(address);
    await assert.rejects(scan(), { statusCode: 409 });
  }
  const address = '192.168.10.8';
  for (const age of [31000, -10000]) {
    await sample(address, Date.now() - age);
    await assert.rejects(scan(), { statusCode: 409 });
  }
  await sample(address);
  await assert.rejects(scan({ address: '10.0.1.2' }), { statusCode: 403 });
  assert.equal(inspect.mock.callCount(), 0);
  const lan = { address, subnet: '192.168.10.0/24' };
  assert.deepEqual((await network()).data, lan);
  assert.deepEqual((await scan()).data, { ...lan, devices: [candidate] });
  assert.deepEqual(inspect.mock.calls[0].arguments, [address]);
  const add = (ip: string) =>
    dispatchHubRoute(
      control,
      'POST',
      '/plc-discovery/add',
      { deviceId: candidate.deviceId, ip },
      options,
    );
  await assert.rejects(add('192.168.10.33'), { statusCode: 409 });
  await sample('192.168.20.8');
  assert.deepEqual((await network()).data, { address: '192.168.20.8', subnet: '192.168.20.0/24' });
  await assert.rejects(add(candidate.ip), { statusCode: 409 });
});

test('Standalone discovery uses an unambiguous private adapter or configured LAN address', async () => {
  const nic = (address: string) => [
    {
      address,
      family: 'IPv4' as const,
      internal: false,
      netmask: '255.255.255.0',
      mac: '00:00:00:00:00:00',
      cidr: address + '/24',
    },
  ];
  const adapters = () => ({
    docker0: nic('172.17.0.1'),
    utun1: nic('10.14.2.1'),
    en0: nic('192.168.1.23'),
  });
  const host = '0.0.0.0';
  assert.equal(await hubLanAddress({ host }, adapters), '192.168.1.23');
  assert.equal(
    await hubLanAddress({ host }, () => ({ ...adapters(), en1: nic('10.1.2.3') })),
    null,
  );
  assert.equal(await hubLanAddress({ host, lanAddress: '0.0.0.0' }, adapters), null);
  assert.equal(await hubLanAddress({ host, lanAddress: '10.1.2.3' }, adapters), '10.1.2.3');
});

test('only a local session sees the technical journal and can stream a complete day', async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), 'fcplcn-hub-log-route-'));
  const config = loadConfig({ FCPLCN_HUB_MODE: 'demo', FCPLCN_HUB_DATA_DIR: dataDir }, []);
  const server = createHubServer({ config, engine: fixtureEngine(), product, webDir: dataDir });
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(dataDir, { recursive: true, force: true });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = 'http://127.0.0.1:' + (server.address() as AddressInfo).port + '/api/v1';
  const logs = base + '/system/logs';
  const metrics = base + '/system/metrics';
  assert.equal((await fetch(metrics)).status, 401);
  const date = new Date().toISOString().slice(0, 10);
  const text = 'Полная строка\n'.repeat(10000);
  await mkdir(join(dataDir, 'logs'));
  await writeFile(join(dataDir, 'logs', date + '.log'), text);
  const file = logs + '/' + date;
  assert.equal((await fetch(logs)).status, 401);
  assert.equal((await fetch(file + '?download=1')).status, 401);
  const login = await fetch(base + '/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'admin', password: '' }),
  });
  const headers = { cookie: login.headers.get('set-cookie')!.split(';')[0] };
  const sample = await fetch(metrics + '?period=day', { headers });
  assert.equal(sample.status, 200);
  assert.equal(sample.headers.get('cache-control'), 'no-store');
  assert.equal(((await sample.json()) as { period: string }).period, 'day');
  const live = await fetch(metrics + '?period=live', { headers });
  assert.equal(live.status, 200);
  assert.equal(live.headers.get('cache-control'), 'no-store');
  const report = (await live.json()) as { period: string; intervalMs: number; points: unknown[] };
  assert.equal(report.period, 'live');
  assert.equal(report.intervalMs, 2000);
  assert.equal(report.points.length, 1);
  assert.equal((await fetch(metrics + '?period=day&path=/', { headers })).status, 400);
  assert.deepEqual(await (await fetch(logs, { headers })).json(), {
    files: [{ date, size: Buffer.byteLength(text) }],
  });
  const preview = await (await fetch(file, { headers })).text();
  assert.ok(preview.startsWith('Полная строка\n') && text.endsWith(preview));
  assert.ok(Buffer.byteLength(preview) <= 128 * 1024);
  const download = await fetch(file + '?download=1', { headers });
  assert.equal(
    download.headers.get('content-disposition'),
    'attachment; filename="' + date + '.log"',
  );
  assert.equal(await download.text(), text);
  assert.equal((await fetch(file + '?download=2', { headers })).status, 400);
  assert.equal((await fetch(logs + '/..%2fcredentials.json', { headers })).status, 404);
  assert.equal((await fetch(logs + '/2000-01-01', { headers })).status, 404);
});

test('local heating history requires a session and accepts only known periods and devices', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'fcplcn-hub-heating-route-'));
  const config = loadConfig({ FCPLCN_HUB_MODE: 'demo', FCPLCN_HUB_DATA_DIR: dataDir }, []);
  const engine = { ...fixtureEngine(), isDeviceForgotten: (id: string) => id === 'fcplcn-removed' };
  const control = new HubControl({ engine, scenes: new Scenes(engine), product, mode: 'demo' });
  const chart: HeatingHistory = {
    deviceName: 'Котельная',
    from: '2026-12-01T00:00:00Z',
    to: '2026-12-08T00:00:00Z',
    period: 'week',
    sampleIntervalMs: 30 * 60_000,
    circuits: [],
    points: [],
    intervals: [],
  };
  const server = createHubServer({
    config,
    engine,
    product,
    control,
    webDir: dataDir,
    runtimeHistory: async (_, period) => ({ period, from: chart.from, to: chart.to, outputs: [] }),
    heatingHistory: async (id, period) => {
      if (id === 'fcplcn-removed')
        assert.fail('Deleted devices must never reach the history store');
      if (id === 'fcplcn-unavailable') throw new Error('test archive unavailable');
      return id === 'fcplcn-boiler' ? { ...chart, period } : null;
    },
  });
  try {
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1`;
    const route = '/devices/fcplcn-boiler/heating/history';
    const runtime = '/devices/fcplcn-boiler/runtime/history';
    assert.equal((await fetch(base + runtime)).status, 401);
    assert.equal((await fetch(base + route)).status, 401);
    const login = await fetch(base + '/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: '' }),
    });
    assert.equal(login.status, 200);
    const cookie = login.headers.get('set-cookie')!.split(';')[0];
    const get = (path: string) => fetch(base + path, { headers: { cookie } });
    assert.equal((await get(runtime + '?period=month')).status, 400);
    assert.deepEqual(await (await get(runtime + '?period=week')).json(), {
      period: 'week',
      from: chart.from,
      to: chart.to,
      outputs: [],
    });
    assert.equal((await get(route + '?period=month')).status, 400);
    assert.equal((await get(route + '?period=day&period=week')).status, 400);
    assert.equal((await get(route + '?period=day&deviceId=other')).status, 400);
    assert.equal((await get('/devices/fcplcn-missing/heating/history')).status, 404);
    assert.equal((await get('/devices/fcplcn-removed/heating/history')).status, 404);
    assert.equal((await get('/devices/fcplcn-unavailable/heating/history')).status, 503);
    const response = await get(route + '?period=week');
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), chart);
    assert.deepEqual(await (await get(route)).json(), { ...chart, period: 'day' });
    assert.deepEqual(await dispatchHubRoute(control, 'GET', route, { period: 'week' }), {
      status: 200,
      data: chart,
    });
    await assert.rejects(
      dispatchHubRoute(control, 'GET', route, { period: 'week', hub: 'other' }),
      {
        statusCode: 400,
      },
    );
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(dataDir, { recursive: true, force: true });
  }
});

test('Demo MQTT credentials survive reopening and use a separate store from the broker', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'fcplcn-demo-mqtt-'));
  const brokerFile = join(directory, 'passwords');
  const options = { mode: 'demo' as const, directory, hubUser: 'fcplcn-hub', port: 1883 };
  const username = 'demo-plcs';
  const password = 'demo-mqtt-test-password';
  try {
    await writeFile(brokerFile, 'broker account data\n');
    const demo = new PlcMqttAccounts(options);
    assert.deepEqual(await demo.snapshot(), {
      enabled: true,
      simulated: true,
      port: 1883,
      accounts: [],
      shared: null,
    });
    assert.deepEqual(await demo.saveShared({ username, password }), { username });
    const reopened = new PlcMqttAccounts(options);
    await reopened.issue({ deviceId: 'fcplcn-test-removed', replace: false });
    await reopened.issue({ deviceId: 'fcplcn-test-keep', replace: false });
    await reopened.revokeIndividual('fcplcn-test-removed');
    await reopened.revokeIndividual('fcplcn-test-removed');
    const accounts = await reopened.snapshot();
    assert.deepEqual(accounts.shared, { username });
    assert.deepEqual(accounts.accounts, ['fcplcn-test-keep']);
    const saved = await readFile(join(directory, 'plc-mqtt.demo.passwords'), 'utf8');
    assert.ok(!saved.includes(password));
    assert.equal(await readFile(brokerFile, 'utf8'), 'broker account data\n');
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('Demo discovery moves an authorized PLC to the normal device list', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'fcplcn-demo-discovery-'));
  const config = loadConfig({ FCPLCN_HUB_MODE: 'demo', FCPLCN_HUB_DATA_DIR: dataDir }, []);
  const engine = createEngine(engineOptions(config, product, { labels: {}, onLabelsChanged() {} }));
  const server = createHubServer({ config, engine, product, webDir: dataDir });
  try {
    await engine.start();
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1`;
    const post = (path: string, data: unknown, cookie = '') =>
      fetch(base + path, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}) },
        body: JSON.stringify(data),
      });
    assert.equal((await post('/plc-discovery/scan', {})).status, 401);
    const login = await post('/auth/login', { username: 'admin', password: '' });
    const cookie = login.headers.get('set-cookie')!.split(';')[0];
    const scan = await post('/plc-discovery/scan', {}, cookie);
    assert.equal(scan.status, 200);
    const { devices } = (await scan.json()) as PlcScanResult;
    assert.equal(devices.length, 3);
    const { deviceId, ip, boardId, boardName } = devices[0];
    assert.equal(boardId, 'fcplcn-161608-1v0');
    assert.equal(boardName, 'FCPLCN-161608-1v0');
    const kincony = devices[1];
    assert.deepEqual(kincony, {
      deviceId: 'fcplcn-demo-kincony',
      name: 'Мастерская',
      ip: '192.0.2.41',
      boardId: 'kincony-b8',
      boardName: 'KINCONY-B8',
    });
    const kinconyB16 = devices[2];
    assert.deepEqual(kinconyB16, {
      deviceId: 'fcplcn-demo-kincony-b16',
      name: 'Электрощит',
      ip: '192.0.2.42',
      boardId: 'kincony-b16',
      boardName: 'KINCONY-B16',
    });
    assert.equal(engine.snapshot().devices.length, 3);
    assert.equal(
      (
        await post(
          '/plc-discovery/add',
          { deviceId, ip, username: 'admin', password: 'wrong' },
          cookie,
        )
      ).status,
      403,
    );
    const added = await post('/plc-discovery/add', { deviceId, ip }, cookie);
    assert.equal(added.status, 202);
    assert.deepEqual(await added.json(), { deviceId });
    assert.ok(engine.snapshot().devices.some((device) => device.id === deviceId && device.online));
    const addedKincony = await post(
      '/plc-discovery/add',
      { deviceId: kincony.deviceId, ip: kincony.ip },
      cookie,
    );
    assert.equal(addedKincony.status, 202);
    assert.deepEqual(await addedKincony.json(), { deviceId: kincony.deviceId });
    const registered = engine.snapshot().devices.find(({ id }) => id === kincony.deviceId);
    assert.equal(registered?.online, true);
    assert.equal(registered?.boardId, 'kincony-b8');
    assert.ok(engine.service);
    const hardware = await engine.service(kincony.deviceId, 'GET', '/hardware');
    assert.equal(hardware.status, 200);
    const kinconyHardware = hardware.data as { relays: unknown[]; analogInputs: unknown[] };
    assert.equal(kinconyHardware.relays.length, 8);
    assert.equal(kinconyHardware.analogInputs.length, 4);
    const addedB16 = await post(
      '/plc-discovery/add',
      { deviceId: kinconyB16.deviceId, ip: kinconyB16.ip },
      cookie,
    );
    assert.equal(addedB16.status, 202);
    assert.deepEqual(await addedB16.json(), { deviceId: kinconyB16.deviceId });
    const registeredB16 = engine.snapshot().devices.find(({ id }) => id === kinconyB16.deviceId);
    assert.equal(registeredB16?.online, true);
    assert.equal(registeredB16?.boardId, 'kincony-b16');
    const hardwareB16 = await engine.service(kinconyB16.deviceId, 'GET', '/hardware');
    assert.equal(hardwareB16.status, 200);
    const b16Hardware = hardwareB16.data as {
      relays: { id: string }[];
      inputs: { id: string }[];
      analogInputs: unknown[];
    };
    assert.equal(b16Hardware.relays.length, 16);
    assert.equal(b16Hardware.relays.at(-1)?.id, 'rly-0/16');
    assert.equal(b16Hardware.inputs.length, 16);
    assert.equal(b16Hardware.inputs.at(-1)?.id, 'in-0/16');
    assert.equal(b16Hardware.analogInputs.length, 4);
    await engine.stop();
    assert.ok(engine.snapshot().devices.some((device) => device.id === deviceId && !device.online));
    const remaining = (await (await post('/plc-discovery/scan', {}, cookie)).json()) as {
      devices: unknown[];
    };
    assert.deepEqual(remaining.devices, []);
  } finally {
    if (server.listening) {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    await engine.stop();
    await rm(dataDir, { recursive: true, force: true });
  }
});

test('Removing a PLC clears its MQTT settings before cleanup and supports an offline detach', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'fcplcn-unlink-http-'));
  const config = loadConfig({ FCPLCN_HUB_DATA_DIR: dataDir }, []);
  const onlineId = 'fcplcn-unlink-online';
  const offlineId = 'fcplcn-unlink-offline';
  const otherId = 'fcplcn-unlink-other';
  const forgotten = new Set<string>();
  const events: Array<[string, string, unknown?]> = [];
  let brokerConnected = true;
  let rejectConfig = true;
  const engine: HubEngine = {
    ...fixtureEngine(),
    snapshot: () => ({
      broker: { connected: brokerConnected, error: null },
      commands: [],
      devices: [onlineId, offlineId, otherId]
        .filter((id) => !forgotten.has(id))
        .map((id) => ({
          id,
          name: id,
          room: '',
          boardId: 'fcplcn-161608-1v0',
          firmwareVersion: 'test',
          bootId: 'boot',
          online: id !== offlineId && brokerConnected,
          status: id !== offlineId && brokerConnected ? 'online' : 'offline',
          lastSeenAt: new Date().toISOString(),
          uptimeSec: 1,
          controllers: {},
        })),
    }),
    async service(id, method, path, payload) {
      events.push([method, id, payload]);
      const configuration = {
        product: { name: product.name },
        device: { id },
        revision: 12,
        linux: { host: '192.168.1.20', port: 1883 },
      };
      return {
        schemaVersion: 1,
        requestId: 'unlink-test',
        bootId: 'boot',
        sequence: 1,
        status: method === 'POST' && rejectConfig ? 409 : 200,
        data: path === '/status' ? configuration : { ok: !rejectConfig },
      };
    },
    async forgetDevice(id) {
      events.push(['forget', id]);
      forgotten.add(id);
    },
    isDeviceForgotten: (id) => forgotten.has(id),
    async clearRetainedDevice(id) {
      events.push(['retained', id]);
      if (!brokerConnected) throw new Error('broker disconnected');
    },
    completeDeviceCleanup: (id) => events.push(['complete', id]),
  };
  const server = createHubServer({
    config,
    engine,
    product,
    webDir: dataDir,
    clearDeviceHistory: async (id) => {
      events.push(['history', id]);
    },
  });
  try {
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1`;
    let cookie = '';
    const post = (route: string, data: unknown = {}) =>
      fetch(base + route, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify(data),
      });
    assert.equal((await post(`/devices/${onlineId}/unlink`)).status, 401);
    const login = await post('/auth/login', { username: 'admin', password: config.password });
    cookie = login.headers.get('set-cookie')!.split(';')[0];
    assert.equal((await post('/devices/fcplcn-missing/unlink')).status, 404);
    const detach = (id: string) => post(`/devices/${id}/unlink`);
    assert.equal((await detach(onlineId)).status, 409);
    assert.deepEqual(
      events.map(([operation]) => operation),
      ['GET', 'POST'],
    );
    events.length = 0;
    rejectConfig = false;
    assert.deepEqual(await (await detach(onlineId)).json(), { ok: true });
    assert.deepEqual(events, [
      ['GET', onlineId, undefined],
      ['POST', onlineId, { baseRevision: 12, linux: { host: '', username: '', password: '' } }],
      ['forget', onlineId],
      ['history', onlineId],
      ['retained', onlineId],
      ['complete', onlineId],
    ]);

    events.length = 0;
    brokerConnected = false;
    assert.deepEqual(await (await detach(offlineId)).json(), { ok: true, cleanupPending: true });
    assert.deepEqual(events, [
      ['forget', offlineId],
      ['history', offlineId],
      ['retained', offlineId],
    ]);
    brokerConnected = true;
    events.length = 0;
    assert.deepEqual(await (await detach(offlineId)).json(), { ok: true });
    assert.deepEqual(events, [
      ['forget', offlineId],
      ['history', offlineId],
      ['retained', offlineId],
      ['complete', offlineId],
    ]);
    assert.deepEqual(
      engine.snapshot().devices.map(({ id }) => id),
      [otherId],
    );
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(dataDir, { recursive: true, force: true });
  }
});

test('Hub labels survive a restart; invalid storage is reported instead of silently discarded', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'fcplcn-hub-labels-'));
  try {
    const store = new LabelStore(directory);
    assert.deepEqual(store.load(), {});
    const labels = { 'fcplcn-unit-1': { name: 'Котельная', room: 'Первый этаж' } };
    store.save(labels);
    assert.deepEqual({ ...new LabelStore(directory).load() }, labels);
    await writeFile(store.path, '{"version":0,"devices":{}}');
    assert.throws(() => store.load(), /формат/);
    await writeFile(store.path, '{"version":1,"devices":{"__proto__":{"name":"x","room":"y"}}}');
    assert.throws(() => store.load(), /Повреждены/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('Real HTTP requires login, rejects cross-origin writes and keeps an unconfirmed command unknown', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'fcplcn-hub-http-'));
  const webDir = join(directory, 'web');
  await mkdir(webDir);
  await writeFile(join(webDir, 'index.html'), '<!doctype html><title>FCPLCn</title>');
  const config = loadConfig(
    { FCPLCN_HUB_PASSWORD: 'local-hub-test-password', FCPLCN_HUB_DATA_DIR: directory },
    [],
  );
  const server = createHubServer({ config, engine: fixtureEngine(), product, webDir });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const post = (route: string, data: unknown, headers: Record<string, string> = {}) =>
    fetch(base + route, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify(data),
    });
  try {
    assert.equal((await fetch(base + '/')).status, 200);
    assert.equal((await fetch(base + '/api/v1/overview')).status, 401);
    assert.equal((await fetch(base + '/api/v1/plc-mqtt')).status, 401);
    assert.equal((await post('/api/v1/plc-mqtt/shared', {})).status, 401);
    assert.equal((await post('/api/v1/plc-mqtt/shared/disable', {})).status, 401);
    assert.equal(
      ((await fetch(base + '/api/v1/session').then((r) => r.json())) as { authenticated: boolean })
        .authenticated,
      false,
    );
    assert.equal(
      (
        await post(
          '/api/v1/auth/login',
          { username: 'admin', password: config.password },
          { Origin: 'http://foreign.local' },
        )
      ).status,
      403,
    );
    assert.equal(
      (await post('/api/v1/auth/login', { username: 'admin', password: 'wrong' })).status,
      401,
    );
    const login = await post('/api/v1/auth/login', {
      username: 'admin',
      password: config.password,
    });
    assert.equal(login.status, 200);
    assert.equal(((await login.json()) as { authenticated: boolean }).authenticated, true);
    const cookie = login.headers.get('set-cookie')!;
    assert.match(cookie, /HttpOnly; SameSite=Strict/);
    const headers = { Cookie: cookie.split(';')[0] };
    const discovery = await post('/api/v1/plc-discovery/scan', {}, headers);
    assert.deepEqual(await discovery.json(), { address: null, subnet: null, devices: [] });
    assert.equal(
      (await post('/api/v1/plc-discovery/scan', { address: '203.0.113.12' }, headers)).status,
      400,
    );
    const mqtt = await fetch(base + '/api/v1/plc-mqtt', { headers });
    assert.deepEqual(await mqtt.json(), { enabled: false, port: 1883, accounts: [], shared: null });
    assert.equal(mqtt.headers.get('cache-control'), 'no-store');
    assert.equal(
      (
        await post(
          '/api/v1/plc-mqtt',
          { deviceId: 'fcplcn-test', replace: false },
          {
            ...headers,
            Origin: 'http://foreign.local',
          },
        )
      ).status,
      403,
    );
    const overview = await fetch(base + '/api/v1/overview', { headers });
    assert.equal(overview.status, 200);
    assert.equal(overview.headers.get('cache-control'), 'no-store');
    assert.equal(
      (
        await post(
          '/api/v1/devices/fcplcn-unit-1/commands',
          { controller: 'sockets', itemId: 'socket-1', value: 'toggle' },
          headers,
        )
      ).status,
      400,
    );
    const command = await post(
      '/api/v1/devices/fcplcn-unit-1/commands',
      { controller: 'sockets', itemId: 'socket-1', value: true },
      headers,
    );
    assert.equal(command.status, 200);
    assert.equal(((await command.json()) as { status: string }).status, 'unknown');
    assert.equal((await post('/api/v1/auth/logout', {}, headers)).status, 200);
    assert.equal((await fetch(base + '/api/v1/overview', { headers })).status, 401);
    const wrongHost = await new Promise<number | undefined>((resolve, reject) => {
      httpRequest(base + '/health', { headers: { Host: 'rebound.invalid' } }, (response) => {
        response.resume();
        resolve(response.statusCode);
      })
        .on('error', reject)
        .end();
    });
    assert.equal(wrongHost, 403);
    const oversized = await post('/api/v1/auth/login', { padding: 'x'.repeat(9000) });
    assert.equal(oversized.status, 413);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(directory, { recursive: true, force: true });
  }
});

test('Repeated wrong passwords are bounded before expensive derivation', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'fcplcn-hub-throttle-'));
  const config = loadConfig(
    { FCPLCN_HUB_PASSWORD: 'local-hub-test-password', FCPLCN_HUB_DATA_DIR: directory },
    [],
  );
  const server = createHubServer({ config, engine: fixtureEngine(), product, webDir: '.' });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1/auth/login`;
  try {
    for (let count = 0; count < 5; ++count)
      assert.equal(
        (
          await fetch(url, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: '{"username":"admin","password":"wrong"}',
          })
        ).status,
        401,
      );
    assert.equal(
      (
        await fetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ username: 'admin', password: config.password }),
        })
      ).status,
      429,
    );
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(directory, { recursive: true, force: true });
  }
});
