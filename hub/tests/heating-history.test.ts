/**
 * @file heating-history.test.ts
 * @brief Boiler and pump transition counts when telemetry has gaps.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { HeatingHistoryStore } from '../server/heating-history.js';
import type { HeatingMonitorState } from '../shared/monitoring.js';
import type { DeviceView } from '../shared/types.js';

const minute = 60_000;
const origin = Date.parse('2026-12-05T00:00:00Z');
const id = 'fcplcn-heating-test';
const iso = (time: number) => new Date(time).toISOString();

/** @brief Build a PLC snapshot with the fields required by this scenario. */
function device(
  at: number,
  patch: Partial<HeatingMonitorState> = {},
  generation = 1,
): DeviceView & { heatingReceivedAt: string } {
  return {
    id,
    name: 'Дом',
    room: 'Котельная',
    boardId: 'kincony-b8',
    firmwareVersion: 'test',
    bootId: 'boot',
    status: 'online',
    online: true,
    connectionGeneration: generation,
    lastSeenAt: iso(at),
    heatingReceivedAt: iso(at),
    uptimeSec: Math.max(0, Math.floor((at - origin) / 1000)),
    controllers: {},
    monitoring: {
      heating: {
        fresh: true,
        enabled: true,
        boilerAssigned: true,
        pumpAssigned: true,
        boilerActual: false,
        pumpActual: true,
        supplyTemperatureC: 52.3,
        returnTemperatureC: 45.1,
        pumpSupplyTemperatureC: 33.4,
        pumpReturnTemperatureC: 30.7,
        floorTemperatures: [{ id: 'bath', name: 'Ванная', temperatureC: 25.8 }],
        ...patch,
      },
    },
  };
}

test('heating counts relay and alarm transitions using accepted reports and leaves lost time unknown', async () => {
  let now = origin;
  const history = await HeatingHistoryStore.open(undefined, { now: () => now });
  const report = (
    seconds: number,
    patch: Partial<HeatingMonitorState> = {},
    alarm = false,
    generation = 1,
  ) => {
    now = origin + seconds * 1000;
    history.observeDevice(device(now, patch, generation), alarm);
  };
  try {
    report(0);
    report(9, { boilerActual: true }, true);
    report(10, { boilerActual: false, pumpAssigned: false, pumpActual: false }, true);
    report(12, { boilerActual: true }, true);
    report(15, { boilerActual: true }, true);
    history.observe({ broker: { connected: false, error: 'closed' }, devices: [device(now)] });

    // Replayed callback has no additional evidence, even if an online snapshot is available.
    history.observeDevice(device(now), false);
    now = origin + 20_000;
    history.observe({ broker: { connected: true, error: '' }, devices: [device(now)] });
    report(25, { boilerActual: true }, true, 2);
    report(30, { boilerActual: true }, true, 2);
    report(35, { boilerActual: true }, true, 3);
    report(40, { boilerActual: true }, true, 3);

    const graph = await history.query(id, 'day');
    assert.ok(graph);
    assert.ok(!graph.demo);
    assert.deepEqual(
      graph.intervals
        .slice(1)
        .map(({ from, to, boilerOn, pumpOn, alarmOn }) => [
          (Date.parse(from) - origin) / 1000,
          (Date.parse(to) - origin) / 1000,
          boilerOn,
          pumpOn,
          alarmOn,
        ]),
      [
        [0, 9, false, true, false],
        [9, 10, true, true, true],
        [10, 12, false, null, true],
        [12, 15, true, true, true],
        [15, 25, null, null, null],
        [25, 30, true, true, true],
        [30, 35, null, null, null],
        [35, 40, true, true, true],
      ],
    );
    assert.equal(graph.intervals[0].from, graph.from);
    assert.equal(graph.intervals.at(-1)?.to, graph.to);
    assert.deepEqual(
      graph.points.map(({ boilerSupplyC }) => boilerSupplyC),
      [52.3, null, 52.3, null, 52.3],
    );
    await history.removeDevice(id);
    assert.equal(await history.query(id, 'week'), null);
  } finally {
    await history.close();
  }
});

test('fresh heating reports are recorded after a backward clock correction', async () => {
  let now = origin + 3600000;
  const history = await HeatingHistoryStore.open(undefined, { now: () => now });
  try {
    history.observeDevice(device(now), false);
    now = origin;
    history.observeDevice(device(now, { boilerActual: true }), false);
    now += 10000;
    history.observeDevice(device(now, { boilerActual: true }), false);
    assert.equal((await history.query(id, 'day'))?.intervals.at(-1)?.boilerOn, true);
  } finally {
    await history.close();
  }
});

test('heating discards expired queued and replayed samples, then cleans up while idle', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  let now = origin;
  const history = await HeatingHistoryStore.open(undefined, { now: () => now });
  const read = () => history.query(id, 'week');
  try {
    history.observeDevice(device(now), false);
    now += 7 * 24 * 60 * minute + 1;
    t.mock.timers.tick(minute);
    await new Promise<void>((resolve) => setImmediate(resolve));
    history.observeDevice(device(origin), false);
    assert.equal(await read(), null);
    history.observeDevice(device(now), true);
    assert.equal((await read())?.points.length, 1);
    now += 7 * 24 * 60 * minute + 1;
    t.mock.timers.tick(minute);
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(await read(), null);
  } finally {
    await history.close();
  }
});

test('a short loss breaks only the affected temperature when actual reports continue', async () => {
  let now = origin;
  const history = await HeatingHistoryStore.open(undefined, { now: () => now });
  try {
    history.observeDevice(device(now), false);
    now += 20_000;
    history.observeDevice(
      device(now, {
        floorTemperatures: [{ id: 'bath', name: 'Ванная', temperatureC: null }],
      }),
      false,
    );
    now += 20_000;
    history.observeDevice(
      device(now, {
        floorTemperatures: [{ id: 'bath', name: 'Санузел', temperatureC: 26.1 }],
      }),
      false,
    );

    for (const period of ['day', 'week'] as const) {
      const graph = await history.query(id, period);
      assert.ok(graph);
      assert.deepEqual(graph.circuits, [{ id: 'bath', name: 'Санузел' }]);
      assert.deepEqual(
        graph.points.map(({ at }) => at),
        [origin, origin + 20_000, now].map(iso),
      );
      assert.deepEqual(
        graph.points.map(({ floor }) => floor[0].temperatureC),
        [25.8, null, 26.1],
      );
      assert.deepEqual(
        graph.points.map(({ boilerSupplyC }) => boilerSupplyC),
        [52.3, 52.3, 52.3],
      );
      assert.deepEqual(
        graph.points.map(({ pumpReturnC }) => pumpReturnC),
        [30.7, 30.7, 30.7],
      );
    }
  } finally {
    await history.close();
  }
});

test('weekly Heating reports use real samples at a lower resolution and end silent evidence', async () => {
  let now = origin;
  const history = await HeatingHistoryStore.open(undefined, { now: () => now });
  try {
    for (let index = 0; index <= 66; index++) {
      now = origin + index * 30_000;
      history.observeDevice(device(now, { supplyTemperatureC: 50 + index / 10 }), false);
    }
    // A report after an interval without Heating frames cannot extend old relay evidence.
    now += 60_000;
    history.observeDevice(device(now, { supplyTemperatureC: 62 }), false);
    const day = await history.query(id, 'day');
    const week = await history.query(id, 'week');
    assert.ok(day && week);
    assert.equal(day.sampleIntervalMs, 5 * minute);
    assert.equal(week.sampleIntervalMs, 30 * minute);
    assert.deepEqual(
      day.points.map(({ boilerSupplyC }) => boilerSupplyC),
      [50, 51, 52, 53, 54, 55, 56, null, 62],
    );
    assert.deepEqual(
      week.points.map(({ boilerSupplyC }) => boilerSupplyC),
      [50, 56, null, 62],
    );
    assert.deepEqual(week.intervals.at(-1), {
      from: iso(now - 60_000),
      to: iso(now),
      boilerOn: null,
      pumpOn: null,
      alarmOn: null,
    });
  } finally {
    await history.close();
  }
});

test('demo history seeds from readings available at query time and marks synthetic history', async () => {
  let now = origin;
  const store = await HeatingHistoryStore.open(undefined, { now: () => now, demo: true });
  try {
    store.observeDevice(
      device(now, {
        supplyTemperatureC: null,
        returnTemperatureC: null,
        pumpSupplyTemperatureC: null,
        pumpReturnTemperatureC: null,
        floorTemperatures: [{ id: 'bath', name: 'Санузел', temperatureC: null }],
      }),
      false,
    );
    now += 1_000;
    store.observeDevice(device(now), false);
    for (const period of ['day', 'week'] as const) {
      const graph = await store.query(id, period);
      assert.ok(graph?.demo);
      assert.ok(graph.points.filter(({ boilerSupplyC }) => boilerSupplyC !== null).length > 20);
      assert.ok(
        graph.points.some(({ at, floor }) => Date.parse(at) < origin && floor[0]?.temperatureC),
      );
      assert.ok(graph.intervals.some(({ alarmOn }) => alarmOn === true));
      assert.ok(graph.intervals.some(({ boilerOn }) => boilerOn === null));
    }
  } finally {
    await store.close();
  }
});
