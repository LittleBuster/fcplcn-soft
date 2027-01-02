/**
 * @file registry.ts
 * @brief Bounded MQTT registry, freshness checks and confirmed command correlation.
 */
import { randomInt, randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import {
  DEFAULT_DEVICE_ILLUSTRATION,
  isDeviceIllustrationId,
  type DeviceIllustrationId,
} from '../../shared/device-art.js';
import { pruneActivity, type DeviceOutage } from '../../shared/activity.js';
import { HISTORY_WINDOW_MS } from '../../shared/history-retention.js';
import type {
  BoilerProtectionReport,
  CommandGuard,
  EngineOptions,
  EngineSnapshot,
  HeatingAlarmStatus,
  PowerAlarmStatus,
} from '../engine-types.js';
import {
  controllerKinds,
  type CommandView,
  type ControllerKind,
  type ControllerView,
  type DeviceLabel,
  type DeviceView,
  type SwitchCommandTarget,
  type WritableControllerKind,
} from '../../shared/types.js';
import type {
  SecurityCommandFence,
  SecurityLeaseInput,
  SecurityTouchEvent,
} from '../../shared/security-sync.js';
import { validIrrigationTelemetry } from '../../shared/irrigation.js';
import { validTankTelemetry } from '../../shared/tanks.js';
import { leakStatus, validLeakTelemetry } from '../../shared/leaks.js';
import { rows } from '../../shared/controller-items.js';
import { heatingMonitorState, projectPublicMonitoring } from '../../shared/monitoring.js';
import { DeviceVisibility } from './device-visibility.js';
import { LeakProtectionRoster } from './leak-protection-roster.js';
import { RemoteWaterDirectory } from './remote-water.js';
import { RemoteTemperatureDirectory } from './remote-temperature.js';
import { RemotePowerDirectory } from './remote-power.js';
import { REMOTE_BOILER_POWER_TOPIC } from '../../shared/remote-power.js';
import { REMOTE_TEMPERATURE_TOPIC } from '../../shared/remote-temperature.js';
import { SecurityLeases } from './security-leases.js';
import {
  ButtonRouting,
  buttonTargetValue,
  buttonTopics,
  type ButtonTargetKind,
} from './buttons.js';
import {
  EngineError,
  MAX_SEQUENCE,
  heartbeatSampleAt,
  heartbeatUptime,
  identifier,
  integer,
  object,
  reservedKeys,
  text,
  type AlarmObservation,
  type Device,
  type Observation,
  type RegistryTransport,
} from './registry-state.js';

export { EngineError, type RegistryTransport } from './registry-state.js';

const MAX_DEVICES = 256;
// Four topics at 2 Hz fit throughout the 45-second live window, including a missed heartbeat.
const MAX_DEFERRED_ALARMS = 384;
const MAX_ACTIVITY_ENTRIES = 100;
const MAX_MESSAGE_BYTES = 65_536;
const UNCONFIRMED_COMMAND = 'PLC не подтвердил команду; проверьте фактическое состояние';
type Telemetry = Observation<{ bootId?: unknown; uptimeMs?: unknown }>;

/** @brief Decode the boiler protection observation from heating telemetry. */
function boilerProtectionReport(value: unknown): BoilerProtectionReport | undefined {
  if (!object(value)) return;
  const { targetC, thresholdC, recovered, restartEnabled, restartOutcome } = value;
  if (
    typeof targetC !== 'number' ||
    !(targetC >= 5 && targetC <= 125) ||
    typeof thresholdC !== 'number' ||
    !(thresholdC > 0 && thresholdC <= targetC - 0.5) ||
    typeof recovered !== 'boolean' ||
    typeof restartEnabled !== 'boolean'
  )
    return;
  switch (restartOutcome) {
    case 'idle':
    case 'pulsing':
    case 'relay-cycle-confirmed':
    case 'interrupted':
    case 'unconfirmed':
      return { targetC, thresholdC, recovered, restartEnabled, restartOutcome };
  }
}

/** @brief Project power monitoring into the currently reported alarm status. */
function powerAlarmStatus(
  data: Record<string, unknown>,
): data is PowerAlarmStatus & Record<string, unknown> {
  if (
    !identifier(data.bootId, 96) ||
    !integer(data.uptimeMs) ||
    typeof data.enabled !== 'boolean' ||
    !Array.isArray(data.items) ||
    data.items.length > 16
  )
    return false;
  const ids = new Set<string>();
  return data.items.every((item: unknown) => {
    if (
      !object(item) ||
      typeof item.id !== 'string' ||
      !identifier(item.id, 32) ||
      ids.has(item.id) ||
      !text(item.name, 128) ||
      typeof item.notify !== 'boolean' ||
      (item.phaseCount !== 1 && item.phaseCount !== 3) ||
      !Array.isArray(item.inputIds) ||
      item.inputIds.length !== item.phaseCount ||
      new Set(item.inputIds).size !== item.phaseCount ||
      item.inputIds.some((input: unknown) => !text(input, 32) || !input) ||
      !Array.isArray(item.phasePresent) ||
      item.phasePresent.length !== item.phaseCount ||
      !Array.isArray(item.phaseAlarms) ||
      item.phaseAlarms.length !== item.phaseCount ||
      [...item.phasePresent, ...item.phaseAlarms].some(
        (phase: unknown) => phase !== null && typeof phase !== 'boolean',
      )
    )
      return false;
    ids.add(item.id);
    return true;
  });
}
const sequenceFields: Record<WritableControllerKind, string> = {
  sockets: 'socketCommandSequence',
  lights: 'lightCommandSequence',
  thermostats: 'thermostatCommandSequence',
  security: 'securityCommandSequence',
  tanks: 'tankCommandSequence',
  irrigation: 'irrigationCommandSequence',
};

export interface CommandPacket extends Partial<SecurityCommandFence> {
  bootId: string;
  id: string;
  value: boolean;
  expected?: boolean;
  baseRevision?: number;
  sequence: number;
  expiresAtUptimeMs: number;
}

interface Pending {
  view: CommandView;
  bootId: string;
  deadline: number;
  sent: boolean;
  recorded?: Promise<void>;
  detachAbort?: () => void;
  resolve(result: CommandView): void;
  timer: ReturnType<typeof setTimeout>;
}

/** @brief Parse bounded JSON and reject poison keys and excessive nesting before publication. */
function decode(payload: Uint8Array | string): Record<string, unknown> | null {
  if (Buffer.byteLength(payload) > MAX_MESSAGE_BYTES) return null;
  try {
    let nodes = 0;
    const value: unknown = JSON.parse(
      typeof payload === 'string' ? payload : Buffer.from(payload).toString('utf8'),
    );
    const valid = (part: unknown, depth: number): boolean => {
      if (++nodes > 8192 || depth > 16) return false;
      if (Array.isArray(part)) return part.every((child) => valid(child, depth + 1));
      if (object(part))
        return Object.entries(part).every(
          ([key, child]) => !reservedKeys.has(key) && valid(child, depth + 1),
        );
      return (
        part === null ||
        typeof part === 'string' ||
        typeof part === 'boolean' ||
        (typeof part === 'number' && Number.isFinite(part))
      );
    };
    return object(value) && valid(value, 0) ? value : null;
  } catch {
    return null;
  }
}

/** @brief Do not relay allowlisted key serials or credential-like fields to browsers. */
function publicData(value: Record<string, unknown>): Record<string, unknown> {
  const result = structuredClone(value);
  const redact = (part: unknown): void => {
    if (Array.isArray(part)) part.forEach(redact);
    else if (object(part)) {
      for (const key of Object.keys(part)) {
        if (['keys', 'password', 'secret', 'token', 'credentials'].includes(key.toLowerCase()))
          delete part[key];
        else redact(part[key]);
      }
    }
  };
  redact(result);
  return result;
}

/** @brief Keep display snapshots separate from evidence authorizing operative commands. */
export class HubRegistry {
  private readonly devices = new Map<string, Device>();
  private readonly history: CommandView[];
  private readonly outages: DeviceOutage[];
  private readonly openOutages = new Map<string, DeviceOutage>();
  private readonly activityWrites = new Map<Promise<void>, string>();
  private readonly pending = new Map<string, Pending>();
  private labels: Record<string, DeviceLabel>;
  private connected = false;
  private brokerError: string | null = null;
  private epoch = 0;
  // A confirmation can outlive this hub while the PLC keeps the same boot and revision.
  // Start above legacy counters and leave room for reconnects within a safe JSON integer.
  private nextDeviceGeneration = randomInt(2 ** 32, 2 ** 48);
  private readonly visibility: DeviceVisibility;
  private readonly leakRoster: LeakProtectionRoster;
  private readonly security: SecurityLeases;
  private readonly water: RemoteWaterDirectory;
  private readonly temperatures: RemoteTemperatureDirectory;
  private readonly powerLines: RemotePowerDirectory;
  private readonly buttons: ButtonRouting;

  /** @brief Configure visibility and leak protection membership for the selected transport. */
  constructor(
    private readonly options: EngineOptions,
    private readonly transport: RegistryTransport,
    private readonly now: () => number = () => performance.now(),
    private readonly wallNow: () => string = () => new Date().toISOString(),
  ) {
    this.visibility = new DeviceVisibility(
      options.product.id,
      options.mode === 'mqtt' ? options.deviceRegistryDataDir : undefined,
    );
    this.leakRoster = new LeakProtectionRoster(
      options.product.id,
      options.mode === 'mqtt' ? options.deviceRegistryDataDir : undefined,
    );
    if (options.mode === 'mqtt') {
      this.leakRoster.remember(
        [
          ...(options.knownPlcIds || []),
          ...Object.keys(options.labels),
          ...(options.activity?.outages ?? []).map(({ deviceId }) => deviceId),
        ].filter((id) => !this.isDeviceForgotten(id)),
      );
    }
    this.security = new SecurityLeases({
      productId: options.product.id,
      transport,
      devices: this.devices,
      connected: () => this.connected,
      epoch: () => this.epoch,
      now,
      view: (device) => this.deviceView(device),
    });
    const remote = {
      productId: options.product.id,
      transport,
      devices: this.devices,
      now,
      liveHeartbeat: (device: Device, at: number) => this.liveHeartbeat(device, at),
      label: (id: string) => this.labels[id]?.name,
    };
    this.water = new RemoteWaterDirectory(remote);
    this.temperatures = new RemoteTemperatureDirectory(remote);
    this.powerLines = new RemotePowerDirectory(remote);
    this.buttons = new ButtonRouting({
      ...remote,
      controller: (device, kind) => this.controllerView(device, kind, now()),
      dispatch: (target, kind, item, expected, source, input) =>
        this.command(target, kind, item, !expected, 2000, undefined, {
          expected,
          kind,
          source,
          input,
        }),
    });
    this.labels = structuredClone(options.labels);
    const visible = ({ deviceId }: { deviceId: string }) => !this.visibility.get(deviceId);
    this.history = structuredClone(options.activity?.commands ?? [])
      .filter(visible)
      .slice(0, MAX_ACTIVITY_ENTRIES);
    this.outages = structuredClone(options.activity?.outages ?? []).filter(visible);
    for (const outage of this.outages)
      if (outage.onlineAt === null) this.openOutages.set(outage.deviceId, outage);
    for (const id of this.leakRoster.required) {
      if (!this.visibility.get(id)) {
        const device = this.device(id);
        if (device) device.availability = 'offline';
      }
    }
  }

  /** @brief Mark a PLC forgotten and stop treating its observations as live. */
  forgetDevice(id: string): void {
    if (!identifier(id, 104) || !id.startsWith(`${this.options.product.id}-`)) {
      throw new EngineError('Некорректный идентификатор PLC', 400);
    }
    this.visibility.set(id, 'cleanup-pending');
    this.leakRoster.forget(id);
    const device = this.devices.get(id);
    if (device) {
      this.nextDeviceGeneration = Math.max(
        this.nextDeviceGeneration,
        device.connectionGeneration + 1,
      );
      this.devices.delete(id);
    }
    this.water.forget(id);
    this.temperatures.forget(id);
    this.powerLines.forget(id);
    this.buttons.forget(id);
    this.security.invalidate(id, true);
    this.finishDevice(id, 'PLC удалён из хаба; результат команды неизвестен');
    this.openOutages.delete(id);
    for (const entries of [this.history, this.outages]) {
      for (let index = entries.length - 1; index >= 0; index--) {
        if (entries[index].deviceId === id) entries.splice(index, 1);
      }
    }
  }

  /** @brief Check whether the device was explicitly unlinked. */
  isDeviceForgotten(id: string): boolean {
    const state = this.visibility.get(id);
    return state === 'cleanup-pending' || state === 'cleanup-complete';
  }

  /** @brief Allow reports from a deliberately restored device. */
  permitDevice(id: string): void {
    if (this.isDeviceForgotten(id)) this.visibility.set(id, 'awaiting-heartbeat');
    this.leakRoster.remember([id]);
  }

  /** @brief Identify forgotten PLCs awaiting retained-topic removal. */
  pendingDeviceCleanups(): string[] {
    return this.visibility.pendingCleanups();
  }

  /** @brief Mark retained-topic cleanup complete for one PLC. */
  completeDeviceCleanup(id: string): void {
    if (this.visibility.get(id) === 'cleanup-pending') this.visibility.set(id, 'cleanup-complete');
  }

  /** @brief Invalidate freshness and outstanding work whenever the MQTT connection is lost. */
  setConnection(connected: boolean, error: string | null = null): void {
    if (this.connected !== connected) {
      this.epoch++;
      this.security.invalidateAll();
      for (const device of this.devices.values()) {
        device.connectionGeneration++;
        device.deferredAlarms.length = 0;
      }
      if (!connected) this.finishAll('Связь с брокером потеряна; результат команды неизвестен');
    }
    this.connected = connected;
    this.brokerError = error;
  }

  /** @brief Accept only known topic shapes and structurally valid firmware snapshots. */
  receive(topic: string, payload: Uint8Array | string, retained = false): void {
    if (!this.connected || Buffer.byteLength(payload) > MAX_MESSAGE_BYTES) return;
    const parts = topic.split('/');
    if (
      parts[0] !== this.options.product.id ||
      !identifier(parts[1], 104) ||
      !parts[1].startsWith(`${this.options.product.id}-`)
    )
      return;
    const id = parts[1];
    const heartbeat = parts.length === 4 && parts[2] === 'system' && parts[3] === 'status';
    const visibility = this.visibility.get(id);
    if (visibility && (visibility !== 'awaiting-heartbeat' || retained || !heartbeat)) return;
    if (parts.length === 3 && parts[2] === 'availability') {
      const value = typeof payload === 'string' ? payload : Buffer.from(payload).toString('utf8');
      if (value !== 'online' && value !== 'offline') return;
      const device = this.device(id);
      if (!device) return;
      if (value === 'online' && device.availability === 'offline') device.connectionGeneration++;
      device.availability = value;
      if (value === 'offline') {
        if (!retained && device.heartbeat?.live && device.heartbeat.epoch === this.epoch)
          this.openOutage(device, 'availability');
        if (device.heartbeat) device.heartbeat.live = false;
        this.invalidateConnection(device);
      }
      return;
    }
    if (
      parts.length === 4 &&
      (parts[2] === 'irrigation-water' ||
        parts[2] === REMOTE_TEMPERATURE_TOPIC ||
        parts[2] === REMOTE_BOILER_POWER_TOPIC)
    ) {
      if (retained || Buffer.byteLength(payload) > 4096) return;
      const data = decode(payload);
      if (!data) return;
      const directory =
        parts[2] === 'irrigation-water'
          ? this.water
          : parts[2] === REMOTE_TEMPERATURE_TOPIC
            ? this.temperatures
            : this.powerLines;
      if (parts[3] === 'source') directory.report(id, data);
      if (parts[3] === 'request') directory.reply(id, data);
      return;
    }
    const route = parts.slice(2).join('/');
    if (buttonTopics.includes(route)) {
      if (retained || Buffer.byteLength(payload) > 512) return;
      const data = decode(payload);
      if (data) this.buttons.receive(id, route, data);
      return;
    }
    const data = decode(payload);
    if (!data) return;
    if (heartbeat) {
      this.heartbeat(id, data, retained);
      return;
    }
    if (route === 'controllers/heating/status') {
      if (!retained) this.receiveHeatingStatus(id, data);
      return;
    }
    if (route === 'controllers/power/status') {
      if (!retained && powerAlarmStatus(data)) this.receivePowerStatus(id, data);
      return;
    }
    if (
      parts.length !== 5 ||
      parts[2] !== 'controllers' ||
      !controllerKinds.includes(parts[3] as ControllerKind)
    )
      return;
    const kind = parts[3] as ControllerKind;
    if (kind === 'security' && parts[4] === 'event') {
      this.security.receiveTouch(id, data, retained);
      return;
    }
    if (parts[4] === 'ack' && kind !== 'meteo' && kind !== 'leaks')
      this.acknowledge(id, kind, data, retained);
    else if (parts[4] === 'status') this.controller(id, kind, data, retained);
  }

  /** @brief Check heartbeat freshness at the current monotonic time. */
  private liveHeartbeat(device: Device, at: number): Observation | undefined {
    const heartbeat = device.heartbeat;
    return this.connected &&
      heartbeat?.live &&
      heartbeat.epoch === this.epoch &&
      at - (heartbeat.sampleAt ?? heartbeat.at) <= this.options.staleAfterMs &&
      device.availability !== 'offline'
      ? heartbeat
      : undefined;
  }

  /** @brief Check one pending management target without building a dashboard snapshot. */
  liveBootId(id: string, generation?: number): string | undefined {
    const device = this.devices.get(id);
    if (generation !== undefined && device?.connectionGeneration !== generation) return;
    return device && (this.liveHeartbeat(device, this.now())?.data.bootId as string | undefined);
  }

  /** @brief Return detached display values, always recalculating freshness from monotonic time. */
  snapshot(): EngineSnapshot {
    if (this.history.length || this.outages.length) {
      const cutoff = new Date(Date.parse(this.wallNow()) - HISTORY_WINDOW_MS).toISOString();
      pruneActivity(this.history, this.outages, cutoff);
    }
    const devices = [...this.devices.values()]
      .map((device) => this.deviceView(device))
      .sort((a, b) => a.name.localeCompare(b.name, 'ru'));
    const reported = new Set(
      devices
        .filter(({ controllers }) => controllers.leaks?.fresh && !controllers.leaks.data.error)
        .map(({ id }) => id),
    );
    const unconfirmed = new Set(
      this.leakRoster.required.filter((id) => !this.isDeviceForgotten(id) && !reported.has(id)),
    );
    for (const { id, online } of devices) if (online && !reported.has(id)) unconfirmed.add(id);
    return {
      broker: { connected: this.connected, error: this.brokerError },
      devices,
      commands: structuredClone(this.history),
      outages: structuredClone(this.outages),
      unconfirmedLeakPlcs: this.leakRoster.available ? [...unconfirmed] : null,
    };
  }

  /** Observe a missed PLC heartbeat only while the local broker is reachable. */
  checkOutages(): void {
    if (!this.connected) return;
    const at = this.now();
    for (const device of this.devices.values()) this.checkHeartbeatTimeout(device, at);
  }

  /** @brief Open an outage after a missed heartbeat deadline. */
  private checkHeartbeatTimeout(device: Device, at: number): void {
    const heartbeat = device.heartbeat;
    if (
      heartbeat?.live &&
      heartbeat.epoch === this.epoch &&
      device.availability !== 'offline' &&
      !this.openOutages.has(device.id) &&
      at - (heartbeat.sampleAt ?? heartbeat.at) > this.options.staleAfterMs
    ) {
      // The next heartbeat can arrive without an MQTT offline packet or a new boot.
      device.connectionGeneration++;
      this.invalidateConnection(device);
      this.openOutage(device, 'timeout');
    }
  }

  /** @brief End outstanding work and require new controller reports after loss of contact. */
  private invalidateConnection(device: Device): void {
    this.security.invalidate(device.id);
    device.deferredAlarms.length = 0;
    if (device.heatingAlarm) device.heatingAlarm.live = false;
    if (device.powerAlarm) device.powerAlarm.live = false;
    for (const observation of device.controllers.values()) observation.live = false;
    this.finishDevice(device.id, 'PLC отключён; результат команды неизвестен');
  }

  /** @brief Begin tracking a new loss of contact. */
  private openOutage(device: Device, reason: DeviceOutage['reason']): void {
    if (this.openOutages.has(device.id)) return;
    const outage: DeviceOutage = {
      id: randomUUID(),
      deviceId: device.id,
      deviceName: this.labels[device.id]?.name || device.id,
      offlineAt: this.wallNow(),
      onlineAt: null,
      reason,
    };
    this.openOutages.set(device.id, outage);
    this.recordOutage(outage);
  }

  /** @brief Finalize an outage when the device reports again. */
  private recoverOutage(deviceId: string): void {
    const outage = this.openOutages.get(deviceId);
    if (!outage) return;
    this.openOutages.delete(deviceId);
    const observed = this.wallNow();
    // The real-time clock can move backwards while this controller is offline.
    const onlineAt = observed >= outage.offlineAt ? observed : outage.offlineAt;
    this.recordOutage({ ...outage, onlineAt });
  }

  /** @brief Store one confirmed outage for connection history. */
  private recordOutage(outage: DeviceOutage): void {
    const index = this.outages.findIndex(({ id }) => id === outage.id);
    if (index !== -1) this.outages.splice(index, 1);
    this.outages.unshift(outage);
    if (this.outages.length - this.openOutages.size > MAX_ACTIVITY_ENTRIES) {
      const oldestClosed = this.outages.findLastIndex(({ onlineAt }) => onlineAt !== null);
      this.outages.splice(oldestClosed, 1);
    }
    this.options.activity?.outageChanged?.({ ...outage });
  }

  /** @brief Subscribe to reported physical security key events. */
  onSecurityTouch(handler: (event: SecurityTouchEvent) => void): () => void {
    return this.security.onTouch(handler);
  }

  /** @brief Publish a session-specific lease to a security controller. */
  sendSecurityLease(deviceId: string, input: SecurityLeaseInput): Promise<SecurityCommandFence> {
    return this.security.sendLease(deviceId, input);
  }

  /** @brief Persist hub-owned presentation; legacy renames retain the selected illustration. */
  rename(
    deviceId: string,
    name: string,
    room: string,
    illustrationId?: DeviceIllustrationId,
  ): void {
    if (!this.devices.has(deviceId)) throw new EngineError('PLC не найден', 404);
    if (illustrationId !== undefined && !isDeviceIllustrationId(illustrationId))
      throw new EngineError('Выберите изображение устройства из каталога', 400);
    const cleanName = name.trim(),
      cleanRoom = room.trim();
    if (!text(cleanName, 128) || !cleanName || !text(cleanRoom, 128))
      throw new EngineError('Проверьте название и помещение', 400);
    const selected = illustrationId ?? this.labels[deviceId]?.illustrationId;
    const labels = {
      ...this.labels,
      [deviceId]: {
        name: cleanName,
        room: cleanRoom,
        ...(selected === undefined ? {} : { illustrationId: selected }),
      },
    };
    this.options.onLabelsChanged(labels);
    this.labels = labels;
  }

  /** @brief Send one explicit target, then resolve only from a matching PLC ACK or uncertainty. */
  async command(
    deviceId: string,
    kind: WritableControllerKind,
    itemId: string,
    value: boolean,
    budgetMs?: number,
    fence?: SecurityCommandFence,
    button?: { expected: boolean; kind: ButtonTargetKind; source: string; input: string },
    target?: SwitchCommandTarget,
    guard?: CommandGuard,
  ): Promise<CommandView> {
    const at = this.now();
    if (guard?.deadline !== undefined)
      budgetMs = Math.min(budgetMs ?? Infinity, guard.deadline - at);
    const timeoutMs =
      budgetMs === undefined
        ? this.options.commandTimeoutMs
        : Math.min(this.options.commandTimeoutMs, Math.floor(budgetMs));
    // Local ACK timers may be short; only an explicit upstream budget has the 250 ms dispatch floor.
    if (
      guard?.signal?.aborted ||
      !Number.isFinite(timeoutMs) ||
      timeoutMs < 1 ||
      (budgetMs !== undefined && (!Number.isFinite(budgetMs) || budgetMs < 250))
    )
      throw new EngineError('Срок команды истёк до отправки', 408);
    if (
      !identifier(deviceId, 104) ||
      !deviceId.startsWith(`${this.options.product.id}-`) ||
      !identifier(itemId, 32) ||
      typeof value !== 'boolean' ||
      !['sockets', 'lights', 'thermostats', 'security', 'tanks', 'irrigation'].includes(kind)
    )
      throw new EngineError('Некорректная команда', 400);
    const device = this.devices.get(deviceId);
    if (!device) throw new EngineError('PLC не найден', 404);
    const { view, module, supportsWireRevision } = this.commandTarget(device, kind, itemId, value);
    const pendingKey = this.key(deviceId, kind);
    if (this.pending.has(pendingKey))
      throw new EngineError('Предыдущая команда ещё ожидает подтверждения');
    const heartbeat = device.heartbeat!;
    const leaseDeadline = this.security.commandDeadline(device, kind, fence);
    const bootId = heartbeat.data.bootId as string;
    // The hub checks every individual security target, including on legacy PLCs.
    const checkRevision = kind === 'security' ? target !== undefined : supportsWireRevision;
    const revision = checkRevision ? module.data.revision : undefined;
    if (target && revision === undefined)
      throw new EngineError('PLC не поддерживает проверку ревизии для этой команды', 409);
    if (revision !== undefined && (!integer(revision, MAX_SEQUENCE) || revision === 0))
      throw new EngineError('PLC передал некорректную ревизию канала', 503);
    if (
      target &&
      (target.bootId !== bootId ||
        target.baseRevision !== revision ||
        (kind === 'security' && target.connectionGeneration !== view.connectionGeneration))
    )
      throw new EngineError('Привязка канала изменилась. Обновите состояние');
    const last = device.sequences.get(kind);
    const heartbeatSequence = heartbeat.data[sequenceFields[kind]] as number;
    if (!integer(heartbeatSequence, MAX_SEQUENCE))
      throw new EngineError('PLC ещё не передал счётчик команд этого модуля', 503);
    const statusSequence = module.data.commandSequence as number;
    const previous = Math.max(
      last?.bootId === bootId ? last.value : 0,
      heartbeatSequence,
      statusSequence,
    );
    if (previous >= MAX_SEQUENCE)
      throw new EngineError('Исчерпан счётчик команд; требуется перезапуск PLC');
    const sequence = previous + 1;
    // Heartbeat uptime has one-second quantization; using its lower bound expires conservatively.
    const deadline =
      heartbeatUptime(heartbeat, at) +
      (budgetMs === undefined ? Math.min(this.options.commandTimeoutMs + 3000, 20_000) : timeoutMs);
    const packet: CommandPacket = {
      bootId,
      id: itemId,
      value,
      sequence,
      expiresAtUptimeMs: Math.min(deadline, leaseDeadline),
      ...(supportsWireRevision && revision !== undefined && { baseRevision: revision }),
      ...(button && heartbeat.data.buttonCommandVersion === 1 && { expected: button.expected }),
      ...(fence
        ? {
            hubEpoch: fence.hubEpoch,
            modeRevision: fence.modeRevision,
            leaseSequence: fence.leaseSequence,
          }
        : {}),
    };
    const activity = this.options.activity;
    const context = activity?.context?.();
    const command: CommandView = {
      id: randomUUID(),
      deviceId,
      controller: kind,
      itemId,
      value,
      sequence,
      status: 'pending',
      createdAt: this.wallNow(),
      completedAt: null,
      error: null,
      deviceName: view.name,
      ...(button
        ? {
            actor: {
              source: 'system',
              name: `Кнопка · ${this.labels[button.source]?.name || button.source}`,
              id: `${button.source}/${button.input}`,
            },
          }
        : context && { actor: { ...context.actor } }),
      ...(context?.sceneRunId && { sceneRunId: context.sceneRunId }),
    };
    device.sequences.set(kind, { bootId, value: sequence });
    this.history.unshift(command);
    this.history.splice(MAX_ACTIVITY_ENTRIES);
    const result = new Promise<CommandView>((resolve) => {
      const timer = setTimeout(
        () => this.finish(pendingKey, 'unknown', UNCONFIRMED_COMMAND),
        timeoutMs,
      );
      this.pending.set(pendingKey, {
        view: command,
        bootId,
        deadline: at + timeoutMs,
        sent: false,
        resolve,
        timer,
      });
    });
    const pending = this.pending.get(pendingKey)!;
    const failed = () => {
      if (this.pending.get(pendingKey)?.view !== command) return;
      this.finish(
        pendingKey,
        'unknown',
        'Отправка не подтверждена; команда не будет повторена автоматически',
      );
    };
    const send = () => {
      const now = this.now();
      const remaining = pending.deadline - now;
      if (
        guard?.signal?.aborted ||
        remaining <= 0 ||
        (budgetMs !== undefined && at + budgetMs - now < 250)
      ) {
        this.finish(pendingKey, 'rejected', 'Срок запроса истёк до отправки команды');
        return;
      }
      pending.sent = true;
      try {
        // The ACK timer still bounds a transport write that never calls back.
        void this.transport
          .publish(
            `${this.options.product.id}/${deviceId}/controllers/${kind}/set`,
            JSON.stringify(packet),
            Math.ceil(remaining / 1000),
          )
          .catch(failed);
      } catch {
        failed();
      }
    };
    const started = activity?.commandStarted;
    if (!started) {
      send();
    } else {
      const entry = structuredClone(command);
      const recorded = Promise.resolve().then(() => started(entry));
      pending.recorded = recorded;
      const signal = guard?.signal;
      if (signal) {
        const abort = () => {
          if (!pending.sent && this.pending.get(pendingKey) === pending)
            this.finish(pendingKey, 'rejected', 'Запрос отменён до отправки команды');
        };
        signal.addEventListener('abort', abort, { once: true });
        pending.detachAbort = () => signal.removeEventListener('abort', abort);
      }
      void recorded.then(
        () => {
          if (this.pending.get(pendingKey) !== pending) return;
          try {
            // A database wait can make the original command authorization or lease stale.
            const current = this.commandTarget(device, kind, itemId, value);
            if (
              (revision !== undefined && current.module.data.revision !== revision) ||
              (kind === 'security' &&
                target &&
                (target.connectionGeneration !== current.view.connectionGeneration ||
                  current.supportsWireRevision !== supportsWireRevision))
            )
              throw new EngineError('Привязка канала изменилась. Обновите состояние');
            if (
              button &&
              buttonTargetValue(button.kind, current.module, itemId) !== button.expected
            )
              throw new EngineError('Состояние устройства изменилось после нажатия кнопки');
            const latest = device.heartbeat!;
            const latestSequence = latest.data[sequenceFields[kind]];
            if (
              latest.data.bootId !== bootId ||
              !integer(latestSequence, MAX_SEQUENCE) ||
              latestSequence >= sequence ||
              (current.module.data.commandSequence as number) >= sequence
            )
              throw new EngineError('Состояние PLC изменилось до отправки команды');
            this.security.commandDeadline(device, kind, fence);
            const uptime = fence
              ? this.security.uptime(device)
              : heartbeatUptime(latest, this.now());
            if (uptime >= packet.expiresAtUptimeMs)
              throw new EngineError('Срок команды истёк до отправки', 408);
            send();
          } catch (error) {
            this.finish(
              pendingKey,
              'rejected',
              error instanceof EngineError ? error.message : 'Команда не отправлена',
            );
          }
        },
        () => {
          if (this.pending.get(pendingKey) === pending)
            this.finish(
              pendingKey,
              'rejected',
              'Не удалось записать команду в журнал. Команда не отправлена',
            );
        },
      );
    }
    return result;
  }

  /** @brief Resolve a command target against current device telemetry. */
  private commandTarget(
    device: Device,
    kind: WritableControllerKind,
    itemId: string,
    value: boolean,
  ) {
    const view = this.deviceView(device);
    const module = view.controllers[kind];
    if (!view.online || !module?.fresh)
      throw new EngineError('Нет свежих данных PLC; команда не отправлена', 503);
    if (module.data.enabled !== true && !(kind === 'security' && !value))
      throw new EngineError('Модуль выключен');
    if (kind === 'security') {
      if (itemId !== 'alarm') throw new EngineError('Неизвестная команда охраны', 400);
      if (value && module.data.readyToArm !== true)
        throw new EngineError(
          text(module.data.armBlockReason, 512)
            ? module.data.armBlockReason
            : 'Охрана ещё не готова к постановке',
        );
    } else {
      const item = (module.data.items as Record<string, unknown>[]).find(
        (item) => item.id === itemId,
      );
      if (!item) throw new EngineError('Канал не найден', 404);
      if (
        value &&
        !['thermostats', 'tanks', 'irrigation'].includes(kind) &&
        item.available !== true
      )
        throw new EngineError('Канал недоступен');
    }
    // deviceView also advertises hub-side security checks. Only PLC telemetry
    // establishes support for the optional SET field on newer controllers.
    const supportsWireRevision =
      kind === 'sockets' ||
      kind === 'lights' ||
      device.controllers.get(kind)?.data.commandRevisionVersion === 1;
    return { view, module, supportsWireRevision };
  }

  /** @brief Stop all outstanding waits without claiming that physical actions were undone. */
  close(): void {
    this.finishAll('Хаб остановлен; результат команды неизвестен');
    this.setConnection(false);
  }

  /** @brief Deliver buffered activity for one PLC. */
  async flushActivity(deviceId?: string): Promise<void> {
    await Promise.all(
      [...this.activityWrites]
        .filter(([, id]) => deviceId === undefined || id === deviceId)
        .map(([write]) => write),
    );
  }

  /** @brief Resolve the registry entry for a device identifier. */
  private device(id: string): Device | undefined {
    let device = this.devices.get(id);
    if (!device && this.devices.size < MAX_DEVICES) {
      device = {
        id,
        controllers: new Map(),
        deferredAlarms: [],
        sampleTicks: new Map(),
        availability: 'unknown',
        retiredBoots: new Set(),
        sequences: new Map(),
        connectionGeneration: this.nextDeviceGeneration,
      };
      this.devices.set(id, device);
    }
    return device;
  }

  /** @brief Accept heartbeat timing and detect a new device boot. */
  private heartbeat(id: string, data: Record<string, unknown>, retained: boolean): void {
    if (
      data.deviceId !== id ||
      data.product !== this.options.product.name ||
      data.schemaVersion !== 1 ||
      !identifier(data.bootId, 96) ||
      !integer(data.sequence, MAX_SEQUENCE) ||
      data.sequence < 1 ||
      !integer(data.uptimeSec, Math.floor((Number.MAX_SAFE_INTEGER - 60_000) / 1000)) ||
      !text(data.boardId, 64) ||
      !text(data.firmwareVersion, 64)
    )
      return;
    for (const [kind, key] of Object.entries(sequenceFields)) {
      if ((kind === 'tanks' || kind === 'irrigation') && data[key] === undefined) continue; // Optional modules on older firmware.
      if (!integer(data[key], MAX_SEQUENCE)) return;
    }
    if (this.visibility.get(id) === 'awaiting-heartbeat') {
      if (this.devices.size >= MAX_DEVICES) return;
      try {
        this.visibility.set(id);
      } catch {
        // Keep the PLC hidden until the re-enrollment can be saved.
        return;
      }
    }
    const device = this.device(id);
    if (!device || device.retiredBoots.has(data.bootId)) return;
    const previous = device.heartbeat;
    // Reconnect caches must not lower the last observed heartbeat high-water mark.
    if (retained && previous) return;
    if (
      previous?.data.bootId === data.bootId &&
      !retained &&
      ((data.sequence as number) <= (previous.data.sequence as number) ||
        (data.uptimeSec as number) < (previous.data.uptimeSec as number))
    )
      return;
    const at = this.now();
    const hadLiveBoot = this.liveHeartbeat(device, at)?.data.bootId === data.bootId;
    if (!retained) this.checkHeartbeatTimeout(device, at);
    const sampleAt = heartbeatSampleAt(previous, data.bootId, data.uptimeSec, at);
    if (at - sampleAt > this.options.staleAfterMs) return;
    if (previous && previous.data.bootId !== data.bootId) {
      if (!retained) {
        device.retiredBoots.add(previous.data.bootId as string);
        if (device.retiredBoots.size > 64)
          device.retiredBoots.delete(device.retiredBoots.values().next().value!);
      }
      device.sequences.clear();
      device.sampleTicks.clear();
      this.security.invalidate(id, true);
      for (const observation of device.controllers.values())
        if (observation.data.bootId !== data.bootId) observation.live = false;
      this.finishDevice(id, 'PLC перезапущен; результат предыдущей команды неизвестен');
    }
    if (!retained && device.availability === 'offline') device.connectionGeneration++;
    device.heartbeat = {
      data,
      at,
      sampleAt,
      wall: this.wallNow(),
      live: !retained,
      epoch: this.epoch,
    };
    this.leakRoster.remember([id]);
    if (!retained) {
      device.availability = 'online';
      this.recoverOutage(id);
      this.flushAlarms(device, at);
      for (const [kind, observation] of device.controllers) {
        if ((kind === 'security' || kind === 'leaks') && observation.sampleAt === undefined)
          continue;
        if (!this.bindSample(device, kind, observation, at)) continue;
        // Weather history only records measurements received while the PLC was online.
        if (kind !== 'meteo' || hadLiveBoot) this.reportController(device, kind, observation, at);
      }
      // Recalculate the age of confirmed snapshots without reporting the same edge again.
      if (device.heatingAlarm?.sampleAt !== undefined)
        this.bindSample(device, 'heating', device.heatingAlarm, at);
      if (device.powerAlarm?.sampleAt !== undefined)
        this.bindSample(device, 'power', device.powerAlarm, at);
    }
  }

  /** @brief Keep ahead-of-clock samples pending until a live heartbeat confirms their time. */
  private sampleAge(device: Device, observation: Telemetry, at: number): number | undefined {
    const heartbeat = this.liveHeartbeat(device, at);
    if (!heartbeat || heartbeat.data.bootId !== observation.data.bootId) return;
    const age = heartbeatUptime(heartbeat, at) - (observation.data.uptimeMs as number);
    if (age >= -1500) return age;
  }

  /** @brief Return true on first confirmation, undefined while waiting for heartbeat evidence. */
  private bindSample(
    device: Device,
    kind: ControllerKind | 'heating' | 'power',
    observation: Telemetry | undefined,
    at: number,
  ): boolean | undefined {
    if (!observation?.live || observation.epoch !== this.epoch) return false;
    const age = this.sampleAge(device, observation, at);
    if (age === undefined) return;
    const first = observation.sampleAt === undefined;
    const tick = observation.data.uptimeMs as number;
    if (first && tick <= (device.sampleTicks.get(kind) ?? -1)) return false;
    device.sampleTicks.set(kind, tick);
    // Uptime is truncated to whole seconds. Rebinding may only shorten the lifetime.
    observation.sampleAt = Math.min(observation.sampleAt ?? observation.at, at - age - 1000);
    return first;
  }

  /** @brief An unconfirmed packet cannot by itself release older pending alarms. */
  private receiveAlarm(device: Device, alarm: AlarmObservation): void {
    const { observation } = alarm;
    if (!observation.live) return;
    const pending = device.deferredAlarms;
    pending.push(alarm);
    if (this.sampleAge(device, observation, observation.at) !== undefined)
      this.flushAlarms(device, observation.at, alarm.kind);
    else if (pending.length > MAX_DEFERRED_ALARMS) {
      // Shed the oldest superseded report, always retaining the last state per topic.
      const index = pending.findIndex(
        ({ kind }, i) => pending.findLastIndex((row) => row.kind === kind) > i,
      );
      pending.splice(index, 1);
    }
  }

  /** @brief Confirm live alarm edges in arrival order without replacing the current snapshot. */
  private flushAlarms(device: Device, at: number, topic?: AlarmObservation['kind']): void {
    if (!device.deferredAlarms.length) return;
    device.deferredAlarms = device.deferredAlarms.filter((alarm) => {
      const { kind, observation } = alarm;
      if (
        at - observation.at > this.options.staleAfterMs ||
        (!topic && observation.data.bootId !== device.heartbeat?.data.bootId)
      )
        return false;
      // Only a heartbeat can confirm other topics, especially a pending control target.
      if (topic && kind !== topic) return true;
      const first = this.bindSample(device, kind, observation, at);
      if (first === undefined) return true;
      if (!first || !this.freshTelemetry(device, observation, at)) return false;
      if (kind === 'heating') this.reportHeating(device, observation);
      else if (kind === 'power') this.reportPowerAlarm(device, observation);
      else if (kind === 'leaks') this.reportLeakAlarm(device, observation);
      else this.reportSecurityAlarm(device, observation);
      return false;
    });
  }

  /** @brief Process telemetry for a controller kind and current PLC session. */
  private controller(
    id: string,
    kind: ControllerKind,
    data: Record<string, unknown>,
    retained: boolean,
  ): void {
    if (
      !identifier(data.bootId, 96) ||
      !integer(data.uptimeMs) ||
      typeof data.enabled !== 'boolean' ||
      !Array.isArray(data.items) ||
      data.items.length > 16 ||
      data.items.some(
        (item) => !object(item) || !identifier(item.id, 32) || !text(item.name, 128),
      ) ||
      (kind !== 'meteo' && kind !== 'leaks' && !integer(data.commandSequence, MAX_SEQUENCE))
    )
      return;
    if (kind === 'tanks' && data.items.some((item) => !validTankTelemetry(item))) return;
    if (kind === 'irrigation' && data.items.some((item) => !validIrrigationTelemetry(item))) return;
    if (kind === 'leaks' && data.items.some((item) => !validLeakTelemetry(item))) return;
    const device = this.device(id);
    if (!device || device.retiredBoots.has(data.bootId)) return;
    const previous = device.controllers.get(kind);
    if (retained && previous) return;
    if (previous?.data.bootId === data.bootId) {
      // Only a cached startup sample can be confirmed by a live packet at the same tick.
      // An offline event or an MQTT reconnect must not requalify a previously live sample.
      const last = previous.data.uptimeMs as number;
      if (data.uptimeMs < last || (data.uptimeMs === last && !previous.retained)) return;
    }
    const observation = {
      data: publicData(data),
      at: this.now(),
      wall: this.wallNow(),
      live: !retained,
      retained,
      epoch: this.epoch,
    };
    // Close the previous connection before storing the first report after a missed heartbeat.
    if (!retained && (kind === 'security' || kind === 'leaks'))
      this.checkHeartbeatTimeout(device, observation.at);
    device.controllers.set(kind, observation);
    if (kind === 'leaks') this.leakRoster.remember([id]);
    if (kind === 'security' || kind === 'leaks') this.receiveAlarm(device, { kind, observation });
    else if (this.bindSample(device, kind, observation, observation.at))
      this.reportController(device, kind, observation, observation.at);
  }

  /** @brief Route newly confirmed telemetry through the same handlers regardless of arrival order. */
  private reportController(
    device: Device,
    kind: ControllerKind,
    observation: Observation,
    at: number,
  ): void {
    this.reportOutput(device, kind, at);
    if (kind === 'thermostats') this.reportThermostats(device, at);
    if (
      this.options.onMeteo &&
      kind === 'meteo' &&
      observation.data.enabled &&
      this.freshTelemetry(device, observation, at)
    )
      this.options.onMeteo(device.id, observation.data, observation.wall);
  }

  /** @brief Report confirmed output changes. */
  private reportOutput(device: Device, kind: ControllerKind, at: number): void {
    if (!this.options.onOutput || !['lights', 'sockets', 'tanks', 'irrigation'].includes(kind))
      return;
    const report = this.controllerView(device, kind, at);
    if (report?.fresh) this.options.onOutput(device.id, device.connectionGeneration, report);
  }

  /** @brief Record thermostat measurements and relay state. */
  private reportThermostats(device: Device, at: number): void {
    if (!this.options.onThermostats) return;
    const thermostats = this.controllerView(device, 'thermostats', at);
    if (thermostats?.fresh) {
      this.options.onThermostats({
        id: device.id,
        name: this.labels[device.id]?.name || device.id,
        online: true,
        bootId: thermostats.data.bootId as string,
        connectionGeneration: device.connectionGeneration,
        controllers: { thermostats },
      });
    }
  }

  /** @brief Evaluate leak alarms from current sensor reports. */
  private reportLeakAlarm(device: Device, leaks: Observation): void {
    const zones = rows(leaks.data.items);
    const relevant =
      Boolean(leaks.data.error) ||
      (leaks.data.enabled === true && zones.length > 0) ||
      zones.some((zone) => {
        const status = leakStatus(zone, true, true);
        return status.alarm || status.sensors.some((sensor) => sensor.latched === true);
      });
    if (device.controllers.get('leaks') === leaks) this.leakRoster.observe(device.id, relevant);
    this.options.onLeaks?.(device.id, this.labels[device.id]?.name || device.id, leaks.data);
  }

  /** @brief Ingest heating telemetry independently of thermostat commands. */
  private receiveHeatingStatus(id: string, data: Record<string, unknown>): void {
    if (
      !identifier(data.bootId, 96) ||
      !integer(data.uptimeMs) ||
      typeof data.alarm !== 'boolean' ||
      typeof data.notify !== 'boolean'
    )
      return;
    const device = this.device(id);
    if (!device || device.retiredBoots.has(data.bootId)) return;
    const previous = device.heatingAlarm;
    if (previous?.data.bootId === data.bootId && data.uptimeMs <= previous.data.uptimeMs) return;
    const at = this.now();
    this.checkHeartbeatTimeout(device, at);
    const monitoring = heatingMonitorState(data);
    const protection = boilerProtectionReport(data.protection);
    device.heatingAlarm = {
      data: {
        bootId: data.bootId,
        uptimeMs: data.uptimeMs,
        alarm: data.alarm,
        notify: data.notify,
        ...(monitoring && { monitoring }),
        ...(protection && { protection }),
      },
      at,
      wall: this.wallNow(),
      live: true,
      epoch: this.epoch,
    };
    this.receiveAlarm(device, { kind: 'heating', observation: device.heatingAlarm });
  }

  /** @brief Bound telemetry by both time since receipt and age on the confirmed PLC boot. */
  private freshTelemetry(device: Device, observation: Telemetry | undefined, at: number): boolean {
    return (
      observation?.live === true &&
      observation.epoch === this.epoch &&
      observation.sampleAt !== undefined &&
      at - observation.sampleAt <= this.options.staleAfterMs &&
      this.liveHeartbeat(device, at)?.data.bootId === observation.data.bootId
    );
  }

  /** @brief Record the latest heating observation. */
  private reportHeating(device: Device, alarm: Observation<HeatingAlarmStatus>): void {
    const name = this.labels[device.id]?.name || device.id;
    this.options.onHeatingAlarm?.(device.id, name, alarm.data);
    if (alarm.data.monitoring)
      this.options.onHeating?.(
        {
          id: device.id,
          name,
          online: true,
          bootId: alarm.data.bootId,
          connectionGeneration: device.connectionGeneration,
          heatingReceivedAt: alarm.wall,
          monitoring: { heating: { ...alarm.data.monitoring, fresh: true } },
        },
        alarm.data.alarm,
      );
  }

  /** @brief Ingest power monitoring data from a PLC. */
  private receivePowerStatus(id: string, data: PowerAlarmStatus): void {
    const device = this.device(id);
    if (!device || device.retiredBoots.has(data.bootId)) return;
    const previous = device.powerAlarm;
    if (previous?.data.bootId === data.bootId && data.uptimeMs <= previous.data.uptimeMs) return;
    const at = this.now();
    this.checkHeartbeatTimeout(device, at);
    device.powerAlarm = { data, at, wall: this.wallNow(), live: true, epoch: this.epoch };
    this.receiveAlarm(device, { kind: 'power', observation: device.powerAlarm });
  }

  /** @brief Compare current power alarms with the last accepted report. */
  private reportPowerAlarm(device: Device, alarm: Observation<PowerAlarmStatus>): void {
    this.options.onPowerAlarm?.(
      device.id,
      this.labels[device.id]?.name || device.id,
      alarm.data,
      alarm.wall,
      device.connectionGeneration,
    );
  }

  /** @brief Record confirmed changes in security alarms. */
  private reportSecurityAlarm(device: Device, security: Observation): void {
    this.options.onSecurityAlarm?.(
      device.id,
      this.labels[device.id]?.name || device.id,
      security.data,
    );
  }

  /** @brief Match a PLC acknowledgement to its pending command. */
  private acknowledge(
    id: string,
    kind: WritableControllerKind,
    data: Record<string, unknown>,
    retained: boolean,
  ): void {
    if (retained) return;
    const device = this.devices.get(id);
    if (device) this.checkHeartbeatTimeout(device, this.now());
    const key = this.key(id, kind),
      pending = this.pending.get(key);
    if (
      !pending?.sent ||
      data.bootId !== pending.bootId ||
      data.sequence !== pending.view.sequence ||
      data.id !== pending.view.itemId ||
      data.value !== pending.view.value ||
      typeof data.ok !== 'boolean' ||
      (data.error !== undefined && !text(data.error, 1024))
    )
      return;
    if (this.now() >= pending.deadline) {
      this.finish(key, 'unknown', UNCONFIRMED_COMMAND);
      return;
    }
    this.finish(
      key,
      data.ok ? 'applied' : 'rejected',
      data.ok ? null : (data.error as string) || 'PLC отклонил команду',
    );
  }

  /** @brief Describe one controller and its current freshness. */
  private controllerView(
    device: Device,
    kind: ControllerKind,
    at: number,
  ): ControllerView | undefined {
    const observation = device.controllers.get(kind);
    if (!observation) return;
    return {
      kind,
      receivedAt: observation.wall,
      fresh: this.freshTelemetry(device, observation, at),
      data: observation.data,
    };
  }

  /** @brief Project a registry entry into the dashboard device view. */
  private deviceView(device: Device): DeviceView {
    const heartbeat = device.heartbeat;
    const at = this.now();
    const live = Boolean(this.liveHeartbeat(device, at));
    const controllers: Partial<Record<ControllerKind, ControllerView>> = {};
    for (const kind of device.controllers.keys()) {
      controllers[kind] = structuredClone(this.controllerView(device, kind, at)!);
      // Advertise the hub's manual security target check only on versioned telemetry.
      if (kind === 'security') {
        const data = controllers[kind]!.data;
        if (integer(data.revision, MAX_SEQUENCE) && data.revision > 0)
          data.commandRevisionVersion = 1;
      }
      if (kind === 'irrigation') {
        const rows = controllers[kind]!.data.items as Record<string, unknown>[];
        for (const row of rows) {
          const label = this.water.sourceLabel(row.tankId, at);
          if (label) row.tankSourceLabel = label;
        }
      }
    }
    const label = this.labels[device.id];
    const heating = device.heatingAlarm?.data.monitoring;
    const power = device.powerAlarm?.data;
    const monitoring = projectPublicMonitoring(
      {
        heating: heating && {
          ...heating,
          fresh: this.freshTelemetry(device, device.heatingAlarm, at),
        },
        power: power && {
          ...power,
          fresh: this.freshTelemetry(device, device.powerAlarm, at),
        },
      },
      live,
    );
    return {
      id: device.id,
      name: label?.name || device.id,
      room: label?.room || '',
      illustrationId: isDeviceIllustrationId(label?.illustrationId)
        ? label.illustrationId
        : DEFAULT_DEVICE_ILLUSTRATION,
      boardId: String(heartbeat?.data.boardId || ''),
      firmwareVersion: String(heartbeat?.data.firmwareVersion || ''),
      bootId: heartbeat ? String(heartbeat.data.bootId) : null,
      status: live
        ? 'online'
        : device.availability === 'offline'
          ? 'offline'
          : heartbeat
            ? 'stale'
            : 'unknown',
      online: live,
      connectionGeneration: device.connectionGeneration,
      lastSeenAt: heartbeat?.live ? heartbeat.wall : null,
      uptimeSec: heartbeat
        ? live
          ? Math.floor(heartbeatUptime(heartbeat, at) / 1000)
          : (heartbeat.data.uptimeSec as number)
        : null,
      controllers,
      ...(monitoring && { monitoring }),
      management: {
        version: integer(heartbeat?.data.managementVersion, 255)
          ? (heartbeat!.data.managementVersion as number)
          : 0,
        supported:
          heartbeat?.data.managementVersion === 1 &&
          integer(heartbeat.data.managementSequence, MAX_SEQUENCE),
        sequence: integer(heartbeat?.data.managementSequence, MAX_SEQUENCE)
          ? (heartbeat!.data.managementSequence as number)
          : 0,
        busy: false,
      },
    };
  }

  /** @brief Build the per-device controller key used for pending commands. */
  private key(id: string, kind: WritableControllerKind): string {
    return `${id}/${kind}`;
  }

  /** @brief Resolve a command and release its timer. */
  private finish(
    key: string,
    status: 'applied' | 'rejected' | 'unknown',
    error: string | null,
  ): void {
    const pending = this.pending.get(key);
    if (!pending) return;
    clearTimeout(pending.timer);
    pending.detachAbort?.();
    this.pending.delete(key);
    const interruptedBeforeSend = !pending.sent && status === 'unknown';
    pending.view.status = interruptedBeforeSend ? 'rejected' : status;
    pending.view.error = interruptedBeforeSend ? 'Команда не отправлена' : error;
    pending.view.completedAt = this.wallNow();
    const result = structuredClone(pending.view);
    const finished = this.options.activity?.commandFinished;
    if (!finished) {
      pending.resolve(result);
      return;
    }
    const recorded = pending.recorded ?? Promise.resolve();
    const write = recorded
      .catch(() => {})
      .then(() => finished(result))
      .catch(() => {});
    this.activityWrites.set(write, result.deviceId);
    void write.then(() => this.activityWrites.delete(write));
    // Report a PLC acknowledgement promptly even if the database stalls after dispatch.
    const remaining = pending.deadline - this.now();
    if (!pending.sent || status === 'unknown' || remaining <= 0) {
      pending.resolve(result);
      return;
    }
    const report = setTimeout(() => pending.resolve(result), remaining);
    void write.then(() => {
      clearTimeout(report);
      pending.resolve(result);
    });
  }

  /** @brief Settle all commands for a disconnected device. */
  private finishDevice(id: string, error: string): void {
    for (const [key, pending] of this.pending)
      if (pending.view.deviceId === id) this.finish(key, 'unknown', error);
  }

  /** @brief Settle every outstanding command after transport loss. */
  private finishAll(error: string): void {
    for (const key of this.pending.keys()) this.finish(key, 'unknown', error);
  }
}
