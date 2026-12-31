/**
 * @file remote-water.ts
 * @brief Serve fresh remote tank observations to irrigation controllers on the local broker.
 */
import { remoteTankReference } from '../../shared/irrigation.js';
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

const MAX_REMOTE_TANKS = 96;
const WATER_FRESH_MS = 2000;
const REMOTE_REQUEST_MIN_INTERVAL_MS = 500;

interface WaterSource {
  id: string;
  name: string;
  water: boolean | null;
}

interface WaterReport {
  bootId: string;
  uptimeMs: number;
  at: number;
  sampleAgeMs: number;
  generation: number;
  items: WaterSource[];
}

interface WaterRegistry {
  productId: string;
  transport: RegistryTransport;
  devices: ReadonlyMap<string, Device>;
  now(): number;
  liveHeartbeat(device: Device, at: number): Observation | undefined;
  label(deviceId: string): string | undefined;
}

/** @brief Check the wire format of a remote tank source. */
function waterSource(value: unknown): value is WaterSource {
  return (
    object(value) &&
    identifier(value.id, 32) &&
    text(value.name, 64) &&
    (value.water === null || typeof value.water === 'boolean')
  );
}

/** @brief Route recent tank observations to remote irrigation controllers. */
export class RemoteWaterDirectory {
  private readonly reports = new Map<string, WaterReport>();
  private readonly requests = new Map<string, { bootId: string; sequence: number; at: number }>();

  /** @brief Use registry heartbeats to check whether remote tank readings are current. */
  constructor(private readonly registry: WaterRegistry) {}

  /** @brief Forget a device’s reported tank states. */
  forget(id: string): void {
    this.reports.delete(id);
    this.requests.delete(id);
  }

  /** @brief Resolve a configured remote tank reference to a display label. */
  sourceLabel(reference: unknown, at: number): string | undefined {
    const source = remoteTankReference(reference);
    if (!source) return undefined;
    const { deviceId, tankId } = source;
    const device = this.registry.devices.get(deviceId);
    const item = device && this.waterSources(device, at).find(({ id }) => id === tankId);
    return `${this.registry.label(deviceId) || deviceId} · ${item?.name || tankId}`;
  }

  /** @brief Refresh tank state from the reporting PLC. */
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
      data.items.length > 16 ||
      !data.items.every(waterSource) ||
      new Set(data.items.map((item) => item.id)).size !== data.items.length
    )
      return;
    const previous = this.reports.get(device.id);
    if (previous?.bootId === data.bootId && data.uptimeMs <= previous.uptimeMs) return;
    // Coarse PLC heartbeat uptime decoded at arrival gives a lower bound on actual sample age.
    const uptimeFloor = heartbeatUptime(heartbeat, at);
    if (Math.abs(uptimeFloor - data.uptimeMs) > WATER_FRESH_MS) return;
    this.reports.set(device.id, {
      bootId: data.bootId,
      uptimeMs: data.uptimeMs,
      at,
      sampleAgeMs: Math.max(0, uptimeFloor - data.uptimeMs),
      generation: device.connectionGeneration,
      items: data.items.map(({ id, name, water }) => ({ id, name, water })),
    });
  }

  /** Use legacy tank status for names alone. Only the live source protocol can authorize water. */
  private waterSources(device: Device, at: number): WaterSource[] {
    const report = this.reports.get(device.id);
    const heartbeat = this.registry.liveHeartbeat(device, at);
    if (report && report.bootId === device.heartbeat?.data.bootId) {
      const fresh =
        heartbeat &&
        report.generation === device.connectionGeneration &&
        Math.max(
          at - report.at + report.sampleAgeMs,
          heartbeatUptime(heartbeat, at) - report.uptimeMs,
        ) < WATER_FRESH_MS;
      return fresh ? report.items : report.items.map((item) => ({ ...item, water: null }));
    }
    const catalogue = device.controllers.get('tanks')?.data.items;
    return Array.isArray(catalogue)
      ? catalogue.filter(object).map((item) => ({
          id: item.id as string,
          name: item.name as string,
          water: null,
        }))
      : [];
  }

  /** @brief Answer a remote irrigation query using current water availability. */
  reply(id: string, data: Record<string, unknown>): void {
    const target = this.registry.devices.get(id);
    const at = this.registry.now();
    const heartbeat = target && this.registry.liveHeartbeat(target, at);
    if (
      !target ||
      !heartbeat ||
      heartbeat.data.bootId !== data.bootId ||
      !identifier(data.bootId, 96) ||
      !integer(data.sequence, MAX_SEQUENCE) ||
      data.sequence < 1
    )
      return;
    const requested = data.sources === undefined ? [] : data.sources;
    if (!Array.isArray(requested) || requested.length > 16) return;
    const preferred = requested.map(remoteTankReference);
    if (preferred.some((reference) => !reference)) return;
    const previous = this.requests.get(target.id);
    if (
      previous?.bootId === data.bootId &&
      (data.sequence <= previous.sequence || at - previous.at < REMOTE_REQUEST_MIN_INTERVAL_MS)
    )
      return;
    this.requests.set(target.id, { bootId: data.bootId, sequence: data.sequence, at });

    const sent = new Set<string>();
    const topic = `${this.registry.productId}/${id}/irrigation-water/reply`;
    const send = (source: string, item: WaterSource) => {
      const key = `${source}/${item.id}`;
      if (sent.has(key) || sent.size >= MAX_REMOTE_TANKS) return;
      sent.add(key);
      const label = this.registry.label(source);
      const payload = JSON.stringify({
        bootId: data.bootId,
        sequence: data.sequence,
        source,
        sourceName: wireLabel(text(label, 128) && label ? label : source),
        id: item.id,
        name: wireLabel(item.name || item.id),
        water: item.water,
      });
      // The PLC also checks its own request deadline. Never queue or retry a reply.
      void this.registry.transport.publish(topic, payload, 1).catch(() => {});
    };

    for (const reference of preferred) {
      if (!reference || reference.deviceId === id) continue;
      const { deviceId, tankId } = reference;
      const source = this.registry.devices.get(deviceId);
      const item = source && this.waterSources(source, at).find((row) => row.id === tankId);
      send(deviceId, item ?? { id: tankId, name: tankId, water: null });
    }
    for (const source of this.registry.devices.values()) {
      if (sent.size >= MAX_REMOTE_TANKS) break;
      if (source.id === id) continue;
      for (const item of this.waterSources(source, at)) send(source.id, item);
    }
  }
}
