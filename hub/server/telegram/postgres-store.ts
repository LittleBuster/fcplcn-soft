/**
 * @file postgres-store.ts
 * @brief PostgreSQL-backed Telegram access and before-action checkpoints.
 */
import { randomUUID } from 'node:crypto';
import { unlinkSync } from 'node:fs';
import { join } from 'node:path';
import type { TelegramContact, TelegramStoreView } from '../../shared/telegram.js';
import type { HubDatabase, HubSql } from '../database.js';
import { applyHubMigrations } from '../migrations.js';
import { cancelRevokedTelegramAlerts } from './postgres-alerts.js';
import {
  decodeTelegramState,
  defaultTelegramState,
  readTelegramFile,
  TelegramState,
  telegramStorageError,
  TelegramStoreError,
  type HubTelegramStore,
  type StoredChat,
  type StoredTelegram,
} from './store.js';
import {
  isSealedTelegramToken,
  openTelegramToken,
  sealTelegramToken,
  telegramTokenKey,
} from './token-cipher.js';

interface SettingsRow {
  revision: string;
  enabled: boolean;
  token: string | null;
  last_contact: unknown;
  token_hash: string;
  update_id: string;
  change_id: string;
}

/** @brief Prepare private bot configuration for database storage. */
function settingsValues(
  state: StoredTelegram,
  changeId: string,
  sealedToken: string | null,
): unknown[] {
  return [
    state.config.revision,
    state.config.enabled,
    sealedToken,
    state.lastContact,
    state.cursor.tokenHash,
    state.cursor.updateId,
    changeId,
  ];
}

/** @brief Persist the authorized chat list in the current transaction. */
async function writeUsers(sql: HubSql, chats: StoredChat[]): Promise<void> {
  await sql.query('DELETE FROM hub_telegram_users WHERE NOT (chat_id = ANY($1::text[]))', [
    chats.map(({ chatId }) => chatId),
  ]);
  if (!chats.length) return;
  const changes = chats.map(({ chatId, lastSeenAt, ...chat }, position) => ({
    chat_id: chatId,
    last_seen_at: lastSeenAt,
    position,
    ...chat,
  }));
  await sql.query(
    `INSERT INTO hub_telegram_users AS saved (chat_id, position, label, name, username, last_seen_at)
     SELECT chat_id, position, label, name, username, last_seen_at
       FROM jsonb_to_recordset($1::jsonb) AS next (chat_id text, position smallint,
         label text, name text, username text, last_seen_at text)
     ON CONFLICT (chat_id) DO UPDATE SET position = excluded.position, label = excluded.label,
       name = excluded.name, username = excluded.username, last_seen_at = excluded.last_seen_at
     WHERE (saved.position, saved.label, saved.name, saved.username, saved.last_seen_at)
       IS DISTINCT FROM (excluded.position, excluded.label, excluded.name, excluded.username,
         excluded.last_seen_at)`,
    [JSON.stringify(changes)],
  );
}

/** @brief Maintain Telegram settings and checkpoints in PostgreSQL. */
export class PostgresTelegramStore extends TelegramState implements HubTelegramStore {
  private pending: Promise<unknown> = Promise.resolve();

  /** @brief Associate the loaded bot state with its database revision and sealed token. */
  private constructor(
    private readonly database: HubDatabase,
    private readonly directory: string,
    state: StoredTelegram,
    private changeId: string,
    private sealedToken: string | null,
  ) {
    super(state);
  }

  /** @brief Initialize persistent bot configuration and polling state. */
  static async open(database: HubDatabase, directory: string): Promise<PostgresTelegramStore> {
    try {
      return await this.load(database, directory);
    } catch (error) {
      if (!(error instanceof TelegramStoreError)) throw error;
      // As with the standalone store, malformed records disable Telegram. A rolled-back
      // import leaves both the source file and PostgreSQL untouched for a later recovery.
      const store = new PostgresTelegramStore(
        database,
        directory,
        defaultTelegramState(),
        randomUUID(),
        null,
      );
      store.storageError = telegramStorageError;
      return store;
    }
  }

  /** @brief Read bot settings, authorized chats and checkpoint. */
  private static load(database: HubDatabase, directory: string): Promise<PostgresTelegramStore> {
    return database.transaction(async (sql) => {
      await sql.query('SELECT pg_advisory_xact_lock(646332)');
      await applyHubMigrations(sql, 'telegram');
      const settings = await sql.query<SettingsRow>(
        'SELECT * FROM hub_telegram_settings WHERE id = 1 FOR UPDATE',
      );
      await applyHubMigrations(sql, 'telegramAlarms');
      const row = settings.rows[0];
      if (row) {
        const existingCiphertext = isSealedTelegramToken(row.token) ? row.token : null;
        const token =
          existingCiphertext === null
            ? row.token
            : openTelegramToken(existingCiphertext, telegramTokenKey(directory, false));
        const users =
          await sql.query<StoredChat>(`SELECT chat_id AS "chatId", label, name, username,
          last_seen_at AS "lastSeenAt" FROM hub_telegram_users ORDER BY position, chat_id`);
        const existing = decodeTelegramState({
          version: 1,
          config: {
            revision: Number(row.revision),
            enabled: row.enabled,
            token,
            chats: users.rows,
          },
          lastContact: row.last_contact,
          cursor: { tokenHash: row.token_hash, updateId: Number(row.update_id) },
        });
        let changeId = row.change_id,
          sealedToken = existingCiphertext;
        if (token !== null && sealedToken === null) {
          // Guard old running stores against overwriting the migrated row with plaintext.
          changeId = randomUUID();
          sealedToken = sealTelegramToken(token, telegramTokenKey(directory, true));
          await sql.query(
            'UPDATE hub_telegram_settings SET token = $1, change_id = $2 WHERE id = 1',
            [sealedToken, changeId],
          );
        }
        return new PostgresTelegramStore(database, directory, existing, changeId, sealedToken);
      }

      const state = readTelegramFile(join(directory, 'telegram.json')) ?? defaultTelegramState();
      const changeId = randomUUID();
      const sealedToken =
        state.config.token === null
          ? null
          : sealTelegramToken(state.config.token, telegramTokenKey(directory, true));
      await sql.query(
        `INSERT INTO hub_telegram_settings
         (revision, enabled, token, last_contact, token_hash, update_id, change_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        settingsValues(state, changeId, sealedToken),
      );
      await writeUsers(sql, state.config.chats);
      return new PostgresTelegramStore(database, directory, state, changeId, sealedToken);
    });
  }

  /** @brief Commit a validated configuration patch. */
  update(input: unknown): Promise<TelegramStoreView> {
    return this.enqueue(async () => {
      await this.commit(this.nextUpdate(input));
      return this.snapshot();
    });
  }

  /** @brief Retire local bot state after confirmed cloud migration. */
  finishCloudTransfer(source: StoredTelegram): Promise<void> {
    return this.enqueue(async () => {
      const next = this.clearedCloudTransfer(source);
      if (!next) return;
      await this.commit(next);
      const file = join(this.directory, 'telegram.json');
      try {
        const old = readTelegramFile(file);
        if (old?.config.token && old.config.token === source.config.token) unlinkSync(file);
      } catch {
        // The current PostgreSQL state was already cleared. Preserve an unreadable legacy file.
      }
    });
  }

  /** @brief Record the most recent Telegram contact. */
  observeContact(value: TelegramContact, current?: () => boolean): Promise<void> {
    return this.enqueue(async () => {
      if (current?.() !== false) await this.commit(this.nextContact(value));
    });
  }

  /** @brief Initialize the polling cursor without dispatching old messages. */
  bootstrapCheckpoint(updateId: number, current?: () => boolean): Promise<void> {
    return this.enqueue(async () => {
      if (current?.() === false) return;
      const next = this.nextBootstrapCheckpoint(updateId);
      if (next) await this.commit(next);
    });
  }

  /** @brief Persist the last consumed update ID. */
  checkpoint(updateId: number, current?: () => boolean): Promise<boolean> {
    return this.enqueue(async () => {
      if (current?.() === false) return false;
      const next = this.nextCheckpoint(updateId);
      if (!next) return false;
      await this.commit(next);
      return true;
    });
  }

  /** @brief Serialize pending bot store operations. */
  private enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.pending.then(operation);
    this.pending = result.catch(() => {});
    return result;
  }

  /** @brief Save bot state and grants together. */
  private async commit(next: StoredTelegram): Promise<void> {
    this.serialized(next);
    const changeId = randomUUID();
    try {
      const sealedToken = this.nextSealedToken(next.config.token);
      await this.database.transaction(async (sql) => {
        const result = await sql.query(
          `UPDATE hub_telegram_settings SET revision = $1, enabled = $2, token = $3,
           last_contact = $4, token_hash = $5, update_id = $6, change_id = $7
           WHERE id = 1 AND change_id = $8`,
          [...settingsValues(next, changeId, sealedToken), this.changeId],
        );
        if (result.rowCount !== 1) throw new Error('Telegram storage changed outside of this hub');
        if (JSON.stringify(next.config.chats) !== JSON.stringify(this.state.config.chats))
          await writeUsers(sql, next.config.chats);
        const chatIds = next.config.chats.map(({ chatId }) => chatId);
        const previousChatIds = this.state.config.chats.map(({ chatId }) => chatId);
        if (
          this.state.config.token !== next.config.token ||
          JSON.stringify(previousChatIds) !== JSON.stringify(chatIds)
        )
          await cancelRevokedTelegramAlerts(sql, next.config.token, chatIds);
      });
      this.changeId = changeId;
      this.sealedToken = sealedToken;
      this.state = next;
    } catch {
      // A failed or unacknowledged transaction must never allow a queued physical action.
      this.storageError = telegramStorageError;
      throw new TelegramStoreError(telegramStorageError, 503);
    }
  }

  /** @brief Resolve whether to retain, replace or remove the protected token. */
  private nextSealedToken(token: string | null): string | null {
    if (token === this.state.config.token) return this.sealedToken;
    if (token === null) return null;
    const key = telegramTokenKey(this.directory, this.sealedToken === null);
    if (this.sealedToken !== null) openTelegramToken(this.sealedToken, key);
    return sealTelegramToken(token, key);
  }
}
