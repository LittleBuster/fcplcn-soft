/**
 * @file buttons.ts
 * @brief Route short-lived physical button presses between PLCs on the local broker.
 */
import type { ControllerView } from '../../shared/types.js';
import {
  heartbeatUptime,
  identifier,
  integer,
  MAX_SEQUENCE,
  object,
  text,
  wireLabel,
  type Device,
  type Observation,
  type RegistryTransport,
} from './registry-state.js';

const kinds = ['lights', 'sockets', 'thermostats', 'tanks', 'irrigation'] as const;
export type ButtonTargetKind = (typeof kinds)[number];
const topic = 'controllers/buttons';
const catalogueRequest = `${topic}/catalogue/request`;
export const buttonTopics = [`${topic}/press`, catalogueRequest];
const maxPressAgeMs = 2000;
const maxTargets = 64;

interface ButtonRegistry {
  productId: string;
  devices: ReadonlyMap<string, Device>;
  transport: RegistryTransport;
  now(): number;
  liveHeartbeat(device: Device, at: number): Observation | undefined;
  controller(device: Device, kind: ButtonTargetKind): ControllerView | undefined;
  label(id: string): string | undefined;
  dispatch(
    target: string,
    kind: ButtonTargetKind,
    itemId: string,
    current: boolean,
    source: string,
    input: string,
  ): Promise<unknown>;
}

/** @brief Determine the requested target value for a physical button action. */
export function buttonTargetValue(
  kind: ButtonTargetKind,
  module: ControllerView | undefined,
  itemId: string,
): boolean | undefined {
  if (!module?.fresh || module.data.enabled !== true || !Array.isArray(module.data.items)) return;
  const item = module.data.items.find((row) => object(row) && row.id === itemId);
  if (!item) return;
  const switchedOutput = kind === 'lights' || kind === 'sockets';
  if (switchedOutput && item.available !== true) return;
  const value = switchedOutput ? item.actual : item.enabled;
  if (typeof value === 'boolean') return value;
}

/** @brief Route live button presses to currently available channels. */
export class ButtonRouting {
  private readonly presses = new Map<string, { bootId: string; sequence: number }>();
  private readonly requests = new Map<string, { bootId: string; sequence: number; at: number }>();

  /** @brief Use the device registry to resolve live targets for remote button events. */
  constructor(private readonly registry: ButtonRegistry) {}

  /** @brief Discard routing state for an unlinked PLC. */
  forget(id: string): void {
    this.presses.delete(id);
    this.requests.delete(id);
  }

  /** @brief Handle an incoming physical button packet. */
  receive(id: string, route: string, data: Record<string, unknown>): void {
    const { bootId, sequence } = data;
    const at = this.registry.now();
    const source = this.registry.devices.get(id);
    const heartbeat = source && this.registry.liveHeartbeat(source, at);
    if (
      !heartbeat ||
      !identifier(bootId, 96) ||
      heartbeat.data.bootId !== bootId ||
      !integer(sequence, MAX_SEQUENCE) ||
      sequence === 0
    )
      return;

    if (route === catalogueRequest) {
      const previous = this.requests.get(id);
      if (previous?.bootId === bootId && (sequence <= previous.sequence || at - previous.at < 1000))
        return;
      this.requests.set(id, { bootId, sequence, at });
      this.reply(id, bootId, sequence);
      return;
    }

    const { uptimeMs, id: input, targetDeviceId, targetKind, targetItemId } = data;
    if (
      !integer(uptimeMs) ||
      !identifier(input, 32) ||
      !identifier(targetDeviceId, 104) ||
      targetDeviceId === id ||
      !kinds.includes(targetKind as ButtonTargetKind) ||
      !identifier(targetItemId, 32)
    )
      return;
    const age = heartbeatUptime(heartbeat, at) - uptimeMs;
    // PLC heartbeats round uptime down to whole seconds. Both clocks are monotonic.
    if (age < -1500 || age + 1000 > maxPressAgeMs) return;
    const previous = this.presses.get(id);
    if (previous?.bootId === bootId && sequence <= previous.sequence) return;
    this.presses.set(id, { bootId, sequence });

    const target = this.registry.devices.get(targetDeviceId);
    if (!target) return;
    const kind = targetKind as ButtonTargetKind;
    const current = buttonTargetValue(kind, this.registry.controller(target, kind), targetItemId);
    if (current === undefined) return;
    void this.registry
      .dispatch(targetDeviceId, kind, targetItemId, current, id, input)
      .catch(() => {});
  }

  /** @brief Return a response correlated with the originating boot and sequence. */
  private reply(id: string, bootId: string, sequence: number): void {
    const targets: {
      deviceId: string;
      name: string;
      kind: ButtonTargetKind;
      itemId: string;
      itemName: string;
    }[] = [];
    for (const device of this.registry.devices.values()) {
      if (id === device.id) continue;
      const label = this.registry.label(device.id);
      const name = wireLabel(text(label, 128) && label.trim() ? label : device.id);
      for (const kind of kinds) {
        const module = this.registry.controller(device, kind);
        if (!module?.fresh || !Array.isArray(module.data.items)) continue;
        const ids = new Set<string>();
        for (const row of module.data.items) {
          if (!object(row) || !identifier(row.id, 32) || ids.has(row.id)) continue;
          ids.add(row.id);
          targets.push({
            deviceId: device.id,
            name,
            kind,
            itemId: row.id,
            itemName: wireLabel((text(row.name, 128) && row.name.trim() && row.name) || row.id),
          });
          if (targets.length === maxTargets) break;
        }
        if (targets.length === maxTargets) break;
      }
      if (targets.length === maxTargets) break;
    }
    const payload = JSON.stringify({ bootId, sequence, targets });
    if (Buffer.byteLength(payload) > 32 * 1024) return;
    void this.registry.transport
      .publish(`${this.registry.productId}/${id}/${topic}/catalogue`, payload, 1)
      .catch(() => {});
  }
}
