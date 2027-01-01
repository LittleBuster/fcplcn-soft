/**
 * @file remote-temperature.ts
 * @brief Route bounded fresh Meteo readings between PLCs on the local MQTT broker.
 */
import {
  REMOTE_TEMPERATURE_TOPIC,
  REMOTE_TEMPERATURE_VALID_MS,
  remoteMeteoReference,
} from '../../shared/remote-temperature.js';
import {
  MAX_SEQUENCE,
  heartbeatUptime,
  identifier,
  integer,
  object,
  text,
  wireLabel,
  type Device,
  type Observation,
  type RegistryTransport,
} from './registry-state.js';

const MAX_REMOTE_SENSORS = 96;
const MAX_ITEMS = 16;
const MAX_LOCAL_SAMPLE_VALID_MS = 15_000;
const REQUEST_MIN_INTERVAL_MS = 500;
const HEARTBEAT_RESOLUTION_MS = 1000;

interface TemperatureSource {
  id: string;
  name: string;
  temperatureC: number | null;
  validForMs: number;
}

interface TemperatureReport {
  bootId: string;
  uptimeMs: number;
  at: number;
  generation: number;
  items: TemperatureSource[];
}

interface TemperatureRegistry {
  productId: string;
  transport: RegistryTransport;
  devices: ReadonlyMap<string, Device>;
  now(): number;
  liveHeartbeat(device: Device, at: number): Observation | undefined;
  label(deviceId: string): string | undefined;
}

/** @brief Check the wire format of a remote temperature source. */
function temperatureSource(value: unknown): value is TemperatureSource {
  return (
    object(value) &&
    identifier(value.id, 32) &&
    text(value.name, 64) &&
    integer(value.validForMs, MAX_LOCAL_SAMPLE_VALID_MS) &&
    (value.temperatureC === null
      ? value.validForMs === 0
      : typeof value.temperatureC === 'number' &&
        value.temperatureC >= -55 &&
        value.temperatureC <= 125 &&
        value.validForMs > 0)
  );
}

/** @brief Resolve current remote temperature readings for autonomous PLC consumers. */
export class RemoteTemperatureDirectory {
  private readonly reports = new Map<string, TemperatureReport>();
  private readonly requests = new Map<string, { bootId: string; sequence: number; at: number }>();

  /** @brief Bind temperature reports to the registry's device and freshness checks. */
  constructor(private readonly registry: TemperatureRegistry) {}

  /** @brief Forget measurements for a removed PLC. */
  forget(id: string): void {
    this.reports.delete(id);
    this.requests.delete(id);
  }

  /** @brief Refresh the available remote thermometer readings. */
  report(id: string, data: Record<string, unknown>): void {
    const device = this.registry.devices.get(id);
    const at = this.registry.now();
    const heartbeat = device && this.registry.liveHeartbeat(device, at);
    if (
      !device ||
      !heartbeat ||
      !identifier(data.bootId, 96) ||
      heartbeat.data.bootId !== data.bootId ||
      !integer(data.uptimeMs) ||
      !Array.isArray(data.items) ||
      data.items.length > MAX_ITEMS ||
      !data.items.every(temperatureSource) ||
      new Set(data.items.map((item) => item.id)).size !== data.items.length ||
      Math.abs(heartbeatUptime(heartbeat, at) - data.uptimeMs) > REMOTE_TEMPERATURE_VALID_MS
    )
      return;
    const previous = this.reports.get(id);
    if (previous?.bootId === data.bootId && data.uptimeMs <= previous.uptimeMs) return;
    this.reports.set(id, {
      bootId: data.bootId,
      uptimeMs: data.uptimeMs,
      at,
      generation: device.connectionGeneration,
      items: data.items.map(({ id, name, temperatureC, validForMs }) => ({
        id,
        name,
        temperatureC,
        validForMs,
      })),
    });
  }

  /** Ordinary Meteo status can contribute names only. Actuation requires a live source packet. */
  private sources(device: Device, at: number): TemperatureSource[] {
    const report = this.reports.get(device.id);
    const heartbeat = this.registry.liveHeartbeat(device, at);
    if (report && report.bootId === device.heartbeat?.data.bootId) {
      // Heartbeat uptime is rounded down. Use the upper edge of that one-second bucket
      // to avoid crediting the source with additional validity because clocks are coarse.
      const age = heartbeat
        ? Math.max(
            at - report.at,
            heartbeatUptime(heartbeat, at) + HEARTBEAT_RESOLUTION_MS - report.uptimeMs,
          )
        : Infinity;
      return report.items.map((item) => {
        const validForMs =
          report.generation === device.connectionGeneration
            ? Math.floor(Math.min(REMOTE_TEMPERATURE_VALID_MS, item.validForMs) - age)
            : 0;
        return validForMs > 0
          ? { ...item, validForMs }
          : { ...item, temperatureC: null, validForMs: 0 };
      });
    }
    const catalogue = device.controllers.get('meteo')?.data.items;
    return Array.isArray(catalogue)
      ? catalogue.flatMap((item) =>
          object(item) && identifier(item.id, 32) && text(item.name, 128)
            ? [{ id: item.id, name: item.name, temperatureC: null, validForMs: 0 }]
            : [],
        )
      : [];
  }

  /** @brief Respond with the selected reading only while it is fresh. */
  reply(id: string, data: Record<string, unknown>): void {
    const target = this.registry.devices.get(id);
    const at = this.registry.now();
    const heartbeat = target && this.registry.liveHeartbeat(target, at);
    if (
      !target ||
      !heartbeat ||
      !identifier(data.bootId, 96) ||
      heartbeat.data.bootId !== data.bootId ||
      !integer(data.sequence, MAX_SEQUENCE) ||
      data.sequence === 0
    )
      return;
    const requested = data.sources === undefined ? [] : data.sources;
    if (!Array.isArray(requested) || requested.length > MAX_ITEMS) return;
    const preferred = requested.map(remoteMeteoReference);
    if (preferred.some((reference) => !reference)) return;
    const previous = this.requests.get(id);
    if (
      previous?.bootId === data.bootId &&
      (data.sequence <= previous.sequence || at - previous.at < REQUEST_MIN_INTERVAL_MS)
    )
      return;
    this.requests.set(id, { bootId: data.bootId, sequence: data.sequence, at });

    const sent = new Set<string>();
    const topic = `${this.registry.productId}/${id}/${REMOTE_TEMPERATURE_TOPIC}/reply`;
    const send = (source: string, item: TemperatureSource) => {
      const key = `${source}/${item.id}`;
      if (sent.has(key) || sent.size >= MAX_REMOTE_SENSORS) return;
      sent.add(key);
      const label = this.registry.label(source);
      const payload = JSON.stringify({
        bootId: data.bootId,
        sequence: data.sequence,
        source,
        sourceName: wireLabel(text(label, 128) && label ? label : source),
        id: item.id,
        name: wireLabel(item.name || item.id),
        temperatureC: item.temperatureC,
        validForMs: item.validForMs,
      });
      // The target also measures validity from when it issued this request.
      void this.registry.transport.publish(topic, payload, 1).catch(() => {});
    };

    for (const reference of preferred) {
      if (!reference || reference.deviceId === id) continue;
      const { deviceId, meteoId } = reference;
      const source = this.registry.devices.get(deviceId);
      const item = source && this.sources(source, at).find((row) => row.id === meteoId);
      send(deviceId, item ?? { id: meteoId, name: meteoId, temperatureC: null, validForMs: 0 });
    }
    for (const source of this.registry.devices.values()) {
      if (source.id === id) continue;
      if (sent.size >= MAX_REMOTE_SENSORS) break;
      for (const item of this.sources(source, at)) send(source.id, item);
    }
  }
}
