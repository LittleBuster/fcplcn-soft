/** @file Persistent scene plans, global modes, ordering and interruption safety. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs, {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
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
import { dispatchHubRoute } from '../server/control-routes.js';
import { HouseSecurity } from '../server/house-security.js';
import { Scenes } from '../server/scenes.js';
import { SceneStore } from '../server/scenes/store.js';
import { isUncertainReplacement } from '../server/durable-replace.js';
import { SceneScheduler } from '../server/scheduler.js';
import { currentActivity, withActivity } from '../server/activity-context.js';
import { ActivityJournal } from '../server/activity-journal.js';
import { HubDatabase } from '../server/database.js';
import { ManagementClient } from '../src/protocol/management.js';
import { withLookupFailure, withReadOnlyCommit } from './storage-fault.js';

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

test('manual scene runs pin the displayed revision before dispatch and preserve legacy requests', async (t) => {
  const engine = new FakeEngine();
  const scenes = new Scenes(engine);
  const control = new HubControl({
    engine,
    scenes,
    mode: 'mqtt',
    product: { name: 'FCPLCn', fullName: 'Future City PLC Next', id: 'fcplcn' },
  });
  t.after(async () => {
    await control.close();
    await scenes.stop();
  });
  const first = scenes.create('Свет', '', [action()]);
  assert.equal(control.overview().scenes.runRevisionVersion, 1);
  assert.equal(control.overview(true).scenes.runRevisionVersion, 1);
  const run = (body: Record<string, unknown>) =>
    dispatchHubRoute(control, 'POST', '/scenes/' + first.id + '/run', body);
  const current = scenes.update(first.id, first.revision, [action('new', 'fcplcn-b')]);
  for (const body of [{ baseRevision: 0 }, { baseRevision: '2' }, { baseRevision: 2, retry: true }])
    await assert.rejects(run(body), { statusCode: 400 });
  await assert.rejects(run({ baseRevision: first.revision }), { statusCode: 409 });
  assert.deepEqual(engine.calls, []);
  assert.deepEqual(scenes.snapshot().runs, []);
  const accepted = run({ baseRevision: current.revision });
  assert.throws(() => scenes.update(current.id, current.revision, [action()]), { statusCode: 409 });
  assert.equal((await accepted).status, 202);
  await idle(scenes);
  assert.equal((await run({})).status, 202);
  await idle(scenes);
  assert.deepEqual(
    engine.calls.map(({ deviceId }) => deviceId),
    ['fcplcn-b', 'fcplcn-b'],
  );
});

for (const journal of ['file', 'database']) {
  test(`a scheduled home plan cannot disarm after its minute during a ${journal} commit`, async (t) => {
    const engine = new FakeEngine();
    const store = new SceneStore({});
    const scenes = new Scenes(engine, {}, store);
    const house = new HouseSecurity(engine, scenes);
    let now = new Date('2026-11-20T11:29:00Z');
    const scheduler = new SceneScheduler(scenes, { now: () => now });
    t.after(async () => {
      scheduler.stop();
      house.stop();
      await scenes.stop();
    });
    scenes.update('home', 1, [action()], { schedule });
    const advance = () => {
      now = new Date('2026-11-20T11:31:01Z');
    };
    if (journal === 'database') {
      t.mock.getter(store, 'hasJournal', () => true);
      t.mock.method(store, 'persistRun', async (_: SceneRun, starting = false) => {
        if (starting) advance();
      });
    } else {
      const save = store.savePlan.bind(store);
      t.mock.method(store, 'savePlan', (runs: SceneRun[]) => {
        save(runs);
        advance();
      });
    }
    scheduler.start();
    now = new Date('2026-11-20T11:30:01Z');
    scheduler.tick();
    const run = await idle(scenes);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(house.snapshot().desiredArmed, null);
    assert.deepEqual(engine.calls, []);
    assert.equal(run.status, 'interrupted');
    assert.equal(scheduler.snapshot().events[0].status, 'error');
    assert.equal(scenes.snapshot().activeRun, null);
  });

  test(`a late ${journal} plan commit cannot start a cloud scene before the timeout callback`, async (t) => {
    const path = directory();
    const engine = new FakeEngine();
    const store = new SceneStore({ directory: path });
    const scenes = new Scenes(engine, {}, store);
    const house = new HouseSecurity(engine, scenes, { directory: path });
    const control = new HubControl({
      engine,
      scenes,
      houseSecurity: house,
      mode: 'mqtt',
      product: { name: 'FCPLCn', fullName: 'Future City PLC Next', id: 'fcplcn' },
    });
    t.after(async () => {
      await control.close();
      await scenes.stop();
      rmSync(path, { recursive: true, force: true });
    });
    scenes.update('home', 1, [action()]);
    let now = 1000;
    t.mock.method(performance, 'now', () => now);
    const deadline = now + 300;
    let saved: SceneRun | undefined;
    if (journal === 'database') {
      t.mock.getter(store, 'hasJournal', () => true);
      t.mock.method(store, 'persistRun', async (run: SceneRun, starting = false) => {
        saved = structuredClone(run);
        if (starting) now = deadline;
      });
    } else {
      const save = store.savePlan.bind(store);
      t.mock.method(store, 'savePlan', (runs: SceneRun[]) => {
        save(runs);
        now = deadline;
      });
    }

    // Completing a synchronous write or draining promises may precede the timeout callback.
    const signal = new AbortController().signal;
    const request = {
      actor: { role: 'owner' as const, userId: 'owner' },
      signal,
      remainingMs: 300,
      deadline,
    };
    await assert.rejects(dispatchHubRoute(control, 'POST', '/scenes/home/run', {}, request), {
      statusCode: 408,
    });
    assert.equal(signal.aborted, false);
    assert.equal(house.snapshot().desiredArmed, null);
    assert.deepEqual(engine.calls, []);
    assert.equal(scenes.snapshot().activeRun, null);
    const interrupted = scenes.snapshot().runs[0];
    assert.equal(interrupted.status, 'interrupted');
    assert.ok(interrupted.results.every(({ status }) => status === 'unavailable'));
    if (journal === 'file') saved = new SceneStore({ directory: path }).runs[0];
    assert.deepEqual(saved, interrupted);
  });
}

for (const interruption of ['restart', 'clock freeze']) {
  test(`schedule admission expires during a scheduler ${interruption}`, async (t) => {
    const engine = new FakeEngine();
    const store = new SceneStore({});
    const scenes = new Scenes(engine, {}, store);
    let now = new Date('2026-11-20T11:29:00Z');
    let elapsed = 0;
    t.mock.method(performance, 'now', () => elapsed);
    const scheduler = new SceneScheduler(scenes, { now: () => now });
    t.after(async () => {
      scheduler.stop();
      await scenes.stop();
    });
    scenes.update('prepare', 1, [action()], { schedule });
    const commit = deferred<void>();
    t.mock.getter(store, 'hasJournal', () => true);
    t.mock.method(store, 'persistRun', async (_: SceneRun, starting = false) => {
      if (starting) await commit.promise;
    });
    scheduler.start();
    now = new Date('2026-11-20T11:30:01Z');
    scheduler.tick();
    assert.ok(scenes.snapshot().activeRun);
    if (interruption === 'restart') {
      scheduler.stop();
      scheduler.start();
    } else elapsed = 59000;
    commit.resolve();
    assert.equal((await idle(scenes)).status, 'interrupted');
    assert.deepEqual(engine.calls, []);
  });
}

test('expiry after scene acceptance does not cancel the remaining actions', async (t) => {
  const engine = new FakeEngine();
  const scenes = new Scenes(engine);
  const control = new HubControl({
    engine,
    scenes,
    mode: 'mqtt',
    product: { name: 'FCPLCn', fullName: 'Future City PLC Next', id: 'fcplcn' },
  });
  t.after(async () => {
    await control.close();
    await scenes.stop();
  });
  scenes.update('prepare', 1, [action(), action('other', 'fcplcn-b')]);
  const first = deferred<'applied'>();
  engine.hook = async () => first.promise;
  const abort = new AbortController();
  let now = 1000;
  t.mock.method(performance, 'now', () => now);
  const request = { signal: abort.signal, remainingMs: 300, deadline: now + 300 };
  const result = await dispatchHubRoute(control, 'POST', '/scenes/prepare/run', {}, request);
  assert.equal(result.status, 202);
  now += 300;
  abort.abort();
  first.resolve('applied');
  assert.equal((await idle(scenes)).status, 'completed');
  assert.equal(engine.calls.length, 2);
});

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

test('a scene metadata read failure preserves confirmed actions and schedules on restart', async (t) => {
  const engine = new FakeEngine();
  const path = directory();
  t.after(() => rmSync(path, { recursive: true, force: true }));
  const file = join(path, 'scenes.json');
  const open = () => new Scenes(engine, { directory: path });
  const scenes = open();
  scenes.create('Полив', '', [action()], schedule);
  const expected = scenes.snapshot().definitions;
  await scenes.stop();
  const original = readFileSync(file);
  assert.throws(() => withLookupFailure(t, file, open), /Metadata read failed/);
  assert.deepEqual(readFileSync(file), original);
  const restarted = open();
  assert.deepEqual(restarted.snapshot().definitions, expected);
  assert.equal(engine.calls.length, 0);
  await restarted.stop();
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
  assert.equal(away.status, 'partial');
  assert.match(away.error ?? '', /fcplcn-b/);
});

test('missing water inventory is reported even without any known valve targets', async (t) => {
  const engine = new FakeEngine();
  const scenes = new Scenes(engine);
  t.after(() => scenes.stop());
  for (const id of ['away', 'home'] as const) {
    for (const missing of [['fcplcn-b'], null, []]) {
      engine.state.unconfirmedLeakPlcs = missing;
      scenes.run(id);
      const run = await idle(scenes);
      assert.equal(run.status, missing?.length === 0 ? 'completed' : 'partial');
      assert.equal(run.results.length, 2, 'No invented valve targets');
      assert.ok(run.results.every((result) => result.status === 'applied'));
      if (missing?.length !== 0) assert.match(run.error ?? '', /протечек/);
    }
  }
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

test('queued home opening rechecks leaks, wiring, local closes and connection just before dispatch', async (t) => {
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
    'local close': (engine: WaterEngine) => {
      Object.assign(engine.zones[0].zone, { closeSequence: 1 });
    },
  };
  for (const [name, mutate] of Object.entries(cases)) {
    await t.test(name, async () => {
      const engine = new WaterEngine();
      Object.assign(engine.zones[0].zone, { closeSequence: 0 });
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
      assert.equal(
        first?.status,
        name === 'reconnect' || name === 'local close' ? 'unavailable' : 'rejected',
      );
      await scenes.stop();
    });
  }
});

test('a later manual close cancels pending automatic openings only for the current run', async (t) => {
  for (const mode of ['home', 'custom']) {
    for (const source of ['hub', 'PLC', 'legacy PLC']) {
      await t.test(mode + ' via ' + source, async (t) => {
        const engine = new WaterEngine();
        const scenes = new Scenes(engine);
        const control = new HubControl({
          engine,
          scenes,
          mode: 'mqtt',
          product: { name: 'FCPLCn', fullName: 'Future City PLC Next', id: 'fcplcn' },
        });
        t.after(async () => {
          await control.close();
          await scenes.stop();
        });
        const id =
          mode === 'home'
            ? mode
            : scenes.create('Открыть воду', '', [
                action('a', 'fcplcn-a', 'leaks', 'water', true),
                action('b', 'fcplcn-b', 'leaks', 'water', true),
              ]).id;
        const { zone } = engine.zones[1];
        // On a current PLC, another close must count even when the valve is already closed.
        if (source === 'PLC') Object.assign(zone, { closeSequence: 0 });
        else zone.valveOpen = true;
        let first: ManagementRequest | undefined;
        engine.hold = (deviceId, request) => {
          if (deviceId !== 'fcplcn-a') return false;
          first = request;
          return true;
        };
        await control.startScene(id);
        assert.ok(first);
        if (source === 'hub') {
          const closed = await control.service('fcplcn-b', 'POST', '/controllers/leaks/valve', {
            id: 'water',
            open: false,
          });
          assert.equal(closed.status, 200);
        } else {
          // The local PLC web UI bypasses HubControl. Only telemetry reaches the hub.
          zone.valveOpen = false;
          if (source === 'PLC') Object.assign(zone, { closeSequence: 1 });
        }
        assert.equal(zone.valveOpen, false);
        engine.hold = undefined;
        engine.zones[0].zone.valveOpen = true;
        engine.reply('fcplcn-a', first, { ok: true, ...engine.zones[0].data });
        const run = await idle(scenes);
        assert.deepEqual(
          engine.valveRequests,
          source === 'hub' ? [{ deviceId: 'fcplcn-b', body: { id: 'water', open: false } }] : [],
        );
        const cancelled = run.results.find(
          (r) => r.deviceId === 'fcplcn-b' && r.controller === 'leaks',
        );
        assert.equal(cancelled?.status, 'unavailable');
        assert.match(cancelled?.error ?? '', /перекрыт/i);
        assert.equal(zone.valveOpen, false);
        await control.startScene(id);
        await idle(scenes);
        assert.equal(zone.valveOpen, true);
        assert.deepEqual(engine.valveRequests.at(-1)?.body, {
          id: 'water',
          open: true,
          baseRevision: 3,
          automatic: true,
          ...(source === 'PLC' && { closeSequence: 1 }),
        });
      });
    }
  }
});

test('a close reported only by the PLC at dispatch rejects the old opening without a retry', async (t) => {
  const engine = new WaterEngine();
  const scenes = new Scenes(engine);
  t.after(() => scenes.stop());
  Object.assign(engine.zones[0].zone, { closeSequence: 0 });
  engine.valveFeedback = () => ({
    status: 409,
    data: { error: 'Кран перекрыт после запуска сценария' },
  });
  await scenes.startRun('home');
  const run = await idle(scenes);
  assert.deepEqual(engine.valveRequests, [
    {
      deviceId: 'fcplcn-a',
      body: { id: 'water', open: true, baseRevision: 3, automatic: true, closeSequence: 0 },
    },
  ]);
  const first = run.results.find(({ source }) => source === 'water');
  assert.equal(first?.status, 'rejected');
  assert.match(first?.error ?? '', /перекрыт/i);
  assert.equal(engine.zones[0].zone.valveOpen, false);
});

test('a manual close revokes an opening already queued behind another PLC request', async (t) => {
  const engine = new WaterEngine();
  const scenes = new Scenes(engine);
  const control = new HubControl({
    engine,
    scenes,
    mode: 'mqtt',
    product: { name: 'FCPLCn', fullName: 'Future City PLC Next', id: 'fcplcn' },
  });
  t.after(async () => {
    await control.close();
    await scenes.stop();
  });
  let blocker: ManagementRequest | undefined;
  engine.hold = (_id, request) => {
    if (request.path !== '/config') return false;
    blocker = request;
    return true;
  };
  const earlier = engine.service('fcplcn-a', 'GET', '/config');
  assert.ok(blocker);
  await control.startScene('home');
  assert.equal(engine.valveSubmissions, 1);
  const closing = control.service('fcplcn-a', 'POST', '/controllers/leaks/valve', {
    id: 'water',
    open: false,
  });
  engine.reply('fcplcn-a', blocker, { ok: true });
  await earlier;
  assert.equal((await closing).status, 200);
  await idle(scenes);
  assert.deepEqual(engine.valveRequests, [
    { deviceId: 'fcplcn-a', body: { id: 'water', open: false } },
  ]);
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
    { deviceId: 'fcplcn-b', body: { id: 'water', open: false, baseRevision: 3, automatic: true } },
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

test('a configured close cannot follow a zone ID to a different relay while waiting', async (t) => {
  const engine = new WaterEngine();
  const scenes = new Scenes(engine);
  t.after(() => scenes.stop());
  const { data, zone } = engine.zones[1];
  const plc = engine.state.devices[1].id;
  const close = action('close', plc, 'leaks', zone.id, false);
  scenes.update('prepare', 1, [action(), close]);
  engine.hook = async () => {
    data.revision++;
    zone.relayId = 'rly-0/4';
    zone.valveOpen = true;
    return 'applied';
  };
  scenes.run('prepare');
  const stale = await idle(scenes);
  assert.deepEqual(
    stale.results.map(({ status }) => status),
    ['applied', 'rejected'],
  );
  assert.equal(engine.valveSubmissions, 0);
  assert.equal(zone.valveOpen, true);

  // The same check must run again when the service queue actually releases the request.
  scenes.update('prepare', 2, [close]);
  let blocker: ManagementRequest | undefined;
  engine.hold = (_, request) => {
    if (request.path !== '/config') return false;
    blocker = request;
    return true;
  };
  const earlier = engine.service(plc, 'GET', '/config');
  assert.ok(blocker);
  scenes.run('prepare');
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(engine.valveSubmissions, 1);
  data.revision++;
  zone.relayId = 'rly-0/5';
  engine.reply(plc, blocker, { ok: true });
  await earlier;
  assert.equal((await idle(scenes)).results[0].status, 'rejected');
  assert.deepEqual(engine.valveRequests, []);
  assert.equal(zone.valveOpen, true);
});

test('a configured close requires the selected revision on the wire and in the reply', async (t) => {
  const engine = new WaterEngine();
  const scenes = new Scenes(engine);
  t.after(() => scenes.stop());
  const { zone, data } = engine.zones[0];
  Object.assign(zone, { closeSequence: 6, valveOpen: true });
  scenes.update('prepare', 1, [action('close', 'fcplcn-a', 'leaks', zone.id, false)]);
  engine.valveFeedback = () => ({
    status: 409,
    data: { error: 'Настройки зоны изменились' },
  });
  scenes.run('prepare');
  assert.equal((await idle(scenes)).results[0].status, 'rejected');
  assert.deepEqual(engine.valveRequests, [
    { deviceId: 'fcplcn-a', body: { id: 'water', open: false, baseRevision: 3, automatic: true } },
  ]);
  assert.equal(zone.valveOpen, true);

  engine.valveFeedback = () => ({
    status: 200,
    data: { ok: true, revision: 4, items: [{ id: zone.id, valveOpen: false }] },
  });
  scenes.run('prepare');
  assert.equal((await idle(scenes)).results[0].status, 'unknown');
  data.revision = 0;
  scenes.run('prepare');
  assert.equal((await idle(scenes)).results[0].status, 'rejected');
  assert.equal(engine.valveRequests.length, 2);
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

test('a skipped explicit guard never counts as success or an empty scene', async (t) => {
  const engine = new FakeEngine();
  const plc = engine.state.devices[1];
  const scenes = new Scenes(engine);
  t.after(() => scenes.stop());
  const arm = action('arm', plc.id, 'security', 'alarm', true);
  scenes.update('prepare', 1, [arm]);
  const evening = scenes.create('Вечер', '', [action(), arm]);
  plc.controllers.security!.data.enabled = false;

  const skipped = scenes.run('prepare');
  assert.equal(skipped.results[0].status, 'skipped');
  assert.equal(skipped.status, 'failed');
  assert.equal(engine.calls.length, 0);

  scenes.run(evening.id);
  const mixed = await idle(scenes);
  assert.deepEqual(
    mixed.results.map(({ status }) => status),
    ['applied', 'skipped'],
  );
  assert.equal(mixed.status, 'partial');
  assert.equal(engine.calls.length, 1);
});

test('a configured security action keeps its selection while an earlier PLC responds', async (t) => {
  const sendSecurityLease = t.mock.fn(async () => ({
    hubEpoch: 'scene',
    modeRevision: 0,
    leaseSequence: 1,
  }));
  const engine = Object.assign(new FakeEngine(), { sendSecurityLease });
  const plc = engine.state.devices[1];
  plc.connectionGeneration = 7;
  const scenes = new Scenes(engine);
  const house = new HouseSecurity(engine, scenes);
  t.after(() => {
    house.stop();
    return scenes.stop();
  });
  const command = t.mock.method(engine as HubEngine, 'command');
  scenes.update('prepare', 1, [action(), action('arm', plc.id, 'security', 'alarm', true)]);
  engine.hook = async () => {
    plc.controllers.security!.data.revision = 2;
    return 'applied';
  };
  scenes.run('prepare');
  const stale = await idle(scenes);
  assert.deepEqual(
    stale.results.map(({ status }) => status),
    ['applied', 'rejected'],
  );
  assert.equal(command.mock.callCount(), 1);
  assert.equal(sendSecurityLease.mock.callCount(), 0);

  scenes.run('prepare');
  assert.equal((await idle(scenes)).status, 'completed');
  assert.equal(sendSecurityLease.mock.callCount(), 1);
  assert.deepEqual(command.mock.calls.at(-1)!.arguments[6], {
    bootId: plc.bootId,
    connectionGeneration: 7,
    baseRevision: 2,
  });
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
    { deviceId: 'fcplcn-b', body: { id: 'water', open: false, baseRevision: 3, automatic: true } },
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

for (const restart of [false, true]) {
  test(
    `a failed scene POST cannot activate its schedule after ${restart ? 'restart' : 'a corrected POST'}`,
    { skip: process.platform === 'win32' },
    async (t) => {
      const path = directory();
      const engine = new FakeEngine();
      const open = () => {
        const scenes = new Scenes(engine, { directory: path });
        const control = new HubControl({
          engine,
          scenes,
          mode: 'mqtt',
          product: { name: 'FCPLCn', fullName: 'Future City PLC Next', id: 'fcplcn' },
        });
        return { scenes, control };
      };
      let hub = open();
      t.after(async () => {
        await hub.control.close();
        await hub.scenes.stop();
        rmSync(path, { recursive: true, force: true });
      });
      // The editor never received an ID and submits the corrected draft as a new POST.
      const post = (time: string) =>
        dispatchHubRoute(hub.control, 'POST', '/scenes', {
          name: 'Свет',
          actions: [action()],
          schedule: { ...schedule, time, timeZone: 'UTC' },
        });
      const { fsyncSync } = fs;
      let failed = false;
      const sync = t.mock.method(fs, 'fsyncSync', (fd: number) => {
        if (
          !failed &&
          fs.fstatSync(fd).isDirectory() &&
          readFileSync(join(path, 'scenes.json'), 'utf8').includes('08:00')
        ) {
          failed = true;
          throw Object.assign(new Error('Directory sync failed'), { code: 'EIO' });
        }
        fsyncSync(fd);
      });
      syncBuiltinESMExports();
      try {
        await assert.rejects(post('08:00'), { statusCode: 503 });
        assert.ok(failed);
      } finally {
        sync.mock.restore();
        syncBuiltinESMExports();
      }

      if (restart) {
        await hub.control.close();
        await hub.scenes.stop();
        hub = open();
      } else {
        assert.equal((await post('08:01')).status, 201);
      }
      let now = new Date('2026-11-20T07:59:00Z');
      const scheduler = new SceneScheduler(hub.scenes, { now: () => now });
      t.after(() => scheduler.stop());
      scheduler.start();
      now = new Date('2026-11-20T08:00:00Z');
      scheduler.tick();
      await idle(hub.scenes);
      assert.deepEqual(engine.calls, [], 'The schedule rejected with 503 must stay inactive');

      if (restart) assert.equal((await post('08:01')).status, 201);
      now = new Date('2026-11-20T08:01:00Z');
      scheduler.tick();
      assert.equal((await idle(hub.scenes)).status, 'completed');
      assert.equal(engine.calls.length, 1);
      const restored = new Scenes(engine, { directory: path });
      const active = restored
        .snapshot()
        .definitions.filter(({ schedule }) => schedule?.enabled && !schedule.paused);
      await restored.stop();
      assert.deepEqual(
        active.map((scene) => scene.schedule?.time),
        ['08:01'],
      );
    },
  );
}

test(
  'an uncertain schedule save blocks automatic and manual runs until a confirmed save',
  { skip: process.platform === 'win32' },
  async (t) => {
    const path = directory();
    const engine = new FakeEngine();
    const scenes = new Scenes(engine, { directory: path });
    t.after(async () => {
      await scenes.stop();
      rmSync(path, { recursive: true, force: true });
    });
    const scene = scenes.create('Свет', '', [action()], schedule);
    await withReadOnlyCommit(t, () => {
      assert.throws(
        () =>
          scenes.update(scene.id, scene.revision, [action()], {
            schedule: { ...schedule, time: '08:15' },
          }),
        (error) => {
          assert.ok(isUncertainReplacement(error));
          assert.equal(error.message, scenes.snapshot().storageError);
          assert.match(error.message, /до перезапуска хаба/);
          return true;
        },
      );
    });
    const paused = scenes.snapshot().definitions.at(-1)!;
    assert.equal(paused.schedule?.paused, true);
    assert.equal(paused.schedule?.time, schedule.time);
    assert.ok(readFileSync(join(path, 'scenes.json'), 'utf8').includes('08:15'));
    for (const trigger of ['schedule', 'manual'] as const) {
      await assert.rejects(scenes.startRun(scene.id, trigger), { statusCode: 503 });
    }
    assert.deepEqual(engine.calls, []);
    assert.deepEqual(scenes.snapshot().runs, []);
    scenes.setScheduleEnabled(scene.id, paused.revision, false);
    assert.equal(scenes.snapshot().storageError, null);
    const restored = new Scenes(engine, { directory: path });
    assert.deepEqual(restored.snapshot().definitions.at(-1), paused);
    await restored.stop();
  },
);

test(
  'an interrupted rollback is recovered before reading a rejected schedule on restart',
  { skip: process.platform === 'win32' },
  async (t) => {
    const path = directory();
    const engine = new FakeEngine();
    const file = join(path, 'scenes.json');
    let scenes = new Scenes(engine, { directory: path });
    t.after(async () => {
      await scenes.stop();
      rmSync(path, { recursive: true, force: true });
    });
    const { fsyncSync, renameSync } = fs;
    let failed = false;
    let rollbackFailed = false;
    const sync = t.mock.method(fs, 'fsyncSync', (fd: number) => {
      if (fs.fstatSync(fd).isDirectory() && readFileSync(file, 'utf8').includes('08:15')) {
        failed = true;
        throw Object.assign(new Error('Directory sync failed'), { code: 'EIO' });
      }
      fsyncSync(fd);
    });
    const rename = t.mock.method(fs, 'renameSync', (from: fs.PathLike, to: fs.PathLike) => {
      if (failed && to === file) {
        rollbackFailed = true;
        throw Object.assign(new Error('Rollback failed'), { code: 'EIO' });
      }
      renameSync(from, to);
    });
    syncBuiltinESMExports();
    try {
      assert.throws(() => scenes.create('Свет', '', [action()], { ...schedule, time: '08:15' }), {
        statusCode: 503,
      });
      assert.ok(rollbackFailed);
    } finally {
      rename.mock.restore();
      sync.mock.restore();
      syncBuiltinESMExports();
    }
    await scenes.stop();
    scenes = new Scenes(engine, { directory: path });
    assert.ok(scenes.snapshot().storageError);
    assert.equal(scenes.snapshot().definitions.length, 3);
    scenes.create('Исправлено', '', [action()], { ...schedule, time: '08:16' });
    await scenes.stop();
    scenes = new Scenes(engine, { directory: path });
    assert.equal(scenes.snapshot().definitions.length, 4);
    assert.equal(scenes.snapshot().definitions.at(-1)?.schedule?.time, '08:16');
  },
);

test(
  'an unconfirmed resume stays paused after restart and an unrelated edit',
  { skip: process.platform === 'win32' },
  async (t) => {
    const path = directory();
    const engine = new FakeEngine();
    let scenes = new Scenes(engine, { directory: path });
    t.after(async () => {
      await scenes.stop();
      rmSync(path, { recursive: true, force: true });
    });
    const original = scenes.create('Свет', '', [action()], schedule);
    const paused = scenes.setScheduleEnabled(original.id, original.revision, false);
    const { fsyncSync } = fs;
    const sync = t.mock.method(fs, 'fsyncSync', (fd: number) => {
      if (fs.fstatSync(fd).isDirectory())
        throw Object.assign(new Error('Directory sync failed'), { code: 'EIO' });
      fsyncSync(fd);
    });
    syncBuiltinESMExports();
    try {
      assert.throws(() => scenes.setScheduleEnabled(paused.id, paused.revision, true), {
        statusCode: 503,
      });
    } finally {
      sync.mock.restore();
      syncBuiltinESMExports();
    }
    await scenes.stop();
    scenes = new Scenes(engine, { directory: path });
    assert.ok(scenes.snapshot().storageError);
    await assert.rejects(scenes.startRun(paused.id), { statusCode: 503 });
    scenes.create('Другой', '', [action()]);
    assert.equal(
      scenes.snapshot().definitions.find((item) => item.id === paused.id)?.schedule?.paused,
      true,
    );
    assert.deepEqual(engine.calls, []);
  },
);

const databaseUrl = process.env.FCPLCN_HUB_TEST_DATABASE_URL;

for (const postgres of [false, true]) {
  test(
    `a failed scene directory sync blocks dispatch until a confirmed save (${postgres ? 'PostgreSQL' : 'file'})`,
    { skip: process.platform === 'win32' || (postgres && !databaseUrl) },
    async (t) => {
      const path = directory();
      const engine = new FakeEngine();
      const schema = 'scenes_test_' + randomUUID().replaceAll('-', '');
      const database =
        postgres && databaseUrl ? new HubDatabase(databaseUrl, { schema }) : undefined;
      t.after(async () => {
        await database?.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
        await database?.close();
        rmSync(path, { recursive: true, force: true });
      });
      await database?.query(`CREATE SCHEMA "${schema}"`);
      const scenes = await Scenes.open(engine, { directory: path, database });
      t.after(() => scenes.stop());
      const scene = scenes.create('Свет', '', [action()], schedule);
      const { fsyncSync } = fs;
      const sync = t.mock.method(fs, 'fsyncSync', (fd: number) => {
        if (fs.fstatSync(fd).isDirectory())
          throw Object.assign(new Error('Directory sync failed'), { code: 'EIO' });
        fsyncSync(fd);
      });
      syncBuiltinESMExports();
      try {
        assert.throws(() => scenes.setScheduleEnabled(scene.id, scene.revision, false), {
          statusCode: 503,
        });
        const published = JSON.parse(readFileSync(join(path, 'scenes.json'), 'utf8'));
        const paused = scenes.snapshot().definitions.at(-1)!;
        assert.equal(paused.schedule?.paused, true);
        assert.deepEqual(published.definitions.at(-1), paused);
        assert.ok(scenes.snapshot().storageError);
        // A no-op retry must not falsely confirm the visible but unsynced schedule.
        assert.throws(() => scenes.setScheduleEnabled(scene.id, paused.revision, false), {
          statusCode: 503,
        });
      } finally {
        sync.mock.restore();
        syncBuiltinESMExports();
      }
      await assert.rejects(scenes.startRun(scene.id, 'schedule'), { statusCode: 503 });
      await assert.rejects(scenes.startRun(scene.id), { statusCode: 503 });
      assert.deepEqual(engine.calls, []);
      assert.deepEqual(scenes.snapshot().runs, []);
      const paused = scenes.snapshot().definitions.at(-1)!;
      assert.deepEqual(scenes.setScheduleEnabled(scene.id, paused.revision, false), paused);
      assert.equal(scenes.snapshot().storageError, null);
      await scenes.startRun(scene.id);
      assert.equal((await idle(scenes)).status, 'completed');
      assert.equal(engine.calls.length, 1);
      const restored = new Scenes(engine, { directory: path });
      assert.deepEqual(restored.snapshot().definitions.at(-1), paused);
      await restored.stop();
    },
  );
}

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
        assert.throws(() => opened.update(scene.id, scene.revision, []), /выполняется/);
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
      assert.match(scenes.snapshot().storageError ?? '', /PostgreSQL/);
      await database.query('ALTER TABLE unavailable_scene_runs RENAME TO hub_scene_runs');
      assert.equal(scenes.snapshot().activeRun, null);
      assert.equal(engine.calls.length, 4, 'Restoring journal access must not replay a failed run');
      const retry = await scenes.startRun(scene.id);
      assert.equal((await idle(scenes)).status, 'completed');
      assert.equal((await readRun(retry.id)).status, 'completed');
      assert.equal(scenes.snapshot().storageError, null);
      assert.equal(engine.calls.length, 5, 'Only the new explicit request is dispatched');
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
