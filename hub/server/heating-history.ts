/**
 * @file heating-history.ts
 * @brief Collect verified Heating telemetry and preserve measurement and relay gaps.
 */
import { log } from '../shared/node/service-log.js';
import type {
  HeatingHistory,
  HeatingHistoryCircuit,
  HeatingHistoryInterval,
  HeatingHistoryPeriod,
  HeatingHistoryPoint,
} from '../shared/heating-history.js';
import { HISTORY_WINDOW_MS } from '../shared/history-retention.js';
import type { HeatingMonitorState } from '../shared/monitoring.js';
import type { DeviceView, HubSnapshot } from '../shared/types.js';
import type { HubDatabase } from './database.js';
import { PostgresHeatingArchive } from './heating-postgres.js';
import { scheduleHistoryCleanup, takeHistoryRows } from './history-cleanup.js';

const minute = 60_000;
const day = 24 * 60 * minute;
const samplePeriod = 5 * minute;
const checkpointPeriod = 30_000;
const metadataPeriod = 60 * minute;
const maxReportGap = 45_000;
const maxPending = 16_384;
/** @brief Normalize a timestamp for history records. */
const iso = (time: number) => new Date(time).toISOString();

type HistoryDevice = Pick<DeviceView, 'id' | 'name' | 'online' | 'monitoring'> &
  Partial<Pick<DeviceView, 'bootId' | 'connectionGeneration'>> & { heatingReceivedAt?: string };
type Snapshot = Pick<HubSnapshot, 'broker' | 'devices'>;
type RelayState = Pick<HeatingHistoryInterval, 'boilerOn' | 'pumpOn' | 'alarmOn'>;
type PipeReadings = Pick<
  HeatingHistoryPoint,
  'boilerSupplyC' | 'boilerReturnC' | 'pumpSupplyC' | 'pumpReturnC'
>;

export interface HeatingSeries {
  deviceId: string;
  deviceName: string;
  seenMs: number;
  circuits: HeatingHistoryCircuit[];
}
export interface HeatingSpan extends RelayState {
  deviceId: string;
  startMs: number;
  endMs: number;
  temperatureKeys: string[];
}
export interface HeatingSample extends PipeReadings {
  deviceId: string;
  atMs: number;
  floor: (HeatingHistoryCircuit & { temperatureC: number | null })[];
}
export interface HeatingHistoryBatch {
  series: HeatingSeries[];
  spans: HeatingSpan[];
  samples: HeatingSample[];
}
export interface HeatingHistoryRecords {
  series: HeatingSeries | undefined;
  spans: HeatingSpan[];
  samples: HeatingSample[];
}
export interface HeatingArchive {
  write(batch: HeatingHistoryBatch): Promise<void>;
  read(deviceId: string, from: number, to: number): Promise<HeatingHistoryRecords>;
  prune(cutoff: number): Promise<void>;
  removeDevice(deviceId: string): Promise<void>;
}

interface DeviceRows {
  series?: HeatingSeries;
  spans: Map<number, HeatingSpan>;
  samples: Map<number, HeatingSample>;
}

/** @brief Keep transient heating history for demonstration mode. */
class MemoryArchive implements HeatingArchive {
  private readonly devices = new Map<string, DeviceRows>();

  /** @brief Retain new heating samples and relay intervals in memory. */
  async write(batch: HeatingHistoryBatch) {
    for (const row of batch.series) this.rows(row.deviceId).series = row;
    for (const row of batch.spans) this.rows(row.deviceId).spans.set(row.startMs, row);
    for (const row of batch.samples) this.rows(row.deviceId).samples.set(row.atMs, row);
  }

  /** @brief Read heating observations within the requested range. */
  async read(deviceId: string, from: number, to: number) {
    const data = this.devices.get(deviceId);
    return {
      series: data?.series,
      spans: [...(data?.spans.values() ?? [])].filter(
        ({ startMs, endMs }) => endMs >= from && startMs <= to,
      ),
      samples: [...(data?.samples.values() ?? [])].filter(({ atMs }) => atMs >= from && atMs <= to),
    };
  }

  /** @brief Discard samples and intervals older than the cutoff. */
  async prune(cutoff: number) {
    for (const [deviceId, data] of this.devices) {
      for (const [start, span] of data.spans) if (span.endMs < cutoff) data.spans.delete(start);
      for (const at of data.samples.keys()) if (at < cutoff) data.samples.delete(at);
      if ((!data.series || data.series.seenMs < cutoff) && !data.spans.size && !data.samples.size)
        this.devices.delete(deviceId);
    }
  }

  /** @brief Forget one device’s demonstration heating history. */
  async removeDevice(deviceId: string) {
    this.devices.delete(deviceId);
  }

  /** @brief Locate the in-memory history for one heating device. */
  private rows(deviceId: string) {
    const existing = this.devices.get(deviceId);
    if (existing) return existing;
    const rows: DeviceRows = { spans: new Map(), samples: new Map() };
    this.devices.set(deviceId, rows);
    return rows;
  }
}

const noRelays: RelayState = { boilerOn: null, pumpOn: null, alarmOn: null };
const noTemperatures: PipeReadings = {
  boilerSupplyC: null,
  boilerReturnC: null,
  pumpSupplyC: null,
  pumpReturnC: null,
};
/** @brief Identify a heating relay interval. */
const spanKey = ({ deviceId, startMs }: HeatingSpan) => `${deviceId}:${startMs}`;
/** @brief Identify a temperature measurement in a heating series. */
const sampleKey = ({ deviceId, atMs }: HeatingSample) => `${deviceId}:${atMs}`;
/** @brief Determine the session associated with a heating observation. */
const sessionOf = (device: HistoryDevice) =>
  JSON.stringify([device.bootId, device.connectionGeneration]);

/** @brief Check that a measured temperature is finite. */
function finiteTemperature(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && Math.abs(value) <= 300
    ? value
    : null;
}

/** @brief Build a heating temperature sample from the reported probes. */
function temperatureSample(
  deviceId: string,
  atMs: number,
  heating: HeatingMonitorState,
): HeatingSample {
  return {
    deviceId,
    atMs,
    boilerSupplyC: finiteTemperature(heating.supplyTemperatureC),
    boilerReturnC: finiteTemperature(heating.returnTemperatureC),
    pumpSupplyC: finiteTemperature(heating.pumpSupplyTemperatureC),
    pumpReturnC: finiteTemperature(heating.pumpReturnTemperatureC),
    floor: (heating.floorTemperatures ?? []).map(({ id, name, temperatureC }) => ({
      id,
      name,
      temperatureC: finiteTemperature(temperatureC),
    })),
  };
}

/** @brief Enumerate the available heating temperature series. */
function temperatureKeys(sample: HeatingSample) {
  const keys = sample.floor
    .filter((row) => row.temperatureC !== null)
    .map(({ id }) => `floor:${id}`);
  if (sample.boilerSupplyC !== null) keys.push('boilerSupplyC');
  if (sample.boilerReturnC !== null) keys.push('boilerReturnC');
  if (sample.pumpSupplyC !== null) keys.push('pumpSupplyC');
  if (sample.pumpReturnC !== null) keys.push('pumpReturnC');
  return keys.sort();
}

/** @brief Compare confirmed relay states when extending an interval. */
function sameRelays(a: RelayState, b: RelayState) {
  return a.boilerOn === b.boilerOn && a.pumpOn === b.pumpOn && a.alarmOn === b.alarmOn;
}

/** @brief Project a sample into a chart reading. */
function readingPoint({
  atMs,
  boilerSupplyC,
  boilerReturnC,
  pumpSupplyC,
  pumpReturnC,
  floor,
}: HeatingSample): HeatingHistoryPoint {
  return {
    at: iso(atMs),
    boilerSupplyC,
    boilerReturnC,
    pumpSupplyC,
    pumpReturnC,
    floor: floor.map(({ id, temperatureC }) => ({ id, temperatureC })),
  };
}

/** @brief Assemble temperature curves and relay intervals for a graph. */
function renderHistory(
  records: HeatingHistoryRecords,
  series: HeatingSeries,
  period: HeatingHistoryPeriod,
  from: number,
  to: number,
  demo: boolean,
): HeatingHistory {
  const intervals: HeatingHistoryInterval[] = [];
  const ranges: { start: number; end: number }[] = [];
  let cursor = from;
  function interval(start: number, end: number, relay: RelayState) {
    if (start >= end) return;
    const last = intervals.at(-1);
    if (last?.to === iso(start) && sameRelays(last, relay)) last.to = iso(end);
    else {
      const { boilerOn, pumpOn, alarmOn } = relay;
      intervals.push({ from: iso(start), to: iso(end), boilerOn, pumpOn, alarmOn });
    }
  }
  for (const span of records.spans.sort((a, b) => a.startMs - b.startMs)) {
    const start = Math.max(cursor, span.startMs);
    const end = Math.min(to, span.endMs);
    if (start > end) continue;
    interval(cursor, start, noRelays);
    interval(start, end, span);
    cursor = end;
    const previous = ranges.at(-1);
    if (previous?.end === start) previous.end = end;
    else ranges.push({ start, end });
  }
  interval(cursor, to, noRelays);

  const sampleIntervalMs = period === 'week' ? 30 * minute : samplePeriod;
  const points: HeatingHistoryPoint[] = [];
  const names = new Map(series.circuits.map(({ id, name }) => [id, name]));
  const historicalNames = new Map<string, string>();
  let rangeIndex = 0;
  let lastRange = -1;
  let lastBucket = -1;
  let lastKeys = '';
  for (const sample of records.samples.sort((a, b) => a.atMs - b.atMs)) {
    while (ranges[rangeIndex] && sample.atMs > ranges[rangeIndex].end) rangeIndex++;
    const range = ranges[rangeIndex];
    if (!range || sample.atMs < range.start) continue;
    for (const { id, name } of sample.floor) if (!names.has(id)) historicalNames.set(id, name);
    const bucket = Math.floor(sample.atMs / sampleIntervalMs);
    const keys = temperatureKeys(sample).join(',');
    const rangeChanged = rangeIndex !== lastRange;
    if (!rangeChanged && bucket === lastBucket && keys === lastKeys) continue;
    if (rangeChanged && lastRange !== -1) {
      const gapStart = ranges[lastRange].end;
      const gap = range.start - gapStart;
      if (gap > 1)
        points.push({ at: iso(gapStart + Math.floor(gap / 2)), ...noTemperatures, floor: [] });
    }
    points.push(readingPoint(sample));
    lastRange = rangeIndex;
    lastBucket = bucket;
    lastKeys = keys;
  }
  return {
    deviceName: series.deviceName,
    period,
    from: iso(from),
    to: iso(to),
    sampleIntervalMs,
    circuits: [...names, ...historicalNames].map(([id, name]) => ({ id, name })),
    points,
    intervals,
    ...(demo && { demo: true }),
  };
}

interface Track {
  series: HeatingSeries;
  session: string;
  lastAt: number;
  span?: HeatingSpan;
  persistedEnd: number;
  lastBucket: number | null;
  demoSeed?: { firstAt: number; sample: HeatingSample; heating: HeatingMonitorState };
}

/** @brief Record heating observations and serve bounded history. */
export class HeatingHistoryStore {
  private readonly tracks = new Map<string, Track>();
  private readonly pendingSeries = new Map<string, HeatingSeries>();
  private readonly pendingSpans = new Map<string, HeatingSpan>();
  private readonly pendingSamples = new Map<string, HeatingSample>();
  private readonly removing = new Set<string>();
  private readonly timer: ReturnType<typeof setInterval>;
  private readonly stopCleanup: () => Promise<void>;
  private writing?: Promise<void>;
  private nextRetry = 0;
  private closed = false;

  /** @brief Schedule periodic heating history writes and retention cleanup. */
  private constructor(
    private readonly archive: HeatingArchive,
    private readonly now: () => number,
    private readonly demo: boolean,
  ) {
    this.timer = setInterval(() => void this.flush(), 5_000).unref();
    this.stopCleanup = scheduleHistoryCleanup(async () => {
      await this.writing;
      const cutoff = this.now() - HISTORY_WINDOW_MS;
      for (const [id, track] of this.tracks) if (track.lastAt < cutoff) this.tracks.delete(id);
      await this.archive.prune(cutoff);
    });
  }

  /** @brief Select a durable or in-memory heating archive. */
  static async open(database?: HubDatabase, { demo = false, now = Date.now } = {}) {
    const archive = database ? await PostgresHeatingArchive.open(database) : new MemoryArchive();
    await archive.prune(now() - HISTORY_WINDOW_MS);
    return new HeatingHistoryStore(archive, now, demo);
  }

  /** Revoke obsolete evidence without supplementing the timeline with polling timestamps. */
  observe(snapshot: Snapshot) {
    if (this.closed) return;
    const live = snapshot.broker.connected
      ? new Map(snapshot.devices.map((device) => [device.id, device]))
      : new Map<string, HistoryDevice>();
    for (const [id, track] of this.tracks) {
      const device = live.get(id);
      if (
        !device?.online ||
        !device.monitoring?.heating?.fresh ||
        sessionOf(device) !== track.session
      )
        this.endSpan(track);
    }
    void this.flush();
  }

  /** Record an accepted Heating report together with the actual alarm, independent of Telegram. */
  observeDevice(device: HistoryDevice, protectionAlarm: boolean) {
    if (this.closed || this.removing.has(device.id)) return;
    const heating = device.monitoring?.heating;
    let track = this.tracks.get(device.id);
    if (!device.online || !heating?.fresh) {
      if (track) this.endSpan(track);
      return;
    }
    const now = this.now();
    const received =
      device.heatingReceivedAt === undefined ? now : Date.parse(device.heatingReceivedAt);
    if (!Number.isFinite(received) || received < 0 || received < now - HISTORY_WINDOW_MS) return;
    const at = Math.min(received, now);
    const session = sessionOf(device);
    if (track && now < track.lastAt) {
      this.endSpan(track);
      this.tracks.delete(device.id);
      track = undefined;
    }
    if (track && (at < track.lastAt || (at === track.lastAt && !track.span))) return;

    const sample = temperatureSample(device.id, at, heating);
    const keys = temperatureKeys(sample);
    if (!(
      heating.boilerAssigned ||
      heating.pumpAssigned ||
      sample.floor.length ||
      keys.length ||
      protectionAlarm
    )) {
      if (track) {
        this.endSpan(track);
        track.lastAt = at;
      }
      return;
    }
    const circuits = sample.floor.map(({ id, name }) => ({ id, name }));
    const series: HeatingSeries = {
      deviceId: device.id,
      deviceName: (device.name || device.id).slice(0, 128),
      seenMs: at,
      circuits,
    };
    if (!track) {
      track = { series, session, lastAt: at, persistedEnd: at, lastBucket: null };
      this.tracks.set(device.id, track);
      this.pendingSeries.set(device.id, series);
      if (this.demo) track.demoSeed = { firstAt: at, sample, heating };
    } else if (
      series.deviceName !== track.series.deviceName ||
      JSON.stringify(circuits) !== JSON.stringify(track.series.circuits) ||
      at - track.series.seenMs >= metadataPeriod
    ) {
      track.series = series;
      this.pendingSeries.set(device.id, series);
    }
    if (track.demoSeed) {
      track.demoSeed.sample = sample;
      track.demoSeed.heating = heating;
    }
    if (track.session !== session || at - track.lastAt > maxReportGap) this.endSpan(track);
    track.session = session;
    track.lastAt = at;

    const relays: RelayState = {
      boilerOn: heating.boilerAssigned ? heating.boilerActual : null,
      pumpOn: heating.pumpAssigned ? heating.pumpActual : null,
      alarmOn: protectionAlarm,
    };
    const availabilityChanged =
      !track.span || track.span.temperatureKeys.join(',') !== keys.join(',');
    if (track.span && (availabilityChanged || !sameRelays(track.span, relays))) {
      track.span.endMs = at;
      this.saveSpan(track.span);
      track.span = undefined;
    }
    if (!track.span) {
      track.span = {
        deviceId: device.id,
        startMs: at,
        endMs: at,
        temperatureKeys: keys,
        ...relays,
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
    // Keep availability transitions at their actual report time, even within a sample bucket.
    const bucket = Math.floor(at / samplePeriod);
    if (
      (keys.length && track.lastBucket !== bucket) ||
      (availabilityChanged && track.lastBucket !== null)
    )
      this.saveSample(sample);
    track.lastBucket = keys.length ? bucket : null;
  }

  /** @brief Read and render heating data for a device and period. */
  async query(deviceId: string, period: HeatingHistoryPeriod): Promise<HeatingHistory | null> {
    if (this.removing.has(deviceId)) return null;
    const seedTrack = this.tracks.get(deviceId);
    if (seedTrack?.demoSeed) {
      const { firstAt, sample, heating } = seedTrack.demoSeed;
      this.seed(sample, heating, firstAt);
      seedTrack.demoSeed = undefined;
    }
    await this.writing;
    await this.flush();
    const to = this.now();
    const from = to - (period === 'day' ? day : HISTORY_WINDOW_MS);
    const records = await this.archive.read(deviceId, from, to);
    if (this.removing.has(deviceId)) return null;
    const track = this.tracks.get(deviceId);
    const series = track?.series ?? records.series;
    if (!series) return null;
    if (track?.span && track.span.endMs >= from) {
      const active = track.span;
      records.spans = records.spans.filter(({ startMs }) => startMs !== active.startMs);
      records.spans.push({ ...active });
    }
    return renderHistory(records, series, period, from, to, this.demo);
  }

  /** @brief Remove cached and archived history for an unlinked PLC. */
  async removeDevice(deviceId: string) {
    if (this.removing.has(deviceId)) return;
    this.removing.add(deviceId);
    try {
      this.tracks.delete(deviceId);
      for (const rows of [this.pendingSeries, this.pendingSpans, this.pendingSamples])
        for (const [key, row] of rows) if (row.deviceId === deviceId) rows.delete(key);
      await this.writing;
      await this.archive.removeDevice(deviceId);
    } finally {
      this.removing.delete(deviceId);
    }
  }

  /** @brief Finalize active intervals and flush outstanding writes. */
  async close() {
    this.closed = true;
    clearInterval(this.timer);
    await this.stopCleanup();
    for (const track of this.tracks.values()) this.endSpan(track);
    await this.writing;
    this.nextRetry = 0;
    await this.flush();
  }

  /** @brief Close an interval when relay state or freshness changes. */
  private endSpan(track: Track) {
    if (track.span) this.saveSpan(track.span);
    track.span = undefined;
    track.lastBucket = null;
  }

  /** @brief Queue a confirmed heating interval for storage. */
  private saveSpan(span: HeatingSpan) {
    this.pendingSpans.set(spanKey(span), { ...span });
  }

  /** @brief Queue a temperature observation for storage. */
  private saveSample(sample: HeatingSample) {
    this.pendingSamples.set(sampleKey(sample), sample);
  }

  /** @brief Drain pending heating history writes. */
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
        (row) => this.tracks.get(row.deviceId)?.lastAt ?? row.seenMs,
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
        if (!this.nextRetry) log.error('DATABASE', 'Не удалось сохранить историю отопления.');
        this.nextRetry = performance.now() + 5_000;
        for (const row of batch.series)
          if (!this.removing.has(row.deviceId) && !this.pendingSeries.has(row.deviceId))
            this.pendingSeries.set(row.deviceId, row);
        for (const row of batch.spans)
          if (!this.removing.has(row.deviceId) && !this.pendingSpans.has(spanKey(row)))
            this.saveSpan(row);
        for (const row of batch.samples)
          if (!this.removing.has(row.deviceId) && !this.pendingSamples.has(sampleKey(row)))
            this.saveSample(row);
      })
      .then(() => {
        this.writing = undefined;
      });
    return this.writing;
  }

  /** @brief Populate a demo heating timeline. */
  private seed(baseline: HeatingSample, heating: HeatingMonitorState, now: number) {
    const hour = 60 * minute;
    const start = Math.max(0, now - HISTORY_WINDOW_MS);
    const finish = Math.max(start, now - minute);
    const keys = temperatureKeys(baseline);
    const vary = (value: number | null, change: number) =>
      value === null ? null : Math.round((value + change) * 10) / 10;
    for (let at = start; at < finish; at += hour) {
      const hoursAgo = Math.floor((finish - at) / hour);
      if (hoursAgo === 8) continue;
      const boilerOn = Math.floor(at / hour) % 3 === 0;
      const alarmOn = hoursAgo === 4;
      const endMs = Math.min(finish, at + hour);
      this.saveSpan({
        deviceId: baseline.deviceId,
        startMs: at,
        endMs,
        boilerOn: heating.boilerAssigned ? boilerOn : null,
        pumpOn: heating.pumpAssigned ? Math.floor(at / hour) % 3 !== 2 : null,
        alarmOn,
        temperatureKeys: keys,
      });
      if (!keys.length) continue;
      for (let time = at; time < endMs; time += samplePeriod) {
        const cycle = Math.sin(((time % (3 * hour)) / (3 * hour)) * 2 * Math.PI);
        const floorCycle = Math.sin(((time % day) / day) * 2 * Math.PI);
        this.saveSample({
          deviceId: baseline.deviceId,
          atMs: time,
          boilerSupplyC: vary(baseline.boilerSupplyC, cycle * 4 - (alarmOn ? 9 : 0)),
          boilerReturnC: vary(baseline.boilerReturnC, cycle * 3 - (alarmOn ? 6 : 0)),
          pumpSupplyC: vary(baseline.pumpSupplyC, cycle * 2.5),
          pumpReturnC: vary(baseline.pumpReturnC, cycle * 2),
          floor: baseline.floor.map((row) => ({
            ...row,
            temperatureC: vary(row.temperatureC, floorCycle * 0.8),
          })),
        });
      }
    }
  }
}
