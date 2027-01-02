/**
 * @file demo-plc.ts
 * @brief Adapt the tested PLC web-service model to a private, demo-only management transport.
 */
import { createRequire } from 'node:module';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Server } from 'node:http';
import { performance } from 'node:perf_hooks';
import { storedFileInfo } from '../../shared/node/stored-file.js';
import type { ControllerKind, ManagementReply, ManagementRequest } from '../../shared/types.js';
import { controllerKinds } from '../../shared/types.js';
import type { BoilerProtectionReport, PowerAlarmStatus } from '../engine-types.js';
import type { CommandPacket } from './registry.js';
import type { ButtonTargetKind } from './buttons.js';
import type { DemoPreset } from './demo-presets.js';
import {
  isSecurityLeasePacket,
  type SecurityLeasePacket,
  type SecurityTouchPacket,
} from '../../shared/security-sync.js';

type Data = Record<string, unknown>;
type Result = Pick<ManagementReply, 'status' | 'data'>;
export interface DemoCoilRequest {
  address: number;
  channel: number;
  bus: { baudRate: number; parity: string; stopBits: number };
  value?: boolean;
}
interface ButtonBinding {
  id: string;
  targetDeviceId: string;
  targetKind: ButtonTargetKind;
  targetItemId: string;
}
interface ButtonTarget {
  deviceId: string;
  name: string;
  kind: ButtonTargetKind;
  itemId: string;
  itemName: string;
}
type ButtonPress = ButtonBinding & { bootId: string; sequence: number; uptimeMs: number };
interface ModuleData extends Data {
  enabled: boolean;
  revision: number;
  items: Data[];
}
interface Fixture {
  server: Server;
  config: Data & { revision: number; device: { name: string }; hardware: { boardId: string } };
  activeBoardId: string;
  controllers: {
    reboot(boardId?: string): void;
    withCommandGuard<T>(check: () => string, dispatch: () => T): T;
    checkButtonTarget(
      kind: ControllerKind,
      id: string,
      expected: boolean,
      baseRevision?: number,
    ): string;
    snapshot(): Record<ControllerKind, ModuleData> & {
      heating: {
        enabled: boolean;
        revision: number;
        sceneControl?: true;
        boilerRelayId: string;
        pumpRelayId: string;
        boilerActual: boolean | null;
        pumpActual: boolean | null;
        supplyTemperatureC: number | null;
        returnTemperatureC: number | null;
        pumpSupplyTemperatureC: number | null;
        pumpReturnTemperatureC: number | null;
        floorTemperatures: { id: string; name: string; temperatureC: number | null }[];
        boilerProtection: {
          notify: boolean;
          powerLineId: string;
          targetC: number;
          deltaC: number;
          restart: boolean;
        };
        boilerProtectionAlarm: boolean;
        boilerProtectionRecovered: boolean;
        boilerProtectionRestartOutcome: BoilerProtectionReport['restartOutcome'];
      };
      power: Pick<PowerAlarmStatus, 'enabled' | 'items'>;
    };
    exportSettings(): Record<ControllerKind, Data>;
    irrigationWaterSource(): {
      id: string;
      name: string;
      water: boolean | null;
      waterSinceMs?: number;
    }[];
    setIrrigationTime(wall: number, monotonic: number): void;
    setRemoteIrrigationTanks(
      rows: { id: string; name: string; deviceName: string; waterAvailable: boolean | null }[],
      ttlMs: number,
    ): void;
    thermostatMeteoSource(): {
      id: string;
      name: string;
      temperatureC: number | null;
      validForMs: number;
    }[];
    setRemoteMeteo(
      rows: {
        id: string;
        name: string;
        deviceName: string;
        temperatureC: number | null;
        validForMs: number;
      }[],
      elapsedMs: number,
    ): void;
    boilerPowerSource(): { id: string; name: string; power: boolean | null; validForMs: number }[];
    setRemoteBoilerPower(
      rows: {
        id: string;
        name: string;
        deviceName: string;
        power: boolean | null;
        validForMs: number;
      }[],
      elapsedMs: number,
    ): void;
    modules: Record<
      ControllerKind,
      {
        setFaults(values: Data): void;
        counts: Record<string, number>;
        state?(body: Data): Promise<Result>;
        enabled?(body: Data, baseRevision?: number): Promise<Result>;
        armed?(body: Data): Promise<Result>;
      }
    >;
    advanceThermostatTime(milliseconds: number): void;
    advanceSecurityTime(milliseconds: number): void;
    simulateIbutton(body: Data): Promise<unknown>;
    simulateInput(body: { id: string; pressed: boolean }): Result;
    tick(): void;
    modbusAddress(): number | null;
    modbusCoil(request: DemoCoilRequest): Result;
    simulateLeak(body: { id: string; sensorId: string; wet: boolean }): Result;
    simulateTankLevel(body: Data): Promise<unknown>;
    setButtonPressHandler(handler: (item: ButtonBinding) => void): void;
    setRemoteButtonTargets(rows: ButtonTarget[]): void;
    setSecurityTouchHandlers(handlers: {
      decide(key: Data): { value: boolean; busy: boolean } | undefined;
      observed(event: {
        keyId: string;
        keyName: string;
        value: boolean;
        busy: boolean;
        localApplied: boolean;
      }): void;
    }): void;
    close(): void;
  };
  hardware: {
    setInputLevel(id: string, level: boolean): void;
    setFaults(values: Data): void;
    readonly relayRequests: number;
    snapshot(): { relays: Data[]; inputs: { id: string; activeHigh: boolean }[] };
  };
  firmware: { snapshot(): { version: string; imageId: string; runningPartition: string } };
  setMeteoTemperature(id: string, value: number): void;
}
const require = createRequire(import.meta.url);
const fixturePath = new URL('../../firmware/simulator/service.cts', import.meta.url);
const { createMock, defaultProfiles } = require(fileURLToPath(fixturePath)) as {
  createMock(options: Data): Fixture;
  defaultProfiles: readonly { boardId: string; boardName: string }[];
};
/** @brief Resolve a board description for a simulated PLC. */
export function demoBoard(id = defaultProfiles[0].boardId) {
  const profile = defaultProfiles.find(({ boardId }) => boardId === id);
  if (!profile) throw new Error('Неизвестный профиль виртуального PLC');
  const { boardId, boardName } = profile;
  return { boardId, boardName };
}
export const { demoRoms } = require(
  fileURLToPath(new URL('../../firmware/simulator/meteo_mock.cts', import.meta.url)),
) as { demoRoms(port: string): string[] };
const { demoKeys, securityInputLevel } = require(
  fileURLToPath(new URL('../../firmware/simulator/security_mock.cts', import.meta.url)),
) as {
  demoKeys: string[];
  securityInputLevel(sensorType: string, active: boolean, activeHigh: boolean): boolean;
};
export { demoKeys };
const { emptyHeating } = require(
  fileURLToPath(new URL('../../firmware/simulator/heating_mock.cts', import.meta.url)),
) as { emptyHeating(): Data };
/** @brief Create an independent copy of simulated configuration data. */
const clone = <T>(value: T): T => structuredClone(value);
const methods = new Set(['GET', 'POST']);
const route =
  /^\/(?:status|config(?:-storage|\/(?:backup|restore|factory-reset))?|controllers(?:\/(?:buttons|heating(?:\/enabled)?|power|leaks(?:\/valve)?|(?:sockets|lights|meteo|thermostats|security|tanks|irrigation)(?:\/(?:state|enabled|armed|scan))?))?|hardware(?:\/(?:scan|relay))?|firmware(?:\/(?:begin|chunk|finish|abort))?|board-profiles|user|time|reboot)$/;
const rs485Service = new Set(['/network/rs485/diagnostics', '/network/rs485/probe']);

/** @brief Own a single virtual PLC; management, automation and telemetry share these exact models. */
export class DemoPLC {
  readonly fixture: Fixture;
  readonly sequences = {
    sockets: 0,
    lights: 0,
    thermostats: 0,
    security: 0,
    tanks: 0,
    irrigation: 0,
  };
  managementSequence = 0;
  heartbeatSequence = 0;
  bootId: string;
  private began = performance.now();
  private baseUptime = 120_000;
  private readonly token = randomBytes(32).toString('hex');
  private readonly file: string;
  private listening: Promise<string> | null = null;
  private stopped = false;
  private queue: Promise<unknown> = Promise.resolve();
  private readonly activeCommands = new Set<Promise<Result>>();
  private lastRequest: { signature: string; response: Result } | null = null;
  private readonly timers = new Set<ReturnType<typeof setTimeout>>();
  private readonly exposed = new Set<ControllerKind>();
  private securityLease: SecurityLeasePacket | null = null;
  private readonly retiredSecurityEpochs = new Set<string>();
  private securityEventSequence = 0;
  private buttonPressSequence = 0;
  private buttonCatalogueSequence = 0;
  private lastSecurityTouch: Data | null = null;

  /** @brief Allocate a fresh boot identity so telemetry from a restarted simulator stays distinguishable. */
  constructor(
    readonly preset: DemoPreset,
    directory: string,
    private readonly changed: () => void,
    private readonly securityEvent: (event: SecurityTouchPacket) => void = () => {},
    private readonly buttonEvent: (event: ButtonPress) => void = () => {},
    exchangeRs485Coil?: (request: DemoCoilRequest) => Result,
  ) {
    // A recreated demo PLC is a new boot even within the same engine instance.
    // Reusing a retired boot ID would correctly be rejected as stale telemetry.
    this.bootId = preset.bootId + '-' + randomBytes(6).toString('hex');
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    this.file = join(directory, 'config.json');
    let stored: { backup: Data; revision: number; firmware?: Data } | undefined;
    if (storedFileInfo(this.file)) {
      const bytes = readFileSync(this.file);
      if (bytes.length > 131_072) throw new Error('Слишком большой конфиг виртуального PLC');
      stored = JSON.parse(bytes.toString('utf8')) as typeof stored;
      if (!stored || !stored.backup || !Number.isSafeInteger(stored.revision))
        throw new Error('Некорректный конфиг виртуального PLC');
    }
    const { boardId } = demoBoard(preset.boardId);
    const controllerFile = join(directory, 'controllers.json');
    const seeded = !storedFileInfo(controllerFile);
    if (seeded) {
      const settings = stored?.backup.controllers as Record<ControllerKind, Data> | undefined;
      const controllers = settings
        ? {
            irrigation: { revision: 1, enabled: false, items: [] },
            tanks: { revision: 1, enabled: false, items: [] },
            ...Object.fromEntries(
              Object.entries(settings).map(([kind, data]) => [kind, { revision: 1, ...data }]),
            ),
          }
        : preset.controllers;
      const withPower = 'power' in controllers;
      const withHeating = 'heating' in controllers;
      const withLeaks = 'leaks' in controllers;
      const empty = { revision: 1, enabled: false, items: [] };
      writeFileSync(
        controllerFile,
        JSON.stringify({
          version: withPower
            ? 14
            : withHeating
              ? 13
              : withLeaks
                ? 12
                : 'buttons' in controllers
                  ? 11
                  : 10,
          boardId,
          controllers: {
            ...((withPower || withHeating || withLeaks) && { buttons: empty }),
            ...((withPower || withHeating) && { leaks: empty }),
            ...(withPower && { heating: emptyHeating() }),
            ...controllers,
          },
        }),
        { mode: 0o600, flag: 'wx' },
      );
    }
    this.fixture = createMock({
      interactive: true,
      statePath: controllerFile,
      boardId,
      deviceId: preset.id,
      waterUptimeMs: () => this.uptimeMs(),
      mac: 'AA:BB:CC:11:22:' + preset.macSuffix,
      managementToken: this.token,
      onReboot: () => this.didReboot(),
      managementCurrent: (boot: string, deadline: number) =>
        !this.stopped && boot === this.bootId && this.uptimeMs() < deadline,
      initialBackup: stored?.backup,
      initialFirmware: stored?.firmware,
      exchangeRs485Coil,
    });
    this.fixture.controllers.setSecurityTouchHandlers({
      decide: () => {
        const lease = this.freshSecurityLease();
        return lease ? { value: lease.touchArmed, busy: lease.busy } : undefined;
      },
      observed: (event) => {
        const lease = this.freshSecurityLease();
        const sequence = ++this.securityEventSequence;
        this.lastSecurityTouch = {
          accepted: Boolean(lease && !event.busy),
          ignored: event.busy,
          localApplied: event.localApplied,
          value: event.value,
          keyName: event.keyName,
          eventId: `${this.preset.id}:${this.bootId}:${sequence}`,
        };
        if (lease)
          this.securityEvent({
            schemaVersion: 1,
            bootId: this.bootId,
            hubEpoch: lease.hubEpoch,
            modeRevision: lease.modeRevision,
            leaseSequence: lease.leaseSequence,
            eventSequence: sequence,
            eventAtUptimeMs: this.uptimeMs(),
            value: event.value,
            keyId: event.keyId,
            keyName: event.keyName,
            localApplied: event.localApplied,
          });
      },
    });
    this.fixture.controllers.setButtonPressHandler(
      ({ id, targetDeviceId, targetKind, targetItemId }) =>
        this.buttonEvent({
          bootId: this.bootId,
          sequence: ++this.buttonPressSequence,
          uptimeMs: this.uptimeMs(),
          id,
          targetDeviceId,
          targetKind,
          targetItemId,
        }),
    );
    if (stored) this.fixture.config.revision = stored.revision;
    else this.fixture.config.device.name = preset.name;
    for (const [id, temperature] of Object.entries(preset.temperatures))
      this.fixture.setMeteoTemperature(id, temperature);
    if (seeded && preset.controllers.tanks?.enabled)
      for (const [id, wet] of Object.entries(preset.tankLevels ?? {}))
        void this.fixture.controllers.simulateTankLevel({ id, wet });
    for (const id of preset.activeInputs ?? [])
      this.fixture.controllers.simulateInput({ id, pressed: true });
    if (seeded && preset.alarm) {
      this.fixture.hardware.setInputLevel('in-0/1', true);
      for (let i = 0; i < 3; i++) this.fixture.controllers.advanceSecurityTime(25);
    }
  }

  /** @brief Read simulated uptime since the most recent virtual boot. */
  uptimeMs(): number {
    return this.baseUptime + Math.floor(performance.now() - this.began);
  }
  /** @brief Return the selected simulated board profile. */
  boardId(): string {
    return this.fixture.activeBoardId;
  }

  /** @brief Request fresh target choices through the same registry route as a physical PLC. */
  requestButtonTargets(publish: (body: string) => void): void {
    publish(JSON.stringify({ bootId: this.bootId, sequence: ++this.buttonCatalogueSequence }));
  }

  /** @brief Apply the current button target directory. */
  receiveButtonTargets(data: {
    bootId?: string;
    sequence?: number;
    targets?: ButtonTarget[];
  }): void {
    if (
      data.bootId === this.bootId &&
      data.sequence === this.buttonCatalogueSequence &&
      Array.isArray(data.targets)
    )
      this.fixture.controllers.setRemoteButtonTargets(data.targets);
  }

  /** @brief Pulse a virtual digital input and let the real simulator debounce it. */
  async buttonPress(inputId: string): Promise<Result> {
    if (this.stopped) return { status: 503, data: { error: 'Виртуальный PLC остановлен' } };
    const pressed = this.fixture.controllers.simulateInput({ id: inputId, pressed: true });
    if (pressed.status !== 200) return pressed;
    // Sample the held input explicitly even when periodic timer callbacks run late.
    for (let sample = 0; sample < 4; sample++) {
      await new Promise((resolve) => setTimeout(resolve, 25));
      if (this.stopped) return { status: 503, data: { error: 'Виртуальный PLC остановлен' } };
      this.fixture.controllers.tick();
    }
    const released = this.fixture.controllers.simulateInput({ id: inputId, pressed: false });
    this.changed();
    return released;
  }

  /** Accept exactly the short authority that a real PLC would hold in RAM. */
  receiveSecurityLease(value: unknown): void {
    if (
      !isSecurityLeasePacket(value) ||
      value.bootId !== this.bootId ||
      value.expiresAtUptimeMs <= this.uptimeMs() ||
      value.expiresAtUptimeMs > this.uptimeMs() + 5000
    )
      return;
    if (
      this.retiredSecurityEpochs.has(value.hubEpoch) ||
      (this.securityLease && value.modeRevision < this.securityLease.modeRevision)
    )
      return;
    if (
      this.securityLease?.hubEpoch === value.hubEpoch &&
      value.leaseSequence <= this.securityLease.leaseSequence
    )
      return;
    if (this.securityLease && this.securityLease.hubEpoch !== value.hubEpoch) {
      this.retiredSecurityEpochs.add(this.securityLease.hubEpoch);
      if (this.retiredSecurityEpochs.size > 32)
        this.retiredSecurityEpochs.delete(this.retiredSecurityEpochs.values().next().value!);
    }
    this.securityLease = clone(value);
  }

  /** @brief Check whether the latest security lease remains valid. */
  private freshSecurityLease(): SecurityLeasePacket | null {
    return this.securityLease?.bootId === this.bootId &&
      this.securityLease.expiresAtUptimeMs > this.uptimeMs()
      ? this.securityLease
      : null;
  }

  /** A single physical press contains several samples and a release; the source latch emits only once. */
  securityTouch(keyId?: string): Promise<Result> {
    const operation = this.queue.then(async () => {
      if (this.stopped) return { status: 503, data: { error: 'Виртуальный PLC недоступен' } };
      const config = this.fixture.controllers.exportSettings().security;
      const keys = Array.isArray(config.keys) ? (config.keys as Data[]) : [];
      const key = keyId === undefined ? keys[0] : keys.find((row) => row.id === keyId);
      if (!config.enabled || !config.readerPortId || !key)
        return { status: 409, data: { error: 'Настройте считыватель и разрешённый ключ iButton' } };
      this.lastSecurityTouch = null;
      await this.fixture.controllers.simulateIbutton({ address: key.address, present: true });
      for (let sample = 0; sample < 5; sample++) this.fixture.controllers.advanceSecurityTime(100);
      await this.fixture.controllers.simulateIbutton({ present: false });
      for (let sample = 0; sample < 3; sample++) this.fixture.controllers.advanceSecurityTime(100);
      const result = this.lastSecurityTouch as Data | null;
      if (!result) return { status: 409, data: { error: 'Касание не принято считывателем' } };
      if (result.localApplied) {
        this.normalContacts();
        await this.persist();
      }
      this.changed();
      return { status: 200, data: result };
    });
    this.queue = operation.catch(() => {});
    return operation;
  }

  /** Advertise irrigation support before the first rule so the dashboard can open its editor. */
  snapshots(
    snapshot: ReturnType<Fixture['controllers']['snapshot']>,
  ): Partial<Record<ControllerKind, ModuleData>> {
    const result: Partial<Record<ControllerKind, ModuleData>> = {};
    for (const kind of controllerKinds) {
      const data = snapshot[kind];
      if (!data) continue;
      if (
        kind === 'irrigation' ||
        kind === 'leaks' ||
        data.enabled ||
        data.items.length ||
        this.exposed.has(kind)
      ) {
        this.exposed.add(kind);
        const clean = clone(data);
        if (kind === 'security') {
          clean.keyCount = Array.isArray(clean.keys) ? clean.keys.length : 0;
          delete clean.keys;
          const lease = this.freshSecurityLease();
          clean.hubSync = {
            version: 1,
            connected: Boolean(lease),
            busy: lease?.busy ?? false,
            modeRevision: this.securityLease?.modeRevision ?? 0,
            queuedEvents: 0,
          };
        }
        result[kind] = clean;
      }
    }
    return result;
  }

  /** Run explicit SET through the fixture's shared resource and durability validators. */
  command(kind: ControllerKind, packet: CommandPacket): Promise<Result> {
    const pending = this.applyCommand(kind, packet);
    this.activeCommands.add(pending);
    const finished = () => this.activeCommands.delete(pending);
    void pending.then(finished, finished);
    return pending;
  }

  /** @brief Pass one high-level command to the virtual controller. */
  private async applyCommand(kind: ControllerKind, packet: CommandPacket): Promise<Result> {
    if (this.stopped) throw new Error('Demo stopped');
    const { expected } = packet;
    if (expected !== undefined) {
      if (typeof expected !== 'boolean' || kind === 'security')
        return { status: 400, data: { error: 'invalid_expected_state' } };
      if (expected === packet.value)
        return { status: 400, data: { error: 'Некорректное действие кнопки' } };
    }
    const check = () => {
      if (
        this.stopped ||
        packet.bootId !== this.bootId ||
        !Number.isSafeInteger(packet.expiresAtUptimeMs) ||
        this.uptimeMs() >= packet.expiresAtUptimeMs
      )
        return 'Команда устарела';
      if (
        kind === 'security' &&
        ('hubEpoch' in packet || 'modeRevision' in packet || 'leaseSequence' in packet)
      ) {
        const lease = this.freshSecurityLease();
        if (
          !lease ||
          packet.hubEpoch !== lease.hubEpoch ||
          packet.modeRevision !== lease.modeRevision ||
          packet.leaseSequence !== lease.leaseSequence
        )
          return 'Сессия охраны устарела';
      }
      return '';
    };
    const stale = check();
    if (stale) return { status: 409, data: { error: stale } };
    const controllers = this.fixture.controllers;
    const module = controllers.modules[kind];
    const guard =
      expected === undefined
        ? check
        : () =>
            check() ||
            controllers.checkButtonTarget(kind, packet.id, expected, packet.baseRevision);
    const result = await controllers.withCommandGuard(guard, () =>
      kind === 'security'
        ? module.armed!({ value: packet.value, baseRevision: packet.baseRevision })
        : kind === 'thermostats' || kind === 'tanks' || kind === 'irrigation'
          ? module.enabled!({ id: packet.id, value: packet.value }, packet.baseRevision)
          : module.state!({
              id: packet.id,
              value: packet.value,
              ...(packet.baseRevision !== undefined && { baseRevision: packet.baseRevision }),
            }),
    );
    if (result.status === 200) {
      if (kind === 'security') this.normalContacts();
      await this.persist();
    }
    return result;
  }

  /** Validate the private correlation envelope before forwarding a bounded service operation. */
  service(request: ManagementRequest): Promise<Result> {
    const operation = this.queue.then(async () => {
      const failed = (status: number, error: string): Result => ({ status, data: { error } });
      if (this.stopped) return failed(503, 'Виртуальный PLC остановлен');
      if (
        request.schemaVersion !== 1 ||
        !methods.has(request.method) ||
        (!route.test(request.path) && !rs485Service.has(request.path))
      )
        return failed(400, 'Неизвестный сервисный запрос');
      if (request.bootId !== this.bootId) return failed(409, 'PLC перезапущен');
      if (!Number.isSafeInteger(request.sequence) || request.sequence < 1)
        return failed(400, 'Некорректная последовательность запроса');
      const signature = createHash('sha256').update(JSON.stringify(request)).digest('hex');
      if (request.sequence === this.managementSequence && this.lastRequest?.signature === signature)
        return clone(this.lastRequest.response);
      if (request.sequence <= this.managementSequence)
        return failed(409, 'Устаревший сервисный запрос');
      if (
        !Number.isSafeInteger(request.expiresAtUptimeMs) ||
        request.expiresAtUptimeMs <= this.uptimeMs() ||
        request.expiresAtUptimeMs > this.uptimeMs() + 60_000
      )
        return failed(408, 'Срок сервисного запроса истёк');
      this.managementSequence = request.sequence;
      let result: Result;
      try {
        result = await this.fetch(
          request.path,
          request.method,
          request.body,
          request.expiresAtUptimeMs,
          request.bootId,
        );
        if (
          result.status === 200 &&
          request.method === 'POST' &&
          request.path === '/controllers/security/scan'
        ) {
          await this.fixture.controllers.simulateIbutton({ address: demoKeys[0], present: true });
          const timer = setTimeout(() => {
            this.timers.delete(timer);
            if (!this.stopped) void this.fixture.controllers.simulateIbutton({ present: false });
          }, 1500).unref();
          this.timers.add(timer);
        }
        if (result.status === 200 && request.method === 'POST') {
          if (request.path === '/controllers/security/armed') this.normalContacts();
          // Restarting operations persist the newly loaded configuration in didReboot().
          if (
            !['/reboot', '/config/restore', '/config/factory-reset'].includes(request.path) &&
            !request.path.startsWith('/firmware/') &&
            !rs485Service.has(request.path)
          )
            await this.persist();
        }
        if (result.status === 200 && request.path === '/status' && !Array.isArray(result.data))
          result.data.uptimeSec = Math.floor(this.uptimeMs() / 1000);
      } catch (error) {
        result = failed(
          503,
          error instanceof Error ? error.message : 'Сервис виртуального PLC недоступен',
        );
      }
      this.lastRequest = { signature, response: clone(result) };
      if (!this.stopped) this.changed();
      return result;
    });
    this.queue = operation.catch(() => {});
    return operation;
  }

  /** Release the virtual contacts after a key/web action, matching the original demo interaction. */
  private normalContacts(): void {
    const security = this.fixture.controllers.snapshot().security;
    const { inputs } = this.fixture.hardware.snapshot();
    for (const item of security.items) {
      const input = inputs.find(({ id }) => id === item.inputId);
      if (input)
        this.fixture.hardware.setInputLevel(
          input.id,
          securityInputLevel(String(item.sensorType), false, input.activeHigh),
        );
    }
    for (let i = 0; i < 3; i++) this.fixture.controllers.advanceSecurityTime(25);
  }

  /** @brief Retire the transport identity in the same turn as the controller reset. */
  private didReboot(): void {
    if (this.stopped) return;
    this.bootId = this.preset.bootId + '-' + randomBytes(6).toString('hex');
    this.began = performance.now();
    this.baseUptime = 0;
    this.heartbeatSequence = 0;
    this.managementSequence = 0;
    this.lastRequest = null;
    this.securityLease = null;
    this.retiredSecurityEpochs.clear();
    this.securityEventSequence = 0;
    this.buttonPressSequence = 0;
    this.buttonCatalogueSequence = 0;
    for (const kind of [
      'sockets',
      'lights',
      'thermostats',
      'security',
      'tanks',
      'irrigation',
    ] as const)
      this.sequences[kind] = 0;
    void this.persist()
      .then(() => {
        if (!this.stopped) this.changed();
      })
      .catch(() => {});
  }

  /** Bind only loopback; this random-token HTTP transport is never reachable through the hub UI. */
  private listen(): Promise<string> {
    if (!this.listening)
      this.listening = new Promise((resolve, reject) => {
        this.fixture.server.once('error', reject);
        this.fixture.server.listen(0, '127.0.0.1', () => {
          this.fixture.server.off('error', reject);
          this.fixture.server.unref();
          const address = this.fixture.server.address();
          if (!address || typeof address === 'string') {
            reject(new Error('Виртуальный PLC не запущен'));
            return;
          }
          resolve('http://127.0.0.1:' + address.port);
        });
      });
    return this.listening;
  }

  /** @brief Dispatch a management operation within its remaining deadline. */
  private async fetch(
    path: string,
    method: 'GET' | 'POST' = 'GET',
    body?: Data,
    deadline?: number,
    bootId = this.bootId,
  ): Promise<Result> {
    const base = await this.listen();
    if (this.stopped) throw new Error('Виртуальный PLC остановлен');
    const remaining = deadline === undefined ? 5000 : Math.min(5000, deadline - this.uptimeMs());
    if (remaining <= 0) throw new Error('Срок сервисного запроса истёк');
    const response = await fetch(base + '/api/v1' + path, {
      method,
      headers: {
        'x-fcplcn-management-token': this.token,
        'Content-Type': 'application/json',
        ...(deadline !== undefined && {
          'x-fcplcn-demo-boot': bootId,
          'x-fcplcn-demo-deadline': String(deadline),
        }),
      },
      ...(method === 'POST' ? { body: JSON.stringify(body || {}) } : {}),
      signal: AbortSignal.timeout(remaining),
    });
    const data: unknown = await response.json();
    if (!data || typeof data !== 'object') throw new Error('Некорректный ответ виртуального PLC');
    return { status: response.status, data: data as ManagementReply['data'] };
  }

  /** Save the complete validated device settings/account, while frequent states keep their own file. */
  private async persist(): Promise<void> {
    const backup = await this.fetch('/config/backup');
    if (backup.status !== 200)
      throw new Error('Не удалось сохранить конфигурацию виртуального PLC');
    const temporary = this.file + '.' + randomUUID() + '.tmp';
    try {
      writeFileSync(
        temporary,
        JSON.stringify({
          version: 1,
          revision: this.fixture.config.revision,
          backup: backup.data,
          firmware: this.fixture.firmware.snapshot(),
        }),
        { mode: 0o600, flag: 'wx' },
      );
      renameSync(temporary, this.file);
    } finally {
      try {
        unlinkSync(temporary);
      } catch {
        /* Successful rename already removed it. */
      }
    }
  }

  /** @brief Stop virtual PLC timers and transport activity. */
  async stop(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    for (const timer of this.timers) clearTimeout(timer);
    this.timers.clear();
    this.fixture.server.closeAllConnections();
    if (this.fixture.server.listening)
      await new Promise<void>((resolve) => this.fixture.server.close(() => resolve()));
    else this.fixture.controllers.close();
  }

  /** @brief Retire the virtual PLC from the active demo. */
  async retire(): Promise<void> {
    await Promise.allSettled([this.queue, ...this.activeCommands]);
    await this.stop();
  }
}
