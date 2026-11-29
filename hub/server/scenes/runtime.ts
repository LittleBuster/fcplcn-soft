/** @file Plan, dispatch and track one explicit multi-PLC scene at a time. */
import { randomUUID } from 'node:crypto';
import type { ActivityActor } from '../../shared/activity.js';
import type { HubEngine, EngineSnapshot } from '../../src/engine-types.js';
import type {
  DeviceView,
  SceneAction,
  SceneActionResult,
  SceneId,
  SceneRun,
  WritableControllerKind,
  CommandView,
} from '../../shared/types.js';
import { currentActivity, withActivity } from '../activity-context.js';
import { findDefinition } from './definition.js';
import { SceneError, object, readable } from './validation.js';
import { resultStatus } from './run.js';
import { MAX_RUNS, type SceneStore } from './store.js';

interface PlannedTarget {
  result: SceneActionResult;
  bootId: string | null;
}
/** The house coordinator owns current guard intent; scenes own each explicit run and its extras. */
export interface HouseSceneHooks {
  inventory(snapshot: EngineSnapshot, trigger: 'manual' | 'schedule'): DeviceView[];
  accept(run: SceneRun): void;
  command(deviceId: string, value: boolean): Promise<CommandView>;
  singleCommand(deviceId: string, value: boolean): Promise<CommandView>;
}

export class SceneRuntime {
  private active: SceneRun | null = null;
  private stopped = false;
  private generation = 0;
  private readonly inFlight = new Set<string>();
  private houseSecurity?: HouseSceneHooks;

  constructor(
    private readonly engine: HubEngine,
    private readonly store: SceneStore,
  ) {}

  get activeRun(): SceneRun | null {
    return this.active;
  }

  setHouseSecurity(hooks: HouseSceneHooks): void {
    this.houseSecurity = hooks;
  }

  /** @brief Save a complete plan first, then start one bounded background run without retries. */
  run(id: SceneId, trigger: 'manual' | 'schedule' = 'manual'): SceneRun {
    if (this.store.hasJournal)
      throw new SceneError('Для журнала PostgreSQL используйте startRun', 503);
    const { run, planned } = this.plan(id, trigger);
    const next = [run, ...this.store.runs].slice(0, MAX_RUNS);
    this.store.savePlan(next);
    try {
      this.activate(run, planned, next);
    } catch (error) {
      this.store.savePlan(this.store.runs);
      throw error;
    }
    return structuredClone(run);
  }

  /** Reserve the active slot during the initial database commit. */
  async startRun(
    id: SceneId,
    trigger: 'manual' | 'schedule' = 'manual',
    signal?: AbortSignal,
  ): Promise<SceneRun> {
    if (signal?.aborted) throw new SceneError('Срок запроса истёк до отправки', 408);
    if (!this.store.hasJournal) return this.run(id, trigger);
    const { run, planned } = this.plan(id, trigger);
    const next = [run, ...this.store.runs].slice(0, MAX_RUNS);
    this.active = run;
    try {
      await this.store.persistRun(run, true);
      if (this.stopped || this.active !== run)
        throw new SceneError('Сервис сценариев остановлен до отправки действий', 503);
      if (signal?.aborted) {
        const error = new SceneError('Срок запроса истёк до отправки', 408);
        this.store.runs = next;
        this.interruptBeforeDispatch(run, error);
        await this.store.persistRun(run);
        throw error;
      }
      try {
        this.activate(run, planned, next);
      } catch (error) {
        await this.store.persistRun(run);
        throw error;
      }
      return structuredClone(run);
    } catch (error) {
      if (this.active === run) this.active = null;
      throw error;
    }
  }

  private plan(id: SceneId, trigger: 'manual' | 'schedule') {
    this.assertIdle();
    if (trigger !== 'manual' && trigger !== 'schedule')
      throw new SceneError('Неизвестный источник запуска', 400);
    const definition = findDefinition(this.store.definitions, id);
    const snapshot = this.engine.snapshot();
    const planned: PlannedTarget[] = [];
    if (id === 'home' || id === 'away') {
      for (const device of this.houseSecurity?.inventory(snapshot, trigger) || snapshot.devices) {
        if (!device.controllers.security) continue;
        planned.push(
          this.target(
            device,
            {
              id: `security:${device.id}`,
              deviceId: device.id,
              controller: 'security',
              itemId: 'alarm',
              value: id === 'away',
            },
            'security',
            snapshot.broker.connected,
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
          snapshot.broker.connected,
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
    const run: SceneRun = {
      id: randomUUID(),
      sceneId: id,
      name: definition.name,
      trigger,
      ...(actor && { actor }),
      status: planned.some((target) => target.result.status === 'pending') ? 'running' : 'empty',
      startedAt: new Date().toISOString(),
      completedAt: null,
      results: planned.map((target) => target.result),
      error: null,
    };
    if (run.status !== 'running') {
      run.status = resultStatus(run);
      run.completedAt = new Date().toISOString();
    }
    return { run, planned };
  }

  /** Dispatch only after the caller has committed the complete plan. */
  private activate(run: SceneRun, planned: PlannedTarget[], next: SceneRun[]): void {
    this.store.runs = next;
    if ((run.sceneId === 'home' || run.sceneId === 'away') && this.houseSecurity) {
      try {
        this.houseSecurity.accept(run);
      } catch (error) {
        this.interruptBeforeDispatch(run, error);
        throw error;
      }
    }
    if (run.status === 'running') {
      this.active = run;
      const generation = ++this.generation;
      const execute = () => Promise.resolve().then(() => this.execute(run, planned, generation));
      void (run.actor
        ? withActivity({ actor: run.actor, sceneRunId: run.id }, execute)
        : execute());
    } else {
      this.active = null;
    }
  }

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
    ++this.generation;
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

  assertIdle(): void {
    if (this.stopped) throw new SceneError('Сервис сценариев остановлен', 503);
    if (this.active) throw new SceneError('Другой сценарий ещё выполняется', 409);
  }

  private target(
    device: DeviceView | undefined,
    action: Omit<SceneAction, 'controller'> & { controller: WritableControllerKind },
    source: 'security' | 'configured',
    brokerConnected: boolean,
  ): PlannedTarget {
    const module = device?.controllers[action.controller];
    const items = module?.data.items;
    const item = Array.isArray(items)
      ? (items.find((item: unknown) => object(item) && item.id === action.itemId) as
          Record<string, unknown> | undefined)
      : undefined;
    const result: SceneActionResult = {
      ...action,
      deviceName: readable(device?.name, action.deviceId, 128),
      itemName:
        action.controller === 'security' ? 'Охрана' : readable(item?.name, action.itemId, 128),
      source,
      status: 'pending',
      error: null,
    };
    if (!device || !module || (action.controller !== 'security' && !item)) {
      result.status = 'unavailable';
      result.error = 'Устройство или канал больше не найден';
    } else if (action.controller === 'security' && module.data.enabled !== true) {
      result.status = 'skipped';
      result.error = 'Модуль охраны выключен; сценарий не включает его автоматически';
    } else if (
      this.houseSecurity &&
      action.controller === 'security' &&
      (!Array.isArray(items) || !items.length)
    ) {
      result.status = 'skipped';
      result.error = 'Охрана не настроена; добавьте датчики на PLC';
    } else if (!brokerConnected || !device.online || !module.fresh || !device.bootId) {
      result.status = 'unavailable';
      result.error = 'Нет свежей связи с PLC; действие не отправлено';
    }
    return { result, bootId: device?.bootId ?? null };
  }

  /** @brief Keep the security phase before extras, then preserve the user's exact list order. */
  private async execute(
    run: SceneRun,
    planned: PlannedTarget[],
    generation: number,
  ): Promise<void> {
    if (this.houseSecurity && (run.sceneId === 'home' || run.sceneId === 'away')) {
      await this.executeHouse(run, planned, generation);
      return;
    }
    let uncertain = false;
    try {
      for (const target of planned) {
        if (this.stopped || this.generation !== generation) return;
        const result = target.result;
        if (result.status !== 'pending') continue;
        const snapshot = this.engine.snapshot();
        const current = snapshot.devices.find((device) => device.id === result.deviceId);
        const module = current?.controllers[result.controller];
        if (uncertain || !snapshot.broker.connected) {
          uncertain = true;
          result.status = 'unavailable';
          result.error =
            'Связь или результат предыдущей команды неизвестны; запустите сценарий заново после проверки';
        } else if (
          !current?.online ||
          !module?.fresh ||
          !target.bootId ||
          current.bootId !== target.bootId
        ) {
          result.status = 'unavailable';
          result.error =
            current?.bootId !== target.bootId
              ? 'PLC перезапущен после начала сценария; действие не отправлено'
              : 'Данные PLC устарели; действие не отправлено';
        } else if (result.controller === 'security' && module.data.enabled !== true) {
          result.status = 'skipped';
          result.error = 'Модуль охраны выключен; сценарий не включает его автоматически';
        } else {
          this.inFlight.add(result.id);
          try {
            const command =
              result.controller === 'security' && this.houseSecurity
                ? await this.houseSecurity.singleCommand(result.deviceId, result.value)
                : await this.engine.command(
                    result.deviceId,
                    result.controller,
                    result.itemId,
                    result.value,
                  );
            if (this.stopped || this.generation !== generation) return;
            result.commandId = command.id;
            result.status = command.status === 'pending' ? 'unknown' : command.status;
            result.error = command.error ? readable(command.error, 'PLC отклонил команду') : null;
            if (result.status === 'unknown') uncertain = true;
          } catch (error) {
            if (this.stopped || this.generation !== generation) return;
            result.status = 'rejected';
            result.error = readable((error as Error).message, 'PLC отклонил команду');
            if (!this.engine.snapshot().broker.connected) uncertain = true;
          } finally {
            if (this.generation === generation) this.inFlight.delete(result.id);
          }
        }
        await this.store.persistRun(run);
      }
      if (this.stopped || this.generation !== generation) return;
      run.status = resultStatus(run);
      run.completedAt = new Date().toISOString();
      await this.store.persistRun(run);
      this.active = null;
    } catch (error) {
      if (this.stopped || this.generation !== generation) return;
      this.store.storageError = readable(
        (error as Error).message,
        'Не удалось записать результат сценария',
      );
      run.status = 'interrupted';
      run.completedAt = new Date().toISOString();
      run.error = `Результат не сохранён: ${this.store.storageError}`;
      for (const result of run.results)
        if (result.status === 'pending') {
          result.status = 'unavailable';
          result.error = 'Сценарий остановлен из-за ошибки хранения';
        }
      this.active = null;
      this.inFlight.clear();
      await this.store.archiveInterruption(run);
    }
  }

  /** Guard acknowledgements never delay configured contactors/lights or replay them on recovery. */
  private async executeHouse(
    run: SceneRun,
    planned: PlannedTarget[],
    generation: number,
  ): Promise<void> {
    const live = () => !this.stopped && this.generation === generation;
    const execute = async (target: PlannedTarget, security: boolean): Promise<boolean> => {
      const result = target.result;
      if (!live() || result.status !== 'pending') return true;
      const snapshot = this.engine.snapshot(),
        current = snapshot.devices.find((device) => device.id === result.deviceId);
      const module = current?.controllers[result.controller];
      if (
        !snapshot.broker.connected ||
        !current?.online ||
        !module?.fresh ||
        current.bootId !== target.bootId
      ) {
        result.status = 'unavailable';
        result.error = 'Нет свежей связи с PLC; действие не отправлено';
      } else {
        this.inFlight.add(result.id);
        try {
          const command = security
            ? await this.houseSecurity!.command(result.deviceId, result.value)
            : await this.engine.command(
                result.deviceId,
                result.controller,
                result.itemId,
                result.value,
              );
          if (!live()) return false;
          result.commandId = command.id;
          result.status = command.status === 'pending' ? 'unknown' : command.status;
          result.error = command.error ? readable(command.error, 'PLC отклонил действие') : null;
        } catch (error) {
          if (!live()) return false;
          result.status = 'rejected';
          result.error = readable((error as Error).message, 'PLC отклонил действие');
        } finally {
          if (live()) this.inFlight.delete(result.id);
        }
      }
      if (!live()) return false;
      await this.store.persistRun(run);
      return result.status !== 'unknown' && this.engine.snapshot().broker.connected;
    };
    try {
      await Promise.all([
        Promise.all(
          planned
            .filter((target) => target.result.source === 'security')
            .map((target) => execute(target, true)),
        ),
        (async () => {
          let safe = true;
          for (const target of planned.filter((item) => item.result.source === 'configured')) {
            if (!live()) return;
            if (!safe && target.result.status === 'pending') {
              target.result.status = 'unavailable';
              target.result.error = 'Результат предыдущего дополнительного действия неизвестен';
              await this.store.persistRun(run);
              continue;
            }
            safe = await execute(target, false);
          }
        })(),
      ]);
      if (!live()) return;
      run.status = resultStatus(run);
      run.completedAt = new Date().toISOString();
      await this.store.persistRun(run);
      this.active = null;
    } catch (error) {
      if (!live()) return;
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
      ++this.generation; // Stop the parallel branch before it can dispatch another extra action.
      await this.store.archiveInterruption(run);
    }
  }
}
