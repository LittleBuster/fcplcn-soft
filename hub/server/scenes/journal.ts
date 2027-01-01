/**
 * @file journal.ts
 * @brief Durable run snapshots with ordered commits for parallel scene actions.
 */
import type { CommandView, SceneRun } from '../../shared/types.js';
import type { HubDatabase, HubSql } from '../database.js';
import { applyHubMigrations } from '../migrations.js';
import { HISTORY_WINDOW_MS } from '../../shared/history-retention.js';

const importId = 'scenes-json-runs-v1';
export type RecordedSceneCommand = CommandView & {
  sceneRunId: string;
  status: 'applied' | 'rejected';
};

/** @brief Insert one scene execution into the history table. */
async function insert(sql: HubSql, run: SceneRun): Promise<void> {
  await sql.query(
    'INSERT INTO hub_scene_runs (id, started_at, data) VALUES ($1, $2, $3) ON CONFLICT (id) DO NOTHING',
    [run.id, run.startedAt, run],
  );
}

/** @brief Persist and prune scene execution history in PostgreSQL. */
export class PostgresSceneJournal {
  private tail = Promise.resolve();

  /** @brief Attach the scene execution journal to the hub database. */
  constructor(private readonly database: HubDatabase) {}

  /** @brief Prepare the persistent scene execution journal. */
  async open(legacy: readonly SceneRun[], limit: number): Promise<unknown[]> {
    return this.database.transaction(async (sql) => {
      await sql.query('SELECT pg_advisory_xact_lock(646333)');
      await applyHubMigrations(sql, 'scenes');
      const imported = await sql.query(
        'INSERT INTO hub_scene_journal_migrations (name) VALUES ($1) ON CONFLICT DO NOTHING',
        [importId],
      );
      if (imported.rowCount) for (const run of legacy) await insert(sql, run);
      await this.prune(sql);

      const { rows } = await sql.query<{ data: unknown }>(
        `SELECT data FROM (
           (SELECT id, started_at, data FROM hub_scene_runs ORDER BY started_at DESC, id DESC LIMIT $1)
           UNION
           (SELECT id, started_at, data FROM hub_scene_runs WHERE data->>'status' = 'running')
         ) AS observed ORDER BY started_at DESC, id DESC`,
        [limit],
      );
      return rows.map(({ data }) => data);
    });
  }

  /** @brief Expire scene runs outside the retention window. */
  async prune(sql: HubSql = this.database): Promise<void> {
    await sql.query('DELETE FROM hub_scene_runs WHERE started_at <= $1', [
      new Date(Date.now() - HISTORY_WINDOW_MS),
    ]);
  }

  /** A process can stop between committing the PLC acknowledgement and copying it to the run. */
  async commandResults(runIds: string[]): Promise<Map<string, RecordedSceneCommand[]>> {
    const byRun = new Map<string, RecordedSceneCommand[]>();
    if (!runIds.length) return byRun;
    const catalog = await this.database.query<{ available: boolean }>(
      "SELECT to_regclass('hub_command_journal') IS NOT NULL AS available",
    );
    if (!catalog.rows[0]?.available) return byRun;
    const { rows } = await this.database.query<{ entry: RecordedSceneCommand }>(
      `SELECT entry FROM hub_command_journal
       WHERE entry->>'sceneRunId' IS NOT NULL AND entry->>'sceneRunId' = ANY($1::text[])
         AND entry->>'status' IN ('applied', 'rejected') AND entry->>'completedAt' IS NOT NULL
       ORDER BY created_at DESC, id DESC`,
      [runIds],
    );
    for (const { entry } of rows) {
      const results = byRun.get(entry.sceneRunId);
      if (results) results.push(entry);
      else byRun.set(entry.sceneRunId, [entry]);
    }
    return byRun;
  }

  /** Snapshot before awaiting, so previous writes cannot observe later mutations. */
  save(run: SceneRun, starting: boolean): Promise<void> {
    const { id, startedAt } = run;
    const snapshot = JSON.stringify(run);
    const write = this.tail.then(async () => {
      if (starting) {
        await this.database.query(
          'INSERT INTO hub_scene_runs (id, started_at, data) VALUES ($1, $2, $3)',
          [id, startedAt, snapshot],
        );
        return;
      }
      const result = await this.database.query(
        'UPDATE hub_scene_runs SET data = $2 WHERE id = $1',
        [id, snapshot],
      );
      if (result.rowCount !== 1)
        throw new Error('Запуск сценария отсутствует в журнале PostgreSQL');
    });
    this.tail = write.catch(() => {});
    return write;
  }

  /** @brief Write pending scene outcomes to PostgreSQL. */
  flush(): Promise<void> {
    return this.tail;
  }
}
