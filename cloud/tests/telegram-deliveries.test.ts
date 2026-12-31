/**
 * @file telegram-deliveries.test.ts
 * @brief Durable cloud Telegram grants, retries and cutover deduplication in PostgreSQL.
 */
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import test, { type TestContext } from 'node:test';
import { cloudAccessLock, CloudDatabase } from '../server/db.js';
import { digest } from '../server/totp.js';
import { CloudNotifications } from '../server/storage/notifications.js';
import { hubLinkEvidence } from '../server/hub-links.js';
import { pruneCloudHistory } from '../server/storage/history.js';
import { MAX_ALARM_PHOTOS } from '../../hub/shared/history-retention.js';
import {
  cancelRevokedCloudTelegramAlerts,
  CloudTelegramAlarmStore,
  importTelegramDeliveries,
} from '../server/storage/telegram-alerts.js';

const databaseUrl = process.env.FCPLCN_CLOUD_TEST_DATABASE_URL;
const options = { skip: !databaseUrl };

/** @brief Create an isolated Telegram delivery store. */
async function fixture(t: TestContext) {
  assert.ok(databaseUrl);
  const schema = 'telegram_deliveries_' + randomBytes(8).toString('hex');
  const admin = new CloudDatabase(databaseUrl);
  const db = new CloudDatabase(databaseUrl, { schema });
  t.after(async () => {
    await db.close();
    await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await admin.close();
  });
  await admin.query(`CREATE SCHEMA "${schema}"`);
  await db.migrate();
  const ingress = new CloudNotifications(db);
  async function home(chatIds: string[]) {
    const homeId = randomUUID(),
      hubId = randomUUID(),
      installationId = randomUUID();
    const secret = randomBytes(32).toString('hex'),
      tokenHash = digest(randomUUID());
    await db.query(`INSERT INTO cloud_homes (id,name) VALUES ($1,'Дом')`, [homeId]);
    await db.query(
      `INSERT INTO cloud_hubs (id,home_id,name,installation_id,broker_secret_hash) VALUES ($1,$2,'Хаб',$3,$4)`,
      [hubId, homeId, installationId, digest(secret)],
    );
    const state = (grants: string[]) => ({
      config: { enabled: true, chats: grants.map((chatId) => ({ chatId })) },
      cursor: { tokenHash },
    });
    await db.query(
      `INSERT INTO cloud_telegram_settings (home_id,state,change_id) VALUES ($1,$2,$3)`,
      [homeId, state(chatIds), randomUUID()],
    );
    const store = new CloudTelegramAlarmStore(db, homeId);
    return {
      homeId,
      hubId,
      tokenHash,
      store,
      state,
      receive: (events: unknown[]) =>
        ingress.receive({ hubId, installationId, events }, `Bearer ${secret}`),
      claim: (grants = chatIds, at = Date.now() + 100) =>
        store.claim({ tokenHash, chatIds: grants }, at),
    };
  }
  return { db, home, ingress };
}

/** @brief Build a sample alarm event for the delivery queue. */
const event = (message: string) => ({ id: randomUUID(), at: new Date().toISOString(), message });

test(
  'only confirmed, active and previously seen hub links produce one outage and one recovery',
  options,
  async (t) => {
    const { db, home, ingress } = await fixture(t);
    const { hubId, homeId } = await home([]);
    const user = randomUUID();
    await db.query(
      "INSERT INTO cloud_users (id,username,name,password_hash) VALUES ($1,'operator','Участник','test')",
      [user],
    );
    await db.query(
      "INSERT INTO cloud_members (home_id,user_id,role,security_control) VALUES ($1,$2,'operator',false)",
      [homeId, user],
    );
    const empty = new Set();
    const absent = () => ({ recent: [], stable: [] });
    const sample = (now: number, at: number, onlineSince: number | null) => () =>
      hubLinkEvidence(new Map([[hubId, { at, onlineSince }]]), now, () => now - at <= 15_000);
    assert.deepEqual(await ingress.hubConnections(absent), empty);
    await db.query("UPDATE cloud_hubs SET last_seen_at=now()-interval '35 seconds' WHERE id=$1", [
      hubId,
    ]);
    assert.deepEqual(await ingress.hubConnections(absent), empty);
    await db.query("UPDATE cloud_hubs SET last_seen_at=now()-interval '2 minutes' WHERE id=$1", [
      hubId,
    ]);
    // A delayed database write and a brief disconnect must not produce either notification.
    assert.deepEqual(await ingress.hubConnections(sample(0, 0, 0)), empty);
    assert.deepEqual(await ingress.hubConnections(sample(40_000, 0, null)), empty);
    assert.deepEqual(await ingress.hubConnections(sample(45_000, 42_000, 42_000)), empty);
    assert.deepEqual(await ingress.hubConnections(sample(85_000, 42_000, null)), empty);
    assert.deepEqual(await ingress.hubConnections(sample(90_000, 42_000, null)), new Set([user]));
    const restarted = new CloudNotifications(db);
    assert.deepEqual(await restarted.hubConnections(absent), empty);
    assert.deepEqual(await restarted.hubConnections(sample(0, 0, 0)), empty);
    assert.deepEqual(await restarted.hubConnections(sample(10_000, 0, 0)), empty);
    assert.deepEqual(await restarted.hubConnections(sample(50_000, 0, 0)), empty);
    assert.deepEqual(await restarted.hubConnections(sample(60_000, 58_000, 50_000)), empty);
    const restored = sample(65_000, 64_000, 50_000);
    assert.deepEqual(await restarted.hubConnections(restored), new Set([user]));
    assert.deepEqual(await restarted.hubConnections(restored), empty);
    await db.query('UPDATE cloud_hubs SET revoked_at=now() WHERE id=$1', [hubId]);
    assert.deepEqual(await ingress.hubConnections(absent), empty);
    const { notifications } = await ingress.list(user);
    assert.deepEqual(
      notifications.map(({ kind, recovered }) => [kind, recovered]),
      [
        ['offline', true],
        ['offline', false],
      ],
    );
  },
);

test(
  'maintenance frees only expired credentials, retired hub identities and excess photo payloads',
  options,
  async (t) => {
    const { db, home } = await fixture(t);
    const a = await home(['201']);
    const user = randomUUID();
    await db.query(
      "INSERT INTO cloud_users (id,username,name,password_hash) VALUES ($1,'owner','Владелец','test')",
      [user],
    );
    await db.query(
      `INSERT INTO cloud_hubs(id,home_id,name,installation_id,broker_state,revoked_at)
       VALUES (gen_random_uuid(), $1, 'clean', 'clean', 'revoked', now()-interval '8 days'),
              (gen_random_uuid(), $1, 'pending', 'pending', 'revoking', now()-interval '8 days'),
              (gen_random_uuid(), $1, 'recent', 'recent', 'revoked', now()-interval '1 day')`,
      [a.homeId],
    );
    await db.query(
      `INSERT INTO cloud_sessions(token_hash,user_id,csrf_token,expires_at)
      VALUES ('expired',$1,'a',now()-interval '1 day'),('valid',$1,'b',now()+interval '1 year')`,
      [user],
    );
    await db.query(
      `INSERT INTO cloud_pair_codes(code_hash,home_id,created_by,expires_at)
      VALUES ('expired',$1,$2,now()-interval '1 day'),('valid',$1,$2,now()+interval '1 minute')`,
      [a.homeId, user],
    );
    await db.query(
      `INSERT INTO cloud_invites(token_hash,home_id,created_by,role,security_control,expires_at)
      VALUES ('expired',$1,$2,'viewer',false,now()-interval '1 day'),('valid',$1,$2,'viewer',false,now()+interval '1 day')`,
      [a.homeId, user],
    );
    await db.query(
      `INSERT INTO cloud_notifications(home_id,hub_id,event_id,observed_at,received_at,message,jpeg)
       SELECT $1,$2,gen_random_uuid(),now(),now()-interval '1 day','previous',decode('ffd8ffd9','hex')
       FROM generate_series(1,$3::int)`,
      [a.homeId, a.hubId, MAX_ALARM_PHOTOS],
    );
    await a.receive([
      {
        ...event('new'),
        telegram: true,
        jpeg: Buffer.from('ffd8ffd9ffd9', 'hex').toString('base64'),
      },
    ]);
    const checkImages = async () => {
      const records = (await db.query('SELECT message,jpeg FROM cloud_notifications')).rows;
      assert.equal(records.length, MAX_ALARM_PHOTOS + 1);
      assert.equal(records.filter(({ jpeg }) => jpeg).length, MAX_ALARM_PHOTOS);
      assert.ok(records.find(({ message }) => message === 'new')?.jpeg);
    };
    await checkImages();
    await db.transaction(pruneCloudHistory);
    await checkImages();
    for (const [table, column] of [
      ['cloud_sessions', 'token_hash'],
      ['cloud_pair_codes', 'code_hash'],
      ['cloud_invites', 'token_hash'],
    ])
      assert.deepEqual((await db.query(`SELECT ${column} AS token FROM ${table}`)).rows, [
        { token: 'valid' },
      ]);
    assert.deepEqual(
      (await db.query('SELECT broker_state FROM cloud_hubs ORDER BY broker_state')).rows.map(
        ({ broker_state }) => broker_state,
      ),
      ['active', 'revoked', 'revoking'],
    );
  },
);

test(
  'expired hub events never block or reach Telegram, including after legacy import',
  options,
  async (t) => {
    const { db, home, ingress } = await fixture(t);
    const a = await home(['201']);
    const user = randomUUID();
    await db.query(
      "INSERT INTO cloud_users (id,username,name,password_hash) VALUES ($1,'owner','Владелец','test')",
      [user],
    );
    await db.query("INSERT INTO cloud_members (home_id,user_id,role) VALUES ($1,$2,'owner')", [
      a.homeId,
      user,
    ]);
    const expired = new Date(Date.now() - 8 * 86400_000).toISOString();
    const delayed = { ...event('Задержано'), at: expired, telegram: true };
    await a.receive([delayed]);
    await db.query('INSERT INTO cloud_telegram_imports (home_id,hub_id) VALUES ($1,$2)', [
      a.homeId,
      a.hubId,
    ]);
    await db.transaction((sql) =>
      importTelegramDeliveries(sql, a, {
        tokenHash: a.tokenHash,
        deliveries: [{ eventId: randomUUID(), chatId: '201', at: expired, message: 'Архив' }],
      }),
    );
    assert.equal((await db.query('SELECT id FROM cloud_notifications')).rowCount, 0);

    const events = ['Старая тревога', 'Давно получено', 'Новая тревога'].map((message) => ({
      ...event(message),
      telegram: true,
    }));
    await a.receive(events);
    await db.query('UPDATE cloud_notifications SET observed_at=$1 WHERE event_id=$2', [
      expired,
      events[0].id,
    ]);
    await db.query('UPDATE cloud_notifications SET received_at=$1 WHERE event_id=$2', [
      expired,
      events[1].id,
    ]);
    assert.equal((await ingress.list(user)).unread, 1);
    await ingress.markRead(user, {});
    assert.equal(
      (await db.query('SELECT 1 FROM cloud_notification_receipts WHERE read_at IS NULL')).rowCount,
      2,
    );
    const claimed = await a.claim();
    assert.equal(claimed.length, 1);
    assert.ok(claimed[0].message.includes(events[2].message));
    await db.transaction(pruneCloudHistory);
    for (const table of [
      'cloud_notifications',
      'cloud_notification_receipts',
      'cloud_telegram_deliveries',
    ]) {
      assert.equal((await db.query(`SELECT 1 FROM ${table}`)).rowCount, 1);
    }
  },
);

test(
  'only opted-in alarms enter Telegram and retries are scoped and ordered for each chat',
  options,
  async (t) => {
    const { db, home } = await fixture(t);
    const a = await home(['100', '101']),
      b = await home(['100']);
    const old = event('Доставлялось старым ботом');
    const image = Buffer.from([0xff, 0xd8, 0xff, 0xd9, 0xff, 0xd9]);
    const outage = {
      ...event('Пропало <питание>'),
      telegram: true,
      jpeg: image.toString('base64'),
    };
    const recovery = { ...event('Питание восстановлено'), telegram: true };
    await a.receive([old, outage, recovery]);
    await a.receive([old, outage, recovery]);
    assert.deepEqual(await b.claim(), []);
    const now = Date.now() + 100;
    const first = await a.claim(['100', '101'], now);
    assert.deepEqual(first.map(({ chatId }) => chatId).sort(), ['100', '101']);
    assert.ok(first.every(({ message }) => message.includes('&lt;питание&gt;')));
    assert.ok(first.every(({ jpeg }) => jpeg?.equals(image)));
    assert.deepEqual(await a.claim(['100', '101'], now), []);
    await Promise.all(
      first.map((delivery) =>
        a.store.finish(delivery, delivery.chatId === '100' ? now + 1000 : 'delivered', now),
      ),
    );
    const next = await a.claim(['100', '101'], now);
    assert.equal(next.length, 1);
    assert.equal(next[0].chatId, '101');
    assert.match(next[0].message, /восстановлено/);
    assert.equal(next[0].jpeg, undefined);
    const retry = await a.claim(['100'], now + 1000);
    assert.equal(retry.length, 1);
    assert.deepEqual(retry[0].jpeg, image);
    await db.transaction(async (sql) => {
      await sql.query('UPDATE cloud_telegram_settings SET state=$2 WHERE home_id=$1', [
        a.homeId,
        a.state(['101']),
      ]);
      await cancelRevokedCloudTelegramAlerts(sql, a.homeId, {
        tokenHash: a.tokenHash,
        chatIds: ['101'],
      });
    });
    assert.deepEqual(await a.claim(['100'], now + 2000), []);
    const recorded = (
      await db.query(
        'SELECT state FROM cloud_telegram_deliveries WHERE home_id=$1 AND chat_id=$2',
        [a.homeId, '100'],
      )
    ).rows;
    assert.deepEqual(
      recorded.map(({ state }) => state),
      ['canceled', 'canceled'],
    );
  },
);

test(
  'cutover imports only named pending recipients and retries remain idempotent',
  options,
  async (t) => {
    const { db, home, ingress } = await fixture(t);
    const a = await home(['200', '201']);
    const owner = randomUUID();
    await db.query(
      `INSERT INTO cloud_users (id,username,name,password_hash) VALUES ($1,'owner','Владелец','test')`,
      [owner],
    );
    await db.query(`INSERT INTO cloud_members (home_id,user_id,role) VALUES ($1,$2,'owner')`, [
      a.homeId,
      owner,
    ]);
    const old = event('Пришло до переноса');
    const waiting = event('Ожидало отправки на хабе');
    await a.receive([old]);
    const input = {
      tokenHash: a.tokenHash,
      deliveries: [old, waiting].map(({ id, at, message }) => ({
        eventId: id,
        chatId: '201',
        at,
        message,
      })),
    };
    const context = { homeId: a.homeId, hubId: a.hubId };
    const move = () =>
      db.transaction(async (sql) => {
        await sql.query('SELECT pg_advisory_xact_lock_shared($1)', [cloudAccessLock]);
        await importTelegramDeliveries(sql, context, input);
      });
    await assert.rejects(move(), { statusCode: 409 });
    await db.query('INSERT INTO cloud_telegram_imports (home_id,hub_id) VALUES ($1,$2)', [
      a.homeId,
      a.hubId,
    ]);
    await move();
    await move();
    await a.receive([old, waiting]); // Legacy outbox resumes after the Telegram settings cutover.
    const inbox = await ingress.list(owner);
    assert.equal(inbox.unread, 2);
    assert.deepEqual(
      inbox.notifications.map(({ message }) => message).sort(),
      [old.message, waiting.message].sort(),
    );
    for (const { message } of [old, waiting]) {
      const moved = await a.claim();
      assert.equal(moved.length, 1);
      assert.equal(moved[0].chatId, '201');
      assert.ok(moved[0].message.includes(message));
      await a.store.finish(moved[0], 'delivered', Date.now());
    }
    await move();
    assert.deepEqual(await a.claim(), []);
  },
);
