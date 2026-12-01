/** @file Exercise the durable alert journal and real scheduling with an isolated Bot API transport. */
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { HubDatabase } from '../server/database.js';
import { TelegramBot, type TelegramActions } from '../server/telegram/bot.js';
import type { TelegramReply, TelegramTransport } from '../server/telegram/client.js';
import { PostgresTelegramAlarmStore } from '../server/telegram/postgres-alerts.js';
import { PostgresTelegramStore } from '../server/telegram/postgres-store.js';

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

async function until(predicate: () => boolean | Promise<boolean>) {
  const end = Date.now() + 7000;
  while (!(await predicate())) {
    if (Date.now() >= end) throw new Error('Telegram alarm test timed out');
    await delay(25);
  }
}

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
      assert.deepEqual(
        [...attempts].sort(),
        [
          ['42', 1],
          ['43', 2],
        ],
      );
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
