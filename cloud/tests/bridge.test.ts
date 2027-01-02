/**
 * @file bridge.test.ts
 * @brief Exercise the actual TLS broker, individual credentials and outbound hub RPC with isolated I/O.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { connect, createServer, type AddressInfo, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import mqtt from 'mqtt';
import { BrokerAdmin } from '../server/broker.js';
import { CloudBridge, CloudBridgeError } from '../server/bridge.js';
import { HubOperations } from '../server/application/hub-operations.js';
import type { Authenticated } from '../server/auth.js';
import type { HomeView } from '../shared/api.js';
import { HubCloudStore } from '../../hub/server/cloud/store.js';
import { HubCloud } from '../../hub/server/cloud/uplink.js';
import { HubControl } from '../../hub/server/control.js';
import { Scenes } from '../../hub/server/scenes.js';
import type { EngineSnapshot, HubEngine } from '../../hub/src/engine-types.js';
import type { CommandView } from '../../hub/shared/types.js';
import type { CloudReply, CloudRequest, CloudState } from '../../hub/shared/cloud.js';
import {
  MAX_CAMERA_JPEG_BYTES,
  type CameraSnapshot,
  type CameraView,
} from '../../hub/shared/cameras.js';
import { deferred } from './deferred.js';

/** @brief Delay the next broker observation. */
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** @brief Exercise real authorization and dispatch, substituting only the MQTT transport and DB. */
function operationFixture(timeoutMs = 10000) {
  const hubId = randomUUID();
  const options = {
    brokerUrl: 'mqtts://cloud.invalid',
    username: '',
    password: '',
    requestTimeoutMs: timeoutMs,
    authorizeHub: async () => true,
  };
  const bridge = new CloudBridge(options);
  const published: CloudRequest[] = [];
  Object.assign(bridge, {
    ready: true,
    client: {
      connected: true,
      publish(_topic: string, encoded: string) {
        const request: CloudRequest = JSON.parse(encoded);
        published.push(request);
        bridge['reply'](hubId, { ...request, status: 202, data: {} });
      },
    },
  });
  /** @brief Deliver one real projected frame to the bridge without opening a socket. */
  async function hello(sessionId: string, sequence = 1, revision?: number) {
    const wall = new Date().toISOString();
    const state = {
      version: 1,
      hubId,
      sessionId,
      sequence,
      uptimeMs: 1000,
      requestSequence: 0,
      snapshot: {
        product: { name: 'FCPLCn', fullName: 'Future City PLC Next', id: 'fcplcn' },
        mode: 'demo',
        now: wall,
        broker: { connected: true, error: null },
        devices: [],
        commands: [],
        scenes: {
          runs: [],
          activeRun: null,
          definitions: revision
            ? [{ id: 'away', name: 'Ушел', description: '', actions: [], revision }]
            : [],
          ...(revision && { runRevisionVersion: 1 }),
        },
      },
    } as CloudState;
    bridge['receive'](hubId, {
      state,
      at: performance.now(),
      bytes: 123,
      wall,
      generation: bridge['generation'],
    });
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(bridge.snapshot(hubId).sessionId, sessionId);
  }
  const gate = deferred<void>(),
    auditing = deferred<void>(),
    results: string[] = [];
  const home = {
    id: randomUUID(),
    role: 'owner',
    canConfigure: true,
    securityControl: true,
  } as HomeView;
  const current = { user: { id: randomUUID(), name: 'test' } } as Authenticated;
  const operations = new HubOperations(
    bridge,
    {
      membership: async () => home,
      audit: async () => {
        auditing.resolve();
        await gate.promise;
        return 'intent';
      },
    },
    { active: async () => hubId, cached: async () => null },
    {
      record: async (_id, result) => {
        results.push(result);
      },
    },
  );
  const artifacts = {
    issue: () => ({
      artifact: {
        id: randomUUID(),
        size: 1024,
        sha256: 'a'.repeat(64),
        version: 'test',
        imageId: 'test',
        expiresAt: new Date().toISOString(),
      },
      ticket: 'ticket',
    }),
  };
  return {
    bridge,
    hello,
    options,
    published,
    results,
    auditing,
    gate,
    run: (body: Record<string, unknown> = {}) =>
      operations.forward(current, home, 'POST', '/scenes/away/run', body),
    heating: (body: Record<string, unknown>) =>
      operations.forward(
        current,
        home,
        'POST',
        '/devices/fcplcn-test/service/controllers/heating/enabled',
        body,
      ),
    install: () =>
      operations.installFirmware(current, home.id, artifacts, randomUUID(), 'fcplcn-test'),
  };
}

for (const operation of ['run', 'install'] as const) {
  test(`a delayed ${operation} intent cannot cross a hub session while audit commits`, async () => {
    const f = operationFixture();
    await f.hello('first');
    const pending = f[operation]();
    await f.auditing.promise;
    await f.hello('second');
    f.gate.resolve();
    await assert.rejects(pending, CloudBridgeError);
    assert.deepEqual(f.published, []);
    assert.deepEqual(f.results, ['rejected']);
  });
}

test('a scene edit while an audit commits cannot change the actions of a pending run', async () => {
  const f = operationFixture();
  await f.hello('first', 1, 7);
  await assert.rejects(f.run({ baseRevision: '7' }), { statusCode: 400 });
  await assert.rejects(f.run({ baseRevision: 6 }), { statusCode: 409 });
  const pending = f.run({ baseRevision: 7 });
  await f.auditing.promise;
  await f.hello('first', 2, 8);
  f.gate.resolve();
  await assert.rejects(pending, { statusCode: 409 });
  assert.deepEqual(f.published, []);
  assert.equal((await f.run({ baseRevision: 8 })).status, 202);
  assert.deepEqual(
    f.published.map(({ body }) => body),
    [{ baseRevision: 8 }],
  );
});

test('a heating operation retains the boot selected by Home through the cloud audit and MQTT envelope', async () => {
  const f = operationFixture();
  await f.hello('first');
  const body = { value: true, baseRevision: 7, expectedBootId: 'original-boot' };
  const pending = f.heating(body);
  await f.auditing.promise;
  f.gate.resolve();
  assert.equal((await pending).status, 202);
  assert.deepEqual(
    f.published.map((request) => request.body),
    [body],
  );
});

test('a broker reconnect with the same hub session invalidates an authorizing operation', async () => {
  const f = operationFixture();
  await f.hello('first');
  const authorizing = deferred<void>();
  const resume = deferred<boolean>();
  f.options.authorizeHub = () => {
    f.options.authorizeHub = async () => true;
    authorizing.resolve();
    return resume.promise;
  };
  f.gate.resolve();
  const pending = f.run();
  await authorizing.promise;
  f.bridge['invalidateLink']('offline');
  Object.assign(f.bridge, { ready: true });
  await f.hello('first', 2);
  resume.resolve(true);
  await assert.rejects(pending, CloudBridgeError);
  assert.deepEqual(f.published, []);
});

test('audit time counts toward the command deadline, but fresh frames keep the session', async () => {
  const f = operationFixture(300);
  await f.hello('first');
  const pending = f.run();
  await f.auditing.promise;
  await sleep(80);
  f.gate.resolve();
  await assert.rejects(pending, CloudBridgeError);
  assert.deepEqual(f.published, []);
  const live = operationFixture();
  await live.hello('first');
  const next = live.run();
  await live.auditing.promise;
  await live.hello('first', 2);
  live.gate.resolve();
  assert.equal((await next).status, 202);
  assert.equal(live.published.length, 1);
});

/** @brief Poll until the requested bridge condition is satisfied. */
async function until(check: () => boolean, timeout = 5000) {
  const end = Date.now() + timeout;
  while (!check()) {
    if (Date.now() >= end) throw new Error('Cloud bridge condition timed out');
    await sleep(20);
  }
}
/** @brief Start a private MQTT broker for the test. */
function isolatedBroker() {
  const env = process.env;
  if (!env.FCPLCN_CLOUD_MQTT_URL) return null;
  return {
    brokerUrl: env.FCPLCN_CLOUD_MQTT_URL,
    username: env.FCPLCN_CLOUD_MQTT_USERNAME!,
    password: env.FCPLCN_CLOUD_MQTT_PASSWORD!,
    ca: pem(env.FCPLCN_CLOUD_MQTT_CA),
    publicBrokerUrl: env.FCPLCN_CLOUD_PUBLIC_MQTT_URL!,
    publicCa: pem(env.FCPLCN_CLOUD_PUBLIC_MQTT_CA),
  };
}
test(
  'both cloud MQTT clients regain readiness after TLS reconnect',
  { timeout: 15000 },
  async (t) => {
    const options = isolatedBroker();
    if (!options) {
      t.skip('Set the isolated TLS/dynamic-security broker variables');
      return;
    }
    const endpoint = new URL(options.brokerUrl);
    const connections = new Set<Socket>();
    const relay = createServer((socket) => {
      const upstream = connect({
        host: endpoint.hostname.replace(/^\[|\]$/g, ''),
        port: Number(endpoint.port || 8883),
      });
      connections.add(socket);
      upstream.on('error', () => socket.destroy());
      upstream.on('close', () => socket.destroy());
      socket.on('error', () => upstream.destroy());
      socket.on('close', () => {
        connections.delete(socket);
        upstream.destroy();
      });
      socket.pipe(upstream).pipe(socket);
    });
    await new Promise<void>((resolve) => relay.listen(0, '127.0.0.1', resolve));
    const brokerUrl = `mqtts://127.0.0.1:${(relay.address() as AddressInfo).port}`;
    const admin = new BrokerAdmin({ ...options, brokerUrl });
    const bridge = new CloudBridge({ ...options, brokerUrl });
    t.after(async () => {
      await Promise.all([admin.stop(), bridge.stop()]);
      for (const socket of connections) socket.destroy();
      await new Promise<void>((resolve) => relay.close(() => resolve()));
    });
    await Promise.all([admin.start(), bridge.start()]);
    assert.equal(admin.isReady && bridge.isReady, true);
    for (const socket of connections) socket.destroy();
    await until(() => !admin.isReady && !bridge.isReady);
    await until(() => admin.isReady && bridge.isReady);
  },
);
test(
  'TLS cloud↔hub RPC is scoped, correlated, deadline bounded and never replays across reconnect',
  { timeout: 30000 },
  async (t) => {
    const options = isolatedBroker();
    if (!options) {
      t.skip('Set the isolated TLS/dynamic-security broker variables');
      return;
    }
    const admin = new BrokerAdmin(options);
    t.after(() => admin.stop());
    await admin.start();
    const hubId = randomUUID(),
      homeId = randomUUID();
    const credentials = await admin.provision(hubId);
    const probe = await mqtt.connectAsync(credentials.brokerUrl, {
      protocolVersion: 5,
      clientId: hubId,
      username: credentials.username,
      password: credentials.password,
      ca: credentials.ca,
      rejectUnauthorized: true,
      clean: true,
      reconnectPeriod: 0,
      queueQoSZero: false,
    });
    probe.on('error', () => {});
    try {
      await probe.subscribeAsync(`fcplcn-cloud/v1/hubs/${hubId}/request`, { qos: 0 });
      await assert.rejects(
        probe.subscribeAsync('fcplcn-cloud/v1/hubs/another-house/request', { qos: 0 }),
        /authorized/i,
      );
      await assert.rejects(
        probe.publishAsync('fcplcn-cloud/v1/hubs/another-house/state', '{}', {
          qos: 1,
          retain: false,
        }),
        /authorized/i,
      );
    } finally {
      await new Promise<void>((resolve) => probe.end(true, {}, () => resolve()));
    }

    const directory = mkdtempSync(join(tmpdir(), 'fcplcn-cloud-uplink-'));
    let calls = 0,
      lastBudget = 0;
    let hold: Promise<void> | null = null;
    const state: EngineSnapshot = {
      broker: { connected: true, error: null },
      commands: [],
      devices: [
        {
          id: 'fcplcn-cloud-test',
          boardId: 'fcplcn-161608-1v0',
          firmwareVersion: 'test',
          bootId: 'plc-boot',
          name: 'Испытательный PLC',
          room: '',
          online: true,
          status: 'online',
          uptimeSec: 120,
          lastSeenAt: new Date().toISOString(),
          controllers: {
            sockets: {
              kind: 'sockets',
              fresh: true,
              receivedAt: new Date().toISOString(),
              data: {
                enabled: true,
                revision: 1,
                items: [
                  {
                    id: 'socket-1',
                    name: 'Розетка',
                    available: true,
                    actual: false,
                    debugContext: 'nested-internal-test-value',
                  },
                ],
              },
            },
          },
        },
      ],
    };
    Object.assign(state.devices[0], { discoveryContext: 'device-internal-test-value' });
    Object.assign(state, { auditContext: 'snapshot-internal-test-value' });
    const engine: HubEngine = {
      async start() {},
      async stop() {},
      snapshot: () => structuredClone(state),
      rename() {},
      async command(deviceId, controller, itemId, value, budget) {
        calls++;
        lastBudget = budget || 0;
        if (hold) await hold;
        (state.devices[0].controllers.sockets!.data.items as { actual: boolean }[])[0].actual =
          value;
        return {
          id: randomUUID(),
          deviceId,
          controller,
          itemId,
          value,
          sequence: calls,
          status: 'applied',
          createdAt: new Date().toISOString(),
          completedAt: new Date().toISOString(),
          error: null,
        } satisfies CommandView;
      },
      async service(_id, _method, path, _body, _signal, budget) {
        lastBudget = budget || 0;
        return {
          schemaVersion: 1,
          requestId: randomUUID(),
          bootId: 'plc-boot',
          sequence: 1,
          status: 200,
          data: path === '/config' ? { password: 'private-test-secret' } : { ok: true },
        };
      },
    };
    const scenes = new Scenes(engine);
    const fixture = readFileSync(
      new URL('../../hub/server/assets/camera-demo.jpg', import.meta.url),
    );
    const jpeg = Buffer.alloc(MAX_CAMERA_JPEG_BYTES);
    fixture.copy(jpeg, 0, 0, 2);
    // Pad the JPEG with legal comment segments to exercise the exact cloud transport limit.
    const commentEnd = jpeg.length - fixture.length + 2;
    const commentCount = Math.ceil((commentEnd - 2) / 65537);
    for (let index = 0, offset = 2; index < commentCount; index++) {
      const length = Math.floor((commentEnd - offset) / (commentCount - index));
      jpeg.writeUInt16BE(0xfffe, offset);
      jpeg.writeUInt16BE(length - 2, offset + 2);
      offset += length;
    }
    fixture.copy(jpeg, commentEnd, 2);
    const photoStarted = deferred<void>();
    const photoReady = deferred<void>();
    t.after(() => photoReady.resolve());
    const control = new HubControl({
      engine,
      scenes,
      product: { name: 'FCPLCn', fullName: 'Future City PLC Next', id: 'fcplcn' },
      mode: 'demo',
      cameraBackend: {
        listChannels: async () => [],
        async capture() {
          photoStarted.resolve();
          await photoReady.promise;
          return jpeg;
        },
      },
    });
    const store = new HubCloudStore(directory, true);
    store.pair(
      'http://127.0.0.1:4100',
      { protocolVersion: 1, hubId, homeId, broker: credentials },
      'Тестовый хаб',
    );
    const uplink = new HubCloud(store, control, {
      allowInsecureLoopback: true,
      publishIntervalMs: 50,
    });
    const bridge = new CloudBridge({
      ...options,
      requestTimeoutMs: 1000,
      staleAfterMs: 300,
      authorizeHub: async (id) => id === hubId,
    });
    t.after(() => bridge.stop());
    await bridge.start();
    const observer = await mqtt.connectAsync(options.brokerUrl, {
      protocolVersion: 5,
      clientId: 'cloud-observer-' + randomUUID(),
      username: options.username,
      password: options.password,
      ca: options.ca,
      rejectUnauthorized: true,
      reconnectPeriod: 0,
      clean: true,
      queueQoSZero: false,
    });
    t.after(() => new Promise<void>((resolve) => observer.end(true, {}, () => resolve())));
    let lastState: CloudState | null = null;
    const replies: CloudReply[] = [];
    observer.on('message', (topic, bytes) => {
      if (!topic.startsWith(`fcplcn-cloud/v1/hubs/${hubId}/`)) return;
      const body: unknown = JSON.parse(bytes.toString());
      if (topic.endsWith('/state') || topic.endsWith('/hello')) lastState = body as CloudState;
      if (topic.endsWith('/reply')) replies.push(body as CloudReply);
    });
    await observer.subscribeAsync(
      ['hello', 'state', 'reply'].map((part) => `fcplcn-cloud/v1/hubs/+/${part}`),
      { qos: 0, rap: true, rh: 2 },
    );
    uplink.start();
    t.after(async () => {
      await uplink.stop();
      await bridge.stop();
      await admin.revoke(hubId).catch(() => {});
      await admin.stop();
      control.close();
      await scenes.stop();
      rmSync(directory, { recursive: true, force: true });
    });
    await until(() => bridge.snapshot(hubId).online && lastState !== null);
    // Assert on the broker observer, before the cloud's receiver projects the frame again.
    const firstState = lastState as unknown as CloudState;
    assert.doesNotMatch(JSON.stringify(firstState), /internal-test-value/);
    assert.deepEqual(firstState.snapshot.devices[0].controllers.sockets?.data.items, [
      { id: 'socket-1', name: 'Розетка', available: true, actual: false },
    ]);
    const actor = { userId: 'integration-owner', role: 'owner' as const };
    const scanStarted = deferred<void>();
    const scanReady = deferred<void>();
    t.after(() => scanReady.resolve());
    const search = control.discovery.scan.bind(control.discovery);
    t.mock.method(control.discovery, 'scan', async (...args: Parameters<typeof search>) => {
      scanStarted.resolve();
      await scanReady.promise;
      return search(...args);
    });
    const pendingScan = bridge.request(hubId, 'POST', '/plc-discovery/scan', {}, actor);
    void pendingScan.catch(() => {});
    await scanStarted.promise;
    const result = await bridge.request(
      hubId,
      'POST',
      '/devices/fcplcn-cloud-test/commands',
      { controller: 'sockets', itemId: 'socket-1', value: true },
      actor,
    );
    assert.equal(result.status, 200);
    assert.equal(calls, 1);
    assert.ok(lastBudget >= 250 && lastBudget <= 1000, 'WAN budget is not extended on the LAN hop');
    scanReady.resolve();
    assert.equal((await pendingScan).status, 200);
    await assert.rejects(
      bridge.request(
        hubId,
        'POST',
        '/devices/fcplcn-cloud-test/commands',
        { controller: 'sockets', itemId: 'socket-1', value: false },
        { userId: 'viewer', role: 'viewer' },
      ),
      /разрешения/,
    );
    const privateReply = await bridge.request(
      hubId,
      'GET',
      '/devices/fcplcn-cloud-test/service/config',
      undefined,
      actor,
    );
    assert.equal((privateReply.data as { password: string }).password, 'private-test-secret');
    assert.equal(JSON.stringify(bridge.snapshot(hubId)).includes('private-test-secret'), false);
    const cameraPassword = 'private-camera-test-password';
    const createdCamera = await bridge.request(
      hubId,
      'POST',
      '/cameras',
      {
        name: 'Камера TLS',
        host: '192.168.10.20',
        protocol: 'onvif',
        onvifPort: 80,
        rtspPort: 554,
        rtspPath: '',
        channel: 'main',
        username: 'test-camera-user',
        password: cameraPassword,
      },
      actor,
    );
    assert.equal(createdCamera.status, 201);
    assert.equal(JSON.stringify(createdCamera.data).includes(cameraPassword), false);
    const camera = createdCamera.data as CameraView;
    const viewer = { userId: 'camera-viewer', role: 'viewer' as const };
    const cameras = await bridge.request(hubId, 'GET', '/cameras', undefined, viewer);
    assert.deepEqual(cameras.data, {
      cameras: [{ id: camera.id, name: camera.name, revision: camera.revision }],
    });
    const pendingPhoto = bridge.request(
      hubId,
      'GET',
      `/cameras/${camera.id}/snapshot`,
      undefined,
      viewer,
    );
    void pendingPhoto.catch(() => {});
    await photoStarted.promise;
    const whileCapturing = await bridge.request(
      hubId,
      'GET',
      '/devices/fcplcn-cloud-test/service/config',
      undefined,
      actor,
    );
    assert.equal(whileCapturing.status, 200);
    photoReady.resolve();
    const photo = await pendingPhoto;
    assert.equal(photo.status, 200);
    assert.deepEqual(Buffer.from((photo.data as CameraSnapshot).jpeg, 'base64'), jpeg);
    await until(() => Boolean(lastState && lastState.requestSequence >= 7));
    assert.doesNotMatch(JSON.stringify(lastState), /private-camera-test-password|Камера TLS|jpeg/);
    const observed = lastState as unknown as CloudState;
    const request: CloudRequest = {
      version: 1,
      id: randomUUID(),
      hubId,
      sessionId: observed.sessionId,
      sequence: observed.requestSequence + 1,
      expiresAtUptimeMs: observed.uptimeMs + 5000,
      method: 'POST',
      path: '/devices/fcplcn-cloud-test/commands',
      body: { controller: 'sockets', itemId: 'socket-1', value: false },
      actor,
    };
    const repliesToRequest = () => replies.filter(({ id }) => id === request.id).length;
    await observer.publishAsync(`fcplcn-cloud/v1/hubs/${hubId}/request`, JSON.stringify(request), {
      qos: 0,
      retain: false,
    });
    await until(() => repliesToRequest() === 1);
    assert.equal(calls, 2);
    await observer.publishAsync(`fcplcn-cloud/v1/hubs/${hubId}/request`, JSON.stringify(request), {
      qos: 0,
      retain: false,
    });
    await until(() => repliesToRequest() === 2);
    assert.equal(calls, 2, 'Identical duplicate returns cached reply without actuation');
    // The test observer also sends requests. Wait for the bridge to observe the new sequence
    // before giving it the connection back.
    await until(() => {
      const sockets = bridge.snapshot(hubId).snapshot?.devices[0].controllers.sockets;
      const items = sockets?.data.items as { actual: boolean }[] | undefined;
      return items?.[0]?.actual === false;
    });
    let release!: () => void;
    hold = new Promise((resolve) => {
      release = resolve;
    });
    const uncertain = bridge.request(
      hubId,
      'POST',
      '/devices/fcplcn-cloud-test/commands',
      { controller: 'sockets', itemId: 'socket-1', value: true },
      actor,
    );
    await until(() => calls === 3);
    const oldSession = bridge.snapshot(hubId).sessionId;
    await uplink.stop();
    await assert.rejects(uncertain, (error: unknown) =>
      Boolean(error && typeof error === 'object' && 'unknown' in error && error.unknown),
    );
    release();
    hold = null;
    await sleep(30);
    uplink.start();
    await until(
      () => bridge.snapshot(hubId).online && bridge.snapshot(hubId).sessionId !== oldSession,
    );
    await sleep(150);
    assert.equal(calls, 3, 'Reconnect does not replay the unconfirmed command');
    assert.equal(
      (
        await bridge.request(
          hubId,
          'POST',
          '/devices/fcplcn-cloud-test/commands',
          { controller: 'sockets', itemId: 'socket-1', value: false },
          actor,
        )
      ).status,
      200,
    );
    assert.equal(calls, 4);
    hold = new Promise((resolve) => {
      release = resolve;
    });
    const first = bridge.request(
      hubId,
      'POST',
      '/devices/fcplcn-cloud-test/commands',
      { controller: 'sockets', itemId: 'socket-1', value: true },
      actor,
    );
    await until(() => calls === 5);
    let revoked = false,
      permissionChecks = 0;
    const denied = assert.rejects(
      bridge.request(
        hubId,
        'POST',
        '/devices/fcplcn-cloud-test/commands',
        { controller: 'sockets', itemId: 'socket-1', value: false },
        actor,
        undefined,
        async () => {
          permissionChecks++;
          return { ...actor, role: revoked ? 'viewer' : 'owner' };
        },
      ),
      { statusCode: 403, unknown: false },
    );
    await sleep(20);
    assert.equal(
      permissionChecks,
      0,
      'Recheck permissions when the request reaches the queue head',
    );
    revoked = true;
    hold = null;
    release();
    assert.equal((await first).status, 200);
    await denied;
    assert.equal(permissionChecks, 1);
    assert.equal(calls, 5, 'The permission change prevents the queued command reaching the hub');
    const heating = '/devices/fcplcn-cloud-test/service/controllers/heating/enabled';
    const mode = { value: true, baseRevision: 8 };
    const service = t.mock.method(control, 'service');
    await assert.rejects(
      bridge.request(hubId, 'POST', heating, mode, { userId: 'member', role: 'operator' }),
      { statusCode: 403 },
    );
    assert.equal((await bridge.request(hubId, 'POST', heating, mode, actor)).status, 200);
    assert.deepEqual(
      service.mock.calls.map((call) => call.arguments.slice(0, 4)),
      [['fcplcn-cloud-test', 'POST', '/controllers/heating/enabled', mode]],
    );
    bridge.revoke(hubId);
    await admin.revoke(hubId);
    assert.equal(bridge.snapshot(hubId).online, false);
    await assert.rejects(
      bridge.request(hubId, 'GET', '/overview', undefined, actor),
      /связи|отозвано/,
    );
  },
);
test(
  'TLS snapshots expire in the admission queue and progress while persistence stalls',
  { timeout: 30000 },
  async (t) => {
    const options = isolatedBroker();
    if (!options) {
      t.skip('Set the isolated TLS/dynamic-security broker variables');
      return;
    }
    const admin = new BrokerAdmin(options);
    const hubId = randomUUID();
    const admission = deferred<boolean>();
    const entered = deferred<void>();
    const saving = deferred<void>();
    const saved: string[] = [];
    const staleAfterMs = 1000;
    let checks = 0;
    const bridge = new CloudBridge({
      ...options,
      staleAfterMs,
      authorizeHub: async () => {
        if (++checks !== 1) return true;
        entered.resolve();
        return admission.promise;
      },
      onSnapshot: async (_id, view) => {
        saved.push(view.snapshot!.now);
        if (saved.length === 1) await saving.promise;
      },
    });
    let publisher: Awaited<ReturnType<typeof mqtt.connectAsync>> | undefined;
    t.after(async () => {
      admission.resolve(false);
      saving.resolve();
      await publisher?.endAsync(true);
      await bridge.stop();
      await admin.revoke(hubId).catch(() => {});
      await admin.stop();
    });
    await Promise.all([admin.start(), bridge.start()]);
    const credentials = await admin.provision(hubId);
    publisher = await mqtt.connectAsync(credentials.brokerUrl, {
      protocolVersion: 5,
      clientId: hubId,
      username: credentials.username,
      password: credentials.password,
      ca: credentials.ca,
      rejectUnauthorized: true,
      reconnectPeriod: 0,
    });
    publisher.on('error', () => {});
    const atSequence = (sequence: number) =>
      new Date(Date.UTC(2026, 0, 1, 0, 0, sequence)).toISOString();
    function send(sessionId: string, sequence: number) {
      const state: CloudState = {
        version: 1,
        hubId,
        sessionId,
        sequence,
        uptimeMs: sequence,
        requestSequence: 0,
        snapshot: {
          product: { name: 'FCPLCn', fullName: 'Future City PLC Next', id: 'fcplcn' },
          mode: 'demo',
          now: atSequence(sequence),
          broker: { connected: true, error: null },
          devices: [],
          commands: [],
          scenes: { activeRun: null, runs: [], definitions: [] },
        },
      };
      return publisher!.publishAsync(
        'fcplcn-cloud/v1/hubs/' + hubId + '/state',
        JSON.stringify(state),
        { qos: 0, retain: false },
      );
    }
    await send('first', 1);
    await entered.promise;
    for (let sequence = 2; sequence <= 30; sequence++) await send('first', sequence);
    await sleep(staleAfterMs + 50);
    admission.resolve(true);
    await sleep(50);
    assert.equal(bridge.snapshot(hubId).online, false);
    assert.equal(checks, 1, 'Expired backlog never enters authorization');
    assert.deepEqual(bridge.linkEvidence(), { recent: [], stable: [] });

    const beforeReceive = Date.now();
    await send('first', 31);
    await until(() => saved.length === 1);
    const received = bridge.snapshot(hubId);
    assert.equal(received.online, true);
    assert.deepEqual(bridge.linkEvidence(), { recent: [hubId], stable: [] });
    assert.ok(Date.parse(received.lastSeenAt!) >= beforeReceive);
    for (let sequence = 32; sequence <= 60; sequence++) await send('second', sequence);
    await send('first', 61);
    await until(() => bridge.snapshot(hubId).snapshot?.now === atSequence(60));
    assert.equal(bridge.snapshot(hubId).sessionId, 'second');
    assert.deepEqual(saved, [atSequence(31)], 'The first database write is still held');
    saving.resolve();
    await until(() => saved.length === 2);
    assert.deepEqual(saved, [atSequence(31), atSequence(60)]);

    await sleep(staleAfterMs + 50);
    assert.equal(bridge.snapshot(hubId).online, false);
    assert.deepEqual(bridge.linkEvidence(), { recent: [hubId], stable: [] });

    bridge.revoke(hubId);
    await send('second', 62);
    await sleep(30);
    assert.equal(bridge.snapshot(hubId).snapshot, null);
    assert.deepEqual(bridge.linkEvidence(), { recent: [], stable: [] });
    await admin.revoke(hubId);
    await admin.revoke(hubId);
  },
);
/** @brief Read certificate material used by the local broker fixture. */
const pem = (value: string | undefined) =>
  value && !value.includes('-----BEGIN') ? readFileSync(value, 'utf8') : value;
