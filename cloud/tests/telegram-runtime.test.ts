/**
 * @file telegram-runtime.test.ts
 * @brief Cloud bot credentials, migration races and single-session control dispatch.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { cloudPermitted, type CloudHubView } from '../../hub/shared/cloud.js';
import { MAX_CAMERA_JPEG_BYTES } from '../../hub/shared/cameras.js';
import { projectPublicScenes } from '../../hub/shared/public-snapshot.js';
import type { HubSnapshot } from '../../hub/shared/types.js';
import type { StoredTelegram } from '../../hub/server/telegram/store.js';
import type { CloudBridgeAPI } from '../server/application/hub-operations.js';
import { CloudDatabase } from '../server/db.js';
import { CloudTelegram } from '../server/telegram/index.js';
import { CloudTelegramActions } from '../server/telegram/actions.js';
import { CloudTelegramStore } from '../server/telegram/store.js';
import { deferred } from './deferred.js';

const databaseUrl = process.env.FCPLCN_CLOUD_TEST_DATABASE_URL;
const credential = '12345678:' + 'T'.repeat(35);
const chatId = '1800222001';

test(
  'Telegram homes encrypt bot secrets and acknowledge an identical concurrent migration without overwriting later grants',
  {
    skip: !databaseUrl,
  },
  async () => {
    const schema = 'telegram_' + randomBytes(8).toString('hex');
    const admin = new CloudDatabase(databaseUrl!);
    const db = new CloudDatabase(databaseUrl!, { schema });
    const first = randomUUID(),
      second = randomUUID(),
      hub = randomUUID();
    const masterKey = randomBytes(32);
    const runtime = new CloudTelegram({
      db,
      masterKey,
      productName: 'FCPLCn',
      activeHub: async () => null,
      bridge: {
        snapshot: () => ({ online: false, lastSeenAt: null, sessionId: null, snapshot: null }),
        async request() {
          throw new Error('No requests should leave the test');
        },
        revoke() {},
      },
      transportFactory: () => ({
        async identity() {
          return { id: 12345678, username: 'test_bot', name: 'Проверка' };
        },
        async webhook() {
          return false;
        },
        async updates() {
          throw new Error('Poller should start only with the application');
        },
        async send() {
          throw new Error('Testing must not send a message');
        },
      }),
    });
    try {
      await admin.query(`CREATE SCHEMA ${schema}`);
      await db.migrate();
      await db.query("INSERT INTO cloud_homes(id,name) VALUES($1,'Первый дом'),($2,'Второй дом')", [
        first,
        second,
      ]);
      await db.query(
        "INSERT INTO cloud_hubs(id,home_id,name,installation_id) VALUES($1,$2,'Хаб','fake-installation')",
        [hub, first],
      );
      assert.equal((await runtime.snapshot(first)).config.tokenConfigured, false);
      const state: StoredTelegram = {
        version: 1,
        config: {
          revision: 3,
          enabled: true,
          token: credential,
          chats: [{ chatId, label: 'Доступ', name: '', username: '', lastSeenAt: null }],
        },
        lastContact: null,
        cursor: { tokenHash: createHash('sha256').update(credential).digest('hex'), updateId: 407 },
      };
      const authorize = async () => ({ homeId: first, hubId: hub });
      const results = await Promise.all([
        runtime.importLegacy(state, authorize),
        runtime.importLegacy(state, authorize),
      ]);
      assert.deepEqual(results, ['imported', 'imported']);
      const view = await runtime.snapshot(first);
      assert.equal(view.config.revision, 3);
      assert.equal(view.config.chats[0].chatId, chatId);
      assert.equal(view.config.tokenConfigured, true);
      assert.ok(!JSON.stringify(view).includes(credential));
      const stored = await db.query('SELECT state FROM cloud_telegram_settings WHERE home_id=$1', [
        first,
      ]);
      assert.ok(!JSON.stringify(stored.rows).includes(credential));
      const priorStore = await CloudTelegramStore.open(db, masterKey, first);
      assert.equal(priorStore.config().token, credential);
      assert.equal(priorStore.cursor(), 407);
      assert.equal(
        (await CloudTelegramStore.open(db, randomBytes(32), first)).config().enabled,
        false,
      );
      assert.deepEqual(await runtime.test(first), {
        ok: true,
        botUsername: 'test_bot',
        botName: 'Проверка',
      });
      assert.equal((await runtime.snapshot(second)).config.tokenConfigured, false);
      await assert.rejects(
        runtime.update(second, {
          baseRevision: 1,
          enabled: false,
          token: credential.replace(/T+$/, 'S'.repeat(35)),
          chats: [],
        }),
        /уже подключён к другому дому/,
      );
      await runtime.update(first, { baseRevision: 3, enabled: false, chats: [] });
      assert.equal(await runtime.importLegacy(state, authorize), 'imported');
      assert.deepEqual((await runtime.snapshot(first)).config.chats, []);
      const recovered = await CloudTelegramStore.open(db, masterKey, first);
      assert.equal(recovered.cursor(), 407);
      assert.equal(recovered.allowed(chatId), false);
    } finally {
      await runtime.stop();
      await db.close();
      await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
      await admin.close();
    }
  },
);

test(
  'Cloud Telegram reloads confirmed state and delivers queued alarms after a lost database commit response',
  { skip: !databaseUrl, timeout: 10000 },
  async (t) => {
    const schema = 'telegram_recover_' + randomBytes(8).toString('hex');
    const admin = new CloudDatabase(databaseUrl!);
    const db = new CloudDatabase(databaseUrl!, { schema });
    const homeId = randomUUID();
    const hubId = randomUUID();
    const notificationId = randomUUID();
    const masterKey = randomBytes(32);
    const firstPoll = deferred<unknown[]>();
    const alarmReceived = deferred<string>();
    const sent: string[] = [];
    const update = {
      update_id: 501,
      message: {
        date: Math.floor(Date.now() / 1000),
        text: '/start',
        chat: { id: Number(chatId), type: 'private' },
        from: { id: Number(chatId), is_bot: false, first_name: 'Тест' },
      },
    };
    let boots = 0;
    let first = true;
    const runtime = new CloudTelegram({
      db,
      masterKey,
      productName: 'FCPLCn',
      activeHub: async () => null,
      bridge: {
        snapshot: () => ({ online: false, lastSeenAt: null, sessionId: null, snapshot: null }),
        async request() {
          throw new Error('No requests should leave the test');
        },
        revoke() {},
      },
      transportFactory: () => ({
        async identity() {
          return { id: 12345678, username: 'test_bot', name: 'Проверка' };
        },
        async webhook() {
          return false;
        },
        async updates(offset, _timeout, signal) {
          if (offset === -1) return boots++ === 0 ? [] : [update];
          if (first) {
            first = false;
            return firstPoll.promise;
          }
          if (!signal.aborted) await once(signal, 'abort');
          return [];
        },
        async send(_, reply) {
          sent.push(reply.text);
          if (reply.text.includes('Тревога после сбоя')) alarmReceived.resolve(reply.text);
        },
      }),
    });
    t.after(async () => {
      firstPoll.resolve([]);
      await runtime.stop();
      await db.close();
      await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
      await admin.close();
    });
    await admin.query(`CREATE SCHEMA ${schema}`);
    await db.migrate();
    await db.query("INSERT INTO cloud_homes (id,name) VALUES ($1,'Дом')", [homeId]);
    await db.query(
      "INSERT INTO cloud_hubs (id,home_id,name,installation_id) VALUES ($1,$2,'Хаб',$3)",
      [hubId, homeId, randomUUID()],
    );
    await runtime.update(homeId, {
      enabled: true,
      baseRevision: 1,
      token: credential,
      chats: [{ chatId, name: '' }],
    });
    await runtime.start();
    while (first) await delay(10, undefined, { signal: t.signal });
    const tokenHash = createHash('sha256').update(credential).digest('hex');
    await db.query(
      'INSERT INTO cloud_notifications (id,home_id,hub_id,event_id,observed_at,message) VALUES ($1,$2,$3,$4,now(),$5)',
      [notificationId, homeId, hubId, randomUUID(), 'Тревога после сбоя'],
    );
    await db.query(
      `INSERT INTO cloud_telegram_deliveries (notification_id,home_id,chat_id,token_hash,next_attempt_at)
       VALUES ($1,$2,$3,$4,now()+interval '500 milliseconds')`,
      [notificationId, homeId, chatId, tokenHash],
    );
    const transact = db.transaction.bind(db);
    let loseResponse = true;
    db.transaction = async (operation) => {
      const result = await transact(operation);
      if (loseResponse) {
        loseResponse = false;
        throw new Error('Database connection lost after commit');
      }
      return result;
    };
    firstPoll.resolve([update]);
    while ((await runtime.snapshot(homeId)).status.state !== 'error')
      await delay(10, undefined, { signal: t.signal });
    await alarmReceived.promise;
    assert.deepEqual(sent, ['<b>Тревога после сбоя</b>']);
    assert.equal((await runtime.snapshot(homeId)).status.state, 'running');
    const recover = await CloudTelegramStore.open(db, masterKey, homeId);
    assert.equal(recover.cursor(), 501);
    assert.equal(recover.allowed(chatId), true);
  },
);

test('Telegram dispatch checks the current home and live PLC again at send and renders charts from hub history', async () => {
  const snapshot: HubSnapshot = {
    broker: { connected: true, error: null },
    devices: [
      {
        id: 'fcplcn-cloud-plc',
        name: 'Котельная',
        room: '',
        boardId: '',
        firmwareVersion: '',
        bootId: 'original-boot',
        status: 'online',
        online: true,
        connectionGeneration: 1,
        lastSeenAt: null,
        uptimeSec: 1,
        controllers: {
          lights: { kind: 'lights', fresh: true, receivedAt: '', data: { revision: 7 } },
        },
      },
    ],
    commands: [],
    product: { id: 'fcplcn', name: 'FCPLCn', fullName: 'Future City PLC Next' },
    mode: 'mqtt',
    now: '',
    scenes: { definitions: [], activeRun: null, runs: [] },
  };
  const first: CloudHubView = { online: true, lastSeenAt: null, sessionId: 's1', snapshot };
  let paired = 'hub-a',
    switchedDuringSend = false,
    revoked = false;
  const published: string[] = [];
  const bridge: CloudBridgeAPI = {
    snapshot: () => first,
    revoke() {},
    async request(hubId, method, path, body, actor, signal, authorize) {
      assert.equal(hubId, 'hub-a');
      assert.equal(signal?.aborted, false);
      assert.equal(actor.source, 'telegram');
      assert.equal(actor.userId, chatId);
      if (switchedDuringSend) paired = 'hub-b';
      await authorize!();
      published.push(path);
      if (method === 'POST') {
        assert.deepEqual(body?.target, { bootId: 'original-boot', baseRevision: 7 });
        return { status: 200, data: { status: 'applied' } };
      }
      assert.deepEqual(body, { period: 'day' });
      return {
        status: 200,
        data: {
          deviceName: 'Котельная',
          sensorName: 'Подача',
          period: 'day',
          points: [{ hour: new Date().toISOString(), temperatureC: 25, humidityPct: null }],
        },
      };
    },
  };
  const gateway = new CloudTelegramActions('home-a', { activeHub: async () => paired, bridge });
  let reset = 0;
  const context = {
    chatId,
    name: 'Хозяин',
    permitted: () => !revoked,
    signal: new AbortController().signal,
    resetMenus: () => {
      ++reset;
    },
  };
  await gateway.withChat(context, async () => {
    assert.equal(gateway.actions.snapshot().devices[0].id, 'fcplcn-cloud-plc');
    assert.equal(
      (await gateway.actions.command('fcplcn-cloud-plc', 'lights', 'one', true)).status,
      'applied',
    );
    const chart = await gateway.actions.meteoChart!('fcplcn-cloud-plc', 'supply', 'day');
    assert.deepEqual(chart?.photo.subarray(0, 8), Buffer.from('89504e470d0a1a0a', 'hex'));
    switchedDuringSend = true;
    await assert.rejects(
      gateway.actions.command('fcplcn-cloud-plc', 'lights', 'one', true),
      /Связь с хабом изменилась/,
    );
    revoked = true;
    await assert.rejects(
      gateway.actions.command('fcplcn-cloud-plc', 'lights', 'one', false),
      /Доступ Telegram отозван/,
    );
  });
  assert.deepEqual(published, [
    '/devices/fcplcn-cloud-plc/commands',
    '/devices/fcplcn-cloud-plc/meteo/supply/history',
  ]);
  await gateway.withChat(context, async () => {});
  assert.equal(reset, 2);
});

test('Telegram preserves the selected binding until the final send check', async () => {
  const id = 'fcplcn-boiler';
  const data = { revision: 7, enabled: true, commandRevisionVersion: 1 };
  const snapshot: HubSnapshot = {
    broker: { connected: true, error: null },
    devices: [
      {
        id,
        name: 'Котельная',
        room: '',
        boardId: '',
        firmwareVersion: '',
        bootId: 'original-boot',
        status: 'online',
        online: true,
        connectionGeneration: 1,
        lastSeenAt: null,
        uptimeSec: 1,
        controllers: {
          thermostats: { kind: 'thermostats', fresh: true, receivedAt: '', data },
          sockets: { kind: 'sockets', fresh: true, receivedAt: '', data },
          security: { kind: 'security', fresh: true, receivedAt: '', data },
        },
      },
    ],
    commands: [],
    product: { id: 'fcplcn', name: 'FCPLCn', fullName: 'Future City PLC Next' },
    mode: 'mqtt',
    now: '',
    scenes: { definitions: [], activeRun: null, runs: [] },
  };
  let rebind = false;
  const scene = {
    id: 'custom',
    name: 'Утро',
    description: '',
    actions: [
      { id: 'a', deviceId: id, controller: 'sockets' as const, itemId: 'one', value: true },
    ],
    revision: 1,
  };
  let restored = false;
  snapshot.scenes.definitions.push(scene);
  const published: unknown[] = [];
  const gateway = new CloudTelegramActions('home-a', {
    activeHub: async () => 'hub-a',
    bridge: {
      snapshot: () => ({
        online: true,
        sessionId: 's1',
        lastSeenAt: null,
        snapshot: structuredClone(snapshot),
      }),
      revoke() {},
      async request(_hubId, _method, _path, body, _actor, _signal, authorize) {
        if (rebind) {
          data.revision++;
          scene.revision++;
        }
        if (restored) scene.actions[0].itemId = 'two';
        await authorize!();
        published.push(body?.target ?? body);
        return { status: 200, data: { status: 'applied' } };
      },
    },
  });
  const chat = {
    chatId,
    name: 'Хозяин',
    permitted: () => true,
    signal: new AbortController().signal,
    resetMenus() {},
  };
  await gateway.withChat(chat, async () => {
    const target = { bootId: 'original-boot', baseRevision: 7 };
    const send = (kind: 'sockets' | 'thermostats') =>
      gateway.actions.command(id, kind, 'one', true, target);
    await send('sockets');
    await send('thermostats');
    const alarmTarget = { ...target, connectionGeneration: 1 };
    await gateway.actions.command(id, 'security', 'alarm', false, alarmTarget);
    snapshot.devices[0].connectionGeneration = 2;
    await assert.rejects(
      gateway.actions.command(id, 'security', 'alarm', false, alarmTarget),
      /Настройки модуля изменились/,
    );
    await gateway.actions.runScene('custom', undefined, 1);
    snapshot.scenes.runRevisionVersion = 1;
    await gateway.actions.runScene('custom', undefined, 1);
    rebind = true;
    await assert.rejects(
      async () => gateway.actions.runScene('custom', undefined, 1),
      /Сценарий изменён/,
    );
    data.revision = 7;
    await assert.rejects(send('sockets'), /Настройки модуля изменились/);
    rebind = false;
    await assert.rejects(send('thermostats'), /Настройки модуля изменились/);
    restored = true;
    await assert.rejects(
      async () => gateway.actions.runScene('custom', undefined, scene.revision),
      /Сценарий изменён/,
    );
    scene.actions[0].itemId = 'one';
    await assert.rejects(
      gateway.actions.setSceneSchedule!('custom', scene.revision, true),
      /Сценарий изменён/,
    );
    assert.deepEqual(published, [target, target, alarmTarget, {}, { baseRevision: 1 }]);
  });
});

test('Telegram rechecks the restored schedule before sending a pause or resume', async () => {
  const schedule = { enabled: true, paused: true, days: [1], time: '08:00', timeZone: 'UTC' };
  const scene = { id: 'custom', name: 'Утро', description: '', actions: [], revision: 3, schedule };
  const snapshot: HubSnapshot = {
    broker: { connected: true, error: null },
    devices: [],
    commands: [],
    product: { id: 'fcplcn', name: 'FCPLCn', fullName: 'Future City PLC Next' },
    mode: 'mqtt',
    now: '',
    scenes: { definitions: [scene], activeRun: null, runs: [] },
  };
  const published: unknown[] = [];
  let restore = () => {
    schedule.time = '02:00';
  };
  const gateway = new CloudTelegramActions('home-a', {
    activeHub: async () => 'hub-a',
    bridge: {
      snapshot: () => ({
        online: true,
        sessionId: 's1',
        lastSeenAt: null,
        snapshot: { ...snapshot, scenes: projectPublicScenes(snapshot.scenes, true) },
      }),
      revoke() {},
      async request(_hubId, _method, _path, body, _actor, _signal, authorize) {
        restore();
        await authorize!();
        published.push(body);
        return { status: 200, data: {} };
      },
    },
  });
  const chat = {
    chatId,
    name: 'Хозяин',
    permitted: () => true,
    signal: new AbortController().signal,
    resetMenus() {},
  };
  await gateway.withChat(chat, async () => {
    const set = (enabled: boolean) =>
      gateway.actions.setSceneSchedule!(scene.id, scene.revision, enabled);
    await assert.rejects(set(true), /Сценарий изменён/);
    restore = () => {
      schedule.paused = false;
    };
    await assert.rejects(set(true), /Сценарий изменён/);
    restore = () => {
      schedule.timeZone = 'Europe/Moscow';
    };
    await assert.rejects(set(false), /Сценарий изменён/);
    restore = () => {
      schedule.enabled = false;
    };
    await assert.rejects(set(false), /Сценарий изменён/);
    assert.deepEqual(published, []);
    schedule.enabled = true;
    restore = () => {};
    await set(false);
    assert.deepEqual(published, [{ baseRevision: 3, enabled: false }]);
  });
});

test('Telegram cameras use read-only home-scoped RPC and check access before returning JPEGs', async () => {
  const camera = { id: randomUUID(), name: 'Калитка' };
  const snapshotPath = `/cameras/${camera.id}/snapshot`;
  const jpeg = Buffer.from('ffd8ffe00000ffd9', 'hex');
  let encoded = jpeg.toString('base64');
  let paired = 'hub-a';
  let revokeOnReply = false;
  let switchOnReply = false;
  let permitted = true;
  const calls: string[] = [];
  const snapshot: HubSnapshot = {
    broker: { connected: true, error: null },
    devices: [],
    commands: [],
    product: { id: 'fcplcn', name: 'FCPLCn', fullName: 'Future City PLC Next' },
    mode: 'mqtt',
    now: '',
    scenes: { definitions: [], activeRun: null, runs: [] },
  };
  const gateway = new CloudTelegramActions('home-a', {
    activeHub: async (homeId) => {
      assert.equal(homeId, 'home-a');
      return paired;
    },
    bridge: {
      snapshot: () => ({ online: true, sessionId: 'running', lastSeenAt: null, snapshot }),
      revoke() {},
      async request(hubId, method, path, body, actor, signal, authorize) {
        assert.equal(hubId, 'hub-a');
        assert.equal(method, 'GET');
        assert.equal(body, undefined);
        assert.equal(actor.userId, chatId);
        assert.equal(actor.source, 'telegram');
        assert.equal(actor.role, 'viewer');
        assert.equal(signal?.aborted, false);
        assert.equal(cloudPermitted(actor, method, path, body), true);
        await authorize!();
        calls.push(path);
        if (path === '/cameras')
          return {
            status: 200,
            data: { cameras: [{ ...camera, settings: { host: '192.168.10.1' } }] },
          };
        assert.equal(path, snapshotPath);
        if (revokeOnReply) permitted = false;
        if (switchOnReply) paired = 'hub-b';
        return { status: 200, data: { jpeg: encoded } };
      },
    },
  });
  const { cameras, cameraSnapshot } = gateway.actions;
  assert.ok(cameras && cameraSnapshot);
  const chat = {
    chatId,
    name: 'Семья',
    permitted: () => permitted,
    signal: new AbortController().signal,
    resetMenus() {},
  };
  await assert.rejects(cameras(), /Доступ Telegram отозван/);
  await gateway.withChat(chat, async () => {
    assert.deepEqual(await cameras(), [camera]);
    assert.deepEqual(await cameraSnapshot(camera.id), jpeg);
    assert.deepEqual(await cameraSnapshot(camera.id), jpeg);
    assert.deepEqual(calls, ['/cameras', snapshotPath, snapshotPath]);
    await assert.rejects(cameraSnapshot(camera.id + '/../../bypass'), /Камера не найдена/);
    assert.equal(calls.length, 3);

    for (const invalid of ['invalid', encoded + '\n', 'A'.repeat(MAX_CAMERA_JPEG_BYTES * 2)]) {
      encoded = invalid;
      await assert.rejects(cameraSnapshot(camera.id), /некорректный снимок/);
    }
    encoded = jpeg.toString('base64');
    revokeOnReply = true;
    await assert.rejects(cameraSnapshot(camera.id), /Доступ Telegram отозван/);
    permitted = true;
    revokeOnReply = false;
    switchOnReply = true;
    await assert.rejects(cameraSnapshot(camera.id), /Связь с хабом изменилась/);
  });
  const telegram = { userId: chatId, role: 'viewer', source: 'telegram' } as const;
  assert.equal(cloudPermitted(telegram, 'GET', snapshotPath, { channel: 'other' }), false);
  assert.equal(cloudPermitted(telegram, 'GET', snapshotPath, { host: '192.168.10.1' }), false);
  assert.equal(cloudPermitted(telegram, 'POST', '/cameras/discover'), false);
  assert.equal(cloudPermitted({ ...telegram, role: 'owner' }, 'GET', '/cameras'), false);
});
