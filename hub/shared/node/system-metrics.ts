/**
 * @file system-metrics.ts
 * @brief One sampler per service. Production keeps raw samples in PostgreSQL, demo in memory.
 */
import { HISTORY_WINDOW_MS } from '../history-retention.js';
import {
  liveIntervalMs,
  liveWindowMs,
  type SystemMetricsView,
  type SystemPeriod,
  type SystemPoint,
  type SystemSample,
} from '../system-metrics.js';
import { resourceReader, sampleInterval, type ResourceConfig } from './host-resources.js';
import { log } from './service-log.js';

interface Database {
  query(text: string, values?: unknown[]): Promise<{ rows: unknown[] }>;
}

const ranges = {
  hour: { span: 3_600_000, interval: sampleInterval },
  day: { span: 86_400_000, interval: 300_000 },
  week: { span: HISTORY_WINDOW_MS, interval: 1_800_000 },
};

/** @brief Convert a sampled resource bucket into a chart point. */
function point({ at, cpuPercent, memoryPercent, diskPercent, readBps, writeBps }: SystemPoint) {
  return { at, cpuPercent, memoryPercent, diskPercent, readBps, writeBps };
}

/** @brief Build demo history buckets for the selected period. */
function demoBuckets(history: SystemPoint[], from: number, interval: number) {
  const groups = new Map<number, SystemPoint[]>();
  for (const row of history) {
    if (row.at <= from) continue;
    const bucket = Math.floor(row.at / interval);
    const group = groups.get(bucket) ?? [];
    group.push(row);
    groups.set(bucket, group);
  }
  return Array.from(groups.values(), (group) => {
    const average = (key: keyof SystemPoint) => {
      let sum = 0,
        count = 0;
      for (const row of group) {
        const value = row[key];
        if (value !== null) {
          sum += value;
          count++;
        }
      }
      return count ? sum / count : null;
    };
    return {
      at: group[group.length - 1].at,
      cpuPercent: average('cpuPercent'),
      memoryPercent: average('memoryPercent')!,
      diskPercent: average('diskPercent')!,
      readBps: average('readBps'),
      writeBps: average('writeBps'),
    };
  });
}

/** One on-demand stream per machine, independent of the 15-second database sampler. */
class LiveMetrics {
  private read: ReturnType<typeof resourceReader>;
  private pending?: Promise<void>;
  private latest?: SystemSample;
  private points: SystemPoint[] = [];
  private started = 0;
  private lastRequest?: number;

  /** @brief Select the live resource reader for this host and deployment mode. */
  constructor(private readonly config: ResourceConfig) {
    this.read = resourceReader(config, true);
  }

  /** @brief Record the current host observation. */
  private async sample() {
    try {
      const sample = await this.read();
      if (!sample || (this.latest && sample.at <= this.latest.at)) return;
      this.latest = sample;
      this.points.push(point(sample));
    } catch {
      // The first request wakes the host worker. Its live snapshot may not exist yet.
      // Keep the last timestamp intact so a stopped worker cannot appear healthy.
    }
  }

  /** @brief Read the most recent host measurements. */
  async view(background: SystemSample | null): Promise<SystemMetricsView> {
    const request = Date.now();
    const elapsed = this.lastRequest === undefined ? Infinity : request - this.lastRequest;
    // Share work between viewers and tolerate polling jitter. No timer runs without a viewer.
    if (!this.pending && (elapsed < 0 || elapsed >= liveIntervalMs * 0.75)) {
      if (elapsed < 0 || elapsed >= 3 * liveIntervalMs) {
        this.started = request;
        this.latest = undefined;
        this.read = resourceReader(this.config, true);
        if (elapsed < 0) this.points = [];
      }
      this.lastRequest = request;
      this.pending = this.sample().finally(() => {
        this.pending = undefined;
      });
    }
    await this.pending;
    const now = Date.now();
    this.points = this.points.filter(({ at }) => at > now - liveWindowMs && at <= now + 3000);
    const warmingUp = now - this.started < 4 * liveIntervalMs;
    // The latest regular measurement can fill the headline while waiting, never the live curve.
    const fallback =
      warmingUp &&
      !this.points.length &&
      background &&
      background.at <= now &&
      now - background.at < 4 * liveIntervalMs
        ? background
        : null;
    const current = this.latest && this.latest.at > now - liveWindowMs ? this.latest : fallback;
    return {
      period: 'live',
      intervalMs: liveIntervalMs,
      now,
      current,
      points: [...this.points],
      hostUnavailable: Boolean(this.config.webUpdateDir && !warmingUp && !current),
    };
  }
}

/** @brief Sample host resources and serve aggregated chart data. */
export class SystemMetrics {
  private readonly live: LiveMetrics;
  private timer?: ReturnType<typeof setInterval>;
  private writing?: Promise<void>;
  private latest: SystemSample | null = null;
  private readonly history: SystemPoint[] = [];
  private readonly table: 'hub_system_metrics' | 'cloud_system_metrics';
  private readonly read: ReturnType<typeof resourceReader>;
  private readonly managed: boolean;
  private failed = false;

  /** @brief Select the service history table and prepare historical and live resource readers. */
  constructor(
    private readonly service: 'hub' | 'cloud',
    config: ResourceConfig,
    private readonly db?: Database,
  ) {
    this.table = service === 'hub' ? 'hub_system_metrics' : 'cloud_system_metrics';
    this.managed = Boolean(config.webUpdateDir);
    this.read = resourceReader(config);
    this.live = new LiveMetrics(config);
  }

  /** @brief Start periodic resource sampling. */
  start() {
    if (this.timer) return;
    this.timer = setInterval(() => void this.collect(), sampleInterval).unref();
    void this.collect();
  }

  /** @brief Stop sampling and wait for pending writes. */
  async close() {
    clearInterval(this.timer);
    await this.writing;
  }

  /** @brief Read an observation into the current history bucket. */
  collect(): Promise<void> {
    return (this.writing ??= this.save()
      .then(() => {
        this.failed = false;
      })
      .catch(() => {
        if (!this.failed)
          log.warn(
            this.service === 'hub' ? 'HUB' : 'CLOUD',
            'Не удалось получить или сохранить показатели системы',
          );
        this.failed = true;
      })
      .finally(() => {
        this.writing = undefined;
      }));
  }

  /** @brief Persist the accumulated resource sample. */
  private async save() {
    const cutoff = Date.now() - HISTORY_WINDOW_MS;
    // Keep pruning even if the host worker is unavailable for an extended period.
    if (this.db) await this.db.query(`DELETE FROM ${this.table} WHERE at_ms <= $1`, [cutoff]);
    else while (this.history.length && this.history[0].at <= cutoff) this.history.shift();
    const sample = await this.read();
    if (!sample) return;
    this.latest = sample;
    if (this.db) {
      await this.db.query(
        `INSERT INTO ${this.table} (at_ms, cpu_percent, memory_percent, disk_percent, read_bps, write_bps)
         VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT (at_ms) DO NOTHING`,
        [
          sample.at,
          sample.cpuPercent,
          sample.memoryPercent,
          sample.diskPercent,
          sample.readBps,
          sample.writeBps,
        ],
      );
    } else {
      this.history.push(point(sample));
    }
  }

  /** @brief Return graph data for the requested period. */
  async view(period: SystemPeriod): Promise<SystemMetricsView> {
    if (period === 'live') return this.live.view(this.latest);
    await this.writing;
    const now = Date.now();
    const { span, interval } = ranges[period];
    const from = now - span;
    let points: SystemPoint[];
    if (this.db) {
      const result = await this.db.query(
        `SELECT max(at_ms)::float8 AS "at", avg(cpu_percent) AS "cpuPercent",
          avg(memory_percent) AS "memoryPercent", avg(disk_percent) AS "diskPercent",
          avg(read_bps) AS "readBps", avg(write_bps) AS "writeBps"
         FROM ${this.table} WHERE at_ms > $1 AND at_ms <= $2
         GROUP BY at_ms / $3::bigint ORDER BY 1`,
        [from, now, interval],
      );
      points = result.rows as SystemPoint[];
    } else {
      points = demoBuckets(this.history, from, interval);
    }
    const current =
      this.latest && this.latest.at > now - HISTORY_WINDOW_MS && this.latest.at <= now + 3000
        ? this.latest
        : null;
    const hostUnavailable = this.managed && this.failed && !current;
    return { period, now, intervalMs: interval, current, hostUnavailable, points };
  }
}
