/** @file Durable cloud Telegram grants, retries and cutover deduplication in PostgreSQL. */
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import test, { type TestContext } from 'node:test';
import { cloudAccessLock, CloudDatabase } from '../server/db.js';
import { digest } from '../server/totp.js';
import { CloudNotifications } from '../server/storage/notifications.js';
import {
  cancelRevokedCloudTelegramAlerts,
  CloudTelegramAlarmStore,
  importTelegramDeliveries,
} from '../server/storage/telegram-alerts.js';

const databaseUrl = process.env.FCPLCN_CLOUD_TEST_DATABASE_URL;
const options = { skip: !databaseUrl };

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

const event = (message: string) => ({ id: randomUUID(), at: new Date().toISOString(), message });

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
