/**
 * @file scenes.ts
 * @brief Public hub scene service for edits, execution and snapshots.
 */
import { randomUUID } from 'node:crypto';
import type { HubEngine } from '../src/engine-types.js';
import { sceneTargetChannels } from '../shared/scene-targets.js';
import type {
  SceneAction,
  SceneDefinition,
  SceneId,
  SceneRun,
  ScenesSnapshot,
} from '../shared/types.js';
import { SceneRuntime, type HouseSceneHooks } from './scenes/runtime.js';
import { SceneStore, type SceneStorageOptions } from './scenes/store.js';
import {
  MAX_SCENES,
  checkRevision,
  decodeActions,
  decodeAppearance,
  decodeSchedule,
  findDefinition,
  sceneMetadata,
} from './scenes/definition.js';
import { SceneError, object, only } from './scenes/validation.js';

export { SceneError } from './scenes/validation.js';
export type { HouseSceneHooks } from './scenes/runtime.js';

/** @brief Manage scene definitions, schedules and recorded execution results. */
export class Scenes {
  private readonly runtime: SceneRuntime;

  /** @brief Share the configured scene store between management and execution. */
  constructor(
    private readonly engine: HubEngine,
    options: Omit<SceneStorageOptions, 'database'> = {},
    private readonly store = new SceneStore(options),
  ) {
    this.runtime = new SceneRuntime(engine, store);
  }

  /** @brief Load scene definitions, schedules and recent runs. */
  static async open(engine: HubEngine, options: SceneStorageOptions = {}): Promise<Scenes> {
    return new Scenes(engine, options, await SceneStore.open(options));
  }

  /** @brief Return detached editable definitions and truthful per-target outcomes. */
  snapshot(): ScenesSnapshot {
    return structuredClone({
      definitions: this.store.definitions,
      activeRun: this.runtime.activeRun,
      runs: this.store.recentRuns(),
      storageError: this.store.storageError,
    });
  }
  /** @brief Attach the shared house security service to scene execution. */
  setHouseSecurity(hooks: HouseSceneHooks): void {
    this.runtime.setHouseSecurity(hooks);
  }

  /** @brief Give a manual valve close precedence over this run's pending opening. */
  cancelOpening(deviceId: string, itemId: string): void {
    this.runtime.cancelOpening(deviceId, itemId);
  }

  /** @brief Create a user-named scene; this operation stores settings without running commands. */
  create(
    name: string,
    description: string,
    actions: unknown,
    schedule?: unknown,
    appearance?: unknown,
  ): SceneDefinition {
    this.runtime.assertIdle();
    if (this.store.definitions.length >= MAX_SCENES)
      throw new SceneError('Можно создать не более 32 сценариев вместе с режимами', 400);
    const metadata = sceneMetadata(name, description);
    const style = decodeAppearance(appearance);
    const definition: SceneDefinition = {
      id: `scene-${randomUUID()}`,
      ...metadata,
      revision: 1,
      builtin: false,
      actions: decodeActions(actions, 'custom'),
      schedule: decodeSchedule(schedule),
      ...(style && { appearance: style }),
    };
    this.knownTargets(definition.actions);
    const next = [...this.store.definitions, definition];
    this.store.saveDefinitions(next);
    return structuredClone(definition);
  }

  /** @brief Commit an ordered list using optimistic revision checking, never applying it implicitly. */
  update(
    id: SceneId,
    baseRevision: number,
    actions: unknown,
    metadata: {
      name?: unknown;
      description?: unknown;
      schedule?: unknown;
      appearance?: unknown;
    } = {},
  ): SceneDefinition {
    this.runtime.assertIdle();
    const current = findDefinition(this.store.definitions, id);
    checkRevision(current, baseRevision);
    if (!object(metadata) || !only(metadata, ['name', 'description', 'schedule', 'appearance']))
      throw new SceneError('Неизвестные поля сценария', 400);
    if (
      current.builtin &&
      ((metadata.name !== undefined && metadata.name !== current.name) ||
        (metadata.description !== undefined && metadata.description !== current.description))
    )
      throw new SceneError('Название и описание основных режимов фиксированы', 400);
    const copy: SceneDefinition = {
      ...current,
      ...(current.builtin
        ? {}
        : sceneMetadata(
            metadata.name === undefined ? current.name : metadata.name,
            metadata.description === undefined ? current.description : metadata.description,
          )),
      revision: current.revision + 1,
      actions: decodeActions(actions, id),
      schedule:
        metadata.schedule === undefined
          ? (current.schedule ?? null)
          : decodeSchedule(metadata.schedule, current.schedule?.paused),
    };
    if (metadata.appearance !== undefined) {
      const appearance = decodeAppearance(metadata.appearance);
      if (appearance) copy.appearance = appearance;
      else delete copy.appearance;
    }
    this.knownTargets(copy.actions);
    return this.replaceDefinition(copy);
  }

  /** Pause or resume only future runs, even when the participating PLCs are offline. */
  setScheduleEnabled(id: SceneId, baseRevision: number, enabled: boolean): SceneDefinition {
    this.runtime.assertIdle();
    const current = findDefinition(this.store.definitions, id);
    checkRevision(current, baseRevision);
    if (!current.schedule?.enabled) throw new SceneError('У сценария нет расписания', 400);
    if (enabled === !current.schedule.paused) {
      this.store.retryDefinitionSave();
      return structuredClone(current);
    }
    return this.replaceDefinition({
      ...current,
      revision: current.revision + 1,
      schedule: { ...current.schedule, paused: !enabled },
    });
  }

  /** @brief Commit an edited definition against its current revision. */
  private replaceDefinition(copy: SceneDefinition): SceneDefinition {
    const next = this.store.definitions.map((definition) =>
      definition.id === copy.id ? copy : definition,
    );
    this.store.saveDefinitions(next);
    return structuredClone(copy);
  }

  /** @brief Delete a custom definition while retaining the original names in historical runs. */
  delete(id: SceneId, baseRevision: number): void {
    this.runtime.assertIdle();
    const current = findDefinition(this.store.definitions, id);
    checkRevision(current, baseRevision);
    if (current.builtin) throw new SceneError('Основные режимы удалить нельзя', 400);
    const next = this.store.definitions.filter((definition) => definition.id !== id);
    this.store.saveDefinitions(next);
  }

  /** @brief Remove targets belonging to an explicitly unlinked device. */
  forgetDevice(deviceId: string): void {
    this.runtime.assertIdle();
    const next = this.store.definitions.map((definition) => {
      const actions = definition.actions.filter((action) => action.deviceId !== deviceId);
      if (actions.length === definition.actions.length) return definition;
      checkRevision(definition, definition.revision);
      return {
        ...definition,
        revision: definition.revision + 1,
        actions,
        schedule: definition.schedule?.enabled
          ? { ...definition.schedule, paused: true }
          : definition.schedule,
      };
    });
    if (next.some((definition, index) => definition !== this.store.definitions[index]))
      this.store.saveDefinitions(next);
    else this.store.retryDefinitionSave();
  }

  /** @brief List currently recognized scene targets. */
  private knownTargets(actions: SceneAction[]): void {
    const devices = this.engine.snapshot().devices;
    for (const action of actions) {
      const device = devices.find((entry) => entry.id === action.deviceId);
      if (!sceneTargetChannels(device, action.controller).some(({ id }) => id === action.itemId))
        throw new SceneError('Выберите существующий канал обнаруженного PLC', 400);
    }
  }

  /** @brief Execute a scene and await all target outcomes. */
  run(id: SceneId, trigger: 'manual' | 'schedule' = 'manual'): SceneRun {
    return this.runtime.run(id, trigger);
  }

  /** @brief Start an asynchronous run after validating its definition. */
  startRun(
    id: SceneId,
    trigger: 'manual' | 'schedule' = 'manual',
    signal?: AbortSignal,
    deadline?: number,
    scheduleCurrent?: () => boolean,
  ): Promise<SceneRun> {
    return this.runtime.startRun(id, trigger, { signal, deadline, scheduleCurrent });
  }

  /** @brief Stop scene execution and flush its journal. */
  async stop(): Promise<void> {
    try {
      await this.runtime.stop();
    } finally {
      await this.store.close();
    }
  }
}
