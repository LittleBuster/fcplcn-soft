/**
 * @file thermostat-history.ts
 * @brief Observe confirmed thermostat state and produce temperature and relay timelines.
 */
import { log } from '../shared/node/service-log.js';
import { HISTORY_WINDOW_MS } from '../shared/history-retention.js';
import type {
  ThermostatHistory,
  ThermostatHistoryInterval,
  ThermostatHistoryPeriod,
  ThermostatHistoryPoint,
} from '../shared/thermostat-history.js';
import type { DeviceView, HubSnapshot } from '../shared/types.js';
import type { HubDatabase } from './database.js';
import { scheduleHistoryCleanup, takeHistoryRows } from './history-cleanup.js';
import { PostgresThermostatArchive } from './thermostat-postgres.js';

const minute = 60_000;
const day = 24 * 60 * minute;
const samplePeriod = 5 * minute;
const checkpointPeriod = 30_000;
const nameCheckpointPeriod = 60 * minute;
const maxReportGap = 45_000;
const maxPending = 16_384;
/** @brief Format a persisted sample timestamp. */
const iso = (value: number) => new Date(value).toISOString();

type HistoryDevice = Pick<DeviceView, 'id' | 'name' | 'online' | 'controllers'> &
  Partial<Pick<DeviceView, 'bootId' | 'connectionGeneration'>>;
type Snapshot = Pick<HubSnapshot, 'broker' | 'devices'>;

interface Address {
  deviceId: string;
  thermostatId: string;
}
export interface Series extends Address {
  deviceName: string;
  thermostatName: string;
  seenMs: number;
}
interface ReadingState {
  setpointC: number | null;
  relayOn: boolean | null;
  temperatureAvailable: boolean;
}
export interface Span extends Address, ReadingState {
  startMs: number;
  endMs: number;
}
export interface Sample extends Address {
  atMs: number;
  temperatureC: number;
}
export interface HistoryBatch {
  series: Series[];
  spans: Span[];
  samples: Sample[];
}
export interface HistoryRecords {
  series: Series | undefined;
  spans: Span[];
  samples: Sample[];
}
export interface ThermostatArchive {
  write(batch: HistoryBatch): Promise<void>;
  read(address: Address, from: number, to: number): Promise<HistoryRecords>;
  prune(cutoff: number): Promise<void>;
  removeDevice(deviceId: string): Promise<void>;
}

/** @brief Identify a thermostat history series. */
const seriesKey = ({ deviceId, thermostatId }: Address) => JSON.stringify([deviceId, thermostatId]);
/** @brief Identify a confirmed thermostat relay interval. */
const spanKey = (span: Span) => `${seriesKey(span)}:${span.startMs}`;
/** @brief Identify a thermostat temperature measurement. */
const sampleKey = (sample: Sample) => `${seriesKey(sample)}:${sample.atMs}`;

/** @brief Keep thermostat history in memory for demonstration mode. */
class MemoryArchive implements ThermostatArchive {
  private readonly series = new Map<string, Series>();
  private readonly spans = new Map<string, Span>();
  private readonly samples = new Map<string, Sample>();

  /** @brief Retain new temperature measurements and relay intervals in memory. */
  async write(batch: HistoryBatch) {
    for (const row of batch.series) this.series.set(seriesKey(row), row);
    for (const row of batch.spans) this.spans.set(spanKey(row), row);
    for (const row of batch.samples) this.samples.set(sampleKey(row), row);
  }

  /** @brief Read thermostat observations within the selected range. */
  async read(address: Address, from: number, to: number): Promise<HistoryRecords> {
    const key = seriesKey(address);
    return {
      series: this.series.get(key),
      spans: [...this.spans.values()].filter(
        (span) => span.endMs >= from && span.startMs <= to && seriesKey(span) === key,
      ),
      samples: [...this.samples.values()].filter(
        (sample) => sample.atMs >= from && sample.atMs <= to && seriesKey(sample) === key,
      ),
    };
  }

  /** @brief Expire old thermostat samples and intervals. */
  async prune(cutoff: number) {
    for (const [key, span] of this.spans) if (span.endMs < cutoff) this.spans.delete(key);
    for (const [key, sample] of this.samples) if (sample.atMs < cutoff) this.samples.delete(key);
    const active = new Set([...this.spans.values()].map(seriesKey));
    for (const [key, series] of this.series)
      if (series.seenMs < cutoff && !active.has(key)) this.series.delete(key);
  }

  /** @brief Clear one device’s in-memory thermostat archive. */
  async removeDevice(deviceId: string) {
    for (const records of [this.series, this.spans, this.samples])
      for (const [key, row] of records) if (row.deviceId === deviceId) records.delete(key);
  }
}

interface Tracked {
  series: Series;
  observedAt: number;
  session: string;
  span?: Span;
  persistedEnd: number;
  temperatureBucket: number | null;
}

/** @brief Accept only finite temperature readings. */
function finiteTemperature(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && Math.abs(value) <= 300
    ? value
    : null;
}

/** @brief Determine whether adjacent relay observations describe the same state. */
function sameState(a: ReadingState, b: ReadingState) {
  return (
    a.setpointC === b.setpointC &&
    a.relayOn === b.relayOn &&
    a.temperatureAvailable === b.temperatureAvailable
  );
}

/** @brief Build a graph from temperature samples and relay state intervals. */
function renderHistory(
  records: HistoryRecords,
  series: Series,
  period: ThermostatHistoryPeriod,
  from: number,
  to: number,
): ThermostatHistory {
  const intervals: ThermostatHistoryInterval[] = [];
  const temperatureRanges: { start: number; end: number }[] = [];
  let cursor = from;
  const interval = (
    start: number,
    end: number,
    setpointC: number | null,
    relayOn: boolean | null,
  ) => {
    if (start >= end) return;
    const previous = intervals.at(-1);
    if (
      previous?.to === iso(start) &&
      previous.setpointC === setpointC &&
      previous.relayOn === relayOn
    )
      previous.to = iso(end);
    else intervals.push({ from: iso(start), to: iso(end), setpointC, relayOn });
  };
  for (const span of records.spans.sort((a, b) => a.startMs - b.startMs)) {
    const start = Math.max(cursor, span.startMs);
    const end = Math.min(to, span.endMs);
    if (start > end) continue;
    interval(cursor, start, null, null);
    interval(start, end, span.setpointC, span.relayOn);
    cursor = end;
    if (span.temperatureAvailable) {
      const previous = temperatureRanges.at(-1);
      if (previous?.end === start) previous.end = end;
      else temperatureRanges.push({ start, end });
    }
  }
  interval(cursor, to, null, null);

  const points: ThermostatHistoryPoint[] = [];
  let rangeIndex = 0;
  let lastRange = -1;
  let bucket = -1;
  const resolution = period === 'day' ? samplePeriod : 30 * minute;
  for (const sample of records.samples.sort((a, b) => a.atMs - b.atMs)) {
    while (temperatureRanges[rangeIndex] && sample.atMs > temperatureRanges[rangeIndex].end)
      rangeIndex++;
    const range = temperatureRanges[rangeIndex];
    if (!range || sample.atMs < range.start) continue;
    const currentBucket = Math.floor(sample.atMs / resolution);
    if (rangeIndex === lastRange && bucket === currentBucket) continue;
    if (lastRange !== -1 && lastRange !== rangeIndex) {
      const gapStart = temperatureRanges[lastRange].end;
      points.push({ at: iso(Math.floor((gapStart + range.start) / 2)), temperatureC: null });
    }
    points.push({ at: iso(sample.atMs), temperatureC: sample.temperatureC });
    lastRange = rangeIndex;
    bucket = currentBucket;
  }
  return {
    deviceName: series.deviceName,
    thermostatName: series.thermostatName,
    period,
    from: iso(from),
    to: iso(to),
    points,
    intervals,
  };
}

/** @brief Collect thermostat observations and serve graph queries. */
export class ThermostatHistoryStore {
  private readonly tracks = new Map<string, Map<string, Tracked>>();
  private readonly pendingSeries = new Map<string, Series>();
  private readonly pendingSpans = new Map<string, Span>();
  private readonly pendingSamples = new Map<string, Sample>();
  private readonly removing = new Set<string>();
  private readonly timer: ReturnType<typeof setInterval>;
  private readonly stopCleanup: () => Promise<void>;
  private writing?: Promise<void>;
  private nextRetry = 0;
  private closed = false;

  /** @brief Schedule periodic sample writes and expiration of old thermostat observations. */
  private constructor(
    private readonly archive: ThermostatArchive,
    private readonly now: () => number,
    private readonly demo: boolean,
  ) {
    this.timer = setInterval(() => void this.flush(), 5_000).unref();
    this.stopCleanup = scheduleHistoryCleanup(async () => {
      await this.writing;
      const cutoff = this.now() - HISTORY_WINDOW_MS;
      for (const [deviceId, tracks] of this.tracks) {
        for (const [thermostatId, track] of tracks)
          if (track.observedAt < cutoff) tracks.delete(thermostatId);
        if (!tracks.size) this.tracks.delete(deviceId);
      }
      await this.archive.prune(cutoff);
    });
  }

  /** @brief Select persistent or demonstration thermostat storage. */
  static async open(database?: HubDatabase, { demo = false, now = Date.now } = {}) {
    const archive = database ? await PostgresThermostatArchive.open(database) : new MemoryArchive();
    await archive.prune(now() - HISTORY_WINDOW_MS);
    return new ThermostatHistoryStore(archive, now, demo);
  }

  /** Feed snapshots to end intervals for devices that disappeared or became stale. */
  observe(snapshot: Snapshot) {
    if (this.closed) return;
    const live = new Set<string>();
    if (snapshot.broker.connected) {
      for (const device of snapshot.devices) {
        live.add(device.id);
        this.observeDevice(device);
      }
    }
    for (const [deviceId, tracks] of this.tracks)
      if (!live.has(deviceId)) for (const track of tracks.values()) this.endSpan(track);
    void this.flush();
  }

  /** Process an accepted thermostat frame immediately, including rapid relay changes. */
  observeDevice(device: HistoryDevice) {
    if (this.closed || this.removing.has(device.id)) return;
    const module = device.controllers.thermostats;
    const items = module && Array.isArray(module.data.items) ? module.data.items : [];
    const now = this.now();
    const received = module ? Date.parse(module.receivedAt) : NaN;
    if (!device.online || !module?.fresh || !Number.isFinite(received) || received < 0) {
      const tracks = this.tracks.get(device.id);
      if (tracks) for (const track of tracks.values()) this.endSpan(track);
      return;
    }
    if (received < now - HISTORY_WINDOW_MS) return;
    const at = Math.min(received, now);
    const session = JSON.stringify([device.bootId, device.connectionGeneration]);
    const tracks = this.tracks.get(device.id) ?? new Map<string, Tracked>();
    const seen = new Set<string>();
    for (const input of items) {
      if (!input || typeof input !== 'object') continue;
      const row = input as Record<string, unknown>;
      if (typeof row.id !== 'string' || row.id.length === 0 || row.id.length > 32) continue;
      const series: Series = {
        deviceId: device.id,
        thermostatId: row.id,
        deviceName: (device.name || device.id).slice(0, 128),
        thermostatName: (typeof row.name === 'string' && row.name ? row.name : row.id).slice(
          0,
          128,
        ),
        seenMs: at,
      };
      const key = seriesKey(series);
      if (seen.has(row.id)) continue;
      seen.add(row.id);
      let track = tracks.get(row.id);
      if (track && now < track.observedAt) {
        this.endSpan(track);
        track = undefined;
      }
      if (track && at < track.observedAt) continue;
      if (!track) {
        track = { series, observedAt: at, session, persistedEnd: -1, temperatureBucket: null };
        tracks.set(row.id, track);
        this.pendingSeries.set(key, series);
        if (this.demo) this.seed(series, row, now);
      } else if (
        track.series.deviceName !== series.deviceName ||
        track.series.thermostatName !== series.thermostatName ||
        at - track.series.seenMs >= nameCheckpointPeriod
      ) {
        track.series = series;
        this.pendingSeries.set(key, series);
      }
      track.observedAt = at;
      if (track.session !== session || (track.span && at - track.span.endMs > maxReportGap))
        this.endSpan(track);
      track.session = session;
      const temperatureC =
        row.sensorAvailable === true ? finiteTemperature(row.temperatureC) : null;
      const state: ReadingState = {
        setpointC: finiteTemperature(row.setpointC),
        relayOn: typeof row.actual === 'boolean' ? row.actual : null,
        temperatureAvailable: temperatureC !== null,
      };
      if (track.span && !sameState(track.span, state)) {
        track.span.endMs = at;
        this.saveSpan(track.span);
        track.span = undefined;
      }
      if (!track.span) {
        track.span = {
          deviceId: device.id,
          thermostatId: row.id,
          startMs: at,
          endMs: at,
          ...state,
        };
        this.saveSpan(track.span);
        track.persistedEnd = at;
      } else {
        track.span.endMs = at;
        if (at - track.persistedEnd >= checkpointPeriod) {
          this.saveSpan(track.span);
          track.persistedEnd = at;
        }
      }
      if (temperatureC === null) track.temperatureBucket = null;
      else {
        const bucket = Math.floor(at / samplePeriod);
        if (track.temperatureBucket !== bucket) {
          this.saveSample({ deviceId: device.id, thermostatId: row.id, atMs: at, temperatureC });
          track.temperatureBucket = bucket;
        }
      }
    }
    if (tracks.size) this.tracks.set(device.id, tracks);
    for (const [id, track] of tracks) if (!seen.has(id)) this.endSpan(track);
    void this.flush();
  }

  /** @brief Build a graph for the requested thermostat and period. */
  async query(deviceId: string, thermostatId: string, period: ThermostatHistoryPeriod) {
    await this.writing;
    await this.flush();
    const to = this.now();
    const from = to - (period === 'day' ? day : HISTORY_WINDOW_MS);
    const address = { deviceId, thermostatId };
    const records = await this.archive.read(address, from, to);
    const track = this.tracks.get(deviceId)?.get(thermostatId);
    const series = track?.series ?? records.series;
    if (!series) return null;
    if (track?.span && track.span.endMs >= from) {
      const active = track.span;
      records.spans = records.spans.filter(({ startMs }) => startMs !== active.startMs);
      records.spans.push({ ...active });
    }
    return renderHistory(records, series, period, from, to);
  }

  /** @brief Remove stored readings and intervals for an unlinked PLC. */
  async removeDevice(deviceId: string) {
    if (this.removing.has(deviceId)) return;
    this.removing.add(deviceId);
    try {
      this.tracks.delete(deviceId);
      await this.writing;
      for (const rows of [this.pendingSeries, this.pendingSpans, this.pendingSamples])
        for (const [key, row] of rows) if (row.deviceId === deviceId) rows.delete(key);
      await this.archive.removeDevice(deviceId);
    } finally {
      this.removing.delete(deviceId);
    }
  }

  /** @brief Complete active intervals and drain pending writes. */
  async close() {
    this.closed = true;
    clearInterval(this.timer);
    await this.stopCleanup();
    for (const tracks of this.tracks.values())
      for (const track of tracks.values()) this.endSpan(track);
    await this.writing;
    this.nextRetry = 0;
    await this.flush();
  }

  /** @brief Close a relay interval when state or freshness changes. */
  private endSpan(track: Tracked) {
    // Keep the last confirmed report time. A lost connection cannot extend the prior state.
    if (track.span) this.saveSpan(track.span);
    track.span = undefined;
    track.temperatureBucket = null;
  }

  /** @brief Queue a confirmed thermostat interval for persistence. */
  private saveSpan(span: Span) {
    this.pendingSpans.set(spanKey(span), { ...span });
  }

  /** @brief Queue a temperature observation for persistence. */
  private saveSample(sample: Sample) {
    this.pendingSamples.set(sampleKey(sample), sample);
  }

  /** @brief Flush queued samples and relay intervals. */
  private flush(): Promise<void> {
    for (const rows of [this.pendingSeries, this.pendingSpans, this.pendingSamples])
      while (rows.size > maxPending) rows.delete(rows.keys().next().value!);
    if (this.writing) return this.writing;
    if (
      performance.now() < this.nextRetry ||
      !(this.pendingSeries.size || this.pendingSpans.size || this.pendingSamples.size)
    )
      return Promise.resolve();
    const cutoff = this.now() - HISTORY_WINDOW_MS;
    const batch = {
      series: takeHistoryRows(
        this.pendingSeries,
        cutoff,
        (row) => this.tracks.get(row.deviceId)?.get(row.thermostatId)?.observedAt ?? row.seenMs,
      ),
      spans: takeHistoryRows(this.pendingSpans, cutoff, (row) => row.endMs),
      samples: takeHistoryRows(this.pendingSamples, cutoff, (row) => row.atMs),
    };
    if (!batch.series.length && !batch.spans.length && !batch.samples.length)
      return Promise.resolve();
    this.writing = this.archive
      .write(batch)
      .then(() => (this.nextRetry = 0))
      .catch(() => {
        if (!this.nextRetry) log.error('DATABASE', 'Не удалось сохранить историю термостатов.');
        this.nextRetry = performance.now() + 5_000;
        for (const row of batch.series)
          if (!this.pendingSeries.has(seriesKey(row))) this.pendingSeries.set(seriesKey(row), row);
        for (const row of batch.spans)
          if (!this.pendingSpans.has(spanKey(row))) this.pendingSpans.set(spanKey(row), row);
        for (const row of batch.samples)
          if (!this.pendingSamples.has(sampleKey(row)))
            this.pendingSamples.set(sampleKey(row), row);
      })
      .then(() => {
        this.writing = undefined;
      });
    return this.writing;
  }

  /** @brief Generate a demonstration thermostat history. */
  private seed(series: Series, row: Record<string, unknown>, now: number) {
    const setpointC = finiteTemperature(row.setpointC);
    const baseline = finiteTemperature(row.temperatureC) ?? setpointC ?? 21;
    const hour = 60 * minute;
    const start = Math.max(0, now - HISTORY_WINDOW_MS);
    const finish = Math.max(start, now - minute);
    for (let at = start; at < finish; at += hour) {
      if (Math.floor((finish - at) / hour) === 8) continue;
      const relayOn = Math.floor(at / hour) % 3 === 0;
      const endMs = Math.min(finish, at + hour);
      this.saveSpan({
        ...series,
        startMs: at,
        endMs,
        setpointC,
        relayOn,
        temperatureAvailable: true,
      });
      for (let time = at; time < endMs; time += samplePeriod) {
        const change = Math.sin(((time % day) / day) * 2 * Math.PI) * 0.9;
        this.saveSample({
          ...series,
          atMs: time,
          temperatureC: Math.round((baseline + change) * 10) / 10,
        });
      }
    }
  }
}
