/**
 * @file cli.ts
 * @brief Installer bridge. The caller has stopped the hub, keeping the database and broker up.
 */
import { readFile } from 'node:fs/promises';
import { loadConfig } from '../config.js';
import { PostgresCredentialStore } from '../credentials.js';
import { HubDatabase } from '../database.js';
import { BackupError, archivePassword } from './archive.js';
import { HubBackups } from './service.js';

/** @brief Dispatch a local backup command and report its result. */
async function main() {
  const product = JSON.parse(
    await readFile(new URL('../../config/product.json', import.meta.url), 'utf8'),
  );
  const config = loadConfig();
  const operation = process.argv[2];
  if (!config.databaseUrl || !['preview', 'restore'].includes(operation))
    throw new BackupError('Нужны установленный хаб и PostgreSQL.');
  const stream = process.stdin.iterator();
  let head = Buffer.alloc(0);
  while (!head.includes(10)) {
    const item = await stream.next();
    if (item.done || head.length > 4096) throw new BackupError('Нет параметров импорта.');
    head = Buffer.concat([head, item.value]);
  }
  const i = head.indexOf(10);
  if (i > 4096) throw new BackupError('Некорректные параметры импорта.');
  const input = JSON.parse(head.subarray(0, i).toString('utf8'));
  const password = archivePassword(input.password);
  const db = new HubDatabase(config.databaseUrl);
  try {
    const account = await PostgresCredentialStore.open(db, config.dataDir, config.password);
    if (
      typeof input.adminPassword !== 'string' ||
      Buffer.byteLength(input.adminPassword) > 256 ||
      !account.matches(account.snapshot().username, input.adminPassword)
    )
      throw new BackupError('Проверьте пароль администратора целевого хаба.');
  } finally {
    await db.close();
  }
  if (
    operation === 'restore' &&
    (input.confirm !== true ||
      typeof input.sha256 !== 'string' ||
      !/^[0-9a-f]{64}$/.test(input.sha256))
  )
    throw new BackupError('Сначала проверьте ZIP и подтвердите сброс.');
  const service = await new HubBackups(config, product).open();
  try {
    async function* bytes() {
      yield head.subarray(i + 1);
      yield* stream;
    }
    const preview = await service.inspect(bytes(), password, undefined, input.sha256);
    if (operation === 'preview') console.log(JSON.stringify(preview));
    else {
      await service.restore(preview.id, input.enableRecordings === true);
      console.log(JSON.stringify({ ok: true }));
    }
  } finally {
    await service.discard();
  }
}

void main().catch((error: unknown) => {
  console.error(
    'FCPLCn: ' +
      (error instanceof BackupError
        ? error.message
        : 'Ошибка импорта. Проверьте подключения к PostgreSQL, MQTT и доступ к диску.'),
  );
  process.exitCode = 1;
});
