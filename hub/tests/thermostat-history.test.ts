/**
 * @file thermostat-history.test.ts
 * @brief Confirmed thermostat relay transitions and recorded sensor history.
 */
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import test from 'node:test';
import { HubDatabase } from '../server/database.js';
import { ThermostatHistoryStore } from '../server/thermostat-history.js';
import type { DeviceView } from '../shared/types.js';

const hour = 3_600_000;
const start = Date.parse('2026-12-05T00:00:00Z');
const deviceId = 'fcplcn-thermostat-test';
const thermostatId = 'warm-floor';
const iso = (time: number) => new Date(time).toISOString();

/** @brief Build a PLC snapshot with the fields required by this scenario. */
function device(at: number, patch: Record<string, unknown> = {}, online = true): DeviceView {
  return {
    id: deviceId,
    name: 'Дом',
    room: 'Ванная',
    boardId: 'kincony-b8',
    firmwareVersion: 'test',
    bootId: 'test-boot',
    status: online ? 'online' : 'offline',
    online,
    connectionGeneration: 1,
    lastSeenAt: iso(at),
    uptimeSec: 1,
    controllers: {
      thermostats: {
        kind: 'thermostats',
        receivedAt: iso(at),
        fresh: online,
        data: {
          items: [
            {
              id: thermostatId,
              name: 'Тёплый пол',
              setpointC: 25,
              temperatureC: 21,
              sensorAvailable: true,
              available: true,
              state: true,
              actual: false,
              ...patch,
            },
          ],
        },
      },
    },
  };
}

test('thermostat history keeps confirmed relay transitions, setpoints, and telemetry gaps', async () => {
  let now = start;
  const history = await ThermostatHistoryStore.open(undefined, { now: () => now });
  const observe = (seconds: number, patch: Record<string, unknown> = {}) => {
    now = start + seconds * 1000;
    history.observeDevice(device(now, patch));
  };
  try {
    observe(0);
    observe(10, { actual: true });
    observe(11);
    observe(12, { actual: true });
    observe(20, { sensorAvailable: false, available: false, setpointC: 27 });
    observe(24, { sensorAvailable: false, available: false, setpointC: 27 });
    now = start + 25_000;
    history.observe({
      broker: { connected: false, error: 'disconnected' },
      devices: [device(now)],
    });
    observe(40, { setpointC: 24 });
    observe(50, { setpointC: 24 });

    const graph = await history.query(deviceId, thermostatId, 'day');
    assert.ok(graph);
    assert.equal(graph.thermostatName, 'Тёплый пол');
    assert.deepEqual(
      graph.intervals
        .slice(1)
        .map(({ from, to, setpointC, relayOn }) => [
          (Date.parse(from) - start) / 1000,
          (Date.parse(to) - start) / 1000,
          setpointC,
          relayOn,
        ]),
      [
        [0, 10, 25, false],
        [10, 11, 25, true],
        [11, 12, 25, false],
        [12, 20, 25, true],
        [20, 24, 27, false],
        [24, 40, null, null],
        [40, 50, 24, false],
      ],
    );
    assert.deepEqual(
      graph.points.map(({ temperatureC }) => temperatureC),
      [21, null, 21],
    );
    await history.removeDevice(deviceId);
    assert.equal(await history.query(deviceId, thermostatId, 'week'), null);
  } finally {
    await history.close();
  }
});

test('idle thermostat history expires despite repeated offline snapshots', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  let now = start;
  const history = await ThermostatHistoryStore.open(undefined, { now: () => now });
  const read = () => history.query(deviceId, thermostatId, 'week');
  try {
    history.observeDevice(device(start));
    now += 20_000;
    history.observeDevice(device(now));
    await read();
    now = start + 168 * hour + 10_000;
    history.observeDevice(device(start, {}, false));
    t.mock.timers.tick(60_000);
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.deepEqual((await read())?.intervals[0], {
      from: iso(start + 10_000),
      to: iso(start + 20_000),
      setpointC: 25,
      relayOn: false,
    });
    now += 60_000;
    t.mock.timers.tick(60_000);
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(await read(), null);
    history.observeDevice(device(start));
    assert.equal(await read(), null);
  } finally {
    await history.close();
  }
});

test('demo history contains both relay states, temperature points, and a connection gap', async () => {
  const history = await ThermostatHistoryStore.open(undefined, { demo: true, now: () => start });
  try {
    history.observeDevice(device(start));
    for (const period of ['day', 'week'] as const) {
      const graph = await history.query(deviceId, thermostatId, period);
      assert.ok(graph);
      assert.ok(graph.intervals.some(({ relayOn }) => relayOn === true));
      assert.ok(graph.intervals.some(({ relayOn }) => relayOn === false));
      assert.ok(graph.points.some(({ temperatureC }) => temperatureC === null));
      assert.ok(graph.points.some(({ temperatureC }) => temperatureC !== null));
      assert.equal(graph.intervals[0].from, graph.from);
      assert.equal(graph.intervals.at(-1)?.to, graph.to);
    }
  } finally {
    await history.close();
  }
});

test('a configured thermostat without observations still has a named graph', async () => {
  let now = start;
  const history = await ThermostatHistoryStore.open(undefined, { now: () => now });
  const unavailable = { sensorAvailable: false, available: false, actual: null };
  try {
    history.observeDevice(device(now, unavailable));
    now += 1_000;
    history.observeDevice(device(now, unavailable));
    const graph = await history.query(deviceId, thermostatId, 'day');
    assert.ok(graph);
    assert.equal(graph.thermostatName, 'Тёплый пол');
    assert.deepEqual(graph.points, []);
    assert.deepEqual(graph.intervals.at(-1), {
      from: iso(start),
      to: iso(now),
      setpointC: 25,
      relayOn: null,
    });
  } finally {
    await history.close();
  }
});

const databaseUrl = process.env.FCPLCN_HUB_TEST_DATABASE_URL;
test(
  'PostgreSQL history survives reopen and retains intervals crossing the week boundary',
  {
    skip: !databaseUrl,
  },
  async () => {
    assert.ok(databaseUrl);
    const schema = 'thermostat_test_' + randomBytes(8).toString('hex');
    const admin = new HubDatabase(databaseUrl);
    const database = new HubDatabase(databaseUrl, { schema });
    let history: ThermostatHistoryStore | undefined;
    let now = start - 30_000;
    try {
      await admin.query(`CREATE SCHEMA "${schema}"`);
      history = await ThermostatHistoryStore.open(database, { now: () => now });
      history.observeDevice(device(now, { actual: true }));
      now += 30_000;
      history.observeDevice(device(now, { actual: true }));
      now += 30_000;
      history.observeDevice(device(now, { actual: true }));
      await history.close();

      now += 30_000;
      history = await ThermostatHistoryStore.open(database, { now: () => now });
      history.observeDevice(device(now, { setpointC: 23 }));
      now += 30_000;
      history.observeDevice(device(now, { setpointC: 23 }));
      await history.close();

      now = start + 7 * 24 * hour;
      history = await ThermostatHistoryStore.open(database, { now: () => now });
      const graph = await history.query(deviceId, thermostatId, 'week');
      assert.ok(graph);
      assert.equal(graph.from, iso(start));
      assert.deepEqual(graph.intervals.slice(0, 3), [
        { from: iso(start), to: iso(start + 30_000), setpointC: 25, relayOn: true },
        { from: iso(start + 30_000), to: iso(start + 60_000), setpointC: null, relayOn: null },
        { from: iso(start + 60_000), to: iso(start + 90_000), setpointC: 23, relayOn: false },
      ]);
    } finally {
      await history?.close();
      await database.close();
      await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      await admin.close();
    }
  },
);

test('fresh thermostat reports are recorded after a backward clock correction', async () => {
  let now = start + hour;
  const history = await ThermostatHistoryStore.open(undefined, { now: () => now });
  try {
    history.observeDevice(device(now));
    now = start;
    history.observeDevice(device(now, { actual: true }));
    now += 10000;
    history.observeDevice(device(now, { actual: true }));
    assert.equal(
      (await history.query(deviceId, thermostatId, 'day'))?.intervals.at(-1)?.relayOn,
      true,
    );
  } finally {
    await history.close();
  }
});
