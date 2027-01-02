/**
 * @file backend.test.ts
 * @brief PostgreSQL-backed cloud auth, home isolation and private operation authorization.
 */
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, mkdir, writeFile, readFile, readdir, rmdir, rm } from 'node:fs/promises';
import { setTimeout as wait } from 'node:timers/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { AddressInfo } from 'node:net';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { HubSnapshot } from '../../hub/shared/types.js';
import type { TelegramView } from '../../hub/shared/telegram.js';
import type { CloudActor, CloudClaim, CloudHubView, CloudMethod } from '../../hub/shared/cloud.js';
import { cameraArchiveOptions, cameraRoute, cameraStreamGrant } from '../../hub/shared/cameras.js';
import {
  enqueueCloudNotifications,
  HubCloudNotifications,
} from '../../hub/server/cloud/notifications.js';
import { HubDatabase } from '../../hub/server/database.js';
import { defaultTelegramState } from '../../hub/server/telegram/store.js';
import { CloudDatabase } from '../server/db.js';
import { createCloudServer } from '../server/http.js';
import { CloudBridgeError } from '../server/bridge.js';
import { CloudHubRepository } from '../server/storage/hubs.js';
import { insertCloudNotifications } from '../server/storage/notification-insert.js';
import { loadCloudConfig, type CloudConfig } from '../server/config.js';
import { totp } from '../server/totp.js';
import type {
  AdminUserCreate,
  AdminUsersView,
  AdminUserView,
  CloudSession,
  HomeView,
} from '../shared/api.js';
import { deferred } from './deferred.js';
import homeIllustrations from '../shared/home-illustrations.json' with { type: 'json' };

const databaseUrl = process.env.FCPLCN_CLOUD_TEST_DATABASE_URL;
const options = { skip: !databaseUrl, timeout: 30000 };
const product = { name: 'FCPLCn', fullName: 'Future City PLC Next', id: 'fcplcn' };

test(
  'Telegram settings and paired-hub migration are isolated by home and never return credentials',
  options,
  async (t) => {
    const f = await fixture(t);
    const home = await f.home();
    const other = await f.home('Другой дом');
    const hub = await f.claim(home.id);
    const installationId = (
      await f.db.query('SELECT installation_id FROM cloud_hubs WHERE id=$1', [hub.hubId])
    ).rows[0].installation_id;
    const token = '987654321:' + 'A'.repeat(35);
    const state = defaultTelegramState();
    state.config = {
      revision: 3,
      enabled: false,
      token,
      chats: [
        { chatId: '123456789', label: 'Получатель', name: '', username: '', lastSeenAt: null },
      ],
    };
    state.cursor = { tokenHash: createHash('sha256').update(token).digest('hex'), updateId: 40 };
    const origin = 'http://127.0.0.1:' + (f.server.address() as AddressInfo).port;
    const transfer = (password: string, install = installationId) =>
      fetch(origin + '/api/v1/hubs/telegram/import', {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + password, 'Content-Type': 'application/json' },
        body: JSON.stringify({ hubId: hub.hubId, installationId: install, state }),
      });
    const settings = `/api/v1/homes/${home.id}/telegram`;
    const view = (path = settings) =>
      f.owner.call(path).then((out) => out.json() as Promise<TelegramView>);
    assert.equal((await f.client().call(settings)).status, 401);
    assert.equal((await view()).config.tokenConfigured, false);
    assert.equal((await transfer('a'.repeat(40))).status, 401);
    assert.equal((await transfer(hub.broker.password, 'wrong_installation_id')).status, 401);
    assert.equal((await f.db.query('SELECT 1 FROM cloud_telegram_settings')).rowCount, 0);

    const response = await transfer(hub.broker.password);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { ok: true, status: 'imported' });
    const current = await f.owner.call(settings);
    assert.equal(current.headers.get('cache-control'), 'no-store');
    const publicView = await current.text();
    assert.ok(!publicView.includes(token));
    assert.equal(JSON.parse(publicView).config.chats[0].name, 'Получатель');
    assert.equal((await view(`/api/v1/homes/${other.id}/telegram`)).config.tokenConfigured, false);
    const stored = (
      await f.db.query('SELECT state FROM cloud_telegram_settings WHERE home_id=$1', [home.id])
    ).rows[0].state;
    assert.ok(!JSON.stringify(stored).includes(token));
    const edit = {
      baseRevision: 3,
      enabled: false,
      chats: [{ chatId: '123456789', name: 'Изменено в облаке' }],
    };
    assert.equal(
      (await f.owner.call(settings, edit, 'POST', 'https://external.invalid')).status,
      403,
    );
    assert.equal((await f.owner.call(settings, edit)).status, 200);
    assert.equal((await f.owner.call(settings, edit)).status, 409);
    assert.equal((await f.owner.call(settings + '/test', { token })).status, 400);
    assert.deepEqual(await transfer(hub.broker.password).then((out) => out.json()), {
      ok: true,
      status: 'imported',
    });
    assert.equal((await view()).config.chats[0].name, 'Изменено в облаке');

    const invite = await f.invite(home.id, 'operator');
    const operator = f.client();
    await operator.session(
      await operator.call('/api/v1/invites/accept', {
        token: invite,
        email: 'member@example.test',
        name: 'Оператор',
        password: 'Member-password-123',
      }),
    );
    assert.equal((await operator.call(settings)).status, 403);
  },
);

test(
  'a durable pending intent exists before actuation and completes in the same row',
  options,
  async (t) => {
    const f = await fixture(t),
      home = await f.home();
    await f.claim(home.id);
    let intentId: string | undefined;
    f.duringRequest(async () => {
      const entries = (
        await f.db.query(
          'SELECT id,status,actor_id,detail FROM cloud_audit WHERE home_id=$1 AND operation=$2',
          [home.id, 'POST /devices/fcplcn-test/commands'],
        )
      ).rows;
      assert.equal(entries.length, 1);
      assert.equal(entries[0].status, 'pending');
      assert.equal(entries[0].actor_id, f.ownerSession.user!.id);
      assert.equal(entries[0].detail, null);
      intentId = entries[0].id;
    });
    const result = await f.owner.call(`/api/v1/homes/${home.id}/hub/devices/fcplcn-test/commands`, {
      controller: 'sockets',
      itemId: 'outlet',
      value: true,
    });
    assert.equal(result.status, 200);
    assert.ok(intentId);
    const entries = (
      await f.db.query('SELECT id,status FROM cloud_audit WHERE home_id=$1 AND operation=$2', [
        home.id,
        'POST /devices/fcplcn-test/commands',
      ])
    ).rows;
    assert.deepEqual(entries, [{ id: intentId, status: 'confirmed' }]);
  },
);

test(
  'a failed intent commit prevents dispatch and a restart marks unfinished intents unknown',
  options,
  async (t) => {
    const f = await fixture(t),
      home = await f.home();
    await f.claim(home.id);
    const intentId = await f.server.homes.audit(
      home.id,
      f.ownerSession.user!.id,
      'POST /devices/fcplcn-test/commands',
      'hub',
      'pending',
    );
    await f.server.homes.recoverPendingAudit();
    const recovered = (
      await f.db.query('SELECT status,detail FROM cloud_audit WHERE id=$1', [intentId])
    ).rows[0];
    assert.equal(recovered.status, 'unknown');
    assert.match(recovered.detail, /перезапущен/);
    await f.db.query(
      "ALTER TABLE cloud_audit ADD CONSTRAINT reject_pending CHECK (status <> 'pending')",
    );
    const before = f.requests.length;
    const result = await f.owner.call(`/api/v1/homes/${home.id}/hub/devices/fcplcn-test/commands`, {
      controller: 'sockets',
      itemId: 'outlet',
      value: true,
    });
    assert.equal(result.status, 503);
    assert.equal(
      f.requests.length,
      before,
      'Without durable intent no external mutation is attempted',
    );
    assert.equal(
      (await f.db.query('SELECT status FROM cloud_audit WHERE id=$1', [intentId])).rows[0].status,
      'unknown',
    );
  },
);

test(
  'a failed audit update preserves the PLC acknowledgement and retries only the journal write',
  options,
  async (t) => {
    const f = await fixture(t),
      home = await f.home();
    await f.claim(home.id);
    await f.db.query(
      "ALTER TABLE cloud_audit ADD CONSTRAINT reject_confirmed CHECK (status <> 'confirmed') NOT VALID",
    );
    const path = `/api/v1/homes/${home.id}/hub/devices/fcplcn-test/commands`;
    const before = f.requests.length;
    const reply = await f.owner.call(path, {
      controller: 'sockets',
      itemId: 'outlet',
      value: true,
    });
    assert.equal(reply.status, 200);
    assert.equal(f.requests.length, before + 1);
    const status = async () =>
      (
        await f.db.query('SELECT status FROM cloud_audit WHERE home_id=$1 AND operation=$2', [
          home.id,
          'POST /devices/fcplcn-test/commands',
        ])
      ).rows[0]?.status;
    assert.equal(await status(), 'pending');
    await f.db.query('ALTER TABLE cloud_audit DROP CONSTRAINT reject_confirmed');
    for (let attempt = 0; attempt < 60 && (await status()) === 'pending'; attempt++)
      await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(await status(), 'confirmed');
    assert.equal(f.requests.length, before + 1);
  },
);

test(
  'the journal distinguishes a known unsent refusal from an unconfirmed sent command',
  options,
  async (t) => {
    const f = await fixture(t),
      home = await f.home();
    await f.claim(home.id);
    const path = `/api/v1/homes/${home.id}/hub/devices/fcplcn-test/commands`;
    f.duringRequest(async () => {
      throw new CloudBridgeError('Запрос не отправлен', 503, false);
    });
    assert.equal(
      (await f.owner.call(path, { controller: 'sockets', itemId: 'outlet', value: true })).status,
      503,
    );
    f.duringRequest(async () => {
      throw new CloudBridgeError('Ответ не получен', 504, true);
    });
    assert.equal(
      (await f.owner.call(path, { controller: 'sockets', itemId: 'outlet', value: false })).status,
      504,
    );
    const rows = (
      await f.db.query(
        'SELECT status FROM cloud_audit WHERE home_id=$1 AND operation=$2 ORDER BY created_at',
        [home.id, 'POST /devices/fcplcn-test/commands'],
      )
    ).rows;
    assert.deepEqual(
      rows.map((row) => row.status),
      ['rejected', 'unknown'],
    );
  },
);
test(
  'a scene with an indeterminate disk commit stays unknown in the cloud journal',
  options,
  async (t) => {
    const f = await fixture(t);
    const home = await f.home();
    await f.claim(home.id);
    const data = { unknown: true, error: 'Результат сохранения режима охраны неизвестен.' };
    t.mock.method(f.bridge, 'request', async () => ({ status: 503, data }));
    const route = '/scenes/home/run';
    const result = await f.owner.call(`/api/v1/homes/${home.id}/hub${route}`, { baseRevision: 1 });
    assert.equal(result.status, 503);
    assert.deepEqual(await result.json(), data);
    const audit = await f.db.query(
      'SELECT status FROM cloud_audit WHERE home_id=$1 AND operation=$2',
      [home.id, 'POST ' + route],
    );
    assert.deepEqual(audit.rows, [{ status: 'unknown' }]);
  },
);

/** @brief Construct a hub observation for cloud API integration tests. */
function snapshot(): HubSnapshot {
  return {
    product,
    mode: 'demo',
    now: new Date().toISOString(),
    broker: { connected: true, error: null },
    commands: [],
    devices: [
      {
        id: 'fcplcn-test',
        name: 'Гостиная',
        room: 'Дом',
        boardId: 'fcplcn-161608-1v0',
        firmwareVersion: 'test',
        bootId: 'test-boot',
        status: 'online',
        online: true,
        lastSeenAt: new Date().toISOString(),
        uptimeSec: 100,
        controllers: {
          sockets: {
            kind: 'sockets',
            fresh: true,
            receivedAt: new Date().toISOString(),
            data: {
              enabled: true,
              items: [{ id: 'outlet', name: 'Розетка', actual: false, available: true }],
            },
          },
        },
      },
    ],
    scenes: {
      definitions: [
        { id: 'home', name: 'Я дома', description: '', revision: 1, actions: [] },
        {
          id: 'prepare',
          name: 'Готовлюсь',
          description: '',
          revision: 1,
          actions: [
            {
              id: 'arm',
              deviceId: 'fcplcn-test',
              controller: 'security',
              itemId: 'alarm',
              value: true,
            },
          ],
        },
      ],
      activeRun: null,
      runs: [],
    },
  };
}
/** @brief Start disposable cloud services for a test case. */
async function fixture(t: TestContext, defaultAdmin = false) {
  const schema = 'cloud_test_' + randomBytes(8).toString('hex');
  const admin = new CloudDatabase(databaseUrl!);
  await admin.query(`CREATE SCHEMA ${schema}`);
  const db = new CloudDatabase(databaseUrl!, { schema });
  await db.migrate(await readFile(resolve('server/migrations/001_initial.sql'), 'utf8'));
  const directory = await mkdtemp(join(tmpdir(), 'fcplcn-cloud-backend-'));
  const webDir = join(directory, 'web'),
    portalDir = join(directory, 'portal'),
    plcDir = join(directory, 'plc');
  await Promise.all([mkdir(webDir), mkdir(portalDir), mkdir(plcDir)]);
  await writeFile(join(webDir, 'index.html'), '<h1>FCPLCn</h1>');
  await writeFile(
    join(portalDir, 'index.html'),
    '<html><head><meta name="fcplcn-hub-api-base" content="__FCPLCN_HUB_API_BASE__"><meta name="fcplcn-csrf-token" content="__FCPLCN_CSRF_TOKEN__"><meta name="fcplcn-cloud-role" content="__FCPLCN_CLOUD_ROLE__"></head></html>',
  );
  await writeFile(
    join(plcDir, 'index.html'),
    '<html><head><meta name="fcplcn-api-base" content="__FCPLCN_API_BASE__"></head></html>',
  );
  const config: CloudConfig = {
    host: '127.0.0.1',
    port: 4100,
    publicOrigin: 'http://127.0.0.1:4100',
    secureCookies: false,
    databaseUrl: databaseUrl!,
    setupKey: 'test-setup-' + randomBytes(24).toString('hex'),
    masterKey: randomBytes(32),
    dataDir: directory,
    brokerUrl: 'mqtts://127.0.0.1:8883',
    mqttUsername: 'test',
    mqttPassword: 'test-credential',
    publicBrokerUrl: 'mqtts://127.0.0.1:8883',
    allowInsecureLoopback: false,
  };
  const views = new Map<string, CloudHubView>(),
    credentials = new Map<string, string>(),
    requests: {
      hubId: string;
      method: CloudMethod;
      path: string;
      body?: Record<string, unknown>;
      actor: CloudActor;
    }[] = [];
  let duringRequest: (() => Promise<void>) | null = null;
  let duringBrokerProvision: ((id: string) => Promise<void>) | undefined;
  let duringBrokerRevoke: ((id: string) => Promise<void>) | undefined;
  const bridge = {
    snapshot: (id: string) =>
      views.get(id) || { online: false, sessionId: null, lastSeenAt: null, snapshot: null },
    revoke: (id: string) => {
      views.delete(id);
    },
    async request(
      hubId: string,
      method: CloudMethod,
      path: string,
      body: Record<string, unknown> | undefined,
      actor: CloudActor,
    ) {
      requests.push({ hubId, method, path, body, actor });
      if (duringRequest) await duringRequest();
      const camera = cameraRoute(method, path);
      if (camera?.kind === 'stream' && cameraStreamGrant(body))
        return { status: 202, data: { id: body.id } };
      if (camera?.kind === 'playback-profiles')
        return {
          status: 200,
          data: {
            channel: 'main',
            profiles: [
              { id: 'main', name: 'Основной поток' },
              { id: 'sub', name: 'Дополнительный поток' },
            ],
          },
        };
      if (camera?.kind === 'archive' && body && cameraArchiveOptions(body))
        return {
          status: 200,
          data: { ...body, intervals: [{ startAt: body.from, endAt: body.to }] },
        };
      return {
        status: 200,
        data: path.includes('/config/backup')
          ? { secret: 'private-network-and-account-backup' }
          : { ok: true },
      };
    },
  };
  const issuedCredentials = (id: string, password: string) => ({
    username: id,
    password,
    brokerUrl: config.publicBrokerUrl,
  });
  const broker = {
    credentials: issuedCredentials,
    async provision(id: string, password = randomBytes(32).toString('base64url')) {
      credentials.set(id, password);
      await duringBrokerProvision?.(id);
      return issuedCredentials(id, password);
    },
    async revoke(id: string) {
      await duringBrokerRevoke?.(id);
      credentials.delete(id);
    },
  };
  const serverOptions = {
    config,
    db,
    product,
    bridge,
    broker,
    webDir,
    portalDir,
    plcDir,
  };
  let server = createCloudServer(serverOptions);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  let base = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await db.close();
    await admin.query(`DROP SCHEMA ${schema} CASCADE`);
    await admin.close();
    await rm(directory, { recursive: true, force: true });
  });
  function client() {
    let cookie = '',
      csrf = '';
    return {
      cookie: () => cookie,
      async call(
        path: string,
        data?: unknown,
        method = data === undefined ? 'GET' : 'POST',
        origin = base,
        withCSRF = true,
      ) {
        return fetch(base + path, {
          method,
          headers: {
            ...(cookie ? { Cookie: cookie } : {}),
            ...(data === undefined ? {} : { 'Content-Type': 'application/json' }),
            Origin: origin,
            ...(withCSRF && csrf ? { 'X-FCPLCN-CSRF': csrf } : {}),
          },
          ...(data === undefined ? {} : { body: JSON.stringify(data) }),
        });
      },
      async session(response: Response) {
        const data = (await response.json()) as CloudSession;
        const header = response.headers.get('set-cookie');
        if (header) cookie = header.split(';')[0];
        csrf = data.csrfToken || '';
        return data;
      },
    };
  }
  const owner = client();
  const bootstrap = defaultAdmin
    ? await owner.call('/api/v1/auth/login', { username: 'admin', password: '' })
    : await owner.call('/api/v1/auth/setup', {
        setupKey: config.setupKey,
        email: 'owner@example.test',
        name: 'Владелец',
        password: 'Owner-password-123',
      });
  assert.equal(bootstrap.status, defaultAdmin ? 200 : 201);
  const ownerSession = await owner.session(bootstrap);
  async function home(name = 'Дом') {
    const response = await owner.call('/api/v1/homes', { name });
    assert.equal(response.status, 201);
    return (await response.json()) as HomeView;
  }
  async function invite(
    homeId: string,
    role: 'owner' | 'operator' | 'viewer',
    securityControl = false,
    email = 'member@example.test',
  ) {
    const response = await owner.call(`/api/v1/homes/${homeId}/invites`, {
      role,
      securityControl,
      email,
    });
    assert.equal(response.status, 201);
    return ((await response.json()) as { token: string }).token;
  }
  async function claim(homeId: string) {
    const codeResponse = await owner.call(`/api/v1/homes/${homeId}/pairing`, {});
    assert.equal(codeResponse.status, 201);
    const { code } = (await codeResponse.json()) as { code: string };
    const anon = client();
    const response = await anon.call('/api/v1/hubs/claim', {
      code,
      installationId: 'installation_' + randomBytes(12).toString('hex'),
      name: 'Хаб дома',
    });
    assert.equal(response.status, 200);
    const data = (await response.json()) as {
      hubId: string;
      homeId: string;
      broker: { password: string };
    };
    views.set(data.hubId, {
      online: true,
      sessionId: 'wan-test',
      lastSeenAt: new Date().toISOString(),
      snapshot: snapshot(),
    });
    return { ...data, code };
  }
  return {
    db,
    schema,
    bridge,
    get server() {
      return server;
    },
    owner,
    ownerSession,
    client,
    home,
    invite,
    claim,
    views,
    credentials,
    requests,
    duringRequest(callback: () => Promise<void>) {
      duringRequest = callback;
    },
    duringBrokerProvision(callback?: (id: string) => Promise<void>) {
      duringBrokerProvision = callback;
    },
    duringBrokerRevoke(callback?: (id: string) => Promise<void>) {
      duringBrokerRevoke = callback;
    },
    config,
    async restart() {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      server = createCloudServer(serverOptions);
      await server.ready;
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      base = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
    },
  };
}

test(
  'a week of logs survives offline and restart without discarding home state',
  options,
  async (t) => {
    const f = await fixture(t);
    const home = await f.home();
    const { hubId } = await f.claim(home.id);
    const old = new Date(Date.now() - 8 * 86400_000).toISOString();
    const recent = new Date(Date.now() - 6 * 86400_000).toISOString();
    const source = f.views.get(hubId)!;
    const state = source.snapshot!;
    state.commands = [recent, old].map((createdAt) => ({
      id: randomUUID(),
      deviceId: 'fcplcn-test',
      controller: 'sockets',
      itemId: 'outlet',
      value: true,
      sequence: 1,
      status: 'applied',
      createdAt,
      completedAt: createdAt,
      error: null,
    }));
    state.outages = [old, recent, null].map((onlineAt) => ({
      id: randomUUID(),
      deviceId: 'fcplcn-test',
      deviceName: 'Гостиная',
      offlineAt: old,
      onlineAt,
      reason: 'timeout',
    }));
    state.scenes.runs = [recent, old].map((startedAt) => ({
      id: randomUUID(),
      sceneId: 'home',
      name: 'Я дома',
      status: 'completed',
      startedAt,
      completedAt: startedAt,
      results: [],
    }));
    state.scenes.scheduler = {
      running: true,
      error: null,
      events: [old, recent].map((dueAt) => ({
        sceneId: 'home',
        name: 'Я дома',
        dueAt,
        status: 'started',
        reason: null,
      })),
    };
    const check = (view: HubSnapshot) => {
      assert.equal(view.devices[0].id, 'fcplcn-test');
      assert.equal(view.scenes.definitions.length, state.scenes.definitions.length);
      assert.deepEqual(
        view.commands.map((row) => row.createdAt),
        [recent],
      );
      assert.deepEqual(
        view.outages?.map((row) => row.onlineAt),
        [recent, null],
      );
      assert.deepEqual(
        view.scenes.runs.map((row) => row.startedAt),
        [recent],
      );
      assert.deepEqual(
        view.scenes.scheduler?.events.map((row) => row.dueAt),
        [recent],
      );
    };
    const overview = async () =>
      (await (await f.owner.call(`/api/v1/homes/${home.id}/hub/overview`)).json()) as HubSnapshot;
    check(await overview());
    assert.equal(state.commands.length, 2);
    const saved = async () =>
      (await f.db.query('SELECT snapshot FROM cloud_hubs WHERE id=$1', [hubId])).rows[0].snapshot;
    await new CloudHubRepository(f.db).saveSnapshot(hubId, source);
    check(await saved());
    f.views.delete(hubId);
    // Simulate an existing installation with a cached snapshot from before the update.
    await f.db.query('UPDATE cloud_hubs SET snapshot=$1 WHERE id=$2', [state, hubId]);
    const expiredAudit = randomUUID();
    await f.db.query(
      "INSERT INTO cloud_audit (id,home_id,operation,target,status,created_at) VALUES ($1,$2,'old','hub','confirmed',$3)",
      [expiredAudit, home.id, old],
    );
    const history = await f.server.homes.history(f.ownerSession.user!.id, home.id);
    assert.ok(history.length && !history.some((entry) => entry.id === expiredAudit));
    check(await overview());
    await f.restart();
    check(await saved());
    check(await overview());
    assert.equal(
      (await f.db.query('SELECT id FROM cloud_audit WHERE id=$1', [expiredAudit])).rowCount,
      0,
    );
  },
);

test(
  'home illustrations migrate existing homes, stay scoped and survive relogin',
  options,
  async (t) => {
    const f = await fixture(t);
    const house = await f.home('Главный дом');
    const next = await f.home('Второй дом');
    assert.equal(house.illustration, 'house');

    // Emulate an installation from before the illustration column existed in this isolated schema.
    await f.db.query('ALTER TABLE cloud_homes DROP COLUMN illustration');
    await f.db.migrate();
    const path = '/api/v1/homes/' + house.id;
    const route = path + '/illustration';
    const detail = async (client: typeof f.owner = f.owner) =>
      ((await (await client.call(path)).json()) as { home: HomeView }).home;
    assert.deepEqual(await detail(), house);
    await assert.rejects(
      f.db.query("UPDATE cloud_homes SET illustration='svg' WHERE id=$1", [house.id]),
      { code: '23514' },
    );

    for (const payload of [
      {},
      { illustration: 42 },
      { illustration: null },
      { illustration: 'other' },
      { illustration: 'https://example.test/house.svg' },
      { illustration: '<svg />' },
      { illustration: '__proto__' },
      { illustration: 'garage', name: 'Подмена' },
    ]) {
      assert.equal((await f.owner.call(route, payload, 'PATCH')).status, 400);
    }
    assert.deepEqual(await detail(), house);
    for (const illustration of Object.keys(homeIllustrations)) {
      const changed = await f.owner.call(route, { illustration }, 'PATCH');
      assert.equal(changed.status, 200);
      assert.deepEqual(await changed.json(), { home: { ...house, illustration } });
    }
    const saved = { ...house, illustration: 'village' };
    assert.equal(
      (await f.owner.call(route, { illustration: saved.illustration }, 'PATCH')).status,
      200,
    );
    assert.deepEqual(await detail(), saved);
    assert.equal((await f.owner.call('/api/v1/auth/logout', {})).status, 200);
    await f.db.migrate();
    await f.restart();
    const again = f.client();
    const login = await again.call('/api/v1/auth/login', {
      email: 'owner@example.test',
      password: 'Owner-password-123',
    });
    assert.equal(login.status, 200);
    await again.session(login);
    assert.deepEqual(await detail(again), saved);
    const list = await again.call('/api/v1/homes');
    assert.deepEqual(await list.json(), { homes: [saved, next] });
    const renamed = await again.call(path, { name: 'Дача' }, 'PATCH');
    assert.deepEqual(await renamed.json(), { ...saved, name: 'Дача' });
  },
);

test(
  'changing the illustration requires CSRF and cloud administration for this particular home',
  options,
  async (t) => {
    const f = await fixture(t);
    const home = await f.home();
    const other = await f.home('Дача');
    const path = '/api/v1/homes/' + home.id;
    const route = path + '/illustration';
    const payload = { illustration: 'greenhouse' };
    const client = f.client();
    assert.equal((await client.call(route, payload, 'PATCH')).status, 401);
    assert.equal((await f.owner.call(route, payload, 'PATCH', undefined, false)).status, 403);
    const token = await f.invite(home.id, 'owner');
    const accepted = await client.call('/api/v1/invites/accept', {
      token,
      email: 'member@example.test',
      name: 'Владелец',
      password: 'Member-password-123',
    });
    const session = await client.session(accepted);
    const memberId = session.user!.id;
    assert.equal((await client.call(route, payload, 'PATCH')).status, 403);
    const access = '/api/v1/admin/users/' + memberId;
    const changeAdmin = (isAdmin: boolean) =>
      f.owner.call(access, { isAdmin, notificationsEnabled: true, homeIds: [home.id] }, 'PATCH');
    assert.equal((await changeAdmin(true)).status, 200);
    assert.equal(
      (await client.call('/api/v1/homes/' + other.id + '/illustration', payload, 'PATCH')).status,
      404,
    );
    assert.equal((await client.call(route, payload, 'PATCH')).status, 200);
    assert.equal((await changeAdmin(false)).status, 200);
    assert.equal((await client.call(route, { illustration: 'office' }, 'PATCH')).status, 403);
    const view = await client.call(path);
    assert.deepEqual(((await view.json()) as { home: HomeView }).home, {
      ...home,
      ...payload,
      canConfigure: false,
    });
  },
);

test(
  'tile layouts migrate existing memberships and reject conflicting saves',
  options,
  async (t) => {
    const f = await fixture(t);
    const house = await f.home();
    const other = await f.home('Дача');
    const route = '/api/v1/homes/' + house.id + '/tile-layout';
    const empty = { order: [], revision: 0 };
    await f.db.query('ALTER TABLE cloud_members DROP COLUMN tile_order, DROP COLUMN tile_revision');
    await f.db.migrate();
    assert.deepEqual(await (await f.owner.call(route)).json(), empty);

    const first = ['fcplcn-B16/lights/lamp-1', 'fcplcn-B16/security/alarm'];
    const second = [...first].reverse();
    const saves = await Promise.all(
      [first, second].map((order) => f.owner.call(route, { order, revision: 0 }, 'PATCH')),
    );
    assert.deepEqual(saves.map((response) => response.status).sort(), [200, 409]);
    const winner = saves[0].status === 200 ? 0 : 1;
    const saved = { order: [first, second][winner], revision: 1 };
    assert.deepEqual(await saves[winner].json(), saved);
    assert.equal((await f.owner.call(route, empty, 'PATCH')).status, 409);
    assert.deepEqual(
      await (await f.owner.call('/api/v1/homes/' + other.id + '/tile-layout')).json(),
      empty,
    );
    await f.db.migrate();
    await f.restart();
    const again = f.client();
    await again.session(
      await again.call('/api/v1/auth/login', {
        email: 'owner@example.test',
        password: 'Owner-password-123',
      }),
    );
    assert.deepEqual(await (await again.call(route)).json(), saved);
    assert.deepEqual(await (await again.call(route, { order: [], revision: 1 }, 'PATCH')).json(), {
      order: [],
      revision: 2,
    });
    assert.deepEqual(f.requests, []);
  },
);

test('viewers can arrange only their own tiles until membership is revoked', options, async (t) => {
  const f = await fixture(t);
  const house = await f.home();
  const other = await f.home('Другой дом');
  const path = '/api/v1/homes/' + house.id;
  const route = path + '/tile-layout';
  const data = { order: ['fcplcn-test/heating/automation'], revision: 0 };
  const viewer = f.client();
  assert.equal((await viewer.call(route)).status, 401);
  assert.equal((await viewer.call(route, data, 'PATCH')).status, 401);
  const accepted = await viewer.call('/api/v1/invites/accept', {
    token: await f.invite(house.id, 'viewer'),
    email: 'member@example.test',
    name: 'Наблюдатель',
    password: 'Member-password-123',
  });
  const session = await viewer.session(accepted);
  const portal = await viewer.call(path + '/hub/session');
  const user = (await portal.json()) as { cloudUserId: string; csrfToken: string };
  assert.equal(user.cloudUserId, session.user!.id);
  assert.ok(user.csrfToken === session.csrfToken);
  // An old portal tab must not load or edit the owner's layout after another login.
  for (const method of ['GET', 'PATCH']) {
    const stale = await fetch(new URL(route, portal.url), {
      method,
      headers: { Cookie: f.owner.cookie(), 'X-FCPLCN-CSRF': user.csrfToken },
    });
    assert.equal(stale.status, 403);
  }
  assert.equal((await viewer.call(path + '/hub/tile-layout')).status, 404);
  assert.equal((await viewer.call(path + '/hub/tile-layout', data, 'PATCH')).status, 404);
  const forbidden = '/api/v1/homes/' + other.id + '/tile-layout';
  assert.equal((await viewer.call(forbidden)).status, 404);
  assert.equal((await viewer.call(forbidden, data, 'PATCH')).status, 404);
  assert.equal((await viewer.call(route, data, 'PATCH', undefined, false)).status, 403);
  assert.equal(
    (await viewer.call(route, { ...data, userId: f.ownerSession.user!.id }, 'PATCH')).status,
    400,
  );
  const saved = { ...data, revision: 1 };
  assert.deepEqual(await (await viewer.call(route, data, 'PATCH')).json(), saved);
  assert.deepEqual(await (await viewer.call(route)).json(), saved);
  assert.deepEqual(
    await (await viewer.call(route, undefined, 'GET', undefined, false)).json(),
    saved,
  );
  assert.deepEqual(await (await f.owner.call(route)).json(), { order: [], revision: 0 });
  const member = path + '/members/' + session.user!.id;
  assert.equal((await f.owner.call(member, {}, 'DELETE')).status, 200);
  assert.equal((await viewer.call(route)).status, 404);
  assert.equal((await viewer.call(route, saved, 'PATCH')).status, 404);
  const token = await f.invite(house.id, 'operator');
  assert.equal((await viewer.call('/api/v1/invites/accept', { token })).status, 200);
  assert.deepEqual(await (await viewer.call(route)).json(), { order: [], revision: 0 });
  assert.deepEqual(f.requests, []);
});

test(
  'tile layouts cannot be saved after the session is revoked during an upload',
  options,
  async (t) => {
    const f = await fixture(t);
    const home = await f.home();
    const auth = f.server.auth;
    const session = auth.session.bind(auth);
    auth.session = async (...args) => {
      const current = await session(...args);
      if (current)
        await f.db.query('DELETE FROM cloud_sessions WHERE token_hash=$1', [current.tokenHash]);
      return current;
    };
    const route = '/api/v1/homes/' + home.id + '/tile-layout';
    const patch = await f.owner.call(route, { order: [], revision: 0 }, 'PATCH');
    assert.equal(patch.status, 401);
    assert.deepEqual(await f.server.homes.tileLayout(f.ownerSession.user!.id, home.id), {
      order: [],
      revision: 0,
    });
  },
);

test(
  'tile layouts accept up to 2048 unique desktop IDs with a bounded JSON body',
  options,
  async (t) => {
    const f = await fixture(t);
    const route = '/api/v1/homes/' + (await f.home()).id + '/tile-layout';
    const kinds = [
      'lights',
      'sockets',
      'thermostats',
      'meteo',
      'irrigation',
      'security',
      'tanks',
      'leaks',
      'power',
      'heating',
    ];
    const order = Array.from(
      { length: 2048 },
      (_, i) =>
        'fcplcn-' +
        'A'.repeat(96) +
        '/' +
        kinds[i % kinds.length] +
        '/' +
        String(i).padStart(32, '_'),
    );
    const id = order[0];
    for (const invalid of [
      {},
      { order: [] },
      { revision: 0 },
      { order: id, revision: 0 },
      { order: [null], revision: 0 },
      { order: [id, id], revision: 0 },
      { order: [...order, 'fcplcn-test/meteo/one'], revision: 0 },
      ...[-1, 0.5, '0', null, 2147483647, Number.MAX_SAFE_INTEGER].map((revision) => ({
        order: [],
        revision,
      })),
      ...[
        id + '0',
        'fcplcn-test/meteo/../',
        'fcplcn-B16/cameras/1',
        'fcplcn-/power/x',
        'other/lights/a',
        'fcplcn-x/lights/',
        'fcplcn-x/lights/a\n',
        id.replace('fcplcn-', 'fcplcn-X'),
      ].map((value) => ({ order: [value], revision: 0 })),
    ]) {
      assert.equal((await f.owner.call(route, invalid, 'PATCH')).status, 400);
    }
    const large = { order: ['x'.repeat(384 * 1024)], revision: 0 };
    assert.equal((await f.owner.call(route, large, 'PATCH')).status, 413);
    const response = await f.owner.call(route, { order, revision: 0 }, 'PATCH');
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { order, revision: 1 });
    assert.deepEqual(await (await f.owner.call(route)).json(), { order, revision: 1 });
  },
);

const updatePath = '/api/v1/system/update';
/** @brief Prepare a controlled web update state for the API. */
async function updateFixture(t: TestContext, defaultAdmin = false) {
  const f = await fixture(t, defaultAdmin);
  const root = f.config.dataDir;
  const current = 'a'.repeat(40),
    version = 'b'.repeat(40),
    nonce = '1'.repeat(32);
  const host = loadCloudConfig({
    FCPLCN_CLOUD_DATABASE_URL: f.config.databaseUrl,
    FCPLCN_CLOUD_MQTT_USERNAME: f.config.mqttUsername,
    FCPLCN_CLOUD_MQTT_PASSWORD: f.config.mqttPassword,
    FCPLCN_CLOUD_DATA_DIR: root,
    FCPLCN_CLOUD_UPDATE_DIR: root,
    FCPLCN_CLOUD_VERSION: '0.1.52',
    FCPLCN_CLOUD_RELEASE: current,
  });
  f.config.webUpdateDir = host.webUpdateDir;
  f.config.release = host.release;
  f.config.cloudVersion = host.cloudVersion;
  await f.restart();
  const requests = join(root, 'requests');
  await mkdir(requests);
  await mkdir(join(root, 'status'));
  const report = (changes: Record<string, unknown> = {}) =>
    writeFile(
      join(root, 'status/state.json'),
      JSON.stringify({
        role: 'cloud',
        status: 'available',
        current,
        version,
        nonce,
        availableVersion: '0.1.53',
        private: 'never expose this',
        ...changes,
      }),
    );
  async function signal(name: string) {
    for (let i = 0; i < 250 && !(await readdir(requests)).length; i++) await wait(10);
    assert.deepEqual(await readdir(requests), [name]);
    await rmdir(join(requests, name));
  }
  await report();
  return { f, current, version, nonce, requests, report, signal };
}

test(
  'technical logs are installation-wide and never readable by home owners',
  options,
  async (t) => {
    const f = await fixture(t);
    const home = await f.home();
    const member = f.client();
    await member.session(
      await member.call('/api/v1/invites/accept', {
        token: await f.invite(home.id, 'owner'),
        email: 'member@example.test',
        name: 'Владелец дома',
        password: 'Member-password-123',
      }),
    );
    const date = new Date().toISOString().slice(0, 10);
    const dir = join(f.config.dataDir, 'logs');
    await mkdir(dir);
    await writeFile(join(dir, date + '.log'), 'test\n');
    const api = '/api/v1/system/logs';
    for (const route of [api, api + '/' + date, api + '/' + date + '?download=1']) {
      assert.equal((await f.client().call(route)).status, 401);
      assert.equal((await member.call(route)).status, 403);
      const response = await f.owner.call(route);
      assert.equal(response.status, 200);
      assert.match(response.headers.get('cache-control')!, /no-store/);
      if (route === api) assert.deepEqual(await response.json(), { files: [{ date, size: 5 }] });
      else assert.equal(await response.text(), 'test\n');
    }
  },
);

test(
  'only cloud administrators can check this installation and approve an exact version with MFA',
  options,
  async (t) => {
    const { f, current, version, nonce, requests, report, signal } = await updateFixture(t);
    const install = updatePath + '/install',
      check = updatePath + '/check';
    const proof = { adminPassword: 'Owner-password-123', version };
    const view = async () =>
      (await (await f.owner.call(updatePath)).json()) as Record<string, unknown>;
    assert.equal((await f.client().call(updatePath)).status, 401);
    const home = await f.home();
    const localOwner = f.client();
    const member = await localOwner.session(
      await localOwner.call('/api/v1/invites/accept', {
        token: await f.invite(home.id, 'owner'),
        email: 'member@example.test',
        name: 'Владелец дома',
        password: 'Member-password-123',
      }),
    );
    assert.equal(member.user?.isAdmin, false);
    assert.equal((await localOwner.call(updatePath)).status, 403);
    assert.equal((await localOwner.call(check, {})).status, 403);
    assert.equal((await localOwner.call(install, proof)).status, 403);
    assert.equal((await f.owner.call(check, {}, 'POST', undefined, false)).status, 403);
    assert.equal((await f.owner.call(install, proof, 'POST', 'https://other.invalid')).status, 403);
    assert.equal((await f.owner.call(install, { ...proof, repo: 'other' })).status, 400);
    await report({ role: undefined });
    assert.equal((await view()).status, 'disabled');
    await report({ role: 'hub' });
    assert.equal((await view()).status, 'disabled');
    assert.equal((await f.owner.call(check, {})).status, 409);
    await report();
    assert.deepEqual(await view(), {
      current,
      version,
      status: 'available',
      currentVersion: '0.1.52',
      availableVersion: '0.1.53',
    });
    const next = '2'.repeat(32);
    const checking = f.owner.call(check, {});
    await signal('check-' + nonce);
    await report({ nonce: next });
    assert.equal((await checking).status, 202);
    assert.equal((await f.owner.call(check, {})).status, 429);
    const enrollment = await f.owner.call('/api/v1/auth/totp/setup', {
      password: proof.adminPassword,
    });
    const { secret } = (await enrollment.json()) as { secret: string };
    const confirmed = await f.owner.call('/api/v1/auth/totp/confirm', { code: totp(secret) });
    assert.equal(confirmed.status, 200);
    const approve = { ...proof, code: totp(secret) };
    assert.equal((await f.owner.call(install, { ...approve, adminPassword: 'wrong' })).status, 403);
    assert.equal((await f.owner.call(install, proof)).status, 403);
    assert.equal((await f.owner.call(install, { ...proof, code: 'stale' })).status, 403);
    assert.equal((await f.owner.call(install, { ...approve, version: current })).status, 409);
    assert.deepEqual(await readdir(requests), []);
    const installing = f.owner.call(install, approve);
    await signal('install-' + next);
    await report({ job: next, status: 'updating', progress: 35 });
    const response = await installing;
    assert.equal(response.status, 202);
    assert.deepEqual(await response.json(), {
      current,
      version,
      status: 'updating',
      currentVersion: '0.1.52',
      availableVersion: '0.1.53',
      job: next,
      progress: 35,
    });
    assert.equal((await f.owner.call(install, approve)).status, 409);
    await report({ current: version, status: 'done', job: next, progress: 100 });
    assert.equal((await view()).status, 'disabled');
    f.config.release = version;
    f.config.cloudVersion = '0.1.53';
    await f.restart();
    assert.equal((await view()).status, 'done');
    assert.deepEqual(await readdir(requests), []);
    assert.equal(f.requests.length, 0, 'Cloud server updates must never be routed to a home');
  },
);

test(
  'cloud updates require a nonempty admin password and throttle reauthentication',
  options,
  async (t) => {
    const { f, version, requests } = await updateFixture(t, true);
    const view = async () =>
      (await (await f.owner.call(updatePath)).json()) as Record<string, unknown>;
    const install = (adminPassword: string) =>
      f.owner.call(updatePath + '/install', { version, adminPassword });
    assert.equal((await view()).status, 'disabled');
    assert.equal((await f.owner.call(updatePath + '/check', {})).status, 403);
    assert.equal((await install('')).status, 403);
    await f.owner.session(
      await f.owner.call('/api/v1/auth/password', {
        currentPassword: '',
        password: 'My-new-password-123',
      }),
    );
    assert.equal((await view()).status, 'available');
    for (let i = 0; i < 5; i++) assert.equal((await install('bad')).status, 403);
    assert.equal((await install('My-new-password-123')).status, 429);
    assert.deepEqual(await readdir(requests), []);
  },
);

test(
  'default admin accepts an empty password once and edited account credentials survive actual server restart',
  options,
  async (t) => {
    const f = await fixture(t, true);
    assert.equal(f.ownerSession.user!.username, 'admin');
    assert.equal(f.ownerSession.user!.email, null);
    assert.equal(f.ownerSession.setupRequired, false);
    assert.equal((await f.db.query('SELECT count(*) FROM cloud_users')).rows[0].count, '1');
    const second = f.client();
    await second.session(
      await second.call('/api/v1/auth/login', { username: 'ADMIN', password: '' }),
    );
    assert.equal(
      (
        await f.owner.call('/api/v1/auth/account', {
          username: 'house-owner',
          currentPassword: 'wrong',
        })
      ).status,
      403,
    );
    const changed = await f.owner.call('/api/v1/auth/account', {
      username: 'House-Owner',
      name: 'Хозяин дома',
      currentPassword: '',
      password: 'New-owner-password-123',
    });
    assert.equal(changed.status, 200);
    const next = await f.owner.session(changed);
    assert.equal(next.user!.username, 'house-owner');
    assert.equal(next.user!.name, 'Хозяин дома');
    assert.notEqual(next.csrfToken, f.ownerSession.csrfToken);
    assert.equal(
      (await second.call('/api/v1/homes')).status,
      401,
      'Changing account credentials revokes every old session',
    );
    const before = (
      await f.db.query('SELECT id,username,password_hash,auth_version FROM cloud_users')
    ).rows;
    await f.restart();
    assert.deepEqual(
      (await f.db.query('SELECT id,username,password_hash,auth_version FROM cloud_users')).rows,
      before,
    );
    const fresh = f.client();
    assert.equal(
      (await fresh.call('/api/v1/auth/login', { username: 'admin', password: '' })).status,
      401,
    );
    assert.equal(
      (await fresh.call('/api/v1/auth/login', { username: 'house-owner', password: '' })).status,
      401,
    );
    const login = await fresh.call('/api/v1/auth/login', {
      username: 'house-owner',
      password: 'New-owner-password-123',
    });
    assert.equal(login.status, 200);
    await fresh.session(login);
    assert.equal((await fresh.call('/api/v1/homes', { name: 'Дом нового владельца' })).status, 201);
    assert.equal(
      (
        await fresh.call('/api/v1/auth/account', {
          username: 'another-owner',
          currentPassword: 'New-owner-password-123',
        })
      ).status,
      200,
      'Omitting password preserves its verifier',
    );
    assert.equal(
      (
        await f.client().call('/api/v1/auth/login', {
          username: 'another-owner',
          password: 'New-owner-password-123',
        })
      ).status,
      200,
    );
  },
);
test(
  'failed reservations and revocations reconcile without holding home locks or reusing a code',
  options,
  async (t) => {
    const f = await fixture(t);
    const home = await f.home();
    const ownerId = f.ownerSession.user!.id;
    const { code } = await f.server.pairing.create(ownerId, home.id);
    const claim = { code, installationId: 'test_installation_retry' };
    const provisioned = deferred<string>();
    const release = deferred<void>();
    t.after(() => release.resolve());
    f.duringBrokerProvision(async (id) => {
      provisioned.resolve(id);
      await release.promise;
      throw new Error('Broker acknowledgement was lost');
    });
    f.duringBrokerRevoke(async () => {
      throw new Error('Broker is unavailable');
    });
    const first = assert.rejects(f.server.pairing.claim(claim), /acknowledgement/);
    const abandoned = await provisioned.promise;
    await f.db.query('SELECT id FROM cloud_homes WHERE id=$1 FOR UPDATE NOWAIT', [home.id]);
    assert.equal(await f.server.pairing.authorized(abandoned), false);
    assert.equal(await f.server.pairing.active(home.id), null);
    await assert.rejects(f.server.pairing.claim(claim), /уже привязан/);
    release.resolve();
    await first;
    assert.equal(f.credentials.has(abandoned), true, 'External cleanup requires a retry');
    assert.deepEqual(
      (await f.db.query('SELECT broker_state FROM cloud_hubs WHERE id=$1', [abandoned])).rows,
      [{ broker_state: 'revoking' }],
    );
    f.duringBrokerProvision();
    const paired = await f.server.pairing.claim(claim);
    assert.notEqual(paired.hubId, abandoned);
    await assert.rejects(f.server.pairing.claim(claim), /использован/);

    const snapshots = new CloudHubRepository(f.db);
    const receivedAt = '2026-01-01T12:30:10.000Z';
    await snapshots.saveSnapshot(paired.hubId, {
      online: true,
      snapshot: snapshot(),
      sessionId: 'test',
      lastSeenAt: receivedAt,
    });
    await snapshots.saveSnapshot(paired.hubId, {
      online: true,
      snapshot: snapshot(),
      sessionId: 'test',
      lastSeenAt: '2026-01-01T12:30:00.000Z',
    });
    assert.equal(
      (
        await f.db.query('SELECT snapshot_at FROM cloud_hubs WHERE id=$1', [paired.hubId])
      ).rows[0].snapshot_at.toISOString(),
      receivedAt,
    );
    const cached = (await f.owner
      .call(`/api/v1/homes/${home.id}/hub/overview`)
      .then((response) => response.json())) as HubSnapshot;
    assert.deepEqual(cached.cloud, { online: false, lastSeenAt: receivedAt });

    await f.server.pairing.revoke(ownerId, home.id, paired.hubId);
    assert.equal(f.credentials.has(paired.hubId), true);
    assert.equal(await f.server.pairing.authorized(paired.hubId), false);
    assert.equal(await f.server.pairing.cached(home.id), null);
    await snapshots.saveSnapshot(paired.hubId, {
      online: true,
      snapshot: snapshot(),
      sessionId: 'test',
      lastSeenAt: '2026-01-01T12:31:00.000Z',
    });
    assert.equal(
      (await f.db.query('SELECT snapshot FROM cloud_hubs WHERE id=$1', [paired.hubId])).rows[0]
        .snapshot,
      null,
    );
    const interrupted = randomUUID();
    await f.db.query(
      "INSERT INTO cloud_hubs(id,home_id,name,installation_id,broker_state) VALUES($1,$2,$3,$4,'provisioning')",
      [interrupted, home.id, 'Хаб после сбоя', 'interrupted_installation'],
    );
    f.credentials.set(interrupted, 'fixture');
    await f.restart();
    f.duringBrokerRevoke();
    await f.server.pairing.reconcilePending({ recoverProvisioning: true });
    assert.equal(f.credentials.size, 0);
    assert.deepEqual(
      (await f.db.query('SELECT DISTINCT broker_state FROM cloud_hubs WHERE home_id=$1', [home.id]))
        .rows,
      [{ broker_state: 'revoked' }],
    );
    await f.server.pairing.revoke(ownerId, home.id, paired.hubId);
    assert.deepEqual(
      (
        await f.db.query(
          "SELECT status FROM cloud_audit WHERE target=$1 AND operation='hub.revoke'",
          [paired.hubId],
        )
      ).rows,
      [{ status: 'applied' }],
    );
  },
);

test(
  'account usernames are independent of email, unique without case differences, and migrations preserve existing owners',
  options,
  async (t) => {
    const f = await fixture(t),
      home = await f.home();
    const token = await f.invite(home.id, 'viewer');
    const member = f.client();
    const accepted = await member.call('/api/v1/invites/accept', {
      token,
      email: 'member@example.test',
      username: 'guest',
      name: 'Наблюдатель',
      password: 'Member-password-123',
    });
    assert.equal(accepted.status, 200);
    assert.equal((await member.session(accepted)).user!.username, 'guest');
    const before = (
      await f.db.query('SELECT username,password_hash,auth_version FROM cloud_users WHERE id=$1', [
        f.ownerSession.user!.id,
      ])
    ).rows[0];
    assert.equal(
      (
        await f.owner.call('/api/v1/auth/account', {
          username: 'GUEST',
          currentPassword: 'Owner-password-123',
        })
      ).status,
      409,
    );
    assert.deepEqual(
      (
        await f.db.query(
          'SELECT username,password_hash,auth_version FROM cloud_users WHERE id=$1',
          [f.ownerSession.user!.id],
        )
      ).rows[0],
      before,
    );
    assert.equal(
      (await f.owner.call('/api/v1/homes')).status,
      200,
      'A collision does not revoke the existing session',
    );
    assert.equal(
      (
        await f.owner.call('/api/v1/auth/account', {
          username: 'bad login',
          currentPassword: 'Owner-password-123',
        })
      ).status,
      400,
    );
    assert.equal(
      (
        await f.client().call('/api/v1/auth/login', {
          email: 'member@example.test',
          password: 'Member-password-123',
        })
      ).status,
      200,
      'Legacy email login remains available after an independent username is chosen',
    );
    const oldOwner = (
      await f.db.query('SELECT id,password_hash FROM cloud_users WHERE id=$1', [
        f.ownerSession.user!.id,
      ])
    ).rows[0];
    await f.db.query('ALTER TABLE cloud_users DROP COLUMN username');
    await f.db.query('ALTER TABLE cloud_users DROP COLUMN default_admin');
    await f.db.migrate(await readFile(resolve('server/migrations/001_initial.sql'), 'utf8'));
    await f.restart();
    assert.deepEqual(
      (await f.db.query('SELECT id,password_hash FROM cloud_users WHERE id=$1', [oldOwner.id]))
        .rows[0],
      oldOwner,
    );
    assert.equal(
      (await f.db.query('SELECT username FROM cloud_users WHERE id=$1', [oldOwner.id])).rows[0]
        .username,
      'owner@example.test',
    );
    assert.equal(
      (await f.db.query("SELECT count(*) FROM cloud_users WHERE username='admin'")).rows[0].count,
      '0',
    );
    assert.equal(
      (
        await f.client().call('/api/v1/auth/login', {
          username: 'owner@example.test',
          password: 'Owner-password-123',
        })
      ).status,
      200,
    );
  },
);

test(
  'a used default account cannot reopen legacy setup after logout, and empty passwords work with MFA',
  options,
  async (t) => {
    const f = await fixture(t, true);
    await f.owner.call('/api/v1/auth/logout', {});
    assert.equal(
      (
        await f.client().call('/api/v1/auth/setup', {
          setupKey: f.config.setupKey,
          email: 'takeover@example.test',
          name: 'Other',
          password: 'Other-password-123',
        })
      ).status,
      409,
    );
    await f.owner.session(
      await f.owner.call('/api/v1/auth/login', { username: 'admin', password: '' }),
    );
    const setup = await f.owner.call('/api/v1/auth/totp/setup', { password: '' });
    assert.equal(setup.status, 200);
    const { secret } = (await setup.json()) as { secret: string };
    assert.equal(
      (await f.owner.call('/api/v1/auth/totp/confirm', { code: totp(secret) })).status,
      200,
    );
    const fresh = f.client();
    assert.equal(
      (await fresh.call('/api/v1/auth/login', { username: 'admin', password: '' })).status,
      401,
    );
    const login = await fresh.call('/api/v1/auth/login', {
      username: 'admin',
      password: '',
      totp: totp(secret),
    });
    assert.equal(login.status, 200);
    await fresh.session(login);
    const changed = await fresh.call('/api/v1/auth/account', {
      username: 'secure-admin',
      currentPassword: '',
      password: '',
      code: totp(secret),
    });
    assert.equal(changed.status, 200);
    await fresh.session(changed);
    assert.equal(
      (await fresh.call('/api/v1/auth/account', { name: 'Secure', currentPassword: '' })).status,
      403,
      'An empty password does not bypass the active second factor',
    );
    assert.equal(
      (
        await f.client().call('/api/v1/auth/login', {
          username: 'secure-admin',
          password: '',
          totp: totp(secret),
        })
      ).status,
      200,
    );
  },
);

test(
  'first-owner setup is one-use; persistent sessions and CSRF protect every mutation',
  options,
  async (t) => {
    const f = await fixture(t),
      anon = f.client();
    assert.equal((await anon.call('/api/v1/homes')).status, 401);
    const login = await anon.call('/api/v1/auth/login', {
      email: 'owner@example.test',
      password: 'Owner-password-123',
    });
    assert.equal(login.status, 200);
    assert.match(login.headers.get('set-cookie')!, /HttpOnly; SameSite=Strict/);
    await anon.session(login);
    assert.equal(
      (await anon.call('/api/v1/homes', { name: 'Forbidden' }, 'POST', undefined, false)).status,
      403,
    );
    assert.equal(
      (await anon.call('/api/v1/homes', { name: 'Forbidden' }, 'POST', 'https://external.invalid'))
        .status,
      403,
    );
    assert.equal(
      (
        await f.owner.call('/api/v1/auth/setup', {
          setupKey: f.config.setupKey,
          email: 'second@example.test',
          name: 'Other',
          password: 'Other-password-123',
        })
      ).status,
      409,
    );
    assert.equal((await f.owner.call('/api/v1/session')).headers.get('cache-control'), 'no-store');
    assert.equal((await f.owner.call('/api/v1/auth/logout', {})).status, 200);
    assert.equal((await f.owner.call('/api/v1/homes')).status, 401);
    assert.equal(
      (await anon.call('/api/v1/homes')).status,
      200,
      'Another authorized session remains valid',
    );
  },
);

/** @brief Extract the declared session lifetime from a response cookie. */
function sessionCookieLifetime(response: Response, expectedCookie?: string) {
  const header = response.headers.get('set-cookie');
  assert.ok(header, 'Authenticated response sets the session cookie');
  if (expectedCookie)
    assert.ok(header.split(';')[0] === expectedCookie, 'Refresh preserves the existing token');
  const age = /(?:^|;\s*)Max-Age=(\d+)(?:;|$)/.exec(header);
  assert.ok(age, 'Session cookie has an explicit max age');
  return Number(age[1]);
}

test(
  'cloud sessions persist across restart and renew their server expiry at most once a day',
  options,
  async (t) => {
    const f = await fixture(t);
    const client = f.client();
    const login = await client.call('/api/v1/auth/login', {
      username: 'owner@example.test',
      password: 'Owner-password-123',
    });
    const lifetime = 365 * 24 * 60 * 60;
    assert.equal(login.status, 200);
    assert.equal(sessionCookieLifetime(login), lifetime);
    const original = await client.session(login);
    const cookie = client.cookie();
    const readExpiry = async () =>
      (
        await f.db.query<{ expiry: string }>(
          'SELECT expires_at::text AS expiry FROM cloud_sessions WHERE csrf_token=$1',
          [original.csrfToken],
        )
      ).rows[0]?.expiry;
    const ageSession = (age: string) =>
      f.db.query(
        `UPDATE cloud_sessions SET created_at=now()-$2::interval,
          expires_at=now()+interval '31536000 seconds'-$2::interval WHERE csrf_token=$1`,
        [original.csrfToken, age],
      );
    async function refresh() {
      const response = await client.call('/api/v1/session');
      assert.equal(response.status, 200);
      assert.equal(response.headers.get('cache-control'), 'no-store');
      const age = sessionCookieLifetime(response, cookie);
      const view = await client.session(response);
      assert.equal(view.authenticated, true);
      assert.equal(view.user!.id, original.user!.id);
      assert.ok(view.csrfToken === original.csrfToken, 'Refresh preserves the CSRF token');
      return age;
    }

    await ageSession('23 hours');
    const expiry = await readExpiry();
    const remaining = await refresh();
    assert.ok(Math.abs(remaining - (lifetime - 23 * 60 * 60)) <= 10);
    assert.equal(await readExpiry(), expiry, 'Frequent reads leave database expiry unchanged');

    await ageSession('25 hours');
    const before = await readExpiry();
    await f.restart();
    assert.equal((await client.call('/api/v1/homes')).status, 200);
    assert.equal(await readExpiry(), before, 'Ordinary authenticated reads do not renew expiry');
    const refreshedAges = await Promise.all([refresh(), refresh(), refresh()]);
    assert.ok(refreshedAges.every((age) => age >= lifetime - 10 && age <= lifetime));
    const after = await readExpiry();
    assert.ok(after && before && Date.parse(after) > Date.parse(before));
    await refresh();
    assert.equal(await readExpiry(), after, 'Repeating a refresh does not write another expiry');

    assert.equal(
      (
        await f.owner.call('/api/v1/auth/account', {
          username: 'owner@example.test',
          currentPassword: 'Owner-password-123',
          password: 'Replacement-password-123',
        })
      ).status,
      200,
    );
    assert.equal((await client.session(await client.call('/api/v1/session'))).authenticated, false);
    assert.equal((await client.call('/api/v1/homes')).status, 401);
  },
);

test(
  'a still-valid legacy session renews, while expired and logged-out sessions stay invalid',
  options,
  async (t) => {
    const f = await fixture(t);
    const cookie = f.owner.cookie();
    const legacy = f.ownerSession;
    const oldExpiry = (
      await f.db.query<{ expiry: string }>(
        `UPDATE cloud_sessions SET created_at=now()-interval '1 hour',
          expires_at=now()+interval '11 hours' WHERE csrf_token=$1 RETURNING expires_at::text AS expiry`,
        [legacy.csrfToken],
      )
    ).rows[0].expiry;
    const renewed = await f.owner.call('/api/v1/session');
    assert.equal(renewed.status, 200);
    const lifetime = sessionCookieLifetime(renewed, cookie);
    assert.ok(lifetime >= 31536000 - 10 && lifetime <= 31536000);
    const view = await f.owner.session(renewed);
    assert.equal(view.authenticated, true);
    assert.ok(
      view.csrfToken === legacy.csrfToken,
      'Renewing a legacy session keeps its CSRF token',
    );
    const currentExpiry = (
      await f.db.query<{ expiry: string }>(
        'SELECT expires_at::text AS expiry FROM cloud_sessions WHERE csrf_token=$1',
        [legacy.csrfToken],
      )
    ).rows[0].expiry;
    assert.ok(Date.parse(currentExpiry) > Date.parse(oldExpiry));

    const loggedOut = await f.owner.call('/api/v1/auth/logout', {});
    assert.equal(loggedOut.status, 200);
    assert.equal(sessionCookieLifetime(loggedOut), 0);
    assert.equal(
      (await f.owner.session(await f.owner.call('/api/v1/session'))).authenticated,
      false,
    );

    const login = await f.owner.call('/api/v1/auth/login', {
      username: 'owner@example.test',
      password: 'Owner-password-123',
    });
    assert.equal(login.status, 200);
    const expired = await f.owner.session(login);
    await f.db.query(
      "UPDATE cloud_sessions SET expires_at=now()-interval '1 second' WHERE csrf_token=$1",
      [expired.csrfToken],
    );
    const anonymous = await f.owner.call('/api/v1/session');
    assert.equal(anonymous.status, 200);
    assert.doesNotMatch(anonymous.headers.get('set-cookie') || '', /Max-Age=[1-9]/);
    assert.equal((await f.owner.session(anonymous)).authenticated, false);
    assert.equal((await f.owner.call('/api/v1/homes')).status, 401);
  },
);

test(
  'home memberships isolate tenants, viewer reads and owner-only private PLC configuration',
  options,
  async (t) => {
    const f = await fixture(t),
      home = await f.home(),
      other = await f.home('Другой дом'),
      claim = await f.claim(home.id),
      token = await f.invite(home.id, 'viewer');
    const viewer = f.client();
    const accepted = await viewer.call('/api/v1/invites/accept', {
      token,
      email: 'member@example.test',
      name: 'Наблюдатель',
      password: 'Viewer-password-123',
    });
    assert.equal(accepted.status, 200);
    await viewer.session(accepted);
    assert.equal((await viewer.call(`/api/v1/homes/${home.id}`)).status, 200);
    assert.equal((await viewer.call(`/api/v1/homes/${other.id}`)).status, 404);
    assert.equal((await viewer.call(`/api/v1/homes/${home.id}/members`)).status, 403);
    assert.equal((await viewer.call(`/api/v1/homes/${home.id}/hub/overview`)).status, 200);
    const privatePath = `/api/v1/homes/${home.id}/hub/devices/fcplcn-test/service/config/backup`;
    assert.equal((await viewer.call(privatePath)).status, 403);
    assert.equal(
      (
        await viewer.call(`/api/v1/homes/${home.id}/hub/devices/fcplcn-test/commands`, {
          controller: 'sockets',
          itemId: 'outlet',
          value: true,
        })
      ).status,
      403,
    );
    const backup = await f.owner.call(privatePath);
    assert.equal(backup.status, 200);
    assert.match(await backup.text(), /private-network/);
    assert.equal(f.requests.at(-1)?.hubId, claim.hubId);
    const audit = await f.owner.call(`/api/v1/homes/${home.id}/history`).then((r) => r.text());
    assert.equal(audit.includes('private-network'), false);
    const iframe = await f.owner.call(`/plc/${home.id}/fcplcn-test/`);
    assert.equal(iframe.status, 200);
    assert.match(
      await iframe.text(),
      new RegExp(`/api/v1/homes/${home.id}/hub/devices/fcplcn-test/service`),
    );
  },
);

test('PLC discovery is limited to the selected home and its active hub', options, async (t) => {
  const f = await fixture(t);
  const home = await f.home();
  const { hubId } = await f.claim(home.id);
  await f.claim((await f.home('Другой дом')).id);
  const member = f.client();
  await member.session(
    await member.call('/api/v1/invites/accept', {
      token: await f.invite(home.id, 'operator'),
      email: 'member@example.test',
      name: 'Оператор',
      password: 'Member-password-123',
    }),
  );
  const route = `/api/v1/homes/${home.id}/hub/plc-discovery`;
  const device = { deviceId: 'fcplcn-test', ip: '192.168.5.32' };
  assert.equal((await member.call(route + '/network')).status, 403);
  assert.equal((await member.call(route + '/scan', {})).status, 403);
  assert.equal((await member.call(route + '/add', device)).status, 403);
  const override = await f.owner.call(route + '/scan', { address: '192.168.99.1' });
  assert.ok([400, 403].includes(override.status));
  assert.equal(f.requests.length, 0);

  assert.equal((await f.owner.call(route + '/scan', {})).status, 200);
  assert.equal(f.requests.at(-1)?.hubId, hubId);
  assert.equal(f.requests.at(-1)?.path, '/plc-discovery/scan');
  assert.deepEqual(f.requests.at(-1)?.body, {});

  f.views.delete(hubId);
  assert.equal((await f.owner.call(route + '/network')).status, 503);
  assert.equal((await f.owner.call(route + '/scan', {})).status, 503);
  assert.equal((await f.owner.call(route + '/add', device)).status, 503);
  assert.equal(f.requests.length, 1);
});

test('home viewers can choose a live camera profile through the cloud', options, async (t) => {
  const f = await fixture(t);
  const home = await f.home();
  await f.claim(home.id);
  const viewer = f.client();
  const member = await viewer.call('/api/v1/invites/accept', {
    token: await f.invite(home.id, 'viewer'),
    email: 'member@example.test',
    name: 'Наблюдатель',
    password: 'Viewer-password-123',
  });
  assert.equal(member.status, 200);
  await viewer.session(member);

  const hub = `/api/v1/homes/${home.id}/hub`;
  const camera = `/cameras/${randomUUID()}`;
  const snapshot = `${camera}/snapshot`;
  const profiles = `${camera}/profiles`;
  const listed = await viewer.call(hub + profiles);
  assert.equal(listed.status, 200);
  assert.deepEqual(await listed.json(), {
    channel: 'main',
    profiles: [
      { id: 'main', name: 'Основной поток' },
      { id: 'sub', name: 'Дополнительный поток' },
    ],
  });
  assert.equal(f.requests.at(-1)?.path, profiles);
  assert.equal(f.requests.at(-1)?.actor.role, 'viewer');
  assert.equal(f.requests.at(-1)?.body, undefined);
  assert.equal((await viewer.call(hub + snapshot + '?quality=low')).status, 200);
  assert.equal(f.requests.at(-1)?.path, snapshot);
  assert.equal(f.requests.at(-1)?.actor.role, 'viewer');
  assert.deepEqual(f.requests.at(-1)?.body, { quality: 'low' });
  assert.equal((await f.owner.call(hub + snapshot)).status, 200);
  assert.equal(f.requests.at(-1)?.body, undefined);
  const beforeInvalid = f.requests.length;
  for (const query of ['?quality=bad', '?quality=low&quality=medium', '?quality=low&other=1'])
    assert.equal((await viewer.call(hub + snapshot + query)).status, 400);
  assert.equal((await viewer.call(hub + profiles + '?host=192.168.10.70')).status, 400);
  assert.equal((await viewer.call(hub + camera + '/stream', { quality: 'bad' })).status, 400);
  assert.equal(
    (await viewer.call(hub + camera + '/stream', { channel: 'sub', archiveAt: 1 })).status,
    400,
  );
  assert.equal(f.requests.length, beforeInvalid);

  const started = await viewer.call(hub + camera + '/stream', {
    channel: 'sub',
    allowHevc: true,
  });
  assert.equal(started.status, 202);
  const grant = f.requests.at(-1)?.body;
  assert.ok(cameraStreamGrant(grant));
  assert.equal(grant.channel, 'sub');
  assert.equal(grant.allowHevc, true);
  assert.deepEqual(await started.json(), { id: grant.id });
  const stream = `${hub}/camera-streams/${grant.id}`;
  assert.equal((await f.owner.call(stream, {}, 'DELETE')).status, 404);
  assert.equal((await viewer.call(stream, {}, 'DELETE')).status, 200);
  assert.equal(f.requests.at(-1)?.path, `/camera-streams/${grant.id}`);
  assert.equal((await viewer.call(`${stream}/status`)).status, 404);
});

test(
  'a cloud viewer can browse a camera archive and play it alongside live video',
  options,
  async (t) => {
    const f = await fixture(t);
    const home = await f.home();
    const other = await f.home('Другой дом');
    const pairedHub = await f.claim(home.id);
    const viewer = f.client();
    const member = await viewer.call('/api/v1/invites/accept', {
      token: await f.invite(home.id, 'viewer'),
      email: 'member@example.test',
      name: 'Наблюдатель',
      password: 'Viewer-password-123',
    });
    assert.equal(member.status, 200);
    await viewer.session(member);

    const hub = `/api/v1/homes/${home.id}/hub`;
    const camera = `/cameras/${randomUUID()}`;
    const archive = `${camera}/archive`;
    const from = Date.UTC(2026, 11, 10);
    const to = from + 24 * 3_600_000;
    const dateQuery = `?from=${from}&to=${to}`;
    const listed = await viewer.call(hub + archive + dateQuery);
    assert.equal(listed.status, 200);
    assert.deepEqual(await listed.json(), { from, to, intervals: [{ startAt: from, endAt: to }] });
    const listedRequest = f.requests.at(-1);
    assert.equal(listedRequest?.hubId, pairedHub.hubId);
    assert.equal(listedRequest?.method, 'GET');
    assert.equal(listedRequest?.path, archive);
    assert.deepEqual(listedRequest?.body, { from, to });
    assert.equal(listedRequest?.actor.role, 'viewer');

    const beforeDenied = f.requests.length;
    for (const invalid of [
      '',
      dateQuery + '&from=0',
      dateQuery + '&path=elsewhere',
      '?from=100&to=0',
    ])
      assert.equal((await viewer.call(hub + archive + invalid)).status, 400);
    assert.equal(
      (await viewer.call(hub + camera + '/stream', { archiveAt: '2026-12-10' })).status,
      400,
    );
    assert.equal((await viewer.call(hub + '/cameras/archive-folders')).status, 403);
    assert.equal(
      (await viewer.call(`/api/v1/homes/${other.id}/hub` + archive + dateQuery)).status,
      404,
    );
    assert.equal(f.requests.length, beforeDenied);

    const live = await viewer.call(hub + camera + '/stream', { quality: 'high' });
    assert.equal(live.status, 202);
    const { id: liveId } = (await live.json()) as { id: string };
    const started = await viewer.call(hub + camera + '/stream', { archiveAt: from + 30_000 });
    assert.equal(started.status, 202);
    const grant = f.requests.at(-1)?.body;
    assert.ok(cameraStreamGrant(grant));
    assert.equal(grant.archiveAt, from + 30_000);
    assert.notEqual(grant.id, liveId);
    assert.deepEqual(await started.json(), { id: grant.id });
    const stream = `${hub}/camera-streams/${grant.id}`;
    assert.equal((await f.owner.call(`${stream}/status`)).status, 404);
    assert.deepEqual(await (await viewer.call(`${stream}/status`)).json(), { ready: false });
    const uploadBase = `http://127.0.0.1:${(f.server.address() as AddressInfo).port}/api/v1/camera-media/${grant.id}`;
    const upload = (file: string, type: string, bytes: Uint8Array<ArrayBuffer>) =>
      fetch(`${uploadBase}/${file}`, {
        method: 'PUT',
        headers: { Authorization: `Bearer ${grant.ticket}`, 'Content-Type': type },
        body: bytes,
      });
    const filename = 'segment-00000001.ts';
    const packets = new Uint8Array(188);
    packets[0] = 0x47;
    const manifest = `#EXTM3U\n#EXT-X-TARGETDURATION:1\n#EXTINF:1.0,\n${filename}\n#EXT-X-ENDLIST\n`;
    assert.equal((await upload(filename, 'video/mp2t', packets)).status, 204);
    assert.equal(
      (
        await upload(
          'index.m3u8',
          'application/vnd.apple.mpegurl',
          new TextEncoder().encode(manifest),
        )
      ).status,
      204,
    );
    assert.deepEqual(await (await viewer.call(`${stream}/status`)).json(), { ready: true });
    assert.equal(await (await viewer.call(`${stream}/index.m3u8`)).text(), manifest);
    const segment = await viewer.call(`${stream}/${filename}`);
    assert.equal(segment.status, 200);
    assert.deepEqual(new Uint8Array(await segment.arrayBuffer()), packets);
    assert.equal((await f.owner.call(`${stream}/${filename}`)).status, 404);
    assert.equal((await viewer.call(`${hub}/camera-streams/${liveId}/status`)).status, 200);
    assert.equal((await viewer.call(stream, {}, 'DELETE')).status, 200);
    assert.equal((await viewer.call(`${hub}/camera-streams/${liveId}/status`)).status, 200);
  },
);

test(
  'invites are single-use and roles constrain security, water and heating scenes',
  options,
  async (t) => {
    const f = await fixture(t),
      home = await f.home();
    const hub = await f.claim(home.id);
    const token = await f.invite(home.id, 'operator', false);
    const member = f.client(),
      accepted = await member.call('/api/v1/invites/accept', {
        token,
        email: 'member@example.test',
        name: 'Пользователь',
        password: 'Member-password-123',
      });
    await member.session(accepted);
    assert.equal(
      (
        await f.client().call('/api/v1/invites/accept', {
          token,
          email: 'another@example.test',
          name: 'Другой',
          password: 'Other-password-123',
        })
      ).status,
      404,
    );
    assert.equal(
      (
        await member.call(`/api/v1/homes/${home.id}/hub/devices/fcplcn-test/commands`, {
          controller: 'sockets',
          itemId: 'outlet',
          value: true,
        })
      ).status,
      200,
    );
    for (const scene of ['home', 'away', 'prepare'])
      assert.equal(
        (await member.call(`/api/v1/homes/${home.id}/hub/scenes/${scene}/run`, {})).status,
        403,
      );
    assert.equal(
      (
        await member.call(`/api/v1/homes/${home.id}/hub/devices/fcplcn-test/commands`, {
          controller: 'security',
          itemId: 'alarm',
          value: false,
        })
      ).status,
      403,
    );
    assert.equal(
      (
        await f.owner.call(
          `/api/v1/homes/${home.id}/members/${f.ownerSession.user!.id}`,
          {},
          'DELETE',
        )
      ).status,
      409,
    );
    const row = (
      await f.db.query('SELECT id FROM cloud_users WHERE email=$1', ['member@example.test'])
    ).rows[0];
    assert.equal(
      (
        await f.owner.call(
          `/api/v1/homes/${home.id}/members/${row.id}`,
          { role: 'operator', securityControl: true },
          'PATCH',
        )
      ).status,
      200,
    );
    assert.equal(
      (await member.call(`/api/v1/homes/${home.id}/hub/scenes/prepare/run`, {})).status,
      200,
    );
    const definitions = f.views.get(hub.hubId)!.snapshot!.scenes.definitions;
    definitions.push(
      {
        id: 'scene-open-water',
        name: 'Открыть воду',
        description: '',
        revision: 1,
        actions: [
          {
            id: 'water',
            deviceId: 'fcplcn-test',
            controller: 'leaks',
            itemId: 'water',
            value: true,
          },
        ],
      },
      {
        id: 'scene-close-water',
        name: 'Закрыть воду',
        description: '',
        revision: 1,
        actions: [
          {
            id: 'water',
            deviceId: 'fcplcn-test',
            controller: 'leaks',
            itemId: 'water',
            value: false,
          },
        ],
      },
      {
        id: 'scene-heat',
        name: 'Возобновить отопление',
        description: '',
        revision: 1,
        actions: [
          {
            id: 'heat',
            deviceId: 'fcplcn-test',
            controller: 'heating',
            itemId: 'automation',
            value: true,
          },
        ],
      },
    );
    for (const scene of ['scene-open-water', 'scene-heat']) {
      const run = `/api/v1/homes/${home.id}/hub/scenes/${scene}/run`;
      const before = f.requests.length;
      assert.equal((await member.call(run, {})).status, 403);
      assert.equal(f.requests.length, before);
      assert.equal((await f.owner.call(run, {})).status, 200);
    }
    assert.equal(
      (await member.call(`/api/v1/homes/${home.id}/hub/scenes/scene-close-water/run`, {})).status,
      200,
    );
    assert.equal(
      (await f.owner.call(`/api/v1/homes/${home.id}/members/${row.id}`, {}, 'DELETE')).status,
      200,
    );
    assert.equal((await member.call(`/api/v1/homes/${home.id}/hub/overview`)).status, 404);
  },
);
test(
  'pairing is one-use, revocation invalidates private credentials and offline commands never queue',
  options,
  async (t) => {
    const f = await fixture(t),
      home = await f.home(),
      hub = await f.claim(home.id),
      anon = f.client();
    assert.equal(
      (
        await anon.call('/api/v1/hubs/claim', {
          code: hub.code,
          installationId: 'another_installation_123456',
        })
      ).status,
      404,
    );
    const row = (
      await f.db.query('SELECT broker_secret_hash FROM cloud_hubs WHERE id=$1', [hub.hubId])
    ).rows[0];
    assert.notEqual(row.broker_secret_hash, hub.broker.password);
    assert.equal(row.broker_secret_hash.length, 64);
    const view = f.views.get(hub.hubId)!;
    view.online = false;
    const count = f.requests.length;
    assert.equal(
      (
        await f.owner.call(`/api/v1/homes/${home.id}/hub/devices/fcplcn-test/commands`, {
          controller: 'sockets',
          itemId: 'outlet',
          value: true,
        })
      ).status,
      503,
    );
    assert.equal(f.requests.length, count);
    const cached = (await f.owner
      .call(`/api/v1/homes/${home.id}/hub/overview`)
      .then((r) => r.json())) as HubSnapshot;
    assert.equal(cached.devices[0].online, false);
    assert.equal(cached.devices[0].controllers.sockets?.fresh, false);
    assert.equal(
      (await f.owner.call(`/api/v1/homes/${home.id}/hubs/${hub.hubId}`, {}, 'DELETE')).status,
      200,
    );
    assert.equal(f.credentials.has(hub.hubId), false);
    assert.equal(await f.server.pairing.authorized(hub.hubId), false);
    assert.equal(
      (
        await f.owner.call(`/api/v1/homes/${home.id}/hub/devices/fcplcn-test/commands`, {
          controller: 'sockets',
          itemId: 'outlet',
          value: true,
        })
      ).status,
      503,
    );
  },
);
test(
  'an activated pairing can be recovered after restart only by its original installation and proof',
  options,
  async (t) => {
    const f = await fixture(t);
    const home = await f.home();
    const response = await f.owner.call(`/api/v1/homes/${home.id}/pairing`, {});
    assert.equal(response.status, 201);
    const { code } = (await response.json()) as { code: string };
    const anon = f.client();
    const request = {
      code,
      installationId: 'installation_' + randomBytes(12).toString('hex'),
      claimProof: randomBytes(32).toString('base64url'),
    };
    let provisions = 0;
    f.duringBrokerProvision(async () => {
      provisions++;
    });
    const issued = await anon.call('/api/v1/hubs/claim', request);
    assert.equal(issued.status, 200);
    const initial = (await issued.json()) as CloudClaim;
    await f.db.query("UPDATE cloud_pair_codes SET expires_at=now()-interval '1 minute'");
    await f.restart();

    for (const payload of [
      { ...request, claimProof: randomBytes(32).toString('base64url') },
      { ...request, claimProof: undefined },
      { ...request, installationId: 'another_installation_123456' },
    ]) {
      assert.equal((await anon.call('/api/v1/hubs/claim', payload)).status, 404);
    }
    const retried = await anon.call('/api/v1/hubs/claim', request);
    assert.equal(retried.status, 200);
    assert.deepEqual(await retried.json(), initial);
    assert.equal(provisions, 1);
    assert.equal(f.credentials.get(initial.hubId), initial.broker.password);
    assert.notEqual(initial.broker.password, request.claimProof);
    assert.equal(
      (await f.db.query("SELECT id FROM cloud_audit WHERE operation='hub.claim'")).rowCount,
      1,
    );
    assert.equal(
      (await f.owner.call(`/api/v1/homes/${home.id}/hubs/${initial.hubId}`, {}, 'DELETE')).status,
      200,
    );
    assert.equal((await anon.call('/api/v1/hubs/claim', request)).status, 404);
  },
);
test(
  'TOTP enrollment confirms password and current codes; recovery codes are consumed once',
  options,
  async (t) => {
    const f = await fixture(t);
    assert.equal(
      (await f.owner.call('/api/v1/auth/totp/setup', { password: 'wrong-password' })).status,
      403,
    );
    const enrollment = await f.owner.call('/api/v1/auth/totp/setup', {
      password: 'Owner-password-123',
    });
    assert.equal(enrollment.status, 200);
    const { secret } = (await enrollment.json()) as { secret: string };
    const confirmed = await f.owner.call('/api/v1/auth/totp/confirm', { code: totp(secret) });
    assert.equal(confirmed.status, 200);
    const { recoveryCodes } = (await confirmed.json()) as { recoveryCodes: string[] };
    assert.equal(recoveryCodes.length, 10);
    const client = f.client();
    assert.equal(
      (
        await client.call('/api/v1/auth/login', {
          email: 'owner@example.test',
          password: 'Owner-password-123',
        })
      ).status,
      401,
    );
    const recovered = await client.call('/api/v1/auth/login', {
      email: 'owner@example.test',
      password: 'Owner-password-123',
      totp: recoveryCodes[0],
    });
    assert.equal(recovered.status, 200);
    await client.session(recovered);
    assert.equal(
      (
        await f.client().call('/api/v1/auth/login', {
          email: 'owner@example.test',
          password: 'Owner-password-123',
          totp: recoveryCodes[0],
        })
      ).status,
      401,
    );
    const persistent = (
      await f.db.query('SELECT totp_secret,recovery_hashes FROM cloud_users WHERE id=$1', [
        f.ownerSession.user!.id,
      ])
    ).rows[0];
    assert.notEqual(persistent.totp_secret, secret);
    assert.equal(persistent.recovery_hashes.includes(recoveryCodes[0]), false);
  },
);

test(
  'a hub disconnect requires its own bearer credential and revokes the broker identity',
  options,
  async (t) => {
    const f = await fixture(t),
      home = await f.home(),
      hub = await f.claim(home.id);
    const installation = (
      await f.db.query('SELECT installation_id FROM cloud_hubs WHERE id=$1', [hub.hubId])
    ).rows[0].installation_id;
    const base = 'http://127.0.0.1:' + (f.server.address() as AddressInfo).port;
    const disconnect = (password: string) =>
      fetch(base + '/api/v1/hubs/disconnect', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + password },
        body: JSON.stringify({ hubId: hub.hubId, installationId: installation }),
      });
    assert.equal((await disconnect('x'.repeat(43))).status, 401);
    assert.equal(await f.server.pairing.authorized(hub.hubId), true);
    const accepted = await disconnect(hub.broker.password);
    assert.equal(accepted.status, 200);
    assert.equal(await f.server.pairing.authorized(hub.hubId), false);
    assert.equal(f.credentials.has(hub.hubId), false);
    const publicView = await f.owner
      .call(`/api/v1/homes/${home.id}`)
      .then((response) => response.text());
    assert.equal(publicView.includes(hub.broker.password), false);
  },
);

test(
  'notification ingestion reserves alarms and isolates hubs behind one IP',
  options,
  async (t) => {
    const f = await fixture(t);
    const endpoint = `http://127.0.0.1:${(f.server.address() as AddressInfo).port}/api/v1/hubs/notifications`;
    async function bind(name: string) {
      const { hubId, broker } = await f.claim((await f.home(name)).id);
      const { rows } = await f.db.query('SELECT installation_id FROM cloud_hubs WHERE id=$1', [
        hubId,
      ]);
      return async (kind: 'offline' | 'security', token = broker.password) => {
        const event = {
          id: randomUUID(),
          at: new Date().toISOString(),
          message: kind,
          metadata: { kind },
        };
        const reply = await fetch(endpoint, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
          body: JSON.stringify({ hubId, installationId: rows[0].installation_id, events: [event] }),
        });
        await reply.body?.cancel();
        return reply;
      };
    }
    const home = await bind('Дом');
    const office = await bind('Офис');
    for (let i = 0; i < 160; i++) assert.equal((await home('offline')).status, 200);
    const limited = await home('offline');
    assert.equal(limited.status, 429);
    assert.ok(Number(limited.headers.get('retry-after')) > 0);
    assert.equal((await home('security')).status, 200);
    assert.equal((await office('offline')).status, 200);
    // Invalid credentials still consume the original shared IP allowance.
    for (let i = 0; i < 160; i++) assert.equal((await office('offline', 'bad')).status, 401);
    assert.equal((await office('offline', 'bad')).status, 429);
  },
);

test(
  'inbox pagination keeps tied alerts reachable and acknowledges only displayed IDs',
  options,
  async (t) => {
    const f = await fixture(t);
    const home = await f.home();
    const { hubId } = await f.claim(home.id);
    const at = new Date().toISOString();
    const insert = (messages: string[]) =>
      insertCloudNotifications(
        f.db,
        { hubId, homeId: home.id },
        messages.map((message) => ({ id: randomUUID(), at, message })),
      );
    const [leak] = await insert(['Протечка']);
    const batch = await insert(Array.from({ length: 81 }, (_, i) => 'Событие ' + i));
    // Deliberately tie both timestamps at the page boundary.
    await f.db.query('UPDATE cloud_notifications SET received_at=now() WHERE id=ANY($1::uuid[])', [
      batch.map(({ id }) => id),
    ]);
    const path = '/api/v1/notifications';
    const list = async (before?: string) => {
      const response = await f.owner.call(path + (before ? '?before=' + before : ''));
      assert.equal(response.status, 200);
      return (await response.json()) as {
        notifications: { id: string; read: boolean }[];
        nextBefore?: string;
        unread: number;
      };
    };
    const first = await list();
    assert.equal(first.notifications.length, 80);
    assert.equal(first.unread, 82);
    assert.equal(first.nextBefore, first.notifications.at(-1)!.id);
    const [later] = await insert(['Новое событие']);
    const ids = first.notifications.map(({ id }) => id);
    const mark = (input: Record<string, unknown>) => f.owner.call(path + '/read', input, 'PATCH');
    assert.equal((await mark({ ids })).status, 200);
    const second = await list(first.nextBefore);
    assert.equal(second.unread, 3);
    assert.equal(second.notifications.length, 2);
    assert.equal(second.nextBefore, undefined);
    assert.equal(second.notifications[1].id, leak.id);
    assert.equal(
      second.notifications.every(({ read }) => !read),
      true,
    );
    assert.equal(new Set([...ids, ...second.notifications.map(({ id }) => id)]).size, 82);
    const newest = await list();
    assert.equal(newest.notifications[0].id, later.id);
    assert.equal(newest.notifications[0].read, false);
    assert.equal((await mark({})).status, 200);
    assert.equal((await list()).unread, 2, 'Legacy mark-all applies only to the first page');
    assert.equal((await mark({ ids: [...ids, leak.id] })).status, 400);
    assert.equal((await f.owner.call(path + '?before=invalid')).status, 400);
  },
);

test(
  'cloud alarms reach only eligible home members, deduplicate across retries and persist unread state',
  options,
  async (t) => {
    const f = await fixture(t);
    const home = await f.home('Дом с тревогами');
    const other = await f.home('Другой дом');
    const hub = await f.claim(home.id);
    const { installation_id: installationId } = (
      await f.db.query('SELECT installation_id FROM cloud_hubs WHERE id=$1', [hub.hubId])
    ).rows[0];
    const member = f.client();
    const outsider = f.client();
    const invite = await f.invite(home.id, 'operator');
    const otherInvite = await f.invite(other.id, 'viewer', false, 'outsider@example.test');
    const memberSession = await member.session(
      await member.call('/api/v1/invites/accept', {
        token: invite,
        email: 'member@example.test',
        name: 'Участник',
        password: 'Member-password-123',
      }),
    );
    await outsider.session(
      await outsider.call('/api/v1/invites/accept', {
        token: otherInvite,
        email: 'outsider@example.test',
        name: 'Другой дом',
        password: 'Outsider-password-123',
      }),
    );
    const configure = (notificationsEnabled: boolean, homeIds = [home.id]) =>
      f.owner.call(
        `/api/v1/admin/users/${memberSession.user!.id}`,
        { isAdmin: false, notificationsEnabled, homeIds },
        'PATCH',
      );
    const notification = (message: string) => ({
      id: randomUUID(),
      at: new Date().toISOString(),
      message,
    });
    const ingest = (event: ReturnType<typeof notification>, token = hub.broker.password) =>
      fetch(
        `http://127.0.0.1:${(f.server.address() as AddressInfo).port}/api/v1/hubs/notifications`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
          body: JSON.stringify({ hubId: hub.hubId, installationId, events: [event] }),
        },
      );
    const inbox = (client = member) =>
      client.call('/api/v1/notifications').then(async (reply) => {
        assert.equal(reply.status, 200);
        return (await reply.json()) as {
          unread: number;
          notifications: {
            id: string;
            receivedUs: number;
            homeId: string;
            message: string;
            read: boolean;
            hasPhoto: boolean;
            kind?: string;
            deviceId?: string;
            cameraId?: string;
          }[];
        };
      });

    assert.equal((await configure(false)).status, 200);
    const streamRoute = '/api/v1/notifications/stream';
    assert.equal((await f.client().call(streamRoute)).status, 401);
    assert.equal((await member.call(streamRoute)).status, 204);
    const first = notification('Тревога, пока уведомления выключены');
    assert.equal((await ingest(first, randomBytes(32).toString('base64url'))).status, 401);
    assert.equal((await ingest(first)).status, 200);
    assert.equal((await ingest(first)).status, 200);
    assert.deepEqual(await inbox(), { unread: 0, notifications: [] });
    assert.equal((await inbox(f.owner)).unread, 1);
    assert.deepEqual(await inbox(outsider), { unread: 0, notifications: [] });

    assert.equal((await configure(true)).status, 200);
    assert.equal((await ingest(first)).status, 200);
    assert.deepEqual(await inbox(), { unread: 0, notifications: [] });
    const { notificationSinceUs } = await member.session(await member.call('/api/v1/session'));
    assert.ok(notificationSinceUs && Number.isSafeInteger(notificationSinceUs));
    assert.ok((await inbox(f.owner)).notifications[0].receivedUs < notificationSinceUs);
    const sample = await readFile(
      new URL('../../hub/server/assets/camera-demo.jpg', import.meta.url),
    );
    const applicationMarker = Buffer.concat([
      Buffer.from([0xff, 0xe2, 0xff, 0xff]),
      Buffer.alloc(65533),
    ]);
    const jpeg = Buffer.concat([sample.subarray(0, 2), applicationMarker, sample.subarray(2)]);
    const second = {
      ...notification('Тревога охраны\nВходная дверь'),
      metadata: { kind: 'security' as const, cameraId: randomUUID(), deviceId: 'fcplcn-guard' },
      telegram: true,
      jpeg: jpeg.toString('base64'),
    };
    const badCamera = { ...second, metadata: { kind: 'security', cameraId: 'rtsp://invalid' } };
    assert.equal((await ingest(badCamera)).status, 400);
    const oversizedJpeg = Buffer.concat([
      sample.subarray(0, 2),
      ...Array.from({ length: 12 }, () => applicationMarker),
      sample.subarray(2),
    ]);
    const oversized = { ...second, jpeg: oversizedJpeg.toString('base64') };
    const rejected = await ingest(oversized);
    assert.equal(rejected.status, 400);
    assert.deepEqual(await rejected.json(), { error: 'Недопустимый размер снимка тревоги' });
    await f.restart();
    const origin = `http://127.0.0.1:${(f.server.address() as AddressInfo).port}`;
    const local = new HubDatabase(databaseUrl!, { schema: f.schema });
    const publisher = await HubCloudNotifications.open(local, {
      privateConfig: () => ({
        version: 1,
        revision: 1,
        installationId,
        enabled: true,
        url: origin,
        name: 'Дом с тревогами',
        claim: {
          protocolVersion: 1,
          homeId: home.id,
          hubId: hub.hubId,
          broker: {
            username: hub.hubId,
            password: hub.broker.password,
            brokerUrl: 'mqtts://localhost:8883',
          },
        },
      }),
    });
    const stream = await member.call(streamRoute);
    const reader = stream.body!.getReader();
    try {
      assert.equal(stream.status, 200);
      assert.match(stream.headers.get('content-type')!, /^text\/event-stream/);
      assert.equal(new TextDecoder().decode((await reader.read()).value), ': ready\n\n');
      const target = { hubId: hub.hubId, installationId, origin };
      await enqueueCloudNotifications(local, target, new Date(second.at), [second], true);
      publisher.start();
      const pending = async () =>
        (await local.query('SELECT 1 FROM hub_cloud_notification_outbox')).rowCount;
      for (let attempt = 0; attempt < 120 && (await pending()); attempt++)
        await new Promise((resolve) => setTimeout(resolve, 25));
      assert.equal(await pending(), 0, 'Cloud acknowledged and cleared the persisted hub event');
      assert.equal(new TextDecoder().decode((await reader.read()).value), 'data: changed\n\n');
    } finally {
      await reader.cancel();
      await publisher.stop();
      await local.close();
    }
    assert.equal((await ingest(second)).status, 200);
    const delivered = await inbox();
    assert.equal(delivered.unread, 1);
    assert.equal(delivered.notifications.length, 1);
    assert.ok(delivered.notifications[0].receivedUs >= notificationSinceUs);
    assert.equal(delivered.notifications[0].message, second.message);
    assert.equal(delivered.notifications[0].homeId, home.id);
    assert.equal('jpeg' in delivered.notifications[0], false);
    const { hasPhoto, kind, cameraId, deviceId } = delivered.notifications[0];
    assert.equal(hasPhoto, true);
    assert.deepEqual({ kind, cameraId, deviceId }, second.metadata);
    const { rows: attachments } = await f.db.query<{ jpeg: Buffer }>(
      'SELECT jpeg FROM cloud_notifications WHERE hub_id=$1 AND event_id=$2',
      [hub.hubId, second.id],
    );
    assert.deepEqual(
      attachments.map((entry) => entry.jpeg),
      [jpeg],
    );
    const { id } = delivered.notifications[0];
    const photoRoute = '/api/v1/notifications/' + id + '/photo';
    assert.equal((await outsider.call(photoRoute)).status, 404);
    assert.equal((await f.client().call(photoRoute)).status, 401);
    const photo = await member.call(photoRoute);
    assert.deepEqual(await photo.json(), { jpeg: second.jpeg });
    assert.equal(photo.headers.get('cache-control'), 'no-store');
    assert.equal(
      (await member.call('/api/v1/notifications/read', { id }, 'PATCH', undefined, false)).status,
      403,
    );
    assert.equal((await member.call('/api/v1/notifications/read', { id }, 'PATCH')).status, 200);
    assert.equal((await inbox()).unread, 0);
    assert.equal((await inbox()).notifications[0].read, true);
    assert.equal((await inbox(f.owner)).unread, 2);

    assert.equal((await configure(true, [])).status, 200);
    assert.equal((await member.call(photoRoute)).status, 404);
    assert.deepEqual(await inbox(), { unread: 0, notifications: [] });
    assert.equal((await configure(true)).status, 200);
    assert.equal((await member.call(photoRoute)).status, 404);
    assert.deepEqual(await inbox(), { unread: 0, notifications: [] });
    assert.equal(
      (await f.owner.call(`/api/v1/homes/${home.id}/hubs/${hub.hubId}`, {}, 'DELETE')).status,
      200,
    );
    assert.equal((await ingest(notification('Отозванный хаб'))).status, 401);
  },
);

test(
  'avatars are private, bounded, versioned and persist across sessions and migrations',
  options,
  async (t) => {
    const f = await fixture(t);
    const self = '/api/v1/auth/avatar';
    const users = '/api/v1/admin/users';
    const credentials = { username: 'profile.user', password: 'Direct-password-123' };
    const access = { isAdmin: false, notificationsEnabled: false, homeIds: [] };
    const created = await f.owner.call(users, { ...credentials, ...access });
    const { user } = (await created.json()) as { user: AdminUserView };
    const target = users + '/' + user.id + '/avatar';
    assert.ok(!('avatarVersion' in user));
    const client = f.client();
    assert.equal((await client.call(self)).status, 401);
    await client.session(await client.call('/api/v1/auth/login', credentials));
    assert.deepEqual(await client.call(self).then((r) => r.json()), { avatar: null });
    assert.equal((await client.call(target)).status, 403);
    assert.equal((await client.call(target, { avatar: null })).status, 403);
    assert.equal((await f.owner.call(users + '/' + randomUUID() + '/avatar')).status, 404);
    assert.equal((await f.owner.call(users + '/invalid/avatar')).status, 404);

    // Solid grey 256 × 256 baseline JPEG.
    const avatar =
      '/9j/4AAQSkZJRgABAgAAAQABAAD//gAPTGF2YzYzLjEuMTAyAP/bAEMACAQEBAQEBQUFBQUFBgYGBgYGBgYGBgYGBgcHBwgICAcHBwYGBwcICAgICQkJCAgICAkJCgoKDAwLCw4ODhERFP/EAEoAAQAAAAAAAAAAAAAAAAAAAAABAQAAAAAAAAAAAAAAAAAAAAAQAQAAAAAAAAAAAAAAAAAAAAARAQAAAAAAAAAAAAAAAAAAAAD/wAARCAEAAQADASIAAhEAAxEA/9oADAMBAAIRAxEAPw' +
      'A'.repeat(512) +
      'D/2Q==';
    assert.equal((await client.call(self, { avatar }, 'POST', undefined, false)).status, 403);
    assert.equal((await f.owner.call(target, { avatar }, 'POST', undefined, false)).status, 403);
    const saved = await client.call(self, { avatar });
    assert.equal(saved.status, 200);
    assert.equal(saved.headers.get('cache-control'), 'no-store');
    assert.deepEqual(await saved.json(), { avatar });
    await f.db.migrate();
    const session = await client.session(await client.call('/api/v1/session'));
    const version = session.user?.avatarVersion;
    assert.ok(version);
    assert.ok(!JSON.stringify(session).includes(avatar));
    const again = f.client();
    const login = await again.session(await again.call('/api/v1/auth/login', credentials));
    assert.equal(login.user?.avatarVersion, version);
    assert.deepEqual(await again.call(self).then((r) => r.json()), { avatar });
    const list = (await f.owner.call(users).then((r) => r.json())) as AdminUsersView;
    assert.equal(list.users.find((item) => item.id === user.id)?.avatarVersion, version);
    assert.ok(!JSON.stringify(list).includes(avatar));
    const updated = await f.owner.call(users + '/' + user.id, access, 'PATCH');
    assert.equal(((await updated.json()) as { user: AdminUserView }).user.avatarVersion, version);
    assert.deepEqual(await f.owner.call(self).then((r) => r.json()), { avatar: null });
    assert.deepEqual(await f.owner.call(target).then((r) => r.json()), { avatar });

    const wrongSize = Buffer.from(avatar, 'base64');
    wrongSize.writeUInt16BE(257, wrongSize.indexOf(Buffer.from([0xff, 0xc0])) + 5);
    for (const bad of [
      {},
      { avatar, userId: f.ownerSession.user!.id },
      { avatar: false },
      { avatar: 'data:image/jpeg;base64,' + avatar },
      { avatar: avatar + ' ' },
      { avatar: '/9j/2Q==' },
      { avatar: wrongSize.toString('base64') },
      { avatar: 'A'.repeat(65540) },
    ])
      assert.equal((await client.call(self, bad)).status, 400);
    assert.equal((await client.call(self, { avatar: 'A'.repeat(70000) })).status, 413);
    assert.deepEqual(await client.call(self).then((r) => r.json()), { avatar });
    assert.deepEqual(await f.owner.call(target, { avatar }).then((r) => r.json()), { avatar });
    const changed = await client.session(await client.call('/api/v1/session'));
    assert.ok(changed.user?.avatarVersion && changed.user.avatarVersion !== version);
    assert.deepEqual(await client.call(self, { avatar: null }).then((r) => r.json()), {
      avatar: null,
    });
    assert.deepEqual(await f.owner.call(target).then((r) => r.json()), { avatar: null });
    const cleared = await client.session(await client.call('/api/v1/session'));
    assert.ok(!('avatarVersion' in cleared.user!));
  },
);

test(
  'an administrator can create a scoped user who can sign in without an invitation',
  options,
  async (t) => {
    const f = await fixture(t);
    const home = await f.home('Назначенный дом');
    const otherHome = await f.home('Другой дом');
    const route = '/api/v1/admin/users';
    const account: AdminUserCreate = {
      username: '  HOUSE.User  ',
      password: 'Direct-password-123',
      isAdmin: false,
      notificationsEnabled: false,
      homeIds: [home.id.toUpperCase()],
    };
    const client = f.client();
    assert.equal((await client.call(route, account)).status, 401);
    assert.equal((await f.owner.call(route, account, 'POST', undefined, false)).status, 403);
    const created = await f.owner.call(route, account);
    assert.equal(created.status, 201);
    const { user } = (await created.json()) as { user: AdminUserView };
    assert.deepEqual(user, {
      id: user.id,
      username: 'house.user',
      email: null,
      name: 'house.user',
      isAdmin: false,
      notificationsEnabled: false,
      homeIds: [home.id],
    });
    const login = await client.call('/api/v1/auth/login', {
      username: 'HOUSE.USER',
      password: account.password,
    });
    assert.equal(login.status, 200);
    const session = await client.session(login);
    assert.equal(session.user!.id, user.id);
    assert.equal(session.user!.notificationsEnabled, false);
    const { homes } = (await client.call('/api/v1/homes').then((r) => r.json())) as {
      homes: HomeView[];
    };
    assert.deepEqual(homes, [
      { ...home, role: 'operator', securityControl: false, canConfigure: false },
    ]);
    assert.equal((await client.call(`/api/v1/homes/${otherHome.id}`)).status, 404);
    assert.equal((await client.call(route, { ...account, username: 'unauthorized' })).status, 403);
    assert.equal((await f.owner.call(route, { ...account, username: 'house.USER' })).status, 409);

    const admin = await f.owner.call(route, {
      username: 'new.admin',
      password: '',
      name: ' Новый администратор ',
      isAdmin: true,
      notificationsEnabled: true,
      homeIds: [],
    });
    assert.equal(admin.status, 201);
    const { user: newAdmin } = (await admin.json()) as { user: AdminUserView };
    assert.equal(newAdmin.name, 'Новый администратор');
    assert.deepEqual(newAdmin.homeIds, []);
    const privileged = f.client();
    const adminLogin = await privileged.call('/api/v1/auth/login', {
      username: newAdmin.username,
      password: '',
    });
    assert.equal(adminLogin.status, 200);
    assert.equal((await privileged.session(adminLogin)).user!.isAdmin, true);
    assert.equal((await privileged.call(route)).status, 200);
    assert.equal((await privileged.call(`/api/v1/homes/${home.id}`)).status, 404);
  },
);

test('cloud user creation rolls the user back when a home assignment fails', options, async (t) => {
  const f = await fixture(t);
  const home = await f.home();
  const route = '/api/v1/admin/users';
  const account: AdminUserCreate = {
    username: 'rollback-test',
    password: 'Direct-password-123',
    isAdmin: false,
    notificationsEnabled: true,
    homeIds: [home.id],
  };
  assert.equal((await f.owner.call(route, { ...account, password: 'short' })).status, 400);
  assert.equal((await f.owner.call(route, { ...account, password: undefined })).status, 400);
  assert.equal((await f.owner.call(route, { ...account, email: 'not-accepted@test' })).status, 400);
  assert.equal(
    (await f.owner.call(route, { ...account, homeIds: [home.id, home.id.toUpperCase()] })).status,
    400,
  );
  assert.equal(
    (await f.owner.call(route, { ...account, homeIds: [randomUUID(), home.id] })).status,
    404,
  );
  await f.db.query(
    "ALTER TABLE cloud_audit ADD CONSTRAINT reject_assignment CHECK (operation <> 'member.assign')",
  );
  assert.equal((await f.owner.call(route, account)).status, 503);
  const { users } = (await f.owner.call(route).then((r) => r.json())) as AdminUsersView;
  assert.equal(users.length, 1);
  assert.equal(users[0].id, f.ownerSession.user!.id);
});

test(
  'cloud administrators assign explicit home access without changing existing membership roles',
  options,
  async (t) => {
    const f = await fixture(t);
    const ownerId = f.ownerSession.user!.id;
    assert.equal(f.ownerSession.user!.isAdmin, true);
    assert.equal(f.ownerSession.user!.notificationsEnabled, true);
    const first = await f.home('Первый дом');
    const second = await f.home('Второй дом');
    const third = await f.home('Третий дом');
    const member = f.client();
    const invite = await f.invite(first.id, 'owner');
    const accepted = await member.call('/api/v1/invites/accept', {
      token: invite,
      email: 'member@example.test',
      name: 'Участник',
      password: 'Member-password-123',
    });
    assert.equal(accepted.status, 200);
    const memberId = (await member.session(accepted)).user!.id;
    const users = '/api/v1/admin/users';
    const update = (isAdmin: boolean, notificationsEnabled: boolean, homeIds: string[]) => ({
      isAdmin,
      notificationsEnabled,
      homeIds,
    });
    assert.equal((await member.call(users)).status, 403);
    assert.equal(
      (await member.call(`${users}/${memberId}`, update(true, true, [first.id]), 'PATCH')).status,
      403,
    );
    assert.equal((await member.call('/api/v1/homes', { name: 'Без доступа' })).status, 403);
    assert.equal((await member.call(`/api/v1/homes/${first.id}/members`)).status, 403);
    const listHomes = async () =>
      (await member.call('/api/v1/homes').then((r) => r.json())) as { homes: HomeView[] };
    const { homes } = await listHomes();
    assert.deepEqual(homes, [{ ...first, canConfigure: false }]);
    assert.equal(
      (await f.owner.call(`${users}/${ownerId}`, update(false, true, []), 'PATCH')).status,
      409,
    );

    const list = (await f.owner.call(users).then((r) => r.json())) as AdminUsersView;
    assert.equal(list.homes.length, 3);
    assert.deepEqual(
      list.users.find((user) => user.id === memberId),
      {
        id: memberId,
        username: 'member@example.test',
        email: 'member@example.test',
        name: 'Участник',
        isAdmin: false,
        notificationsEnabled: true,
        homeIds: [first.id],
      },
    );
    const assignment = update(true, false, [first.id, second.id.toUpperCase()]);
    assert.equal(
      (await f.owner.call(`${users}/${memberId}`, assignment, 'PATCH', undefined, false)).status,
      403,
    );
    const changed = await f.owner.call(`${users}/${memberId}`, assignment, 'PATCH');
    assert.equal(changed.status, 200);
    const { user } = (await changed.json()) as { user: AdminUserView };
    assert.equal(user.isAdmin, true);
    assert.equal(user.notificationsEnabled, false);
    assert.deepEqual(user.homeIds, [first.id, second.id].sort());
    const fresh = await member.session(await member.call('/api/v1/session'));
    assert.equal(fresh.user!.isAdmin, true);
    assert.equal(fresh.user!.notificationsEnabled, false);
    const { homes: assigned } = await listHomes();
    assert.deepEqual(
      assigned.map(({ id, role, canConfigure }) => ({ id, role, canConfigure })),
      [
        { id: first.id, role: 'owner', canConfigure: true },
        { id: second.id, role: 'operator', canConfigure: true },
      ],
    );
    assert.equal((await member.call(`/api/v1/homes/${second.id}/members`)).status, 200);
    assert.equal((await member.call(`/api/v1/homes/${third.id}`)).status, 404);
    assert.equal(
      (await member.call(`${users}/${ownerId}`, update(false, true, [first.id]), 'PATCH')).status,
      200,
    );
    assert.equal((await f.owner.call(users)).status, 403);
    assert.equal((await f.owner.call(`/api/v1/homes/${second.id}`)).status, 404);
    assert.equal((await f.owner.call(`/api/v1/homes/${first.id}/members`)).status, 403);
    assert.equal(
      (await member.call(`${users}/${memberId}`, update(false, false, []), 'PATCH')).status,
      409,
    );

    await f.db.migrate();
    const after = (await member.call(users).then((r) => r.json())) as AdminUsersView;
    assert.equal(after.users.find((user) => user.id === ownerId)?.isAdmin, false);
    assert.equal(after.users.find((user) => user.id === memberId)?.notificationsEnabled, false);
    assert.ok(after.homes.some((home) => home.id === third.id));
  },
);

test(
  "removing an owner invalidates that owner's unused invitations and pairing codes",
  options,
  async (t) => {
    const f = await fixture(t),
      home = await f.home();
    const token = await f.invite(home.id, 'owner', true, 'coowner@example.test');
    const coowner = f.client();
    const accepted = await coowner.call('/api/v1/invites/accept', {
      token,
      email: 'coowner@example.test',
      name: 'Другой владелец',
      password: 'Coowner-password-123',
    });
    assert.equal(accepted.status, 200);
    const coownerId = (await coowner.session(accepted)).user!.id;
    const outstanding = await f.invite(home.id, 'viewer', false, 'newperson@example.test');
    const pair = (await f.owner
      .call(`/api/v1/homes/${home.id}/pairing`, {})
      .then((response) => response.json())) as { code: string };
    assert.equal(
      (
        await f.owner.call(
          `/api/v1/admin/users/${coownerId}`,
          {
            isAdmin: true,
            notificationsEnabled: true,
            homeIds: [home.id],
          },
          'PATCH',
        )
      ).status,
      200,
    );
    assert.equal(
      (
        await coowner.call(
          `/api/v1/homes/${home.id}/members/${f.ownerSession.user!.id}`,
          {},
          'DELETE',
        )
      ).status,
      200,
    );
    assert.equal(
      (
        await f.client().call('/api/v1/invites/accept', {
          token: outstanding,
          email: 'newperson@example.test',
          name: 'Человек',
          password: 'Person-password-123',
        })
      ).status,
      404,
    );
    assert.equal(
      (
        await f.client().call('/api/v1/hubs/claim', {
          code: pair.code,
          installationId: 'new_installation_after_revoke',
        })
      ).status,
      404,
    );
    assert.equal(
      (await f.db.query('SELECT 1 FROM cloud_users WHERE email=$1', ['newperson@example.test']))
        .rowCount,
      0,
    );
  },
);

test('concurrent MFA confirmations cannot clear the enabled factor', options, async (t) => {
  const f = await fixture(t);
  const setup = (await f.owner
    .call('/api/v1/auth/totp/setup', { password: 'Owner-password-123' })
    .then((response) => response.json())) as { secret: string };
  const code = totp(setup.secret);
  const results = await Promise.all([
    f.owner.call('/api/v1/auth/totp/confirm', { code }),
    f.owner.call('/api/v1/auth/totp/confirm', { code }),
  ]);
  assert.deepEqual(results.map((response) => response.status).sort(), [200, 400]);
  const stored = (
    await f.db.query('SELECT totp_secret,totp_pending FROM cloud_users WHERE id=$1', [
      f.ownerSession.user!.id,
    ])
  ).rows[0];
  assert.ok(stored.totp_secret);
  assert.equal(stored.totp_pending, null);
});
test(
  'an old password verified before a security change cannot issue a fresh session afterward',
  options,
  async (t) => {
    const f = await fixture(t);
    const candidate = await f.server.auth.login(
      { email: 'owner@example.test', password: 'Owner-password-123' },
      'race-test',
    );
    const active = await f.server.auth.session({
      headers: { cookie: f.owner.cookie() },
    } as IncomingMessage);
    assert.ok(active);
    await f.server.auth.changePassword(
      active,
      'Owner-password-123',
      'Replacement-password-123',
      undefined,
    );
    await assert.rejects(
      f.server.auth.issue(candidate, { setHeader() {} } as unknown as ServerResponse),
      /изменились/,
    );
    assert.equal((await f.owner.call('/api/v1/homes')).status, 401);
    assert.equal(
      (
        await f.client().call('/api/v1/auth/login', {
          email: 'owner@example.test',
          password: 'Replacement-password-123',
        })
      ).status,
      200,
    );
  },
);

test(
  'a known RPC confirmation remains one confirmed journal entry when access is revoked before response',
  options,
  async (t) => {
    const f = await fixture(t),
      home = await f.home();
    await f.claim(home.id);
    const token = await f.invite(home.id, 'owner', true, 'otherowner@example.test');
    const other = f.client();
    const accepted = await other.call('/api/v1/invites/accept', {
      token,
      email: 'otherowner@example.test',
      name: 'Второй владелец',
      password: 'Otherowner-password-123',
    });
    assert.equal(accepted.status, 200);
    const otherId = (await other.session(accepted)).user!.id;
    assert.equal(
      (
        await f.owner.call(
          `/api/v1/admin/users/${otherId}`,
          {
            isAdmin: true,
            notificationsEnabled: true,
            homeIds: [home.id],
          },
          'PATCH',
        )
      ).status,
      200,
    );
    f.duringRequest(async () => {
      const change = await other.call(
        `/api/v1/admin/users/${f.ownerSession.user!.id}`,
        { isAdmin: false, notificationsEnabled: true, homeIds: [] },
        'PATCH',
      );
      assert.equal(change.status, 200);
    });
    const command = await f.owner.call(
      `/api/v1/homes/${home.id}/hub/devices/fcplcn-test/commands`,
      { controller: 'sockets', itemId: 'outlet', value: true },
    );
    assert.equal(command.status, 404, 'Revoked actor does not receive a newly privileged response');
    const entries = (
      await f.db.query('SELECT status FROM cloud_audit WHERE home_id=$1 AND operation=$2', [
        home.id,
        'POST /devices/fcplcn-test/commands',
      ])
    ).rows;
    assert.deepEqual(
      entries.map((row) => row.status),
      ['confirmed'],
    );
  },
);

test('only cloud admins can read server and remote hub resources', options, async (t) => {
  const f = await fixture(t);
  const home = await f.home();
  const source = '/api/v1/system/metrics';
  const remote = '/api/v1/homes/' + home.id + '/hub/system/metrics';
  const member = f.client();
  await member.session(
    await member.call('/api/v1/invites/accept', {
      token: await f.invite(home.id, 'owner'),
      email: 'member@example.test',
      name: 'Владелец дома',
      password: 'Member-password-123',
    }),
  );
  for (const path of [source, remote]) {
    assert.equal((await f.client().call(path)).status, 401);
    assert.equal((await member.call(path)).status, 403);
    assert.equal((await member.call(path + '?period=live')).status, 403);
    assert.equal((await f.owner.call(path + '?period=day&period=week')).status, 400);
  }
  const server = await f.owner.call(source);
  assert.equal(server.status, 200);
  assert.equal(server.headers.get('cache-control'), 'no-store');
  assert.equal(((await server.json()) as { period: string }).period, 'hour');
  const live = await f.owner.call(source + '?period=live');
  assert.equal(live.status, 200);
  assert.equal(((await live.json()) as { intervalMs: number }).intervalMs, 2000);
  assert.equal((await f.owner.call(remote)).status, 503);
  const { hubId } = await f.claim(home.id);
  assert.equal((await f.owner.call(remote + '?period=week')).status, 200);
  assert.deepEqual(f.requests.at(-1)?.body, { period: 'week' });
  assert.equal(f.requests.at(-1)?.hubId, hubId);
  assert.equal(f.requests.at(-1)?.path, '/system/metrics');
  assert.equal((await f.owner.call(remote + '?period=live')).status, 200);
  assert.deepEqual(f.requests.at(-1)?.body, { period: 'live' });
  assert.equal((await f.db.query('SELECT 1 FROM cloud_system_metrics')).rowCount, 1);
});
