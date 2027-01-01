/**
 * @file runtime-history.test.ts
 * @brief Runtime accounting from confirmed relay states within a rolling day.
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { HubDatabase } from '../server/database.js';
import { RuntimeHistoryStore } from '../server/runtime-history.js';
import { HISTORY_PRUNE_INTERVAL_MS, HISTORY_WINDOW_MS } from '../shared/history-retention.js';
import type { ControllerView } from '../shared/types.js';

const url = process.env.FCPLCN_HUB_TEST_DATABASE_URL;
const start = Date.UTC(2026, 1, 1);
const id = 'fcplcn-test';

/** @brief Build a timestamped runtime history sample for period and gap checks. */
function report(
  ms: number,
  actual: boolean | null,
  kind: ControllerView['kind'] = 'lights',
  changes: Record<string, unknown> = {},
): ControllerView {
  const item = {
    id: 'a',
    name: 'Оборудование',
    relayId: 'rly-0/1',
    enabled: true,
    available: true,
    actual,
    state: !actual,
    valveActual: !actual,
    pumpRelayId: 'rly-0/2',
    pumpActual: actual,
    ...changes,
  };
  return {
    kind,
    fresh: true,
    receivedAt: new Date(start + ms).toISOString(),
    data: { bootId: 'boot', uptimeMs: ms, enabled: true, items: [item] },
  };
}

test('runtime uses actual relay feedback, irrigation per rule and pump only, and clips the rolling day', async (t) => {
  let now = start;
  const store = await RuntimeHistoryStore.open(undefined, () => now);
  t.after(() => store.close());
  for (const ms of [0, 500, 700, 1100]) {
    now = start + ms;
    for (const kind of ['lights', 'sockets', 'irrigation', 'tanks'] as const) {
      store.record(
        id,
        1,
        report(ms, ms >= 500 && ms < 1100, kind, kind === 'tanks' ? { actual: false } : {}),
      );
    }
  }
  now = start + 86_400_000 + 600;
  const week = await store.query(id, 'week');
  const day = await store.query(id, 'day');
  assert.deepEqual(week?.outputs.map((o) => o.kind).sort(), [
    'irrigation',
    'lights',
    'sockets',
    'tanks',
  ]);
  assert.equal(day?.outputs.length, 4);
  for (const row of week!.outputs)
    assert.deepEqual([row.observedMs, row.onMs, row.starts], [1100, 600, 1]);
  for (const row of day!.outputs)
    assert.deepEqual([row.observedMs, row.onMs, row.starts], [500, 500, 0]);
  assert.equal(await store.query('another', 'day'), null);
});

test('missing feedback, stale gaps, new wiring, lost connections or a changed PLC boot break continuity', async (t) => {
  let now = start;
  const store = await RuntimeHistoryStore.open(undefined, () => now);
  t.after(() => store.close());
  const add = (
    ms: number,
    state: boolean | null,
    change: Record<string, unknown> = {},
    generation = 1,
    boot = 'boot',
  ) => {
    now = start + ms;
    const packet = report(ms, state, 'lights', change);
    packet.data.bootId = boot;
    store.record(id, generation, packet);
  };
  add(0, true);
  add(1000, true);
  add(2000, null);
  add(3000, true);
  add(4000, false, { available: false });
  add(5000, false);
  add(6000, true, {}, 2);
  add(7000, false, {}, 2, 'next');
  add(8000, true, {}, 2, 'next');
  add(9000, true, { relayId: 'rly-0/2' }, 2, 'next');
  add(59000, true, { relayId: 'rly-0/2' }, 2, 'next');
  store.observe({ devices: [], broker: { connected: false, error: null } });
  add(60000, true, { relayId: 'rly-0/2' }, 2, 'next');
  add(61000, false, { relayId: 'rly-0/2' }, 2, 'next');
  assert.deepEqual((await store.query(id, 'day'))?.outputs, [
    { kind: 'lights', id: 'a', name: 'Оборудование', observedMs: 3000, onMs: 2000, starts: 1 },
  ]);
  await store.removeDevice(id);
  assert.equal(await store.query(id, 'week'), null);
});

for (const postgres of [false, true]) {
  test(
    `runtime counts overlapping clock corrections once per output (${postgres ? 'PostgreSQL' : 'demo'})`,
    { skip: postgres && !url },
    async (t) => {
      let db: HubDatabase | undefined;
      if (postgres) {
        const schema = 'runtime_test_' + randomUUID().replaceAll('-', '');
        const admin = new HubDatabase(url!);
        await admin.query('CREATE SCHEMA "' + schema + '"');
        db = new HubDatabase(url!, { schema });
        t.after(async () => {
          await db!.close();
          await admin.query('DROP SCHEMA "' + schema + '" CASCADE');
          await admin.close();
        });
      }
      let now = start;
      let uptime = 0;
      const open = () => RuntimeHistoryStore.open(db, () => now);
      let store = await open();
      t.after(() => store.close());
      const add = (ms: number, on: boolean) => {
        now = start + ms;
        uptime += 30_000;
        for (const kind of ['lights', 'sockets'] as const) {
          const packet = report(ms, kind === 'lights' ? on : !on, kind);
          packet.data.uptimeMs = uptime;
          store.record(id, 1, packet);
        }
      };
      const check = async (observed: number, on: number, starts: number) => {
        const outputs = (await store.query(id, 'day'))!.outputs;
        assert.equal(outputs.length, 2);
        for (const row of outputs) {
          assert.equal(row.observedMs, observed);
          assert.equal(row.onMs, row.kind === 'lights' ? on : observed - on);
          assert.equal(row.starts, row.kind === 'lights' ? starts : 0);
        }
      };
      // The corrected run overlaps both an on interval and a previous transition.
      add(0, false);
      add(30_000, true);
      add(60_000, true);
      add(90_000, true);
      await check(90_000, 60_000, 1);
      if (db) {
        await store.close();
        store = await open();
      }
      add(20_000, false);
      add(50_000, false);
      add(80_000, false);
      add(110_000, true);
      add(140_000, true);
      await check(140_000, 30_000, 1);
      now = start + 86_400_000 + 60_000;
      await check(80_000, 30_000, 1);
      if (db) {
        // All three pre-cutoff rows must not be rewritten to the same primary key.
        now = start + HISTORY_WINDOW_MS + 20_000;
        await store.close();
        store = await open();
        const report = await store.query(id, 'week');
        assert.equal(report?.outputs[0].observedMs, 120_000);
      }
    },
  );
}

test('a one-minute clock correction cannot produce more than a day of runtime', async (t) => {
  let now = start;
  const store = await RuntimeHistoryStore.open(undefined, () => now);
  t.after(() => store.close());
  const day = 86_400_000;
  for (let ms = 0; ms <= day + 60_000; ms += 30_000) {
    const wall = ms > day / 2 ? ms - 60_000 : ms;
    now = start + wall;
    const packet = report(wall, true);
    packet.data.uptimeMs = ms;
    store.record(id, 1, packet);
  }
  const total = (await store.query(id, 'day'))!.outputs[0];
  assert.deepEqual([total.observedMs, total.onMs], [day, day]);
});

test(
  'PostgreSQL runtime survives restart without filling downtime, clips partial windows and expires while idle',
  { skip: !url },
  async (t) => {
    const schema = 'runtime_test_' + randomUUID().replaceAll('-', '');
    const admin = new HubDatabase(url!);
    await admin.query('CREATE SCHEMA "' + schema + '"');
    const db = new HubDatabase(url!, { schema });
    let now = start;
    const open = () => RuntimeHistoryStore.open(db, () => now);
    let store = await open();
    t.after(async () => {
      await store.close();
      await db.close();
      await admin.query('DROP SCHEMA "' + schema + '" CASCADE');
      await admin.close();
    });
    const add = (ms: number, on: boolean) => {
      now = start + ms;
      store.record(id, 1, report(ms, on));
    };
    add(0, false);
    add(500, true);
    add(2000, true);
    await store.close();
    t.mock.timers.enable({ apis: ['setInterval'] });
    store = await open();
    add(4000, true);
    add(6000, false);
    const week = await store.query(id, 'week');
    assert.deepEqual(week?.outputs, [
      { kind: 'lights', id: 'a', name: 'Оборудование', observedMs: 4000, onMs: 3500, starts: 1 },
    ]);
    now = start + 86_400_000 + 1000;
    assert.deepEqual((await store.query(id, 'day'))?.outputs, [
      { kind: 'lights', id: 'a', name: 'Оборудование', observedMs: 3000, onMs: 3000, starts: 0 },
    ]);
    now = start + HISTORY_WINDOW_MS + 1000;
    await store.close();
    store = await open();
    assert.equal(
      (await db.query('SELECT min(start_ms) AS first FROM hub_runtime_intervals')).rows[0].first,
      String(start + 1000),
    );
    store.record('other', 1, report(now - start, false));
    await store.query('other', 'week');
    await store.removeDevice('other');
    assert.equal(await store.query('other', 'week'), null);
    now += 7000;
    t.mock.timers.tick(HISTORY_PRUNE_INTERVAL_MS);
    await store.close();
    assert.equal((await db.query('SELECT * FROM hub_runtime_intervals')).rowCount, 0);
  },
);
