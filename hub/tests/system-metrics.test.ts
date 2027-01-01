/**
 * @file system-metrics.test.ts
 * @brief Host counter deltas, sampling gaps and resets.
 */
/** System monitor sampling, gaps, aggregation, retention and remote access boundaries. */
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, readdir, rm, rmdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { HubDatabase } from '../server/database.js';
import { applyHubMigrations } from '../server/migrations.js';
import { cloudPermitted } from '../shared/cloud.js';
import { HISTORY_WINDOW_MS } from '../shared/history-retention.js';
import { hostSnapshot, systemSample } from '../shared/node/host-resources.js';
import { SystemMetrics } from '../shared/node/system-metrics.js';
import {
  liveIntervalMs,
  liveWindowMs,
  systemMetricsPath,
  systemPeriod,
} from '../shared/system-metrics.js';

const raw = {
  system: 'linux',
  cores: 8,
  memoryTotal: 1024,
  memoryAvailable: 256,
  diskTotal: 10240,
  diskAvailable: 5120,
  diskReadBytes: 15000,
  diskWrittenBytes: 30000,
};

test('host counters need two distinct fresh samples, never extrapolate resets or gaps', () => {
  const at = Date.now();
  const first = hostSnapshot({ ...raw, at }, at)!;
  assert.equal(first.cpuPercent, null);
  const second = hostSnapshot(
    { ...raw, at: at + 15000, cpuPercent: 27, diskReadBytes: 30000, diskWrittenBytes: 60000 },
    at + 15000,
  )!;
  assert.equal(systemSample(first).readBps, null);
  assert.equal(systemSample(second, first).readBps, 1000);
  assert.equal(systemSample(second, first).writeBps, 2000);
  assert.equal(systemSample(second, first).cpuPercent, 27);
  assert.equal(systemSample(second, first).memoryPercent, 75);
  assert.equal(systemSample(second, first).diskPercent, 50);
  assert.equal(systemSample({ ...second, diskReadBytes: 0 }, first).readBps, null);
  assert.equal(systemSample({ ...second, at: at + 90_000 }, first).writeBps, null);
  assert.equal(systemSample(second, second).writeBps, null);
  assert.equal(hostSnapshot(first, at + 60_000), undefined);
  assert.equal(hostSnapshot(first, at - 60_000), undefined);
  assert.equal(hostSnapshot({ ...first, diskTotal: 0 }, at), undefined);
  assert.equal(hostSnapshot({ ...first, memoryAvailable: 2048 }, at), undefined);
});

test('only a web administrator may request a single supported metrics period over the uplink', () => {
  const actor = { userId: 'owner1', role: 'owner' as const };
  assert.equal(systemPeriod(new URLSearchParams()), 'hour');
  assert.equal(systemPeriod(new URLSearchParams('period=live')), 'live');
  assert.equal(systemPeriod(new URLSearchParams('period=week&period=day')), undefined);
  assert.equal(systemPeriod(new URLSearchParams('period=month')), undefined);
  const body = { period: 'day' };
  assert.ok(cloudPermitted(actor, 'GET', systemMetricsPath, body));
  assert.ok(cloudPermitted(actor, 'GET', systemMetricsPath, { period: 'live' }));
  for (const role of ['operator', 'viewer'] as const)
    assert.ok(!cloudPermitted({ ...actor, role }, 'GET', systemMetricsPath, body));
  assert.ok(!cloudPermitted({ ...actor, source: 'telegram' }, 'GET', systemMetricsPath, body));
  assert.ok(!cloudPermitted(actor, 'GET', systemMetricsPath, { ...body, path: '/' }));
  assert.ok(!cloudPermitted(actor, 'POST', systemMetricsPath, body));
  assert.ok(!cloudPermitted(actor, 'GET', systemMetricsPath, { period: 'year' }));
});

test('managed sampler uses only its host status file, deduplicates and groups by interval', async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), 'fcplcn-metrics-'));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  await mkdir(join(dataDir, 'status'));
  const metrics = new SystemMetrics('hub', { dataDir, webUpdateDir: dataDir });
  const file = join(dataDir, 'status', 'host-metrics.json');
  await metrics.collect();
  const missing = await metrics.view('hour');
  assert.equal(missing.hostUnavailable, true);
  assert.equal(missing.current, null);
  assert.deepEqual(missing.points, []);
  const at = Date.now() - 30000;
  await writeFile(file, JSON.stringify({ ...raw, at, cpuPercent: 20 }));
  await metrics.collect();
  await metrics.collect();
  await writeFile(file, JSON.stringify({ ...raw, at: at + 15000, cpuPercent: 40 }));
  await metrics.collect();
  const result = await metrics.view('hour');
  assert.equal(result.hostUnavailable, false);
  assert.equal(result.points.length, 2);
  assert.equal(result.current?.cores, 8);
  assert.equal(result.current?.readBps, 0);
  assert.equal(result.points[0].cpuPercent, 20);
  assert.equal(result.points[1].cpuPercent, 40);
  assert.equal((await metrics.view('week')).intervalMs, 1_800_000);
  await metrics.close();
});

test('live requests share one bounded stream, separate from database sampling and host update requests', async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), 'fcplcn-live-'));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const requests = join(dataDir, 'requests');
  const status = join(dataDir, 'status');
  await Promise.all([mkdir(status), mkdir(requests)]);
  const signal = join(requests, 'metrics-live');
  const feed = join(status, 'host-metrics-live.json');
  const background = join(status, 'host-metrics.json');
  const queries: string[] = [];
  const metrics = new SystemMetrics(
    'cloud',
    { dataDir, webUpdateDir: dataDir },
    {
      async query(text) {
        queries.push(text);
        return { rows: [] };
      },
    },
  );
  t.after(() => metrics.close());
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const start = Date.now();
  await writeFile(background, JSON.stringify({ ...raw, at: start, cpuPercent: 16 }));
  await metrics.collect();
  assert.deepEqual(await readdir(requests), []);
  const before = queries.length;
  const initial = await metrics.view('live');
  assert.equal(initial.current?.cpuPercent, 16);
  assert.deepEqual(initial.points, []);
  assert.deepEqual(await readdir(requests), ['metrics-live']);
  await rmdir(signal);
  const count = liveWindowMs / liveIntervalMs;
  for (let i = 1; i <= count + 1; i++) {
    t.mock.timers.tick(liveIntervalMs);
    await writeFile(
      feed,
      JSON.stringify({
        ...raw,
        at: Date.now(),
        cpuPercent: 45,
        diskReadBytes: 15000 + i * 4000,
      }),
    );
    const [one, two] = await Promise.all([metrics.view('live'), metrics.view('live')]);
    assert.deepEqual(one, two);
    assert.equal(one.intervalMs, 2000);
    assert.equal(one.current?.cpuPercent, 45);
    assert.equal(one.current?.readBps, i === 1 ? null : 2000);
    assert.equal(one.points.length, Math.min(i, count));
    assert.ok(one.points.every((p) => p.at > one.now - liveWindowMs));
    await rmdir(signal);
    await metrics.view('live');
    assert.deepEqual(await readdir(requests), []);
  }
  assert.equal(queries.length, before, 'live samples never query or write PostgreSQL');
  assert.equal((await metrics.view('hour')).current?.cpuPercent, 16);
  assert.deepEqual(await readdir(requests), []);
  t.mock.timers.tick(liveWindowMs + 1);
  const restarted = await metrics.view('live');
  assert.equal(restarted.current, null);
  assert.deepEqual(restarted.points, []);
  for (let i = 0; i < 4; i++) {
    t.mock.timers.tick(liveIntervalMs);
    await metrics.view('live');
  }
  assert.equal((await metrics.view('live')).hostUnavailable, true);
  t.mock.timers.tick(liveIntervalMs);
  await writeFile(feed, JSON.stringify({ ...raw, at: Date.now(), cpuPercent: 25 }));
  const recovered = await metrics.view('live');
  assert.equal(recovered.hostUnavailable, false);
  assert.equal(recovered.current?.readBps, null);
  assert.equal(recovered.points.length, 1);
});

const databaseUrl = process.env.FCPLCN_HUB_TEST_DATABASE_URL;
test(
  'PostgreSQL bounds each response and retains only a week across restarts',
  { skip: !databaseUrl },
  async (t) => {
    const schema = 'metrics_test_' + randomBytes(8).toString('hex');
    const db = new HubDatabase(databaseUrl!, { schema });
    await db.query('CREATE SCHEMA ' + schema);
    t.after(async () => {
      await db.query('DROP SCHEMA ' + schema + ' CASCADE');
      await db.close();
    });
    await applyHubMigrations(db, 'systemMetrics');
    const now = Date.now();
    await db.query(
      `INSERT INTO hub_system_metrics SELECT t, 25, 50, 80, NULL, 890
    FROM generate_series($1::bigint,$2::bigint,15000) t`,
      [now - HISTORY_WINDOW_MS - 15000, now - 15000],
    );
    const config = { dataDir: tmpdir() };
    const writer = new SystemMetrics('hub', config, db);
    await writer.collect();
    await writer.close();
    const reader = new SystemMetrics('hub', config, db);
    for (const [period, count] of [
      ['hour', 240],
      ['day', 288],
      ['week', 336],
    ] as const) {
      const { points, current } = await reader.view(period);
      assert.ok(points.length >= count - 1 && points.length <= count + 1);
      assert.equal(current, null);
      assert.equal(points[0].cpuPercent, 25);
      assert.equal(points[0].readBps, null);
      assert.equal(points[0].writeBps, 890);
      assert.ok(points[0].at > now - HISTORY_WINDOW_MS);
      assert.ok(points.every((p, i) => !i || p.at > points[i - 1].at));
    }
    assert.equal(
      (
        await db.query('SELECT 1 FROM hub_system_metrics WHERE at_ms <= $1', [
          now - HISTORY_WINDOW_MS,
        ])
      ).rowCount,
      0,
    );
  },
);
