/**
 * @file control.ts
 * @brief One local control authority shared by the LAN web, Telegram and authenticated cloud uplink.
 */
import { SystemMetrics } from '../shared/node/system-metrics.js';
import { performance } from 'node:perf_hooks';
import type { CommandGuard, HubEngine } from '../src/engine-types.js';
import type {
  HubSnapshot,
  Product,
  SwitchCommandTarget,
  WritableControllerKind,
} from '../shared/types.js';
import type { CloudActor } from '../shared/cloud.js';
import type { CameraArchiveDownloadUpload, CameraMediaUpload } from '../shared/cameras.js';
import type { HistoryPeriod, HistoryRoute } from '../shared/history-routes.js';
import { projectPublicSnapshot } from '../shared/public-snapshot.js';
import { isRecord } from '../shared/controller-items.js';
import { sceneRequiresOwner } from '../shared/scene-targets.js';
import { serviceRoute } from '../src/protocol/management.js';
import { Scenes } from './scenes.js';
import type { SceneScheduler } from './scheduler.js';
import type { DeviceIllustrationId } from '../shared/device-art.js';
import { HouseSecurity } from './house-security.js';
import { readHubHistory, type HistoryReaders } from './history-query.js';
import { PultSettings } from './pult-settings.js';
import { CameraService, type CameraBackend } from './cameras/service.js';
import { PlcDiscovery } from './plc-discovery.js';

export interface HubControlOptions extends HistoryReaders {
  metrics?: SystemMetrics;
  engine: HubEngine;
  scenes: Scenes;
  scheduler?: SceneScheduler;
  product: Product;
  mode: 'demo' | 'mqtt';
  onBusy?: (busy: boolean) => void;
  dataDir?: string;
  recordingsDir?: string | null;
  recordingsRequireMarker?: boolean;
  houseSecurity?: HouseSecurity;
  cameraBackend?: CameraBackend;
  demoLanCameras?: boolean;
}
export interface DispatchOptions extends CommandGuard {
  remainingMs?: number;
  actor?: CloudActor;
  maintenance?: boolean;
  cameraUpload?: CameraMediaUpload;
  cameraArchiveDownloadUpload?: CameraArchiveDownloadUpload;
  localHost?: string;
}
export interface DispatchResult {
  status: number;
  data: unknown;
}
/** @brief Raise a hub operation error with a response status. */
export const fail = (message: string, statusCode = 409) =>
  Object.assign(new Error(message), { statusCode });

/** @brief Bind editable readings to the boot and security connection of the correlated reply. */
function bindServiceReadings(
  path: string,
  data: Record<string, unknown>,
  expectedBootId: string,
  expectedConnectionGeneration?: number,
) {
  const bindModule = (key: string, value: unknown) =>
    isRecord(value) && Number.isInteger(value.revision)
      ? {
          ...value,
          expectedBootId,
          ...(key === 'security' &&
            expectedConnectionGeneration !== undefined && {
              expectedConnectionGeneration,
            }),
        }
      : value;
  if (path === '/controllers')
    return Object.fromEntries(
      Object.entries(data).map(([key, value]) => [key, bindModule(key, value)]),
    );
  if (path.startsWith('/controllers/')) return bindModule(path.split('/')[2], data);
  if (path === '/hardware' || path === '/config') return { ...data, expectedBootId };
  if (path === '/hardware/relay' && isRecord(data.hardware))
    return { ...data, hardware: { ...data.hardware, expectedBootId } };
  return data;
}

/** Authority never queues offline actions or bypasses the PLC's own ownership and deadline checks. */
export class HubControl {
  readonly houseSecurity?: HouseSecurity;
  readonly cameras: CameraService;
  readonly discovery: PlcDiscovery;
  readonly metrics: SystemMetrics;
  private readonly pult: PultSettings;
  private historyReaders: HistoryReaders;
  private firmware?: {
    start(deviceId: string, body: Record<string, unknown>): DispatchResult;
    status(jobId: string): DispatchResult;
  };
  private manual = 0;
  private writing = 0;
  private maintenance = false;
  private readonly uploads = new Map<string, { bootId: string; until: number }>();
  private readonly timer: ReturnType<typeof setInterval>;
  /** @brief Assemble device management, history, dashboard and discovery services for this hub. */
  constructor(private readonly options: HubControlOptions) {
    this.historyReaders = options;
    this.metrics =
      options.metrics ?? new SystemMetrics('hub', { dataDir: options.dataDir ?? process.cwd() });
    this.pult = new PultSettings(options.dataDir);
    this.discovery = new PlcDiscovery({
      engine: options.engine,
      product: options.product,
      demo: options.mode === 'demo',
      control: this,
      clearAutomation: (deviceId) => {
        options.scenes.forgetDevice(deviceId);
        this.houseSecurity?.forgetDevice(deviceId);
        this.cameras.forgetSecurityDevice(deviceId);
      },
    });
    this.cameras = new CameraService(
      options.dataDir,
      options.mode === 'demo' && !options.demoLanCameras,
      options.cameraBackend,
      () => options.engine.snapshot().devices,
      options.recordingsDir,
      options.recordingsRequireMarker,
    );
    this.timer = setInterval(() => this.refresh(), 1000).unref();
    this.houseSecurity =
      options.houseSecurity ||
      (options.engine.sendSecurityLease && options.engine.onSecurityTouch
        ? new HouseSecurity(options.engine, options.scenes, {
            directory: options.dataDir,
            isBusy: () => Boolean(this.manual || this.writing || this.uploads.size),
            runScene: (id, signal) => this.startScene(id, undefined, signal),
          })
        : undefined);
    this.houseSecurity?.start();
  }
  /** @brief Stop background services owned by the control layer. */
  async close(): Promise<void> {
    clearInterval(this.timer);
    this.houseSecurity?.stop();
    await Promise.all([this.cameras.close(), this.metrics.close()]);
  }
  /** @brief Attach the cloud firmware installation service. */
  setFirmware(value: {
    start(deviceId: string, body: Record<string, unknown>): DispatchResult;
    status(jobId: string): DispatchResult;
  }): void {
    this.firmware = value;
  }
  /** @brief Register history readers for monitoring and graph requests. */
  setHistoryReaders(readers: HistoryReaders): void {
    this.historyReaders = {
      meteoHistory: readers.meteoHistory ?? this.historyReaders.meteoHistory,
      thermostatHistory: readers.thermostatHistory ?? this.historyReaders.thermostatHistory,
      heatingHistory: readers.heatingHistory ?? this.historyReaders.heatingHistory,
      powerHistory: readers.powerHistory ?? this.historyReaders.powerHistory,
      runtimeHistory: readers.runtimeHistory ?? this.historyReaders.runtimeHistory,
      connectionOutages: readers.connectionOutages ?? this.historyReaders.connectionOutages,
    };
  }
  /** @brief Resolve a period query through the appropriate history store. */
  readHistory(route: HistoryRoute, period: HistoryPeriod) {
    return readHubHistory(this.options.engine, this.historyReaders, route, period);
  }
  /** @brief Acquire a maintenance hold before disruptive work. */
  holdMaintenance(): () => void {
    this.refresh();
    if (
      this.manual ||
      this.writing ||
      this.uploads.size ||
      this.maintenance ||
      this.options.scenes.snapshot().activeRun
    )
      throw fail('Дождитесь завершения текущей операции PLC');
    this.maintenance = true;
    this.writing++;
    this.notify();
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.maintenance = false;
      this.writing--;
      this.notify();
    };
  }
  /** @brief Signal subscribers that control state changed. */
  private notify(): void {
    this.options.onBusy?.(this.manual + this.writing + this.uploads.size > 0);
  }
  /** @brief Refresh the projected state from the active engine. */
  private refresh(): void {
    const devices = this.options.engine.snapshot().devices;
    let changed = false;
    for (const [id, row] of this.uploads) {
      const current = devices.find((entry) => entry.id === id);
      if (performance.now() >= row.until || (current?.bootId && current.bootId !== row.bootId)) {
        this.uploads.delete(id);
        changed = true;
      }
    }
    if (changed) this.notify();
  }
  /** @brief Read the current hub control state. */
  snapshot() {
    return this.options.engine.snapshot();
  }
  /** @brief Read the scene catalog and recent runs. */
  scenes() {
    return {
      ...this.options.scenes.snapshot(),
      runRevisionVersion: 1 as const,
      ...(this.options.scheduler ? { scheduler: this.options.scheduler.snapshot() } : {}),
    };
  }
  /** @brief Compose a dashboard view for the selected caller. */
  overview(cloud = false): HubSnapshot {
    const { broker, devices, commands, outages } = this.snapshot();
    return projectPublicSnapshot(
      {
        broker,
        devices,
        commands,
        outages,
        product: this.options.product,
        mode: this.options.mode,
        now: new Date().toISOString(),
        scenes: this.scenes(),
        pult: this.pult.snapshot(),
        ...(this.houseSecurity ? { houseSecurity: this.houseSecurity.snapshot() } : {}),
      },
      cloud,
    );
  }
  /** @brief Send a high-level operation through the hub engine. */
  async command(
    deviceId: string,
    kind: WritableControllerKind,
    itemId: string,
    value: boolean,
    remainingMs?: number,
    target?: SwitchCommandTarget,
    guard?: CommandGuard,
  ) {
    this.refresh();
    if (this.writing || this.uploads.size)
      throw fail('Дождитесь сохранения настроек или обновления PLC');
    if (this.options.scenes.snapshot().activeRun) throw fail('Дождитесь завершения сценария');
    this.manual++;
    this.notify();
    try {
      return kind === 'security' && this.houseSecurity
        ? await this.houseSecurity.commandSingle(deviceId, value, remainingMs, guard, target)
        : await this.options.engine.command(
            deviceId,
            kind,
            itemId,
            value,
            remainingMs,
            undefined,
            target,
            guard,
          );
    } finally {
      this.manual--;
      this.notify();
    }
  }
  /** @brief Execute a scene and wait for its result. */
  runScene(id: string, actor?: CloudActor) {
    this.requireSceneReady(id, actor);
    return this.options.scenes.run(id);
  }
  /** @brief Start scene execution and return its initial state. */
  startScene(
    id: string,
    actor?: CloudActor,
    signal?: AbortSignal,
    baseRevision?: number,
    deadline?: number,
  ) {
    this.requireSceneReady(id, actor, baseRevision);
    // startRun reserves the plan synchronously, before the first journal await can allow an edit.
    return this.options.scenes.startRun(id, 'manual', signal, deadline);
  }
  /** @brief Reject scene execution while the hub cannot accept it. */
  private requireSceneReady(id: string, actor?: CloudActor, baseRevision?: number): void {
    this.refresh();
    if (this.manual || this.writing || this.uploads.size)
      throw fail('Дождитесь подтверждения текущей команды PLC');
    if ((id === 'home' || id === 'away') && this.houseSecurity?.busy)
      throw fail('Дождитесь завершения текущего действия охраны');
    const definition = this.options.scenes.snapshot().definitions.find((entry) => entry.id === id);
    if (baseRevision !== undefined && definition?.revision !== baseRevision)
      throw fail('Сценарий изменён или удалён. Обновите список сценариев.');
    if (actor && actor.role !== 'owner') {
      if (definition && sceneRequiresOwner(definition.actions))
        throw fail(
          'Для управления отоплением или открытия выбранных кранов нужны права владельца',
          403,
        );
      if (
        !actor.securityControl &&
        (id === 'home' ||
          id === 'away' ||
          definition?.actions.some((entry) => entry.controller === 'security'))
      )
        throw fail('Нет разрешения управлять охраной', 403);
    }
  }
  /** @brief Track the short-lived firmware upload reservation for the current PLC boot. */
  private lease(deviceId: string): void {
    const device = this.snapshot().devices.find((entry) => entry.id === deviceId);
    if (device?.bootId)
      this.uploads.set(deviceId, { bootId: device.bootId, until: performance.now() + 60000 });
    this.notify();
  }
  /** @brief Forward an allowed PLC service request. */
  async service(
    deviceId: string,
    method: 'GET' | 'POST',
    path: string,
    payload?: Record<string, unknown>,
    options: DispatchOptions = {},
  ): Promise<DispatchResult> {
    // Busy notifications and single-PLC security bookkeeping may block the abort timer.
    const deadline =
      options.remainingMs === undefined
        ? options.deadline
        : Math.min(options.deadline ?? Infinity, performance.now() + options.remainingMs);
    const remaining = () => {
      const budget = deadline === undefined ? undefined : Math.floor(deadline - performance.now());
      if (
        options.signal?.aborted ||
        (budget !== undefined && (!Number.isFinite(budget) || budget < 250))
      )
        throw fail('Срок запроса истёк до отправки', 408);
      return budget;
    };
    this.refresh();
    if (!this.options.engine.service)
      throw fail('Эта версия хаба не поддерживает настройку PLC', 426);
    if (path === '/logout' && method === 'POST') return { status: 200, data: { ok: true } };
    const login = path === '/login' && method === 'POST';
    if (!login && !serviceRoute(method, path)) throw fail('Метод настройки PLC не найден', 404);
    const mutating = method === 'POST' && !login;
    const closingWater = mutating && path === '/controllers/leaks/valve' && payload?.open === false;
    if (mutating && this.maintenance && !options.maintenance)
      throw fail('Выполняется обслуживание прошивки PLC');
    if (mutating && this.uploads.has(deviceId) && !path.startsWith('/firmware/'))
      throw fail('Дождитесь завершения обновления прошивки PLC');
    if (mutating && !closingWater && (this.options.scenes.snapshot().activeRun || this.manual))
      throw fail('Дождитесь завершения сценария или текущей команды PLC');
    // Independent SD and NVS configurations may have identical revisions. Before the
    // queue binds its wire envelope, check the boot the operator actually observed.
    if (
      mutating &&
      payload &&
      (payload.expectedBootId !== undefined || payload.expectedConnectionGeneration !== undefined)
    ) {
      const { expectedBootId, expectedConnectionGeneration, ...command } = payload;
      const device = this.snapshot().devices.find((entry) => entry.id === deviceId);
      if (
        typeof expectedBootId !== 'string' ||
        !expectedBootId ||
        expectedBootId !== device?.bootId
      )
        throw fail('ПЛК перезапущен. Обновите настройки и проверьте назначения перед повтором.');
      if (expectedConnectionGeneration !== undefined) {
        const security = path === '/controllers/security/armed' || path === '/controllers/security';
        if (
          (!security && !path.startsWith('/firmware/')) ||
          expectedConnectionGeneration !== device.connectionGeneration
        )
          throw fail(
            security
              ? 'Связь с ПЛК изменилась. Обновите состояние охраны.'
              : 'Связь с ПЛК изменилась. Обновите статус прошивки.',
          );
      }
      payload = command;
    }
    remaining();
    if (closingWater && typeof payload?.id === 'string')
      this.options.scenes.cancelOpening(deviceId, payload.id);
    if (mutating) {
      this.writing++;
      this.notify();
    }
    try {
      const send = () =>
        this.options.engine.service!(
          deviceId,
          login ? 'GET' : method,
          login ? '/config' : path,
          login ? undefined : payload,
          options.signal,
          remaining(),
        );
      const result =
        this.houseSecurity &&
        mutating &&
        path === '/controllers/security/armed' &&
        typeof payload?.value === 'boolean'
          ? await this.houseSecurity.serviceSingle(deviceId, payload.value, send)
          : await send();
      if (!Array.isArray(result.data)) {
        if (
          result.status === 200 &&
          result.bootId &&
          (path.startsWith('/controllers') ||
            path.startsWith('/hardware') ||
            (path === '/config' && method === 'GET'))
        )
          return {
            status: result.status,
            data: bindServiceReadings(
              path,
              result.data,
              result.bootId,
              result.connectionGeneration,
            ),
          };
        if (
          result.status === 200 &&
          method === 'POST' &&
          ['/firmware/begin', '/firmware/chunk', '/firmware/finish'].includes(path)
        )
          this.lease(deviceId);
        else if (
          result.status === 200 &&
          (path === '/firmware/abort' ||
            (path === '/firmware' && !['receiving', 'ready'].includes(String(result.data.state))))
        ) {
          this.uploads.delete(deviceId);
          this.notify();
        }
        if (result.status === 200 && result.bootId && path === '/firmware' && method === 'GET')
          return {
            status: result.status,
            data: {
              ...result.data,
              expectedBootId: result.bootId,
              expectedConnectionGeneration: result.connectionGeneration,
            },
          };
      }
      return {
        status: result.status,
        data:
          login && result.status === 200
            ? {
                ok: true,
                username:
                  (
                    (result.data as Record<string, unknown>).user as
                      { username?: string } | undefined
                  )?.username || 'admin',
              }
            : result.data,
      };
    } catch (error) {
      const failure = error as { statusCode?: number; message?: string; unknown?: boolean };
      if (
        failure.unknown &&
        method === 'POST' &&
        path.startsWith('/firmware/') &&
        path !== '/firmware/abort'
      )
        this.lease(deviceId);
      return {
        status: failure.statusCode || 503,
        data: {
          error: failure.message || 'PLC не подтвердил операцию',
          unknown: failure.unknown === true,
        },
      };
    } finally {
      if (mutating) {
        this.writing--;
        this.notify();
      }
    }
  }
  /** @brief Read the configured dashboard preferences. */
  pultSettings() {
    return this.pult.snapshot();
  }
  /** @brief Apply a validated dashboard settings change. */
  updatePultSettings(body: Record<string, unknown>) {
    return this.pult.update(body, this.snapshot().devices);
  }
  /** @brief Simulate a physical key presentation on a demo PLC. */
  touchDemoKey(deviceId: string, keyId?: string) {
    if (this.options.mode !== 'demo' || !this.options.engine.demoSecurityTouch)
      throw fail('Имитация ключа доступна только в демонстрационном режиме', 404);
    if (this.houseSecurity?.busy) throw fail('Дождитесь завершения текущего действия охраны');
    return this.options.engine.demoSecurityTouch(deviceId, keyId);
  }
  /** @brief Start an approved firmware installation. */
  installFirmware(deviceId: string, body: Record<string, unknown>) {
    if (!this.firmware) throw fail('Служба установки прошивок не запущена', 503);
    return this.firmware.start(deviceId, body);
  }
  /** @brief Report the state of a firmware update job. */
  firmwareStatus(jobId: string) {
    if (!this.firmware) throw fail('Служба установки прошивок не запущена', 503);
    return this.firmware.status(jobId);
  }
  /** @brief Add a scene with validated actions. */
  createScene(...args: Parameters<Scenes['create']>) {
    return this.options.scenes.create(...args);
  }
  /** @brief Apply changes against a scene revision. */
  updateScene(...args: Parameters<Scenes['update']>) {
    return this.options.scenes.update(...args);
  }
  /** @brief Replace one scene’s execution schedule. */
  setSceneSchedule(id: string, revision: number, enabled: boolean) {
    return this.options.scenes.setScheduleEnabled(id, revision, enabled);
  }
  /** @brief Remove a user-defined scene. */
  deleteScene(id: string, revision: number) {
    return this.options.scenes.delete(id, revision);
  }
  /** @brief Persist a PLC’s assigned name and room. */
  renameDevice(id: string, name: string, room: string, illustrationId?: DeviceIllustrationId) {
    return this.options.engine.rename(id, name, room, illustrationId);
  }
}
