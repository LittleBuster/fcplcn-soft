/**
 * @file remote-power.ts
 * @brief Reply to PLC boiler protection polls with short-lived power observations.
 */
import {
  REMOTE_BOILER_POWER_TOPIC,
  REMOTE_BOILER_POWER_TTL_MS,
  remotePowerReference,
} from '../../shared/remote-power.js';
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

interface PowerLine {
  id: string;
  name: string;
  power: boolean | null;
  validForMs: number;
}

interface PowerReport {
  bootId: string;
  uptimeMs: number;
  receivedAt: number;
  generation: number;
  items: PowerLine[];
}

interface PowerRegistry {
  productId: string;
  transport: RegistryTransport;
  devices: ReadonlyMap<string, Device>;
  now(): number;
  liveHeartbeat(device: Device, at: number): Observation | undefined;
  label(id: string): string | undefined;
}

/** @brief Validate a single monitored power line. */
function isPowerLine(value: unknown): value is PowerLine {
  return (
    object(value) &&
    identifier(value.id, 32) &&
    text(value.name, 64) &&
    integer(value.validForMs, REMOTE_BOILER_POWER_TTL_MS) &&
    (value.power === null
      ? value.validForMs === 0
      : typeof value.power === 'boolean' && value.validForMs > 0)
  );
}

/** @brief Answer local broker requests for fresh boiler supply observations. */
export class RemotePowerDirectory {
  private readonly reports = new Map<string, PowerReport>();
  private readonly requests = new Map<string, { bootId: string; sequence: number; at: number }>();

  /** @brief Use registry heartbeats and transport to share fresh power line readings. */
  constructor(private readonly registry: PowerRegistry) {}

  /** @brief Remove the cached power lines of one PLC. */
  forget(id: string) {
    this.reports.delete(id);
    this.requests.delete(id);
  }

  /** @brief Accept current power observations from a reporting device. */
  report(id: string, data: Record<string, unknown>) {
    const device = this.registry.devices.get(id);
    const at = this.registry.now();
    const heartbeat = device && this.registry.liveHeartbeat(device, at);
    if (
      !device ||
      !heartbeat ||
      !identifier(data.bootId, 96) ||
      heartbeat.data.bootId !== data.bootId ||
      !integer(data.uptimeMs) ||
      Math.abs(heartbeatUptime(heartbeat, at) - data.uptimeMs) > REMOTE_BOILER_POWER_TTL_MS ||
      !Array.isArray(data.items) ||
      data.items.length > 16 ||
      !data.items.every(isPowerLine) ||
      new Set(data.items.map(({ id }) => id)).size !== data.items.length
    )
      return;
    const previous = this.reports.get(id);
    if (previous?.bootId === data.bootId && data.uptimeMs <= previous.uptimeMs) return;
    this.reports.set(id, {
      bootId: data.bootId,
      uptimeMs: data.uptimeMs,
      receivedAt: at,
      generation: device.connectionGeneration,
      items: data.items.map(({ id, name, power, validForMs }) => ({ id, name, power, validForMs })),
    });
  }

  /** @brief Respond to a request for a specific remote power line. */
  reply(id: string, data: Record<string, unknown>) {
    const target = this.registry.devices.get(id);
    const at = this.registry.now();
    const heartbeat = target && this.registry.liveHeartbeat(target, at);
    if (
      !target ||
      !heartbeat ||
      !identifier(data.bootId, 96) ||
      heartbeat.data.bootId !== data.bootId ||
      !integer(data.sequence, MAX_SEQUENCE) ||
      data.sequence === 0 ||
      !Array.isArray(data.sources) ||
      data.sources.length > 1
    )
      return;
    const sources = data.sources.map(remotePowerReference);
    if (sources.some((source) => !source || source.deviceId === id)) return;
    const previous = this.requests.get(id);
    if (
      previous?.bootId === data.bootId &&
      (data.sequence <= previous.sequence || at - previous.at < 500)
    )
      return;
    this.requests.set(id, { bootId: data.bootId, sequence: data.sequence, at });

    const topic = `${this.registry.productId}/${id}/${REMOTE_BOILER_POWER_TOPIC}/reply`;
    const sent = new Set<string>();
    const send = (deviceId: string, item: PowerLine) => {
      const key = `${deviceId}/${item.id}`;
      if (sent.has(key) || sent.size >= 96) return;
      sent.add(key);
      void this.registry.transport
        .publish(
          topic,
          JSON.stringify({
            bootId: data.bootId,
            sequence: data.sequence,
            source: deviceId,
            sourceName: wireLabel(this.registry.label(deviceId) || deviceId),
            ...item,
            name: wireLabel(item.name || item.id),
          }),
          1,
        )
        .catch(() => {});
    };
    for (const source of sources) {
      if (!source) continue;
      const { deviceId, lineId } = source;
      const item = this.powerLines(deviceId, at).find((row) => row.id === lineId);
      if (item) send(deviceId, item);
    }
    for (const [deviceId] of this.reports) {
      if (deviceId === id || sent.size >= 96) continue;
      for (const item of this.powerLines(deviceId, at)) send(deviceId, item);
    }
  }

  /** @brief Return fresh power line observations for one device. */
  private powerLines(deviceId: string, at: number): PowerLine[] {
    const device = this.registry.devices.get(deviceId);
    const report = this.reports.get(deviceId);
    if (!device || !report || report.bootId !== device.heartbeat?.data.bootId) return [];
    const heartbeat = this.registry.liveHeartbeat(device, at);
    // Heartbeats round uptime down to seconds. Debit the upper edge of that bucket.
    const age =
      heartbeat && report.generation === device.connectionGeneration
        ? Math.max(at - report.receivedAt, heartbeatUptime(heartbeat, at) + 1000 - report.uptimeMs)
        : Infinity;
    return report.items.map((item) => {
      const validForMs = Math.floor(item.validForMs - age);
      return validForMs > 0 ? { ...item, validForMs } : { ...item, power: null, validForMs: 0 };
    });
  }
}
