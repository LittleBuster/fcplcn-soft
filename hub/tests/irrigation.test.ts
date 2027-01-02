/** @file Irrigation rules crossing the local MQTT and cloud control boundaries. */
import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DemoPLC } from '../src/protocol/demo-plc.js';
import { demoKinconyPreset } from '../src/protocol/demo-presets.js';
import { setImmediate } from 'node:timers/promises';
import {
  irrigationDays,
  irrigationRuleState,
  validIrrigationTelemetry,
} from '../shared/irrigation.js';
import { cloudPermitted, cloudRoute } from '../shared/cloud.js';
import { serviceRoute } from '../src/protocol/management.js';
import { HubRegistry } from '../src/protocol/registry.js';

const rule = {
  id: 'garden',
  name: 'Газон',
  enabled: true,
  relayId: 'rly-0/8',
  tankId: 'rain',
  days: [7, 1],
  startTime: '07:00',
  durationMinutes: 15,
  actual: false,
  valveActual: true,
  remainingSeconds: 0,
  waterAvailable: true,
  error: null,
};

test('A tank-bound watering rule keeps its own activity separate from the shared valve', () => {
  assert.equal(validIrrigationTelemetry(rule), true);
  assert.equal(irrigationDays(rule.days), 'Пн, Вс');
  assert.equal(irrigationDays([1, 2, 3, 4, 5, 6, 7]), 'Ежедневно');
  assert.equal(irrigationRuleState(rule), 'Ожидает старта');
  assert.equal(irrigationRuleState({ ...rule, actual: true }), 'Идёт полив');
  assert.equal(irrigationRuleState({ ...rule, waterAvailable: false }), 'Нет воды в баке');
  for (const patch of [
    { days: [0] },
    { days: [1, 1] },
    { days: [] },
    { startTime: '24:00' },
    { durationMinutes: 0 },
    { durationMinutes: 1441 },
    { relayId: 'light' },
    { tankId: '', waterAvailable: true },
    { tankId: '', waterAvailable: false },
    { tankId: null, waterAvailable: null },
    { tankId: undefined, waterAvailable: null },
    { tankId: ' ' },
    { actual: 1 },
    { waterAvailable: 'yes' },
    { remainingSeconds: -1 },
  ])
    assert.equal(validIrrigationTelemetry({ ...rule, ...patch }), false, JSON.stringify(patch));
});

test('An explicitly tankless rule can water on schedule while a rule with unreadable tank data is blocked', () => {
  const standalone = { ...rule, tankId: '', waterAvailable: null };
  assert.equal(validIrrigationTelemetry(standalone), true);
  assert.equal(irrigationRuleState(standalone), 'Ожидает старта');
  assert.equal(irrigationRuleState({ ...standalone, actual: true }), 'Идёт полив');
  assert.equal(irrigationRuleState({ ...standalone, actual: null }), 'Нет данных полива');
  assert.equal(irrigationRuleState({ ...standalone, error: 'Ошибка реле' }), 'Полив заблокирован');
  assert.equal(irrigationRuleState({ ...standalone, enabled: false }), 'Правило выключено');
  const unresolved = { ...rule, waterAvailable: null };
  assert.equal(validIrrigationTelemetry(unresolved), true);
  assert.equal(irrigationRuleState(unresolved), 'Нет данных бака');
});

test('Cloud owners edit irrigation schedules, operators toggle them, and service exposes no raw valve route', () => {
  const service = '/controllers/irrigation';
  const path = '/devices/fcplcn-board/service' + service;
  for (const [method, suffix, allowed] of [
    ['GET', '', true],
    ['POST', '', true],
    ['POST', '/enabled', true],
    ['POST', '/state', false],
    ['POST', '/scan', false],
  ] as const) {
    assert.equal(serviceRoute(method, service + suffix), allowed);
    assert.equal(cloudRoute(method, path + suffix), allowed);
  }
  for (const role of ['owner', 'operator', 'viewer'] as const) {
    const actor = { userId: 'test', role };
    assert.equal(cloudPermitted(actor, 'POST', path, { items: [rule] }), role === 'owner');
    assert.equal(
      cloudPermitted(actor, 'POST', '/devices/fcplcn-board/commands', {
        controller: 'irrigation',
        itemId: rule.id,
        value: true,
      }),
      role !== 'viewer',
    );
  }
});

test('Enabling a dry watering schedule requires a fresh matching PLC and a SET acknowledgement without opening the valve', async () => {
  const publications: { topic: string; packet: Record<string, unknown> }[] = [];
  const registry = new HubRegistry(
    {
      product: { id: 'fcplcn', name: 'FCPLCn', fullName: 'Future City PLC Next' },
      mode: 'mqtt',
      brokerUrl: 'mqtt://localhost',
      clientId: 'irrigation-test',
      staleAfterMs: 35000,
      commandTimeoutMs: 1000,
      labels: {},
      onLabelsChanged() {},
    },
    {
      async publish(topic, payload) {
        publications.push({ topic, packet: JSON.parse(payload) });
      },
    },
  );
  const id = 'fcplcn-irrigation',
    bootId = 'boot-one';
  const receive = (path: string, data: unknown, retained = false) =>
    registry.receive('fcplcn/' + id + '/' + path, JSON.stringify(data), retained);
  const heartbeat = {
    deviceId: id,
    bootId,
    product: 'FCPLCn',
    schemaVersion: 1,
    boardId: 'fcplcn-161608-1v0',
    firmwareVersion: 'test',
    sequence: 1,
    uptimeSec: 100,
    socketCommandSequence: 0,
    lightCommandSequence: 0,
    thermostatCommandSequence: 0,
    securityCommandSequence: 0,
  };
  const item = {
    ...rule,
    enabled: false,
    actual: false,
    valveActual: false,
    waterAvailable: false,
  };
  const status = { bootId, uptimeMs: 100000, enabled: true, commandSequence: 2, items: [item] };
  registry.setConnection(true);
  try {
    receive('system/status', heartbeat);
    receive('controllers/irrigation/status', status, true);
    await assert.rejects(registry.command(id, 'irrigation', rule.id, true), /свежих/);
    receive('controllers/irrigation/status', status);
    await assert.rejects(registry.command(id, 'irrigation', rule.id, true), /счётчик/);
    receive('system/status', { ...heartbeat, sequence: 2, irrigationCommandSequence: 3 });
    const pending = registry.command(id, 'irrigation', rule.id, true);
    await setImmediate();
    assert.equal(publications.length, 1);
    const { topic, packet } = publications[0];
    assert.equal(topic, 'fcplcn/' + id + '/controllers/irrigation/set');
    assert.equal(packet.sequence, 4);
    assert.equal(packet.value, true);
    receive('controllers/irrigation/ack', {
      bootId,
      sequence: 4,
      id: rule.id,
      value: true,
      ok: true,
    });
    assert.equal((await pending).status, 'applied');
    const read = () =>
      (registry.snapshot().devices[0].controllers.irrigation!.data.items as (typeof item)[])[0];
    assert.deepEqual(read(), item);
    receive('controllers/irrigation/status', {
      ...status,
      uptimeMs: 100020,
      commandSequence: 4,
      items: [{ ...item, enabled: true }],
    });
    assert.equal(read().enabled, true);
    assert.equal(read().actual, false);
    assert.equal(read().valveActual, false);
  } finally {
    registry.close();
  }
});

function waterHub(now: () => number) {
  const relays: { topic: string; reply: Record<string, unknown>; expiry: number }[] = [];
  const hub = new HubRegistry(
    {
      product: { id: 'fcplcn', name: 'FCPLCn', fullName: 'Future City PLC Next' },
      mode: 'mqtt',
      brokerUrl: 'mqtt://localhost',
      clientId: 'test-remote-water',
      staleAfterMs: 35_000,
      commandTimeoutMs: 1000,
      labels: { 'fcplcn-source': { name: 'Котельная', room: 'Цоколь' } },
      onLabelsChanged() {},
    },
    {
      async publish(topic, payload, expiry) {
        relays.push({ topic, reply: JSON.parse(payload), expiry });
      },
    },
    now,
  );
  const target = 'fcplcn-target',
    source = 'fcplcn-source',
    legacy = 'fcplcn-legacy';
  const send = (id: string, topic: string, value: unknown, retained = false) =>
    hub.receive('fcplcn/' + id + '/' + topic, JSON.stringify(value), retained);
  const heartbeat = (id: string, bootId = id + '-boot', sequence = 1, uptimeSec = 100) =>
    send(id, 'system/status', {
      deviceId: id,
      bootId,
      sequence,
      uptimeSec,
      product: 'FCPLCn',
      schemaVersion: 1,
      boardId: 'fcplcn-161608-1v0',
      firmwareVersion: 'test',
      socketCommandSequence: 0,
      lightCommandSequence: 0,
      thermostatCommandSequence: 0,
      securityCommandSequence: 0,
    });
  const ask = (sequence: number, kept?: string[], bootId = target + '-boot', retained = false) => {
    relays.length = 0;
    send(target, 'irrigation-water/request', { bootId, sequence, sources: kept }, retained);
    return relays.map(({ reply }) => reply);
  };
  const rain = (water: boolean, uptimeMs = 100_000 + now()) =>
    send(source, 'irrigation-water/source', {
      bootId: source + '-boot',
      uptimeMs,
      items: [{ id: 'rain', name: 'Запас', water }],
    });
  return { hub, relays, target, source, legacy, send, heartbeat, ask, rain };
}

test('Hub lists all PLC tanks and relays only current non-retained water observations', () => {
  let now = 0;
  const { hub, relays, target, source, legacy, send, heartbeat, ask } = waterHub(() => now);
  const tank = { id: 'rain', name: 'Запас', water: true };
  const report = (
    uptimeMs: number,
    water: boolean | null,
    retained = false,
    bootId = source + '-boot',
  ) =>
    send(
      source,
      'irrigation-water/source',
      { bootId, uptimeMs, items: [{ ...tank, water }] },
      retained,
    );
  const known = (sequence: number) =>
    ask(sequence, [source + '/rain', 'fcplcn-unavailable/rain'])[0]?.water;

  assert.equal(validIrrigationTelemetry({ ...rule, tankId: source + '/rain' }), true);
  assert.equal(validIrrigationTelemetry({ ...rule, tankId: 'unregistered/rain' }), false);
  hub.setConnection(true);
  [target, source, legacy].forEach((id) => heartbeat(id));
  // A legacy device's visible tank level is never a safety input.
  send(
    legacy,
    'controllers/tanks/status',
    {
      bootId: legacy + '-boot',
      uptimeMs: 100_000,
      commandSequence: 0,
      enabled: true,
      items: [
        {
          id: 'rain',
          name: 'Старый бак',
          enabled: true,
          available: true,
          levelsWet: [true, true],
          levelPct: 100,
          pumpRelayId: '',
          valveRelayId: '',
          pumpActual: null,
          valveActual: null,
          error: null,
          levelInputs: ['in-0/1', 'in-0/2'],
          fillLevel: 2,
        },
      ],
    },
    true,
  );
  report(100_100, true, true);
  assert.equal(known(1), null);
  now = 1000;
  report(101_000, true);
  const list = ask(2, [source + '/rain', 'fcplcn-unavailable/rain', target + '/rain']);
  assert.deepEqual(
    list.map(({ source, id, sourceName, water }) => ({ source, id, sourceName, water })),
    [
      { source, id: 'rain', sourceName: 'Котельная', water: true },
      { source: 'fcplcn-unavailable', id: 'rain', sourceName: 'fcplcn-unavailable', water: null },
      { source: legacy, id: 'rain', sourceName: legacy, water: null },
    ],
  );
  assert.ok(
    relays.every(
      ({ topic, expiry }) =>
        topic === 'fcplcn/' + target + '/irrigation-water/reply' && expiry === 1,
    ),
  );
  send(target, 'controllers/irrigation/status', {
    bootId: target + '-boot',
    uptimeMs: 101_000,
    commandSequence: 0,
    enabled: true,
    items: [{ ...rule, tankId: source + '/rain' }],
  });
  const view = hub.snapshot().devices.find((device) => device.id === target);
  assert.equal(
    (view?.controllers.irrigation?.data.items as Record<string, unknown>[])[0]?.tankSourceLabel,
    'Котельная · Запас',
  );
  assert.deepEqual(ask(2), []);
  assert.deepEqual(ask(3), [], 'Excess request rate is capped');

  now = 2000;
  report(102_000, false);
  report(101_800, true);
  report(102_000, true);
  assert.equal(known(3), false);
  now = 4000;
  assert.equal(known(4), null, 'Freshness expires independently from the device dashboard');
  assert.deepEqual(ask(5, [], 'wrong-boot'), []);
  assert.deepEqual(ask(5, [], target + '-boot', true), []);
  now = 5000;
  report(103_100, true);
  assert.equal(known(5), true);
  now = 5500;
  hub.receive('fcplcn/' + source + '/availability', 'offline');
  assert.equal(known(6), null);
  now = 6000;
  heartbeat(source, source + '-boot', 2, 106);
  assert.equal(known(7), null, 'Online heartbeat alone does not revive an earlier wet sample');
  now = 6500;
  report(106_500, true);
  assert.equal(known(8), null, 'The source reconnected before its last water grant expired');
  hub.setConnection(false);
  hub.setConnection(true);
  now = 7000;
  heartbeat(source, source + '-boot', 3, 107);
  heartbeat(target, target + '-boot', 2, 107);
  report(106_500, true);
  assert.equal(known(9), null, 'An equal sample after reconnect does not gain a new lifetime');
  now = 7500;
  heartbeat(source, 'new-source-boot', 1, 1);
  report(107_500, true);
  assert.equal(known(10), null, 'An old boot cannot authorize water');
  now = 8000;
  report(1500, true, false, 'new-source-boot');
  assert.equal(known(11), true);
  hub.close();
});

for (const interruption of [false, null, 'removed', 'expired'] as const) {
  test(`A remote tank interruption (${interruption}) between requests breaks the grant`, (t) => {
    let now = 0;
    const { hub, source, target, send, heartbeat, ask } = waterHub(() => now);
    t.after(() => hub.close());
    hub.setConnection(true);
    heartbeat(source);
    heartbeat(target);
    const report = (water: boolean | null | 'removed') =>
      send(source, 'irrigation-water/source', {
        bootId: source + '-boot',
        uptimeMs: 100_000 + now,
        items: [
          ...(water === 'removed' ? [] : [{ id: 'rain', name: 'Запас', water }]),
          { id: 'other', name: 'Бочка', water: true },
        ],
      });
    const water = (sequence: number) =>
      ask(sequence, [source + '/rain']).map((reply) => reply.water);
    report(true);
    assert.deepEqual(water(1), [true, true]);
    // The target misses a QoS 0 round. Its original three-second grant is still valid.
    if (interruption !== 'expired') {
      now = 100;
      report(interruption);
      now = 1100;
      report(true);
    }
    now = 2000;
    report(true);
    const other = interruption === 'expired' ? null : true;
    assert.deepEqual(water(3), [null, other]);
    now = 2500;
    report(true);
    assert.deepEqual(water(4), [null, other]);
    now = 3000;
    assert.deepEqual(water(5), [true, true], 'A withheld reply must not extend the block');
  });
}

test('A dry interval between two wet source reports breaks only that tank’s grant', (t) => {
  let now = 0;
  const { hub, source, target, send, heartbeat, ask } = waterHub(() => now);
  t.after(() => hub.close());
  hub.setConnection(true);
  heartbeat(source);
  heartbeat(target);
  const report = (waterSinceMs: number) =>
    send(source, 'irrigation-water/source', {
      bootId: source + '-boot',
      uptimeMs: 100_000 + now,
      items: [
        { id: 'rain', name: 'Запас', water: true, waterSinceMs },
        { id: 'other', name: 'Бочка', water: true, waterSinceMs: 0 },
      ],
    });
  const water = (sequence: number) => {
    const replies = ask(sequence);
    assert.ok(replies.every((reply) => !('waterSinceMs' in reply)));
    return replies.map((reply) => reply.water);
  };
  report(100_000);
  assert.deepEqual(water(1), [true, true]);
  now = 1000;
  report(100_700);
  assert.deepEqual(water(2), [null, true]);
  now = 2000;
  report(100_700);
  assert.deepEqual(water(3), [null, true]);
  now = 3000;
  assert.deepEqual(water(4), [true, true]);
});

test('A brief dry contact between virtual PLC reports stops only its remote irrigation valve', (t) => {
  let now = 0;
  const wall = Date.parse('2026-11-30T06:59:59Z');
  t.mock.method(Date, 'now', () => wall + now);
  t.mock.method(performance, 'now', () => now);
  const { hub, source, target, send, heartbeat, ask } = waterHub(() => now);
  const directory = mkdtempSync(join(tmpdir(), 'fcplcn-remote-tanks-'));
  t.after(() => {
    hub.close();
    rmSync(directory, { recursive: true, force: true });
  });
  function controller(id: string, kind: 'tanks' | 'irrigation', items: object[]) {
    const preset = demoKinconyPreset({
      name: 'FCPLCn',
      id: 'fcplcn',
      fullName: 'Future City PLC Next',
    });
    preset.controllers[kind] = { revision: 1, enabled: true, items };
    const device = new DemoPLC({ ...preset, id }, join(directory, id), () => {});
    t.after(() => device.stop());
    return device;
  }
  const ids = ['rain', 'other'];
  const tankDevice = controller(
    source,
    'tanks',
    ids.map((id, n) => ({
      id,
      name: id,
      enabled: true,
      pumpRelayId: '',
      valveRelayId: '',
      levelInputs: ['in-0/' + (2 * n + 1), 'in-0/' + (2 * n + 2)],
      fillLevel: 1,
    })),
  );
  const tanks = tankDevice.fixture.controllers;
  const garden = controller(
    target,
    'irrigation',
    ids.map((id, n) => ({
      id,
      name: id,
      enabled: true,
      tankId: source + '/' + id,
      relayId: 'rly-0/' + (n + 1),
      days: [1],
      startTime: '07:00',
      durationMinutes: 10,
    })),
  ).fixture.controllers;
  hub.setConnection(true);
  const started = tankDevice.uptimeMs();
  for (const id of [source, target]) heartbeat(id, id + '-boot', 1, Math.floor(started / 1000));
  function exchange(sequence: number) {
    const items = tanks.irrigationWaterSource();
    assert.deepEqual(
      items.map((item) => item.water),
      [true, true],
    );
    send(source, 'irrigation-water/source', {
      bootId: source + '-boot',
      uptimeMs: tankDevice.uptimeMs(),
      items,
    });
    garden.setRemoteIrrigationTanks(
      ask(sequence).map((reply) => ({
        id: source + '/' + reply.id,
        name: String(reply.name),
        deviceName: String(reply.sourceName),
        waterAvailable: reply.water as boolean | null,
      })),
      3000,
    );
    return items;
  }
  const valves = () => garden.snapshot().irrigation.items.map((row) => row.valveActual);
  now = 10;
  for (const id of ids) void tanks.simulateTankLevel({ id, wet: [true, false] });
  now = 30;
  tanks.tick();
  now = 50;
  tanks.tick();
  now = 100;
  garden.setIrrigationTime(wall + now, now);
  const first = exchange(1);
  now = 1000;
  garden.setIrrigationTime(wall + now, now);
  assert.deepEqual(valves(), [true, true]);
  now = 1100;
  exchange(2);
  now = 1200;
  void tanks.simulateTankLevel({ id: 'rain', wet: [false, false] });
  void tanks.simulateTankLevel({ id: 'other', wet: [true, true] });
  const dry = tanks.irrigationWaterSource()[0];
  assert.equal(dry.water, false);
  assert.equal('waterSinceMs' in dry, false);
  now = 1400;
  void tanks.simulateTankLevel({ id: 'rain', wet: [true, false] });
  now = 1430;
  tanks.tick();
  now = 2100;
  garden.setIrrigationTime(wall + now, now);
  const second = exchange(3);
  assert.deepEqual(valves(), [false, true]);
  assert.equal(first[0].waterSinceMs, started + 100);
  assert.equal(second[0].waterSinceMs, started + 2100);
  assert.equal(second[1].waterSinceMs, first[1].waterSinceMs);
  for (now = 3100; now <= 4100; now += 1000) {
    garden.setIrrigationTime(wall + now, now);
    exchange(now === 3100 ? 4 : 5);
    assert.deepEqual(valves(), [false, true]);
  }
  // The service model can finish restarting before the demo boot clock resets.
  t.mock.method(tankDevice, 'uptimeMs', () => 10);
  assert.deepEqual(
    tanks.irrigationWaterSource().map((row) => row.waterSinceMs),
    [0, 0],
  );
});

test('Invalid water start times cannot authorize a remote tank', (t) => {
  let now = 0;
  const { hub, source, target, send, heartbeat, ask } = waterHub(() => now);
  t.after(() => hub.close());
  hub.setConnection(true);
  heartbeat(source);
  heartbeat(target);
  let sequence = 0;
  for (const waterSinceMs of [-1, 0.5, '0', null, 200_000]) {
    send(source, 'irrigation-water/source', {
      bootId: source + '-boot',
      uptimeMs: 100_000 + now,
      items: [{ id: 'rain', name: 'Запас', water: true, waterSinceMs }],
    });
    assert.equal(ask(++sequence, [source + '/rain'])[0].water, null);
    now += 1000;
  }
});

test('Only an issued wet reply needs to expire after an interruption', (t) => {
  let now = 0;
  const { hub, source, target, rain: report, heartbeat, ask } = waterHub(() => now);
  t.after(() => hub.close());
  hub.setConnection(true);
  heartbeat(source);
  heartbeat(target);
  report(true);
  now = 1000;
  report(false);
  for (let sequence = 1; sequence <= 4; sequence++) {
    now += 1000;
    report(true);
    report(false, 100_000 + now - 1); // An older packet cannot break current evidence.
    assert.equal(ask(sequence)[0].water, true);
  }
  now = 5100;
  report(false);
  now = 6100;
  report(true);
  assert.equal(ask(6)[0].water, null, 'The last renewal still applies');
  now = 7100;
  report(true);
  now = 8000;
  assert.equal(ask(8)[0].water, true);
});

test('A quick source re-enrollment cannot renew an outstanding tank grant', (t) => {
  let now = 0;
  const { hub, source, target, rain, heartbeat, ask } = waterHub(() => now);
  t.after(() => hub.close());
  hub.setConnection(true);
  heartbeat(source);
  heartbeat(target);
  rain(true);
  assert.equal(ask(1)[0].water, true);
  hub.forgetDevice(source);
  hub.completeDeviceCleanup(source);
  hub.permitDevice(source);
  now = 1000;
  heartbeat(source, source + '-boot', 2, 101);
  rain(true);
  assert.equal(ask(2)[0].water, null);
  now = 2500;
  rain(true);
  assert.equal(ask(3)[0].water, null);
  now = 3000;
  assert.equal(ask(4)[0].water, true);
});

test('After a hub restart a running consumer must outlive grants from the previous process', (t) => {
  let now = 0;
  const { hub, source, target, rain, heartbeat, ask } = waterHub(() => now);
  t.after(() => hub.close());
  hub.setConnection(true);
  heartbeat(source);
  heartbeat(target);
  now = 500;
  rain(true);
  assert.equal(ask(31)[0].water, null);
  now = 1500;
  hub.setConnection(false);
  hub.setConnection(true);
  heartbeat(source, source + '-boot', 2, 101);
  heartbeat(target, target + '-boot', 2, 101);
  rain(true);
  assert.deepEqual(ask(1), [], 'A reconnect does not restart the request sequence');
  assert.equal(ask(32)[0].water, null);
  now = 2500;
  rain(true);
  assert.equal(ask(33)[0].water, null);
  now = 3000;
  assert.equal(ask(34)[0].water, true);
});
