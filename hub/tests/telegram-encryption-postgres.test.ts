/** @file Exercise migration and fail-closed key handling against disposable PostgreSQL state. */
import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { chmod, lstat, mkdtemp, readFile, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { HubDatabase } from '../server/database.js';
import { applyHubMigrations } from '../server/migrations.js';
import { PostgresTelegramStore } from '../server/telegram/postgres-store.js';

const databaseUrl = process.env.FCPLCN_HUB_TEST_DATABASE_URL;

test(
  'Telegram migrates a PostgreSQL token in place and requires the original private key',
  {
    skip: !databaseUrl,
  },
  async () => {
    if (!databaseUrl) return;
    const directory = await mkdtemp(join(tmpdir(), 'fcplcn-telegram-encryption-test-'));
    const keyFile = join(directory, 'telegram-token.key');
    const schema = 'telegram_key_test_' + randomBytes(8).toString('hex');
    const admin = new HubDatabase(databaseUrl);
    const database = new HubDatabase(databaseUrl, { schema });
    const token = '123456:token-abcdefghijklmnopqrstuvwx';
    const chatId = '12345678';
    const changeId = randomUUID();
    const dbToken = async () =>
      (await database.query<{ token: string }>('SELECT token FROM hub_telegram_settings')).rows[0]
        .token;
    const assertLocked = async (stored: string) => {
      const closed = await PostgresTelegramStore.open(database, directory);
      assert.ok(closed.error);
      assert.equal(closed.allowed(chatId), false);
      assert.equal(closed.config().token, null);
      assert.equal(await dbToken(), stored);
    };
    try {
      await admin.query(`CREATE SCHEMA "${schema}"`);
      await applyHubMigrations(database, 'telegram');
      await database.query(
        `INSERT INTO hub_telegram_settings (revision, enabled, token, token_hash, update_id, change_id)
       VALUES (4, true, $1, $2, 125, $3)`,
        [token, createHash('sha256').update(token).digest('hex'), changeId],
      );
      await database.query(
        `INSERT INTO hub_telegram_users (chat_id, position, label, name, username)
       VALUES ($1, 0, 'Охрана', '', '')`,
        [chatId],
      );

      const migrated = await PostgresTelegramStore.open(database, directory);
      assert.equal(migrated.error, null);
      assert.equal(migrated.config().token, token);
      assert.equal(migrated.config().revision, 4);
      assert.equal(migrated.cursor(), 125);
      assert.equal(migrated.allowed(chatId), true);
      const stored = await dbToken();
      assert.notEqual(stored, token);
      assert.match(stored, /^aes-256-gcm\.v1\./);
      const persisted = await database.query('SELECT change_id FROM hub_telegram_settings');
      assert.notEqual(persisted.rows[0].change_id, changeId);
      const key = await readFile(keyFile);
      assert.equal((await lstat(keyFile)).mode & 0o777, 0o600);
      assert.equal(key.length, 32);
      assert.equal(await migrated.checkpoint(126), true);
      assert.equal(await dbToken(), stored, 'poll checkpoints preserve the encrypted value');

      await writeFile(keyFile, randomBytes(32));
      await assertLocked(stored);
      await writeFile(keyFile, key);
      await chmod(keyFile, 0o640);
      await assertLocked(stored);
      await unlink(keyFile);
      const replacement = join(directory, 'replacement');
      await writeFile(replacement, key, { mode: 0o600 });
      await symlink(replacement, keyFile);
      await assertLocked(stored);
      assert.equal((await lstat(keyFile)).isSymbolicLink(), true);
      await unlink(keyFile);
      await assertLocked(stored);
      await assert.rejects(() => lstat(keyFile), { code: 'ENOENT' });
      await writeFile(keyFile, key, { mode: 0o600 });

      const last = stored.lastIndexOf('.') + 1;
      const changed =
        stored.slice(0, last) + (stored[last] === 'A' ? 'B' : 'A') + stored.slice(last + 1);
      await database.query('UPDATE hub_telegram_settings SET token = $1 WHERE id = 1', [changed]);
      await assertLocked(changed);
      await database.query('UPDATE hub_telegram_settings SET token = $1 WHERE id = 1', [stored]);
      const restored = await PostgresTelegramStore.open(database, directory);
      assert.equal(restored.config().token, token);
      assert.equal(restored.cursor(), 126);
      assert.equal(restored.allowed(chatId), true);

      await restored.update({ baseRevision: 4, enabled: false, token: null, chats: [] });
      assert.equal(await dbToken(), null);
      assert.equal((await PostgresTelegramStore.open(database, directory)).config().token, null);
    } finally {
      await database.close();
      await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      await admin.close();
      await rm(directory, { recursive: true, force: true });
    }
  },
);
