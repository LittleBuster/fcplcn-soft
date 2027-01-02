/** @file Whole-house key intents, immediate extras and current-state recovery without scene replay. */
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs, {
  mkdtempSync,
  readFileSync,
  writeFileSync,
  rmSync,
  mkdirSync,
  renameSync,
} from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { HubEngine, EngineSnapshot } from '../src/engine-types.js';
import type {
  DeviceView,
  CommandView,
  SceneRun,
  WritableControllerKind,
  SecurityCommandFence,
  SecurityLeaseInput,
  SecurityTouchEvent,
} from '../shared/types.js';
import { Scenes } from '../server/scenes.js';
import { SceneStore } from '../server/scenes/store.js';
import { isUncertainReplacement } from '../server/durable-replace.js';
import { HouseSecurity } from '../server/house-security.js';
import { HubControl } from '../server/control.js';
import { dispatchHubRoute } from '../server/control-routes.js';
import { withLookupFailure, withReadOnlyCommit } from './storage-fault.js';

const product = { name: 'FCPLCn', fullName: 'Future City PLC Next', id: 'fcplcn' };
/** @brief Build a PLC snapshot with the fields required by this scenario. */
function device(id: string, armed = true): DeviceView {
  return {
    id,
    name: id,
    room: '',
    boardId: 'fcplcn-161608-1v0',
    firmwareVersion: 'test',
    bootId: 'boot-' + id,
    online: true,
    status: 'online',
    lastSeenAt: new Date().toISOString(),
    uptimeSec: 100,
    controllers: {
      security: {
        kind: 'security',
        fresh: true,
        receivedAt: 'sample-1',
        data: {
          enabled: true,
          readyToArm: true,
          armed,
          triggered: false,
          items: [{ id: 'door', name: 'Дверь', available: true }],
        },
      },
      sockets: {
        kind: 'sockets',
        fresh: true,
        receivedAt: 'sample-1',
        data: {
          enabled: true,
          revision: 1,
          items: [{ id: 'contactor', name: 'Контактор', available: true, actual: true }],
        },
      },
    },
  };
}
/** @brief Model the guard-capable PLCs used to verify house-wide state transitions. */
class Engine implements HubEngine {
  service?: HubEngine['service'];
  readonly state: EngineSnapshot = {
    broker: { connected: true, error: null },
    devices: [device('fcplcn-a'), device('fcplcn-b')],
    commands: [],
  };
  readonly leases = new Map<string, SecurityLeaseInput & SecurityCommandFence>();
  readonly calls: {
    deviceId: string;
    controller: WritableControllerKind;
    value: boolean;
    timeout?: number;
    fence?: SecurityCommandFence;
  }[] = [];
  private handlers = new Set<(event: SecurityTouchEvent) => void>();
  private sequence = 0;
  private eventSequence = 0;
  hook?: (
    deviceId: string,
    kind: WritableControllerKind,
    value: boolean,
  ) => Promise<'applied' | 'unknown' | 'rejected'>;
  /** @brief Initialize the simulated engine for the current test. */
  async start() {}
  /** @brief Stop the simulated service and discard pending test notifications. */
  async stop() {}
  /** @brief Update the test registry's display name for the selected PLC. */
  rename() {}
  /** @brief Return the current device state for assertions about the house security flow. */
  snapshot() {
    return structuredClone(this.state);
  }
  /** @brief Register the test callback for a physical key contact. */
  onSecurityTouch(handler: (event: SecurityTouchEvent) => void) {
    this.handlers.add(handler);
    return () => {
      this.handlers.delete(handler);
    };
  }
  /** @brief Record delivery of the house security lease to the simulated PLC. */
  async sendSecurityLease(id: string, input: SecurityLeaseInput): Promise<SecurityCommandFence> {
    const lease = { ...input, leaseSequence: ++this.sequence };
    this.leases.set(id, lease);
    return {
      hubEpoch: lease.hubEpoch,
      modeRevision: lease.modeRevision,
      leaseSequence: lease.leaseSequence,
    };
  }
  /** @brief Record the operation that the scenario sends to a virtual PLC. */
  async command(
    deviceId: string,
    controller: WritableControllerKind,
    itemId: string,
    value: boolean,
    _timeout?: number,
    fence?: SecurityCommandFence,
  ): Promise<CommandView> {
    this.calls.push({ deviceId, controller, value, fence, timeout: _timeout });
    if (controller === 'security') {
      assert.ok(fence, 'Every house/manual guard SET uses an exact ephemeral fence');
      assert.equal(fence.leaseSequence, this.leases.get(deviceId)?.leaseSequence);
    }
    const status = (await this.hook?.(deviceId, controller, value)) || 'applied';
    const row = this.state.devices.find((device) => device.id === deviceId)!;
    if (status === 'applied' && controller === 'security') {
      row.controllers.security!.data.armed = value;
      if (!value) row.controllers.security!.data.triggered = false;
      row.controllers.security!.receivedAt = 'sample-' + this.calls.length + '-' + Math.random();
    }
    const command: CommandView = {
      id: 'command-' + this.calls.length,
      deviceId,
      controller,
      itemId,
      value,
      sequence: this.calls.length,
      status,
      createdAt: new Date().toISOString(),
      completedAt: new Date().toISOString(),
      error: status === 'applied' ? null : 'Не подтверждено',
    };
    this.state.commands.push(command);
    return command;
  }
  /** @brief Simulate one physical key presentation. */
  tap(id: string): SecurityTouchEvent {
    const lease = this.leases.get(id)!;
    const event: SecurityTouchEvent = {
      schemaVersion: 1,
      deviceId: id,
      bootId: this.state.devices.find((device) => device.id === id)!.bootId!,
      hubEpoch: lease.hubEpoch,
      leaseSequence: lease.leaseSequence,
      modeRevision: lease.modeRevision,
      eventSequence: ++this.eventSequence,
      eventAtUptimeMs: 100000,
      value: lease.touchArmed,
      keyId: 'key-home',
      keyName: 'Ключ дома',
      localApplied: true,
    };
    this.state.devices.find((device) => device.id === id)!.controllers.security!.data.armed =
      event.value;
    this.emit(event);
    return event;
  }
  /** @brief Deliver the event to listeners registered by the test. */
  emit(event: SecurityTouchEvent) {
    for (const handler of this.handlers) handler(event);
  }
}
/** @brief Create an isolated house security fixture for this test. */
function fixture(
  t: TestContext,
  engine = new Engine(),
  directory = mkdtempSync(join(tmpdir(), 'fcplcn-house-')),
) {
  const scenes = new Scenes(engine, { directory });
  let time = 1000,
    control!: HubControl;
  const house = new HouseSecurity(engine, scenes, {
    directory,
    pulseMs: 100000,
    commandTimeoutMs: 100,
    now: () => time,
    runScene: (id) => control.runScene(id),
  });
  control = new HubControl({ engine, scenes, product, mode: 'demo', houseSecurity: house });
  t.after(async () => {
    control.close();
    await scenes.stop();
    await engine.stop();
    rmSync(directory, { recursive: true, force: true });
  });
  return {
    engine,
    scenes,
    house,
    control,
    directory,
    advance(ms: number) {
      time += ms;
    },
  };
}
/** @brief Allow pending asynchronous notifications to reach their test observers. */
async function settled(scenes: Scenes) {
  const deadline = Date.now() + 2000;
  while (scenes.snapshot().activeRun) {
    if (Date.now() > deadline) assert.fail('House scene did not settle');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}
/** @brief Inspect pending operations without advancing the simulated clock. */
async function pending(check: () => boolean) {
  const deadline = Date.now() + 2000;
  while (!check()) {
    if (Date.now() > deadline) assert.fail('House operation did not advance');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

test('built-in modes command each guard once without extra actions or water zones', async (t) => {
  const { control, scenes, engine, house } = fixture(t);
  for (const [mode, armed] of [
    ['home', false],
    ['away', true],
  ] as const) {
    engine.calls.length = 0;
    control.runScene(mode);
    await settled(scenes);
    const run = scenes.snapshot().runs[0];
    assert.equal(run.status, 'completed');
    assert.equal(run.results.length, 2);
    assert.ok(
      run.results.every(
        (r) =>
          r.source === 'security' &&
          r.itemId === 'alarm' &&
          r.value === armed &&
          r.status === 'applied',
      ),
    );
    assert.deepEqual(engine.calls.map((c) => c.deviceId).sort(), ['fcplcn-a', 'fcplcn-b']);
    assert.ok(house.snapshot().devices.every((d) => d.actualArmed === armed));
  }
});

test('a house without PLCs records the intent but cannot confirm security or report an empty scene', async (t) => {
  const engine = new Engine();
  engine.state.devices = [];
  const { control, scenes, house } = fixture(t, engine);
  for (const mode of ['home', 'away'] as const) {
    control.runScene(mode);
    const run = scenes.snapshot().runs[0];
    assert.equal(house.snapshot().desiredArmed, mode === 'away');
    assert.equal(run.status, 'failed');
    assert.match(run.error!, /Хаб не видит ПЛК с охраной/);
    assert.equal(engine.calls.length, 0);
  }
  assert.equal(scenes.run('prepare').status, 'empty');
});

test('home can disarm a live armed module without zones but never enables a disabled guard', async (t) => {
  const engine = new Engine();
  const [armed, disabled] = engine.state.devices;
  Object.assign(armed.controllers.security!.data, {
    items: [],
    readyToArm: false,
    armed: true,
    triggered: true,
  });
  disabled.controllers.security!.data.enabled = false;
  const { control, scenes } = fixture(t, engine);
  control.runScene('home');
  await settled(scenes);
  assert.equal(scenes.snapshot().runs[0].status, 'completed');
  assert.deepEqual(
    engine.calls.map((c) => [c.deviceId, c.controller, c.value]),
    [[armed.id, 'security', false]],
  );
  assert.equal(armed.controllers.security!.data.armed, false);
  control.runScene('away');
  await settled(scenes);
  assert.equal(scenes.snapshot().runs[0].status, 'failed');
  assert.equal(engine.calls.length, 1);
});

test('a rediscovered PLC awaiting fresh security data stays in the scene as unavailable', async (t) => {
  const { engine, control, house, scenes } = fixture(t);
  house.snapshot();
  delete engine.state.devices[0].controllers.security;
  control.runScene('home');
  await settled(scenes);
  const run = scenes.snapshot().runs[0];
  assert.equal(run.status, 'partial');
  assert.equal(run.results.find((r) => r.deviceId === 'fcplcn-a')?.status, 'unavailable');
  assert.deepEqual(
    engine.calls.map((c) => c.deviceId),
    ['fcplcn-b'],
  );
});

test('concurrent source touches use one durable CAS intent; duplicates and old revisions never toggle twice', async (t) => {
  const f = fixture(t);
  assert.equal(f.house.snapshot().desiredArmed, null);
  assert.equal(f.engine.calls.length, 0, 'Startup does not silently disarm an armed home');
  const first = f.engine.tap('fcplcn-a');
  f.engine.emit(first);
  f.engine.tap('fcplcn-b');
  await settled(f.scenes);
  assert.equal(f.house.snapshot().revision, 1);
  assert.equal(f.house.snapshot().desiredArmed, false);
  assert.equal(f.scenes.snapshot().runs.length, 1);
  const stored = JSON.parse(readFileSync(join(f.directory, 'house-security.json'), 'utf8'));
  assert.equal(stored.lastRunId, f.scenes.snapshot().runs[0].id);
  assert.ok(stored.consumed.includes(f.house.snapshot().lastEvent!.eventId));
  f.house.tick();
  f.engine.tap('fcplcn-b');
  await settled(f.scenes);
  assert.equal(f.house.snapshot().desiredArmed, true);
  assert.equal(f.house.snapshot().revision, 2);
  assert.equal(f.scenes.snapshot().runs.length, 2);
  f.engine.emit(first);
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(f.scenes.snapshot().runs.length, 2);
});

test('configured contactors start immediately despite an unconfirmed guard and an offline PLC; pending fences are reserved', async (t) => {
  const engine = new Engine();
  engine.state.devices[1].online = false;
  engine.state.devices[1].controllers.security!.fresh = false;
  let release!: () => void;
  engine.hook = async (_id, kind) => {
    if (kind === 'security')
      await new Promise<void>((resolve) => {
        release = resolve;
      });
    return 'applied';
  };
  const f = fixture(t, engine);
  f.scenes.update('away', 1, [
    {
      id: 'main-contactor',
      deviceId: 'fcplcn-a',
      controller: 'sockets',
      itemId: 'contactor',
      value: false,
    },
  ]);
  f.control.runScene('away');
  await pending(() => engine.calls.some((call) => call.controller === 'sockets'));
  assert.ok(
    f.scenes.snapshot().activeRun,
    'Guard ACK is still pending while the contactor action has already started',
  );
  const guard = engine.calls.find((call) => call.controller === 'security')!;
  f.house.tick();
  assert.equal(
    engine.leases.get('fcplcn-a')!.leaseSequence,
    guard.fence!.leaseSequence,
    'The pulse cannot invalidate an in-flight SET fence',
  );
  release();
  await settled(f.scenes);
  assert.equal(engine.calls.filter((call) => call.controller === 'sockets').length, 1);
  assert.equal(f.scenes.snapshot().runs[0].status, 'partial');
  assert.equal(
    f.house.snapshot().devices.find((device) => device.deviceId === 'fcplcn-b')!.status,
    'offline',
  );
});

test('an offline PLC returns to the latest desired revision without replaying earlier modes or configured actions', async (t) => {
  const engine = new Engine();
  engine.state.devices[1].online = false;
  engine.state.devices[1].controllers.security!.fresh = false;
  const f = fixture(t, engine);
  for (const id of ['home', 'away'])
    f.scenes.update(id, 1, [
      {
        id: 'contactor-' + id,
        deviceId: 'fcplcn-a',
        controller: 'sockets',
        itemId: 'contactor',
        value: id === 'home',
      },
    ]);
  f.control.runScene('home');
  await settled(f.scenes);
  f.control.runScene('away');
  await settled(f.scenes);
  const extraCount = engine.calls.filter((call) => call.controller === 'sockets').length;
  const returned = engine.state.devices[1];
  returned.online = true;
  returned.bootId = 'new-boot';
  returned.controllers.security!.fresh = true;
  returned.controllers.security!.data.armed = false;
  f.house.tick();
  await pending(() => engine.calls.some((call) => call.deviceId === returned.id));
  await pending(() => !f.house.busy);
  assert.deepEqual(
    engine.calls.filter((call) => call.deviceId === returned.id).map((call) => call.value),
    [true],
  );
  assert.equal(engine.calls.filter((call) => call.controller === 'sockets').length, extraCount);
  assert.equal(f.scenes.snapshot().runs.length, 2);
  assert.equal(
    f.house.snapshot().devices.find((device) => device.deviceId === returned.id)!.status,
    'confirmed',
  );
});

test('durable inventory survives hub restart; recovery never repeats extra actions', async (t) => {
  const f = fixture(t);
  f.control.runScene('away');
  await settled(f.scenes);
  f.control.close();
  await f.scenes.stop();
  const engine = new Engine();
  engine.state.devices = [device('fcplcn-a', false)];
  const scenes = new Scenes(engine, { directory: f.directory });
  const house = new HouseSecurity(engine, scenes, { directory: f.directory, pulseMs: 100000 });
  house.start();
  t.after(async () => {
    house.stop();
    await scenes.stop();
  });
  await pending(() => !house.busy);
  assert.equal(house.snapshot().desiredArmed, true);
  assert.equal(house.snapshot().devices.length, 2);
  assert.equal(
    house.snapshot().devices.find((device) => device.deviceId === 'fcplcn-b')!.status,
    'offline',
  );
  assert.equal(engine.calls.length, 1);
  assert.equal(engine.calls[0].controller, 'security');
  assert.equal(scenes.snapshot().runs.length, 1);
});

test('a re-enrolled PLC skips old house modes until a fresh manual mode targets it', async (t) => {
  const f = fixture(t);
  f.control.runScene('away');
  await settled(f.scenes);
  f.engine.state.devices.shift();
  f.house.forgetDevice('fcplcn-a');
  assert.deepEqual(
    f.house.snapshot().devices.map((row) => row.deviceId),
    ['fcplcn-b'],
  );
  f.control.close();
  await f.scenes.stop();

  const engine = new Engine();
  engine.state.devices = [device('fcplcn-a', false), device('fcplcn-b', false)];
  const scenes = new Scenes(engine, { directory: f.directory });
  const house = new HouseSecurity(engine, scenes, { directory: f.directory, pulseMs: 100000 });
  t.after(async () => {
    house.stop();
    await scenes.stop();
  });
  house.start();
  await pending(() => !house.busy);
  assert.deepEqual(
    engine.calls.map((call) => [call.deviceId, call.value]),
    [['fcplcn-b', true]],
  );
  assert.equal(
    house.snapshot().devices.find((row) => row.deviceId === 'fcplcn-a')?.status,
    'unknown',
  );

  scenes.run('home', 'schedule');
  await settled(scenes);
  assert.deepEqual(
    scenes.snapshot().runs[0].results.map((result) => result.deviceId),
    ['fcplcn-b'],
  );
  assert.deepEqual(
    engine.calls.map((call) => [call.deviceId, call.value]),
    [
      ['fcplcn-b', true],
      ['fcplcn-b', false],
    ],
  );

  scenes.run('away');
  await settled(scenes);
  assert.deepEqual(
    engine.calls.filter((call) => call.deviceId === 'fcplcn-a').map((call) => call.value),
    [true],
  );
  assert.equal(
    house.snapshot().devices.find((row) => row.deviceId === 'fcplcn-a')?.status,
    'confirmed',
  );
});

test('unknown outcomes wait for a new fresh observation and confirm readback without blind resend', async (t) => {
  const engine = new Engine();
  engine.state.devices[0].controllers.security!.data.armed = false;
  engine.state.devices[1].controllers.security!.data.enabled = false;
  engine.hook = async () => 'unknown';
  const f = fixture(t, engine);
  f.control.runScene('away');
  await settled(f.scenes);
  assert.equal(engine.calls.length, 1);
  f.advance(60000);
  f.house.tick();
  f.house.tick();
  assert.equal(engine.calls.length, 1, 'Elapsed wall time alone never authorizes an unknown retry');
  engine.state.devices[0].controllers.security!.receivedAt = 'fresh-after-unknown';
  engine.state.devices[0].controllers.security!.data.armed = true;
  f.house.tick();
  assert.equal(engine.calls.length, 1);
  assert.equal(
    f.house.snapshot().devices.find((device) => device.deviceId === 'fcplcn-a')!.status,
    'confirmed',
  );
});

test('disabled and unconfigured modules stay skipped; individual commands and scheduled modes retain distinct intent semantics', async (t) => {
  const f = fixture(t);
  f.engine.state.devices[1].controllers.security!.data.enabled = false;
  f.scenes.run('home', 'schedule');
  await settled(f.scenes);
  assert.equal(f.house.snapshot().desiredArmed, false);
  assert.equal(f.engine.calls.filter((call) => call.deviceId === 'fcplcn-b').length, 0);
  assert.equal(
    f.house.snapshot().devices.find((device) => device.deviceId === 'fcplcn-b')!.status,
    'skipped',
  );
  await f.control.command('fcplcn-a', 'security', 'alarm', true);
  f.house.tick();
  assert.equal(f.house.snapshot().revision, 1);
  assert.equal(f.house.snapshot().desiredArmed, false);
  assert.equal(
    f.house.snapshot().devices.find((device) => device.deviceId === 'fcplcn-a')!.status,
    'unknown',
    'A local override is not falsely reported as globally confirmed',
  );
  f.engine.state.devices[0].controllers.security!.data.items = [];
  f.house.tick();
  f.control.runScene('away');
  await settled(f.scenes);
  assert.equal(
    f.house.snapshot().devices.find((device) => device.deviceId === 'fcplcn-a')!.status,
    'not-configured',
  );
  assert.equal(f.engine.calls.length, 2);
});

test('enabling an online module is not arming it; a real reconnect applies the current house mode', async (t) => {
  const engine = new Engine();
  const returned = engine.state.devices[1];
  returned.controllers.security!.data.enabled = false;
  returned.controllers.security!.data.armed = false;
  const f = fixture(t, engine);
  f.control.runScene('away');
  await settled(f.scenes);
  assert.equal(engine.calls.filter((call) => call.deviceId === returned.id).length, 0);
  returned.controllers.security!.data.enabled = true;
  returned.controllers.security!.receivedAt = 'enabled-without-reconnect';
  f.house.tick();
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(
    engine.calls.filter((call) => call.deviceId === returned.id).length,
    0,
    'A skipped old intent does not awaken when the module is merely enabled',
  );
  assert.equal(
    f.house.snapshot().devices.find((device) => device.deviceId === returned.id)!.status,
    'unknown',
  );
  assert.equal(
    f.house.snapshot().devices.find((device) => device.deviceId === returned.id)!.actualArmed,
    false,
  );
  returned.online = false;
  returned.controllers.security!.fresh = false;
  f.house.tick();
  returned.online = true;
  returned.controllers.security!.fresh = true;
  f.house.tick();
  await pending(() => !f.house.busy);
  assert.deepEqual(
    engine.calls.filter((call) => call.deviceId === returned.id).map((call) => call.value),
    [true],
  );
});

test('first guard configuration on a continuously online PLC does not apply an earlier house mode', async (t) => {
  const engine = new Engine();
  const plc = engine.state.devices[1];
  const guard = plc.controllers.security!;
  guard.data.armed = false;
  delete plc.controllers.security;
  const f = fixture(t, engine);
  f.control.runScene('away');
  await settled(f.scenes);
  // The coordinator can miss the empty module between enabling it and saving its first zone.
  plc.controllers.security = guard;
  f.house.tick();
  await pending(() => !f.house.busy);
  assert.equal(
    engine.calls.some((call) => call.deviceId === plc.id),
    false,
  );
  assert.equal(guard.data.armed, false);

  // A real reconnect may report the new heartbeat before it reports its guard state.
  plc.connectionGeneration = 1;
  guard.fresh = false;
  f.house.tick();
  assert.equal(
    engine.calls.some((call) => call.deviceId === plc.id),
    false,
  );
  guard.fresh = true;
  f.house.tick();
  await pending(() => !f.house.busy);
  assert.equal(guard.data.armed, true);
});

test('a stale guard report alone cannot undo a manual override while PLC heartbeats continue', async (t) => {
  const f = fixture(t);
  f.control.runScene('home');
  await settled(f.scenes);
  const plc = f.engine.state.devices[0];
  const guard = plc.controllers.security!;
  await f.control.command(plc.id, 'security', 'alarm', true);
  const count = f.engine.calls.length;
  guard.fresh = false;
  f.house.tick();
  guard.data.triggered = true;
  guard.fresh = true;
  guard.receivedAt = 'next-status';
  f.house.tick();
  await pending(() => !f.house.busy);
  assert.equal(f.engine.calls.length, count);
  assert.equal(guard.data.armed, true);
  assert.equal(guard.data.triggered, true);
});

test('a reconnect generation reconciles the latest mode even when polling missed the entire offline interval', async (t) => {
  const f = fixture(t);
  f.control.runScene('away');
  await settled(f.scenes);
  await f.control.command('fcplcn-a', 'security', 'alarm', false);
  const device = f.engine.state.devices[0],
    runs = f.scenes.snapshot().runs.length;
  assert.equal(f.house.snapshot().devices[0].actualArmed, false);
  // Registry observed the real reconnect between coordinator polls; online and bootId look unchanged.
  device.connectionGeneration = 1;
  f.house.tick();
  await pending(() => !f.house.busy);
  assert.equal(f.engine.calls.at(-1)!.value, true);
  assert.equal(f.house.snapshot().devices[0].status, 'confirmed');
  assert.equal(f.scenes.snapshot().runs.length, runs);
});

test('a scene arming one PLC after reconnect survives the next coordinator poll', async (t) => {
  const { control, scenes, engine, house } = fixture(t);
  const plc = engine.state.devices[0];
  plc.controllers.security!.data.revision = 7;
  const scene = scenes.create('Ночная охрана', '', [
    { id: 'arm', deviceId: plc.id, controller: 'security', itemId: 'alarm', value: true },
  ]);
  control.runScene('home');
  await settled(scenes);
  engine.calls.length = 0;
  // The scene sees the new connection before the coordinator's next poll.
  plc.connectionGeneration = 1;
  control.runScene(scene.id);
  await settled(scenes);
  assert.equal(scenes.snapshot().runs[0].results[0].status, 'applied');
  house.tick();
  await pending(() => !house.busy);
  assert.deepEqual(
    engine.calls.map((call) => call.value),
    [true],
  );
  assert.equal(plc.controllers.security!.data.armed, true);
  assert.equal(house.snapshot().desiredArmed, false);
});

test('a confirmed editor override after reconnect survives the next poll and returns the PLC snapshot', async (t) => {
  const { control, scenes, engine, house } = fixture(t);
  control.runScene('home');
  await settled(scenes);
  engine.calls.length = 0;
  const plc = engine.state.devices[0];
  plc.connectionGeneration = 1;
  const binding = { expectedBootId: plc.bootId!, expectedConnectionGeneration: 1 };
  const data = { ok: true, revision: 3, armed: true, items: [{ id: 'door' }] };
  engine.service = async (id, method, path, body) => {
    assert.equal(id, plc.id);
    assert.equal(method, 'POST');
    assert.equal(path, '/controllers/security/armed');
    assert.deepEqual(body, { value: true, baseRevision: 3 });
    plc.controllers.security!.data.armed = true;
    return {
      schemaVersion: 1,
      requestId: 'reply',
      bootId: plc.bootId!,
      connectionGeneration: 1,
      sequence: 1,
      status: 200,
      data,
    };
  };
  const reply = await dispatchHubRoute(
    control,
    'POST',
    '/devices/' + plc.id + '/service/controllers/security/armed',
    { ...binding, value: true, baseRevision: 3 },
    { actor: { role: 'owner', userId: 'owner' } },
  );
  assert.deepEqual(reply, { status: 200, data: { ...data, ...binding } });
  house.tick();
  await pending(() => !house.busy);
  assert.deepEqual(engine.calls, []);
  assert.equal(plc.controllers.security!.data.armed, true);
  assert.equal(house.snapshot().desiredArmed, false);
});

test('only successful editor readback for the selected PLC can supersede recovery', async (t) => {
  const { control, scenes, engine, house } = fixture(t);
  control.runScene('away');
  await settled(scenes);
  const plc = engine.state.devices[0];
  for (const [index, response] of [
    { status: 409, data: { error: 'Ошибка записи' } },
    { status: 200, data: { ok: true, armed: true } },
    { status: 200, data: { ok: true, armed: false }, connectionGeneration: 0 },
    { status: 200, data: { ok: true, armed: false }, bootId: 'previous' },
  ].entries()) {
    engine.calls.length = 0;
    plc.connectionGeneration = index + 1;
    engine.service = async () => ({
      schemaVersion: 1,
      requestId: 'reply',
      bootId: plc.bootId!,
      connectionGeneration: plc.connectionGeneration,
      sequence: 1,
      ...response,
    });
    const reply = await control.service(plc.id, 'POST', '/controllers/security/armed', {
      value: false,
    });
    assert.equal(reply.status, response.status);
    assert.equal(house.hasPendingControl, false);
    house.tick();
    await pending(() => !house.busy);
    assert.deepEqual(
      engine.calls.map((call) => call.value),
      [true],
    );
  }
});

test('an editor write and house recovery exclude each other and an old reply cannot block a new connection', async (t) => {
  const { control, scenes, engine, house } = fixture(t);
  control.runScene('away');
  await settled(scenes);
  engine.calls.length = 0;
  const plc = engine.state.devices[0];
  plc.connectionGeneration = 1;
  const path = '/controllers/security/armed';
  const write = () => control.service(plc.id, 'POST', path, { value: false });
  let release!: () => void;
  let writes = 0;
  engine.service = async () => {
    writes++;
    if (writes === 1)
      await new Promise<void>((resolve) => {
        release = resolve;
      });
    return {
      schemaVersion: 1,
      requestId: 'reply',
      bootId: plc.bootId!,
      connectionGeneration: 1,
      sequence: 1,
      status: 200,
      data: { ok: true, armed: false, revision: 3 },
    };
  };
  const request = write();
  house.tick();
  await Promise.resolve();
  assert.equal(engine.calls.length, 0);
  assert.equal(house.hasPendingControl, true);
  plc.connectionGeneration = 2;
  house.snapshot();
  release();
  assert.equal((await request).status, 200);
  assert.equal(house.hasPendingControl, false);
  house.tick();
  assert.equal((await write()).status, 409);
  assert.equal(writes, 1);
  await pending(() => !house.busy);
  assert.deepEqual(
    engine.calls.map((call) => call.value),
    [true],
  );
});

test('an individual ACK from a previous connection cannot cancel house recovery', async (t) => {
  const { control, scenes, engine, house } = fixture(t);
  control.runScene('away');
  await settled(scenes);
  engine.calls.length = 0;
  const plc = engine.state.devices[0];
  engine.hook = async () => {
    engine.hook = undefined;
    plc.connectionGeneration = 1;
    house.snapshot();
    return 'applied';
  };
  await control.command(plc.id, 'security', 'alarm', false);
  house.tick();
  await pending(() => !house.busy);
  assert.deepEqual(
    engine.calls.map((call) => call.value),
    [false, true],
  );
  assert.equal(plc.controllers.security!.data.armed, true);
  assert.equal(house.snapshot().devices[0].status, 'confirmed');
});

test('a background recovery lease blocks another physical touch before its pending SET is registered', async (t) => {
  const f = fixture(t);
  f.control.runScene('away');
  await settled(f.scenes);
  const device = f.engine.state.devices[1];
  device.online = false;
  device.controllers.security!.fresh = false;
  f.house.tick();
  let release!: () => void;
  f.engine.hook = async (id) => {
    if (id === device.id)
      await new Promise<void>((resolve) => {
        release = resolve;
      });
    return 'applied';
  };
  device.online = true;
  device.controllers.security!.fresh = true;
  device.connectionGeneration = 1;
  f.house.tick();
  await pending(() => Boolean(release));
  assert.equal(
    f.engine.leases.get(device.id)!.busy,
    true,
    'Recovery authority is already busy when sendSecurityLease is invoked',
  );
  assert.equal(f.house.busy, true);
  release();
  await pending(() => !f.house.busy);
  assert.equal(f.scenes.snapshot().runs.length, 1, 'Background recovery is not another scene run');
});

test('a manual disarm cannot obtain a lease for a different PLC boot or connection', async (t) => {
  const f = fixture(t);
  const plc = f.engine.state.devices[0];
  const alarm = plc.controllers.security!.data;
  Object.assign(alarm, { revision: 7, triggered: true });
  plc.connectionGeneration = 3;
  const target = { bootId: plc.bootId!, baseRevision: 7, connectionGeneration: 3 };
  const disarm = () =>
    dispatchHubRoute(f.control, 'POST', '/devices/fcplcn-a/commands', {
      controller: 'security',
      itemId: 'alarm',
      value: false,
      target,
    });
  const lease = f.engine.leases.get(plc.id);
  plc.bootId = 'boot-b';
  await assert.rejects(disarm(), { statusCode: 409 });
  target.bootId = plc.bootId;
  plc.connectionGeneration++;
  await assert.rejects(disarm(), { statusCode: 409 });
  target.connectionGeneration = plc.connectionGeneration;
  alarm.revision = 8;
  await assert.rejects(disarm(), { statusCode: 409 });
  assert.equal(f.engine.calls.length, 0);
  assert.equal(f.engine.leases.get(plc.id), lease);
  assert.equal(alarm.triggered, true);
  target.baseRevision = 8;
  assert.equal((await disarm()).status, 200);
  assert.equal(f.engine.calls.length, 1);
  assert.equal(alarm.triggered, false);
  assert.equal(f.house.snapshot().desiredArmed, null);
});

test('stopping a scene during a security lease prevents the individual SET', async (t) => {
  const { engine, scenes, house } = fixture(t);
  const plc = engine.state.devices[0];
  plc.controllers.security!.data.revision = 7;
  const scene = scenes.create('Снять охрану', '', [
    { id: 'disarm', deviceId: plc.id, controller: 'security', itemId: 'alarm', value: false },
  ]);
  const lease = engine.sendSecurityLease.bind(engine);
  let release!: () => void;
  engine.sendSecurityLease = async (...args) => {
    await new Promise<void>((resolve) => {
      release = resolve;
    });
    return lease(...args);
  };
  scenes.run(scene.id);
  await pending(() => Boolean(release));
  await scenes.stop();
  release();
  await pending(() => !house.hasPendingControl);
  assert.equal(scenes.snapshot().runs[0].status, 'interrupted');
  assert.equal(engine.calls.length, 0);
  assert.equal(plc.controllers.security!.data.armed, true);
});

test('security SET uses only the request time left after issuing the lease', async (t) => {
  const f = fixture(t);
  const lease = f.engine.sendSecurityLease.bind(f.engine);
  let delay = 500;
  f.engine.sendSecurityLease = async (...args) => {
    f.advance(delay);
    return lease(...args);
  };
  await assert.rejects(f.control.command('fcplcn-a', 'security', 'alarm', false, 300), {
    statusCode: 408,
  });
  assert.equal(f.engine.calls.length, 0);
  delay = 150;
  await f.control.command('fcplcn-a', 'security', 'alarm', false, 600);
  assert.equal(f.engine.calls[0].timeout, 450);
});

test('a cloud session cancelled while publishing a lease never sends a security SET', async (t) => {
  const f = fixture(t);
  const abort = new AbortController();
  const lease = f.engine.sendSecurityLease.bind(f.engine);
  f.engine.sendSecurityLease = async (...args) => {
    abort.abort();
    return lease(...args);
  };
  await assert.rejects(
    dispatchHubRoute(
      f.control,
      'POST',
      '/devices/fcplcn-a/commands',
      { controller: 'security', itemId: 'alarm', value: false },
      { remainingMs: 8000, signal: abort.signal },
    ),
    { statusCode: 408 },
  );
  assert.equal(f.engine.calls.length, 0);
  assert.equal(f.house.hasPendingControl, false);
});

test('security ACK budgets stay inside the four-second lease while other outputs keep their original budget', async (t) => {
  const f = fixture(t);
  await f.control.command('fcplcn-a', 'security', 'alarm', false, 8000);
  await f.control.command('fcplcn-a', 'sockets', 'contactor', false, 8000);
  assert.equal(f.engine.calls[0].timeout, 2500);
  assert.equal(f.engine.calls[1].timeout, 8000);
  const security = f.engine.state.devices[0].controllers.security!;
  security.data.phase = 'exit_delay';
  security.data.remainingSeconds = 20;
  assert.equal(f.house.snapshot().devices[0].phase, 'exit_delay');
  assert.equal(f.house.snapshot().devices[0].remainingSeconds, 20);
  security.fresh = false;
  assert.equal(f.house.snapshot().devices[0].phase, null);
});

test('a failed security file lookup blocks synchronization and preserves confirmed intent', async (t) => {
  const f = fixture(t);
  f.control.runScene('away');
  await settled(f.scenes);
  await f.control.close();
  const file = join(f.directory, 'house-security.json');
  const original = readFileSync(file);
  const engine = new Engine();
  const scenes = new Scenes(engine);
  const open = () => new HouseSecurity(engine, scenes, { directory: f.directory });
  const failed = withLookupFailure(t, file, open);
  failed.tick();
  assert.ok(failed.snapshot().error);
  assert.equal(engine.leases.size, 0);
  assert.equal(engine.calls.length, 0);
  assert.deepEqual(readFileSync(file), original);
  failed.stop();
  const restarted = open();
  assert.equal(restarted.snapshot().desiredArmed, true);
  restarted.stop();
  await scenes.stop();
});

for (const journal of ['file', 'database'] as const) {
  test(
    `a failed ${journal} interruption record preserves the warning about uncertain disarming`,
    { skip: process.platform === 'win32' },
    async (t) => {
      const { control, scenes, engine, house, directory } = fixture(t);
      control.runScene('away');
      await settled(scenes);
      engine.calls.length = 0;
      engine.leases.clear();
      const writes: boolean[] = [];
      if (journal === 'database') {
        // The plan was committed, then the database also lost its write access.
        t.mock.getter(SceneStore.prototype, 'hasJournal', () => true);
        t.mock.method(
          SceneStore.prototype,
          'persistRun',
          async (_run: SceneRun, starting = false) => {
            writes.push(starting);
            if (!starting) throw new Error('Journal failed');
          },
        );
      }
      await withReadOnlyCommit(t, async () => {
        await assert.rejects(control.startScene('home'), (error) => {
          assert.ok(isUncertainReplacement(error));
          assert.equal(error.statusCode, 503);
          assert.equal(error.unknown, true);
          assert.equal(error.message, house.snapshot().error);
          assert.match(error.message, /До перезапуска/);
          return true;
        });
      });
      if (journal === 'database') assert.deepEqual(writes, [true, false]);
      else assert.ok(scenes.snapshot().storageError);
      const run = scenes.snapshot().runs[0];
      assert.equal(run.status, 'interrupted');
      assert.match(run.error ?? '', /неизвестен/);
      assert.ok(run.results.every(({ status }) => status === 'unavailable'));
      assert.equal(scenes.snapshot().activeRun, null);
      assert.equal(house.snapshot().desiredArmed, true);
      const disk = JSON.parse(readFileSync(join(directory, 'house-security.json'), 'utf8'));
      assert.equal(disk.desiredArmed, false);
      house.tick();
      await Promise.resolve();
      assert.equal(engine.leases.size, 0);
      assert.deepEqual(engine.calls, []);
      assert.ok(engine.state.devices.every((device) => device.controllers.security!.data.armed));
    },
  );
}

for (const stage of ['publish', 'commit'] as const) {
  test(
    `a failed ${stage} sync of the house mode cannot disarm on restart`,
    { skip: process.platform === 'win32' },
    async (t) => {
      const f = fixture(t);
      f.control.runScene('away');
      await settled(f.scenes);
      const file = join(f.directory, 'house-security.json');
      const confirmed = readFileSync(file, 'utf8');
      const { fsyncSync, renameSync } = fs;
      let failed = false;
      let rollbackFailed = false;
      let publishedSyncs = 0;
      const sync = t.mock.method(fs, 'fsyncSync', (fd: number) => {
        if (
          !failed &&
          fs.fstatSync(fd).isDirectory() &&
          readFileSync(file, 'utf8') !== confirmed &&
          ++publishedSyncs === (stage === 'publish' ? 1 : 2)
        ) {
          failed = true;
          throw Object.assign(new Error('Directory sync failed'), { code: 'EIO' });
        }
        fsyncSync(fd);
      });
      // At commit, keep the disk unavailable for the immediate rollback too.
      const rename = t.mock.method(fs, 'renameSync', (from: fs.PathLike, to: fs.PathLike) => {
        if (failed && stage === 'commit' && String(from).startsWith(file + '.')) {
          rollbackFailed = true;
          throw Object.assign(new Error('Read-only disk'), { code: 'EROFS' });
        }
        renameSync(from, to);
      });
      syncBuiltinESMExports();
      try {
        await assert.rejects(f.control.startScene('home'), (error) => {
          assert.ok(!isUncertainReplacement(error));
          assert.equal((error as { statusCode: number }).statusCode, 503);
          return true;
        });
        assert.ok(failed);
        assert.equal(rollbackFailed, stage === 'commit');
        assert.equal(f.house.snapshot().desiredArmed, true);
        assert.ok(f.house.snapshot().error);
        assert.ok(f.engine.calls.every((call) => call.value));
      } finally {
        rename.mock.restore();
        sync.mock.restore();
        syncBuiltinESMExports();
      }
      await f.control.close();
      await f.scenes.stop();
      const engine = new Engine();
      const scenes = new Scenes(engine, { directory: f.directory });
      const house = new HouseSecurity(engine, scenes, { directory: f.directory });
      t.after(async () => {
        house.stop();
        await scenes.stop();
      });
      house.start();
      await pending(() => !house.busy);
      assert.equal(house.snapshot().desiredArmed, true);
      assert.deepEqual(
        engine.calls.map((call) => call.value),
        [true, true],
      );
      assert.equal(readFileSync(file, 'utf8'), confirmed);
    },
  );
}

test('storage failure refuses the mode and all extras; a corrupt journal is kept and grants no hub leases', async (t) => {
  const f = fixture(t);
  f.scenes.update('away', 1, [
    {
      id: 'contactor',
      deviceId: 'fcplcn-a',
      controller: 'sockets',
      itemId: 'contactor',
      value: false,
    },
  ]);
  const file = join(f.directory, 'house-security.json');
  renameSync(file, file + '.confirmed');
  mkdirSync(file);
  assert.throws(() => f.control.runScene('away'), /сохранить/);
  assert.equal(f.engine.calls.length, 0);
  assert.equal(f.house.snapshot().desiredArmed, null);
  assert.ok(f.house.snapshot().error);
  const directory = mkdtempSync(join(tmpdir(), 'fcplcn-house-corrupt-'));
  writeFileSync(join(directory, 'house-security.json'), 'invalid journal');
  const engine = new Engine(),
    scenes = new Scenes(engine),
    house = new HouseSecurity(engine, scenes, { directory });
  house.start();
  assert.equal(engine.leases.size, 0);
  assert.equal(readFileSync(join(directory, 'house-security.json'), 'utf8'), 'invalid journal');
  t.after(async () => {
    house.stop();
    await scenes.stop();
    rmSync(directory, { recursive: true, force: true });
  });
});
