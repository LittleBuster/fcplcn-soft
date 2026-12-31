/**
 * @file power-history.test.ts
 * @brief Phase changes and interruptions in the electrical supply timeline.
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { type TestContext } from 'node:test';
import { HubDatabase } from '../server/database.js';
import { PowerHistoryStore } from '../server/power-history.js';
import { HISTORY_PRUNE_INTERVAL_MS, HISTORY_WINDOW_MS } from '../shared/history-retention.js';
import type { PowerAlarmStatus } from '../src/engine-types.js';

const url = process.env.FCPLCN_HUB_TEST_DATABASE_URL;
const start = Date.now() - 3_600_000;

/** @brief Create an isolated power history fixture for this test. */
async function fixture(t: TestContext) {
  assert.ok(url);
  const schema = 'power_test_' + randomUUID().replaceAll('-', '');
  const admin = new HubDatabase(url);
  const database = new HubDatabase(url, { schema });
  await admin.query(`CREATE SCHEMA "${schema}"`);
  let now = start;
  let store = await PowerHistoryStore.open(database, () => now);
  t.after(async () => {
    await store.close();
    await database.close();
    await admin.query(`DROP SCHEMA "${schema}" CASCADE`);
    await admin.close();
  });
  const rows = async () =>
    (
      await database.query(
        'SELECT * FROM hub_power_intervals ORDER BY device_id, line_id, start_ms',
      )
    ).rows;
  function record(
    offset: number,
    phases: (boolean | null)[],
    options: {
      id?: string;
      enabled?: boolean;
      alarm?: boolean;
      generation?: number;
      bootId?: string;
      uptimeMs?: number;
      inputs?: string[];
    } = {},
  ) {
    now = start + offset;
    const data: PowerAlarmStatus = {
      enabled: options.enabled ?? true,
      bootId: options.bootId ?? 'boot-1',
      uptimeMs: options.uptimeMs ?? offset + 100,
      items: [
        {
          id: 'mains',
          name: 'Этаж',
          notify: false,
          inputIds: options.inputs ?? phases.map((_, index) => 'input' + index),
          phasePresent: phases,
          phaseAlarms: phases.map((value) =>
            value === null ? null : value === false && options.alarm === true,
          ),
        },
      ],
    };
    store.record(
      options.id ?? 'plc',
      'Щит',
      data,
      new Date(now).toISOString(),
      options.generation ?? 1,
    );
  }
  return {
    record,
    rows,
    get store() {
      return store;
    },
    advance(ms: number) {
      now += ms;
    },
    async reopen() {
      await store.close();
      store = await PowerHistoryStore.open(database, () => now);
    },
  };
}

test(
  'power history preserves raw phases, confirmed alarms and unknowns even with notifications off',
  { skip: !url },
  async (t) => {
    const f = await fixture(t);
    f.record(0, [true, true, true]);
    f.record(15000, [true, true, true]);
    f.record(20000, [true, false, null]);
    f.record(23000, [true, false, null], { alarm: true });
    f.record(29000, [true, true, true]);
    f.record(31000, [true, true, true]);
    await f.reopen();
    const records = await f.rows();
    assert.deepEqual(
      records.map((row) => [
        Number(row.start_ms) - start,
        Number(row.end_ms) - start,
        row.phase_present,
        row.phase_alarms,
      ]),
      [
        [0, 20000, [true, true, true], [false, false, false]],
        [20000, 23000, [true, false, null], [false, false, null]],
        [23000, 29000, [true, false, null], [false, true, null]],
        [29000, 31000, [true, true, true], [false, false, false]],
      ],
    );
    assert.equal(records[0].line_name, 'Этаж');
    assert.equal(records[0].device_name, 'Щит');
    const history = await f.store.query('plc', 'mains', 'day');
    assert.ok(history);
    assert.equal(history.intervals.length, 4);
    assert.equal(history.truncated, false);
    assert.deepEqual(history.intervals[1], {
      from: new Date(start + 20000).toISOString(),
      to: new Date(start + 23000).toISOString(),
      phases: [true, false, null],
    });
    assert.equal(await f.store.query('plc', 'other', 'day'), null);
    f.record(32000, [true], { id: 'second' });
    f.record(33000, [true]);
    f.store.observe({ broker: { connected: false, error: 'offline' }, devices: [] });
    await f.store.removeDevice('plc');
    assert.deepEqual(
      (await f.rows()).map((row) => row.device_id),
      ['second'],
    );
  },
);

test(
  'power never interpolates across missing reports, disconnects, reboots or input changes',
  { skip: !url },
  async (t) => {
    const f = await fixture(t);
    f.record(0, [true]);
    f.record(60000, [true]);
    f.record(61000, [true], { generation: 2 });
    f.record(63000, [true], { generation: 2, bootId: 'boot-2' });
    f.store.observe({ broker: { connected: false, error: 'offline' }, devices: [] });
    f.record(64000, [true], { generation: 2, bootId: 'boot-2' });
    f.record(65000, [true], { generation: 2, bootId: 'boot-2', inputs: ['input2'] });
    f.record(66000, [null], { generation: 2, bootId: 'boot-2', enabled: false });
    await f.reopen();
    const records = await f.rows();
    assert.deepEqual(
      records.map((row) => [Number(row.start_ms) - start, Number(row.end_ms) - start]),
      [
        [0, 0],
        [60000, 60000],
        [61000, 61000],
        [63000, 63000],
        [64000, 65000],
        [65000, 66000],
        [66000, 66000],
      ],
    );
    assert.deepEqual(records.at(-2)?.input_ids, ['input2']);
    assert.equal(records.at(-1)?.enabled, false);
  },
);

test(
  'startup, idle pruning and late flush retain only the last seven days of power reports',
  { skip: !url },
  async (t) => {
    const f = await fixture(t);
    f.record(0, [true]);
    f.record(20000, [false]);
    f.record(40000, [false]);
    await f.reopen();
    f.advance(HISTORY_WINDOW_MS - 10000);
    await f.reopen();
    assert.deepEqual(
      (await f.rows()).map((row) => Number(row.start_ms) - start),
      [20000],
    );
    t.mock.timers.enable({ apis: ['setInterval'] });
    await f.reopen();
    f.record(HISTORY_WINDOW_MS + 30000, [true]);
    f.advance(HISTORY_WINDOW_MS + 1);
    t.mock.timers.tick(HISTORY_PRUNE_INTERVAL_MS);
    await f.store.close();
    assert.deepEqual(await f.rows(), []);
  },
);

test(
  'clock rollback starts a new power interval while stale uptime is rejected',
  { skip: !url },
  async (t) => {
    const f = await fixture(t);
    f.record(3600000, [true], { uptimeMs: 2000 });
    f.record(0, [false], { uptimeMs: 3000 });
    f.record(3000, [true], { uptimeMs: 2500 });
    f.record(5000, [false], { uptimeMs: 4000 });
    await f.reopen();
    const records = await f.rows();
    assert.deepEqual(
      records.map((row) => [
        Number(row.start_ms) - start,
        Number(row.end_ms) - start,
        row.phase_present,
      ]),
      [
        [0, 5000, [false]],
        [3600000, 3600000, [true]],
      ],
    );
  },
);
