/**
 * @file store.ts
 * @brief Scene definitions on disk and durable run history with optional PostgreSQL storage.
 */
import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  durableReplace,
  isUncertainReplacement,
  recoverReplacement,
  UncertainReplacement,
} from '../durable-replace.js';
import { storedFileInfo } from '../../shared/node/stored-file.js';
import type { SceneDefinition, SceneRun } from '../../shared/types.js';
import type { HubDatabase } from '../database.js';
import { HISTORY_WINDOW_MS } from '../../shared/history-retention.js';
import { scheduleHistoryCleanup } from '../history-cleanup.js';
import { PostgresSceneJournal } from './journal.js';
import { decodeDefinitions, fixedDefinitions, MAX_SCENES } from './definition.js';
import { SceneError, object, only, readable } from './validation.js';
import { decodeRun, recoverRun } from './run.js';

export const MAX_RUNS = 20;
const MAX_FILE_BYTES = 16 * 1024 * 1024;
const unconfirmed = 'Запись настроек сценариев не подтверждена. Проверьте и сохраните их заново.';
const uncertain =
  'Результат сохранения сценариев неизвестен. Проверьте и сохраните настройки до перезапуска хаба. После запуска может действовать новое расписание.';

interface StoredScenes {
  version: 1;
  pending?: true;
  definitions: SceneDefinition[];
  runs: SceneRun[];
}

export interface SceneStorageOptions {
  directory?: string;
  demo?: boolean;
  database?: HubDatabase;
}

/** @brief Persist scene definitions, pending plans and run history. */
export class SceneStore {
  definitions: SceneDefinition[];
  runs: SceneRun[] = [];
  storageError: string | null = null;
  private definitionsWarning: string | null = null;
  private readonly path?: string;
  private stopCleanup?: () => Promise<void>;

  /** @brief Initialize built-in scenarios and load persisted definitions if storage is configured. */
  constructor(
    options: SceneStorageOptions,
    private readonly journal?: PostgresSceneJournal,
  ) {
    this.definitions = fixedDefinitions(options.demo === true);
    if (options.directory) {
      mkdirSync(options.directory, { recursive: true, mode: 0o700 });
      this.path = join(options.directory, 'scenes.json');
      this.load();
    }
  }

  /** @brief Restore saved definitions and pending execution state. */
  static async open(options: SceneStorageOptions): Promise<SceneStore> {
    const journal =
      options.database && !options.demo ? new PostgresSceneJournal(options.database) : undefined;
    const store = new SceneStore(options, journal);
    if (!journal) {
      if (store.path) store.stopCleanup = scheduleHistoryCleanup(() => store.prune());
      return store;
    }
    const runs = (await journal.open(store.runs, MAX_RUNS)).map(decodeRun);
    const incomplete = runs.filter(
      (run) => run.status === 'running' || run.status === 'interrupted',
    );
    const commands = await journal.commandResults(incomplete.map((run) => run.id));
    for (const run of incomplete)
      if (recoverRun(run, commands.get(run.id))) await store.persistRun(run);
    // Drop the legacy copy only after the database import and recovery succeeded.
    if (store.runs.length) store.persist();
    store.runs = runs.slice(0, MAX_RUNS);
    store.stopCleanup = scheduleHistoryCleanup(() => store.prune());
    return store;
  }

  /** @brief Read the most recent scene runs. */
  recentRuns() {
    const cutoff = Date.now() - HISTORY_WINDOW_MS;
    return this.runs.filter((run) => Date.parse(run.startedAt) > cutoff);
  }

  /** @brief Discard expired run history. */
  private async prune() {
    const recent = this.recentRuns();
    if (recent.length !== this.runs.length) {
      if (!this.journal && !this.definitionsWarning) this.persist(this.definitions, recent);
      this.runs = recent;
    }
    await this.journal?.prune();
  }

  /** @brief Complete pending scene writes on shutdown. */
  async close() {
    await this.stopCleanup?.();
    await this.flush();
  }

  /** @brief Check whether a durable execution journal is configured. */
  get hasJournal(): boolean {
    return Boolean(this.journal);
  }

  /** @brief Wait for queued journal writes. */
  async flush(): Promise<void> {
    await this.journal?.flush();
  }

  /** @brief Replace the persisted scene definition set. */
  saveDefinitions(definitions: SceneDefinition[]): void {
    this.persist(definitions, this.runs, true);
    this.definitions = definitions;
    this.definitionsWarning = null;
  }

  /** @brief An explicit retry of the same setting still needs a durable write. */
  retryDefinitionSave(): void {
    if (this.definitionsWarning) this.saveDefinitions(this.definitions);
  }

  /** @brief Both the file and PostgreSQL executors must use a confirmed definition. */
  requireConfirmedDefinitions(): void {
    if (this.definitionsWarning) throw new SceneError(this.definitionsWarning, 503);
  }

  /** @brief Record an execution plan before dispatch. */
  savePlan(runs: SceneRun[]): void {
    this.persist(this.definitions, runs);
  }

  /** @brief Save the latest result of an in-progress or complete run. */
  async persistRun(run: SceneRun, starting = false): Promise<void> {
    if (!this.journal) {
      this.persist();
      return;
    }
    try {
      await this.journal.save(run, starting);
      this.storageError = this.definitionsWarning;
    } catch {
      this.storageError = 'Не удалось сохранить запуск сценария в PostgreSQL';
      throw new SceneError(this.storageError, 503);
    }
  }

  /** A storage failure cancels the plan. Only the diagnostic record can be retried. */
  async archiveInterruption(run: SceneRun): Promise<void> {
    if (!this.journal) return;
    try {
      await this.journal.save(run, false);
    } catch {
      // Startup classifies any still-running record as interrupted without dispatching it.
    }
  }

  /** @brief Drop rejected additions and pause affected schedules without accepting edited actions. */
  private recoveryDefinitions(next: SceneDefinition[]): SceneDefinition[] {
    return this.definitions.map((previous) => {
      if (next.includes(previous) || !previous.schedule?.enabled || previous.schedule.paused)
        return previous;
      return {
        ...previous,
        revision: previous.revision + 1,
        schedule: { ...previous.schedule, paused: true },
      };
    });
  }

  /** @brief Atomically replace the journal; a failed save never starts physical commands. */
  private persist(definitions = this.definitions, runs = this.runs, editing = false): void {
    if (!this.path) {
      this.storageError = null;
      return;
    }
    const encode = (items: SceneDefinition[], pending: boolean) => {
      const document: StoredScenes = {
        version: 1,
        definitions: items,
        runs: this.journal ? [] : runs,
      };
      if (pending) document.pending = true;
      const encoded = JSON.stringify(document, null, 2) + '\n';
      if (Buffer.byteLength(encoded) > MAX_FILE_BYTES)
        throw new Error('Журнал сценариев превысил допустимый размер');
      return encoded;
    };
    try {
      const fallback = editing ? this.recoveryDefinitions(definitions) : undefined;
      durableReplace(
        this.path,
        encode(definitions, !editing && this.definitionsWarning !== null),
        fallback && {
          document: encode(fallback, true),
          onSyncFailure: () => {
            this.definitionsWarning ??= unconfirmed;
            this.definitions = fallback;
          },
        },
      );
      this.storageError = editing ? null : this.definitionsWarning;
    } catch (error) {
      if (isUncertainReplacement(error)) {
        this.storageError = this.definitionsWarning = uncertain;
        throw new UncertainReplacement(uncertain, error);
      }
      this.storageError =
        this.definitionsWarning ??
        readable((error as Error).message, 'Не удалось сохранить сценарии');
      throw new SceneError(`Не удалось сохранить сценарии: ${this.storageError}`, 503);
    }
  }

  /** @brief Recover interrupted journals as diagnostics only; never resume a stored plan. */
  private load(): void {
    try {
      recoverReplacement(this.path!);
      const info = storedFileInfo(this.path!);
      if (!info) return this.persist();
      if (!info.isFile()) throw new Error('Некорректный файл сценариев');
      if (info.size > MAX_FILE_BYTES) throw new Error('Файл слишком большой');
      const stored: unknown = JSON.parse(readFileSync(this.path!, 'utf8'));
      if (
        !object(stored) ||
        !only(stored, ['version', 'definitions', 'runs', 'pending']) ||
        (stored.pending !== undefined && stored.pending !== true) ||
        stored.version !== 1 ||
        !Array.isArray(stored.definitions) ||
        stored.definitions.length < 3 ||
        stored.definitions.length > MAX_SCENES ||
        !Array.isArray(stored.runs) ||
        stored.runs.length > MAX_RUNS
      )
        throw new Error('Неизвестный формат');
      const { definitions, normalized } = decodeDefinitions(stored.definitions);
      const runs = stored.runs.map((value: unknown) => decodeRun(value));
      if (new Set(runs.map((run) => run.id)).size !== runs.length)
        throw new Error('Повторяется идентификатор запуска');
      this.definitions = definitions;
      this.definitionsWarning = stored.pending ? unconfirmed : null;
      this.storageError = this.definitionsWarning;
      this.runs = runs;
      if (!this.journal) {
        this.runs = this.recentRuns();
        let recovered = this.runs.length !== runs.length;
        for (const run of this.runs) recovered = recoverRun(run) || recovered;
        if (recovered || normalized) this.persist();
      }
    } catch (error) {
      throw new SceneError(
        `Не удалось прочитать scenes.json; файл сохранён без замены: ${readable((error as Error).message, 'Файл повреждён')}`,
        503,
      );
    }
  }
}
