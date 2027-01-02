/**
 * @file activity-journal.ts
 * @brief Durable results of PLC commands and observed connection losses.
 */
import { log } from '../shared/node/service-log.js';
import { pruneActivity, type DeviceOutage } from '../shared/activity.js';
import { HISTORY_WINDOW_MS } from '../shared/history-retention.js';
import type { CommandView } from '../shared/types.js';
import type { HubDatabase, HubSql } from './database.js';
import { scheduleHistoryCleanup } from './history-cleanup.js';
import { applyHubMigrations } from './migrations.js';

const recent = 100;
const retryMs = 2000;
const maxQueued = 1024;

/** @brief Remove expired activity from the retained journal. */
async function pruneJournal(sql: HubSql, cutoff: Date) {
  await sql.query('DELETE FROM hub_command_journal WHERE created_at <= $1', [cutoff]);
  // Use the recovery time so a long outage can still close after a restart.
  await sql.query('DELETE FROM hub_device_outages WHERE online_at <= $1', [cutoff]);
}

/** @brief Load all open connection incidents even if the recent history is full. */
async function loadOutages(sql: HubSql) {
  const outages = await sql.query<{ entry: DeviceOutage }>(
    `SELECT entry FROM (
       (SELECT id, offline_at, entry FROM hub_device_outages WHERE online_at IS NOT NULL
         ORDER BY offline_at DESC, id DESC LIMIT $1)
       UNION ALL
       (SELECT id, offline_at, entry FROM hub_device_outages WHERE online_at IS NULL)
     ) AS observed ORDER BY offline_at DESC, id DESC`,
    [recent],
  );
  return outages.rows.map(({ entry }) => entry);
}

/** @brief Replaying a lost write or an older open event must never reopen a closed outage. */
async function writeOutages(sql: HubSql, frame: DeviceOutage[]) {
  await sql.query(
    `WITH changes(id, offline_at, online_at, entry) AS (
       SELECT (entry->>'id')::uuid, (entry->>'offlineAt')::timestamptz,
         (entry->>'onlineAt')::timestamptz, entry
       FROM jsonb_array_elements($1::jsonb) AS batch(entry)
     ), expired AS (
       DELETE FROM hub_device_outages AS saved USING changes
       WHERE saved.id = changes.id AND saved.online_at IS NULL AND changes.online_at <= $2
     )
     INSERT INTO hub_device_outages (id, offline_at, online_at, entry)
       SELECT * FROM changes WHERE online_at IS NULL OR online_at > $2
     ON CONFLICT (id) DO UPDATE SET online_at = excluded.online_at, entry = excluded.entry
       WHERE hub_device_outages.online_at IS NULL`,
    [JSON.stringify(frame), new Date(Date.now() - HISTORY_WINDOW_MS)],
  );
}

/** @brief Persist device activity, command outcomes and connection outages. */
export class ActivityJournal {
  private readonly queued = new Map<string, DeviceOutage>();
  private readonly pendingResults = new Map<string, CommandView>();
  private readonly reservedResults = new Set<string>();
  private readonly finalWrites = new Map<string, Set<Promise<void>>>();
  private readonly retry: ReturnType<typeof setInterval>;
  private readonly stopCleanup: () => Promise<void>;
  private draining: Promise<void> | undefined;
  private outageError = false;
  private commandError = false;

  /** @brief Schedule retries for pending journal entries and expire old activity. */
  private constructor(
    private readonly database: HubDatabase,
    readonly commands: CommandView[],
    readonly outages: DeviceOutage[],
  ) {
    this.retry = setInterval(() => void this.flush(), retryMs).unref();
    this.stopCleanup = scheduleHistoryCleanup(async () => {
      const cutoff = new Date(Date.now() - HISTORY_WINDOW_MS);
      pruneActivity(this.commands, this.outages, cutoff.toISOString());
      await this.database.transaction((sql) => pruneJournal(sql, cutoff));
    });
  }

  /** @brief Initialize durable activity and outage history. */
  static async open(database: HubDatabase): Promise<ActivityJournal> {
    const { commands, outages } = await database.transaction(async (client) => {
      await client.query('SELECT pg_advisory_xact_lock(884071)');
      await applyHubMigrations(client, 'activity');
      await pruneJournal(client, new Date(Date.now() - HISTORY_WINDOW_MS));
      // A pending row is evidence of intent, never evidence of a physical result.
      await client.query(
        `UPDATE hub_command_journal SET entry = entry || jsonb_build_object(
            'status', 'unknown', 'completedAt', $1::text, 'error', $2::text
          ) WHERE entry->>'status' = 'pending'`,
        [new Date().toISOString(), 'Хаб был перезапущен до сохранения подтверждения PLC'],
      );
      const commands = await client.query<{ entry: CommandView }>(
        'SELECT entry FROM hub_command_journal ORDER BY created_at DESC, id DESC LIMIT $1',
        [recent],
      );
      return {
        commands: commands.rows.map(({ entry }) => entry),
        outages: await loadOutages(client),
      };
    });
    return new ActivityJournal(database, commands, outages);
  }

  /** @brief Record an operation awaiting confirmation. */
  async commandStarted(command: CommandView): Promise<void> {
    // Reserve room for the eventual result before publication, including during the INSERT.
    if (this.pendingResults.size + this.reservedResults.size >= maxQueued)
      throw new Error('Очередь подтверждений ПЛК заполнена');
    this.reservedResults.add(command.id);
    try {
      await this.database.query(
        'INSERT INTO hub_command_journal (id, created_at, entry) VALUES ($1, $2, $3)',
        [command.id, command.createdAt, command],
      );
    } catch (error) {
      this.reservedResults.delete(command.id);
      throw error;
    }
  }

  /** @brief Associate a completed operation with its journal entry. */
  async commandFinished(command: CommandView): Promise<void> {
    const writes = this.finalWrites.get(command.deviceId) ?? new Set<Promise<void>>();
    this.finalWrites.set(command.deviceId, writes);
    const write = this.recordResult(command);
    writes.add(write);
    try {
      await write;
    } finally {
      this.reservedResults.delete(command.id);
      writes.delete(write);
      if (!writes.size) this.finalWrites.delete(command.deviceId);
    }
  }

  /** @brief Queue a confirmed command result for persistence. */
  private async recordResult(command: CommandView): Promise<void> {
    try {
      await this.saveResults([command]);
    } catch {
      if (!this.commandError)
        log.error('DATABASE', 'Не удалось сохранить подтверждение команды PLC.');
      this.commandError = true;
      // Rejections before publication can use spare slots, never an in-flight PLC's slot.
      if (
        this.reservedResults.has(command.id) ||
        this.pendingResults.size + this.reservedResults.size < maxQueued
      )
        this.pendingResults.set(command.id, command);
    }
  }

  /** @brief Write outstanding command outcomes to storage. */
  private async saveResults(commands: CommandView[]): Promise<void> {
    // A delayed retry must not recreate a command after the retention window.
    const cutoff = Date.now() - HISTORY_WINDOW_MS;
    const fresh = commands.filter(({ createdAt }) => Date.parse(createdAt) > cutoff);
    if (!fresh.length) return;
    await this.database.query(
      `INSERT INTO hub_command_journal (id, created_at, entry)
       SELECT (entry->>'id')::uuid, (entry->>'createdAt')::timestamptz, entry
       FROM jsonb_array_elements($1::jsonb) AS results(entry)
       ON CONFLICT (id) DO UPDATE SET entry = excluded.entry
       WHERE hub_command_journal.entry->>'status' = 'pending'`,
      [JSON.stringify(fresh)],
    );
  }

  /** @brief Apply the last pending transition per UUID before the registry takes its snapshot. */
  async recoverConnections(pending: DeviceOutage[]): Promise<void> {
    if (!pending.length) return;
    const restored = await this.database.transaction(async (sql) => {
      await writeOutages(sql, pending);
      return loadOutages(sql);
    });
    this.outages.splice(0, this.outages.length, ...restored);
  }

  /** @brief Confirm a spooled incident before dropping its durable notification record. */
  async persistConnection(sql: HubSql, outage: DeviceOutage): Promise<void> {
    await writeOutages(sql, [outage]);
  }

  /** @brief Track a newly opened or resolved connection outage. */
  outageChanged(outage: DeviceOutage): void {
    if (outage.onlineAt !== null) {
      const restored = this.outages.find((row) => row.id === outage.id);
      if (restored?.onlineAt === null) restored.onlineAt = outage.onlineAt;
    }
    if (!this.queued.has(outage.id) && this.queued.size >= maxQueued) {
      const oldestClosed = [...this.queued].find(([, entry]) => entry.onlineAt)?.[0];
      if (!oldestClosed) return;
      this.queued.delete(oldestClosed);
    }
    this.queued.set(outage.id, { ...outage });
    void this.flush();
  }

  /** @brief Query outage intervals for the connection graph. */
  async readConnectionOutages(
    deviceId: string | null,
    from: string,
    to: string,
  ): Promise<DeviceOutage[]> {
    const buffered = () =>
      [...this.queued.values()].filter(
        (outage) => deviceId === null || outage.deviceId === deviceId,
      );
    // The write queue can drain or change while the query is in flight.
    const beforeRead = buffered();
    const { rows } = await this.database.query<{ entry: DeviceOutage }>(
      `SELECT entry FROM hub_device_outages
        WHERE ($1::text IS NULL OR entry->>'deviceId' = $1) AND offline_at <= $3::timestamptz
          AND (online_at IS NULL OR online_at > $2::timestamptz)`,
      [deviceId, from, to],
    );
    return [...rows.map(({ entry }) => entry), ...beforeRead, ...buffered()];
  }

  /** @brief Wait for pending journal writes. */
  private flush(): Promise<void> {
    if (!this.queued.size && !this.pendingResults.size) return Promise.resolve();
    this.draining ??= Promise.all([this.saveOutages(), this.retryResults()])
      .then(() => {})
      .finally(() => {
        this.draining = undefined;
      });
    return this.draining;
  }

  /** @brief Retry results retained after a storage failure. */
  private async retryResults(): Promise<void> {
    while (this.pendingResults.size) {
      const frame = [...this.pendingResults.values()].slice(0, recent);
      try {
        await this.saveResults(frame);
        this.commandError = false;
      } catch {
        return;
      }
      for (const entry of frame) {
        if (this.pendingResults.get(entry.id) === entry) this.pendingResults.delete(entry.id);
      }
    }
  }

  /** @brief Persist pending device connection transitions. */
  private async saveOutages(): Promise<void> {
    // A recovery can arrive while its opening row is being written. Keep the newer snapshot.
    while (this.queued.size) {
      const frame = [...this.queued.values()].slice(0, recent);
      try {
        await writeOutages(this.database, frame);
        this.outageError = false;
      } catch {
        if (!this.outageError) log.error('DATABASE', 'Не удалось сохранить журнал связи с PLC.');
        this.outageError = true;
        return;
      }
      for (const entry of frame) {
        if (this.queued.get(entry.id) === entry) this.queued.delete(entry.id);
      }
    }
  }

  /** @brief Drop stored history for a deliberately removed device. */
  async forgetDevice(deviceId: string): Promise<void> {
    await Promise.all(this.finalWrites.get(deviceId) ?? []);
    for (const [id, outage] of this.queued) {
      if (outage.deviceId === deviceId) this.queued.delete(id);
    }
    for (const [id, result] of this.pendingResults) {
      if (result.deviceId === deviceId) this.pendingResults.delete(id);
    }
    // A batch already sent may still be committing the selected controller's rows.
    await this.draining;
    await this.database.transaction(async (client) => {
      await client.query("DELETE FROM hub_command_journal WHERE entry->>'deviceId' = $1", [
        deviceId,
      ]);
      await client.query("DELETE FROM hub_device_outages WHERE entry->>'deviceId' = $1", [
        deviceId,
      ]);
    });
  }

  /** @brief Stop the journal after flushing remaining records. */
  async close(): Promise<void> {
    clearInterval(this.retry);
    await this.stopCleanup();
    await Promise.all([...this.finalWrites.values()].flatMap((writes) => [...writes]));
    await this.draining;
    await this.flush();
  }
}
