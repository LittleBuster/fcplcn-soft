/** @file Persistent scene plans, global modes, ordering and interruption safety. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { EngineSnapshot, HubEngine } from '../src/engine-types.js';
import type { CloudActor } from '../shared/cloud.js';
import type {
  CommandView,
  DeviceView,
  ManagementReply,
  ManagementRequest,
  SceneAction,
  SceneRun,
  WritableControllerKind,
} from '../shared/types.js';
import { HubControl } from '../server/control.js';
import { Scenes } from '../server/scenes.js';
import { currentActivity, withActivity } from '../server/activity-context.js';
import { ActivityJournal } from '../server/activity-journal.js';
import { HubDatabase } from '../server/database.js';
import { ManagementClient } from '../src/protocol/management.js';

/** @brief Build a PLC snapshot with the fields required by this scenario. */
function device(id: string, enabled = true): DeviceView {
  const module = (kind: 'security' | 'sockets' | 'lights' | 'thermostats', itemId: string) => ({
    kind,
    fresh: true,
    receivedAt: new Date().toISOString(),
    data: {
      enabled: kind === 'security' ? enabled : true,
      revision: 1,
      readyToArm: true,
      items: [{ id: itemId, name: itemId, available: true }],
    },
  });
  return {
    id,
    name: id,
    room: '',
    boardId: 'fcplcn-161608-1v0',
    firmwareVersion: 'test',
    bootId: `boot-${id}`,
    status: 'online',
    online: true,
    lastSeenAt: new Date().toISOString(),
    uptimeSec: 100,
    controllers: {
      security: module('security', 'zone-1'),
      sockets: module('sockets', 'socket-1'),
      lights: module('lights', 'light-1'),
      thermostats: module('thermostats', 'thermo-1'),
    },
  };
}

interface Call {
  deviceId: string;
  controller: WritableControllerKind;
  itemId: string;
  value: boolean;
}
/** @brief Record simulated controller commands and provide deterministic device snapshots. */
class FakeEngine implements HubEngine {
  readonly calls: Call[] = [];
  readonly state: EngineSnapshot = {
    broker: { connected: true, error: null },
    devices: [device('fcplcn-a'), device('fcplcn-b')],
    commands: [],
  };
  hook?: (call: Call) => Promise<'applied' | 'rejected' | 'unknown'>;
  /** @brief Initialize the simulated engine for the current test. */
  async start() {}
  /** @brief Stop the simulated service and discard pending test notifications. */
  async stop() {}
  /** @brief Return the current device state for assertions about the scenes flow. */
  snapshot(): EngineSnapshot {
    return structuredClone(this.state);
  }
  /** @brief Update the test registry's display name for the selected PLC. */
  rename() {}
  /** @brief Record the operation that the scenario sends to a virtual PLC. */
  async command(
    deviceId: string,
    controller: WritableControllerKind,
    itemId: string,
    value: boolean,
  ): Promise<CommandView> {
    const call = { deviceId, controller, itemId, value };
    this.calls.push(call);
    const status = (await this.hook?.(call)) ?? 'applied';
    return {
      id: `command-${this.calls.length}`,
      ...call,
      sequence: this.calls.length,
      status,
      createdAt: new Date().toISOString(),
      completedAt: new Date().toISOString(),
      error:
        status === 'applied'
          ? null
          : status === 'unknown'
            ? 'Результат неизвестен'
            : 'PLC отклонил действие',
    };
  }
}

/** @brief Insert a test water zone into the current device snapshot. */
function addWaterZone(device: DeviceView, valveOpen: boolean | null = false) {
  const sensor = {
    id: 'floor',
    name: 'Датчик на полу',
    inputId: 'in-0/1',
    contact: 'no',
    wet: false as boolean | null,
    latched: false,
  };
  const zone = {
    id: 'water',
    name: 'Ввод воды',
    relayId: 'rly-0/3',
    available: true,
    latched: false,
    valveOpen,
    error: null,
    sensors: [sensor],
  };
  const data = { enabled: true, revision: 3, items: [zone] };
  const module = {
    kind: 'leaks' as const,
    fresh: true,
    receivedAt: new Date().toISOString(),
    data,
  };
  device.controllers.leaks = module;
  device.management = { version: 1, supported: true, busy: false, sequence: 0 };
  device.connectionGeneration = 1;
  return { sensor, zone, data, module };
}

/** @brief Simulate water controls and report their command results for scenario checks. */
class WaterEngine extends FakeEngine {
  readonly zones = this.state.devices.map((device) => addWaterZone(device));
  readonly valveRequests: { deviceId: string; body: ManagementRequest['body'] }[] = [];
  readonly heatingRequests: { deviceId: string; body: ManagementRequest['body'] }[] = [];
  valveSubmissions = 0;
  hold?: (deviceId: string, request: ManagementRequest) => boolean;
  valveFeedback?: (deviceId: string) => Pick<ManagementReply, 'status' | 'data'> | undefined;
  heatingFeedback?: (deviceId: string) => Pick<ManagementReply, 'status' | 'data'> | undefined;
  private readonly management = new ManagementClient(
    () => this.snapshot(),
    async (deviceId, request) => {
      if (this.hold?.(deviceId, request)) return;
      assert.equal(request.method, 'POST');
      if (request.path === '/controllers/heating/enabled') {
        this.heatingRequests.push({ deviceId, body: request.body });
        const heating = this.state.devices.find(({ id }) => id === deviceId)?.monitoring?.heating;
        assert.ok(heating && heating.revision !== undefined);
        assert.equal(typeof request.body?.value, 'boolean');
        assert.equal(request.body?.baseRevision, heating.revision);
        const feedback = this.heatingFeedback?.(deviceId);
        if (!feedback && heating.enabled !== request.body?.value) {
          heating.enabled = request.body?.value === true;
          heating.revision++;
        }
        this.reply(
          deviceId,
          request,
          feedback?.data ?? {
            ok: true,
            enabled: heating.enabled,
            revision: heating.revision,
            boilerActual: false,
            pumpRelayId: 'rly-0/5',
            pumpActual: false,
          },
          feedback?.status,
        );
        return;
      }
      assert.equal(request.path, '/controllers/leaks/valve');
      this.valveRequests.push({ deviceId, body: request.body });
      const fixture = this.zones[this.state.devices.findIndex(({ id }) => id === deviceId)];
      assert.ok(fixture);
      assert.equal(request.body?.id, fixture.zone.id);
      assert.equal(typeof request.body?.open, 'boolean');
      const feedback = this.valveFeedback?.(deviceId);
      if (!feedback) fixture.zone.valveOpen = request.body?.open === true;
      this.reply(
        deviceId,
        request,
        feedback?.data ?? { ok: true, ...fixture.data },
        feedback?.status,
      );
    },
  );

  service: NonNullable<HubEngine['service']> = (deviceId, method, path, ...options) => {
    if (path === '/controllers/leaks/valve') this.valveSubmissions++;
    return this.management.request(deviceId, method, path, ...options);
  };

  /** @brief Return the scripted controller result to the scenario. */
  reply(deviceId: string, request: ManagementRequest, data: ManagementReply['data'], status = 200) {
    this.management.receive(deviceId, JSON.stringify({ ...request, status, data }));
  }
}

/** @brief Attach the heating controller state used by the scene under test. */
function addHeating(device: DeviceView) {
  const heating = {
    sceneControl: true as const,
    revision: 7,
    fresh: true,
    enabled: true,
    boilerAssigned: true,
    pumpAssigned: true,
    boilerActual: false,
    pumpActual: false,
  };
  device.monitoring = { ...device.monitoring, heating };
  return heating;
}

const action = (
  id = 'contactor',
  deviceId = 'fcplcn-a',
  controller: SceneAction['controller'] = 'sockets',
  itemId = 'socket-1',
  value = true,
): SceneAction => ({ id, deviceId, controller, itemId, value });
const schedule = { enabled: true, days: [1, 3, 5], time: '18:30', timeZone: 'Asia/Novosibirsk' };
/** @brief Create a temporary directory for the test's persistent files. */
function directory() {
  return mkdtempSync(join(tmpdir(), 'fcplcn-scene-unit-'));
}
/** @brief Expose a controlled promise so the test can choose when a pending operation completes. */
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
/** @brief Wait until scheduled work has drained before inspecting recorded commands. */
async function idle(scenes: Scenes): Promise<SceneRun> {
  for (let attempt = 0; attempt < 200; ++attempt) {
    const snapshot = scenes.snapshot();
    if (!snapshot.activeRun) return snapshot.runs[0];
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.fail('Scene did not complete');
}

test('forgetting a PLC removes its actions and pauses only affected schedules', async (t) => {
  const engine = new FakeEngine(),
    path = directory();
  t.after(() => rmSync(path, { recursive: true, force: true }));
  const scenes = new Scenes(engine, { directory: path });
  const remainingAction = action('other-contactor', 'fcplcn-b');
  const mixed = scenes.update('prepare', 1, [action(), remainingAction], { schedule });
  const unrelated = scenes.create('Полив', '', [remainingAction], schedule);
  const manual = scenes.create('Кнопка', '', [action()]);

  scenes.forgetDevice('fcplcn-a');
  const definitions = scenes.snapshot().definitions;
  scenes.forgetDevice('fcplcn-a');
  assert.deepEqual(scenes.snapshot().definitions, definitions);
  assert.deepEqual(
    definitions.find((scene) => scene.id === mixed.id),
    {
      ...mixed,
      revision: mixed.revision + 1,
      actions: [remainingAction],
      schedule: { ...mixed.schedule, paused: true },
    },
  );
  assert.deepEqual(
    definitions.find((scene) => scene.id === unrelated.id),
    unrelated,
  );
  assert.deepEqual(
    definitions.find((scene) => scene.id === manual.id),
    {
      ...manual,
      revision: manual.revision + 1,
      actions: [],
    },
  );
  assert.equal(engine.calls.length, 0);
  await scenes.stop();
  const reloaded = new Scenes(engine, { directory: path });
  assert.deepEqual(reloaded.snapshot().definitions, definitions);
  await reloaded.stop();
});

test('exact legacy builtin descriptions migrate without changing actions or accepting arbitrary edits', async () => {
  const engine = new FakeEngine(),
    path = directory(),
    file = join(path, 'scenes.json');
  try {
    const scenes = new Scenes(engine, { directory: path });
    scenes.update('home', 1, [action()], { schedule });
    const expected = scenes.snapshot().definitions;
    const stored = JSON.parse(readFileSync(file, 'utf8'));
    stored.definitions.find((scene: { id: string }) => scene.id === 'home').description =
      'Снять охрану на всех PLC, затем выполнить назначенные действия.';
    stored.definitions.find((scene: { id: string }) => scene.id === 'away').description =
      'Поставить все PLC на охрану, затем выполнить назначенные действия.';
    writeFileSync(file, JSON.stringify(stored));
    const reloaded = new Scenes(engine, { directory: path });
    assert.deepEqual(reloaded.snapshot().definitions, expected);
    assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')).definitions, expected);
    assert.equal(engine.calls.length, 0, 'Description migration never runs a scene');
    stored.definitions.find((scene: { id: string }) => scene.id === 'home').description +=
      ' Изменено.';
    const invalid = JSON.stringify(stored);
    writeFileSync(file, invalid);
    assert.throws(() => new Scenes(engine, { directory: path }), /Основной режим повреждён/);
    assert.equal(readFileSync(file, 'utf8'), invalid);
    await reloaded.stop();
    await scenes.stop();
  } finally {
    rmSync(path, { recursive: true, force: true });
  }
});

test('restart migrates the historical prepare description and preserves its configured actions and schedule', async () => {
  const engine = new FakeEngine(),
    path = directory(),
    file = join(path, 'scenes.json');
  try {
    const scenes = new Scenes(engine, { directory: path });
    scenes.update('prepare', 1, [action()], { schedule });
    const expected = scenes.snapshot().definitions;
    await scenes.stop();
    const stored = JSON.parse(readFileSync(file, 'utf8'));
    const prepare = stored.definitions.find((scene: { id: string }) => scene.id === 'prepare');
    prepare.description = 'Выполнить назначенные действия света, розеток, термостатов и охраны.';
    writeFileSync(file, JSON.stringify(stored));
    const upgraded = new Scenes(engine, { directory: path });
    assert.deepEqual(upgraded.snapshot().definitions, expected);
    assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')).definitions, expected);
    await upgraded.stop();
    const restarted = new Scenes(engine, { directory: path });
    assert.deepEqual(restarted.snapshot().definitions, expected);
    assert.equal(engine.calls.length, 0, 'Neither restart runs a configured action');
    await restarted.stop();
    prepare.description += ' Изменено.';
    const invalid = JSON.stringify(stored);
    writeFileSync(file, invalid);
    assert.throws(() => new Scenes(engine, { directory: path }), /Основной режим повреждён/);
    assert.equal(readFileSync(file, 'utf8'), invalid, 'Invalid input is never overwritten');
  } finally {
    rmSync(path, { recursive: true, force: true });
  }
});

test('the three modes are saved without running; real prepare remains empty', async () => {
  const engine = new FakeEngine(),
    path = directory();
  try {
    const scenes = new Scenes(engine, { directory: path });
    assert.deepEqual(
      scenes.snapshot().definitions.map((scene) => scene.name),
      ['Я дома', 'Ушел', 'Готовлюсь'],
    );
    assert.ok(
      scenes
        .snapshot()
        .definitions.every((scene) => scene.actions.length === 0 && scene.schedule === null),
    );
    assert.equal(engine.calls.length, 0);
    assert.equal(scenes.run('prepare').status, 'empty');
    assert.equal(engine.calls.length, 0);
    await scenes.stop();
  } finally {
    rmSync(path, { recursive: true, force: true });
  }
});

test('home and away include newly discovered guards, report offline targets and skip disabled modules', async () => {
  const engine = new FakeEngine();
  engine.state.devices[1].online = false;
  engine.state.devices[1].status = 'offline';
  engine.state.devices.push(device('fcplcn-disabled', false));
  const scenes = new Scenes(engine);
  assert.equal(scenes.run('home').status, 'running');
  const run = await idle(scenes);
  assert.equal(run.status, 'partial');
  assert.deepEqual(
    run.results.map((result) => result.status),
    ['applied', 'unavailable', 'skipped'],
  );
  assert.deepEqual(
    engine.calls.map((call) => call.value),
    [false],
  );
  engine.state.devices.push(device('fcplcn-new'));
  scenes.run('away');
  const away = await idle(scenes);
  assert.ok(
    away.results.some(
      (result) => result.deviceId === 'fcplcn-new' && result.value && result.status === 'applied',
    ),
  );
  assert.equal(
    engine.calls.some((call) => call.deviceId === 'fcplcn-disabled'),
    false,
  );
  await scenes.stop();
});

test('builtin home and away send guarded valve openings and confirmed closures', async (t) => {
  const engine = new WaterEngine();
  const path = directory();
  t.after(() => rmSync(path, { recursive: true, force: true }));
  const scenes = new Scenes(engine, { directory: path });
  scenes.setHouseSecurity({
    inventory: ({ devices }) => devices,
    accept() {},
    command: (id, value) => engine.command(id, 'security', 'alarm', value),
    singleCommand: (id, value) => engine.command(id, 'security', 'alarm', value),
  });

  assert.equal(scenes.run('prepare').status, 'empty');
  assert.deepEqual(engine.valveRequests, []);
  scenes.run('home');
  const home = await idle(scenes);
  assert.equal(home.status, 'completed');
  assert.deepEqual(
    home.results
      .filter(({ source }) => source === 'water')
      .map(({ controller, status, value }) => ({ controller, status, value })),
    Array(2).fill({ controller: 'leaks', status: 'applied', value: true }),
  );
  assert.deepEqual(
    engine.valveRequests,
    ['fcplcn-a', 'fcplcn-b'].map((deviceId) => ({
      deviceId,
      body: { id: 'water', open: true, baseRevision: 3, automatic: true },
    })),
  );

  scenes.run('away');
  const away = await idle(scenes);
  assert.equal(away.status, 'completed');
  assert.deepEqual(
    engine.valveRequests.slice(2),
    ['fcplcn-a', 'fcplcn-b'].map((deviceId) => ({ deviceId, body: { id: 'water', open: false } })),
  );
  await scenes.stop();
  const restarted = new Scenes(engine, { directory: path });
  t.after(() => restarted.stop());
  assert.deepEqual(restarted.snapshot().runs.slice(0, 2), [away, home]);
  assert.equal(engine.valveRequests.length, 4);
});

test('home inhibits every automatic opening on wet, latched or unknown leak telemetry', async (t) => {
  const cases = {
    wet: (fixture: WaterEngine['zones'][number]) => {
      fixture.sensor.wet = true;
    },
    latched: (fixture: WaterEngine['zones'][number]) => {
      fixture.zone.latched = true;
    },
    unknown: (fixture: WaterEngine['zones'][number]) => {
      fixture.sensor.wet = null;
    },
    'unknown valve': (fixture: WaterEngine['zones'][number]) => {
      fixture.zone.valveOpen = null;
    },
    stale: (fixture: WaterEngine['zones'][number]) => {
      fixture.module.fresh = false;
    },
  };
  for (const [name, mutate] of Object.entries(cases)) {
    await t.test(name, async () => {
      const engine = new WaterEngine();
      mutate(engine.zones[1]);
      const scenes = new Scenes(engine);
      scenes.run('home');
      const run = await idle(scenes);
      assert.equal(run.status, 'partial');
      assert.deepEqual(engine.valveRequests, []);
      assert.deepEqual(
        run.results.filter(({ source }) => source === 'water').map(({ status }) => status),
        Array(2).fill(name === 'wet' || name === 'latched' ? 'rejected' : 'unavailable'),
      );
      assert.equal(engine.calls.length, 2, 'Security still runs');
      await scenes.stop();
    });
  }
});

test('a known PLC missing after restart prevents opening water and does not prevent closing it', async (t) => {
  const engine = new WaterEngine();
  engine.state.devices.splice(1);
  engine.state.unconfirmedLeakPlcs = ['fcplcn-b'];
  engine.zones[0].zone.valveOpen = true;
  const scenes = new Scenes(engine);
  t.after(() => scenes.stop());
  scenes.run('home');
  const home = await idle(scenes);
  const opening = home.results.find(({ source }) => source === 'water');
  assert.equal(opening?.status, 'unavailable');
  assert.match(opening?.error ?? '', /fcplcn-b/);
  assert.deepEqual(engine.valveRequests, []);
  scenes.run('away');
  const away = await idle(scenes);
  assert.equal(away.results.find(({ source }) => source === 'water')?.status, 'applied');
  assert.equal(engine.zones[0].zone.valveOpen, false);
});

test('away closes independent known valves with a leak and never replays an offline close', async (t) => {
  const engine = new WaterEngine();
  const offline = device('fcplcn-offline');
  const path = directory();
  t.after(() => rmSync(path, { recursive: true, force: true }));
  engine.zones.push(addWaterZone(offline, true));
  engine.state.devices.push(offline);
  offline.online = false;
  offline.status = 'offline';
  for (const { zone } of engine.zones) zone.valveOpen = true;
  engine.zones[0].zone.latched = true;
  engine.zones[0].sensor.wet = true;
  engine.valveFeedback = (id) =>
    id === 'fcplcn-a' ? { status: 200, data: { ok: true, items: [] } } : undefined;
  const scenes = new Scenes(engine, { directory: path });
  scenes.run('away');
  const run = await idle(scenes);

  assert.equal(run.status, 'partial');
  assert.deepEqual(
    run.results
      .filter(({ source }) => source === 'water')
      .map(({ deviceId, status }) => [deviceId, status]),
    [
      ['fcplcn-a', 'unknown'],
      ['fcplcn-b', 'applied'],
      ['fcplcn-offline', 'unavailable'],
    ],
  );
  assert.deepEqual(
    engine.valveRequests.map(({ deviceId }) => deviceId),
    ['fcplcn-a', 'fcplcn-b'],
  );
  assert.equal(engine.zones[1].zone.valveOpen, false);
  offline.online = true;
  offline.status = 'online';
  offline.connectionGeneration = 2;
  await scenes.stop();
  const restarted = new Scenes(engine, { directory: path });
  t.after(() => restarted.stop());
  assert.deepEqual(restarted.snapshot().runs[0], run);
  assert.equal(engine.valveRequests.length, 2);
  assert.equal(engine.zones[2].zone.valveOpen, true);
});

test('home stops opening other valves after the first PLC refuses or fails to confirm', async (t) => {
  const outcomes = {
    'explicit PLC refusal': { status: 409, data: { ok: false, error: 'Протечка зафиксирована' } },
    'hardware confirmation failure': {
      status: 503,
      data: { ok: false, error: 'Открытие клапана не подтверждено' },
    },
    'missing feedback': { status: 200, data: { ok: true, items: [] } },
  };
  for (const [name, feedback] of Object.entries(outcomes)) {
    await t.test(name, async () => {
      const engine = new WaterEngine();
      engine.valveFeedback = () => feedback;
      const scenes = new Scenes(engine);
      scenes.run('home');
      const run = await idle(scenes);

      assert.deepEqual(
        engine.valveRequests.map(({ deviceId }) => deviceId),
        ['fcplcn-a'],
      );
      assert.deepEqual(
        run.results.filter(({ source }) => source === 'water').map(({ status }) => status),
        [feedback.status === 409 ? 'rejected' : 'unknown', 'unavailable'],
      );
      await scenes.stop();
    });
  }
});

test('queued home opening is rechecked for leak, revision and reconnection just before dispatch', async (t) => {
  const cases = {
    leak: (engine: WaterEngine) => {
      engine.zones[1].sensor.wet = true;
    },
    revision: (engine: WaterEngine) => {
      engine.zones[0].data.revision++;
    },
    reconnect: (engine: WaterEngine) => {
      engine.state.devices[0].connectionGeneration = 2;
    },
  };
  for (const [name, mutate] of Object.entries(cases)) {
    await t.test(name, async () => {
      const engine = new WaterEngine();
      const scenes = new Scenes(engine);
      let blocker: ManagementRequest | undefined;
      engine.hold = (_deviceId, request) => {
        if (request.path !== '/config') return false;
        blocker = request;
        return true;
      };
      const earlier = engine.service('fcplcn-a', 'GET', '/config');
      assert.ok(blocker);
      scenes.run('home');
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(engine.valveSubmissions, 1);
      assert.equal(engine.valveRequests.length, 0);
      mutate(engine);
      engine.reply('fcplcn-a', blocker, { ok: true });
      await earlier;
      const run = await idle(scenes);

      assert.deepEqual(engine.valveRequests, []);
      const first = run.results.find(
        ({ source, deviceId }) => source === 'water' && deviceId === 'fcplcn-a',
      );
      assert.equal(first?.status, name === 'reconnect' ? 'unavailable' : 'rejected');
      await scenes.stop();
    });
  }
});

test('custom scenes run selected valves in saved order and keep the confirmed results after restart', async (t) => {
  const engine = new WaterEngine(),
    path = directory();
  t.after(() => rmSync(path, { recursive: true, force: true }));
  const scenes = new Scenes(engine, { directory: path });
  const events: string[] = [];
  engine.hook = async ({ controller }) => {
    events.push(controller);
    return 'applied';
  };
  engine.valveFeedback = (id) => {
    events.push(`valve:${id}`);
    return undefined;
  };
  const custom = scenes.create('Вода в кухне', '', [
    action('kitchen-light', 'fcplcn-a', 'lights', 'light-1', true),
    action('kitchen-water', 'fcplcn-a', 'leaks', 'water', true),
    action('garage-water', 'fcplcn-b', 'leaks', 'water', false),
    action('kitchen-thermostat', 'fcplcn-a', 'thermostats', 'thermo-1', true),
  ]);
  engine.zones[1].zone.valveOpen = true;
  scenes.run(custom.id);
  const run = await idle(scenes);
  assert.deepEqual(events, ['lights', 'valve:fcplcn-a', 'valve:fcplcn-b', 'thermostats']);
  assert.deepEqual(engine.valveRequests, [
    { deviceId: 'fcplcn-a', body: { id: 'water', open: true, baseRevision: 3, automatic: true } },
    { deviceId: 'fcplcn-b', body: { id: 'water', open: false } },
  ]);
  assert.equal(run.status, 'completed');
  assert.ok(
    run.results.every(({ source, status }) => source === 'configured' && status === 'applied'),
  );
  assert.equal(engine.zones[0].zone.valveOpen, true);
  assert.equal(engine.zones[1].zone.valveOpen, false);
  assert.throws(() => scenes.update('home', 1, [custom.actions[1]]), /общее действие/);
  assert.throws(() => scenes.update('away', 1, [custom.actions[2]]), /общее действие/);
  await scenes.stop();

  const restored = new Scenes(engine, { directory: path });
  assert.deepEqual(
    restored.snapshot().definitions.find(({ id }) => id === custom.id),
    custom,
  );
  assert.deepEqual(restored.snapshot().runs[0], run);
  assert.equal(engine.valveRequests.length, 2);
  await restored.stop();
});

test('a later scene action is rejected when a thermostat keeps its ID but changes revision', async () => {
  const engine = new FakeEngine();
  const thermostat = engine.state.devices[0].controllers.thermostats!;
  const scenes = new Scenes(engine);
  const custom = scenes.create('Нагрев', '', [
    action(),
    action('heat', 'fcplcn-a', 'thermostats', 'thermo-1', true),
  ]);
  engine.hook = async () => {
    thermostat.data.revision = 2;
    return 'applied';
  };
  scenes.run(custom.id);
  const run = await idle(scenes);
  assert.deepEqual(
    run.results.map(({ status }) => status),
    ['applied', 'rejected'],
  );
  assert.match(run.results[1].error ?? '', /Привязка канала изменилась/);
  assert.equal(engine.calls.length, 1);
  await scenes.stop();
});

test('a latched alarm on another PLC blocks opening in a custom scene while closing is still allowed', async () => {
  const engine = new WaterEngine();
  engine.zones[1].zone.latched = true;
  engine.zones[1].zone.valveOpen = true;
  const scenes = new Scenes(engine);
  const custom = scenes.create('Переключить подачу воды', '', [
    action('open-clean', 'fcplcn-a', 'leaks', 'water', true),
    action('close-alarm', 'fcplcn-b', 'leaks', 'water', false),
  ]);
  scenes.run(custom.id);
  const run = await idle(scenes);
  assert.equal(run.status, 'partial');
  assert.deepEqual(
    run.results.map(({ status }) => status),
    ['rejected', 'applied'],
  );
  assert.match(run.results[0].error ?? '', /протечка/i);
  assert.deepEqual(engine.valveRequests, [
    { deviceId: 'fcplcn-b', body: { id: 'water', open: false } },
  ]);
  assert.equal(engine.zones[0].zone.valveOpen, false);
  assert.equal(engine.zones[1].zone.valveOpen, false);
  assert.equal(engine.zones[1].zone.latched, true);
  await scenes.stop();
});

test('a PLC refusal stops later automatic openings in a custom scene and permits an independent close', async () => {
  const engine = new WaterEngine();
  const additional = device('fcplcn-c');
  engine.zones.push(addWaterZone(additional));
  engine.state.devices.push(additional);
  engine.zones[1].zone.valveOpen = true;
  engine.valveFeedback = (id) =>
    id === 'fcplcn-a'
      ? { status: 409, data: { ok: false, error: 'Зафиксирована протечка' } }
      : undefined;
  const scenes = new Scenes(engine);
  const custom = scenes.create('Управление вводами воды', '', [
    action('open-first', 'fcplcn-a', 'leaks', 'water', true),
    action('close-peer', 'fcplcn-b', 'leaks', 'water', false),
    action('open-later', 'fcplcn-c', 'leaks', 'water', true),
  ]);
  scenes.run(custom.id);
  const run = await idle(scenes);
  assert.deepEqual(
    run.results.map(({ status }) => status),
    ['rejected', 'applied', 'unavailable'],
  );
  assert.deepEqual(
    engine.valveRequests.map(({ deviceId, body }) => [deviceId, body?.open]),
    [
      ['fcplcn-a', true],
      ['fcplcn-b', false],
    ],
  );
  assert.ok(engine.zones.every(({ zone }) => zone.valveOpen === false));
  await scenes.stop();
});

test('heating automation is changed with a revision-bound service action in the configured order', async () => {
  const engine = new WaterEngine();
  const heating = addHeating(engine.state.devices[0]);
  const scenes = new Scenes(engine);
  const events: string[] = [];
  engine.hook = async ({ controller }) => {
    events.push(controller);
    return 'applied';
  };
  engine.heatingFeedback = () => {
    events.push('heating');
    return undefined;
  };
  const stop = action('stop-heating', 'fcplcn-a', 'heating', 'automation', false);
  const custom = scenes.create('Экономия', '', [
    action('light', 'fcplcn-a', 'lights', 'light-1', false),
    stop,
    action('socket', 'fcplcn-b', 'sockets', 'socket-1', false),
  ]);
  assert.throws(() => scenes.create('Реле', '', [{ ...stop, itemId: 'boiler' }]), /автоматик/);

  scenes.run(custom.id);
  const disabled = await idle(scenes);
  assert.equal(disabled.status, 'completed');
  assert.equal(disabled.results[1].controller, 'heating');
  assert.equal(disabled.results[1].status, 'applied');
  assert.deepEqual(events, ['lights', 'heating', 'sockets']);
  assert.equal(heating.enabled, false);

  const start = scenes.create('Тепло', '', [{ ...stop, id: 'start-heating', value: true }]);
  scenes.run(start.id);
  assert.equal((await idle(scenes)).results[0].status, 'applied');
  assert.equal(heating.enabled, true);
  assert.deepEqual(engine.heatingRequests, [
    { deviceId: 'fcplcn-a', body: { value: false, baseRevision: 7 } },
    { deviceId: 'fcplcn-a', body: { value: true, baseRevision: 8 } },
  ]);
  await scenes.stop();
});

test('heating rejects a changed revision and never reports an unconfirmed boiler shutdown as applied', async () => {
  const engine = new WaterEngine();
  const heating = addHeating(engine.state.devices[0]);
  const scenes = new Scenes(engine);
  const stop = action('stop-heating', 'fcplcn-a', 'heating', 'automation', false);
  const custom = scenes.create('Экономия', '', [action(), stop]);
  engine.hook = async () => {
    heating.revision++;
    return 'applied';
  };
  scenes.run(custom.id);
  const changed = await idle(scenes);
  assert.equal(changed.status, 'partial');
  assert.notEqual(changed.results[1].status, 'applied');
  assert.match(changed.results[1].error ?? '', /настройки|ревизи/i);
  assert.deepEqual(engine.heatingRequests, []);

  const onlyStop = scenes.create('Выключить отопление', '', [stop]);
  engine.heatingFeedback = () => ({
    status: 200,
    data: {
      ok: true,
      enabled: false,
      revision: heating.revision + 1,
      boilerActual: true,
      pumpRelayId: 'rly-0/5',
      pumpActual: false,
    },
  });
  scenes.run(onlyStop.id);
  const unconfirmed = await idle(scenes);
  assert.equal(unconfirmed.results[0].status, 'unknown');
  assert.equal(engine.heatingRequests.length, 1);
  await scenes.stop();
});

test('cloud operators may run a valve close scene but need owner rights for custom opening and heating', async () => {
  const engine = new WaterEngine();
  addHeating(engine.state.devices[0]);
  const scenes = new Scenes(engine);
  const control = new HubControl({
    engine,
    scenes,
    mode: 'mqtt',
    product: { name: 'FCPLCn', fullName: 'Future City PLC Next', id: 'fcplcn' },
  });
  try {
    const operator: CloudActor = { userId: 'operator', role: 'operator', securityControl: true };
    const owner: CloudActor = { userId: 'owner', role: 'owner' };
    const open = scenes.create('Открыть воду', '', [
      action('open-water', 'fcplcn-a', 'leaks', 'water', true),
    ]);
    const close = scenes.create('Перекрыть воду', '', [
      action('close-water', 'fcplcn-a', 'leaks', 'water', false),
    ]);
    const heating = scenes.create('Экономия', '', [
      action('stop-heating', 'fcplcn-a', 'heating', 'automation', false),
    ]);
    for (const scene of [open, heating]) {
      assert.throws(() => control.runScene(scene.id, operator), { statusCode: 403 });
    }
    assert.deepEqual(engine.valveRequests, []);
    assert.deepEqual(engine.heatingRequests, []);

    control.runScene(close.id, operator);
    assert.equal((await idle(scenes)).status, 'completed');
    control.runScene(open.id, owner);
    assert.equal((await idle(scenes)).status, 'completed');
    control.runScene(heating.id, owner);
    assert.equal((await idle(scenes)).status, 'completed');
    assert.equal(engine.valveRequests.length, 2);
    assert.equal(engine.heatingRequests.length, 1);
  } finally {
    control.close();
    await scenes.stop();
  }
});

test('security phase precedes configured actions, preserving the saved cross-PLC order and serial dispatch', async () => {
  const engine = new FakeEngine(),
    scenes = new Scenes(engine);
  let active = 0,
    maximum = 0;
  engine.hook = async () => {
    maximum = Math.max(maximum, ++active);
    await new Promise((resolve) => setTimeout(resolve, 2));
    active--;
    return 'applied';
  };
  scenes.update('away', 1, [
    action('first-extra', 'fcplcn-b', 'lights', 'light-1', false),
    action('contactor', 'fcplcn-a', 'sockets', 'socket-1', false),
  ]);
  scenes.run('away');
  assert.equal((await idle(scenes)).status, 'completed');
  assert.deepEqual(
    engine.calls.map((call) => `${call.deviceId}/${call.controller}/${call.value}`),
    [
      'fcplcn-a/security/true',
      'fcplcn-b/security/true',
      'fcplcn-b/lights/false',
      'fcplcn-a/sockets/false',
    ],
  );
  assert.equal(maximum, 1);
  await scenes.stop();
});

test('custom scene CRUD is revision checked and can address security, while builtin guard targets are immutable', async () => {
  const engine = new FakeEngine(),
    scenes = new Scenes(engine);
  const custom = scenes.create('Ночной режим', 'Первый этаж', [
    action('alarm', 'fcplcn-a', 'security', 'alarm', true),
  ]);
  assert.match(custom.id, /^scene-/);
  assert.equal(custom.builtin, false);
  assert.throws(
    () => scenes.update('home', 1, [action('alarm', 'fcplcn-a', 'security', 'alarm', false)]),
    /охрана управляется/,
  );
  assert.throws(() => scenes.update('home', 1, [], { name: 'Иное' }), /фиксированы/);
  assert.throws(() => scenes.delete('home', 1), /удалить нельзя/);
  assert.throws(() => scenes.update(custom.id, custom.revision, [], { name: null }), /название/);
  const changed = scenes.update(custom.id, custom.revision, custom.actions, {
    name: 'Ночь',
    description: 'Поставить первый этаж',
  });
  assert.equal(changed.revision, 2);
  assert.throws(() => scenes.update(custom.id, 1, []), /изменился/);
  scenes.run(changed.id);
  assert.equal((await idle(scenes)).results[0].source, 'configured');
  scenes.delete(changed.id, changed.revision);
  assert.equal(scenes.snapshot().runs[0].name, 'Ночь');
  assert.throws(() => scenes.run(changed.id), /не найден/);
  await scenes.stop();
});

test('action validation rejects duplicate targets, unknown bindings, malformed states and excessive lists', async () => {
  const scenes = new Scenes(new FakeEngine());
  assert.throws(
    () => scenes.create('Bad', '', [action(), { ...action('another'), value: false }]),
    /только один раз/,
  );
  assert.throws(
    () => scenes.create('Bad', '', [action('same'), action('same', 'fcplcn-b')]),
    /только один раз/,
  );
  assert.throws(
    () => scenes.create('Bad', '', [action('missing', 'fcplcn-a', 'lights', 'missing')]),
    /существующий канал/,
  );
  assert.throws(() => scenes.create('Bad', '', [{ ...action(), value: 'toggle' }]), /состояние/);
  assert.throws(
    () => scenes.create('Bad', '', [{ ...action(), controller: 'meteo' }]),
    /состояние/,
  );
  assert.throws(
    () =>
      scenes.create(
        'Bad',
        '',
        Array.from({ length: 65 }, (_, index) => action(`a-${index}`)),
      ),
    /64/,
  );
  for (let index = 0; index < 29; ++index) scenes.create(`Scene ${index}`, '', []);
  assert.throws(() => scenes.create('Overflow', '', []), /32/);
  await scenes.stop();
});

test('schedules validate weekdays, time and IANA zone, persist and retain manual/scheduled trigger provenance', async () => {
  const engine = new FakeEngine(),
    path = directory();
  try {
    const scenes = new Scenes(engine, { directory: path });
    const custom = scenes.create('Вечер', '', [action()], schedule);
    for (const invalid of [
      { ...schedule, days: [0] },
      { ...schedule, days: [1, 1] },
      { ...schedule, days: [] },
      { ...schedule, time: '7:05' },
      { ...schedule, time: '24:00' },
      { ...schedule, timeZone: 'Missing/Zone' },
      { ...schedule, enabled: 'yes' },
      { ...schedule, paused: 'yes' },
    ])
      assert.throws(
        () => scenes.update(custom.id, 1, custom.actions, { schedule: invalid }),
        /расписания/,
      );
    const restored = new Scenes(engine, { directory: path });
    assert.deepEqual(
      restored.snapshot().definitions.find((scene) => scene.id === custom.id)?.schedule,
      schedule,
    );
    const scheduled = restored.run(custom.id, 'schedule');
    assert.equal(scheduled.trigger, 'schedule');
    await idle(restored);
    const clear = restored.update(custom.id, 1, custom.actions, { schedule: null });
    assert.equal(clear.schedule, null);
    await restored.stop();
    await scenes.stop();
  } finally {
    rmSync(path, { recursive: true, force: true });
  }
});

test('pausing preserves missing PLC actions and manual mode clears the previous pause', () => {
  const engine = new FakeEngine();
  const scenes = new Scenes(engine);
  const scene = scenes.create('Полив', '', [action()], schedule);
  engine.state.devices = [];
  const paused = scenes.setScheduleEnabled(scene.id, scene.revision, false);
  assert.deepEqual(scenes.setScheduleEnabled(scene.id, paused.revision, false), paused);
  assert.deepEqual(paused.actions, scene.actions);
  const manual = scenes.update(scene.id, paused.revision, [], {
    schedule: { ...schedule, enabled: false },
  });
  assert.deepEqual(manual.schedule, { ...schedule, enabled: false });
  assert.throws(() => scenes.setScheduleEnabled(scene.id, manual.revision, true), /нет расписания/);
  const scheduled = scenes.update(scene.id, manual.revision, [], { schedule });
  assert.deepEqual(scheduled.schedule, schedule);
  assert.deepEqual(engine.calls, []);
});

test('only one scene runs globally; stop marks in-flight unknown and never executes remaining commands', async () => {
  const engine = new FakeEngine(),
    waiting = deferred<'applied'>(),
    scenes = new Scenes(engine);
  engine.hook = async () => waiting.promise;
  const custom = scenes.create('Остановить', '', [
    action(),
    action('light', 'fcplcn-b', 'lights', 'light-1'),
  ]);
  scenes.run(custom.id);
  await Promise.resolve();
  assert.equal(engine.calls.length, 1);
  assert.throws(() => scenes.run('home'), /ещё выполняется/);
  assert.throws(() => scenes.update(custom.id, 1, []), /ещё выполняется/);
  assert.throws(() => scenes.delete(custom.id, 1), /ещё выполняется/);
  assert.throws(() => scenes.create('Busy', '', []), /ещё выполняется/);
  await scenes.stop();
  waiting.resolve('applied');
  await Promise.resolve();
  const stopped = scenes.snapshot().runs[0];
  assert.equal(stopped.status, 'interrupted');
  assert.deepEqual(
    stopped.results.map((result) => result.status),
    ['unknown', 'unavailable'],
  );
  assert.equal(engine.calls.length, 1);
});

test('a PLC reboot mid-scene rejects that captured boot without blocking other healthy devices', async () => {
  const engine = new FakeEngine(),
    scenes = new Scenes(engine);
  engine.hook = async () => {
    engine.state.devices[0].bootId = 'new-boot';
    return 'applied';
  };
  const custom = scenes.create('Reboot', '', [
    action(),
    action('light', 'fcplcn-a', 'lights', 'light-1'),
    action('other', 'fcplcn-b', 'lights', 'light-1'),
  ]);
  scenes.run(custom.id);
  const run = await idle(scenes);
  assert.equal(run.status, 'partial');
  assert.deepEqual(
    run.results.map((result) => result.status),
    ['applied', 'unavailable', 'applied'],
  );
  assert.match(run.results[1].error!, /перезапущен/);
  assert.equal(engine.calls.length, 2);
  await scenes.stop();
});

test('an uncertain command cancels remaining old-scene work even after an immediate reconnect', async () => {
  const engine = new FakeEngine(),
    scenes = new Scenes(engine);
  engine.hook = async () => {
    engine.state.broker.connected = false;
    engine.state.broker.connected = true;
    return 'unknown';
  };
  const custom = scenes.create('No replay', '', [
    action(),
    action('other', 'fcplcn-b', 'lights', 'light-1'),
  ]);
  scenes.run(custom.id);
  const run = await idle(scenes);
  assert.deepEqual(
    run.results.map((result) => result.status),
    ['unknown', 'unavailable'],
  );
  assert.equal(engine.calls.length, 1);
  await scenes.stop();
});

test('known guard refusal is visible and still permits explicitly configured later actions', async () => {
  const engine = new FakeEngine(),
    scenes = new Scenes(engine);
  engine.hook = async (call) => (call.controller === 'security' ? 'rejected' : 'applied');
  scenes.update('away', 1, [action('contactor', 'fcplcn-a', 'sockets', 'socket-1', false)]);
  scenes.run('away');
  const run = await idle(scenes);
  assert.equal(run.status, 'partial');
  assert.deepEqual(
    run.results.map((result) => result.status),
    ['rejected', 'rejected', 'applied'],
  );
  await scenes.stop();
});

test('plans are committed before dispatch and corrupt files are never replaced by defaults', async () => {
  const engine = new FakeEngine(),
    path = directory(),
    file = join(path, 'scenes.json');
  try {
    const scenes = new Scenes(engine, { directory: path });
    const custom = scenes.create('Stored', '', [action()]);
    engine.hook = async () => {
      const saved = JSON.parse(readFileSync(file, 'utf8'));
      assert.equal(saved.runs[0].status, 'running');
      assert.equal(saved.runs[0].results[0].status, 'pending');
      return 'applied';
    };
    scenes.run(custom.id);
    await idle(scenes);
    await scenes.stop();
    writeFileSync(file, '{broken');
    assert.throws(() => new Scenes(engine, { directory: path }), /без замены/);
    assert.equal(readFileSync(file, 'utf8'), '{broken');
  } finally {
    rmSync(path, { recursive: true, force: true });
  }
});

test('a plan save failure refuses execution and a result save failure interrupts remaining actions', async () => {
  const engine = new FakeEngine(),
    path = directory(),
    file = join(path, 'scenes.json'),
    backup = join(path, 'saved.json');
  try {
    const scenes = new Scenes(engine, { directory: path });
    const custom = scenes.create('Storage', '', [
      action(),
      action('light', 'fcplcn-b', 'lights', 'light-1'),
    ]);
    renameSync(file, backup);
    mkdirSync(file);
    assert.throws(() => scenes.run(custom.id), /сохранить/);
    assert.equal(engine.calls.length, 0);
    assert.equal(scenes.snapshot().runs.length, 0);
    rmSync(file, { recursive: true });
    renameSync(backup, file);
    engine.hook = async () => {
      renameSync(file, backup);
      mkdirSync(file);
      return 'applied';
    };
    scenes.run(custom.id);
    const run = await idle(scenes);
    assert.equal(run.status, 'interrupted');
    assert.deepEqual(
      run.results.map((result) => result.status),
      ['applied', 'unavailable'],
    );
    assert.ok(scenes.snapshot().storageError);
    assert.equal(engine.calls.length, 1);
    rmSync(file, { recursive: true });
    renameSync(backup, file);
    const reconstructed = new Scenes(engine, { directory: path });
    assert.equal(reconstructed.snapshot().runs[0].status, 'interrupted');
    assert.equal(engine.calls.length, 1, 'Startup must not replay persisted pending actions');
    await reconstructed.stop();
    await scenes.stop();
  } finally {
    rmSync(path, { recursive: true, force: true });
  }
});

test('restoring a running journal marks pending results unknown without dispatching, with bounded history', async () => {
  const engine = new FakeEngine(),
    waiting = deferred<'applied'>(),
    path = directory();
  try {
    const scenes = new Scenes(engine, { directory: path });
    const custom = scenes.create('Interrupted', '', [
      action(),
      action('light', 'fcplcn-b', 'lights', 'light-1'),
    ]);
    engine.hook = async () => waiting.promise;
    scenes.run(custom.id);
    await Promise.resolve();
    const recovered = new Scenes(engine, { directory: path });
    assert.equal(recovered.snapshot().activeRun, null);
    assert.equal(recovered.snapshot().runs[0].status, 'interrupted');
    assert.deepEqual(
      recovered.snapshot().runs[0].results.map((result) => result.status),
      ['unknown', 'unknown'],
    );
    assert.equal(engine.calls.length, 1);
    for (let index = 0; index < 25; ++index) recovered.run('prepare');
    assert.equal(recovered.snapshot().runs.length, 20);
    await scenes.stop();
    waiting.resolve('applied');
    await recovered.stop();
  } finally {
    rmSync(path, { recursive: true, force: true });
  }
});

const databaseUrl = process.env.FCPLCN_HUB_TEST_DATABASE_URL;

test(
  'PostgreSQL commits scene plans before dispatch and preserves actors, acknowledgements, and interruptions',
  { skip: !databaseUrl },
  async () => {
    if (!databaseUrl) return;
    const path = directory();
    const engine = new WaterEngine();
    const schema = 'scenes_test_' + randomUUID().replaceAll('-', '');
    const admin = new HubDatabase(databaseUrl);
    const database = new HubDatabase(databaseUrl, { schema });
    let scenes: Scenes | undefined;
    let activity: ActivityJournal | undefined;
    try {
      await admin.query(`CREATE SCHEMA "${schema}"`);
      activity = await ActivityJournal.open(database);
      const legacy = new Scenes(engine, { directory: path });
      const scene = legacy.create('Проверка', '', [action()]);
      const imported = legacy.run(scene.id);
      await idle(legacy);
      await legacy.stop();
      const file = join(path, 'scenes.json');
      const legacyFile = JSON.parse(readFileSync(file, 'utf8'));
      scenes = await Scenes.open(engine, { directory: path, database });
      assert.equal(scenes.snapshot().runs[0].id, imported.id);
      assert.equal(scenes.snapshot().runs[0].status, 'completed');
      assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), { ...legacyFile, runs: [] });

      const readRun = async (id: string) => {
        const { rows } = await database.query<{ data: SceneRun }>(
          'SELECT data FROM hub_scene_runs WHERE id = $1',
          [id],
        );
        return rows[0]?.data;
      };
      const actor = { source: 'telegram' as const, name: 'Хозяин', id: '1234' };
      engine.hook = async () => {
        const context = currentActivity();
        assert.deepEqual(context?.actor, actor);
        assert.ok(context.sceneRunId);
        const saved = await readRun(context.sceneRunId);
        assert.equal(saved.status, 'running');
        assert.equal(saved.results[0].status, 'pending');
        assert.deepEqual(saved.actor, actor);
        return 'applied';
      };
      const opened = scenes;
      const accepted = await withActivity({ actor }, () => opened.startRun(scene.id));
      const completed = await idle(opened);
      assert.equal(completed.status, 'completed', completed.results[0].error ?? undefined);
      assert.deepEqual(await readRun(accepted.id), completed);
      assert.equal(completed.results[0].deviceId, 'fcplcn-a');
      assert.equal(completed.results[0].status, 'applied');
      assert.ok(completed.results[0].commandId);
      assert.ok(completed.completedAt);

      const controller = new AbortController();
      const locked = deferred<void>();
      const release = deferred<void>();
      const held = database.transaction(async (sql) => {
        await sql.query('LOCK TABLE hub_scene_runs IN ACCESS EXCLUSIVE MODE');
        locked.resolve();
        await release.promise;
      });
      await locked.promise;
      const expired = opened.startRun(scene.id, 'manual', controller.signal);
      try {
        await assert.rejects(opened.startRun(scene.id), /выполняется/);
        controller.abort();
      } finally {
        release.resolve();
        await held;
      }
      await assert.rejects(expired, /истёк/);
      const interrupted = opened.snapshot().runs[0];
      assert.equal(interrupted.status, 'interrupted');
      assert.equal(interrupted.results[0].status, 'unavailable');
      assert.deepEqual(await readRun(interrupted.id), interrupted);
      assert.equal(engine.calls.length, 2);

      const previousStart = Date.now() - 86_400_000;
      const old = {
        ...completed,
        id: randomUUID(),
        startedAt: new Date(previousStart).toISOString(),
        status: 'running',
        completedAt: null,
        results: [
          { ...completed.results[0], status: 'pending', commandId: undefined },
          {
            ...completed.results[0],
            id: 'configured:light',
            deviceId: 'fcplcn-b',
            deviceName: 'fcplcn-b',
            controller: 'lights',
            itemId: 'light-1',
            status: 'pending',
            commandId: undefined,
          },
        ],
      };
      await database.query('INSERT INTO hub_scene_runs VALUES ($1, $2, $3)', [
        old.id,
        old.startedAt,
        old,
      ]);
      const acknowledgement: CommandView = {
        id: randomUUID(),
        sceneRunId: old.id,
        deviceId: old.results[0].deviceId,
        controller: 'sockets',
        itemId: old.results[0].itemId,
        value: old.results[0].value,
        sequence: 8,
        status: 'applied',
        createdAt: new Date(previousStart + 1000).toISOString(),
        completedAt: new Date(previousStart + 2000).toISOString(),
        error: null,
      };
      await activity.commandStarted({ ...acknowledgement, status: 'pending', completedAt: null });
      await activity.commandFinished(acknowledgement);
      for (let index = 0; index < 22; ++index) await opened.startRun('prepare', 'schedule');
      engine.hook = undefined;
      const water = await opened.startRun('home', 'schedule');
      const waterCompleted = await idle(opened);
      assert.deepEqual(
        waterCompleted.results
          .filter(({ source }) => source === 'water')
          .map(({ status }) => status),
        ['applied', 'applied'],
      );
      assert.deepEqual(await readRun(water.id), waterCompleted);
      await opened.stop();
      const expiredId = randomUUID();
      const expiredAt = new Date(Date.now() - 8 * 86_400_000).toISOString();
      await database.query('INSERT INTO hub_scene_runs VALUES ($1, $2, $3)', [
        expiredId,
        expiredAt,
        { ...old, id: expiredId, startedAt: expiredAt },
      ]);
      scenes = await Scenes.open(engine, { directory: path, database });
      assert.equal(await readRun(expiredId), undefined, 'Expired runs cannot resume on startup');
      assert.equal(scenes.snapshot().runs.length, 20);
      assert.equal(scenes.snapshot().activeRun, null);
      assert.equal(scenes.snapshot().runs[0].actor?.source, 'schedule');
      assert.deepEqual(
        scenes.snapshot().runs.find(({ id }) => id === water.id),
        waterCompleted,
      );
      assert.equal(engine.valveRequests.length, 2, 'Startup must never repeat valve operations');
      assert.deepEqual(await readRun(accepted.id), completed);
      assert.equal((await readRun(imported.id)).status, 'completed');
      const recovered = await readRun(old.id);
      assert.equal(recovered.status, 'interrupted');
      assert.deepEqual(
        recovered.results.map((result) => result.status),
        ['applied', 'unknown'],
      );
      assert.equal(recovered.results[0].commandId, acknowledgement.id);
      assert.equal(engine.calls.length, 4, 'Startup must never resume interrupted actions');
      assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), { ...legacyFile, runs: [] });

      await database.query('ALTER TABLE hub_scene_runs RENAME TO unavailable_scene_runs');
      await assert.rejects(scenes.startRun(scene.id), /PostgreSQL/);
      assert.equal(engine.calls.length, 4, 'A failed insert must prevent dispatch');
    } finally {
      await scenes?.stop();
      await activity?.close();
      await database.close();
      await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      await admin.close();
      rmSync(path, { recursive: true, force: true });
    }
  },
);

test('saved schedules are optional for version-one compatibility and deleted bindings fail visibly', async () => {
  const engine = new FakeEngine(),
    path = directory(),
    file = join(path, 'scenes.json');
  try {
    const scenes = new Scenes(engine, { directory: path });
    const custom = scenes.create('Old schema', '', [action()]);
    const stored = JSON.parse(readFileSync(file, 'utf8'));
    for (const definition of stored.definitions) delete definition.schedule;
    writeFileSync(file, JSON.stringify(stored));
    const restored = new Scenes(engine, { directory: path });
    assert.ok(restored.snapshot().definitions.every((definition) => definition.schedule === null));
    delete engine.state.devices[0].controllers.sockets;
    const run = restored.run(custom.id);
    assert.equal(run.status, 'failed');
    assert.equal(run.results[0].status, 'unavailable');
    assert.equal(engine.calls.length, 0);
    await restored.stop();
    await scenes.stop();
  } finally {
    rmSync(path, { recursive: true, force: true });
  }
});
