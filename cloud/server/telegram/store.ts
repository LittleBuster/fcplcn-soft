/**
 * @file store.ts
 * @brief Per-home Telegram grants and a replay cursor committed before every action.
 */
import { createHmac, randomUUID } from 'node:crypto';
import type { TelegramContact, TelegramStoreView } from '../../../hub/shared/telegram.js';
import {
  decodeTelegramState,
  defaultTelegramState,
  TelegramState,
  telegramStorageError,
  TelegramStoreError,
  type HubTelegramStore,
  type StoredTelegram,
} from '../../../hub/server/telegram/store.js';
import { openTelegramToken, sealTelegramToken } from '../../../hub/server/telegram/token-cipher.js';
import type { CloudDatabase, SQL } from '../db.js';
import { cancelRevokedCloudTelegramAlerts } from '../storage/telegram-alerts.js';

interface SettingsRow {
  state: StoredTelegram;
  change_id: string;
}

type LegacyImport = { homeId: string; state: 'imported' | 'existing'; changed: boolean };

/** @brief Derive the home-specific key for private bot settings. */
function homeKey(masterKey: Buffer, homeId: string) {
  return createHmac('sha256', masterKey).update(`fcplcn-cloud/telegram/v1/${homeId}`).digest();
}

/** @brief Prepare protected configuration fields for database storage. */
function storageValues(
  homeId: string,
  state: StoredTelegram,
  token: string | null,
  change: string,
) {
  return [
    homeId,
    { ...state, config: { ...state.config, token } },
    state.config.token?.split(':', 1)[0] ?? null,
    change,
  ];
}

/** @brief Identify conflicting assignments of the same bot. */
function duplicateBot(error: unknown): boolean {
  return (
    (error as { constraint?: string } | null)?.constraint === 'cloud_telegram_settings_bot_id_key'
  );
}

/** @brief Read saved bot settings for the selected home. */
async function loadSettings(
  database: CloudDatabase,
  homeId: string,
): Promise<SettingsRow | undefined> {
  const { rows } = await database.query<SettingsRow>(
    'SELECT state,change_id FROM cloud_telegram_settings WHERE home_id=$1',
    [homeId],
  );
  return rows[0];
}

/** @brief Recover the private bot configuration for its runtime. */
function unsealSettings(saved: SettingsRow | undefined, key: Buffer) {
  if (!saved) return { state: defaultTelegramState(), changeId: null, sealedToken: null };
  const sealedToken = saved.state.config.token;
  const token = sealedToken === null ? null : openTelegramToken(sealedToken, key);
  const state = decodeTelegramState({ ...saved.state, config: { ...saved.state.config, token } });
  return { state, changeId: saved.change_id, sealedToken };
}

/** Only this paired hub may author an import. Its acknowledgement survives lost HTTP replies. */
export async function importLegacyTelegram(
  database: CloudDatabase,
  masterKey: Buffer,
  input: unknown,
  authorize: (sql: SQL) => Promise<{ homeId: string; hubId: string }>,
): Promise<LegacyImport> {
  try {
    return await database.transaction(async (sql) => {
      const { homeId, hubId } = await authorize(sql);
      const received = () =>
        sql.query('SELECT 1 FROM cloud_telegram_imports WHERE home_id=$1 AND hub_id=$2', [
          homeId,
          hubId,
        ]);
      if ((await received()).rowCount) return { homeId, state: 'imported', changed: false };
      const state = decodeTelegramState(input);
      const sealed =
        state.config.token && sealTelegramToken(state.config.token, homeKey(masterKey, homeId));
      const inserted = await sql.query(
        `INSERT INTO cloud_telegram_settings(home_id,state,bot_id,change_id) VALUES($1,$2,$3,$4)
         ON CONFLICT DO NOTHING`,
        storageValues(homeId, state, sealed, randomUUID()),
      );
      if (inserted.rowCount !== 1) {
        if ((await received()).rowCount) return { homeId, state: 'imported', changed: false };
        const existing = await sql.query('SELECT 1 FROM cloud_telegram_settings WHERE home_id=$1', [
          homeId,
        ]);
        if (existing.rowCount) return { homeId, state: 'existing', changed: false };
        throw new TelegramStoreError('Этот бот уже подключён к другому дому', 409);
      }
      await sql.query('INSERT INTO cloud_telegram_imports(home_id,hub_id) VALUES($1,$2)', [
        homeId,
        hubId,
      ]);
      return { homeId, state: 'imported', changed: true };
    });
  } catch (error) {
    if (duplicateBot(error))
      throw new TelegramStoreError('Этот бот уже подключён к другому дому', 409);
    throw error;
  }
}

/** @brief Persist Telegram grants, polling checkpoints and delivery state per home. */
export class CloudTelegramStore extends TelegramState implements HubTelegramStore {
  private pending: Promise<unknown> = Promise.resolve();

  /** @brief Restore a home’s persisted bot state and token revision. */
  private constructor(
    private readonly database: CloudDatabase,
    readonly homeId: string,
    private readonly key: Buffer,
    state: StoredTelegram,
    private changeId: string | null,
    private sealedToken: string | null,
    private readonly onFailure?: () => void,
  ) {
    super(state);
  }

  /** @brief Open the selected home’s private settings store. */
  static async open(
    database: CloudDatabase,
    masterKey: Buffer,
    homeId: string,
    onFailure?: () => void,
  ) {
    const key = homeKey(masterKey, homeId);
    const saved = await loadSettings(database, homeId);
    try {
      const { state, changeId, sealedToken } = unsealSettings(saved, key);
      return new CloudTelegramStore(database, homeId, key, state, changeId, sealedToken, onFailure);
    } catch {
      const store = new CloudTelegramStore(
        database,
        homeId,
        key,
        defaultTelegramState(),
        saved?.change_id ?? null,
        null,
        onFailure,
      );
      store.storageError = telegramStorageError;
      return store;
    }
  }

  /** @brief Reload settings after a persistence failure. */
  recover(): Promise<void> {
    return this.enqueue(async () => {
      if (!this.storageError) return;
      const saved = await loadSettings(this.database, this.homeId);
      // Reload even after an ambiguous commit. Retrying the write could regress the command cursor.
      const { state, changeId, sealedToken } = unsealSettings(saved, this.key);
      this.state = state;
      this.changeId = changeId;
      this.sealedToken = sealedToken;
      this.storageError = null;
    });
  }

  /** @brief Commit a validated configuration patch. */
  update(input: unknown): Promise<TelegramStoreView> {
    return this.enqueue(async () => {
      await this.commit(this.nextUpdate(input));
      return this.snapshot();
    });
  }

  /** @brief Save the latest contact while retaining its account identity. */
  observeContact(value: TelegramContact, current?: () => boolean): Promise<void> {
    return this.enqueue(async () => {
      if (current?.() !== false) await this.commit(this.nextContact(value));
    });
  }

  /** @brief Establish an initial polling cursor. */
  bootstrapCheckpoint(updateId: number, current?: () => boolean): Promise<void> {
    return this.enqueue(async () => {
      if (current?.() === false) return;
      const next = this.nextBootstrapCheckpoint(updateId);
      if (next) await this.commit(next);
    });
  }

  /** @brief Advance the durable bot update cursor. */
  checkpoint(updateId: number, current?: () => boolean): Promise<boolean> {
    return this.enqueue(async () => {
      if (current?.() === false) return false;
      const next = this.nextCheckpoint(updateId);
      if (!next) return false;
      await this.commit(next);
      return true;
    });
  }

  /** @brief Serialize configuration and cursor mutations. */
  private enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.pending.then(operation);
    this.pending = result.catch(() => {});
    return result;
  }

  /** @brief Save the next configuration before publishing it to readers. */
  private async commit(next: StoredTelegram): Promise<void> {
    this.serialized(next);
    const changeId = randomUUID();
    try {
      const nextToken = next.config.token;
      const sealedToken =
        nextToken === this.state.config.token
          ? this.sealedToken
          : nextToken && sealTelegramToken(nextToken, this.key);
      const ids = next.config.chats.map(({ chatId }) => chatId);
      const previousIds = this.state.config.chats.map(({ chatId }) => chatId);
      await this.database.transaction(async (sql) => {
        const values = storageValues(this.homeId, next, sealedToken, changeId);
        const result =
          this.changeId === null
            ? await sql.query(
                `INSERT INTO cloud_telegram_settings(home_id,state,bot_id,change_id) VALUES($1,$2,$3,$4)
               ON CONFLICT(home_id) DO NOTHING`,
                values,
              )
            : await sql.query(
                'UPDATE cloud_telegram_settings SET state=$2,bot_id=$3,change_id=$4 WHERE home_id=$1 AND change_id=$5',
                [...values, this.changeId],
              );
        if (result.rowCount !== 1) throw new Error('Telegram settings changed elsewhere');
        if (
          nextToken !== this.state.config.token ||
          JSON.stringify(ids) !== JSON.stringify(previousIds)
        )
          await cancelRevokedCloudTelegramAlerts(sql, this.homeId, {
            tokenHash: next.cursor.tokenHash,
            chatIds: ids,
          });
      });
      this.state = next;
      this.changeId = changeId;
      this.sealedToken = sealedToken;
    } catch (error) {
      if (duplicateBot(error))
        throw new TelegramStoreError('Этот бот уже подключён к другому дому', 409);
      this.storageError = telegramStorageError;
      this.onFailure?.();
      throw new TelegramStoreError(telegramStorageError, 503);
    }
  }
}
