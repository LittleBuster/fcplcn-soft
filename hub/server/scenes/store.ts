/**
 * @file store.ts
 * @brief Scene definitions on disk and durable run history with optional PostgreSQL storage.
 */
import { randomUUID } from 'node:crypto';
import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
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

interface StoredScenes {
  version: 1;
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
      if (existsSync(this.path)) this.load();
      else this.persist();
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
      if (!this.journal) this.persist(this.definitions, recent);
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
    this.persist(definitions);
    this.definitions = definitions;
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
      this.storageError = null;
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

  /** @brief Atomically replace the journal; a failed save never starts physical commands. */
  private persist(definitions = this.definitions, runs = this.runs): void {
    if (!this.path) {
      this.storageError = null;
      return;
    }
    const temporary = `${this.path}.${randomUUID()}.tmp`;
    let descriptor: number | undefined;
    try {
      const encoded =
        JSON.stringify(
          { version: 1, definitions, runs: this.journal ? [] : runs } satisfies StoredScenes,
          null,
          2,
        ) + '\n';
      if (Buffer.byteLength(encoded) > MAX_FILE_BYTES)
        throw new Error('Журнал сценариев превысил допустимый размер');
      descriptor = openSync(temporary, 'wx', 0o600);
      writeFileSync(descriptor, encoded);
      fsyncSync(descriptor);
      closeSync(descriptor);
      descriptor = undefined;
      renameSync(temporary, this.path);
      this.storageError = null;
    } catch (error) {
      this.storageError = readable((error as Error).message, 'Не удалось сохранить сценарии');
      throw new SceneError(`Не удалось сохранить сценарии: ${this.storageError}`, 503);
    } finally {
      if (descriptor !== undefined) closeSync(descriptor);
      try {
        unlinkSync(temporary);
      } catch {
        /* The successful rename already removed the temporary path. */
      }
    }
  }

  /** @brief Recover interrupted journals as diagnostics only; never resume a stored plan. */
  private load(): void {
    try {
      if (statSync(this.path!).size > MAX_FILE_BYTES) throw new Error('Файл слишком большой');
      const stored: unknown = JSON.parse(readFileSync(this.path!, 'utf8'));
      if (
        !object(stored) ||
        !only(stored, ['version', 'definitions', 'runs']) ||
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
