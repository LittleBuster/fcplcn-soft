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
import { HubDatabase } from '../server/database.js';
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
      await PostgresTelegramStore.open(database, directory);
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
    } finally {
      await Promise.all(workers.map((worker) => worker.stop()));
      await database.close();
      await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      await admin.close();
      await rm(directory, { recursive: true, force: true });
    }
  },
);
