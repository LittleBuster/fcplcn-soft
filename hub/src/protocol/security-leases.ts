/**
 * @file security-leases.ts
 * @brief Issue short-lived local security authority and validate iButton source events.
 */
import type { DeviceView, WritableControllerKind } from '../../shared/types.js';
import {
  SECURITY_LEASE_MS,
  isSecurityCommandFence,
  isSecurityLeaseInput,
  isSecurityTouchPacket,
  type SecurityCommandFence,
  type SecurityLeaseInput,
  type SecurityLeasePacket,
  type SecurityTouchEvent,
} from '../../shared/security-sync.js';

import {
  EngineError,
  MAX_SEQUENCE,
  heartbeatUptime,
  type Device,
  type RegistryTransport,
} from './registry-state.js';

interface IssuedSecurityLease {
  packet: SecurityLeasePacket;
  at: number;
  uptime: number;
  epoch: number;
}

interface LeaseRegistry {
  productId: string;
  transport: RegistryTransport;
  devices: ReadonlyMap<string, Device>;
  connected(): boolean;
  epoch(): number;
  now(): number;
  view(device: Device): DeviceView;
}

/** @brief Manage session-bound security leases using live PLC uptime. */
export class SecurityLeases {
  private readonly leases = new Map<string, IssuedSecurityLease[]>();
  private readonly sequences = new Map<string, number>();
  private readonly events = new Map<string, { bootId: string; sequence: number }>();
  private readonly listeners = new Set<(event: SecurityTouchEvent) => void>();

  /** @brief Bind security authority to the registry's active transport epoch and clock. */
  constructor(private readonly registry: LeaseRegistry) {}

  /** @brief Invalidate outstanding leases on transport loss. */
  invalidateAll(): void {
    this.leases.clear();
  }

  /** @brief Discard a device lease after a disconnect or reboot. */
  invalidate(deviceId: string, newBoot = false): void {
    this.leases.delete(deviceId);
    if (newBoot) this.events.delete(deviceId);
  }

  /** @brief Register a synchronous observer of already validated, authorized source events. */
  onTouch(handler: (event: SecurityTouchEvent) => void): () => void {
    this.listeners.add(handler);
    return () => {
      this.listeners.delete(handler);
    };
  }

  /** @brief Issue short authority once; reconnect clears evidence without reusing an old sequence. */
  async sendLease(deviceId: string, input: SecurityLeaseInput): Promise<SecurityCommandFence> {
    if (!isSecurityLeaseInput(input)) throw new EngineError('Некорректная сессия охраны', 400);
    const device = this.registry.devices.get(deviceId);
    if (!device) throw new EngineError('PLC не найден', 404);
    const view = this.registry.view(device);
    if (!view.online || !view.controllers.security?.fresh)
      throw new EngineError('Нет свежего канала охраны PLC', 503);
    const leaseSequence = (this.sequences.get(deviceId) ?? 0) + 1;
    if (leaseSequence > MAX_SEQUENCE) throw new EngineError('Исчерпан счётчик сессии охраны');
    const at = this.registry.now(),
      uptime = this.uptime(device, at);
    if (!Number.isSafeInteger(uptime) || uptime > Number.MAX_SAFE_INTEGER - 5000)
      throw new EngineError('Некорректные системные часы PLC', 503);
    this.sequences.set(deviceId, leaseSequence);
    const packet: SecurityLeasePacket = {
      schemaVersion: 1,
      bootId: view.bootId!,
      hubEpoch: input.hubEpoch,
      modeRevision: input.modeRevision,
      leaseSequence,
      expiresAtUptimeMs: uptime + SECURITY_LEASE_MS,
      touchArmed: input.touchArmed,
      busy: input.busy,
    };
    const issued = { packet, at, uptime, epoch: this.registry.epoch() };
    const recent = (this.leases.get(deviceId) || []).filter(
      (row) => at - row.at < SECURITY_LEASE_MS,
    );
    recent.push(issued);
    this.leases.set(deviceId, recent.slice(-16));
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        this.registry.transport.publish(
          `${this.registry.productId}/${deviceId}/controllers/security/hub`,
          JSON.stringify(packet),
          4,
        ),
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(
            () => reject(new EngineError('Отправка сессии охраны не подтверждена', 503)),
            1000,
          ).unref();
        }),
      ]);
      if (!this.registry.connected() || issued.epoch !== this.registry.epoch())
        throw new EngineError('Сессия охраны прервана', 503);
    } catch (error) {
      const rows = this.leases.get(deviceId);
      if (rows)
        this.leases.set(
          deviceId,
          rows.filter((row) => row !== issued),
        );
      throw error;
    } finally {
      if (timer) clearTimeout(timer);
    }
    return {
      hubEpoch: packet.hubEpoch,
      modeRevision: packet.modeRevision,
      leaseSequence: packet.leaseSequence,
    };
  }

  /** @brief Estimate device uptime from the last accepted heartbeat. */
  uptime(device: Device, at = this.registry.now()): number {
    const heartbeat = device.heartbeat!;
    const controller = device.controllers.get('security');
    return Math.max(
      heartbeatUptime(heartbeat, at),
      controller?.live &&
        controller.epoch === this.registry.epoch() &&
        controller.data.bootId === heartbeat.data.bootId
        ? (controller.data.uptimeMs as number) + Math.floor(at - controller.at)
        : 0,
    );
  }

  /** @brief Recent leases absorb pulse races, while latest mode/target and monotonic source sequence remain authoritative. */
  receiveTouch(deviceId: string, data: Record<string, unknown>, retained: boolean): void {
    if (retained || !isSecurityTouchPacket(data)) return;
    const device = this.registry.devices.get(deviceId);
    if (!device) return;
    const view = this.registry.view(device);
    if (!view.online || !view.controllers.security?.fresh || data.bootId !== view.bootId) return;
    const rows = this.leases.get(deviceId),
      latest = rows?.at(-1),
      now = this.registry.now();
    const issued = rows?.find(
      (row) =>
        row.packet.leaseSequence === data.leaseSequence && row.packet.hubEpoch === data.hubEpoch,
    );
    // A delayed status packet may carry a newer sequence but an old sampled clock.
    // The locally issued lease anchor keeps that packet from making a queued touch young again.
    const uptime = issued
      ? Math.max(this.uptime(device, now), issued.uptime + Math.floor(now - issued.at))
      : 0;
    const previous = this.events.get(deviceId);
    if (
      !latest ||
      !issued ||
      issued.epoch !== this.registry.epoch() ||
      now - issued.at >= SECURITY_LEASE_MS ||
      now - latest.at >= SECURITY_LEASE_MS ||
      data.hubEpoch !== latest.packet.hubEpoch ||
      data.modeRevision !== latest.packet.modeRevision ||
      data.modeRevision !== issued.packet.modeRevision ||
      data.value !== latest.packet.touchArmed ||
      data.value !== issued.packet.touchArmed ||
      data.eventAtUptimeMs < issued.uptime ||
      data.eventAtUptimeMs > issued.packet.expiresAtUptimeMs ||
      uptime > issued.packet.expiresAtUptimeMs ||
      data.eventAtUptimeMs > uptime + 1000 ||
      uptime - data.eventAtUptimeMs > 1500 ||
      (previous?.bootId === data.bootId && data.eventSequence <= previous.sequence)
    )
      return;
    this.events.set(deviceId, { bootId: data.bootId, sequence: data.eventSequence });
    if (latest.packet.busy || issued.packet.busy) return;
    const event: SecurityTouchEvent = { ...data, deviceId };
    for (const listener of this.listeners) {
      try {
        listener(structuredClone(event));
      } catch {
        /* One observer cannot replay a consumed source event. */
      }
    }
  }

  /** @brief Limit command validity to the current security fence. */
  commandDeadline(
    device: Device,
    kind: WritableControllerKind,
    fence?: SecurityCommandFence,
  ): number {
    if (fence === undefined) return Number.MAX_SAFE_INTEGER;
    if (kind !== 'security' || !isSecurityCommandFence(fence))
      throw new EngineError('Некорректный барьер команды охраны', 400);
    const rows = this.leases.get(device.id);
    const issued = rows?.find(
      (row) =>
        row.packet.leaseSequence === fence.leaseSequence && row.packet.hubEpoch === fence.hubEpoch,
    );
    const latest = rows?.at(-1);
    if (
      !issued ||
      !latest ||
      issued.epoch !== this.registry.epoch() ||
      issued.packet.bootId !== device.heartbeat?.data.bootId ||
      fence.modeRevision !== issued.packet.modeRevision ||
      fence.hubEpoch !== latest.packet.hubEpoch ||
      fence.modeRevision !== latest.packet.modeRevision ||
      fence.leaseSequence !== latest.packet.leaseSequence ||
      this.registry.now() - issued.at >= SECURITY_LEASE_MS ||
      issued.packet.expiresAtUptimeMs - this.uptime(device) < 250
    )
      throw new EngineError('Сессия команды охраны устарела', 409);
    return issued.packet.expiresAtUptimeMs;
  }
}
