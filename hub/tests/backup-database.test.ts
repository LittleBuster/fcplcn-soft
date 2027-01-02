/** @file Portable snapshots between two disposable, independent hub schemas. */
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { test, type TestContext } from 'node:test';
import { pack } from '../server/backup/archive.js';
import {
  activateDatabase,
  exportDatabase,
  finishDatabase,
  rollbackDatabase,
  stageDatabase,
} from '../server/backup/database.js';
import { HubBackups } from '../server/backup/service.js';
import { loadConfig } from '../server/config.js';
import { PostgresCredentialStore } from '../server/credentials.js';
import { HubDatabase } from '../server/database.js';
import { applyHubMigrations } from '../server/migrations.js';
import { PlcMqttAccounts } from '../server/plc-mqtt.js';
import { SceneStore } from '../server/scenes/store.js';

const connection = process.env.FCPLCN_HUB_TEST_DATABASE_URL;

/** @brief Open an isolated hub instance for the database backup scenario. */
async function hub(t: TestContext, username: string) {
  const schema = 'backup_test_' + randomBytes(8).toString('hex');
  const directory = await mkdtemp(join(tmpdir(), 'fcplcn-pg-backup-'));
  const admin = new HubDatabase(connection!);
  const url = new URL(connection!);
  url.searchParams.set('options', '-c search_path=' + schema);
  const db = new HubDatabase(url.href);
  await admin.query(`CREATE SCHEMA "${schema}"`);
  t.after(async () => {
    try {
      await rollbackDatabase(url.href);
    } finally {
      await db.close();
      await admin.query(`DROP SCHEMA "${schema}" CASCADE`);
      await admin.close();
      await rm(directory, { force: true, recursive: true });
    }
  });
  const credentials = await PostgresCredentialStore.open(db, directory, 'temporary-password');
  await credentials.update(username, 'backup-password');
  for (const store of [
    'activity',
    'scenes',
    'telegram',
    'telegramAlarms',
    'meteo',
    'thermostatHistory',
    'heatingHistory',
    'powerHistory',
    'runtimeHistory',
    'systemMetrics',
    'cloudNotifications',
  ] as const)
    await applyHubMigrations(db, store);
  const account = () => PostgresCredentialStore.open(db, directory);
  return { url: url.href, db, directory, account };
}

test(
  'COPY transfers UTF-8 data, credentials, history, binary notifications, receipts, foreign keys and sequence state',
  { skip: !connection },
  async (t) => {
    const source = await hub(t, 'Владелец');
    const target = await hub(t, 'old');
    const jpeg = randomBytes(700_000);
    const message = 'Проба\tстрока\n\\.\n\\N\r🚪';
    await source.db.query(`
      INSERT INTO hub_scene_journal_migrations VALUES ('old_scene');
      INSERT INTO hub_meteo_migrations (name) VALUES ('old_hourly');
      INSERT INTO hub_meteo_hourly VALUES ('device','sensor',3600000,1,'boot',1,21.5,1,50,1,'Гостиная');
      INSERT INTO hub_thermostat_points VALUES ('device','floor',7200000,-1.23);
      INSERT INTO hub_heating_intervals VALUES ('device',10,5000,NULL,false,true,ARRAY['зал','котёл']);
      INSERT INTO hub_heating_points VALUES ('device',7200001,25.3,NULL,NULL,NULL,'[{"floor":"зал"}]');
      INSERT INTO hub_power_intervals VALUES ('device','line',1,5000,'Щит','Котёл',true,
        ARRAY['in1','in2','in3'],ARRAY[true,false,NULL],ARRAY[false,true,NULL]);
      INSERT INTO hub_runtime_intervals VALUES ('device','lights','light','Свет',100,5000,true,true);
      INSERT INTO hub_system_metrics VALUES (1735891260000,25.5,50,47.5,1024,2048);
      INSERT INTO hub_telegram_alarms VALUES ('00000000-0000-0000-0000-000000000001','plc','door',
        '2025-01-03T11:00:00+03',NULL,'дверь');
      INSERT INTO hub_alarm_receipts VALUES ('queue/42','2025-01-03T11:00:00.123+03');
      SELECT setval('hub_telegram_alarm_queue_position',9007199254740993,false);
      INSERT INTO hub_telegram_alarm_deliveries (event_id,chat_id,token_hash,next_attempt_at)
        SELECT id,'1234','token-hash',now() FROM hub_telegram_alarms;
      SELECT setval('hub_telegram_alarm_queue_position',9007199254741000,false);
    `);
    await source.db.query(
      `INSERT INTO hub_cloud_notification_outbox VALUES
         (gen_random_uuid(),'hub','installation','example.invalid',now(),$1,true,$2)`,
      [message, jpeg],
    );
    const original = await source.account();
    const summary = await exportDatabase(source.url, source.directory);
    assert.deepEqual(summary, {
      schema: 19,
      historyFrom: '1970-01-01T00:00:00.001Z',
      historyTo: '2025-01-03T08:01:00.000Z',
    });
    assert.ok((await readdir(source.directory)).every((name) => /^[a-z0-9_.-]+$/.test(name)));
    await stageDatabase(target.url, source.directory);
    assert.equal((await target.account()).snapshot().username, 'old');
    await rollbackDatabase(target.url);
    await rollbackDatabase(target.url);
    await assert.rejects(activateDatabase(target.url));
    await stageDatabase(target.url, source.directory);
    await activateDatabase(target.url);
    await activateDatabase(target.url);
    await assert.rejects(stageDatabase(target.url, source.directory));
    const restored = await target.account();
    assert.ok(restored.matches('Владелец', 'backup-password'));
    assert.equal(restored.sessionBinding(), original.sessionBinding());
    const rows = (await target.db.query('SELECT message, jpeg FROM hub_cloud_notification_outbox'))
      .rows;
    assert.deepEqual(rows, [{ message, jpeg }]);
    const position = await target.db.query(
      "SELECT nextval('hub_cloud_notification_position') AS value",
    );
    assert.equal(position.rows[0].value, '2');
    for (const table of [
      'hub_meteo_hourly',
      'hub_meteo_migrations',
      'hub_scene_journal_migrations',
      'hub_thermostat_points',
      'hub_heating_intervals',
      'hub_heating_points',
      'hub_power_intervals',
      'hub_runtime_intervals',
      'hub_system_metrics',
      'hub_telegram_alarm_deliveries',
      'hub_alarm_receipts',
    ])
      assert.deepEqual(
        (await target.db.query(`SELECT * FROM ${table}`)).rows,
        (await source.db.query(`SELECT * FROM ${table}`)).rows,
      );
    const next = async () =>
      (await target.db.query(`SELECT nextval('hub_telegram_alarm_queue_position') AS value`))
        .rows[0].value;
    assert.equal(await next(), '9007199254741000');
    await rollbackDatabase(target.url);
    await rollbackDatabase(target.url);
    assert.equal((await target.account()).snapshot().username, 'old');
    assert.equal(await next(), '1');
    assert.equal((await target.db.query('SELECT * FROM hub_alarm_receipts')).rowCount, 0);
    assert.equal(
      (await target.db.query('SELECT * FROM hub_cloud_notification_outbox')).rowCount,
      0,
    );
    await stageDatabase(target.url, source.directory);
    await activateDatabase(target.url);
    await finishDatabase(target.url);
    await finishDatabase(target.url);
    await rollbackDatabase(target.url);
    assert.equal((await target.account()).snapshot().username, 'Владелец');
    assert.equal(await next(), '9007199254741000');
    await exportDatabase(target.url, target.directory);
  },
);

/** @brief Keep the previous account table in use so only post-commit cleanup fails. */
async function blockedCleanup(t: TestContext) {
  const { directory, db, url, account } = await hub(t, 'original');
  const broker = join(directory, 'broker');
  await mkdir(broker);
  await writeFile(join(broker, 'acl'), 'user hub\n');
  await writeFile(
    join(broker, 'passwords'),
    'hub:$7$20000$' + 'a'.repeat(16) + '$' + 'b'.repeat(86) + '==\n',
  );
  t.mock.method(PlcMqttAccounts.prototype, 'withWriteLock', (work: () => Promise<void>) => work());
  new SceneStore({ directory });
  const config = loadConfig(
    {
      FCPLCN_HUB_DATA_DIR: directory,
      FCPLCN_HUB_DATABASE_URL: url,
      FCPLCN_HUB_MQTT_USERNAME: 'hub',
      FCPLCN_HUB_MQTT_AUTH_DIR: broker,
    },
    [],
  );
  const product = JSON.parse(
    await readFile(new URL('../config/product.json', import.meta.url), 'utf8'),
  );
  const restart = () => new HubBackups(config, product).open();
  const service = await restart();
  const password = 'backup-test-pass';
  const archive = await service.export(password, false, 'localhost');
  // Keep the user's archive outside the service's temporary export folder across restarts.
  const zip = await readFile(archive.file);
  const inspect = (service: HubBackups) => service.inspect(Readable.from([zip]), password);
  const preview = await inspect(service);
  await (await account()).update('destination', 'backup-password');
  await db.query('CREATE VIEW previous_account AS SELECT username FROM hub_accounts');
  const restore = () => service.restore(preview.id, false);
  const release = () => db.query('DROP VIEW previous_account');
  return { service, restore, release, account, db, restart, password, inspect };
}

test(
  'a committed restore survives a cleanup failure, transfer cancellation and restart',
  { skip: !connection },
  async (t) => {
    const { service, restore, release, account, db, restart, password, inspect } =
      await blockedCleanup(t);
    await restore();
    assert.equal((await account()).snapshot().username, 'original');
    assert.deepEqual((await db.query('SELECT * FROM previous_account')).rows, [
      { username: 'destination' },
    ]);
    assert.equal(service.maintenance, false);
    await release();
    await service.export(password, true, 'localhost');
    assert(service.transfer);
    assert.equal((await service.status()).error, undefined);
    await service.resume('cancel');
    const rebooted = await restart();
    const preview = await inspect(rebooted);
    await rebooted.restore(preview.id, false);
  },
);

test(
  'a committed restore keeps control available while database cleanup is blocked',
  { skip: !connection },
  async (t) => {
    const { service, restore, release, account, restart, password, inspect } =
      await blockedCleanup(t);
    await restore();
    assert.equal((await account()).snapshot().username, 'original');
    const rebooted = await restart();
    assert.equal(rebooted.maintenance, false);
    assert.equal((await rebooted.status()).restoredAt, (await service.status()).restoredAt);
    assert.match((await rebooted.status()).error ?? '', /Хаб восстановлен/);
    await rebooted.export(password, false, 'localhost');
    await assert.rejects(rebooted.export(password, true, 'localhost'), { status: 503 });
    await assert.rejects(inspect(rebooted), { status: 503 });
    assert.equal(rebooted.transfer, false);
    await release();
    await inspect(rebooted);
    assert.equal((await rebooted.status()).error, undefined);
    await rebooted.discard();
  },
);

test(
  'an encrypted schema 13 ZIP upgrades during restore without importing the target power history',
  { skip: !connection },
  async (t) => {
    const source = await hub(t, 'original');
    const target = await hub(t, 'destination');
    const root = source.directory;
    const folder = join(root, 'db');
    await mkdir(folder);
    await source.db.query(
      "INSERT INTO hub_heating_points VALUES ('device',1,21,NULL,NULL,NULL,'[]')",
    );
    await exportDatabase(source.url, folder);
    // Recreate each earlier file set by removing only the next migration's additions.
    const manifest = join(folder, 'database.json');
    const saved = JSON.parse(await readFile(manifest, 'utf8'));
    saved.schema = 18;
    saved.layout = saved.layout.filter(
      ({ name }: { name: string }) => name !== 'hub_alarm_receipts',
    );
    delete saved.rows.hub_alarm_receipts;
    await rm(join(folder, 'hub_alarm_receipts.copy'));
    await writeFile(manifest, JSON.stringify(saved));
    await target.db.query("INSERT INTO hub_alarm_receipts VALUES ('destination',now())");
    await stageDatabase(target.url, folder, 18);
    await activateDatabase(target.url);
    assert.equal((await target.db.query('SELECT * FROM hub_alarm_receipts')).rowCount, 0);
    await rollbackDatabase(target.url);
    assert.deepEqual((await target.db.query('SELECT id FROM hub_alarm_receipts')).rows, [
      { id: 'destination' },
    ]);
    saved.schema = 17;
    saved.layout = saved.layout.filter(
      ({ name }: { name: string }) => name !== 'hub_cloud_notification_position',
    );
    const outbox = saved.layout.find(
      ({ name }: { name: string }) => name === 'hub_cloud_notification_outbox',
    );
    assert.equal(outbox.columns.pop(), 'queue_position:bigint');
    await writeFile(manifest, JSON.stringify(saved));
    await stageDatabase(target.url, folder, 17);
    await rollbackDatabase(target.url);
    saved.schema = 16;
    saved.layout = saved.layout.filter(
      ({ name }: { name: string }) => name !== 'hub_system_metrics',
    );
    delete saved.rows.hub_system_metrics;
    await rm(join(folder, 'hub_system_metrics.copy'));
    await writeFile(manifest, JSON.stringify(saved));
    await target.db.query('INSERT INTO hub_system_metrics VALUES (1,NULL,50,80,NULL,NULL)');
    await stageDatabase(target.url, folder, 16);
    await activateDatabase(target.url);
    assert.equal((await target.db.query('SELECT * FROM hub_system_metrics')).rowCount, 0);
    await rollbackDatabase(target.url);
    assert.equal((await target.db.query('SELECT * FROM hub_system_metrics')).rowCount, 1);
    saved.schema = 15;
    saved.layout = saved.layout.filter(
      ({ name }: { name: string }) => name !== 'hub_runtime_intervals',
    );
    delete saved.rows.hub_runtime_intervals;
    await rm(join(folder, 'hub_runtime_intervals.copy'));
    await writeFile(manifest, JSON.stringify(saved));
    await stageDatabase(target.url, folder, 15);
    await rollbackDatabase(target.url);
    saved.schema = 14;
    assert.equal(outbox.columns.pop(), 'metadata:jsonb');
    await writeFile(manifest, JSON.stringify(saved));
    await stageDatabase(target.url, folder, 14);
    await rollbackDatabase(target.url);
    saved.schema = 13;
    saved.layout = saved.layout.filter(
      ({ name }: { name: string }) => name !== 'hub_power_intervals',
    );
    delete saved.rows.hub_power_intervals;
    await writeFile(manifest, JSON.stringify(saved));
    await rm(join(folder, 'hub_power_intervals.copy'));
    await assert.rejects(stageDatabase(target.url, folder, 14));
    await assert.rejects(stageDatabase(target.url, folder, 12));

    const broker = join(root, 'broker');
    await mkdir(broker);
    await writeFile(join(broker, 'username'), 'hub');
    await writeFile(join(broker, 'acl'), 'user hub\n');
    await writeFile(
      join(broker, 'passwords'),
      'hub:$7$20000$' + 'a'.repeat(16) + '$' + 'b'.repeat(86) + '==\n',
    );
    new SceneStore({ directory: join(root, 'app') });
    const paths = [
      'app/scenes.json',
      'broker/username',
      'broker/acl',
      'broker/passwords',
      ...(await readdir(folder)).map((file) => 'db/' + file),
    ];
    const product = { id: 'fcplcn', name: 'FCPLCn', fullName: 'Future City PLC Next' };
    const password = 'backup-test-pass';
    const file = join(root, 'legacy.zip');
    await pack(
      file,
      root,
      paths,
      {
        schema: 13,
        version: '0.1.0',
        createdAt: new Date().toISOString(),
        mqttHost: 'localhost',
        mqttPort: 1883,
        recordingsPath: '/video',
      },
      product,
      'mqtt',
      password,
    );

    await target.db
      .query(`INSERT INTO hub_power_intervals VALUES ('old','line',1,2,'Old','Main',true,
      ARRAY['in1'], ARRAY[true], ARRAY[false])`);
    const config = loadConfig(
      {
        FCPLCN_HUB_DATA_DIR: target.directory,
        FCPLCN_HUB_DATABASE_URL: target.url,
        FCPLCN_HUB_MQTT_USERNAME: 'hub',
        FCPLCN_HUB_MQTT_AUTH_DIR: broker,
      },
      [],
    );
    // The test uses an isolated offline broker folder, including on hosts without flock.
    t.mock.method(PlcMqttAccounts.prototype, 'withWriteLock', (work: () => Promise<void>) =>
      work(),
    );
    const service = await new HubBackups(config, product).open();
    const preview = await service.inspect(createReadStream(file), password);
    assert.equal((await target.account()).snapshot().username, 'destination');
    await service.restore(preview.id, false);
    assert.equal((await target.account()).snapshot().username, 'original');
    assert.equal((await target.db.query('SELECT * FROM hub_power_intervals')).rowCount, 0);
    assert.equal((await target.db.query('SELECT * FROM hub_system_metrics')).rowCount, 0);
    assert.equal((await target.db.query('SELECT * FROM hub_heating_points')).rowCount, 1);
    assert.equal((await target.db.query('SELECT * FROM hub_alarm_receipts')).rowCount, 0);
  },
);

test(
  'an interrupted schema 13 swap rolls back and schema 13, 16 or 18 trials can still activate',
  { skip: !connection },
  async (t) => {
    const source = await hub(t, 'original');
    const target = await hub(t, 'destination');
    const { db, url } = target;
    const { rows } = await db.query('SELECT current_schema()::regnamespace::oid AS oid');
    const previous = 'fcplcn_previous_' + rows[0].oid;
    const staging = 'fcplcn_stage_' + rows[0].oid;
    const username = async () => (await target.account()).snapshot().username;
    await exportDatabase(source.url, source.directory);
    await stageDatabase(url, source.directory);

    // Missing power data in a current trial is corruption, not an earlier schema.
    await db.query(`DROP TABLE ${staging}.hub_power_intervals`);
    await assert.rejects(activateDatabase(url), /Состав таблиц/);
    assert.equal(await username(), 'destination');
    await stageDatabase(url, source.directory);
    await activateDatabase(url);
    await db.query(`DROP TABLE ${previous}.hub_power_intervals`);
    await assert.rejects(rollbackDatabase(url), /Состав таблиц/);
    assert.equal(await username(), 'original');

    // Reproduce a v13 swap that committed before the hub could finish recovery.
    await db.query(`
      COMMENT ON SCHEMA ${previous} IS 'FCPLCn hub database transfer';
      DROP TABLE ${previous}.hub_alarm_receipts, hub_alarm_receipts;
      ALTER TABLE ${previous}.hub_cloud_notification_outbox DROP COLUMN queue_position;
      ALTER TABLE hub_cloud_notification_outbox DROP COLUMN queue_position;
      DROP TABLE ${previous}.hub_system_metrics;
      DROP TABLE hub_system_metrics;
      DROP TABLE ${previous}.hub_runtime_intervals;
      DROP TABLE hub_runtime_intervals;
      DROP TABLE hub_power_intervals;
      ALTER TABLE ${previous}.hub_heating_points RENAME TO missing_heating_points;
    `);
    await assert.rejects(rollbackDatabase(url), /Состав таблиц/);
    assert.equal(await username(), 'original');
    await db.query(`ALTER TABLE ${previous}.missing_heating_points RENAME TO hub_heating_points`);
    await rollbackDatabase(url);
    await rollbackDatabase(url);
    assert.equal(await username(), 'destination');
    assert.equal((await db.query('SELECT * FROM hub_power_intervals')).rowCount, 0);

    // A trial left before the swap may instead be continued after a live migration.
    for (const suffix of ['', ' v16', ' v18']) {
      await stageDatabase(url, source.directory);
      await db.query(`
        COMMENT ON SCHEMA ${staging} IS 'FCPLCn hub database transfer${suffix}';
        DROP TABLE ${staging}.hub_alarm_receipts;
      `);
      if (suffix !== ' v18')
        await db.query(`
          ALTER TABLE ${staging}.hub_cloud_notification_outbox DROP COLUMN queue_position;
          DROP TABLE ${staging}.hub_system_metrics;
        `);
      if (!suffix)
        await db.query(
          `DROP TABLE ${staging}.hub_runtime_intervals, ${staging}.hub_power_intervals`,
        );
      await activateDatabase(url);
      await activateDatabase(url);
      assert.equal(await username(), 'original');
      await rollbackDatabase(url);
      assert.equal(await username(), 'destination');
    }
  },
);

test(
  'invalid snapshots leave the live hub untouched and no stale trial can be activated',
  { skip: !connection },
  async (t) => {
    const { url, db, account, directory } = await hub(t, 'owner');
    const admin = join(directory, 'hub_accounts.copy');
    const manifest = join(directory, 'database.json');
    const receipts = join(directory, 'hub_alarm_receipts.copy');
    await db.query("INSERT INTO hub_alarm_receipts VALUES ('pending',now())");
    assert.deepEqual(await exportDatabase(url, directory), { schema: 19 });
    const saved = JSON.parse(await readFile(manifest, 'utf8'));
    const credentials = await readFile(admin, 'utf8');
    const confirmed = await readFile(receipts, 'utf8');
    await writeFile(receipts, '');
    await assert.rejects(
      stageDatabase(url, directory),
      /Неполные данные таблицы hub_alarm_receipts/,
    );
    await assert.rejects(activateDatabase(url));
    assert.deepEqual((await db.query('SELECT id FROM hub_alarm_receipts')).rows, [
      { id: 'pending' },
    ]);
    await writeFile(receipts, confirmed);
    await stageDatabase(url, directory);
    await writeFile(manifest, JSON.stringify({ ...saved, schema: 9999 }));
    await assert.rejects(stageDatabase(url, directory));
    await assert.rejects(activateDatabase(url));
    await writeFile(manifest, JSON.stringify({ ...saved, layout: [] }));
    await assert.rejects(stageDatabase(url, directory));
    await writeFile(manifest, JSON.stringify(saved));
    for (const line of ['', credentials.replace('owner', 'invalid login'), 'SECRET\tbad\trow\n']) {
      await writeFile(admin, line);
      await assert.rejects(
        stageDatabase(url, directory),
        (e: Error) => !e.message.includes('SECRET'),
      );
      await assert.rejects(activateDatabase(url));
    }
    await writeFile(admin, credentials);
    await writeFile(join(directory, 'unexpected.sql'), 'DROP TABLE hub_accounts');
    await assert.rejects(stageDatabase(url, directory));
    assert.equal((await account()).snapshot().username, 'owner');
    await db.query('CREATE TABLE hub_future (name text)');
    await assert.rejects(exportDatabase(url, directory), /Состав таблиц/);
  },
);
