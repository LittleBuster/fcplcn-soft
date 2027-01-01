/**
 * @file runtime-history.ts
 * @brief Runtime is measured between consecutive live PLC reports, never from commands or polling.
 */
import { itemName, rows } from '../shared/controller-items.js';
import { HISTORY_WINDOW_MS } from '../shared/history-retention.js';
import type { HistoryPeriod } from '../shared/history-routes.js';
import { log } from '../shared/node/service-log.js';
import type { ControllerView } from '../shared/types.js';
import type { EngineSnapshot } from '../src/engine-types.js';
import type { HubDatabase, HubSql } from './database.js';
import { scheduleHistoryCleanup } from './history-cleanup.js';
import { applyHubMigrations } from './migrations.js';

type Kind = 'lights' | 'sockets' | 'irrigation' | 'tanks';
type Output = { kind: Kind; id: string; name: string };
type Total = Output & { observedMs: number; onMs: number; starts: number };
type Interval = Output & {
  device: string;
  relay: string;
  start: number;
  end: number;
  running: boolean;
  started: boolean;
};
type Track = {
  boot: string;
  generation: number;
  uptime: number;
  at: number;
  items: Map<string, Interval>;
};

const day = 86_400_000;
const maxGap = 45_000;
const maxPending = 32_768;
const maxOutputs = 64; // Four controllers, up to 16 items each.
const write = `
  INSERT INTO hub_runtime_intervals (device_id, kind, item_id, name, start_ms, end_ms, running, started)
    SELECT device, kind, id, name, "start", "end", running, started
    FROM jsonb_to_recordset($1::jsonb) AS r(device text, kind text, id text, name text,
      "start" bigint, "end" bigint, running boolean, started boolean)
  ON CONFLICT (device_id, kind, item_id, start_ms) DO UPDATE SET
    name = excluded.name, end_ms = excluded.end_ms,
    running = excluded.running, started = excluded.started
  WHERE excluded.end_ms >= hub_runtime_intervals.end_ms`;

// Clock corrections can leave overlapping observations, including across hub restarts.
// Walk each output backwards, letting the furthest confirmed end own the overlap.
// Use the full running minimum because one observation can enclose several others.
const totals = `
  WITH measured AS (
    SELECT *, min(start_ms) OVER (
      PARTITION BY kind, item_id ORDER BY end_ms DESC, start_ms DESC
      ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING
    ) AS covered_from
    FROM hub_runtime_intervals WHERE device_id = $1 AND end_ms > $2 AND start_ms <= $3
  ), clipped AS (
    SELECT *, least(end_ms,$3,covered_from) - greatest(start_ms,$2) AS duration
    FROM measured WHERE covered_from IS NULL OR greatest(start_ms,$2) < covered_from
  )
  SELECT kind, id, name, "observedMs", "onMs", starts FROM (
    SELECT DISTINCT ON (kind, item_id) kind, item_id AS id, name, end_ms,
      (sum(duration) OVER w)::float8 AS "observedMs",
      (sum(CASE WHEN running THEN duration ELSE 0 END) OVER w)::float8 AS "onMs",
      (count(*) FILTER (WHERE started AND start_ms >= $2) OVER w)::int AS starts
    FROM clipped
    WINDOW w AS (PARTITION BY kind, item_id)
    ORDER BY kind, item_id, end_ms DESC, start_ms DESC
  ) AS summary ORDER BY end_ms DESC, kind, id LIMIT $4`;

/** @brief Discard runtime intervals outside the retention window. */
async function prune(db: HubSql, cutoff: number) {
  await db.query('DELETE FROM hub_runtime_intervals WHERE end_ms <= $1', [cutoff]);
  // Only the winning interval can cover the cutoff. Discard contained rows
  // before moving the primary key, including a possible start exactly at cutoff.
  await db.query(
    `DELETE FROM hub_runtime_intervals AS r WHERE r.start_ms <= $1 AND EXISTS (
       SELECT 1 FROM hub_runtime_intervals AS n
       WHERE (n.device_id, n.kind, n.item_id) = (r.device_id, r.kind, r.item_id)
         AND n.start_ms <= $1 AND (n.end_ms, n.start_ms) > (r.end_ms, r.start_ms)
     )`,
    [cutoff],
  );
  await db.query(
    'UPDATE hub_runtime_intervals SET start_ms=$1, started=false WHERE start_ms < $1 AND end_ms > $1',
    [cutoff],
  );
}

/** @brief Measure equipment runtime from consecutive confirmed device reports. */
export class RuntimeHistoryStore {
  private readonly tracks = new Map<string, Track>();
  private readonly pending = new Map<string, Interval>();
  private readonly removing = new Set<string>();
  private readonly stopCleanup: () => Promise<void>;
  private writing?: Promise<void>;
  private retryAt = 0;
  private closed = false;

  /** @brief Recover retained equipment usage intervals. */
  static async open(db?: HubDatabase, now = Date.now) {
    await db?.transaction(async (sql) => {
      await sql.query('SELECT pg_advisory_xact_lock(884065)');
      await applyHubMigrations(sql, 'runtimeHistory');
      await prune(sql, now() - HISTORY_WINDOW_MS);
    });
    return new RuntimeHistoryStore(db, now);
  }

  /** @brief Prune pending and stored operating intervals using the same clock. */
  private constructor(
    private readonly db: HubDatabase | undefined,
    private readonly now: () => number,
  ) {
    this.stopCleanup = scheduleHistoryCleanup(async () => {
      const cutoff = now() - HISTORY_WINDOW_MS;
      for (const [key, row] of this.pending) if (row.end <= cutoff) this.pending.delete(key);
      if (db) await prune(db, cutoff);
    });
  }

  /** @brief Accept current controller observations for runtime tracking. */
  record(device: string, generation: number, report: ControllerView) {
    if (this.closed || this.removing.has(device)) return;
    const { kind, data } = report;
    if (kind !== 'lights' && kind !== 'sockets' && kind !== 'tanks' && kind !== 'irrigation')
      return;
    const key = device + '/' + kind;
    const at = Date.parse(report.receivedAt);
    const age = this.now() - at;
    const { bootId: boot, uptimeMs: uptime } = data;
    if (
      !report.fresh ||
      !Number.isFinite(age) ||
      age < 0 ||
      age > maxGap ||
      typeof boot !== 'string' ||
      typeof uptime !== 'number' ||
      !Number.isSafeInteger(uptime)
    ) {
      this.tracks.delete(key);
      return;
    }
    const last = this.tracks.get(key);
    const same = last?.boot === boot && last.generation === generation;
    if (same && uptime <= last.uptime) return;
    const continuous =
      same && at > last.at && at - last.at <= maxGap && uptime - last.uptime <= maxGap;
    const items = new Map<string, Interval>();
    const list = rows(data.items);
    // Duplicate IDs or an unavailable controller break continuity for the entire report.
    if (
      data.enabled === true &&
      !data.error &&
      new Set(list.map((item) => item.id)).size === list.length
    ) {
      for (const item of list) {
        const { id } = item;
        const relay = kind === 'tanks' ? item.pumpRelayId : item.relayId;
        // A shared valve can be open even when this particular watering rule is idle.
        const running = kind === 'tanks' ? item.pumpActual : item.actual;
        if (
          typeof id !== 'string' ||
          typeof relay !== 'string' ||
          !relay ||
          relay.length > 32 ||
          typeof running !== 'boolean' ||
          item.error ||
          item.enabled === false ||
          (kind !== 'irrigation' && item.available !== true)
        )
          continue;
        const prior = continuous ? last.items.get(id) : undefined;
        const previous = prior?.relay === relay ? prior : undefined;
        const extend = previous && previous.running === running && at - previous.start < day;
        if (previous && !extend) this.queue({ ...previous, end: at });
        const row = {
          device,
          kind,
          id,
          relay,
          running,
          name: itemName(item),
          end: at,
          start: extend ? previous.start : at,
          started: extend ? previous.started : running && previous?.running === false,
        };
        items.set(id, row);
        this.queue(row);
      }
    }
    this.tracks.set(key, { boot, generation, uptime, at, items });
  }

  /** @brief Serialize persistence of updated intervals. */
  private queue(row: Interval) {
    const key = [row.device, row.kind, row.id, row.start].join('/');
    if ((this.pending.get(key)?.end ?? -Infinity) > row.end) return;
    if (this.pending.size >= maxPending && !this.pending.has(key))
      this.pending.delete(this.pending.keys().next().value!);
    this.pending.set(key, row);
  }

  /** @brief Advance runtime only across valid consecutive reports. */
  observe(snapshot: Pick<EngineSnapshot, 'broker' | 'devices'>) {
    if (this.closed) return;
    const fresh = new Set<string>();
    for (const device of snapshot.devices) {
      if (!snapshot.broker.connected || !device.online) continue;
      for (const report of Object.values(device.controllers)) {
        if (report?.fresh) fresh.add(device.id + '/' + report.kind);
      }
    }
    for (const key of this.tracks.keys()) if (!fresh.has(key)) this.tracks.delete(key);
    void this.flush();
  }

  /** @brief Wait for pending runtime writes. */
  private async flush() {
    if (this.writing) return this.writing;
    if (!this.db || !this.pending.size || this.now() < this.retryAt) return;
    const cutoff = this.now() - HISTORY_WINDOW_MS;
    const batch = [...this.pending].filter(([, row]) => row.end > cutoff);
    if (!batch.length) return;
    this.writing = this.db
      .query(write, [JSON.stringify(batch.map(([, row]) => row))])
      .then(() => {
        for (const [key, row] of batch) if (this.pending.get(key) === row) this.pending.delete(key);
        this.retryAt = 0;
      })
      .catch(() => {
        if (!this.retryAt) log.error('DATABASE', 'Не удалось записать наработку оборудования.');
        this.retryAt = this.now() + 5000;
      })
      .finally(() => {
        this.writing = undefined;
      });
    return this.writing;
  }

  // The simulator has no PostgreSQL. Retain the same bounded interval buffer in memory.
  /** @brief Prepare synthetic runtime history for a demonstration. */
  private demo(device: string, from: number, to: number) {
    const totals = new Map<string, Total>();
    const coveredFrom = new Map<string, number>();
    const intervals = [...this.pending.values()]
      .filter((row) => row.device === device && row.end > from && row.start <= to)
      .sort((a, b) => b.end - a.end || b.start - a.start);
    for (const row of intervals) {
      const { kind, id, name } = row;
      const key = kind + '/' + id;
      const covered = coveredFrom.get(key) ?? Infinity;
      if (Math.max(row.start, from) >= covered) continue;
      coveredFrom.set(key, row.start);
      const value = totals.get(key) ?? { kind, id, name, onMs: 0, observedMs: 0, starts: 0 };
      const duration = Math.min(row.end, to, covered) - Math.max(row.start, from);
      value.observedMs += duration;
      if (row.running) value.onMs += duration;
      if (row.started && row.start >= from) value.starts++;
      totals.set(key, value);
    }
    return [...totals.values()].slice(0, maxOutputs);
  }

  /** @brief Return measured activity within the selected period. */
  async query(device: string, period: HistoryPeriod) {
    await this.writing;
    await this.flush();
    const to = this.now();
    const from = to - (period === 'day' ? day : HISTORY_WINDOW_MS);
    const outputs = this.db
      ? (await this.db.query<Total>(totals, [device, from, to, maxOutputs])).rows
      : this.demo(device, from, to);
    return outputs.length
      ? { period, from: new Date(from).toISOString(), to: new Date(to).toISOString(), outputs }
      : null;
  }

  /** @brief Clear runtime history for a forgotten PLC. */
  async removeDevice(device: string) {
    this.removing.add(device);
    try {
      for (const key of this.tracks.keys())
        if (key.startsWith(device + '/')) this.tracks.delete(key);
      for (const [key, row] of this.pending) if (row.device === device) this.pending.delete(key);
      await this.writing;
      await this.db?.query('DELETE FROM hub_runtime_intervals WHERE device_id=$1', [device]);
    } finally {
      this.removing.delete(device);
    }
  }

  /** @brief Stop tracking and drain pending writes. */
  async close() {
    this.closed = true;
    await Promise.all([this.stopCleanup(), this.writing]);
    this.retryAt = 0;
    await this.flush();
  }
}
