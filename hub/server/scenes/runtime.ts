/**
 * @file runtime.ts
 * @brief Plan, dispatch and track one explicit multi-PLC scene at a time.
 */
import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import type { ActivityActor } from '../../shared/activity.js';
import { rows } from '../../shared/controller-items.js';
import {
  houseSecurityAction,
  missingHouseSecurity,
  sceneTargetChannels,
} from '../../shared/scene-targets.js';
import type { CommandGuard, HubEngine, EngineSnapshot } from '../../src/engine-types.js';
import type {
  DeviceView,
  SceneAction,
  SceneActionResult,
  SceneId,
  SceneRun,
  CommandView,
  SwitchCommandTarget,
} from '../../shared/types.js';
import { currentActivity, withActivity } from '../activity-context.js';
import { isUncertainReplacement } from '../durable-replace.js';
import { findDefinition } from './definition.js';
import { SceneError, readable, revision } from './validation.js';
import { resultStatus } from './run.js';
import { MAX_RUNS, type SceneStore } from './store.js';
import { checkHeatingTarget, operateHeating } from './heating.js';
import { sameConnection, type PlannedTarget } from './service-action.js';
import { missingWaterReport, operateWater, planWater, planWaterTarget } from './water.js';
/** The house coordinator owns current guard intent; scenes own each explicit run and its extras. */
export interface HouseSceneHooks {
  inventory(snapshot: EngineSnapshot, trigger: 'manual' | 'schedule'): DeviceView[];
  accept(run: SceneRun): void;
  command(deviceId: string, value: boolean): Promise<CommandView>;
  singleCommand(
    deviceId: string,
    value: boolean,
    target: SwitchCommandTarget,
    signal: AbortSignal,
  ): Promise<CommandView>;
}

/** @brief Bound admission to both the request lifetime and the scheduled calendar slot. */
type SceneGuard = CommandGuard & { scheduleCurrent?: () => boolean };

/** A journal commit can finish after the deadline but before the timer callback runs. */
function requireLiveRequest({ signal, deadline, scheduleCurrent }: SceneGuard) {
  if (scheduleCurrent && !scheduleCurrent())
    throw new SceneError('Запуск по расписанию отменён до отправки действий', 408);
  if (signal?.aborted || (deadline !== undefined && performance.now() >= deadline))
    throw new SceneError('Срок запроса истёк до отправки', 408);
}

/** @brief Plan scene actions and collect individual target confirmations. */
export class SceneRuntime {
  private active: SceneRun | null = null;
  private stopped = false;
  private dispatch?: AbortController;
  private readonly inFlight = new Set<string>();
  private readonly cancelledOpenings = new WeakSet<SceneActionResult>();
  private houseSecurity?: HouseSceneHooks;

  /** @brief Bind scene execution to live devices and the configured scene store. */
  constructor(
    private readonly engine: HubEngine,
    private readonly store: SceneStore,
  ) {}

  /** @brief Read the currently active scene run. */
  get activeRun(): SceneRun | null {
    return this.active;
  }

  /** @brief Revoke unsent openings by run-specific result identity, including queued requests. */
  cancelOpening(deviceId: string, itemId: string): void {
    for (const result of this.active?.results ?? []) {
      if (
        result.status === 'pending' &&
        result.controller === 'leaks' &&
        result.value &&
        result.deviceId === deviceId &&
        result.itemId === itemId
      )
        this.cancelledOpenings.add(result);
    }
  }

  /** @brief Attach the shared security controller. */
  setHouseSecurity(hooks: HouseSceneHooks): void {
    this.houseSecurity = hooks;
  }

  /** @brief Save a complete plan first, then start one bounded background run without retries. */
  run(id: SceneId, trigger: 'manual' | 'schedule' = 'manual', guard: SceneGuard = {}): SceneRun {
    if (this.store.hasJournal)
      throw new SceneError('Для журнала PostgreSQL используйте startRun', 503);
    const { run, planned, water } = this.plan(id, trigger);
    const next = [run, ...this.store.runs].slice(0, MAX_RUNS);
    this.store.savePlan(next);
    try {
      this.activate(run, planned, water, next, guard);
    } catch (error) {
      try {
        this.store.savePlan(this.store.runs);
      } catch (journalError) {
        // A second storage failure must not hide a possible change of security mode.
        throw isUncertainReplacement(error) ? error : journalError;
      }
      throw error;
    }
    return structuredClone(run);
  }

  /** Reserve the active slot during the initial database commit. */
  async startRun(
    id: SceneId,
    trigger: 'manual' | 'schedule' = 'manual',
    guard: SceneGuard = {},
  ): Promise<SceneRun> {
    requireLiveRequest(guard);
    if (!this.store.hasJournal) return this.run(id, trigger, guard);
    const { run, planned, water } = this.plan(id, trigger);
    const next = [run, ...this.store.runs].slice(0, MAX_RUNS);
    this.active = run;
    try {
      await this.store.persistRun(run, true);
      if (this.stopped || this.active !== run)
        throw new SceneError('Сервис сценариев остановлен до отправки действий', 503);
      try {
        this.activate(run, planned, water, next, guard);
      } catch (error) {
        try {
          await this.store.persistRun(run);
        } catch (journalError) {
          throw isUncertainReplacement(error) ? error : journalError;
        }
        throw error;
      }
      return structuredClone(run);
    } catch (error) {
      if (this.active === run) this.active = null;
      throw error;
    }
  }

  /** @brief Resolve a scene definition into concrete target operations. */
  private plan(id: SceneId, trigger: 'manual' | 'schedule') {
    this.assertIdle();
    this.store.requireConfirmedDefinitions();
    if (trigger !== 'manual' && trigger !== 'schedule')
      throw new SceneError('Неизвестный источник запуска', 400);
    const definition = findDefinition(this.store.definitions, id);
    const snapshot = this.engine.snapshot();
    const planned: PlannedTarget[] = [];
    const security = houseSecurityAction(id);
    const water = security ? planWater(snapshot, id === 'home') : [];
    if (security) {
      for (const device of this.houseSecurity?.inventory(snapshot, trigger) || snapshot.devices) {
        if (!device.controllers.security) continue;
        planned.push(
          this.target(
            device,
            {
              id: `security:${device.id}`,
              deviceId: device.id,
              ...security,
            },
            'security',
            snapshot,
          ),
        );
      }
    }
    for (const action of definition.actions)
      planned.push(
        this.target(
          snapshot.devices.find((device) => device.id === action.deviceId),
          { ...action, id: `configured:${action.id}` },
          'configured',
          snapshot,
        ),
      );
    const origin: ActivityActor | undefined =
      trigger === 'schedule'
        ? { source: 'schedule', name: 'Расписание' }
        : (currentActivity()?.actor ??
          (this.store.hasJournal ? { source: 'system', name: 'Хаб' } : undefined));
    const actor = origin && {
      source: origin.source,
      name: readable(origin.name, 'Хаб', 256),
      ...(origin.id && { id: readable(origin.id, '', 256) }),
    };
    const results = [...planned, ...water].map((target) => target.result);
    const run: SceneRun = {
      id: randomUUID(),
      sceneId: id,
      name: definition.name,
      trigger,
      ...(actor && { actor }),
      status: results.some((result) => result.status === 'pending') ? 'running' : 'empty',
      startedAt: new Date().toISOString(),
      completedAt: null,
      results,
      // The persisted roster can contain PLCs with no zone rows yet. Record the
      // omission on the run, without inventing a target or blocking other closes.
      error: missingHouseSecurity(id, results) ?? (security ? missingWaterReport(snapshot) : null),
    };
    if (run.status !== 'running') {
      run.status = resultStatus(run);
      run.completedAt = new Date().toISOString();
    }
    return { run, planned, water };
  }

  /** Dispatch only after the caller has committed the complete plan. */
  private activate(
    run: SceneRun,
    planned: PlannedTarget[],
    water: PlannedTarget[],
    next: SceneRun[],
    guard: SceneGuard,
  ): void {
    this.store.runs = next;
    try {
      // The request bounds acceptance only. An accepted run owns its own cancellation.
      requireLiveRequest(guard);
      if (run.sceneId === 'home' || run.sceneId === 'away') this.houseSecurity?.accept(run);
    } catch (error) {
      this.interruptBeforeDispatch(run, error);
      throw error;
    }
    if (run.status === 'running') {
      this.active = run;
      const dispatch = new AbortController();
      this.dispatch = dispatch;
      const execute = () =>
        Promise.resolve().then(() => this.execute(run, planned, water, dispatch));
      void (run.actor
        ? withActivity({ actor: run.actor, sceneRunId: run.id }, execute)
        : execute());
    } else {
      this.active = null;
    }
  }

  /** @brief Mark a prepared run interrupted before any command is sent. */
  private interruptBeforeDispatch(run: SceneRun, error: unknown): void {
    run.status = 'interrupted';
    run.completedAt = new Date().toISOString();
    run.error = readable((error as Error).message, 'Общее намерение охраны не сохранено');
    for (const result of run.results)
      if (result.status === 'pending') {
        result.status = 'unavailable';
        result.error = run.error;
      }
  }

  /** @brief Stop future dispatches; an in-flight physical result remains explicitly unknown. */
  async stop(): Promise<void> {
    this.stopped = true;
    this.dispatch?.abort();
    const run = this.active;
    if (!run || run.status !== 'running') {
      this.active = null;
      await this.store.flush();
      return;
    }
    for (const result of run.results) {
      if (result.status !== 'pending') continue;
      result.status = this.inFlight.has(result.id) ? 'unknown' : 'unavailable';
      result.error = this.inFlight.has(result.id)
        ? 'Хаб остановлен до подтверждения команды'
        : 'Хаб остановлен; действие не отправлено';
    }
    run.status = 'interrupted';
    run.completedAt = new Date().toISOString();
    run.error = 'Сценарий прерван при остановке хаба; автоматического продолжения нет';
    this.active = null;
    this.inFlight.clear();
    try {
      await this.store.persistRun(run);
    } catch (error) {
      this.store.storageError = readable(
        (error as Error).message,
        'Не удалось сохранить прерывание',
      );
      run.error = this.store.storageError;
    }
  }

  /** @brief Reject overlapping scene execution. */
  assertIdle(): void {
    if (this.stopped) throw new SceneError('Сервис сценариев остановлен', 503);
    if (this.active) throw new SceneError('Другой сценарий ещё выполняется', 409);
  }

  /** @brief Resolve the current device and requested channel. */
  private target(
    device: DeviceView | undefined,
    action: SceneAction,
    source: 'security' | 'configured',
    snapshot: EngineSnapshot,
  ): PlannedTarget {
    const { controller } = action;
    const module = controller === 'heating' ? undefined : device?.controllers[controller];
    const channel = sceneTargetChannels(device, controller).find(({ id }) => id === action.itemId);
    const result: SceneActionResult = {
      ...action,
      deviceName: readable(device?.name, action.deviceId, 128),
      itemName: controller === 'security' ? 'Охрана' : readable(channel?.name, action.itemId, 128),
      source,
      status: 'pending',
      error: null,
    };
    if (controller === 'leaks' && channel) return planWaterTarget(snapshot, device, result);
    const target: PlannedTarget = {
      result,
      bootId: device?.bootId ?? null,
      connectionGeneration: device?.connectionGeneration,
      revision:
        controller === 'heating' ? device?.monitoring?.heating?.revision : module?.data.revision,
    };
    if (!channel) {
      result.status = 'unavailable';
      result.error = 'Устройство или канал больше не найден';
    } else if (controller === 'heating') {
      const blocked = checkHeatingTarget(snapshot, device, target);
      if (blocked) Object.assign(result, blocked);
    } else if (controller === 'security' && module?.data.enabled !== true) {
      result.status = 'skipped';
      result.error = 'Модуль охраны выключен; сценарий не включает его автоматически';
    } else if (
      this.houseSecurity &&
      controller === 'security' &&
      !rows(module?.data.items).length &&
      // An active alarm must still be disarmed if the PLC reports no zones.
      !(
        source === 'security' &&
        !action.value &&
        (module?.data.armed === true || module?.data.triggered === true)
      )
    ) {
      result.status = 'skipped';
      result.error = 'Охрана не настроена; добавьте датчики на PLC';
    } else if (!module?.fresh || !sameConnection(snapshot, device, target)) {
      result.status = 'unavailable';
      result.error = 'Нет свежей связи с PLC; действие не отправлено';
    }
    return target;
  }

  /** @brief Send a single validated scene operation. */
  private async dispatchTarget(
    run: SceneRun,
    target: PlannedTarget,
    live: () => boolean,
    signal: AbortSignal,
    coordinatedSecurity = false,
  ): Promise<SceneActionResult['status']> {
    const { result } = target;
    const snapshot = this.engine.snapshot();
    const current = snapshot.devices.find(({ id }) => id === result.deviceId);
    const module =
      result.controller === 'heating' ? undefined : current?.controllers[result.controller];
    // Only whole-house security follows the current mode independently of PLC configuration.
    const binding =
      result.source === 'configured' && target.bootId && revision(target.revision)
        ? {
            bootId: target.bootId,
            baseRevision: target.revision,
            ...(result.controller === 'security' && {
              connectionGeneration: target.connectionGeneration,
            }),
          }
        : undefined;
    this.inFlight.add(result.id);
    try {
      if (result.controller === 'heating') await operateHeating(this.engine, target, live);
      else if (result.controller === 'leaks')
        await operateWater(this.engine, target, live, this.cancelledOpenings);
      else if (!module?.fresh || !sameConnection(snapshot, current, target)) {
        result.status = 'unavailable';
        result.error =
          current?.bootId !== target.bootId
            ? 'PLC перезапущен после начала сценария; действие не отправлено'
            : 'Связь с PLC изменилась или данные устарели; действие не отправлено';
      } else if (result.controller === 'security' && module.data.enabled !== true) {
        result.status = 'skipped';
        result.error = 'Модуль охраны выключен; сценарий не включает его автоматически';
      } else if (
        result.source === 'configured' &&
        (!binding || binding.baseRevision !== module.data.revision)
      ) {
        result.status = 'rejected';
        result.error = 'Привязка канала изменилась или ревизия недоступна';
      } else {
        // The accepted house mode survives a journal failure. Unsent one-time actions do not.
        const command =
          result.controller === 'security' && this.houseSecurity
            ? await (coordinatedSecurity
                ? this.houseSecurity.command(result.deviceId, result.value)
                : this.houseSecurity.singleCommand(result.deviceId, result.value, binding!, signal))
            : await this.engine.command(
                result.deviceId,
                result.controller,
                result.itemId,
                result.value,
                undefined,
                undefined,
                binding,
                { signal },
              );
        if (!live()) return result.status;
        result.commandId = command.id;
        result.status = command.status === 'pending' ? 'unknown' : command.status;
        result.error = command.error ? readable(command.error, 'PLC отклонил действие') : null;
      }
    } catch (error) {
      if (!live()) return result.status;
      result.status = 'rejected';
      result.error = readable((error as Error).message, 'PLC отклонил действие');
    } finally {
      if (live()) this.inFlight.delete(result.id);
    }
    if (live()) await this.store.persistRun(run);
    return result.status;
  }

  /** @brief Execute the plan and persist each target outcome. */
  private async execute(
    run: SceneRun,
    planned: PlannedTarget[],
    water: PlannedTarget[],
    dispatch: AbortController,
  ): Promise<void> {
    const { signal } = dispatch;
    const current = () => !signal.aborted && this.active === run;
    const live = () => current() && run.status === 'running';
    const executeSequentially = async (targets: PlannedTarget[]) => {
      let safe = true;
      let canOpenWater = true;
      for (const target of targets) {
        if (!live()) return;
        const { result } = target;
        if (result.status !== 'pending') continue;
        const valve = result.controller === 'leaks';
        if ((!safe && !(valve && !result.value)) || (valve && result.value && !canOpenWater)) {
          result.status = 'unavailable';
          result.error = safe
            ? 'Открытие остановлено. Предыдущий кран не подтвердил открытие'
            : 'Предыдущее действие не подтвердилось или связь потеряна; действие не отправлено';
          await this.store.persistRun(run);
          continue;
        }
        const status = await this.dispatchTarget(run, target, live, signal);
        safe = safe && status !== 'unknown' && this.engine.snapshot().broker.connected;
        if (valve && result.value && status !== 'applied') canOpenWater = false;
      }
    };
    try {
      if (this.houseSecurity && (run.sceneId === 'home' || run.sceneId === 'away')) {
        await Promise.all([
          this.executeWater(run, water, live),
          Promise.all(
            planned
              .filter(({ result }) => result.source === 'security' && result.status === 'pending')
              .map((target) => this.dispatchTarget(run, target, live, signal, true)),
          ),
          executeSequentially(planned.filter(({ result }) => result.source === 'configured')),
        ]);
      } else {
        if (water.length) await this.executeWater(run, water, live);
        await executeSequentially(planned);
      }
      if (!live()) return;
      run.status = resultStatus(run);
      run.completedAt = new Date().toISOString();
      await this.store.persistRun(run);
      if (current()) this.active = null;
    } catch (error) {
      if (!current()) return;
      dispatch.abort();
      this.store.storageError = readable(
        (error as Error).message,
        'Не удалось сохранить результат',
      );
      run.status = 'interrupted';
      run.completedAt = new Date().toISOString();
      run.error = this.store.storageError;
      for (const result of run.results)
        if (result.status === 'pending') {
          result.status = this.inFlight.has(result.id) ? 'unknown' : 'unavailable';
          result.error = this.store.storageError;
        }
      this.active = null;
      this.inFlight.clear();
      await this.store.archiveInterruption(run);
    }
  }

  /** Require successful confirmation before another opening; try every independent close. */
  private async executeWater(run: SceneRun, targets: PlannedTarget[], live: () => boolean) {
    const execute = async (target: PlannedTarget) => {
      const { result } = target;
      this.inFlight.add(result.id);
      try {
        await operateWater(this.engine, target, live, this.cancelledOpenings);
      } finally {
        if (live()) this.inFlight.delete(result.id);
      }
      if (live()) await this.store.persistRun(run);
    };
    const pending = targets.filter(({ result }) => result.status === 'pending');
    if (run.sceneId === 'home') {
      let confirmed = true;
      for (const target of pending) {
        if (!live()) return;
        if (!confirmed) {
          target.result.status = 'unavailable';
          target.result.error = 'Открытие остановлено. Предыдущий кран не подтвердил открытие';
          await this.store.persistRun(run);
          continue;
        }
        await execute(target);
        confirmed = target.result.status === 'applied';
      }
      return;
    }
    // One outstanding request per PLC. An unreachable PLC does not delay the first
    // close requests on other PLCs or occupy every slot of the management transport.
    const byDevice = new Map<string, PlannedTarget[]>();
    for (const target of pending) {
      const id = target.result.deviceId;
      const list = byDevice.get(id) ?? [];
      list.push(target);
      byDevice.set(id, list);
    }
    const groups = [...byDevice.values()];
    for (let index = 0; index < groups.length && live(); index += 8)
      await Promise.all(
        groups.slice(index, index + 8).map(async (group) => {
          for (const target of group) {
            if (!live()) return;
            await execute(target);
          }
        }),
      );
  }
}
