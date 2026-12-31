/**
 * @file power-history.ts
 * @brief Persist confirmed reports independently of notification settings or cloud connectivity.
 */
import { log } from '../shared/node/service-log.js';
import { HISTORY_WINDOW_MS } from '../shared/history-retention.js';
import type { EngineSnapshot, PowerAlarmStatus } from '../src/engine-types.js';
import type { HubDatabase, HubSql } from './database.js';
import { scheduleHistoryCleanup, takeHistoryRows } from './history-cleanup.js';
import { applyHubMigrations } from './migrations.js';

type Line = PowerAlarmStatus['items'][number];
type Interval = Pick<Line, 'inputIds' | 'phasePresent' | 'phaseAlarms'> & {
  deviceId: string;
  deviceName: string;
  lineId: string;
  lineName: string;
  startMs: number;
  endMs: number;
  enabled: boolean;
};
type Track = {
  bootId: string;
  generation: number;
  uptimeMs: number;
  lastMs: number;
  lines: Map<string, Interval>;
};

const maxReportGap = 45_000;
const maxPending = 16_384;
const writeIntervals = `
  INSERT INTO hub_power_intervals
    (device_id, line_id, start_ms, end_ms, device_name, line_name, enabled,
     input_ids, phase_present, phase_alarms)
  SELECT "deviceId", "lineId", "startMs", "endMs", "deviceName", "lineName", enabled,
         "inputIds", "phasePresent", "phaseAlarms"
    FROM jsonb_to_recordset($1::jsonb) AS report(
      "deviceId" text, "lineId" text, "startMs" bigint, "endMs" bigint, "deviceName" text,
      "lineName" text, enabled boolean, "inputIds" text[], "phasePresent" boolean[], "phaseAlarms" boolean[])
  ON CONFLICT (device_id, line_id, start_ms) DO UPDATE SET
    end_ms = excluded.end_ms, device_name = excluded.device_name, line_name = excluded.line_name,
    enabled = excluded.enabled, input_ids = excluded.input_ids, phase_present = excluded.phase_present,
    phase_alarms = excluded.phase_alarms
  WHERE excluded.end_ms >= hub_power_intervals.end_ms`;

/** @brief Detect unchanged power observations before extending an interval. */
function unchanged(previous: Interval, line: Line, enabled: boolean, name: string) {
  return (
    previous.enabled === enabled &&
    previous.deviceName === name &&
    previous.lineName === line.name &&
    previous.inputIds.length === line.inputIds.length &&
    line.inputIds.every(
      (input, i) =>
        previous.inputIds[i] === input &&
        previous.phasePresent[i] === line.phasePresent[i] &&
        previous.phaseAlarms[i] === line.phaseAlarms[i],
    )
  );
}

/** @brief Drop expired power history entries. */
async function prune(sql: HubSql, cutoff: number) {
  await sql.query('DELETE FROM hub_power_intervals WHERE end_ms < $1', [cutoff]);
}

/** @brief Record the history of confirmed supply state. */
export class PowerHistoryStore {
  private readonly tracks = new Map<string, Track>();
  private readonly pending = new Map<string, Interval>();
  private readonly removing = new Set<string>();
  private readonly stopCleanup: () => Promise<void>;
  private writing?: Promise<void>;
  private retryAt = 0;
  private closed = false;

  /** @brief Open the power archive and load retained observations. */
  static async open(database: HubDatabase, now = Date.now) {
    await database.transaction(async (sql) => {
      await sql.query('SELECT pg_advisory_xact_lock(884064)');
      await applyHubMigrations(sql, 'powerHistory');
      await prune(sql, now() - HISTORY_WINDOW_MS);
    });
    return new PowerHistoryStore(database, now);
  }

  /** @brief Schedule expiration of measurements outside the retained energy history window. */
  private constructor(
    private readonly database: HubDatabase,
    private readonly now: () => number,
  ) {
    this.stopCleanup = scheduleHistoryCleanup(() => prune(database, now() - HISTORY_WINDOW_MS));
  }

  /** Only the protocol registry can supply live, validated, non-retained observations. */
  record(
    deviceId: string,
    deviceName: string,
    data: PowerAlarmStatus,
    receivedAt: string,
    generation: number,
  ) {
    if (this.closed || this.removing.has(deviceId)) return;
    const at = Date.parse(receivedAt);
    const now = this.now();
    if (!Number.isFinite(at) || at < now - maxReportGap || at > now) return;
    const track = this.tracks.get(deviceId);
    const sameSession = track && track.bootId === data.bootId && track.generation === generation;
    if (sameSession && data.uptimeMs <= track.uptimeMs) return;
    // A wall-clock correction must break the interval, not stall capture until the clock catches up.
    const continuous = sameSession && at >= track.lastMs && at - track.lastMs <= maxReportGap;
    const lines = new Map<string, Interval>();
    for (const line of data.items) {
      const previous = continuous ? track.lines.get(line.id) : undefined;
      // Split long observations daily so that an unchanged line does not accumulate a
      // permanent first timestamp. Each end is backed by an actual report.
      const same =
        previous &&
        unchanged(previous, line, data.enabled, deviceName) &&
        at - previous.startMs < 86_400_000;
      if (previous && !same) this.queue({ ...previous, endMs: at });
      const row: Interval = {
        deviceId,
        deviceName,
        lineId: line.id,
        lineName: line.name,
        startMs: same ? previous.startMs : at,
        endMs: at,
        enabled: data.enabled,
        inputIds: line.inputIds,
        phasePresent: line.phasePresent,
        phaseAlarms: line.phaseAlarms,
      };
      lines.set(line.id, row);
      this.queue(row);
    }
    this.tracks.set(deviceId, {
      bootId: data.bootId,
      generation,
      uptimeMs: data.uptimeMs,
      lastMs: at,
      lines,
    });
  }

  /** The hub's one-second tick batches writes. Polling must never extend a phase interval. */
  observe(snapshot: Pick<EngineSnapshot, 'broker' | 'devices'>) {
    if (this.closed) return;
    const fresh = new Set(
      snapshot.broker.connected
        ? snapshot.devices.filter((d) => d.online && d.monitoring?.power?.fresh).map((d) => d.id)
        : [],
    );
    for (const id of this.tracks.keys()) if (!fresh.has(id)) this.tracks.delete(id);
    void this.flush();
  }

  /** @brief Serialize an update to stored supply state. */
  private queue(row: Interval, retry = false) {
    const key = row.deviceId + '/' + row.lineId + '/' + row.startMs;
    if (retry && (this.removing.has(row.deviceId) || this.pending.has(key))) return;
    if (this.pending.size >= maxPending && !this.pending.has(key)) {
      if (retry) return;
      this.pending.delete(this.pending.keys().next().value!);
    }
    this.pending.set(key, row);
  }

  /** Expose confirmed phase intervals only. Silence must not be interpreted as a power cut. */
  async query(deviceId: string, lineId: string, period: 'day' | 'week') {
    const to = this.now();
    const from = to - (period === 'day' ? 86_400_000 : HISTORY_WINDOW_MS);
    const { rows } = await this.database.query<{
      start_ms: string;
      end_ms: string;
      enabled: boolean;
      phase_present: (boolean | null)[];
    }>(
      `SELECT start_ms, end_ms, enabled, phase_present
       FROM hub_power_intervals
       WHERE device_id = $1 AND line_id = $2 AND end_ms > $3 AND start_ms < $4
         AND end_ms > start_ms
       ORDER BY start_ms DESC LIMIT 2001`,
      [deviceId, lineId, from, to],
    );
    if (!rows.length) return null;
    return {
      period,
      from: new Date(from).toISOString(),
      to: new Date(to).toISOString(),
      truncated: rows.length > 2000,
      intervals: rows
        .slice(0, 2000)
        .reverse()
        .map((row) => ({
          from: new Date(Math.max(from, Number(row.start_ms))).toISOString(),
          to: new Date(Math.min(to, Number(row.end_ms))).toISOString(),
          phases: row.enabled ? row.phase_present : row.phase_present.map(() => null),
        })),
    };
  }

  /** @brief Drain pending power history writes. */
  private async flush() {
    if (this.writing || !this.pending.size || this.now() < this.retryAt) return;
    const rows = takeHistoryRows(this.pending, this.now() - HISTORY_WINDOW_MS, (row) => row.endMs);
    if (!rows.length) return;
    this.writing = this.database
      .query(writeIntervals, [JSON.stringify(rows)])
      .then(() => {
        this.retryAt = 0;
      })
      .catch(() => {
        for (const row of rows) this.queue(row, true);
        if (!this.retryAt) log.error('DATABASE', 'Не удалось записать историю электропитания.');
        this.retryAt = this.now() + 5000;
      })
      .finally(() => {
        this.writing = undefined;
      });
    await this.writing;
  }

  /** @brief Delete supply history for an unlinked PLC. */
  async removeDevice(deviceId: string) {
    this.removing.add(deviceId);
    try {
      this.tracks.delete(deviceId);
      for (const [key, row] of this.pending)
        if (row.deviceId === deviceId) this.pending.delete(key);
      await this.writing;
      await this.database.query('DELETE FROM hub_power_intervals WHERE device_id = $1', [deviceId]);
    } finally {
      this.removing.delete(deviceId);
    }
  }

  /** @brief Finalize and flush outstanding supply observations. */
  async close() {
    this.closed = true;
    await Promise.all([this.stopCleanup(), this.writing]);
    this.retryAt = 0;
    await this.flush();
  }
}
