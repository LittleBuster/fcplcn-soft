/** @file Exercise the paired alarm outbox against isolated PostgreSQL and HTTPS responses. */
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import fs, { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test, { type TestContext } from 'node:test';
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
import { ActivityJournal } from '../server/activity-journal.js';
import { DurableQueue } from '../shared/durable-queue.js';
import { MAX_ALARM_PHOTOS } from '../shared/history-retention.js';
import { alarmTokenHash } from '../server/telegram/alerts.js';
import { PostgresTelegramAlarmStore } from '../server/telegram/postgres-alerts.js';
import { PostgresTelegramStore } from '../server/telegram/postgres-store.js';

const databaseUrl = process.env.FCPLCN_HUB_TEST_DATABASE_URL;
const origin = 'https://cloud.example.test';
const password = 'test-cloud-notification-bearer-0000';
const noTelegram = { tokenHash: '', chatIds: [] };

/** @brief Wait for a test condition within a bounded interval. */
async function until(predicate: () => boolean | Promise<boolean>) {
  const end = Date.now() + 3000;
  while (!(await predicate())) {
    if (Date.now() >= end) throw new Error('Cloud notifications test timed out');
    await delay(15);
  }
}

/** @brief Create an isolated notification outbox for delivery and retry checks. */
async function outboxFixture(t: TestContext, request: typeof fetch) {
  const schema = 'outbox_test_' + randomBytes(8).toString('hex');
  const admin = new HubDatabase(databaseUrl!);
  const database = new HubDatabase(databaseUrl!, { schema });
  const target = { origin, hubId: randomUUID(), installationId: randomUUID() };
  const store = {
    privateConfig: () => ({
      version: 1 as const,
      revision: 1,
      installationId: target.installationId,
      enabled: true,
      url: origin,
      name: 'Дом',
      claim: {
        protocolVersion: 1 as const,
        hubId: target.hubId,
        homeId: target.hubId,
        broker: { username: target.hubId, password, brokerUrl: 'mqtts://cloud.example.test:8883' },
      },
    }),
  };
  let outbox: HubCloudNotifications | undefined;
  t.after(async () => {
    await outbox?.stop();
    await database.close();
    await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await admin.close();
  });
  await admin.query(`CREATE SCHEMA "${schema}"`);
  outbox = await HubCloudNotifications.open(database, store, request);
  const enqueue = (kind: 'offline' | 'security' | 'leak', id = randomUUID(), jpeg?: string) =>
    enqueueCloudNotifications(
      database,
      target,
      new Date(),
      [{ id, message: kind, metadata: { kind }, jpeg }],
      true,
    );
  const count = async () =>
    (await database.query('SELECT 1 FROM hub_cloud_notification_outbox')).rowCount;
  return { outbox, enqueue, count, database, target };
}

test(
  'an undeletable committed alarm cannot block direct writes or replay after a restart',
  { skip: !databaseUrl },
  async (t) => {
    const { count, database, target } = await outboxFixture(t, async () =>
      Response.json({ ok: true }),
    );
    const directory = await mkdtemp(join(tmpdir(), 'fcplcn-read-only-alarms-'));
    const spool = join(directory, 'pending-telegram-alarms');
    let journal = await ActivityJournal.open(database);
    const open = () =>
      HubAlarmPublisher.open(database, directory, () => target, undefined, { journal });
    let publisher = await open();
    const lost = {
      id: randomUUID(),
      deviceId: 'fcplcn-hall',
      deviceName: 'Прихожая',
      offlineAt: new Date(Date.now() - 15000).toISOString(),
      onlineAt: null,
      reason: 'timeout' as const,
    };
    const restored = { ...lost, onlineAt: new Date().toISOString() };
    const unlink = fs.unlink;
    const fail = async () => {
      throw Object.assign(new Error('read-only spool'), { code: 'EROFS' });
    };
    const cleanup = t.mock.method(fs, 'unlink', async (file: Parameters<typeof unlink>[0]) => {
      if (String(file).startsWith(spool) && String(file).endsWith('.json')) return fail();
      return unlink(file);
    });
    syncBuiltinESMExports();
    try {
      await publisher.notifyConnection(lost);
      assert.equal(await count(), 1);
      assert.equal((await readdir(spool)).length, 1);
      const disk = t.mock.method(DurableQueue.prototype, 'append', fail);
      await publisher.notifyConnection(restored);
      await publisher.stop();
      assert.equal(await count(), 2);
      disk.mock.restore();
      await publisher.forgetDeviceAlarms(lost.deviceId);
      await journal.forgetDevice(lost.deviceId);
      await journal.close();
      cleanup.mock.restore();
      syncBuiltinESMExports();

      journal = await ActivityJournal.open(database);
      publisher = await open();
      await publisher.stop();
      assert.equal(await count(), 2);
      assert.deepEqual(journal.outages, []);
      assert.deepEqual(await readdir(spool), []);
      assert.equal((await database.query('SELECT id FROM hub_telegram_alarms')).rowCount, 0);
    } finally {
      cleanup.mock.restore();
      syncBuiltinESMExports();
      await publisher.stop();
      await journal.close();
      await rm(directory, { recursive: true, force: true });
    }
  },
);

for (const recovered of [false, true]) {
  test(
    `restart restores the spooled PLC connection transition before live reports (closed=${recovered})`,
    { skip: !databaseUrl },
    async (t) => {
      const { count, database, target } = await outboxFixture(t, async () =>
        Response.json({ ok: true }),
      );
      const directory = await mkdtemp(join(tmpdir(), 'fcplcn-connection-'));
      const lost = {
        id: randomUUID(),
        deviceId: 'fcplcn-hall',
        deviceName: 'Прихожая',
        offlineAt: new Date(Date.now() - 15000).toISOString(),
        onlineAt: null,
        reason: 'timeout' as const,
      };
      const restored = { ...lost, onlineAt: new Date().toISOString() };
      const openJournal = () => ActivityJournal.open(database);
      let journal = await openJournal();
      const openPublisher = () =>
        HubAlarmPublisher.open(database, directory, () => target, undefined, { journal });
      let publisher = await openPublisher();
      try {
        if (recovered) {
          journal.outageChanged(lost);
          await publisher.notifyConnection(lost);
          await publisher.stop();
          await journal.close();
          journal = await openJournal();
          publisher = await openPublisher();
        }
        const outage = recovered ? restored : lost;
        const fail = async () => {
          throw new Error('test database offline');
        };
        const query = t.mock.method(database, 'query', fail);
        const transaction = t.mock.method(database, 'transaction', fail);
        journal.outageChanged(outage);
        await publisher.notifyConnection(outage);
        await publisher.stop();
        await journal.close();
        query.mock.restore();
        transaction.mock.restore();

        journal = await openJournal();
        publisher = await openPublisher();
        assert.deepEqual(journal.outages, [outage]);
        if (!recovered) {
          journal.outageChanged(restored);
          await publisher.notifyConnection(restored);
        }
        await publisher.stop();
        assert.equal(await count(), 2);
        await journal.close();
        journal = await openJournal();
        assert.deepEqual(journal.outages, [restored]);
        await journal.recoverConnections([lost]);
        assert.deepEqual(journal.outages, [restored]);
      } finally {
        await publisher.stop();
        await journal.close();
        await rm(directory, { recursive: true, force: true });
      }
    },
  );
}

test(
  'an unavailable alarm spool still allows both alarm edges to reach PostgreSQL across restart',
  { skip: !databaseUrl },
  async (t) => {
    const { database, target, count } = await outboxFixture(t, async () =>
      Response.json({ ok: true }),
    );
    const directory = await mkdtemp(join(tmpdir(), 'fcplcn-connection-'));
    const journal = await ActivityJournal.open(database);
    const open = () =>
      HubAlarmPublisher.open(database, directory, () => target, undefined, { journal });
    try {
      await writeFile(join(directory, 'pending-telegram-alarms'), 'unavailable');
      const publisher = await open();
      for (const alarm of [true, false]) {
        await publisher.notifyPowerAlarm('fcplcn-test', 'Дом', {
          bootId: 'live',
          uptimeMs: 1000,
          enabled: true,
          items: [
            {
              id: 'mains',
              name: 'Ввод',
              notify: true,
              inputIds: ['in-0/1'],
              phasePresent: [!alarm],
              phaseAlarms: [alarm],
            },
          ],
        });
      }
      await publisher.stop();
      const restarted = await open();
      await restarted.stop();
      assert.equal(await count(), 2);
    } finally {
      await journal.close();
      await rm(directory, { recursive: true, force: true });
    }
  },
);

test(
  'outbox preserves alarm order across equal timestamps and a backward clock step',
  { skip: !databaseUrl },
  async (t) => {
    const sent: string[] = [];
    const { outbox, count, database, target } = await outboxFixture(t, async (_url, init) => {
      for (const event of JSON.parse(String(init?.body)).events) sent.push(event.message);
      return Response.json({ ok: true });
    });
    const now = Date.now() - 60_000;
    const events = ['outage', 'restored', 'outage again', 'restored again'];
    for (const [index, message] of events.entries()) {
      const id = '00000000-0000-4000-8000-00000000000' + (4 - index);
      const at = new Date(now + [0, 60_000, 31_000, 31_000][index]);
      await enqueueCloudNotifications(database, target, at, [{ id, message }], true);
    }
    outbox.start();
    await until(async () => (await count()) === 0);
    assert.deepEqual(sent, events);
  },
);

test(
  'outbox retains one delivery per leak and security incident across missed resets and reboots',
  { skip: !databaseUrl },
  async (t) => {
    const { database, target, count } = await outboxFixture(t, async () =>
      Response.json({ ok: true }),
    );
    const directory = await mkdtemp(join(tmpdir(), 'fcplcn-incident-'));
    let captures = 0;
    const open = () =>
      HubAlarmPublisher.open(
        database,
        directory,
        () => target,
        async () => {
          captures++;
          return undefined;
        },
      );
    let publisher: HubAlarmPublisher | undefined;
    t.after(async () => {
      await publisher?.stop();
      await rm(directory, { recursive: true, force: true });
    });
    const report = async (alarmId?: string, alarmRestored = false) => {
      await publisher!.notifyLeaks('fcplcn-flat', 'Дом', {
        items: [
          { id: 'a', name: 'Кухня', latched: true, alarmId, alarmRestored },
          { id: 'ab', name: 'Ванная', latched: true, alarmId: 'unchanged' },
        ],
      });
      await publisher!.notifySecurityAlarm('fcplcn-flat', 'Дом', {
        enabled: true,
        armed: true,
        triggered: true,
        phase: 'alarm',
        alarmId,
        alarmRestored,
        alarmZoneId: 'door',
        items: [{ id: 'door', name: 'Вход', latched: true }],
      });
    };
    publisher = await open();
    await report('first');
    assert.equal(await count(), 3);
    await publisher.stop();
    publisher = await open();
    await report('second');
    assert.equal(await count(), 5, 'the hub missed both local resets while stopped');
    await publisher.stop();
    publisher = await open();
    await report('second');
    await report();
    assert.equal(await count(), 5, 'legacy reports must not trigger another delivery');
    const beforeReboot = captures;
    await report('reboot', true);
    await publisher.stop();
    publisher = await open();
    await report('reboot', true);
    assert.equal(captures, beforeReboot, 'a restored alarm is not a new camera trigger');
    assert.equal(await count(), 7);
    const restored = await database.query(
      "SELECT message FROM hub_cloud_notification_outbox WHERE message LIKE '%После перезапуска ПЛК%'",
    );
    assert.equal(restored.rowCount, 2);
    await report('third');
    assert.equal(await count(), 9);
    const active = await database.query(
      'SELECT id FROM hub_telegram_alarms WHERE resolved_at IS NULL',
    );
    assert.equal(active.rowCount, 3);
  },
);

test(
  'an unreadable camera binding cannot drop a security alarm before the PLC disarms',
  { skip: !databaseUrl },
  async (t) => {
    const { database, target } = await outboxFixture(t, async () => Response.json({ ok: true }));
    const directory = await mkdtemp(join(tmpdir(), 'fcplcn-alarm-binding-'));
    const publisher = await HubAlarmPublisher.open(database, directory, () => target, undefined, {
      securityCameraId() {
        throw new Error('Camera store unavailable');
      },
    });
    t.after(async () => {
      await publisher.stop();
      await rm(directory, { recursive: true, force: true });
    });
    const alarm = {
      enabled: true,
      armed: true,
      triggered: true,
      phase: 'alarm',
      alarmId: 'incident',
      alarmZoneId: 'door',
      items: [{ id: 'door', name: 'Вход', latched: true }],
    };
    await publisher.notifySecurityAlarm('fcplcn-flat', 'Дом', alarm);
    await publisher.notifySecurityAlarm('fcplcn-flat', 'Дом', alarm);
    await publisher.notifySecurityAlarm('fcplcn-flat', 'Дом', { armed: false });
    const { rows } = await database.query(
      `SELECT a.resolved_at, n.message, n.telegram, n.metadata, n.jpeg
       FROM hub_telegram_alarms a JOIN hub_cloud_notification_outbox n ON n.event_id = a.id`,
    );
    assert.equal(rows.length, 1);
    assert.ok(rows[0].resolved_at);
    assert.match(rows[0].message, /Вход/);
    assert.equal(rows[0].telegram, true);
    assert.deepEqual(rows[0].metadata, { kind: 'security', deviceId: 'fcplcn-flat' });
    assert.equal(rows[0].jpeg, null);
  },
);

for (const failure of ['408', '413', 'timeout', '502', 'reset', 'transport', 'truncated receipt']) {
  test(
    `photo ${failure} followed by legacy text rejection preserves IDs and drains the outbox`,
    { skip: !databaseUrl },
    async (t) => {
      const attempts: Record<string, unknown>[][] = [];
      const { outbox, enqueue, count } = await outboxFixture(t, async (_url, init) => {
        const { events } = JSON.parse(String(init?.body));
        attempts.push(events);
        if (events[0].jpeg) {
          if (failure === 'timeout') throw new DOMException('Test timeout', 'TimeoutError');
          if (failure === 'reset') throw new TypeError('fetch failed');
          if (failure === 'transport') throw new Error('upload interrupted');
          if (failure === 'truncated receipt') return new Response('{"ok":');
          return new Response(null, { status: Number(failure) });
        }
        if (events.some((event: Record<string, unknown>) => event.metadata))
          return new Response(null, { status: 400 });
        return Response.json({ ok: true });
      });
      const first = randomUUID();
      const jpeg = Buffer.from([255, 216, 255, 255, 217]).toString('base64');
      await enqueue('security', first, jpeg);
      outbox.start();
      await until(async () => (await count()) === 0);
      const later = randomUUID();
      await enqueue('security', later);
      outbox.flush();
      await until(async () => (await count()) === 0);
      assert.deepEqual(
        attempts.map(([e]) => [e.id, e.telegram, !!e.jpeg, !!e.metadata]),
        [
          [first, true, true, true],
          [first, true, false, true],
          [first, true, false, false],
          [later, true, false, true],
          [later, true, false, false],
        ],
      );
    },
  );
}

test(
  'photo fallback honors pairing failures, rate limits and the text receipt',
  { skip: !databaseUrl },
  async (t) => {
    let now = 0;
    t.mock.method(performance, 'now', () => now);
    let status = 401;
    const attempts: string[] = [];
    const { outbox, enqueue, count } = await outboxFixture(t, async (_url, init) => {
      const { events } = JSON.parse(String(init?.body));
      attempts.push(events[0].jpeg ? 'photo' : events[0].message);
      if (events[0].message === 'offline') return Response.json({ ok: true });
      if (!events[0].jpeg) return new Response('{"ok":');
      return new Response(null, { status, headers: { 'Retry-After': '60' } });
    });
    const jpeg = Buffer.from('ffd8ffe00000ffd9', 'hex').toString('base64');
    await enqueue('security', randomUUID(), jpeg);
    for (status of [401, 403, 429]) {
      outbox.start();
      await until(() => attempts.length > 0);
      await outbox.stop();
      assert.deepEqual(attempts.splice(0), ['photo']);
      assert.equal(await count(), 1);
    }
    status = 408;
    await enqueue('offline');
    outbox.start();
    await until(async () => (await count()) === 1);
    await outbox.stop();
    assert.deepEqual(attempts.splice(0), ['offline']);
    now = 60_001;
    outbox.start();
    await until(() => attempts.length >= 2);
    await outbox.stop();
    assert.deepEqual(attempts, ['photo', 'security']);
    assert.equal(await count(), 1);
  },
);

test(
  'a lost photo receipt retries the same incidents without blocking a leak or duplicating alerts',
  { skip: !databaseUrl },
  async (t) => {
    const attempts: { id: string; jpeg?: string }[][] = [];
    const received = new Set<string>();
    const { outbox, enqueue, count } = await outboxFixture(t, async (_url, init) => {
      const { events } = JSON.parse(String(init?.body));
      attempts.push(events);
      for (const { id } of events) received.add(id);
      if (attempts.length === 1)
        return new Response(
          new ReadableStream({
            start(controller) {
              controller.error(new TypeError('terminated'));
            },
          }),
        );
      return Response.json({ ok: true });
    });
    const first = randomUUID();
    const leak = randomUUID();
    await enqueue('security', first, Buffer.from('ffd8ffe00000ffd9', 'hex').toString('base64'));
    await enqueue('leak', leak);
    outbox.start();
    await until(async () => (await count()) === 0);
    assert.equal(attempts.length, 2);
    assert.ok(attempts[0].some(({ jpeg }) => jpeg));
    assert.deepEqual(
      attempts[1],
      attempts[0].map(({ jpeg: _, ...event }) => event),
    );
    assert.deepEqual(received, new Set([first, leak]));
  },
);

test(
  'outbox batches link changes, respects Retry-After and bypasses link backoff for alarms',
  { skip: !databaseUrl },
  async (t) => {
    let now = 0;
    t.mock.method(performance, 'now', () => now);
    const sent: string[][] = [];
    const { outbox, enqueue, count } = await outboxFixture(t, async (_url, init) => {
      const { events } = JSON.parse(String(init?.body));
      sent.push(events.map(({ message }: { message: string }) => message));
      if (sent.length === 2)
        return new Response(null, { status: 429, headers: { 'Retry-After': '60' } });
      return Response.json({ ok: true });
    });
    await enqueue('offline');
    outbox.start();
    await until(async () => (await count()) === 0);
    for (let i = 0; i < 3; i++) {
      now += 2000;
      await enqueue('offline');
      outbox.flush();
    }
    await outbox.stop();
    assert.deepEqual(sent, [['offline']]);
    now = 12_000;
    outbox.start();
    await until(() => sent.length === 2);
    assert.deepEqual(sent[1], ['offline', 'offline', 'offline']);
    now += 1000;
    await enqueue('security');
    outbox.flush();
    await until(async () => (await count()) === 3);
    assert.deepEqual(sent[2], ['security']);
    now = 72_001;
    outbox.flush();
    await until(async () => (await count()) === 0);
    assert.deepEqual(sent[3], sent[1]);
  },
);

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
      assert.deepEqual(
        JSON.parse(String(firstRequest.body)).events.map(
          ({ metadata }: { metadata: unknown }) => metadata,
        ),
        [
          { kind: 'power', deviceId: 'fcplcn-boiler' },
          { kind: 'power', deviceId: 'fcplcn-boiler', recovered: true },
        ],
      );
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
      const received: {
        id: string;
        message: string;
        telegram?: boolean;
        jpeg?: string;
        metadata?: { kind: string; recovered?: boolean };
      }[] = [];
      const cameraId = randomUUID();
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
            if (photo.metadata) {
              assert.deepEqual(photo.metadata, {
                kind: 'security',
                cameraId,
                deviceId: 'fcplcn-test',
              });
              return Response.json({ error: 'Old cloud fixture' }, { status: 400 });
            }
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
        { securityCameraId: () => cameraId, onQueued: () => outbox!.flush() },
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
      const outageRows = await database.query(
        "SELECT metadata FROM hub_cloud_notification_outbox WHERE metadata->>'kind'='offline' ORDER BY observed_at",
      );
      assert.deepEqual(
        outageRows.rows.map((row) => row.metadata),
        [
          { kind: 'offline', deviceId: outage.deviceId },
          { kind: 'offline', deviceId: outage.deviceId, recovered: true },
        ],
      );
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
      publisher.start();
      await publisher.notifyLeaks(outage.deviceId, outage.deviceName, {
        items: [{ id: 'cabinet', name: 'Шкаф', latched: true, valveOpen: false }],
      });
      await until(() => received.length === 5);
      assert.deepEqual(received[4].metadata, { kind: 'leak', deviceId: outage.deviceId });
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
