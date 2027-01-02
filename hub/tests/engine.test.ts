/** @file Registry regressions for replay protection, freshness and honest command outcomes. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ActivityActor, DeviceOutage } from '../shared/activity.js';
import type { EngineOptions, HubEngine } from '../src/engine-types.js';
import type { CommandView } from '../shared/types.js';
import { rows } from '../shared/controller-items.js';
import { projectPublicDevice } from '../shared/public-device.js';
import { createEngine } from '../src/engine.js';
import { HubRegistry } from '../src/protocol/registry.js';
import { HouseSecurity } from '../server/house-security.js';
import { Scenes } from '../server/scenes.js';
import { SceneStore } from '../server/scenes/store.js';

const id = 'fcplcn-test-plc';
const boot = 'boot-a';
const settings = (): EngineOptions => ({
  product: { name: 'FCPLCn', fullName: 'Future City PLC Next', id: 'fcplcn' },
  mode: 'mqtt',
  brokerUrl: 'mqtt://127.0.0.1:1',
  clientId: 'fcplcn-hub-test',
  staleAfterMs: 35_000,
  commandTimeoutMs: 1000,
  labels: {},
  onLabelsChanged() {},
});
const heartbeat = (sequence = 1, bootId = boot) => ({
  deviceId: id,
  product: 'FCPLCn',
  schemaVersion: 1,
  boardId: 'fcplcn-161608-1v0',
  firmwareVersion: 'test',
  bootId,
  sequence,
  uptimeSec: 100,
  socketCommandSequence: 4,
  lightCommandSequence: 0,
  thermostatCommandSequence: 0,
  securityCommandSequence: 0,
});
const sockets = (bootId = boot) => ({
  enabled: true,
  revision: 3,
  commandSequence: 7,
  bootId,
  uptimeMs: 100_000,
  items: [{ id: 'socket-1', name: 'Розетка', state: false, actual: false, available: true }],
});

/** @brief Create an isolated engine fixture for this test. */
function fixture(overrides: Partial<EngineOptions> = {}) {
  let time = 1000;
  const publications: { topic: string; payload: Record<string, unknown>; expirySeconds: number }[] =
    [];
  const options = { ...settings(), ...overrides };
  const registry = new HubRegistry(
    options,
    {
      async publish(topic, payload, expirySeconds) {
        publications.push({ topic, payload: JSON.parse(payload), expirySeconds });
      },
    },
    () => time,
    () => new Date(time).toISOString(),
  );
  const receive = (suffix: string, value: unknown, retained = false) =>
    registry.receive(`fcplcn/${id}/${suffix}`, JSON.stringify(value), retained);
  const live = () => {
    receive('system/status', heartbeat());
    receive('controllers/sockets/status', sockets());
  };
  registry.setConnection(true);
  return {
    registry,
    publications,
    receive,
    live,
    advance: (delta: number) => {
      time += delta;
    },
    options,
  };
}

/** @brief Expose a controlled promise so the test can choose when a pending operation completes. */
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

test('retained snapshots display state without authorizing operative commands', async () => {
  const f = fixture();
  try {
    f.receive('system/status', heartbeat(), true);
    f.receive('controllers/sockets/status', sockets(), true);
    assert.equal(f.registry.snapshot().devices[0].status, 'stale');
    assert.equal(f.registry.snapshot().devices[0].controllers.sockets!.fresh, false);
    await assert.rejects(f.registry.command(id, 'sockets', 'socket-1', true), /свежих/);
    f.receive('system/status', heartbeat(2));
    assert.equal(f.registry.snapshot().devices[0].online, true);
    await assert.rejects(f.registry.command(id, 'sockets', 'socket-1', true), /свежих/);
    f.receive('controllers/sockets/status', sockets());
    assert.equal(f.registry.snapshot().devices[0].controllers.sockets!.fresh, true);
  } finally {
    f.registry.close();
  }
});

test('a late status cannot authorize a command or regain a full lifetime on delivery', async () => {
  const outputs: string[] = [];
  const f = fixture({ onOutput: (_id, _generation, report) => outputs.push(report.receivedAt) });
  const topic = 'controllers/sockets/status';
  const status = () => f.registry.snapshot().devices[0].controllers.sockets!;
  try {
    f.live();
    f.registry.setConnection(false);
    assert.equal(f.registry.liveBootId(id), undefined);
    f.advance(120_000);
    f.registry.setConnection(true);
    f.receive('system/status', { ...heartbeat(2), uptimeSec: 220 });
    assert.equal(f.registry.liveBootId(id), boot);
    f.receive(topic, sockets());
    f.receive(topic, { ...sockets(), uptimeMs: 110_000 });
    assert.equal(status().fresh, false);
    await assert.rejects(f.registry.command(id, 'sockets', 'socket-1', true), /свежих/);
    assert.equal(outputs.length, 1);

    f.receive(topic, { ...sockets(), uptimeMs: 190_000 });
    assert.equal(status().fresh, true);
    const received = status().receivedAt;
    f.advance(3000);
    f.receive(topic, { ...sockets(), uptimeMs: 190_000 });
    assert.equal(status().receivedAt, received);
    assert.equal(outputs.length, 2);
    f.advance(2000);
    f.receive('system/status', { ...heartbeat(3), uptimeSec: 221 });
    assert.equal(status().fresh, false);
    await assert.rejects(f.registry.command(id, 'sockets', 'socket-1', true), /свежих/);
    assert.equal(f.publications.length, 0);
    f.advance(f.options.staleAfterMs + 1);
    assert.equal(f.registry.liveBootId(id), undefined);
  } finally {
    f.registry.close();
  }
});

test('equal uptime cannot revive a live status across broker or PLC disconnects', () => {
  const f = fixture();
  const topic = 'controllers/sockets/status';
  const fresh = () => f.registry.snapshot().devices[0].controllers.sockets!.fresh;
  try {
    f.live();
    f.registry.setConnection(false);
    f.registry.setConnection(true);
    f.receive(topic, sockets());
    f.receive('system/status', heartbeat(2));
    assert.equal(fresh(), false);
    f.receive(topic, { ...sockets(), uptimeMs: 100_001 });
    assert.equal(fresh(), true);
    f.registry.receive(`fcplcn/${id}/availability`, 'offline');
    assert.equal(f.registry.liveBootId(id), undefined);
    f.receive('system/status', heartbeat(3));
    f.receive(topic, { ...sockets(), uptimeMs: 100_001 });
    assert.equal(fresh(), false);
    f.receive(topic, { ...sockets('new-boot'), uptimeMs: 450 });
    assert.equal(fresh(), false);
    f.receive('system/status', { ...heartbeat(1, 'new-boot'), uptimeSec: 0 });
    assert.equal(f.registry.liveBootId(id), 'new-boot');
    assert.equal(fresh(), true);
  } finally {
    f.registry.close();
  }
});

test('delayed telemetry before and after the first heartbeat stays out of alarms and history', () => {
  const seen: string[] = [];
  const f = fixture({
    onHeatingAlarm: () => seen.push('heating'),
    onPowerAlarm: () => seen.push('power'),
    onMeteo: () => seen.push('meteo'),
    onThermostats: () => seen.push('thermostats'),
  });
  const report = (uptimeMs: number) => {
    const base = { bootId: boot, uptimeMs, enabled: true, items: [] };
    f.receive('controllers/heating/status', { ...base, alarm: true, notify: true });
    f.receive('controllers/power/status', base);
    f.receive('controllers/meteo/status', base);
    f.receive('controllers/thermostats/status', { ...base, commandSequence: 0 });
  };
  try {
    report(40_000);
    f.receive('system/status', heartbeat());
    report(50_000);
    const view = f.registry.snapshot().devices[0];
    assert.equal(view.monitoring?.power?.fresh, false);
    assert.equal(view.controllers.thermostats?.fresh, false);
    assert.equal(view.controllers.meteo?.fresh, false);
    assert.deepEqual(seen, []);
    report(100_999);
    assert.deepEqual(seen, ['heating', 'power', 'meteo', 'thermostats']);
  } finally {
    f.registry.close();
  }
});

test('a later heartbeat delivers deferred alarms and controller reports once on an active boot', () => {
  const power: (boolean | null)[] = [];
  const heating: boolean[] = [];
  const reports: string[] = [];
  const f = fixture({
    onPowerAlarm: (_id, _name, data) => power.push(data.items[0].phaseAlarms[0]),
    onHeatingAlarm: (_id, _name, data) => heating.push(data.alarm),
    onOutput: () => reports.push('output'),
    onSecurityAlarm: () => reports.push('security'),
    onLeaks: () => reports.push('leaks'),
    onMeteo: () => reports.push('meteo'),
    onThermostats: () => reports.push('thermostats'),
  });
  const alarm = (uptimeMs: number, active: boolean) => {
    f.receive('controllers/power/status', {
      bootId: boot,
      uptimeMs,
      enabled: true,
      items: [
        {
          id: 'line',
          name: 'Ввод',
          notify: true,
          phaseCount: 1,
          inputIds: ['in-0/1'],
          phasePresent: [!active],
          phaseAlarms: [active],
        },
      ],
    });
    f.receive('controllers/heating/status', {
      bootId: boot,
      uptimeMs,
      alarm: active,
      notify: true,
    });
  };
  try {
    f.receive('system/status', heartbeat());
    f.advance(1000);
    alarm(103_100, true);
    for (const kind of ['sockets', 'security', 'leaks', 'meteo', 'thermostats']) {
      f.receive(`controllers/${kind}/status`, { ...sockets(), uptimeMs: 103_100, items: [] });
    }
    assert.equal(f.registry.snapshot().devices[0].monitoring?.power?.fresh, false);
    assert.deepEqual([...power, ...heating, ...reports], []);
    f.advance(6900);
    f.receive('system/status', { ...heartbeat(2), uptimeSec: 110 });
    assert.equal(f.registry.snapshot().devices[0].monitoring?.power?.fresh, true);
    f.advance(1000);
    f.receive('system/status', { ...heartbeat(3), uptimeSec: 111 });
    f.advance(1500);
    alarm(112_500, false);
    assert.deepEqual(power, [true, false]);
    assert.deepEqual(heating, [true, false]);
    assert.deepEqual(reports.sort(), ['leaks', 'meteo', 'output', 'security', 'thermostats']);
  } finally {
    f.registry.close();
  }
});

test('one live heartbeat confirms each deferred alarm and recovery in arrival order only once', () => {
  for (const beforeFirstHeartbeat of [true, false]) {
    const events: string[] = [];
    const f = fixture({
      onPowerAlarm: (_id, _name, data) => events.push('power ' + data.items[0].phaseAlarms[0]),
      onHeatingAlarm: (_id, _name, data) => events.push('heating ' + data.alarm),
      onSecurityAlarm: (_id, _name, data) => events.push('security ' + data.phase),
      onLeaks: (_id, _name, data) => events.push('leaks ' + rows(data.items)[0].latched),
    });
    const report = (uptimeMs: number, active: boolean) => {
      const base = { bootId: boot, uptimeMs, enabled: true };
      f.receive('controllers/power/status', {
        ...base,
        items: [
          {
            id: 'line',
            name: 'Ввод',
            notify: true,
            phaseCount: 1,
            inputIds: ['in-0/1'],
            phasePresent: [!active],
            phaseAlarms: [active],
          },
        ],
      });
      f.receive('controllers/heating/status', { ...base, alarm: active, notify: true });
      f.receive('controllers/security/status', {
        ...base,
        armed: active,
        triggered: active,
        phase: active ? 'alarm' : 'disarmed',
        commandSequence: 4,
        items: [],
      });
      f.receive('controllers/leaks/status', {
        ...base,
        items: [
          {
            id: 'sink',
            name: 'Мойка',
            relayId: 'rly-0/1',
            latched: active,
            available: true,
            valveOpen: false,
            error: null,
            sensors: [{ id: 'floor', name: 'Пол', inputId: 'in-0/2', contact: 'no', wet: active }],
          },
        ],
      });
    };
    try {
      f.receive('system/status', heartbeat(), beforeFirstHeartbeat);
      f.advance(1000);
      report(104_100, true);
      report(104_100, true);
      f.advance(1000);
      report(105_100, false);
      assert.deepEqual(events, []);
      f.advance(5900);
      f.receive('system/status', { ...heartbeat(2), uptimeSec: 110 });
      f.receive('system/status', { ...heartbeat(3), uptimeSec: 110 });
      assert.deepEqual(events, [
        'power true',
        'heating true',
        'security alarm',
        'leaks true',
        'power false',
        'heating false',
        'security disarmed',
        'leaks false',
      ]);
      const security = f.registry.snapshot().devices[0].controllers.security!;
      assert.equal(security.fresh, true);
      assert.equal(security.data.phase, 'disarmed');
      assert.equal(f.publications.length, 0);
    } finally {
      f.registry.close();
    }
  }
});

test('a later live report cannot overtake an earlier alarm awaiting uptime confirmation', () => {
  const alarms: boolean[] = [];
  const f = fixture({ onHeatingAlarm: (_id, _name, data) => alarms.push(data.alarm) });
  const report = (uptimeMs: number, alarm: boolean) =>
    f.receive('controllers/heating/status', { bootId: boot, uptimeMs, alarm, notify: true });
  try {
    f.receive('system/status', heartbeat());
    f.advance(1000);
    report(103_100, true);
    assert.deepEqual(alarms, []);
    f.advance(3100);
    report(104_100, false);
    assert.deepEqual(alarms, [true, false]);
    f.receive('system/status', { ...heartbeat(2), uptimeSec: 105 });
    assert.deepEqual(alarms, [true, false]);
  } finally {
    f.registry.close();
  }
});

test('a report on another topic cannot authorize a deferred security snapshot', () => {
  const phases: unknown[] = [];
  const f = fixture({ onSecurityAlarm: (_id, _name, data) => phases.push(data.phase) });
  try {
    f.receive('system/status', heartbeat());
    f.receive('controllers/security/status', {
      ...sockets(),
      phase: 'alarm',
      uptimeMs: 103_100,
      items: [],
    });
    f.advance(3100);
    f.receive('controllers/heating/status', {
      bootId: boot,
      uptimeMs: 103_100,
      alarm: false,
      notify: true,
    });
    assert.deepEqual(phases, []);
    assert.equal(f.registry.snapshot().devices[0].controllers.security!.fresh, false);
    f.receive('system/status', { ...heartbeat(2), uptimeSec: 104 });
    assert.deepEqual(phases, ['alarm']);
  } finally {
    f.registry.close();
  }
});

test('deferred alarms cannot cross a broker, availability, boot or freshness boundary', () => {
  for (const boundary of ['broker', 'availability', 'boot', 'age', 'timeout']) {
    const alarms: boolean[] = [];
    const f = fixture({ onHeatingAlarm: (_id, _name, data) => alarms.push(data.alarm) });
    const report = (uptimeMs: number, alarm: boolean, bootId = boot) =>
      f.receive('controllers/heating/status', { bootId, uptimeMs, alarm, notify: true });
    try {
      if (boundary !== 'age') f.receive('system/status', heartbeat());
      report(103_100, true);
      report(104_100, true);
      if (boundary === 'broker') {
        f.registry.setConnection(false);
        f.registry.setConnection(true);
      }
      if (boundary === 'availability') f.registry.receive(`fcplcn/${id}/availability`, 'offline');
      if (boundary === 'age' || boundary === 'timeout') f.advance(f.options.staleAfterMs + 1);
      if (boundary === 'timeout') f.registry.checkOutages();
      const bootId = boundary === 'boot' ? 'boot-b' : boot;
      const uptimeSec = boundary === 'timeout' ? 136 : 105;
      f.receive('system/status', { ...heartbeat(2, bootId), uptimeSec });
      assert.deepEqual(alarms, [], boundary);
      report(uptimeSec * 1000, false, bootId);
      assert.deepEqual(alarms, [false], boundary);
    } finally {
      f.registry.close();
    }
  }
});

test('a late outage check discards old evidence but preserves post-timeout alarm edges', () => {
  const alarms: number[] = [];
  const f = fixture({ onHeatingAlarm: (_id, _name, data) => alarms.push(data.uptimeMs) });
  const report = (uptimeMs: number, alarm: boolean) =>
    f.receive('controllers/heating/status', { bootId: boot, uptimeMs, alarm, notify: true });
  try {
    f.receive('system/status', heartbeat());
    f.advance(34_000);
    report(136_000, true);
    f.advance(2100);
    report(136_100, true);
    report(136_200, false);
    assert.deepEqual(alarms, []);
    f.receive('system/status', { ...heartbeat(2), uptimeSec: 137 });
    assert.deepEqual(alarms, [136_100, 136_200]);
  } finally {
    f.registry.close();
  }
});

test('the deferred alarm buffer keeps the last report of every topic under pressure', () => {
  const ticks: number[] = [];
  const f = fixture({
    onHeatingAlarm: (_id, _name, data) => ticks.push(data.uptimeMs),
    onSecurityAlarm: (_id, _name, data) => ticks.push(Number(data.uptimeMs)),
  });
  try {
    f.receive('controllers/security/status', { ...sockets(), phase: 'alarm', items: [] });
    for (let i = 1; i <= 500; i++)
      f.receive('controllers/heating/status', {
        bootId: boot,
        uptimeMs: 100_000 + i,
        alarm: i % 2 === 1,
        notify: true,
      });
    f.receive('system/status', heartbeat());
    f.receive('system/status', heartbeat(2));
    assert.equal(ticks.length, 384);
    assert.equal(ticks[0], 100_000);
    assert.equal(ticks.at(-1), 100_500);
    assert.equal(new Set(ticks).size, ticks.length);
  } finally {
    f.registry.close();
  }
});

test('delayed heartbeats cannot revive stale reports or release old button presses', () => {
  for (const elapsed of [14_000, 61_000]) {
    const alarms: boolean[] = [];
    const f = fixture({ onHeatingAlarm: (_id, _name, data) => alarms.push(data.alarm) });
    const target = 'fcplcn-test-outlet';
    const press = (sequence: number, uptimeMs: number) =>
      f.receive('controllers/buttons/press', {
        bootId: boot,
        sequence,
        uptimeMs,
        id: 'button-a',
        targetDeviceId: target,
        targetKind: 'sockets',
        targetItemId: 'socket-1',
      });
    try {
      f.receive('system/status', heartbeat());
      if (elapsed > f.options.staleAfterMs) f.registry.setConnection(false);
      f.advance(elapsed);
      f.registry.setConnection(true);
      f.registry.receive(
        `fcplcn/${target}/system/status`,
        JSON.stringify({
          ...heartbeat(1, 'target'),
          deviceId: target,
          uptimeSec: 300,
          buttonCommandVersion: 1,
        }),
      );
      f.registry.receive(
        `fcplcn/${target}/controllers/sockets/status`,
        JSON.stringify({
          ...sockets('target'),
          uptimeMs: 300_100,
        }),
      );
      f.receive('system/status', { ...heartbeat(2), uptimeSec: 110 });
      press(1, 110_100);
      assert.equal(f.publications.length, 0, `delayed by ${elapsed - 10_100} ms`);
      if (elapsed > f.options.staleAfterMs) {
        f.receive('controllers/heating/status', {
          bootId: boot,
          uptimeMs: 110_100,
          alarm: true,
          notify: true,
        });
        assert.deepEqual(alarms, []);
        assert.equal(f.registry.liveBootId(id), undefined);
      }
      f.receive('system/status', { ...heartbeat(3), uptimeSec: 100 + elapsed / 1000 });
      assert.deepEqual(alarms, []);
      press(2, 100_000 + elapsed);
      assert.equal(f.publications.length, 1);
      assert.equal(f.publications[0].topic, `fcplcn/${target}/controllers/sockets/set`);
    } finally {
      f.registry.close();
    }
  }
});

test('an explicitly removed PLC stays hidden until re-enrollment and a fresh heartbeat', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'fcplcn-plc-visibility-'));
  const f = fixture({
    deviceRegistryDataDir: directory,
    labels: { [id]: { name: 'Тестовый PLC', room: '' } },
  });
  let rebooted: ReturnType<typeof fixture> | undefined;
  const unrelatedDevice = 'fcplcn-unrelated';
  try {
    f.live();
    const generation = f.registry.snapshot().devices[0].connectionGeneration!;
    const pending = f.registry.command(id, 'sockets', 'socket-1', true);
    const oldHistory = f.registry.snapshot().commands;
    const oldOutage: DeviceOutage = {
      id: 'old-outage',
      deviceId: id,
      deviceName: 'Тестовый PLC',
      offlineAt: new Date(1000).toISOString(),
      onlineAt: null,
      reason: 'availability',
    };
    f.advance(36_000);
    f.registry.checkOutages();
    assert.equal(f.registry.snapshot().outages!.length, 1);
    f.registry.forgetDevice(id);
    assert.equal((await pending).status, 'unknown');
    f.receive('system/status', heartbeat(2));
    f.receive('controllers/sockets/status', sockets(), true);
    assert.deepEqual(f.registry.snapshot().devices, []);
    assert.deepEqual(f.registry.snapshot().commands, []);
    assert.deepEqual(f.registry.snapshot().outages, []);

    const unrelatedCommand = { ...oldHistory[0], deviceId: unrelatedDevice };
    const unrelatedOutage = { ...oldOutage, id: 'unrelated-outage', deviceId: unrelatedDevice };
    rebooted = fixture({
      ...f.options,
      activity: {
        commands: [...oldHistory, unrelatedCommand],
        outages: [oldOutage, unrelatedOutage],
      },
    });
    assert.equal(rebooted.registry.isDeviceForgotten(id), true);
    assert.deepEqual(rebooted.registry.pendingDeviceCleanups(), [id]);
    assert.deepEqual(rebooted.registry.snapshot().commands, [unrelatedCommand]);
    assert.deepEqual(rebooted.registry.snapshot().outages, [unrelatedOutage]);
    rebooted.receive('system/status', heartbeat(2));
    assert.deepEqual(
      rebooted.registry.snapshot().devices.map(({ id }) => id),
      [unrelatedDevice],
    );

    f.registry.completeDeviceCleanup(id);
    assert.equal(f.registry.isDeviceForgotten(id), true);
    assert.deepEqual(f.registry.pendingDeviceCleanups(), []);
    rebooted.registry.close();
    rebooted = fixture(f.options);
    assert.equal(rebooted.registry.isDeviceForgotten(id), true);
    assert.deepEqual(rebooted.registry.pendingDeviceCleanups(), []);
    f.registry.permitDevice(id);
    f.registry.receive(`fcplcn/${id}/availability`, 'online');
    f.receive('controllers/sockets/status', sockets());
    f.receive('system/status', heartbeat(3), true);
    f.receive('system/status', { ...heartbeat(3), schemaVersion: 2 });
    assert.deepEqual(f.registry.snapshot().devices, []);
    f.receive('system/status', heartbeat(3));
    assert.equal(f.registry.snapshot().devices[0].online, true);
    assert.equal(f.registry.snapshot().devices[0].name, 'Тестовый PLC');
    assert.ok(f.registry.snapshot().devices[0].connectionGeneration! > generation);
    assert.equal(f.registry.snapshot().devices[0].controllers.sockets, undefined);
  } finally {
    f.registry.close();
    rebooted?.registry.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test('malformed, oversized, foreign and poison JSON do not discover a PLC', () => {
  const f = fixture();
  try {
    for (const value of [
      '{',
      '[]',
      'null',
      JSON.stringify({ ...heartbeat(), product: 'Other' }),
      JSON.stringify({ ...heartbeat(), sequence: -1 }),
      '{"__proto__":{"online":true}}',
      'x'.repeat(65_537),
    ])
      f.registry.receive(`fcplcn/${id}/system/status`, value);
    f.registry.receive('fcplcn/__proto__/availability', 'online');
    f.registry.receive(`fcplcn/${id}/system/status/extra`, JSON.stringify(heartbeat()));
    assert.equal(f.registry.snapshot().devices.length, 0);
    assert.equal(({} as { online?: boolean }).online, undefined);
  } finally {
    f.registry.close();
  }
});

test('hourly history observes only live meteo packets from the current online PLC boot', () => {
  const collected: string[] = [];
  const f = fixture({ onMeteo: (deviceId) => collected.push(deviceId) });
  const meteo = { enabled: true, bootId: boot, uptimeMs: 100_000, items: [] };
  try {
    f.receive('system/status', heartbeat(), true);
    f.receive('controllers/meteo/status', meteo);
    f.receive('system/status', heartbeat(2));
    f.receive('controllers/meteo/status', meteo, true);
    f.receive('controllers/meteo/status', { ...meteo, bootId: 'other-boot' });
    f.receive('controllers/meteo/status', { ...meteo, enabled: false });
    assert.deepEqual(collected, []);
    f.receive('controllers/meteo/status', { ...meteo, uptimeMs: 100_001 });
    assert.deepEqual(collected, [id]);
  } finally {
    f.registry.close();
  }
});

test('runtime observes live outputs only after matching the heartbeat, never retained packets or polls', () => {
  const observed: number[] = [];
  const f = fixture({ onOutput: (_id, generation) => observed.push(generation) });
  const topic = 'controllers/sockets/status';
  try {
    f.receive(topic, sockets(), true);
    f.receive('system/status', heartbeat(), true);
    f.receive(topic, sockets());
    assert.deepEqual(observed, []);
    f.receive('system/status', heartbeat(2));
    f.registry.snapshot();
    f.receive(topic, sockets(), true);
    f.receive(topic, sockets('unconfirmed'));
    assert.equal(observed.length, 1);
    f.registry.setConnection(false);
    f.registry.setConnection(true);
    f.receive('system/status', heartbeat(3));
    f.receive(topic, sockets());
    assert.equal(observed.length, 1, 'An unconfirmed boot cannot remove the duplicate barrier');
    f.receive(topic, { ...sockets(), uptimeMs: 100_001 });
    assert.equal(observed.length, 2);
    assert.notEqual(observed[0], observed[1]);
  } finally {
    f.registry.close();
  }
});

test('thermostat history observes current live relay reports without coalescing changes', () => {
  const observed: unknown[] = [];
  const f = fixture({
    onThermostats: (device) => observed.push(device.controllers.thermostats?.data.items),
  });
  const topic = 'controllers/thermostats/status';
  const heating = {
    id: 'floor',
    name: 'Тёплый пол',
    actual: true,
    minOnSeconds: 0,
    minOffSeconds: 180,
  };
  const idle = { ...heating, actual: false };
  const report = { enabled: true, bootId: boot, uptimeMs: 100_000, commandSequence: 0 };
  try {
    f.receive(topic, { ...report, items: [idle] }, true);
    f.receive('system/status', heartbeat(), true);
    assert.deepEqual(observed, []);

    f.receive(topic, { ...report, items: [heating] });
    assert.deepEqual(observed, []);
    f.receive('system/status', heartbeat(2));
    f.advance(100);
    f.receive(topic, { ...report, uptimeMs: 100_100, items: [idle] });
    f.receive(topic, { ...report, uptimeMs: 100_200, items: [heating] }, true);
    assert.deepEqual(observed, [[heating], [idle]]);
    const snapshot = projectPublicDevice(f.registry.snapshot().devices[0]);
    assert.deepEqual(snapshot.controllers.thermostats?.data.items, [idle]);
  } finally {
    f.registry.close();
  }
});

test('a live leak received before the first heartbeat is reported once the boot is confirmed', () => {
  const observed: unknown[] = [];
  const f = fixture({ onLeaks: (deviceId, _name, data) => observed.push([deviceId, data.items]) });
  const topic = 'controllers/leaks/status';
  const items = [
    {
      id: 'sink',
      name: 'Мойка',
      relayId: 'rly-0/1',
      latched: true,
      available: true,
      valveOpen: false,
      error: null,
      sensors: [{ id: 'floor', name: 'Под мойкой', inputId: 'in-0/1', contact: 'no', wet: true }],
    },
  ];
  const report = { enabled: true, bootId: boot, uptimeMs: 100_000, items };
  try {
    f.receive(topic, report, true);
    f.receive('system/status', heartbeat(), true);
    assert.deepEqual(observed, []);
    f.receive(topic, report);
    assert.deepEqual(observed, []);
    f.receive('system/status', heartbeat(2));
    f.receive('system/status', heartbeat(3));
    assert.deepEqual(observed, [[id, items]]);
  } finally {
    f.registry.close();
  }
});

test('the leak protection roster survives a hub restart without retained broker telemetry', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'fcplcn-leak-plcs-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const options = { deviceRegistryDataDir: directory };
  const report = {
    enabled: true,
    bootId: boot,
    uptimeMs: 100_000,
    items: [
      {
        id: 'sink',
        name: 'Мойка',
        relayId: 'rly-0/1',
        latched: false,
        available: true,
        valveOpen: false,
        error: null,
        sensors: [{ id: 'floor', name: 'Пол', inputId: 'in-0/1', contact: 'no', wet: false }],
      },
    ],
  };
  const topic = 'controllers/leaks/status';
  const original = fixture(options);
  original.receive('system/status', heartbeat());
  original.receive(topic, report);
  assert.deepEqual(original.registry.snapshot().unconfirmedLeakPlcs, []);
  original.registry.close();

  const restarted = fixture(options);
  const [unconfirmed] = restarted.registry.snapshot().devices;
  assert.equal(unconfirmed.id, id);
  assert.equal(unconfirmed.online, false);
  assert.equal(unconfirmed.controllers.leaks, undefined);
  assert.deepEqual(restarted.registry.snapshot().unconfirmedLeakPlcs, [id]);
  restarted.receive('system/status', heartbeat());
  restarted.receive(topic, { ...report, enabled: false, items: [] }, true);
  assert.deepEqual(restarted.registry.snapshot().unconfirmedLeakPlcs, [id]);
  restarted.receive(topic, { ...report, enabled: false, items: [], error: 'Ошибка настроек' });
  assert.deepEqual(restarted.registry.snapshot().unconfirmedLeakPlcs, [id]);
  restarted.receive(topic, { ...report, uptimeMs: 100_001, enabled: false, items: [] });
  assert.deepEqual(restarted.registry.snapshot().unconfirmedLeakPlcs, []);
  restarted.registry.close();

  const inactive = fixture(options);
  assert.deepEqual(inactive.registry.snapshot().unconfirmedLeakPlcs, []);
  inactive.registry.close();
});

test('boiler alarms use live status from the current PLC boot and honor the notification setting', () => {
  const observed: unknown[] = [];
  const f = fixture({
    onHeatingAlarm: (deviceId, _name, data) =>
      observed.push([deviceId, data.alarm && data.notify, data.protection]),
  });
  const topic = 'controllers/heating/status';
  const protection = {
    targetC: 65,
    thresholdC: 55,
    recovered: false,
    restartEnabled: true,
    restartOutcome: 'pulsing',
  };
  const alarm = { bootId: boot, uptimeMs: 100_000, alarm: true, notify: true, protection };
  try {
    f.receive(topic, alarm, true);
    f.receive('system/status', heartbeat(), true);
    f.receive(topic, alarm);
    assert.deepEqual(observed, []);
    f.receive('system/status', heartbeat(2));
    f.receive(topic, { ...alarm, uptimeMs: 99_999, alarm: false });
    f.receive(topic, { ...alarm, bootId: 'other-boot', alarm: false });
    f.receive(topic, {
      ...alarm,
      uptimeMs: 100_001,
      notify: false,
      protection: { ...protection, restartOutcome: 'invalid' },
    });
    assert.deepEqual(observed, [
      [id, true, protection],
      [id, false, undefined],
    ]);
  } finally {
    f.registry.close();
  }
});

test('power phase alerts accept only validated live observations of the current PLC boot', () => {
  const observed: unknown[] = [];
  const f = fixture({
    onPowerAlarm: (_id, _name, data) => observed.push(data.items[0].phaseAlarms),
  });
  const route = 'controllers/power/status';
  const item = {
    id: 'line',
    name: 'Ввод',
    notify: true,
    phaseCount: 3,
    inputIds: ['in-0/1', 'in-0/2', 'in-0/3'],
    phasePresent: [false, true, true],
    phaseAlarms: [true, false, false],
  };
  const status = { bootId: boot, uptimeMs: 100_000, enabled: true, items: [item] };
  try {
    f.receive('system/status', heartbeat());
    f.receive(route, status, true);
    f.receive(route, { ...status, items: [{ ...item, phaseAlarms: [true] }] });
    f.receive(route, { ...status, bootId: 'incorrect' });
    assert.deepEqual(observed, []);
    f.receive(route, status);
    assert.deepEqual(observed, [[true, false, false]]);
    f.receive(route, { ...status, uptimeMs: 99_999 });
    assert.equal(observed.length, 1);
  } finally {
    f.registry.close();
  }
});

test('power and heating project only confirmed public observations without Telegram', () => {
  const powerReports: string[] = [];
  const archive: { alarm: boolean; boilerActual: boolean | null | undefined; at?: string }[] = [];
  const f = fixture({
    onPowerAlarm: (_id, _name, _data, at) => powerReports.push(at),
    onHeating: (device, alarm) =>
      archive.push({
        alarm,
        boilerActual: device.monitoring?.heating?.boilerActual,
        at: device.heatingReceivedAt,
      }),
  });
  const powerTopic = 'controllers/power/status';
  const heatingTopic = 'controllers/heating/status';
  const power = {
    bootId: boot,
    uptimeMs: 100_000,
    enabled: true,
    items: [
      {
        id: 'mains',
        name: 'Питание котла',
        notify: false,
        phaseCount: 3,
        inputIds: ['in-0/1', 'in-0/2', 'in-0/3'],
        phasePresent: [true, false, null],
        phaseAlarms: [false, true, null],
      },
    ],
  };
  const oldHeating = { bootId: boot, uptimeMs: 100_000, alarm: false, notify: false };
  const heating = {
    ...oldHeating,
    uptimeMs: 100_001,
    alarm: true,
    enabled: true,
    boilerAssigned: true,
    pumpAssigned: true,
    boilerActual: true,
    pumpActual: false,
    supplyTemperatureC: 52.75,
    returnTemperatureC: 42.5,
    pumpSupplyTemperatureC: 33.25,
    pumpReturnTemperatureC: 28.5,
    floorTemperatures: [
      { id: 'kitchen', name: 'Кухня', temperatureC: 26.5, meteoId: 'private-floor-probe' },
      { id: 'hall', name: 'Прихожая', temperatureC: null },
    ],
    restartRelayId: 'private',
  };
  const get = () => projectPublicDevice(f.registry.snapshot().devices[0]);
  try {
    f.live();
    f.receive(powerTopic, power, true);
    f.receive(heatingTopic, oldHeating);
    assert.equal(get().monitoring, undefined, 'Legacy alarms and retained readings show no tiles');

    f.receive(powerTopic, power);
    f.receive(heatingTopic, heating);
    assert.deepEqual(powerReports, [new Date(1000).toISOString()]);
    assert.deepEqual(archive, [
      { alarm: true, boilerActual: true, at: new Date(1000).toISOString() },
    ]);
    const view = get();
    assert.deepEqual(view.monitoring, {
      power: {
        fresh: true,
        enabled: true,
        items: [{ id: 'mains', name: 'Питание котла', phasePresent: [true, false, null] }],
      },
      heating: {
        fresh: true,
        enabled: true,
        boilerAssigned: true,
        pumpAssigned: true,
        boilerActual: true,
        pumpActual: false,
        supplyTemperatureC: 52.75,
        returnTemperatureC: 42.5,
        pumpSupplyTemperatureC: 33.25,
        pumpReturnTemperatureC: 28.5,
        floorTemperatures: [
          { id: 'kitchen', name: 'Кухня', temperatureC: 26.5 },
          { id: 'hall', name: 'Прихожая', temperatureC: null },
        ],
      },
    });
    assert.equal(JSON.stringify(view.monitoring).includes('inputIds'), false);
    assert.equal(JSON.stringify(view.monitoring).includes('private'), false);
    assert.equal(JSON.stringify(view.monitoring).includes('notify'), false);

    f.receive(heatingTopic, { ...heating, boilerActual: false });
    assert.equal(
      get().monitoring?.heating?.boilerActual,
      true,
      'Duplicates cannot undo the last sample',
    );
    f.receive(powerTopic, { ...power, uptimeMs: 100_002, enabled: false });
    assert.deepEqual(get().monitoring?.power?.items[0].phasePresent, [null, null, null]);
    f.receive(powerTopic, { ...power, uptimeMs: 100_003 });

    f.advance(36_000);
    f.receive('system/status', { ...heartbeat(2), uptimeSec: 136 });
    assert.equal(get().online, true);
    assert.equal(get().monitoring?.heating?.fresh, false);
    assert.equal(get().monitoring?.heating?.boilerActual, null);
    assert.equal(get().monitoring?.heating?.supplyTemperatureC, null);
    assert.equal(get().monitoring?.heating?.returnTemperatureC, null);
    assert.equal(get().monitoring?.heating?.pumpSupplyTemperatureC, null);
    assert.equal(get().monitoring?.heating?.pumpReturnTemperatureC, null);
    assert.deepEqual(get().monitoring?.heating?.floorTemperatures, [
      { id: 'kitchen', name: 'Кухня', temperatureC: null },
      { id: 'hall', name: 'Прихожая', temperatureC: null },
    ]);
    assert.deepEqual(get().monitoring?.power?.items[0].phasePresent, [null, null, null]);

    f.receive('system/status', heartbeat(1, 'boot-new'));
    f.receive(heatingTopic, { ...heating, uptimeMs: 136_000 });
    assert.equal(
      get().monitoring?.heating?.fresh,
      false,
      'An observation from a retired boot stays stale',
    );
    f.receive(heatingTopic, {
      ...heating,
      bootId: 'boot-new',
      pumpActual: true,
      supplyTemperatureC: 'invalid',
    });
    assert.equal(get().monitoring?.heating?.pumpActual, true);
    assert.equal(get().monitoring?.heating?.supplyTemperatureC, null);
    assert.equal(get().monitoring?.heating?.returnTemperatureC, 42.5);
    f.registry.receive(`fcplcn/${id}/availability`, 'offline');
    assert.equal(get().monitoring?.heating?.pumpActual, null);
    assert.equal(get().monitoring?.heating?.boilerAssigned, true);
  } finally {
    f.registry.close();
  }
});

test('security alarm observations require a live current boot and report a fresh all-clear', () => {
  const observed: unknown[] = [];
  const f = fixture({
    labels: { [id]: { name: 'Гараж', room: '' } },
    onSecurityAlarm: (deviceId, deviceName, data) =>
      observed.push([deviceId, deviceName, data.phase]),
  });
  const topic = 'controllers/security/status';
  const alarm = {
    enabled: true,
    armed: true,
    triggered: true,
    phase: 'alarm',
    commandSequence: 4,
    bootId: boot,
    uptimeMs: 100_000,
    items: [],
  };
  try {
    f.receive('system/status', heartbeat(), true);
    f.receive(topic, alarm, true);
    assert.deepEqual(observed, []);

    f.receive(topic, alarm);
    assert.deepEqual(observed, []);
    f.receive('system/status', heartbeat(2));
    f.receive(topic, alarm, true);
    assert.deepEqual(observed, [[id, 'Гараж', 'alarm']]);

    f.receive(topic, {
      ...alarm,
      armed: false,
      triggered: false,
      phase: 'disarmed',
      uptimeMs: 100_001,
    });
    f.receive('system/status', heartbeat(1, 'boot-b'));
    f.receive(topic, alarm);
    assert.deepEqual(observed, [
      [id, 'Гараж', 'alarm'],
      [id, 'Гараж', 'disarmed'],
    ]);
  } finally {
    f.registry.close();
  }
});

test('registry bounds the number of discovered devices', () => {
  const f = fixture();
  try {
    for (let index = 0; index < 300; index++)
      f.registry.receive(`fcplcn/fcplcn-test-${index}/availability`, 'online', true);
    assert.equal(f.registry.snapshot().devices.length, 256);
  } finally {
    f.registry.close();
  }
});

test('duplicate and out-of-order heartbeats do not extend freshness', async () => {
  const f = fixture();
  try {
    f.live();
    f.advance(34_000);
    f.receive('system/status', heartbeat());
    f.advance(2000);
    assert.equal(f.registry.snapshot().devices[0].online, false);
    f.receive('system/status', { ...heartbeat(2), uptimeSec: 99 });
    assert.equal(f.registry.snapshot().devices[0].online, false);
    await assert.rejects(f.registry.command(id, 'sockets', 'socket-1', true), /свежих/);
    assert.equal(f.publications.length, 0);
  } finally {
    f.registry.close();
  }
});

test('heartbeat expiry fences commands awaiting their journal even on the same boot', async (t) => {
  for (const poll of [true, false]) {
    await t.test(poll ? 'outage timer' : 'heartbeat arrives before the timer', async () => {
      const gate = deferred();
      const f = fixture({
        staleAfterMs: 45000,
        commandTimeoutMs: 8000,
        activity: { commandStarted: () => gate.promise },
      });
      try {
        f.live();
        const generation = f.registry.snapshot().devices[0].connectionGeneration!;
        f.advance(43000);
        const pending = f.registry.command(id, 'sockets', 'socket-1', true);
        await Promise.resolve();
        f.advance(3000);
        if (poll) {
          f.registry.checkOutages();
          f.registry.checkOutages();
          assert.equal(f.registry.snapshot().devices[0].status, 'stale');
        }
        f.advance(1000);
        f.receive('system/status', { ...heartbeat(2), uptimeSec: 147 });
        f.receive('controllers/sockets/status', { ...sockets(), uptimeMs: 147000 });
        gate.resolve();
        await new Promise((resolve) => setImmediate(resolve));
        assert.deepEqual(f.publications, []);
        const device = f.registry.snapshot().devices[0];
        assert.equal(device.online, true);
        assert.equal(device.connectionGeneration, generation + 1);
        assert.equal((await pending).status, 'rejected');
      } finally {
        gate.resolve();
        f.registry.close();
      }
    });
  }
});

test('heartbeat expiry finishes already published work as unknown before a late ACK', async () => {
  const f = fixture({ commandTimeoutMs: 8000 });
  try {
    f.live();
    f.advance(33000);
    const pending = f.registry.command(id, 'sockets', 'socket-1', true);
    f.advance(3000);
    f.registry.checkOutages();
    f.receive('system/status', { ...heartbeat(2), uptimeSec: 136 });
    f.receive('controllers/sockets/ack', { ...f.publications[0].payload, ok: true, applied: true });
    assert.equal(f.registry.snapshot().commands[0].status, 'unknown');
    assert.equal((await pending).status, 'unknown');
  } finally {
    f.registry.close();
  }
});

test('outages record heartbeat expiry and reconnect only on a fresh validated PLC heartbeat', () => {
  const updates: DeviceOutage[] = [];
  const f = fixture({ activity: { outageChanged: (row) => updates.push(row) } });
  const presence = (state: string, retained = false) =>
    f.registry.receive(`fcplcn/${id}/availability`, state, retained);
  try {
    presence('offline', true);
    assert.equal(updates.length, 0);
    f.live();
    f.advance(35_001);
    f.registry.checkOutages();
    f.registry.checkOutages();
    const [timeout] = updates;
    assert.equal(updates.length, 1);
    assert.equal(timeout.reason, 'timeout');
    assert.equal(timeout.offlineAt, new Date(36_001).toISOString());
    assert.equal(timeout.onlineAt, null);

    f.advance(2000);
    presence('online');
    f.receive('system/status', heartbeat(2), true);
    f.receive('system/status', heartbeat());
    assert.equal(updates.length, 1);
    f.receive('system/status', heartbeat(2));
    assert.equal(updates.length, 1, 'a newer sequence with a stale uptime cannot end an outage');
    f.receive('system/status', { ...heartbeat(3), uptimeSec: 137 });
    assert.deepEqual(updates[1], { ...timeout, onlineAt: new Date(38_001).toISOString() });
    presence('offline');
    presence('offline');
    assert.equal(updates.length, 3);
    assert.equal(updates[2].reason, 'availability');
    assert.equal(updates[2].onlineAt, null);
    assert.notEqual(updates[2].id, timeout.id);
    f.advance(1000);
    f.receive('system/status', { ...heartbeat(4), uptimeSec: 138 });
    assert.deepEqual(updates[3], { ...updates[2], onlineAt: new Date(39_001).toISOString() });

    f.registry.setConnection(false);
    f.advance(35_001);
    f.registry.checkOutages();
    f.registry.setConnection(true);
    f.registry.checkOutages();
    assert.equal(updates.length, 4, 'broker reconnect must never create or recover an outage');
    assert.deepEqual(f.registry.snapshot().outages, [updates[3], updates[1]]);
  } finally {
    f.registry.close();
  }
});

test('activity expires while idle and keeps outages until seven days after recovery', () => {
  const week = 7 * 24 * 60 * 60 * 1000;
  const at = new Date(1000).toISOString();
  const open: DeviceOutage = {
    id: 'ongoing',
    deviceId: id,
    deviceName: 'Котельная',
    offlineAt: at,
    onlineAt: null,
    reason: 'timeout',
  };
  const f = fixture({
    activity: {
      commands: [
        {
          id: 'expired',
          deviceId: id,
          controller: 'lights',
          itemId: 'light',
          value: true,
          sequence: 1,
          status: 'applied',
          createdAt: at,
          completedAt: at,
          error: null,
        },
      ],
      outages: [open, { ...open, id: 'closed', onlineAt: at }],
    },
  });
  try {
    f.advance(week - 1);
    assert.equal(f.registry.snapshot().commands.length, 1);
    assert.equal(f.registry.snapshot().outages?.length, 2);
    f.advance(1);
    assert.deepEqual(f.registry.snapshot().commands, []);
    assert.deepEqual(f.registry.snapshot().outages, [open]);
    f.live();
    assert.deepEqual(f.registry.snapshot().outages, [
      { ...open, onlineAt: new Date(1000 + week).toISOString() },
    ]);
    f.advance(week);
    assert.deepEqual(f.registry.snapshot().outages, []);
  } finally {
    f.registry.close();
  }
});

test('a persisted outage resumes through hub restart and records recovery under the same id', () => {
  const stored: DeviceOutage = {
    id: 'existing-outage',
    deviceId: id,
    deviceName: 'Тестовый PLC',
    offlineAt: new Date(500).toISOString(),
    onlineAt: null,
    reason: 'availability',
  };
  const updates: DeviceOutage[] = [];
  const f = fixture({ activity: { outages: [stored], outageChanged: (row) => updates.push(row) } });
  try {
    f.registry.receive(`fcplcn/${id}/availability`, 'offline');
    f.receive('system/status', heartbeat(), true);
    assert.equal(updates.length, 0);
    assert.deepEqual(f.registry.snapshot().outages, [stored]);
    f.advance(1000);
    f.receive('system/status', heartbeat(2));
    assert.deepEqual(updates, [{ ...stored, onlineAt: new Date(2000).toISOString() }]);
    assert.deepEqual(f.registry.snapshot().outages, updates);
  } finally {
    f.registry.close();
  }
});

test('journal records actor before dispatch and records only acknowledged PLC results', async () => {
  const actor: ActivityActor = { source: 'telegram', name: 'Оператор', id: 'actor-1' };
  const commands: CommandView[] = [];
  const start = deferred();
  const finish = deferred();
  const finishing = deferred();
  const f = fixture({
    commandTimeoutMs: 10_000,
    activity: {
      context: () => ({ actor, sceneRunId: 'run-1' }),
      async commandStarted(command) {
        commands.push(command);
        await start.promise;
      },
      async commandFinished(command) {
        commands.push(command);
        finishing.resolve();
        await finish.promise;
      },
    },
  });
  try {
    f.live();
    const result = f.registry.command(id, 'sockets', 'socket-1', true);
    await assert.rejects(f.registry.command(id, 'sockets', 'socket-1', false), /Предыдущая/);
    assert.equal(f.publications.length, 0);
    assert.deepEqual(commands[0].actor, actor);
    assert.equal(commands[0].deviceName, id);
    assert.equal(commands[0].sceneRunId, 'run-1');
    assert.equal(commands[0].completedAt, null);
    const ack = { ok: true, bootId: boot, sequence: 8, id: 'socket-1', value: true };
    f.receive('controllers/sockets/ack', ack);
    assert.equal(f.registry.snapshot().commands[0].status, 'pending');
    start.resolve();
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(f.publications.length, 1);
    f.advance(12);
    f.receive('controllers/sockets/ack', ack);
    await finishing.promise;
    assert.deepEqual(commands[1], {
      ...commands[0],
      status: 'applied',
      completedAt: new Date(1012).toISOString(),
    });
    finish.resolve();
    assert.deepEqual(await result, commands[1]);
  } finally {
    start.resolve();
    finish.resolve();
    f.registry.close();
    await f.registry.flushActivity();
  }
});

test('the original command deadline and cancellation survive journal admission', async (t) => {
  for (const step of ['cancel', 'expire', 'sent']) {
    await t.test(step, async () => {
      const start = deferred();
      const abort = new AbortController();
      const f = fixture({ activity: { commandStarted: () => start.promise } });
      try {
        f.live();
        const command = f.registry.command(
          id,
          'sockets',
          'socket-1',
          true,
          1000,
          undefined,
          undefined,
          undefined,
          { deadline: 1600, signal: abort.signal },
        );
        await Promise.resolve();
        if (step === 'cancel') {
          abort.abort();
          assert.equal(f.registry.snapshot().commands[0].status, 'rejected');
        }
        f.advance(step === 'expire' ? 600 : 100);
        start.resolve();
        await new Promise((resolve) => setImmediate(resolve));
        if (step === 'sent') {
          const { payload } = f.publications[0];
          assert.equal(payload.expiresAtUptimeMs, 100600);
          abort.abort();
          f.receive('controllers/sockets/ack', { ...payload, ok: true });
          assert.equal((await command).status, 'applied');
        } else {
          assert.deepEqual(f.publications, []);
          assert.equal((await command).status, 'rejected');
        }
      } finally {
        start.resolve();
        f.registry.close();
      }
    });
  }
});

test('waiting on the journal cannot publish a command across broker reconnection', async () => {
  const events: string[] = [];
  const start = deferred();
  const f = fixture({
    activity: {
      async commandStarted() {
        await start.promise;
        events.push('start');
      },
      async commandFinished(command) {
        events.push(command.status);
      },
    },
  });
  try {
    f.live();
    const result = f.registry.command(id, 'sockets', 'socket-1', true);
    f.registry.setConnection(false);
    f.registry.setConnection(true);
    f.receive('system/status', heartbeat(2));
    f.receive('controllers/sockets/status', sockets());
    assert.equal((await result).status, 'rejected');
    assert.deepEqual(events, []);
    start.resolve();
    await f.registry.flushActivity();
    assert.deepEqual(events, ['start', 'rejected']);
    assert.equal(f.publications.length, 0);
  } finally {
    start.resolve();
    f.registry.close();
    await f.registry.flushActivity();
  }
});

test('command sequences start above both firmware counters and ACKs match every field', async () => {
  const f = fixture();
  try {
    f.live();
    const result = f.registry.command(id, 'sockets', 'socket-1', true);
    const packet = f.publications[0].payload;
    assert.equal(packet.sequence, 8);
    assert.equal(packet.bootId, boot);
    assert.equal(packet.baseRevision, 3);
    assert.equal(packet.expiresAtUptimeMs, 104_000);
    assert.equal(
      f.registry.snapshot().devices[0].controllers.sockets!.data.items instanceof Array,
      true,
    );
    assert.equal(
      (
        f.registry.snapshot().devices[0].controllers.sockets!.data.items as Record<
          string,
          unknown
        >[]
      )[0].actual,
      false,
      'SET cannot optimistically invent output state',
    );
    await assert.rejects(f.registry.command(id, 'sockets', 'socket-1', false), /Предыдущая/);
    const ack = { ok: true, bootId: boot, sequence: 8, id: 'socket-1', value: true };
    for (const wrong of [
      { ...ack, bootId: 'old-boot' },
      { ...ack, sequence: 9 },
      { ...ack, id: 'other' },
      { ...ack, value: false },
    ])
      f.receive('controllers/sockets/ack', wrong);
    f.receive('controllers/sockets/ack', ack, true);
    assert.equal(f.registry.snapshot().commands[0].status, 'pending');
    f.receive('controllers/sockets/ack', ack);
    assert.equal((await result).status, 'applied');
    assert.equal(
      (
        f.registry.snapshot().devices[0].controllers.sockets!.data.items as Record<
          string,
          unknown
        >[]
      )[0].actual,
      false,
    );
    const next = f.registry.command(id, 'sockets', 'socket-1', false);
    assert.equal(f.publications[1].payload.sequence, 9);
    f.receive('controllers/sockets/ack', {
      ...ack,
      sequence: 9,
      value: false,
      ok: false,
      error: 'Реле недоступно',
    });
    assert.equal((await next).status, 'rejected');
  } finally {
    f.registry.close();
  }
});

test('a scene journal failure cancels a queued SET and keeps the accepted house mode', async (t) => {
  const gate = deferred();
  const f = fixture({
    activity: {
      async commandStarted(command) {
        if (command.controller === 'sockets') await gate.promise;
      },
    },
  });
  f.live();
  f.receive('controllers/security/status', {
    ...sockets(),
    armed: false,
    readyToArm: true,
    triggered: false,
  });
  const engine: HubEngine = {
    async start() {},
    async stop() {
      f.registry.close();
    },
    rename() {},
    snapshot: () => f.registry.snapshot(),
    sendSecurityLease: (device, input) => f.registry.sendSecurityLease(device, input),
    command: (device, kind, item, value, timeout, fence, target, guard) =>
      f.registry.command(device, kind, item, value, timeout, fence, undefined, target, guard),
  };
  const store = new SceneStore({});
  const scenes = new Scenes(engine, {}, store);
  const house = new HouseSecurity(engine, scenes);
  t.after(async () => {
    gate.resolve();
    house.stop();
    await scenes.stop();
    await engine.stop();
  });
  scenes.update('away', 1, [
    { id: 'power', deviceId: id, controller: 'sockets', itemId: 'socket-1', value: true },
  ]);
  t.mock.method(store, 'persistRun', async () => {
    throw new Error('Journal unavailable');
  });
  scenes.run('away');
  await new Promise((resolve) => setImmediate(resolve));
  const armed = f.publications.find(({ topic }) => topic.endsWith('/security/set'));
  assert.ok(armed);
  const socket = () =>
    f.registry.snapshot().commands.find(({ controller }) => controller === 'sockets');
  assert.equal(socket()?.status, 'pending');
  f.receive('controllers/security/ack', { ...armed.payload, ok: true });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(scenes.snapshot().runs[0].status, 'interrupted');
  assert.equal(house.snapshot().desiredArmed, true);
  gate.resolve();
  await new Promise((resolve) => setImmediate(resolve));
  assert.ok(!f.publications.some(({ topic }) => topic.endsWith('/sockets/set')));
  assert.equal(socket()?.status, 'rejected');
});

test('switch commands reject stale UI targets and a revision changed during journal writes', async () => {
  const started = deferred();
  const f = fixture({ activity: { commandStarted: () => started.promise } });
  try {
    f.live();
    await assert.rejects(
      f.registry.command(id, 'sockets', 'socket-1', true, undefined, undefined, undefined, {
        bootId: boot,
        baseRevision: 2,
      }),
      /Привязка канала изменилась/,
    );
    await assert.rejects(
      f.registry.command(id, 'sockets', 'socket-1', true, undefined, undefined, undefined, {
        bootId: 'old-boot',
        baseRevision: 3,
      }),
      /Привязка канала изменилась/,
    );
    const pending = f.registry.command(id, 'sockets', 'socket-1', true);
    f.receive('controllers/sockets/status', { ...sockets(), revision: 4, uptimeMs: 100_001 });
    started.resolve();
    assert.match((await pending).error ?? '', /Привязка канала изменилась/);
    assert.equal(f.publications.length, 0);
  } finally {
    started.resolve();
    f.registry.close();
  }
});

test('a hub restart invalidates a pending disarm selection even when the PLC stays powered', async () => {
  const observe = (hub: ReturnType<typeof fixture>, sequence: number) => {
    hub.receive('system/status', heartbeat(sequence));
    hub.receive('controllers/security/status', {
      ...sockets(),
      commandRevisionVersion: 1,
      armed: true,
      triggered: true,
      items: [],
    });
    const plc = projectPublicDevice(hub.registry.snapshot().devices[0]);
    return {
      bootId: plc.bootId!,
      baseRevision: 3,
      connectionGeneration: plc.connectionGeneration!,
    };
  };
  const first = fixture({ knownPlcIds: [id] });
  const selected = observe(first, 1);
  first.registry.close();

  const second = fixture({ knownPlcIds: [id] });
  try {
    const current = observe(second, 2);
    const fence = await second.registry.sendSecurityLease(id, {
      hubEpoch: 'hub-2',
      modeRevision: 0,
      touchArmed: false,
      busy: true,
    });
    second.publications.shift();
    const disarm = (target: typeof selected) =>
      second.registry.command(id, 'security', 'alarm', false, undefined, fence, undefined, target);
    await assert.rejects(disarm(selected), /Привязка канала изменилась/);
    assert.equal(second.publications.length, 0);
    assert.ok(
      Number.isSafeInteger(current.connectionGeneration) && current.connectionGeneration > 0,
    );
    const pending = disarm(current);
    const { payload } = second.publications[0];
    assert.equal(payload.sequence, 8);
    assert.equal('connectionGeneration' in payload, false);
    second.receive('controllers/security/ack', { ...payload, ok: true });
    assert.equal((await pending).status, 'applied');
  } finally {
    second.registry.close();
  }
});

/** @brief Exercise a targeted security command and a whole-house command on the same PLC. */
async function checkSecurityCommandRevision(supported: boolean) {
  const started = deferred();
  const f = fixture({ activity: { commandStarted: () => started.promise } });
  try {
    const topic = 'controllers/security/status';
    const alarm = {
      ...sockets(),
      armed: true,
      triggered: true,
      items: [],
      ...(supported && { commandRevisionVersion: 1 }),
    };
    f.receive('system/status', heartbeat());
    f.receive(topic, alarm);
    const plc = projectPublicDevice(f.registry.snapshot().devices[0]);
    assert.equal(plc.controllers.security!.data.commandRevisionVersion, 1);
    const target = {
      bootId: boot,
      baseRevision: 3,
      connectionGeneration: plc.connectionGeneration!,
    };
    const fence = await f.registry.sendSecurityLease(id, {
      hubEpoch: 'hub-1',
      modeRevision: 0,
      touchArmed: false,
      busy: true,
    });
    assert.equal(f.publications.shift()!.topic, `fcplcn/${id}/controllers/security/hub`);
    const command = () =>
      f.registry.command(id, 'security', 'alarm', false, undefined, fence, undefined, target);
    target.connectionGeneration++;
    await assert.rejects(command(), /Привязка канала изменилась/);
    target.connectionGeneration--;
    const pending = command();
    f.receive(topic, { ...alarm, revision: 4, uptimeMs: 100_001 });
    started.resolve();
    assert.equal((await pending).status, 'rejected');
    assert.equal(f.publications.length, 0);
    target.baseRevision = 4;
    const changed = command();
    f.receive(topic, {
      ...alarm,
      revision: 4,
      uptimeMs: 100_002,
      commandRevisionVersion: supported ? undefined : 1,
    });
    assert.equal((await changed).status, 'rejected');
    assert.equal(f.publications.length, 0);
    f.receive(topic, { ...alarm, revision: 4, uptimeMs: 100_003 });
    const current = command();
    await new Promise<void>((resolve) => setImmediate(resolve));
    const { payload } = f.publications.shift()!;
    assert.equal(payload.bootId, boot);
    assert.equal(payload.leaseSequence, fence.leaseSequence);
    assert.equal(payload.modeRevision, fence.modeRevision);
    assert.equal(payload.hubEpoch, fence.hubEpoch);
    if (supported) assert.equal(payload.baseRevision, 4);
    else assert.equal('baseRevision' in payload, false);
    assert.equal('connectionGeneration' in payload, false);
    f.receive('controllers/security/ack', { ...payload, ok: true });
    assert.equal((await current).status, 'applied');

    const house = f.registry.command(id, 'security', 'alarm', false, undefined, fence);
    await new Promise<void>((resolve) => setImmediate(resolve));
    const packet = f.publications.shift()!.payload;
    assert.equal('baseRevision' in packet, false);
    assert.equal(packet.leaseSequence, fence.leaseSequence);
    f.receive('controllers/security/ack', { ...packet, ok: true });
    assert.equal((await house).status, 'applied');
  } finally {
    started.resolve();
    f.registry.close();
  }
}

test('manual guard binding survives the journal wait on legacy firmware without changing SET', () =>
  checkSecurityCommandRevision(false));

test('revision-aware firmware receives baseRevision only for individual security SET', () =>
  checkSecurityCommandRevision(true));

test('thermostat scene commands require PLC revision support and send the planned binding', async () => {
  const f = fixture();
  const target = { bootId: boot, baseRevision: 3 };
  const topic = 'controllers/thermostats/status';
  try {
    f.live();
    f.receive(topic, sockets());
    const command = () =>
      f.registry.command(
        id,
        'thermostats',
        'socket-1',
        true,
        undefined,
        undefined,
        undefined,
        target,
      );
    await assert.rejects(command(), /не поддерживает проверку ревизии/);
    assert.equal(f.publications.length, 0);
    f.receive(topic, { ...sockets(), uptimeMs: 100_001, commandRevisionVersion: 1 });
    const result = command();
    const { payload } = f.publications[0];
    assert.equal(payload.baseRevision, 3);
    f.receive('controllers/thermostats/ack', { ...payload, ok: true });
    assert.equal((await result).status, 'applied');
  } finally {
    f.registry.close();
  }
});

test('an ACK observed at the deadline cannot beat a delayed timeout callback', async () => {
  const f = fixture();
  try {
    f.live();
    const pending = f.registry.command(id, 'sockets', 'socket-1', true);
    f.advance(f.options.commandTimeoutMs);
    f.receive('controllers/sockets/ack', {
      ok: true,
      bootId: boot,
      sequence: 8,
      id: 'socket-1',
      value: true,
    });
    assert.equal((await pending).status, 'unknown');
    assert.equal(f.registry.snapshot().commands[0].status, 'unknown');
  } finally {
    f.registry.close();
  }
});

test('ACK timeout stays unknown even when an old confirmation arrives later', async () => {
  const f = fixture({ commandTimeoutMs: 5 });
  try {
    f.live();
    assert.equal((await f.registry.command(id, 'sockets', 'socket-1', true)).status, 'unknown');
    f.receive('controllers/sockets/ack', {
      ok: true,
      bootId: boot,
      sequence: 8,
      id: 'socket-1',
      value: true,
    });
    assert.equal(f.registry.snapshot().commands[0].status, 'unknown');
  } finally {
    f.registry.close();
  }
});

test('a stalled transport write cannot bypass the bounded command deadline', async () => {
  const registry = new HubRegistry(
    { ...settings(), commandTimeoutMs: 5 },
    {
      publish: () => new Promise<void>(() => {}),
    },
  );
  registry.setConnection(true);
  registry.receive(`fcplcn/${id}/system/status`, JSON.stringify(heartbeat()));
  registry.receive(`fcplcn/${id}/controllers/sockets/status`, JSON.stringify(sockets()));
  try {
    const result = await registry.command(id, 'sockets', 'socket-1', true);
    assert.equal(result.status, 'unknown');
  } finally {
    registry.close();
  }
});

test('a late failure of an old write cannot cancel the following command', async () => {
  let rejectOldWrite!: (error: Error) => void;
  let calls = 0;
  const registry = new HubRegistry(settings(), {
    publish: () =>
      ++calls === 1
        ? new Promise<void>((_, reject) => {
            rejectOldWrite = reject;
          })
        : Promise.resolve(),
  });
  registry.setConnection(true);
  registry.receive(`fcplcn/${id}/system/status`, JSON.stringify(heartbeat()));
  registry.receive(`fcplcn/${id}/controllers/sockets/status`, JSON.stringify(sockets()));
  try {
    const old = registry.command(id, 'sockets', 'socket-1', true);
    registry.receive(
      `fcplcn/${id}/controllers/sockets/ack`,
      JSON.stringify({ ok: true, bootId: boot, sequence: 8, id: 'socket-1', value: true }),
    );
    assert.equal((await old).status, 'applied');
    const next = registry.command(id, 'sockets', 'socket-1', false);
    rejectOldWrite(new Error('Late write callback'));
    await Promise.resolve();
    assert.equal(registry.snapshot().commands[0].status, 'pending');
    registry.receive(
      `fcplcn/${id}/controllers/sockets/ack`,
      JSON.stringify({ ok: true, bootId: boot, sequence: 9, id: 'socket-1', value: false }),
    );
    assert.equal((await next).status, 'applied');
  } finally {
    registry.close();
  }
});

test('disconnect aborts outstanding work and reconnect never replays it', async () => {
  const f = fixture();
  try {
    f.live();
    const result = f.registry.command(id, 'sockets', 'socket-1', true);
    f.registry.setConnection(false);
    assert.equal((await result).status, 'unknown');
    f.registry.setConnection(true);
    await assert.rejects(f.registry.command(id, 'sockets', 'socket-1', true), /свежих/);
    f.receive('system/status', heartbeat(), true);
    f.receive('controllers/sockets/status', sockets(), true);
    await assert.rejects(f.registry.command(id, 'sockets', 'socket-1', true), /свежих/);
    assert.equal(f.publications.length, 1);
  } finally {
    f.registry.close();
  }
});

test('an older retained reconnect cache cannot lower the heartbeat sequence barrier', () => {
  const f = fixture();
  try {
    f.receive('system/status', heartbeat(10));
    f.receive('controllers/sockets/status', sockets());
    f.registry.setConnection(false);
    f.registry.setConnection(true);
    f.receive('system/status', heartbeat(2), true);
    f.receive('system/status', heartbeat(9));
    assert.equal(f.registry.snapshot().devices[0].online, false);
    f.receive('system/status', heartbeat(11));
    assert.equal(f.registry.snapshot().devices[0].online, true);
    assert.equal(f.registry.snapshot().devices[0].controllers.sockets!.fresh, false);
  } finally {
    f.registry.close();
  }
});

test('PLC reboot invalidates pending commands and retires the old boot identity', async () => {
  const f = fixture();
  try {
    f.live();
    const result = f.registry.command(id, 'sockets', 'socket-1', true);
    f.receive('system/status', { ...heartbeat(1, 'boot-b'), socketCommandSequence: 0 });
    assert.equal((await result).status, 'unknown');
    assert.equal(f.registry.snapshot().devices[0].controllers.sockets!.fresh, false);
    f.receive('system/status', heartbeat(2));
    assert.equal(f.registry.snapshot().devices[0].bootId, 'boot-b');
    f.receive('controllers/sockets/status', { ...sockets('boot-b'), commandSequence: 0 });
    const newResult = f.registry.command(id, 'sockets', 'socket-1', false);
    assert.equal(f.publications[1].payload.sequence, 1);
    f.receive('controllers/sockets/ack', {
      ok: true,
      bootId: 'boot-b',
      sequence: 1,
      id: 'socket-1',
      value: false,
    });
    assert.equal((await newResult).status, 'applied');
  } finally {
    f.registry.close();
  }
});

test('local name persistence is transactional and does not leak private MQTT fields', () => {
  let fail = false;
  const f = fixture({
    onLabelsChanged() {
      if (fail) throw new Error('Disk full');
    },
  });
  try {
    f.live();
    f.registry.rename(id, 'Гостиная', 'Дом');
    fail = true;
    assert.throws(() => f.registry.rename(id, 'Не сохранено', 'Двор'), /Disk full/);
    assert.equal(f.registry.snapshot().devices[0].name, 'Гостиная');
    f.receive('controllers/security/status', {
      enabled: true,
      items: [],
      commandSequence: 0,
      bootId: boot,
      uptimeMs: 100_000,
      keys: [{ address: 'secret-key' }],
      nested: { password: 'secret-pass' },
      armed: false,
    });
    assert.equal(JSON.stringify(f.registry.snapshot()).includes('secret-'), false);
  } finally {
    f.registry.close();
  }
});

test('availability loss cannot leave a cached live PLC commandable', async () => {
  const f = fixture();
  try {
    f.live();
    f.registry.receive(`fcplcn/${id}/availability`, 'offline');
    assert.equal(f.registry.snapshot().devices[0].status, 'offline');
    await assert.rejects(f.registry.command(id, 'sockets', 'socket-1', true), /свежих/);
  } finally {
    f.registry.close();
  }
});

test('demo heating probes, protection and pump timing are available through PLC management', async () => {
  const engine = createEngine({ ...settings(), mode: 'demo', commandTimeoutMs: 10_000 });
  try {
    await engine.start();
    const id = 'fcplcn-demo-living';
    const route = '/controllers/heating';
    const initial = await engine.service!(id, 'GET', route);
    assert.equal(initial.status, 200);
    assert.ok(!Array.isArray(initial.data));
    assert.equal(initial.data.supported, true);
    assert.equal(initial.data.pumpOnDelaySeconds, null);
    assert.equal(initial.data.pumpOffDelaySeconds, 0);
    const catalog = await engine.service!(id, 'GET', '/controllers');
    assert.ok(!Array.isArray(catalog.data));
    const free = (catalog.data.resources as Record<string, unknown>[])
      .filter((entry) => entry.kind === 'relay' && !entry.ownerController)
      .map((entry) => entry.id);
    assert.ok(free.length >= 3);
    const heating = {
      baseRevision: initial.data.revision,
      enabled: true,
      boilerRelayId: free[0],
      pumpRelayId: free[1],
      restartRelayId: free[2],
      supplyMeteoId: 'temp-floor',
      returnMeteoId: 'temp-living',
      pumpSupplyMeteoId: 'temp-floor',
      pumpReturnMeteoId: 'temp-floor',
      boilerProtection: {
        targetC: 60,
        deltaC: 10,
        delaySeconds: 300,
        restartOffSeconds: 5,
        restart: false,
        notify: true,
        powerLineId: '',
      },
      floorThermostatIds: ['thermo-floor'],
      airThermostatIds: [],
      valveOpenDelaySeconds: 180,
    };
    const rejected = await engine.service!(id, 'POST', route, heating);
    assert.equal(rejected.status, 409);
    const update = await engine.service!(id, 'POST', route, {
      ...heating,
      returnMeteoId: 'temp-floor',
      pumpOnDelaySeconds: 240,
      pumpOffDelaySeconds: 20,
    });
    assert.equal(update.status, 200);
    assert.ok(!Array.isArray(update.data));
    assert.deepEqual(update.data.floorThermostatIds, ['thermo-floor']);
    assert.equal(update.data.boilerActual, false);
    assert.equal(update.data.pumpActual, false);
    // The simulated 1-Wire probe reports once its discovery scan completes.
    let saved = await engine.service!(id, 'GET', route);
    for (let attempt = 0; attempt < 80; attempt++) {
      if (!Array.isArray(saved.data) && saved.data.supplyTemperatureC !== null) break;
      await new Promise((resolve) => setTimeout(resolve, 25));
      saved = await engine.service!(id, 'GET', route);
    }
    assert.equal(saved.status, 200);
    assert.ok(!Array.isArray(saved.data));
    assert.equal(saved.data.restartRelayId, free[2]);
    assert.equal(saved.data.supplyMeteoId, 'temp-floor');
    assert.equal(saved.data.returnMeteoId, 'temp-floor');
    assert.equal(saved.data.supplyTemperatureC, 26.2);
    assert.equal(saved.data.returnTemperatureC, 26.2);
    assert.equal(saved.data.pumpSupplyTemperatureC, 26.2);
    assert.equal(saved.data.pumpReturnTemperatureC, 26.2);
    assert.deepEqual(saved.data.boilerProtection, heating.boilerProtection);
    assert.equal(saved.data.pumpOnDelaySeconds, 240);
    assert.equal(saved.data.pumpOffDelaySeconds, 20);
    const invalidTiming = await engine.service!(id, 'POST', route, {
      ...heating,
      baseRevision: saved.data.revision,
      returnMeteoId: 'temp-floor',
      pumpOnDelaySeconds: null,
      pumpOffDelaySeconds: -1,
    });
    assert.equal(invalidTiming.status, 400);
    const updatedWithLegacyBody = await engine.service!(id, 'POST', route, {
      ...heating,
      baseRevision: saved.data.revision,
      returnMeteoId: 'temp-floor',
    });
    assert.equal(updatedWithLegacyBody.status, 200);
    assert.ok(!Array.isArray(updatedWithLegacyBody.data));
    assert.equal(updatedWithLegacyBody.data.pumpOnDelaySeconds, 240);
    assert.equal(updatedWithLegacyBody.data.pumpOffDelaySeconds, 20);
  } finally {
    await engine.stop();
  }
});

test('demo starts without a broker and updates actual output only with simulated acknowledgement', async () => {
  // The acknowledgement includes loopback HTTP and persistence. Allow CPU
  // emulation to finish while keeping the state-before/after-ACK assertions.
  const engine = createEngine({ ...settings(), mode: 'demo', commandTimeoutMs: 10_000 });
  await engine.start();
  try {
    assert.equal(engine.snapshot().devices.length, 3);
    const device = engine.snapshot().devices.find((device) => device.id === 'fcplcn-demo-living')!;
    assert.equal(device.online, true);
    const command = engine.command(device.id, 'lights', 'light-main', false);
    assert.equal(
      (
        engine.snapshot().devices.find((device) => device.id === 'fcplcn-demo-living')!.controllers
          .lights!.data.items as Record<string, unknown>[]
      )[0].actual,
      true,
    );
    assert.equal((await command).status, 'applied');
    assert.equal(
      (
        engine.snapshot().devices.find((device) => device.id === 'fcplcn-demo-living')!.controllers
          .lights!.data.items as Record<string, unknown>[]
      )[0].actual,
      false,
    );
  } finally {
    await engine.stop();
  }
});

test('demo PLCs can be removed and found again with their saved configuration', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'fcplcn-demo-enrollment-'));
  const options: EngineOptions = {
    ...settings(),
    mode: 'demo',
    commandTimeoutMs: 10_000,
    demoDataDir: directory,
  };
  let engine = createEngine(options);
  const living = 'fcplcn-demo-living';
  const entry = 'fcplcn-demo-entry';
  const kincony = 'fcplcn-demo-kincony';
  const kinconyB16 = 'fcplcn-demo-kincony-b16';
  const findLiving = () => engine.snapshot().devices.find((device) => device.id === living);
  try {
    await engine.start();
    assert.deepEqual(
      engine.discoverDemoDevices!().map(({ deviceId }) => deviceId),
      [entry, kincony, kinconyB16],
    );
    assert.equal((await engine.command(living, 'lights', 'light-main', false)).status, 'applied');
    await engine.forgetDevice!(living);
    assert.equal(findLiving(), undefined);
    assert.deepEqual(
      engine.discoverDemoDevices!().map(({ deviceId }) => deviceId),
      [living, entry, kincony, kinconyB16],
    );
    assert.equal(engine.enrollDemoDevice!(kincony), kincony);
    const config = await engine.service!(kincony, 'GET', '/config');
    assert.equal(config.status, 200);
    const changed = await engine.service!(kincony, 'POST', '/config', {
      baseRevision: (config.data as { revision: number }).revision,
      device: { name: 'Мастерская B8' },
    });
    assert.equal(changed.status, 200);

    await engine.stop();
    engine = createEngine(options);
    await engine.start();
    assert.equal(findLiving(), undefined);
    assert.equal(engine.snapshot().devices.find(({ id }) => id === kincony)?.boardId, 'kincony-b8');
    const restored = await engine.service!(kincony, 'GET', '/config');
    assert.equal(restored.status, 200);
    assert.equal((restored.data as { device: { name: string } }).device.name, 'Мастерская B8');
    assert.equal(engine.enrollDemoDevice!(living), living);
    const lights = findLiving()!.controllers.lights!.data.items as Record<string, unknown>[];
    assert.equal(lights.find(({ id }) => id === 'light-main')?.actual, false);
    assert.equal(engine.enrollDemoDevice!(), entry);
    assert.deepEqual(
      engine.discoverDemoDevices!().map(({ deviceId }) => deviceId),
      [kinconyB16],
    );
    await engine.forgetDevice!(entry);
    await engine.forgetDevice!(kincony);
    assert.deepEqual(
      engine.discoverDemoDevices!().map(({ deviceId }) => deviceId),
      [entry, kincony, kinconyB16],
    );
  } finally {
    await engine.stop();
    rmSync(directory, { recursive: true, force: true });
  }
});
