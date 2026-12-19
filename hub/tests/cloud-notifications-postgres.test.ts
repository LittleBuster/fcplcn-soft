/** @file Exercise the paired alarm outbox against isolated PostgreSQL and HTTPS responses. */
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import {
  cloudNotificationTarget,
  enqueueCloudNotifications,
  HubCloudNotifications,
} from '../server/cloud/notifications.js';
import { HubCloudStore } from '../server/cloud/store.js';
import { HubAlarmPublisher } from '../server/cloud/alarm-publisher.js';
import {
  acknowledgeLegacyTelegramDeliveries,
  readLegacyTelegramDeliveries,
} from '../server/cloud/telegram-deliveries.js';
import { HubDatabase } from '../server/database.js';
import { MAX_ALARM_PHOTOS } from '../shared/history-retention.js';
import { alarmTokenHash } from '../server/telegram/alerts.js';
import { PostgresTelegramAlarmStore } from '../server/telegram/postgres-alerts.js';
import { PostgresTelegramStore } from '../server/telegram/postgres-store.js';

const databaseUrl = process.env.FCPLCN_HUB_TEST_DATABASE_URL;
const origin = 'https://cloud.example.test';
const password = 'test-cloud-notification-bearer-0000';
const noTelegram = { tokenHash: '', chatIds: [] };

async function until(predicate: () => boolean | Promise<boolean>) {
  const end = Date.now() + 3000;
  while (!(await predicate())) {
    if (Date.now() >= end) throw new Error('Cloud notifications test timed out');
    await delay(15);
  }
}

test(
  'paired cloud alarm outbox is durable, bounded and independent of Telegram delivery',
  {
    skip: !databaseUrl,
  },
  async () => {
    if (!databaseUrl) return;
    const directory = await mkdtemp(join(tmpdir(), 'fcplcn-cloud-notifications-'));
    const schema = 'cloud_notifications_test_' + randomBytes(8).toString('hex');
    const admin = new HubDatabase(databaseUrl);
    const database = new HubDatabase(databaseUrl, { schema });
    const workers: HubCloudNotifications[] = [];
    try {
      await admin.query(`CREATE SCHEMA "${schema}"`);
      const telegram = await PostgresTelegramStore.open(database, directory);
      const alarms = new PostgresTelegramAlarmStore(database);
      const store = new HubCloudStore(directory);
      const queued = async () =>
        (
          await database.query<{
            event_id: string;
            hub_id: string;
            message: string;
          }>(
            'SELECT event_id, hub_id, message FROM hub_cloud_notification_outbox ORDER BY observed_at, event_id',
          )
        ).rows;
      const hubId = randomUUID();
      const pair = (id: string) => {
        store.pair(
          origin,
          {
            protocolVersion: 1,
            hubId: id,
            homeId: randomUUID(),
            broker: { username: id, password, brokerUrl: 'mqtts://cloud.example.test:8883' },
          },
          'Дом',
        );
        const target = cloudNotificationTarget(store.privateConfig());
        assert.ok(target);
        return target;
      };
      const failedRequests: RequestInit[] = [];
      const first = await HubCloudNotifications.open(database, store, async (url, init) => {
        assert.equal(url, origin + '/api/v1/hubs/notifications');
        assert.ok(init);
        failedRequests.push(init);
        return Response.json({ ok: false });
      });
      workers.push(first);
      const now = Date.now();
      const unpaired = [{ key: 'unpaired', message: '<b>Раньше</b>' }];
      await alarms.observe('fcplcn-before/security', unpaired, noTelegram, now);
      const oldTarget = pair(hubId);
      await alarms.observe('fcplcn-before/security', unpaired, noTelegram, now, [], [], oldTarget);
      assert.deepEqual(await queued(), []);

      const phases = [1, 2, 3].map((phase) => ({
        key: `line/L${phase}`,
        message: `Пропала L${phase}`,
        group: { key: 'line', size: 3, message: '<b>Пропали три фазы</b>\n&lt;Щит&gt; &amp; дом' },
      }));
      await alarms.observe('fcplcn-boiler/power', phases, noTelegram, now, [], [], oldTarget);
      await alarms.observe('fcplcn-boiler/power', phases, noTelegram, now + 1, [], [], oldTarget);
      const restored = phases.map(({ key, group }) => ({
        key,
        message: 'Восстановлена фаза',
        group: { ...group, message: 'Вернулись три фазы' },
      }));
      await alarms.observe('fcplcn-boiler/power', [], noTelegram, now + 2, [], restored, oldTarget);
      assert.deepEqual(
        (await queued()).map(({ message }) => message),
        ['Пропали три фазы\n<Щит> & дом', 'Вернулись три фазы'],
      );
      assert.equal(
        (await database.query('SELECT event_id FROM hub_telegram_alarm_deliveries')).rowCount,
        0,
      );

      first.start();
      await until(() => failedRequests.length === 1);
      await first.stop();
      assert.equal((await queued()).length, 2);
      const firstRequest = failedRequests[0];
      assert.equal(firstRequest.method, 'POST');
      assert.equal(firstRequest.redirect, 'error');
      assert.equal(new Headers(firstRequest.headers).get('authorization'), 'Bearer ' + password);
      assert.equal(JSON.parse(String(firstRequest.body)).installationId, oldTarget.installationId);
      assert.ok(
        JSON.parse(String(firstRequest.body)).events.every(
          ({ telegram }: { telegram?: boolean }) => telegram === undefined,
        ),
      );

      await database.query(
        "ALTER TABLE hub_cloud_notification_outbox ADD CHECK (message <> 'rollback')",
      );
      await assert.rejects(
        alarms.observe(
          'fcplcn-rollback/security',
          [{ key: 'fail', message: 'rollback' }],
          noTelegram,
          now,
          [],
          [],
          oldTarget,
        ),
      );
      assert.equal(
        (
          await database.query(
            "SELECT id FROM hub_telegram_alarms WHERE source='fcplcn-rollback/security'",
          )
        ).rowCount,
        0,
      );

      const target = pair(randomUUID());
      const events = Array.from({ length: 10 }, (_, index) => ({
        id: randomUUID(),
        message: index < 8 ? '\u0800'.repeat(4096) : `Тревога ${index}\0`,
      }));
      await enqueueCloudNotifications(database, target, new Date(now + 3), events);
      await enqueueCloudNotifications(database, target, new Date(now - 8 * 86400000), [
        { id: randomUUID(), message: 'Просрочено' },
      ]);
      const sent: { id: string; at: string; message: string }[][] = [];
      let acknowledge!: () => void;
      const acknowledged = new Promise<void>((resolve) => {
        acknowledge = resolve;
      });
      const transport: typeof fetch = async (_url, init) => {
        assert.ok(Buffer.byteLength(String(init?.body)) <= 80 * 1024);
        const payload = JSON.parse(String(init?.body));
        assert.equal(payload.hubId, target.hubId);
        assert.equal(payload.installationId, target.installationId);
        assert.ok(payload.events.length <= 8);
        assert.ok(
          payload.events.every(
            ({ id, at }: (typeof payload.events)[number]) =>
              events.some((event) => event.id === id) && at === new Date(now + 3).toISOString(),
          ),
        );
        sent.push(payload.events);
        await acknowledged;
        return Response.json({ ok: true });
      };
      const next = await HubCloudNotifications.open(database, store, transport);
      const overlapping = await HubCloudNotifications.open(database, store, transport);
      workers.push(next, overlapping);
      next.start();
      overlapping.start();
      try {
        await until(() => sent.length === 1);
        await delay(60);
        assert.equal(sent.length, 1);
      } finally {
        acknowledge();
      }
      const ids = new Set(sent[0].map(({ id }) => id));
      await until(async () => (await queued()).every(({ event_id }) => !ids.has(event_id)));
      assert.deepEqual(
        (await queued()).filter(({ hub_id }) => hub_id === hubId).map(({ message }) => message),
        ['Пропали три фазы\n<Щит> & дом', 'Вернулись три фазы'],
      );
      assert.ok(
        (await queued()).every(
          ({ message }) => !message.includes('\0') && message !== 'Просрочено',
        ),
      );

      const token = '424242:legacy-valid-bot-test-00000';
      const audience = { tokenHash: alarmTokenHash(token), chatIds: ['420', '421'] };
      await telegram.update({
        baseRevision: 1,
        enabled: true,
        token,
        chats: audience.chatIds.map((chatId) => ({ chatId, name: chatId })),
      });
      await alarms.observe(
        'fcplcn-legacy/leaks',
        [{ key: 'short', message: '<b>Тревога</b>' }],
        audience,
        now,
      );
      const delivered = (await alarms.claim(audience, now)).find(({ chatId }) => chatId === '420');
      assert.ok(delivered);
      await alarms.finish(delivered, 'delivered', now);
      const batch = await readLegacyTelegramDeliveries(
        database,
        audience.tokenHash,
        audience.chatIds,
      );
      assert.deepEqual(batch, [
        {
          eventId: delivered.eventId,
          chatId: '421',
          at: new Date(now).toISOString(),
          message: 'Тревога',
        },
      ]);
      await acknowledgeLegacyTelegramDeliveries(database, audience.tokenHash, batch);
      assert.deepEqual(
        await readLegacyTelegramDeliveries(database, audience.tokenHash, audience.chatIds),
        [],
      );
      const archived = await database.query<{ chat_id: string; state: string }>(
        `SELECT chat_id,state FROM hub_telegram_alarm_deliveries WHERE event_id=$1 ORDER BY chat_id`,
        [delivered.eventId],
      );
      assert.deepEqual(archived.rows, [
        { chat_id: '420', state: 'delivered' },
        { chat_id: '421', state: 'canceled' },
      ]);
    } finally {
      await Promise.all(workers.map((worker) => worker.stop()));
      await database.close();
      await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      await admin.close();
      await rm(directory, { recursive: true, force: true });
    }
  },
);

test(
  'hub persists new Telegram alarms during cloud outages without loading local bot settings',
  { skip: !databaseUrl },
  async () => {
    if (!databaseUrl) return;
    const directory = await mkdtemp(join(tmpdir(), 'fcplcn-telegram-cloud-outbox-'));
    const schema = 'telegram_cloud_outbox_' + randomBytes(8).toString('hex');
    const admin = new HubDatabase(databaseUrl);
    const database = new HubDatabase(databaseUrl, { schema });
    let publisher: HubAlarmPublisher | undefined;
    let outbox: HubCloudNotifications | undefined;
    try {
      await admin.query(`CREATE SCHEMA "${schema}"`);
      const store = new HubCloudStore(directory);
      const hubId = randomUUID();
      store.pair(
        origin,
        {
          protocolVersion: 1,
          hubId,
          homeId: randomUUID(),
          broker: { username: hubId, password, brokerUrl: 'mqtts://cloud.example.test:8883' },
        },
        'Дом',
      );
      const received: { id: string; message: string; telegram?: boolean; jpeg?: string }[] = [];
      const photos: { id: string; jpeg: string }[] = [];
      const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xd9, 0xff, 0xd9]);
      const observedSensors: [string, string][] = [];
      let mayDeliver = false;
      outbox = await HubCloudNotifications.open(
        database,
        store,
        async (_url, init) => {
          const events: typeof received = JSON.parse(String(init?.body)).events;
          const photo = events.find((event) => event.jpeg);
          if (photo) {
            photos.push({ id: photo.id, jpeg: photo.jpeg! });
            return Response.json({ error: 'Old cloud fixture' }, { status: 400 });
          }
          received.push(...events);
          return Response.json({ ok: true });
        },
        () => mayDeliver,
      );
      publisher = await HubAlarmPublisher.open(
        database,
        directory,
        () => cloudNotificationTarget(store.privateConfig()),
        async (deviceId, zoneId) => {
          observedSensors.push([deviceId, zoneId]);
          return jpeg;
        },
      );
      const outage = {
        id: randomUUID(),
        deviceId: 'fcplcn-test',
        deviceName: 'Котельная',
        offlineAt: new Date().toISOString(),
        onlineAt: null,
        reason: 'timeout' as const,
      };
      await publisher.notifyLeaks(outage.deviceId, outage.deviceName, {
        items: [{ id: 'cabinet', name: 'Шкаф', latched: true, valveOpen: false }],
      });
      await publisher.notifyLeaks(outage.deviceId, outage.deviceName, { items: [] });
      await publisher.notifySecurityAlarm(outage.deviceId, outage.deviceName, {
        enabled: true,
        armed: true,
        triggered: true,
        phase: 'alarm',
        alarmReason: 'Сработал датчик: Вход',
        items: [{ id: 'door', name: 'Вход', latched: true }],
      });
      await publisher.notifyConnection(outage);
      await publisher.notifyConnection({
        ...outage,
        onlineAt: new Date(Date.now() + 1000).toISOString(),
      });
      await publisher.stop();
      assert.deepEqual(observedSensors, [[outage.deviceId, 'door']]);
      assert.deepEqual(
        (
          await database.query(
            'SELECT jpeg FROM hub_cloud_notification_outbox WHERE jpeg IS NOT NULL',
          )
        ).rows,
        [{ jpeg }],
      );
      const localBot = await database.query<{ exists: boolean }>(
        "SELECT to_regclass('hub_telegram_settings') IS NOT NULL AS exists",
      );
      assert.equal(localBot.rows[0].exists, false);
      outbox.start();
      await delay(50);
      assert.equal(received.length, 0);
      await outbox.stop();
      mayDeliver = true;
      outbox.start();
      await until(() => received.length === 4);
      assert.equal(photos.length, 1);
      assert.equal(photos[0].jpeg, jpeg.toString('base64'));
      assert.ok(
        received.some(
          ({ id, message, jpeg }) =>
            id === photos[0].id && !jpeg && message.includes('Тревога охраны'),
        ),
      );
      assert.ok(received.every(({ telegram }) => telegram === true));
      assert.ok(received.some(({ message }) => message.includes('Обнаружена протечка')));
      assert.ok(received.some(({ message }) => message.includes('Потеряна связь')));
      assert.ok(received.some(({ message }) => message.includes('Связь с ПЛК восстановлена')));
      await outbox.stop();
      const target = cloudNotificationTarget(store.privateConfig())!;
      const alarm = () => ({ id: randomUUID(), message: 'Фото', jpeg: jpeg.toString('base64') });
      const old = alarm();
      await enqueueCloudNotifications(database, target, new Date(Date.now() - 5000), [old], true);
      await enqueueCloudNotifications(
        database,
        target,
        new Date(),
        Array.from({ length: MAX_ALARM_PHOTOS }, alarm),
        true,
      );
      const capped = await database.query(
        'SELECT event_id, jpeg FROM hub_cloud_notification_outbox WHERE message=$1',
        ['Фото'],
      );
      assert.equal(capped.rowCount, MAX_ALARM_PHOTOS + 1);
      assert.deepEqual(
        capped.rows.filter(({ jpeg }) => !jpeg),
        [{ event_id: old.id, jpeg: null }],
      );
    } finally {
      await Promise.all([publisher?.stop(), outbox?.stop()]);
      await database.close();
      await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      await admin.close();
      await rm(directory, { recursive: true, force: true });
    }
  },
);
