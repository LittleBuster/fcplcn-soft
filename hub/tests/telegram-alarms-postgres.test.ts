/** @file Exercise the durable alert journal and real scheduling with an isolated Bot API transport. */
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { HubAlarmPublisher } from '../server/cloud/alarm-publisher.js';
import { HubDatabase } from '../server/database.js';
import { TelegramBot, type TelegramActions } from '../server/telegram/bot.js';
import { alarmTokenHash, DemoTelegramAlarmStore } from '../server/telegram/alerts.js';
import type { TelegramReply, TelegramTransport } from '../server/telegram/client.js';
import { PostgresTelegramAlarmStore } from '../server/telegram/postgres-alerts.js';
import { PostgresTelegramStore } from '../server/telegram/postgres-store.js';
import { HISTORY_PRUNE_INTERVAL_MS, HISTORY_WINDOW_MS } from '../shared/history-retention.js';

const databaseUrl = process.env.FCPLCN_HUB_TEST_DATABASE_URL;
const actions: TelegramActions = {
  snapshot: () => ({ broker: { connected: false, error: null }, devices: [], commands: [] }),
  scenes: () => ({ definitions: [], activeRun: null, runs: [] }),
  command() {
    throw new Error('No PLC commands during alarm delivery');
  },
  runScene() {
    throw new Error('No scene runs during alarm delivery');
  },
};

/** @brief Wait for a test condition within a bounded interval. */
async function until(predicate: () => boolean | Promise<boolean>) {
  const end = Date.now() + 7000;
  while (!(await predicate())) {
    if (Date.now() >= end) throw new Error('Telegram alarm test timed out');
    await delay(25);
  }
}

test(
  'alarm cleanup expires old deliveries and resolved events but preserves incident identity',
  {
    skip: !databaseUrl,
  },
  async (t) => {
    if (!databaseUrl) return;
    const now = Date.now();
    t.mock.timers.enable({ apis: ['Date', 'setInterval'], now });
    const directory = await mkdtemp(join(tmpdir(), 'fcplcn-alarms-expiry-'));
    const schema = 'telegram_alarm_test_' + randomBytes(8).toString('hex');
    const admin = new HubDatabase(databaseUrl);
    const database = new HubDatabase(databaseUrl, { schema });
    let publisher: HubAlarmPublisher | undefined;
    const source = 'fcplcn-garage/power';
    const active = { key: 'main/L1', message: 'Нет фазы L1' };
    const old = { key: 'main/L2', message: 'Нет фазы L2' };
    const recent = { key: 'main/L3', message: 'Нет фазы L3' };
    const audience = { tokenHash: '', chatIds: [] };
    const alarms = new PostgresTelegramAlarmStore(database, false);
    const keys = async () =>
      (
        await database.query('SELECT alarm_key FROM hub_telegram_alarms ORDER BY alarm_key')
      ).rows.map(({ alarm_key }) => alarm_key);
    const deliveries = async () =>
      (await database.query('SELECT event_id FROM hub_telegram_alarm_deliveries')).rowCount;
    try {
      await admin.query(`CREATE SCHEMA "${schema}"`);
      publisher = await HubAlarmPublisher.open(database, directory, () => undefined);
      const cutoff = now - HISTORY_WINDOW_MS;
      await alarms.observe(source, [active, old], audience, cutoff - 2);
      await alarms.observe(source, [active], audience, cutoff - 1);
      await alarms.observe(source, [active, recent], audience, cutoff + 1);
      await alarms.observe(source, [active], audience, cutoff + 2);
      await database.query(
        `INSERT INTO hub_telegram_alarm_deliveries(event_id, chat_id, token_hash, next_attempt_at)
         SELECT id, '42', 'test', observed_at FROM hub_telegram_alarms`,
      );
      await publisher.stop();
      publisher = await HubAlarmPublisher.open(database, directory, () => undefined);
      assert.deepEqual(await keys(), [active.key, recent.key]);
      assert.equal(await deliveries(), 1);
      publisher.start();
      t.mock.timers.tick(HISTORY_PRUNE_INTERVAL_MS);
      await publisher.stop();
      assert.deepEqual(await keys(), [active.key]);
      assert.equal(await deliveries(), 0);
      await alarms.observe(source, [active], audience, Date.now());
      const { rows } = await database.query('SELECT observed_at, message FROM hub_telegram_alarms');
      assert.equal(rows[0].message, '');
      assert.deepEqual(
        rows.map(({ observed_at }) => observed_at.getTime()),
        [cutoff - 2],
      );
    } finally {
      await publisher?.stop();
      await database.close();
      await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      await admin.close();
      await rm(directory, { recursive: true, force: true });
    }
  },
);

test('the demo queue keeps recovery behind a retry without delaying another chat', async () => {
  const alarms = new DemoTelegramAlarmStore();
  const audience = { tokenHash: 'test', chatIds: ['42', '43'] };
  const source = 'fcplcn-garage/power';
  const loss = { key: 'L1', message: 'Питание пропало' };
  const recovery = { ...loss, message: 'Питание восстановлено' };
  await alarms.observe(source, [loss], audience, 1000);
  await alarms.observe(source, [], audience, 1000, [], [recovery]);

  const first = await alarms.claim(audience, 1000);
  assert.deepEqual(
    first.map(({ chatId, message }) => [chatId, message]),
    [
      ['42', loss.message],
      ['43', loss.message],
    ],
  );
  await alarms.finish(first[0], 2000);
  await alarms.finish(first[1], 'delivered');

  const ready = await alarms.claim(audience, 1001);
  assert.deepEqual(
    ready.map(({ chatId, message }) => [chatId, message]),
    [['43', recovery.message]],
  );
  await alarms.finish(ready[0], 'delivered');
  const retry = await alarms.claim(audience, 2000);
  assert.deepEqual(
    retry.map(({ chatId, message }) => [chatId, message]),
    [['42', loss.message]],
  );
  await alarms.finish(retry[0], 'delivered');
  assert.deepEqual(
    (await alarms.claim(audience, 2001)).map(({ chatId, message }) => [chatId, message]),
    [['42', recovery.message]],
  );
});

test(
  'PostgreSQL keeps alarm order across migration, equal timestamps and a chat retry',
  { skip: !databaseUrl },
  async () => {
    if (!databaseUrl) return;
    const directory = await mkdtemp(join(tmpdir(), 'fcplcn-telegram-order-'));
    const schema = 'telegram_alarm_test_' + randomBytes(8).toString('hex');
    const admin = new HubDatabase(databaseUrl);
    const database = new HubDatabase(databaseUrl, { schema });
    const reopened = new HubDatabase(databaseUrl, { schema });
    const token = '123456:alarm-test-abcdefghijklmnop';
    const audience = { tokenHash: alarmTokenHash(token), chatIds: ['42', '43'] };
    const source = 'fcplcn-garage/power';
    const now = 1765000000000;
    const describe = ({ chatId, message }: { chatId: string; message: string }) => [
      chatId,
      message,
    ];
    try {
      await admin.query(`CREATE SCHEMA "${schema}"`);
      await database.query(
        await readFile(
          new URL('../server/migrations/007_telegram_alarms.sql', import.meta.url),
          'utf8',
        ),
      );
      // UUID order used to put the recovery ahead of the outage at the same timestamp.
      await database.query(
        `INSERT INTO hub_telegram_alarms (id, source, alarm_key, observed_at, resolved_at, message)
         VALUES ('00000000-0000-4000-8000-000000000002', $1, 'L1', $2, $2, 'Отключение'),
                ('00000000-0000-4000-8000-000000000001', $1, 'recovered/L1', $2, $2, 'Восстановление');
        `,
        [source, new Date(now)],
      );
      await database.query(
        `INSERT INTO hub_telegram_alarm_deliveries (event_id, chat_id, token_hash, next_attempt_at)
         SELECT id, recipient, $1, observed_at FROM hub_telegram_alarms
          CROSS JOIN unnest($2::text[]) AS recipient`,
        [audience.tokenHash, audience.chatIds],
      );
      const store = await PostgresTelegramStore.open(database, directory);
      await store.update({
        baseRevision: 1,
        enabled: true,
        token,
        chats: [
          { chatId: '42', name: 'Дом' },
          { chatId: '43', name: 'Гараж' },
        ],
      });
      const alarms = new PostgresTelegramAlarmStore(database);
      const afterRestart = new PostgresTelegramAlarmStore(reopened);
      const loss = { key: 'L1', message: 'Новое отключение' };
      const recovery = { ...loss, message: 'Новое восстановление' };
      const anotherLoss = { key: 'L2', message: 'Отключилась фаза L2' };
      await alarms.observe(source, [loss, anotherLoss], audience, now);
      await alarms.observe(source, [], audience, now, [], [recovery]);

      const firstClaims = await Promise.all([
        alarms.claim(audience, now),
        afterRestart.claim(audience, now),
      ]);
      const first = firstClaims.flat().sort((a, b) => a.chatId.localeCompare(b.chatId));
      assert.deepEqual(first.map(describe), [
        ['42', 'Отключение'],
        ['43', 'Отключение'],
      ]);
      await alarms.finish(first[0], now + 30_000, now);
      await alarms.finish(first[1], 'delivered', now);

      for (const message of [
        'Восстановление',
        loss.message,
        anotherLoss.message,
        recovery.message,
      ]) {
        const ready = await afterRestart.claim(audience, now + 1000);
        assert.deepEqual(ready.map(describe), [['43', message]]);
        await afterRestart.finish(ready[0], 'delivered', now + 1000);
      }
      assert.deepEqual(await alarms.claim(audience, now + 1000), []);
      const retry = await afterRestart.claim(audience, now + 30_000);
      assert.deepEqual(retry.map(describe), [['42', 'Отключение']]);
      await afterRestart.finish(retry[0], 'delivered', now + 30_000);
      const next = await alarms.claim(audience, now + 30_000);
      assert.deepEqual(next.map(describe), [['42', 'Восстановление']]);
    } finally {
      await reopened.close();
      await database.close();
      await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      await admin.close();
      await rm(directory, { recursive: true, force: true });
    }
  },
);

test(
  'PostgreSQL queues a combined power alert once and keeps each phase incident independent',
  { skip: !databaseUrl },
  async () => {
    if (!databaseUrl) return;
    const directory = await mkdtemp(join(tmpdir(), 'fcplcn-telegram-power-'));
    const schema = 'telegram_alarm_test_' + randomBytes(8).toString('hex');
    const admin = new HubDatabase(databaseUrl);
    const database = new HubDatabase(databaseUrl, { schema });
    const token = '123456:alarm-test-abcdefghijklmnop';
    const source = 'fcplcn-garage/power';
    try {
      await admin.query(`CREATE SCHEMA "${schema}"`);
      const store = await PostgresTelegramStore.open(database, directory);
      await store.update({
        baseRevision: 1,
        enabled: true,
        token,
        chats: [{ chatId: '42', name: 'Дом' }],
      });
      const alarms = new PostgresTelegramAlarmStore(database);
      const audience = { tokenHash: alarmTokenHash(token), chatIds: ['42'] };
      const group = { key: 'main', size: 3, message: 'Отключились все три фазы' };
      const all = [1, 2, 3].map((phase) => ({
        key: `main/L${phase}`,
        message: `Пропала L${phase}`,
        group,
      }));
      const remaining = [all[0], all[2]];
      const now = Date.now();
      await alarms.observe(source, all, audience, now);
      await alarms.observe(source, remaining, audience, now + 1, ['main/L2']);
      await alarms.observe(source, all, audience, now + 2);
      const deliveries = async () =>
        (
          await database.query<{ message: string }>(
            `SELECT alarm.message FROM hub_telegram_alarm_deliveries delivery
           JOIN hub_telegram_alarms alarm ON delivery.event_id = alarm.id
           ORDER BY alarm.observed_at`,
          )
        ).rows.map(({ message }) => message);
      assert.deepEqual(await deliveries(), [group.message]);
      await alarms.observe(source, remaining, audience, now + 3);
      await alarms.observe(source, all, audience, now + 4);
      assert.deepEqual(await deliveries(), [group.message, 'Пропала L2']);
    } finally {
      await database.close();
      await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      await admin.close();
      await rm(directory, { recursive: true, force: true });
    }
  },
);

test(
  'PostgreSQL journals verified power recovery once across stores and keeps disabled phases silent',
  { skip: !databaseUrl },
  async () => {
    if (!databaseUrl) return;
    const directory = await mkdtemp(join(tmpdir(), 'fcplcn-telegram-power-recovery-'));
    const schema = 'telegram_alarm_test_' + randomBytes(8).toString('hex');
    const admin = new HubDatabase(databaseUrl);
    const database = new HubDatabase(databaseUrl, { schema });
    const reopened = new HubDatabase(databaseUrl, { schema });
    const token = '123456:alarm-test-abcdefghijklmnop';
    const audience = { tokenHash: alarmTokenHash(token), chatIds: ['42', '99'] };
    const source = 'fcplcn-garage/power';
    const phases = [1, 2, 3];
    const outage = phases.map((phase) => ({
      key: `main/L${phase}`,
      message: `Пропала L${phase}`,
      group: { key: 'main', size: 3, message: 'Отключились все три фазы' },
    }));
    const recovery = phases.map((phase) => ({
      key: `main/L${phase}`,
      message: `Восстановилась L${phase}`,
      group: { key: 'main', size: 3, message: 'Восстановились все три фазы' },
    }));
    const now = Date.now();
    const recoveries = async () =>
      (
        await database.query<{
          alarm_key: string;
          observed_at: Date;
          resolved_at: Date;
          message: string;
          chat_id: string;
        }>(
          `SELECT alarm.alarm_key, alarm.observed_at, alarm.resolved_at, alarm.message, delivery.chat_id
             FROM hub_telegram_alarms alarm
             JOIN hub_telegram_alarm_deliveries delivery ON delivery.event_id = alarm.id
            WHERE alarm.source = $1 AND alarm.alarm_key LIKE 'recovered/%'
            ORDER BY alarm.observed_at`,
          [source],
        )
      ).rows;
    try {
      await admin.query(`CREATE SCHEMA "${schema}"`);
      const store = await PostgresTelegramStore.open(database, directory);
      await store.update({
        baseRevision: 1,
        enabled: true,
        token,
        chats: [{ chatId: '42', name: 'Дом' }],
      });
      const alarms = new PostgresTelegramAlarmStore(database);
      const afterRestart = new PostgresTelegramAlarmStore(reopened);

      // The first healthy status after installation is not an incident recovery.
      await alarms.observe(source, [], audience, now, [], recovery);
      assert.deepEqual(await recoveries(), []);
      await alarms.observe(source, outage, audience, now + 1);
      await Promise.all([
        afterRestart.observe(source, [], audience, now + 2, [], recovery),
        alarms.observe(source, [], audience, now + 2, [], recovery),
      ]);
      await afterRestart.observe(source, [], audience, now + 3, [], recovery);
      assert.deepEqual(
        (await recoveries()).map(({ message }) => message),
        [recovery[0].group.message],
      );
      assert.equal(
        (
          await database.query(
            "SELECT id FROM hub_telegram_alarms WHERE source = $1 AND resolved_at = $2 AND alarm_key NOT LIKE 'recovered/%'",
            [source, new Date(now + 2)],
          )
        ).rowCount,
        3,
      );

      // A verified return clears just its own phase. A known-healthy phase never
      // opens a recovery, and a phase held through missing data stays active.
      await afterRestart.observe(source, [outage[1], outage[2]], audience, now + 4);
      await alarms.observe(source, [], audience, now + 5, ['main/L3'], recovery);
      assert.deepEqual(
        (await recoveries()).map(({ message }) => message),
        [recovery[0].group.message, 'Восстановилась L2'],
      );
      assert.deepEqual(
        (
          await database.query(
            'SELECT alarm_key FROM hub_telegram_alarms WHERE source = $1 AND resolved_at IS NULL',
            [source],
          )
        ).rows,
        [{ alarm_key: 'main/L3' }],
      );

      // Removing or disabling the line clears its open incident without claiming
      // that voltage returned, even when a later redundant healthy status arrives.
      await afterRestart.observe(source, [], audience, now + 6);
      await alarms.observe(source, [], audience, now + 7, [], recovery);
      const sent = await recoveries();
      assert.equal(sent.length, 2);
      assert.equal(sent[1].alarm_key, 'recovered/main/L2');
      assert.deepEqual(
        sent.map(({ chat_id }) => chat_id),
        ['42', '42'],
      );
      assert.deepEqual(
        sent.map(({ observed_at, resolved_at }) => [observed_at.valueOf(), resolved_at.valueOf()]),
        [
          [now + 2, now + 2],
          [now + 5, now + 5],
        ],
      );
      assert.equal(
        (
          await database.query(
            "SELECT id FROM hub_telegram_alarms WHERE source = $1 AND alarm_key LIKE 'recovered/%'",
            [source],
          )
        ).rowCount,
        2,
      );
    } finally {
      await reopened.close();
      await database.close();
      await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      await admin.close();
      await rm(directory, { recursive: true, force: true });
    }
  },
);

test(
  'a short alarm survives a failed journal write and a hub restart',
  { skip: !databaseUrl },
  async () => {
    if (!databaseUrl) return;
    const directory = await mkdtemp(join(tmpdir(), 'fcplcn-telegram-alarm-outage-'));
    const schema = 'telegram_alarm_test_' + randomBytes(8).toString('hex');
    const admin = new HubDatabase(databaseUrl);
    const database = new HubDatabase(databaseUrl, { schema });
    let bot: TelegramBot | undefined;
    let now = Date.now();
    try {
      await admin.query(`CREATE SCHEMA "${schema}"`);
      const store = await PostgresTelegramStore.open(database, directory);
      await store.update({
        baseRevision: 1,
        enabled: true,
        token: '123456:alarm-test-abcdefghijklmnop',
        chats: [{ chatId: '42', name: 'Дом' }],
      });
      const alarms = new PostgresTelegramAlarmStore(database);
      const observe = alarms.observe.bind(alarms);
      alarms.observe = async () => {
        throw new Error('Simulated database outage');
      };
      const createBot = () =>
        new TelegramBot(store, actions, {
          alarms,
          now: () => now,
          observationDirectory: directory,
        });
      const device = 'fcplcn-garage';
      const at = now;
      bot = createBot();
      await bot.notifyLeaks(device, 'Гараж', {
        items: [{ id: 'leak', name: 'Мойка', latched: true }],
      });
      now += 1000;
      await bot.notifyLeaks(device, 'Гараж', { items: [] });
      await bot.stop();
      assert.equal((await database.query('SELECT id FROM hub_telegram_alarms')).rowCount, 0);

      alarms.observe = observe;
      bot = createBot();
      await bot.notifyLeaks(device, 'Гараж', { items: [] });
      const incident = await database.query<{ observed_at: Date; resolved_at: Date }>(
        'SELECT observed_at, resolved_at FROM hub_telegram_alarms',
      );
      assert.equal(incident.rowCount, 1);
      assert.equal(incident.rows[0].observed_at.valueOf(), at);
      assert.equal(incident.rows[0].resolved_at.valueOf(), now);
      assert.deepEqual(
        (await database.query('SELECT chat_id, state FROM hub_telegram_alarm_deliveries')).rows,
        [{ chat_id: '42', state: 'pending' }],
      );
    } finally {
      await bot?.stop();
      await database.close();
      await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      await admin.close();
      await rm(directory, { recursive: true, force: true });
    }
  },
);

test(
  'resolved alerts survive hub restart and retry only undelivered, still authorized chats',
  {
    skip: !databaseUrl,
  },
  async () => {
    if (!databaseUrl) return;
    const directory = await mkdtemp(join(tmpdir(), 'fcplcn-telegram-alarm-test-'));
    const schema = 'telegram_alarm_test_' + randomBytes(8).toString('hex');
    const admin = new HubDatabase(databaseUrl);
    const database = new HubDatabase(databaseUrl, { schema });
    let bot: TelegramBot | undefined;
    let now = Date.now();
    const attempts = new Map<string, number>();
    const sent: { chatId: string; reply: TelegramReply }[] = [];
    const token = '123456:alarm-test-abcdefghijklmnop';
    const source = 'fcplcn-garage';
    const alarm = {
      enabled: true,
      armed: true,
      triggered: true,
      phase: 'alarm',
      items: [{ id: 'door', name: 'Ворота <гаража>', latched: true }],
    };
    const makeBot = (store: PostgresTelegramStore, online: boolean) => {
      const transport: TelegramTransport = {
        async identity() {
          if (!online) throw new Error('Simulated network outage');
          return { id: 1, username: 'test_bot', name: 'test' };
        },
        async webhook() {
          return false;
        },
        async updates(offset, _timeout, signal) {
          if (offset < 0 || signal.aborted) return [];
          return new Promise((resolve) =>
            signal.addEventListener('abort', () => resolve([]), { once: true }),
          );
        },
        async send(chatId, reply) {
          const attempt = (attempts.get(chatId) ?? 0) + 1;
          attempts.set(chatId, attempt);
          if (chatId === '43' && attempt === 1) throw new Error('Temporary send failure');
          sent.push({ chatId, reply });
        },
      };
      return new TelegramBot(store, actions, {
        now: () => now,
        alarms: new PostgresTelegramAlarmStore(database),
        transportFactory: () => transport,
      });
    };
    const deliveries = async () =>
      (
        await database.query<{
          chat_id: string;
          state: string;
          attempts: number;
        }>(`SELECT chat_id, state, attempts FROM hub_telegram_alarm_deliveries ORDER BY chat_id`)
      ).rows;
    try {
      await admin.query(`CREATE SCHEMA "${schema}"`);
      const store = await PostgresTelegramStore.open(database, directory);
      const chats = [
        { chatId: '42', name: 'Дом' },
        { chatId: '43', name: 'Сторож' },
      ];
      await store.update({
        enabled: true,
        baseRevision: 1,
        token,
        chats: [...chats, { chatId: '44', name: 'Гость' }],
      });
      bot = makeBot(store, false);
      bot.start();
      await until(() => bot!.snapshot().state === 'error');
      await bot.notifySecurityAlarm(source, 'Гараж', alarm);
      await bot.notifySecurityAlarm(source, 'Гараж', alarm);
      now += 1000;
      await bot.notifySecurityAlarm(source, 'Гараж', { ...alarm, armed: false, phase: 'disarmed' });
      assert.equal(sent.length, 0);
      const incident = await database.query<{ resolved_at: Date; message: string }>(
        'SELECT resolved_at, message FROM hub_telegram_alarms',
      );
      assert.equal(incident.rowCount, 1);
      assert.equal(incident.rows[0].resolved_at.valueOf(), now);
      assert.match(incident.rows[0].message, /Ворота &lt;гаража&gt;/);

      await bot.stop();
      const restarted = await PostgresTelegramStore.open(database, directory);
      await restarted.update({ enabled: true, baseRevision: restarted.config().revision, chats });
      assert.equal((await deliveries()).find(({ chat_id }) => chat_id === '44')?.state, 'canceled');
      await restarted.update({
        enabled: true,
        baseRevision: restarted.config().revision,
        chats: [...chats, { chatId: '44', name: 'Гость' }],
      });
      bot = makeBot(restarted, true);
      bot.start();
      await until(async () =>
        (await deliveries()).some((row) => row.chat_id === '42' && row.state === 'delivered'),
      );
      await until(() => attempts.get('43') === 1);
      await until(
        async () =>
          (
            await database.query<{ retry: boolean }>(
              "SELECT (lease IS NULL) AS retry FROM hub_telegram_alarm_deliveries WHERE chat_id = '43'",
            )
          ).rows[0].retry,
      );
      now += 30_000;
      // No new PLC telemetry is emitted. Only the independent delivery timer retries.
      await until(async () =>
        (await deliveries()).some((row) => row.chat_id === '43' && row.state === 'delivered'),
      );
      assert.deepEqual([...attempts].sort(), [
        ['42', 1],
        ['43', 2],
      ]);
      assert.deepEqual(
        sent.map(({ chatId }) => chatId),
        ['42', '43'],
      );
      assert.deepEqual(sent[0].reply.reply_markup, {});
      await bot.forgetDeviceAlarms(source);
      assert.equal((await database.query('SELECT id FROM hub_telegram_alarms')).rowCount, 0);
      assert.deepEqual(await deliveries(), []);
    } finally {
      await bot?.stop();
      await database.close();
      await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      await admin.close();
      await rm(directory, { recursive: true, force: true });
    }
  },
);
