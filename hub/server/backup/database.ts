/**
 * @file database.ts
 * @brief Portable hub database snapshots. Only local migrations ever supply SQL.
 */
import { createReadStream, createWriteStream } from 'node:fs';
import { readFile, readdir, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { isDeepStrictEqual } from 'node:util';
import { Client, DatabaseError, escapeIdentifier as quote } from 'pg';
import { from, to } from 'pg-copy-streams';
import { validUsername } from '../credentials.js';

// Parent rows precede referencing rows. Never derive paths or identifiers from the ZIP.
const tables13 = [
  'hub_accounts',
  'hub_command_journal',
  'hub_device_outages',
  'hub_scene_runs',
  'hub_scene_journal_migrations',
  'hub_telegram_settings',
  'hub_telegram_users',
  'hub_telegram_alarms',
  'hub_telegram_alarm_deliveries',
  'hub_meteo_hourly',
  'hub_meteo_migrations',
  'hub_thermostat_series',
  'hub_thermostat_intervals',
  'hub_thermostat_points',
  'hub_heating_series',
  'hub_heating_intervals',
  'hub_heating_points',
  'hub_cloud_notification_outbox',
];
const tables14 = [...tables13, 'hub_power_intervals'];
const tables16 = [...tables14, 'hub_runtime_intervals'];
const tables17 = [...tables16, 'hub_system_metrics'];
const tables = [...tables17, 'hub_alarm_receipts'];
export const databaseSchema = 19;
const snapshotTables = new Map([
  [13, tables13],
  [14, tables14],
  [15, tables14],
  [16, tables16],
  [17, tables17],
  [18, tables17],
  [databaseSchema, tables],
]);
/** @brief Check whether this backup schema has a known table layout. */
export const supportsDatabaseSchema = (schema: number) => snapshotTables.has(schema);
const sequence = 'hub_telegram_alarm_queue_position';
const outboxSequence = 'hub_cloud_notification_position';
const metadata = 'database.json';
/** @brief Map the selected snapshot tables to export filenames. */
const filesFor = (names: string[]) => [metadata, ...names.map((table) => table + '.copy')];
export const databaseFiles = Object.freeze(filesFor(tables));
const migrationDir = new URL('../migrations/', import.meta.url);
const marker13 = 'FCPLCn hub database transfer';
const marker = `${marker13} v${databaseSchema}`;
type Schemas = { live: string; staging: string; previous: string };
type SequenceState = { last_value: string; is_called: boolean };
type Snapshot = {
  schema: number;
  layout: unknown;
  rows: Record<string, number>;
  sequence: SequenceState;
};

/** @brief Read database migrations in application order. */
async function migrations() {
  const files = (await readdir(migrationDir)).filter((name) => name.endsWith('.sql')).sort();
  if (
    files.length !== databaseSchema ||
    files.some((file, i) => Number(file.split('_')[0]) !== i + 1)
  )
    throw new Error('Неполный комплект миграций PostgreSQL хаба');
  return files;
}

/** Serialize recovery steps, including removal of any abandoned trial import. */
async function transfer<T>(
  url: string,
  operation: (db: Client, schemas: Schemas) => Promise<T>,
): Promise<T> {
  const db = new Client({
    connectionString: url,
    connectionTimeoutMillis: 10_000,
    application_name: 'fcplcn-hub-backup',
  });
  db.on('error', () => {}); // The next query on a disconnected client fails the operation.
  try {
    await db.connect();
    await db.query(`SET lock_timeout = '10s'; SET client_encoding = 'UTF8';
      SET TIME ZONE 'UTC'; SET DateStyle = 'ISO, YMD'; SET bytea_output = 'hex';
      SET extra_float_digits = 3; SELECT pg_advisory_lock(646350)`);
    const { rows } = await db.query<{ live: string; oid: number }>(
      'SELECT nspname AS live, oid FROM pg_namespace WHERE nspname = current_schema()',
    );
    if (!rows.length) throw new Error('Не найдена рабочая схема PostgreSQL хаба');
    const { live, oid } = rows[0];
    await db.query(`SET search_path TO ${quote(live)}`);
    return await operation(db, {
      live,
      staging: `fcplcn_stage_${oid}`,
      previous: `fcplcn_previous_${oid}`,
    });
  } catch (error) {
    // PostgreSQL diagnostics for COPY can include the offending row, including secrets.
    if (error instanceof DatabaseError)
      throw new Error(`Ошибка переноса PostgreSQL хаба (${error.code})`);
    throw error;
  } finally {
    // Closing this dedicated connection also rolls back unfinished COPY transactions.
    await db.end();
  }
}

/** @brief Validate the tables in a snapshot schema. */
async function layout(db: Client, schema: string, version = databaseSchema) {
  const expected = snapshotTables.get(version);
  if (!expected) throw new Error('Неизвестная версия базы данных хаба');
  const sequences = version >= 18 ? [sequence, outboxSequence] : [sequence];
  const { rows } = await db.query<{ name: string; kind: string; columns: string[] }>(
    `SELECT c.relname AS name, c.relkind AS kind,
            array_agg(a.attname || ':' || format_type(a.atttypid, a.atttypmod) ORDER BY a.attnum) AS columns
       FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
       JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
      WHERE n.nspname = $1 AND starts_with(c.relname, 'hub_')
        AND c.relkind IN ('r','p','f','m','S')
      GROUP BY c.relname, c.relkind ORDER BY c.relname COLLATE "C"`,
    [schema],
  );
  if (
    rows.length !== expected.length + sequences.length ||
    rows.some(({ name, kind }) =>
      sequences.includes(name) ? kind !== 'S' : kind !== 'r' || !expected.includes(name),
    )
  )
    throw new Error('Состав таблиц PostgreSQL хаба не соответствует текущей версии');
  return rows;
}

/** @brief Verify the database role used for backup operations. */
async function checkAccount(db: Client) {
  const { rows } = await db.query('SELECT username FROM hub_accounts WHERE id = 1');
  if (rows.length !== 1 || !validUsername(rows[0].username))
    throw new Error('В копии нет корректной учётной записи администратора хаба');
}

/** @brief Inspect the current migration history. */
async function history(db: Client) {
  const { rows } = await db.query<{ first: Date | null; last: Date | null }>(
    `SELECT min(first) AS first, max(last) AS last FROM (
       SELECT min(created_at) AS first, max(created_at) AS last FROM hub_command_journal
       UNION ALL SELECT min(offline_at), greatest(max(offline_at), max(online_at)) FROM hub_device_outages
       UNION ALL SELECT min(started_at), max(started_at) FROM hub_scene_runs
       UNION ALL SELECT min(observed_at), greatest(max(observed_at), max(resolved_at)) FROM hub_telegram_alarms
       UNION ALL SELECT to_timestamp(min(hour)/1000.), to_timestamp(max(hour)/1000.) FROM hub_meteo_hourly
       UNION ALL SELECT to_timestamp(min(at_ms)/1000.), to_timestamp(max(at_ms)/1000.) FROM hub_thermostat_points
       UNION ALL SELECT to_timestamp(min(start_ms)/1000.), to_timestamp(max(end_ms)/1000.) FROM hub_thermostat_intervals
       UNION ALL SELECT to_timestamp(min(at_ms)/1000.), to_timestamp(max(at_ms)/1000.) FROM hub_heating_points
       UNION ALL SELECT to_timestamp(min(start_ms)/1000.), to_timestamp(max(end_ms)/1000.) FROM hub_heating_intervals
       UNION ALL SELECT to_timestamp(min(start_ms)/1000.), to_timestamp(max(end_ms)/1000.) FROM hub_power_intervals
       UNION ALL SELECT to_timestamp(min(start_ms)/1000.), to_timestamp(max(end_ms)/1000.) FROM hub_runtime_intervals
       UNION ALL SELECT to_timestamp(min(at_ms)/1000.), to_timestamp(max(at_ms)/1000.) FROM hub_system_metrics
     ) AS dates`,
  );
  const { first, last } = rows[0];
  return first && last ? { historyFrom: first.toISOString(), historyTo: last.toISOString() } : {};
}

/** @brief Estimate storage required for a database snapshot. */
export async function databaseBytes(url: string) {
  return transfer(url, async (db) => {
    const { rows } = await db.query('SELECT pg_database_size(current_database()) AS bytes');
    return Number(rows[0].bytes);
  });
}

/** @brief Export consistent database tables into the snapshot directory. */
export async function exportDatabase(url: string, directory: string) {
  return transfer(url, async (db, { live }) => {
    await db.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    const schema = (await migrations()).length;
    const columns = await layout(db, live);
    await checkAccount(db);
    const dates = await history(db);
    const copies: Array<{ rowCount: number }> = [];
    for (const table of tables) {
      const source = db.query(to(`COPY ${table} TO STDOUT WITH (FORMAT text, ENCODING 'UTF8')`));
      await pipeline(
        source,
        createWriteStream(join(directory, table + '.copy'), { flags: 'wx', mode: 0o600 }),
      );
      copies.push(source);
    }
    // A command-complete packet carrying COPY's rowCount can follow the stream's end.
    const state = await db.query<SequenceState>(
      `SELECT last_value::text, is_called FROM ${sequence}`,
    );
    await db.query('COMMIT');
    const snapshot: Snapshot = {
      schema,
      layout: columns,
      rows: Object.fromEntries(tables.map((table, i) => [table, copies[i].rowCount])),
      sequence: state.rows[0],
    };
    await writeFile(join(directory, metadata), JSON.stringify(snapshot), {
      flag: 'wx',
      mode: 0o600,
    });
    return { schema, ...dates };
  });
}

/** @brief Load and validate the metadata of the selected snapshot. */
async function readSnapshot(directory: string, schema: number, names: string[]): Promise<Snapshot> {
  const files = await readdir(directory, { withFileTypes: true });
  const expected = new Set(filesFor(names));
  const path = join(directory, metadata);
  if (
    files.length !== expected.size ||
    files.some((file) => !file.isFile() || !expected.has(file.name)) ||
    (await stat(path)).size > 64 * 1024
  )
    throw new Error('Неверный комплект файлов PostgreSQL хаба');
  let saved: Snapshot;
  try {
    saved = JSON.parse(await readFile(path, 'utf8'));
  } catch {
    throw new Error('Не удалось прочитать описание базы данных хаба');
  }
  if (
    saved?.schema !== schema ||
    !saved.rows ||
    Object.keys(saved.rows).length !== names.length ||
    names.some((table) => !Number.isSafeInteger(saved.rows[table]) || saved.rows[table] < 0) ||
    typeof saved.sequence?.is_called !== 'boolean' ||
    typeof saved.sequence.last_value !== 'string' ||
    !/^[1-9]\d{0,18}$/.test(saved.sequence.last_value)
  )
    throw new Error('Версия или содержимое базы данных хаба несовместимы');
  return saved;
}

/** @brief Read the staged schema transfer version. */
async function transferVersion(db: Client, schema: string) {
  const { rows } = await db.query(
    `SELECT obj_description(oid, 'pg_namespace') AS marker, nspowner = current_user::regrole AS owned
       FROM pg_namespace WHERE nspname = $1`,
    [schema],
  );
  if (!rows.length) return;
  if (rows[0].owned) {
    for (const version of snapshotTables.keys()) {
      const expected = version === 13 ? marker13 : marker13 + ' v' + version;
      if (rows[0].marker === expected) return version;
    }
  }
  throw new Error('Служебное имя схемы восстановления уже занято');
}

/** @brief Create the temporary database schema. */
async function create(db: Client, schema: string) {
  await db.query(
    `CREATE SCHEMA ${quote(schema)}; COMMENT ON SCHEMA ${quote(schema)} IS '${marker}'`,
  );
}

/** @brief Drop an obsolete staging schema. */
async function discard(db: Client, schema: string) {
  if (!(await transferVersion(db, schema))) return;
  const names = tables.map((table) => `${quote(schema)}.${table}`);
  // RESTRICT never follows dependencies outside the backup.
  // An abandoned trial may predate the latest migration.
  await db.query(
    `DROP TABLE IF EXISTS ${names.join(', ')} RESTRICT; DROP SCHEMA ${quote(schema)} RESTRICT`,
  );
}

/** All migrations, constraints and defaults come from this hub, never the archive. */
export async function stageDatabase(url: string, directory: string, schema = databaseSchema) {
  await transfer(url, async (db, { staging, previous }) => {
    if (await transferVersion(db, previous))
      throw new Error('Не завершено предыдущее восстановление хаба');
    await discard(db, staging);
    const files = await migrations();
    const names = snapshotTables.get(schema);
    if (!names) throw new Error('Версия схемы базы данных несовместима с этим хабом');
    const saved = await readSnapshot(directory, schema, names);
    await db.query('BEGIN');
    await create(db, staging);
    await db.query(`SET LOCAL search_path TO ${quote(staging)}`);
    // Validate and load COPY data against its original schema before upgrading the trial.
    for (const file of files.slice(0, schema))
      await db.query(await readFile(new URL(file, migrationDir), 'utf8'));
    if (!isDeepStrictEqual(saved.layout, await layout(db, staging, schema)))
      throw new Error('Структура таблиц из копии несовместима с этим хабом');
    for (const table of names) {
      const target = db.query(from(`COPY ${table} FROM STDIN WITH (FORMAT text, ENCODING 'UTF8')`));
      await pipeline(createReadStream(join(directory, table + '.copy')), target);
      if (target.rowCount !== saved.rows[table])
        throw new Error(`Неполные данные таблицы ${table}`);
    }
    for (const file of files.slice(schema))
      await db.query(await readFile(new URL(file, migrationDir), 'utf8'));
    await checkAccount(db);
    await db.query(`SELECT setval('${sequence}', $1::bigint, $2::boolean)`, [
      saved.sequence.last_value,
      saved.sequence.is_called,
    ]);
    // Positions are private to the pending queue. COPY does not advance defaults.
    await db.query(`SELECT setval('${outboxSequence}', COALESCE(last_position, 1),
                                 last_position IS NOT NULL)
                      FROM (SELECT max(queue_position) AS last_position
                              FROM hub_cloud_notification_outbox) AS pending`);
    await db.query('COMMIT');
  });
}

// SET SCHEMA moves indexes and owned sequences with their tables and preserves
// the original live schema's owner, permissions and any unrelated objects.
/** @brief Move a schema into its target slot during activation. */
async function move(db: Client, source: string, destination: string) {
  for (const table of tables)
    await db.query(`ALTER TABLE ${quote(source)}.${table} SET SCHEMA ${quote(destination)}`);
}

/** Recovery can precede normal startup migrations on the first launch after an upgrade. */
async function verifyPair(db: Client, live: string, peer: string, version: number) {
  if (version < databaseSchema) {
    // Only a known older service marker permits upgrades during the swap.
    await layout(db, peer, version);
    const files = (await migrations()).slice(version);
    for (const schema of [peer, live]) {
      await db.query(`SET LOCAL search_path TO ${quote(schema)}`);
      for (const file of files) await db.query(await readFile(new URL(file, migrationDir), 'utf8'));
    }
    await db.query(`COMMENT ON SCHEMA ${quote(peer)} IS '${marker}'`);
  }
  if (!isDeepStrictEqual(await layout(db, live), await layout(db, peer)))
    throw new Error('Структура базы данных изменилась во время восстановления');
}

/** The caller must stop hub writers before the atomic swap. */
export async function activateDatabase(url: string) {
  await transfer(url, async (db, { live, staging, previous }) => {
    await db.query('BEGIN');
    const applied = await transferVersion(db, previous);
    const staged = await transferVersion(db, staging);
    if (applied) {
      if (staged) throw new Error('Неверное состояние восстановления хаба');
      await verifyPair(db, live, previous, applied);
    } else {
      if (!staged) throw new Error('Нет проверенной базы данных для переноса');
      await verifyPair(db, live, staging, staged);
      await create(db, previous);
      await move(db, live, previous);
      await move(db, staging, live);
      await db.query(`DROP SCHEMA ${quote(staging)} RESTRICT`);
    }
    await db.query('COMMIT');
  });
}

/** @brief Restore the previous live database after an interrupted import. */
export async function rollbackDatabase(url: string) {
  await transfer(url, async (db, { live, staging, previous }) => {
    await db.query('BEGIN');
    await discard(db, staging);
    const applied = await transferVersion(db, previous);
    if (applied) {
      await verifyPair(db, live, previous, applied);
      await create(db, staging);
      await move(db, live, staging);
      await move(db, previous, live);
      await db.query(`DROP SCHEMA ${quote(previous)} RESTRICT`);
      await discard(db, staging);
    }
    await db.query('COMMIT');
  });
}

/** @brief Remove temporary database state after a successful restore. */
export async function finishDatabase(url: string) {
  await transfer(url, async (db, { previous }) => {
    await db.query('BEGIN');
    await discard(db, previous);
    await db.query('COMMIT');
  });
}
