/** @file Private cloud enrollment state, application permissions and common maintenance guards. */
import { dispatchHubRoute } from '../server/control-routes.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  writeFileSync,
  rmSync,
  statSync,
  symlinkSync,
} from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { HubCloudStore, checkedClaim, checkedCloudOrigin } from '../server/cloud/store.js';
import { HubCloud } from '../server/cloud/uplink.js';
import { HubControl } from '../server/control.js';
import { Scenes } from '../server/scenes.js';
import { cloudPermitted, cloudRoute } from '../shared/cloud.js';
import { cameraArchiveDownloadFilename, cameraArchiveDownloadQuery } from '../shared/cameras.js';
import type { HubEngine, EngineSnapshot } from '../src/engine-types.js';
import type { CommandView } from '../shared/types.js';

const claim = {
  protocolVersion: 1,
  hubId: 'hub-test',
  homeId: 'home-test',
  broker: {
    username: 'hub-test',
    password: 'private-cloud-password-'.repeat(3),
    brokerUrl: 'mqtts://example.invalid:8883',
  },
};
const temporary = () => mkdtempSync(join(tmpdir(), 'fcplcn-hub-cloud-'));

/** @brief Capture the public link shown when an operator opened the confirmation. */
function unlinkRequest(store: HubCloudStore) {
  const { revision, hubId } = store.publicConfig();
  return { baseRevision: revision, hubId };
}

test('Cloud pairing persists HTTPS and MQTT/TLS addresses with IPv4 and IPv6 literals', () => {
  for (const address of ['203.0.113.42', '[2001:db8::42]']) {
    const directory = temporary();
    try {
      const origin = `https://${address}:8443`;
      const brokerUrl = `mqtts://${address}:8883`;
      const paired = { ...claim, broker: { ...claim.broker, brokerUrl } };
      const store = new HubCloudStore(directory);
      store.pair(`${origin}/`, paired, 'Дом');
      const restored = new HubCloudStore(directory);
      assert.equal(restored.error, null);
      assert.equal(restored.privateConfig().url, origin);
      assert.equal(restored.privateConfig().claim?.broker.brokerUrl, brokerUrl);
      assert.throws(() => checkedCloudOrigin(`http://${address}:8080`));
      assert.throws(() =>
        checkedClaim({
          ...paired,
          broker: { ...paired.broker, brokerUrl: `mqtt://${address}:1883` },
        }),
      );
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  }
});

test('Cloud credentials are private, identity is durable and disabled defaults do not contact a server', async () => {
  const directory = temporary();
  try {
    const store = new HubCloudStore(directory);
    store.stagePairing('https://cloud.example', 'ABCD-EF01-2345-6789-ABCD');
    const identity = store.privateConfig().installationId;
    assert.equal(store.publicConfig().enabled, false);
    assert.equal(new HubCloudStore(directory).privateConfig().installationId, identity);
    store.pair('https://cloud.example', claim, 'Наш дом');
    assert.equal(statSync(store.path).mode & 0o777, 0o600);
    assert.equal(JSON.stringify(store.publicConfig()).includes(claim.broker.password), false);
    assert.equal(store.publicConfig().paired, true);
    const revision = store.publicConfig().revision;
    assert.throws(() => store.update({ baseRevision: revision - 1, enabled: false }), /изменены/);
    store.update({ baseRevision: revision, enabled: false });
    let calls = 0;
    const unusedControl = {} as HubControl;
    const cloud = new HubCloud(store, unusedControl, {
      request: (async () => {
        calls++;
        throw new Error('must not run');
      }) as typeof fetch,
    });
    cloud.start();
    await cloud.stop();
    assert.equal(calls, 0);
    assert.equal(store.privateConfig().claim?.broker.password, claim.broker.password);
    store.disconnect(store.privateConfig());
    assert.equal(new HubCloudStore(directory).publicConfig().paired, false);
    assert.equal(new HubCloudStore(directory).privateConfig().installationId, identity);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('Unlink excludes concurrent changes and permits a new pairing after a timeout', async (t) => {
  const directory = temporary();
  const store = new HubCloudStore(directory);
  const origin = 'https://cloud.example';
  store.pair(origin, claim, 'Дом');
  let fail!: (error: Error) => void;
  const response = new Promise<Response>((_, reject) => {
    fail = reject;
  });
  let calls = 0;
  const cloud = new HubCloud(store, {} as HubControl, {
    request: async () =>
      ++calls === 1 ? response : Response.json({ ...claim, homeId: 'home-next' }),
  });
  t.mock.method(cloud, 'reload', () => {});
  try {
    const baseRevision = store.publicConfig().revision;
    const unlink = cloud.disconnect(unlinkRequest(store));
    const busy = { statusCode: 409 };
    await assert.rejects(cloud.disconnect(unlinkRequest(store)), busy);
    await assert.rejects(cloud.pair({ url: origin, code: 'ABCD-EF01' }), busy);
    assert.throws(() => cloud.update({ baseRevision, enabled: false }), busy);
    assert.equal(calls, 1);
    assert.equal(store.publicConfig().revision, baseRevision);
    fail(new Error('timeout'));
    const result = await unlink;
    assert.match(result.status.error || '', /Локально отключено/);
    assert.equal(result.config.paired, false);
    assert.equal(result.config.revision, baseRevision + 1);
    cloud.update({ baseRevision: result.config.revision, enabled: false });
    const paired = await cloud.pair({ url: origin, code: 'ABCD-EF01' });
    assert.equal(paired.config.homeId, 'home-next');
    assert.equal(new HubCloudStore(directory).publicConfig().homeId, 'home-next');
  } finally {
    await cloud.stop();
    rmSync(directory, { recursive: true, force: true });
  }
});

test('A stale confirmation never retires or revokes the replacement cloud link', async (t) => {
  const directory = temporary();
  const store = new HubCloudStore(directory);
  const origin = 'https://cloud.example';
  store.pair(origin, claim, 'Дом');
  const stale = unlinkRequest(store);
  const revoked: string[] = [];
  const cloud = new HubCloud(store, {} as HubControl, {
    request: async (_url, init) => {
      revoked.push(JSON.parse(String(init?.body)).hubId);
      return Response.json({});
    },
  });
  const retire = t.mock.method(cloud as unknown as { retire(): Promise<void> }, 'retire');
  try {
    await cloud.disconnect(stale);
    const next = {
      ...claim,
      hubId: 'hub-next',
      homeId: 'home-next',
      broker: { ...claim.broker, username: 'hub-next' },
    };
    store.pair(origin, next, 'Новый дом');
    const current = unlinkRequest(store);
    for (const body of [stale, { ...stale, hubId: next.hubId }, { ...current, hubId: claim.hubId }])
      await assert.rejects(cloud.disconnect(body), { statusCode: 409 });
    for (const body of [{}, { ...current, extra: true }, { baseRevision: current.baseRevision }])
      await assert.rejects(cloud.disconnect(body), { statusCode: 400 });
    assert.equal(retire.mock.callCount(), 1);
    assert.deepEqual(revoked, [claim.hubId]);
    assert.deepEqual(unlinkRequest(new HubCloudStore(directory)), current);
    await cloud.disconnect(current);
    assert.deepEqual(revoked, [claim.hubId, next.hubId]);
  } finally {
    await cloud.stop();
    rmSync(directory, { recursive: true, force: true });
  }
});

test('A delayed unlink cannot clear a replacement claim or a newer pending pairing', async () => {
  const directory = temporary();
  const store = new HubCloudStore(directory);
  const origin = 'https://cloud.example';
  store.pair(origin, claim, 'Дом');
  const cloud = new HubCloud(store, {} as HubControl, {
    request: async () => {
      store.pair(origin, { ...claim, homeId: 'home-next' }, 'Новый дом');
      return Response.json({});
    },
  });
  try {
    await assert.rejects(cloud.disconnect(unlinkRequest(store)), { statusCode: 409 });
    assert.equal(new HubCloudStore(directory).publicConfig().homeId, 'home-next');
    store.disconnect(store.privateConfig());
    const snapshot = store.privateConfig();
    const proof = store.stagePairing(origin, 'ABCD-EF01');
    assert.throws(() => store.disconnect(snapshot), { statusCode: 409 });
    assert.equal(new HubCloudStore(directory).privateConfig().pendingPair?.proof, proof);
  } finally {
    await cloud.stop();
    rmSync(directory, { recursive: true, force: true });
  }
});

test('Cloud URL parsing and corrupt/symlink credentials fail closed without erasing evidence', () => {
  assert.equal(checkedCloudOrigin('https://cloud.example/'), 'https://cloud.example');
  for (const url of [
    'http://cloud.example',
    'https://user:pass@cloud.example',
    'https://cloud.example/other',
    'https://cloud.example/#x',
  ])
    assert.throws(() => checkedCloudOrigin(url));
  assert.equal(checkedCloudOrigin('http://127.0.0.1:4100', true), 'http://127.0.0.1:4100');
  const directory = temporary();
  try {
    const path = join(directory, 'cloud.json');
    writeFileSync(path, '{broken');
    const store = new HubCloudStore(directory);
    assert.ok(store.error);
    assert.equal(store.privateConfig().enabled, false);
    assert.throws(() => store.pair('https://cloud.example', claim, 'Дом'), /прочитать/);
    assert.equal(readFileSync(path, 'utf8'), '{broken');
    rmSync(path);
    symlinkSync(join(directory, 'absent.json'), path);
    assert.ok(
      new HubCloudStore(directory).error,
      'Dangling symlinks are not mistaken for missing credentials',
    );
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('Pairing retries reuse a proof saved before HTTPS, including after local save failure', async () => {
  const directory = temporary();
  const origin = 'https://cloud.example';
  const path = join(directory, 'cloud.json');
  const backup = join(directory, 'saved-attempt.json');
  const input = { url: origin, code: 'ABCD-EF01-2345-6789-ABCD' };
  const attempts: Record<string, unknown>[] = [];
  const fetchClaim = (async (_url, init) => {
    const outbound = JSON.parse(String(init?.body)) as Record<string, unknown>;
    attempts.push(outbound);
    const staged = new HubCloudStore(directory).privateConfig();
    assert.equal(staged.pendingPair?.proof, outbound.claimProof, 'Save proof before sending claim');
    assert.equal(staged.installationId, outbound.installationId);
    if (attempts.length === 1) throw new Error('Claim HTTP response lost');
    if (attempts.length === 2) {
      renameSync(path, backup);
      mkdirSync(path);
    }
    return Response.json(claim);
  }) as typeof fetch;
  const control = {} as HubControl;
  let cloud = new HubCloud(new HubCloudStore(directory), control, { request: fetchClaim });
  try {
    await assert.rejects(cloud.pair(input), /Не удалось связаться/);
    await cloud.stop();
    const restarted = new HubCloudStore(directory);
    cloud = new HubCloud(restarted, control, { request: fetchClaim });
    await assert.rejects(cloud.pair(input), /Не удалось сохранить привязку/);
    assert.equal(restarted.error, null);
    assert.equal(restarted.publicConfig().paired, false);
    rmSync(path, { recursive: true });
    renameSync(backup, path);
    assert.equal((await cloud.pair(input)).config.paired, true);
    assert.deepEqual(attempts, Array(3).fill(attempts[0]));
    assert.equal(new HubCloudStore(directory).privateConfig().pendingPair, undefined);
  } finally {
    await cloud.stop();
    rmSync(directory, { recursive: true, force: true });
  }
});

test('Pairing supports older clouds only after the explicit legacy schema rejection', async () => {
  const directory = temporary();
  const attempts: Record<string, unknown>[] = [];
  let legacy = false;
  const request = (async (_url, init) => {
    const data = JSON.parse(String(init?.body)) as Record<string, unknown>;
    attempts.push(data);
    if (!legacy) return Response.json({ error: 'Другой ответ' }, { status: 400 });
    if (data.claimProof)
      return Response.json({ error: 'Укажите код привязки и идентификатор хаба' }, { status: 400 });
    return Response.json(claim);
  }) as typeof fetch;
  const store = new HubCloudStore(directory);
  const cloud = new HubCloud(store, {} as HubControl, { request });
  const input = { url: 'https://cloud.example', code: 'ABCD-EF01-2345-6789-ABCD' };
  try {
    await assert.rejects(cloud.pair(input), /Код привязки отклонён/);
    assert.equal(attempts.length, 1, 'A generic 400 does not retry without a proof');
    legacy = true;
    assert.equal((await cloud.pair(input)).config.paired, true);
    assert.equal(attempts.length, 3);
    assert.deepEqual(attempts[1], attempts[0]);
    const { claimProof, ...legacyFields } = attempts[1];
    assert.equal(typeof claimProof, 'string');
    assert.deepEqual(attempts[2], legacyFields);
    assert.equal(store.privateConfig().pendingPair, undefined);
  } finally {
    await cloud.stop();
    rmSync(directory, { recursive: true, force: true });
  }
});

test('Remote role allowlist does not expose private services or maintenance to a viewer/operator', () => {
  const viewer = { userId: 'v', role: 'viewer' as const },
    operator = { userId: 'o', role: 'operator' as const };
  assert.equal(cloudPermitted(viewer, 'GET', '/overview'), true);
  const owner = { userId: 'owner', role: 'owner' as const };
  assert.equal(cloudPermitted(owner, 'GET', '/pult/settings'), true);
  assert.equal(cloudPermitted(owner, 'PUT', '/pult/settings'), true);
  assert.equal(cloudPermitted(owner, 'PUT', '/scenes/scene-test/schedule'), true);
  assert.equal(cloudPermitted(owner, 'GET', '/plc-mqtt'), false);
  assert.equal(cloudPermitted(owner, 'POST', '/plc-mqtt'), false);
  assert.equal(cloudPermitted(owner, 'POST', '/plc-mqtt/shared'), false);
  assert.equal(cloudPermitted(owner, 'POST', '/plc-mqtt/shared/disable'), false);
  const search = '/plc-discovery/';
  const candidate = { deviceId: 'fcplcn-1', ip: '192.168.10.12' };
  assert.equal(cloudPermitted(owner, 'GET', search + 'network'), true);
  assert.equal(cloudPermitted(owner, 'POST', search + 'scan', {}), true);
  assert.equal(cloudPermitted(owner, 'POST', search + 'add', candidate), true);
  for (const actor of [viewer, operator, { ...owner, source: 'telegram' as const }]) {
    assert.equal(cloudPermitted(actor, 'GET', search + 'network'), false);
    assert.equal(cloudPermitted(actor, 'POST', search + 'scan', {}), false);
    assert.equal(cloudPermitted(actor, 'POST', search + 'add', candidate), false);
  }
  for (const path of ['network', 'scan', 'add']) {
    assert.equal(
      cloudPermitted(owner, path === 'network' ? 'GET' : 'POST', search + path, {
        ...(path === 'add' ? candidate : {}),
        address: '10.0.1.1',
      }),
      false,
    );
  }
  assert.equal(
    cloudPermitted(owner, 'POST', search + 'add', { ...candidate, password: 'alone' }),
    false,
  );
  assert.equal(cloudPermitted(owner, 'GET', search + 'scan'), false);
  assert.equal(cloudPermitted(owner, 'POST', search + 'unlink', candidate), false);
  const rs485 = '/devices/fcplcn-test/service/network/rs485';
  assert.equal(cloudPermitted(owner, 'GET', rs485 + '/diagnostics'), true);
  assert.equal(cloudPermitted(owner, 'POST', rs485 + '/probe'), true);
  assert.equal(cloudRoute('POST', rs485 + '/diagnostics'), false);
  assert.equal(cloudRoute('GET', rs485 + '/probe'), false);
  const configStorage = '/devices/fcplcn-test/service/config-storage';
  assert.equal(cloudPermitted(owner, 'GET', configStorage), true);
  assert.equal(cloudPermitted(owner, 'POST', configStorage), true);
  const factoryReset = '/devices/fcplcn-test/service/config/factory-reset';
  assert.equal(cloudPermitted(owner, 'POST', factoryReset, { confirm: true }), true);
  assert.equal(cloudRoute('GET', factoryReset), false);
  for (const actor of [viewer, operator]) {
    assert.equal(cloudPermitted(actor, 'GET', '/pult/settings'), false);
    assert.equal(cloudPermitted(actor, 'PUT', '/pult/settings'), false);
    assert.equal(cloudPermitted(actor, 'PUT', '/scenes/scene-test/schedule'), false);
    assert.equal(cloudPermitted(actor, 'GET', rs485 + '/diagnostics'), false);
    assert.equal(cloudPermitted(actor, 'POST', rs485 + '/probe'), false);
    assert.equal(cloudPermitted(actor, 'GET', configStorage), false);
    assert.equal(cloudPermitted(actor, 'POST', configStorage), false);
    assert.equal(cloudPermitted(actor, 'POST', factoryReset, { confirm: true }), false);
  }
  for (const path of [
    '/telegram',
    '/devices/fcplcn-test/service/config',
    '/devices/fcplcn-test/service/config/backup',
    '/firmware/jobs/job-1',
  ])
    assert.equal(cloudPermitted(viewer, 'GET', path), false);
  assert.equal(
    cloudPermitted(operator, 'POST', '/devices/fcplcn-test/commands', {
      controller: 'security',
      itemId: 'alarm',
      value: false,
    }),
    false,
  );
  assert.equal(
    cloudPermitted(
      { ...operator, securityControl: true },
      'POST',
      '/devices/fcplcn-test/commands',
      { controller: 'security', itemId: 'alarm', value: false },
    ),
    true,
  );
  assert.equal(cloudRoute('POST', '/cloud/pair'), false);
  assert.equal(cloudRoute('GET', '/arbitrary/url'), false);
});

test('Camera snapshots and names are readable by home members, with settings reserved for owners', () => {
  const camera = '/cameras/531c0dfc-d9a0-4b89-a211-5e1c5836ffc4';
  const snapshot = camera + '/snapshot';
  const profiles = camera + '/profiles';
  const stream = camera + '/stream';
  const bindings = '/devices/fcplcn-test/security/cameras';
  const allBindings = '/security/cameras';
  const grant = { id: 'a936cf08-a9ab-447e-9ef5-a204e3a2814a', ticket: 'a'.repeat(43) };
  const configuration = [
    ['POST', '/cameras'],
    ['POST', '/cameras/profiles'],
    ['PUT', camera],
    ['DELETE', camera],
    ['PUT', bindings],
  ];
  for (const role of ['owner', 'viewer', 'operator'] as const) {
    const actor = { userId: 'camera-test', role };
    assert.equal(cloudPermitted(actor, 'GET', '/cameras'), true);
    assert.equal(cloudPermitted(actor, 'GET', snapshot), true);
    assert.equal(cloudPermitted(actor, 'GET', snapshot, { quality: 'low' }), true);
    assert.equal(cloudPermitted(actor, 'GET', snapshot, { quality: '4K' }), false);
    assert.equal(cloudPermitted(actor, 'GET', snapshot, { host: '192.168.10.70' }), false);
    assert.equal(cloudPermitted(actor, 'GET', profiles), true);
    assert.equal(cloudPermitted(actor, 'GET', bindings), true);
    assert.equal(cloudPermitted(actor, 'GET', allBindings), true);
    assert.equal(cloudPermitted(actor, 'PUT', allBindings), false);
    assert.equal(cloudPermitted(actor, 'GET', profiles, { host: '192.168.10.70' }), false);
    assert.equal(cloudPermitted({ ...actor, source: 'telegram' }, 'GET', profiles), false);
    assert.equal(cloudPermitted({ ...actor, source: 'telegram' }, 'GET', bindings), false);
    assert.equal(cloudPermitted({ ...actor, source: 'telegram' }, 'GET', allBindings), false);
    assert.equal(cloudPermitted({ ...actor, source: 'telegram' }, 'PUT', bindings), false);
    assert.equal(cloudPermitted(actor, 'PUT', profiles), false);
    assert.equal(cloudPermitted(actor, 'POST', stream, grant), true);
    assert.equal(cloudPermitted(actor, 'POST', stream, { ...grant, quality: 'medium' }), true);
    assert.equal(cloudPermitted(actor, 'POST', stream, { ...grant, quality: 4 }), false);
    assert.equal(cloudPermitted(actor, 'POST', stream, { ...grant, allowHevc: true }), true);
    assert.equal(cloudPermitted(actor, 'POST', stream, { ...grant, allowHevc: 'true' }), false);
    assert.equal(cloudPermitted(actor, 'POST', stream, { ...grant, channel: 'sub' }), true);
    assert.equal(cloudPermitted(actor, 'POST', stream, { ...grant, channel: '   ' }), false);
    assert.equal(
      cloudPermitted(actor, 'POST', stream, { ...grant, channel: 'а'.repeat(129) }),
      false,
    );
    assert.equal(
      cloudPermitted(actor, 'POST', stream, { ...grant, channel: 'sub', archiveAt: 1 }),
      false,
    );
    assert.equal(
      cloudPermitted(actor, 'POST', stream, { ...grant, url: 'rtsp://example.test' }),
      false,
    );
    for (const [method, path] of configuration) {
      assert.equal(cloudPermitted(actor, method, path), role === 'owner');
    }
    assert.equal(cloudPermitted(actor, 'POST', snapshot), false);
    assert.equal(cloudPermitted(actor, 'GET', snapshot + '?url=http://localhost'), false);
    assert.equal(cloudPermitted(actor, 'GET', '/cameras/arbitrary/snapshot'), false);
  }
});

test('Archive download grants accept a time and ticket for web viewers only', () => {
  const path = '/cameras/531c0dfc-d9a0-4b89-a211-5e1c5836ffc4/archive-download';
  const actor = { userId: 'viewer', role: 'viewer' } as const;
  const grant = {
    at: 1796990000000,
    id: 'a936cf08-a9ab-447e-9ef5-a204e3a2814a',
    ticket: 'a'.repeat(43),
  };
  assert.equal(cloudPermitted(actor, 'GET', path, grant), true);
  assert.equal(cloudPermitted(actor, 'POST', path, grant), false);
  assert.equal(cloudPermitted({ ...actor, source: 'telegram' }, 'GET', path, grant), false);
  assert.equal(cloudPermitted(actor, 'GET', path, { at: grant.at }), false);
  assert.equal(cloudPermitted(actor, 'GET', path, { ...grant, filename: 'other.ts' }), false);
  assert.deepEqual(cameraArchiveDownloadQuery(new URLSearchParams(`at=${grant.at}`)), {
    at: grant.at,
  });
  assert.equal(cameraArchiveDownloadQuery(new URLSearchParams('at=100&at=200')), null);
  assert.equal(cameraArchiveDownloadFilename('FCPLCn-2026-12-11_12-00-00.ts'), true);
  assert.equal(cameraArchiveDownloadFilename('FCPLCn-2026-12-11.ts\n'), false);
});

test('only the owner can change heating permission against a specific PLC revision', () => {
  const owner = { userId: 'owner', role: 'owner' } as const;
  const path = '/devices/fcplcn-test/service/controllers/heating/enabled';
  const body = { value: true, baseRevision: 1 };
  const bound = { ...body, expectedBootId: 'plc-boot_2' };
  for (const value of [false, true]) {
    for (const role of ['owner', 'viewer', 'operator'] as const) {
      for (const request of [body, bound])
        assert.equal(
          cloudPermitted({ userId: role, role }, 'POST', path, { ...request, value }),
          role === 'owner',
        );
    }
  }
  assert.equal(cloudPermitted({ ...owner, source: 'telegram' }, 'POST', path, body), false);
  assert.equal(cloudPermitted({ ...owner, source: 'telegram' }, 'POST', path, bound), false);
  for (const method of ['GET', 'PUT', 'PATCH', 'DELETE'])
    assert.equal(cloudRoute(method, path), false);
  for (const invalid of [path + '/other', path + '?value=true', path.replace('heating', 'power')])
    assert.equal(cloudRoute('POST', invalid), false);
  for (const invalid of [
    undefined,
    { value: false },
    { ...body, value: 'true' },
    { ...body, boilerRelayId: 'rly-0/1' },
    { ...bound, boilerRelayId: 'rly-0/1' },
    ...['', 'a'.repeat(97), 'a/b', null, 2].map((expectedBootId) => ({ ...body, expectedBootId })),
    { ...body, baseRevision: 0 },
    { ...body, baseRevision: 1.5 },
    { ...body, baseRevision: 0x1_0000_0000 },
  ])
    assert.equal(cloudPermitted(owner, 'POST', path, invalid), false);
});

test('all graph types are read-only for cloud home members', () => {
  const methods = ['POST', 'PUT', 'PATCH', 'DELETE'];
  const device = '/devices/fcplcn-test';
  const routes = [
    device + '/meteo/sensor-1/history',
    device + '/thermostats/room-1/history',
    device + '/heating/history',
    device + '/runtime/history',
    device + '/connection-history',
    '/devices/connection-history',
  ];
  for (const role of ['owner', 'operator', 'viewer'] as const) {
    const actor = { userId: 'member', role };
    for (const path of routes) {
      assert.equal(cloudPermitted(actor, 'GET', path, { period: 'day' }), true);
      assert.equal(cloudPermitted(actor, 'GET', path, { period: 'week' }), true);
      for (const method of methods) assert.equal(cloudPermitted(actor, method, path), false);
      assert.equal(cloudPermitted(actor, 'GET', path + '?period=week'), false);
      assert.equal(cloudPermitted(actor, 'GET', path + '\n'), false);
      assert.equal(cloudPermitted(actor, 'GET', path + '/other'), false);
    }
  }
});

test('The local authority inspects live scene security and reserves maintenance across transports', async () => {
  let commands = 0,
    services = 0;
  const busy: boolean[] = [];
  const state: EngineSnapshot = {
    broker: { connected: true, error: null },
    commands: [],
    devices: [
      {
        id: 'fcplcn-test',
        name: 'Тест',
        room: '',
        boardId: 'board',
        firmwareVersion: 'test',
        bootId: 'boot',
        online: true,
        status: 'online',
        lastSeenAt: new Date().toISOString(),
        uptimeSec: 120,
        controllers: {
          security: {
            kind: 'security',
            fresh: true,
            receivedAt: new Date().toISOString(),
            data: { enabled: true, readyToArm: true, armed: false, items: [] },
          },
        },
      },
    ],
  };
  const engine: HubEngine = {
    async start() {},
    async stop() {},
    snapshot: () => structuredClone(state),
    rename() {},
    async command(deviceId, controller, itemId, value) {
      commands++;
      return {
        id: 'cmd',
        deviceId,
        controller,
        itemId,
        value,
        sequence: 1,
        status: 'applied',
        createdAt: '',
        completedAt: '',
        error: null,
      } satisfies CommandView;
    },
    async service() {
      services++;
      return {
        schemaVersion: 1,
        requestId: 'request',
        bootId: 'boot',
        sequence: 1,
        status: 200,
        data: { ok: true },
      };
    },
  };
  const scenes = new Scenes(engine);
  const custom = scenes.create('Охрана в сценарии', '', [
    { id: 'a', deviceId: 'fcplcn-test', controller: 'security', itemId: 'alarm', value: false },
  ]);
  const control = new HubControl({
    engine,
    scenes,
    product: { name: 'FCPLCn', fullName: 'Future City PLC Next', id: 'fcplcn' },
    mode: 'demo',
    onBusy: (value) => busy.push(value),
  });
  try {
    await assert.rejects(
      dispatchHubRoute(
        control,
        'POST',
        '/scenes/' + custom.id + '/run',
        {},
        { actor: { userId: 'operator', role: 'operator', securityControl: false } },
      ),
      /охраной/,
    );
    assert.equal(commands, 0);
    const release = control.holdMaintenance();
    await assert.rejects(control.command('fcplcn-test', 'sockets', 'socket-1', true), /обновления/);
    await assert.rejects(control.service('fcplcn-test', 'POST', '/config', {}), /обслуживание/);
    assert.throws(() => control.runScene('home'), /текущей команды/);
    assert.equal(
      (await control.service('fcplcn-test', 'POST', '/firmware/abort', {}, { maintenance: true }))
        .status,
      200,
    );
    assert.equal(services, 1);
    release();
    release();
    assert.equal(busy.at(-1), false);
  } finally {
    control.close();
    await scenes.stop();
  }
});
