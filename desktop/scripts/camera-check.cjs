'use strict';

/** Run after build:tiles with a desktop session, OpenSSL and FFmpeg. No physical hub required. */
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs/promises');
const https = require('node:https');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { _electron, expect } = require('@playwright/test');

const root = join(__dirname, '..');
const filename = 'FCPLCn-archive-test.ts';
const officePrerollMs = 1250;

async function fixture(dir) {
  execFileSync(
    'openssl',
    [
      'req',
      '-new',
      '-x509',
      '-nodes',
      '-newkey',
      'rsa:2048',
      '-days',
      '1',
      '-subj',
      '/CN=localhost',
      '-addext',
      'subjectAltName=IP:127.0.0.1',
      '-keyout',
      'key.pem',
      '-out',
      'cert.pem',
    ],
    { cwd: dir, stdio: 'ignore' },
  );
  execFileSync(
    'ffmpeg',
    [
      '-loglevel',
      'error',
      '-f',
      'lavfi',
      '-i',
      'testsrc2=s=640x360:r=10',
      '-t',
      '12',
      '-c:v',
      'libx264',
      '-preset',
      'ultrafast',
      '-g',
      '20',
      '-sc_threshold',
      '0',
      '-f',
      'hls',
      '-hls_time',
      '2',
      '-hls_list_size',
      '0',
      '-hls_segment_filename',
      'segment-%08d.ts',
      'index.m3u8',
    ],
    { cwd: dir },
  );
  const key = await fs.readFile(join(dir, 'key.pem'));
  const cert = await fs.readFile(join(dir, 'cert.pem'), 'utf8');
  const clip = await fs.readFile(join(dir, 'segment-00000000.ts'));
  const jpeg = await fs.readFile(join(root, '../hub/server/assets/camera-demo.jpg'), 'base64');
  const user = {
    id: randomUUID(),
    name: 'Администратор',
    username: 'operator',
    isAdmin: true,
    notificationsEnabled: true,
  };
  const notice = {
    id: randomUUID(),
    homeName: 'Загородный дом',
    at: new Date().toISOString(),
    message: 'Хаб подключён',
    read: false,
  };
  const water = {
    id: 'water',
    name: 'Водоснабжение',
    available: true,
    latched: false,
    error: null,
    relayId: 'rly-0/2',
    valveOpen: false,
    sensors: [{ id: 'leak', name: 'Кухня', wet: false, inputId: 'in-0/3', contact: 'no' }],
  };
  const home = { id: randomUUID(), name: 'Загородный дом', role: 'owner', canConfigure: true };
  const guard = { active: false, online: true, lastTouch: new Date().toISOString() };
  const office = { ...home, id: randomUUID(), name: 'Офис', canConfigure: false, role: 'viewer' };
  notice.homeId = home.id;
  const officeCamera = { id: randomUUID(), name: 'Холл', revision: 1 };
  const base = '/api/v1/homes/' + home.id;
  const csrfToken = 'x'.repeat(43);
  const cookie = '__Host-fcplcn_cloud=' + 'c'.repeat(43);
  const profiles = [
    { id: 'main', name: 'Основной' },
    { id: 'sub', name: 'Дополнительный' },
  ];
  const cameras = ['Ворота', 'Гараж', 'Двор'].map((name, i) => ({
    id: randomUUID(),
    name,
    revision: 1,
    recordingStatus: { state: i ? 'disabled' : 'recording' },
    settings: {
      host: '192.168.10.' + (30 + i),
      onvifPort: 80,
      rtspPort: 554,
      rtspPath: '',
      protocol: 'onvif',
      channel: 'main',
      profiles,
      username: '',
      hasPassword: false,
      recording: { enabled: !i, channel: 'main', folder: 'Архив', retentionDays: 7 },
    },
  }));
  const monitor = {
    owner: 'cloud:' + user.id,
    screens: [{ screen: 1, layout: '4', cameras: [cameras[0].id], revision: 1 }],
  };
  const streams = new Map(),
    snapshots = [],
    errors = [];
  let downloadAt;
  const busyArchives = new Set();
  const plcNetwork = { address: '192.168.10.8', subnet: '192.168.10.0/24' };
  const candidates = [
    {
      deviceId: 'fcplcn-workshop',
      ip: '192.168.10.41',
      name: 'Мастерская',
      boardId: 'kincony-b8',
      boardName: 'KinCony B8',
    },
    {
      deviceId: 'fcplcn-terrace',
      ip: '192.168.10.52',
      name: 'Терраса',
      boardId: 'fcplcn-161608-1v0',
      boardName: 'FCPLCn-161608-1v0',
    },
  ];
  let paired = false;
  async function route(req, res) {
    const { pathname, searchParams } = new URL(req.url, 'https://localhost');
    const json = (object, status = 200) =>
      res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(object));
    const binary = (type, data) =>
      res.writeHead(200, { 'Content-Type': type, 'Content-Length': data.length }).end(data);
    let bytes = '';
    for await (const chunk of req) bytes += chunk;
    const body = bytes && JSON.parse(bytes);
    if (pathname === '/api/v1/auth/login') {
      res.setHeader('Set-Cookie', cookie + '; Path=/; HttpOnly; SameSite=Strict; Secure');
      return json({ authenticated: true, user, csrfToken });
    }
    assert.ok(req.headers.cookie === cookie, 'Missing cloud session');
    if (req.method !== 'GET') assert.ok(req.headers['x-fcplcn-csrf'] === csrfToken, 'Missing CSRF');
    if (pathname === '/api/v1/session') return json({ authenticated: true, user, csrfToken });
    if (pathname === '/api/v1/auth/logout') return json({ ok: true });
    if (pathname === '/api/v1/homes') return json({ homes: [home, office] });
    if (pathname === '/api/v1/notifications')
      return json({ notifications: [notice], unread: notice.read ? 0 : 1 });
    if (pathname === '/api/v1/notifications/stream') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      return res.write(': connected\n\n');
    }
    if (pathname === '/api/v1/notifications/read') {
      assert.equal(req.method, 'PATCH');
      notice.read = true;
      return json({ ok: true });
    }
    if (pathname === '/api/v1/admin/users')
      return json({ users: [{ ...user, homeIds: [home.id] }], homes: [home, office] });
    if (pathname === base + '/history') return json({ events: [] });
    if (pathname === base + '/tile-layout') return json({ revision: 0, order: [] });
    const second = '/api/v1/homes/' + office.id + '/hub/cameras';
    if (pathname === second) return json({ cameras: [officeCamera] });
    if (pathname === second + '/' + officeCamera.id + '/snapshot')
      return json({ jpeg, capturedAt: new Date().toISOString() });
    const officeBase = '/api/v1/homes/' + office.id;
    const target = pathname.startsWith(officeBase + '/hub/') ? officeBase : base;
    assert.ok(pathname.startsWith(target + '/hub/'), 'Unexpected camera route ' + pathname);
    const path = pathname.slice(target.length + 4);
    if (path.startsWith('/plc-discovery/')) {
      assert.equal(target, base);
      assert.equal(searchParams.size, 0);
      if (path === '/plc-discovery/network') {
        assert.equal(req.method, 'GET');
        return json(plcNetwork);
      }
      assert.equal(req.method, 'POST');
      if (path === '/plc-discovery/scan') {
        assert.deepEqual(body, {});
        return json({ ...plcNetwork, devices: candidates.slice(paired ? 1 : 0) });
      }
      assert.equal(path, '/plc-discovery/add');
      const { deviceId, ip } = candidates[0];
      if (!body.username) {
        assert.deepEqual(body, { deviceId, ip });
        return json({ error: 'PLC отклонил логин или пароль веб-панели.' }, 422);
      }
      assert.deepEqual(body, { deviceId, ip, username: 'admin', password: 'test-plc' });
      paired = true;
      return json({ deviceId }, 202);
    }
    if (path === '/scenes/home/run') {
      assert.equal(req.method, 'POST');
      return json({ id: randomUUID(), sceneId: 'home', status: 'empty', results: [] });
    }
    if (path === '/devices/fcplcn-demo/service/controllers/leaks/valve') {
      assert.deepEqual(body, { id: 'water', open: true, baseRevision: 7 });
      water.valveOpen = true;
      return json({ ok: true, revision: 7, items: [water] });
    }
    if (path === '/overview')
      return json({
        product: { name: 'FCPLCn' },
        commands: [],
        outages: [],
        now: Date.now(),
        cloud: { online: guard.online },
        broker: { connected: true },
        houseSecurity: {
          desiredArmed: false,
          revision: 1,
          busy: false,
          error: null,
          lastEvent: {
            eventId: 'key-1',
            deviceId: 'fcplcn-demo',
            keyName: 'Семейная',
            at: guard.lastTouch,
            value: false,
          },
          devices: [
            {
              deviceId: 'fcplcn-demo',
              name: 'Контроллер',
              configured: true,
              enabled: true,
              online: true,
              actualArmed: false,
              phase: 'disarmed',
              status: 'confirmed',
            },
            {
              deviceId: 'fcplcn-garage',
              name: 'Гараж',
              configured: true,
              enabled: true,
              online: false,
              actualArmed: null,
              status: 'offline',
            },
          ],
        },
        devices: [
          ...(paired
            ? [
                {
                  id: candidates[0].deviceId,
                  name: candidates[0].name,
                  status: 'online',
                  online: true,
                  controllers: {},
                },
              ]
            : []),
          {
            id: 'fcplcn-demo',
            bootId: 'start-1',
            management: { supported: true, busy: false },
            status: 'online',
            online: true,
            name: 'Контроллер',
            room: 'Прихожая',
            controllers: {
              lights: {
                fresh: true,
                data: {
                  enabled: true,
                  revision: 1,
                  items: [{ id: 'hall', name: 'Свет в прихожей', enabled: true, actual: false }],
                },
              },
              leaks: { fresh: true, data: { enabled: true, revision: 7, items: [water] } },
              security: {
                fresh: true,
                data: {
                  enabled: true,
                  armed: false,
                  readyToArm: true,
                  sirenActual: false,
                  items: [
                    {
                      id: 'door',
                      name: 'Дверь',
                      inputId: 'in-0/1',
                      available: true,
                      active: guard.active,
                    },
                    {
                      id: 'other',
                      name: 'Окно',
                      sensorType: 'window',
                      inputId: 'in-0/2',
                      available: true,
                      active: false,
                    },
                  ],
                },
              },
            },
          },
          {
            id: 'fcplcn-garage',
            name: 'Гараж',
            online: false,
            status: 'offline',
            controllers: {
              security: {
                fresh: false,
                data: {
                  enabled: true,
                  armed: false,
                  items: [
                    {
                      id: 'motion',
                      name: 'Движение',
                      sensorType: 'motion',
                      available: true,
                      active: true,
                    },
                  ],
                },
              },
            },
          },
        ],
        scenes: {
          definitions: [
            {
              id: 'home',
              name: 'Я дома',
              description: 'Снять охрану и открыть краны при отсутствии тревоги.',
            },
            { id: 'away', name: 'Ушел', description: 'Поставить дом под охрану и перекрыть воду.' },
            { id: 'prepare', name: 'Готовлюсь', description: 'Подготовить свет и комфорт.' },
          ].map((scene) => ({ ...scene, builtin: true, revision: 1, actions: [], schedule: null })),
          activeRun: null,
          runs: [],
        },
      });
    if (path === '/cameras/discover') {
      assert.equal(body.address, '192.168.10.1');
      return json({
        address: body.address,
        subnet: '192.168.10.0/24',
        cameras: [{ name: 'Терраса', host: '192.168.10.42', onvifPort: 80 }],
      });
    }
    if (path === '/cameras/profiles') return json({ profiles });
    if (path === '/security/cameras')
      return json({
        devices: {
          'fcplcn-demo': {
            bindings: { door: cameras[0].id },
            cameras: [{ id: cameras[0].id, name: cameras[0].name }],
          },
        },
      });
    if (path === '/cameras/archive-folders') {
      if (req.method === 'GET') return json({ folders: ['Архив', 'Двор'] });
      const camera = cameras.find((c) => c.id === body.id);
      assert.equal(camera.revision, body.baseRevision);
      camera.settings.recording.folder = body.folder;
      camera.revision++;
      return json({ folder: body.folder, camera });
    }
    if (path === '/cameras')
      return json({
        cameras: home.canConfigure ? cameras : cameras.map(({ settings, ...item }) => item),
      });
    if (path === '/cameras/monitor') {
      if (req.method === 'PUT') {
        const { baseRevision, ...screen } = body;
        assert.equal(baseRevision, monitor.screens[0].revision);
        monitor.screens[0] = { ...screen, revision: baseRevision + 1 };
      }
      return json(monitor);
    }
    const [, group, id, file] = path.split('/');
    if (group === 'camera-streams' && streams.has(id)) {
      assert.equal(streams.get(id).target, target);
      if (req.method === 'DELETE') {
        streams.delete(id);
        return json({ ok: true });
      }
      if (file === 'status') return json({ ready: true });
      if (file === 'index.m3u8' || /^segment-\d{8}\.ts$/.test(file))
        return binary(
          file === 'index.m3u8' ? 'application/vnd.apple.mpegurl' : 'video/mp2t',
          await fs.readFile(join(dir, file)),
        );
    }
    const available = target === officeBase ? [officeCamera] : cameras;
    if (group === 'cameras' && available.some((camera) => camera.id === id)) {
      if (file === 'snapshot') {
        snapshots.push(searchParams.get('channel'));
        return json({ jpeg, capturedAt: new Date().toISOString() });
      }
      if (file === 'profiles') return json({ channel: 'main', profiles });
      if (file === 'stream') {
        const stream = randomUUID();
        streams.set(stream, { ...body, target });
        // The office stream starts at an earlier keyframe. The home uses the legacy reply.
        if (target === officeBase && body.archiveAt >= new Date('2025-03-01T01:02:03').getTime())
          return json({ id: stream, archiveStartAt: body.archiveAt - officePrerollMs }, 202);
        return json({ id: stream }, 202);
      }
      if (file === 'archive') {
        const from = Number(searchParams.get('from')),
          to = Number(searchParams.get('to'));
        const startAt = from + 3600000;
        if (target === officeBase) {
          if (!busyArchives.has(from)) {
            busyArchives.add(from);
            return json({ error: 'Хаб занят' }, 429);
          }
          return json({
            from,
            to,
            intervals: [
              { startAt: startAt + 2000, endAt: startAt + 4500 },
              { startAt: startAt + 6500, endAt: startAt + 300000 },
            ],
          });
        }
        return json({ from, to, intervals: [{ startAt, endAt: startAt + 300000 }] });
      }
      if (file === 'archive-download') {
        downloadAt = Number(searchParams.get('at'));
        res.setHeader('Content-Disposition', 'attachment; filename="' + filename + '"');
        return binary('video/mp2t', clip);
      }
    }
    throw new Error('Unrecognized fixture route ' + path);
  }
  const server = https.createServer({ key, cert }, (req, res) =>
    route(req, res).catch((error) => {
      errors.push(error.message);
      res.writeHead(500).end();
    }),
  );
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    server,
    cert,
    origin: 'https://127.0.0.1:' + server.address().port,
    home,
    user,
    office,
    officeCamera,
    guard,
    cameras,
    monitor,
    streams,
    snapshots,
    errors,
    clip,
    get downloadAt() {
      return downloadAt;
    },
  };
}

async function checkControllerSearch(app, page, mock) {
  const count = app.windows().length;
  await page.locator('nav [data-tab=controllers]').click();
  await expect(page.locator('[data-device-id=fcplcn-demo]')).toBeVisible();
  await page.screenshot({ path: join(root, '.artifacts', 'home-controllers.png'), scale: 'css' });
  await page.getByRole('button', { name: 'Найти и добавить ПЛК' }).click();
  const dialog = page.locator('dialog.local-plc-search[open]');
  await expect(dialog).toContainText(mock.home.name);
  await expect(dialog.locator('input')).toHaveCount(0);
  await expect(dialog.locator('.plc-search-network')).toContainText('192.168.10.8');
  await expect(dialog.locator('.plc-search-network')).toContainText('192.168.10.0/24');
  const cards = dialog.locator('article.new-device-card');
  await expect(cards).toHaveCount(2);
  const picture = await cards.first().locator('.plc-board-art').boundingBox();
  assert.ok(
    picture.width >= 240 && picture.height >= 150,
    'PLC models should be easy to distinguish',
  );
  await page.screenshot({ path: join(root, '.artifacts', 'home-plc-search.png'), scale: 'css' });
  await cards.first().getByRole('button', { name: 'Добавить' }).click();
  const login = dialog.locator('dialog.new-device-dialog[open]');
  await login.getByLabel('Пароль PLC').fill('test-plc');
  await login.getByRole('button', { name: 'Подключить PLC' }).click();
  await expect(dialog).toBeHidden({ timeout: 10000 });
  await expect(page.locator('[data-device-id=fcplcn-workshop]')).toBeVisible();
  await page.getByRole('button', { name: 'Найти и добавить ПЛК' }).click();
  await expect(cards).toHaveCount(1);
  await expect(cards).toContainText('fcplcn-terrace');
  const remaining = await cards.locator('.plc-board-art').boundingBox();
  assert.ok(remaining.width >= 240 && remaining.height >= 150);
  await dialog.getByRole('button', { name: 'Закрыть поиск ПЛК' }).click();
  await expect(dialog).toBeHidden();
  assert.equal(app.windows().length, count);
}

async function checkMonitors(app, page, mock) {
  async function open(trigger) {
    const [window] = await Promise.all([app.waitForEvent('window', { timeout: 10000 }), trigger()]);
    window.setDefaultTimeout(7500);
    window.on('pageerror', (e) => mock.errors.push(e.message));
    await expect(window.locator('.camera-monitor-grid')).toBeVisible();
    return window;
  }
  async function closeWindow(view) {
    const closed = view.waitForEvent('close');
    // Click the native close button path. A renderer-initiated close bypasses that event.
    const native = await app.browserWindow(view);
    await native.evaluate((window) => window.close());
    await closed;
  }
  async function verifyPlayback(view, count) {
    await expect(view.locator('[data-camera-video-state=ready]')).toHaveCount(count, {
      timeout: 15000,
    });
    await expect
      .poll(() =>
        view
          .locator('video')
          .evaluateAll(
            (videos) =>
              videos.filter((v) => !v.paused && v.currentTime > 0.1 && v.videoWidth === 640).length,
          ),
      )
      .toBe(count);
  }
  const monitor = await open(() => page.locator('[data-monitor-window]').click());
  await verifyPlayback(monitor, 1);
  const officeKey = mock.office.id + ':' + mock.officeCamera.id;
  await monitor.getByLabel('Камера для плитки 2').selectOption(officeKey);
  await verifyPlayback(monitor, 2);
  const alarm = await open(() =>
    page.evaluate((settings) => window.homeCloud.openMonitor(settings), {
      homeId: mock.home.id,
      cameraId: mock.cameras[2].id,
    }),
  );
  await verifyPlayback(alarm, 1);
  await expect(alarm.locator('.camera-monitor-tile')).toHaveCount(1);
  await expect(alarm.getByLabel('Камера для плитки 1')).toHaveValue(
    mock.home.id + ':' + mock.cameras[2].id,
  );
  await closeWindow(alarm);
  await expect.poll(() => mock.streams.size).toBe(2);
  await monitor.getByRole('button', { name: 'Архив', exact: true }).click();
  await monitor.getByLabel('Дата записи').fill('2025-03-01');
  await monitor.getByLabel('Время записи').fill('01:02:03');
  await monitor.getByRole('button', { name: 'Смотреть вместе' }).click();
  await verifyPlayback(monitor, 2);
  const timestamp = new Date('2025-03-01T01:02:03').getTime();
  assert.equal([...mock.streams.values()].filter((row) => row.archiveAt === timestamp).length, 2);
  await expect
    .poll(() =>
      monitor
        .locator('video')
        .evaluateAll(
          (videos, offset) => Math.abs(videos[0].currentTime - (videos[1].currentTime - offset)),
          officePrerollMs / 1000,
        ),
    )
    .toBeLessThan(0.35);
  await monitor.screenshot({
    path: join(root, '.artifacts', 'home-window-archive.png'),
    scale: 'css',
  });
  await monitor.getByRole('button', { name: 'Пауза' }).click();
  await expect.poll(() => [...mock.streams.values()].filter((row) => row.archiveAt).length).toBe(0);
  await expect(monitor.locator('canvas:visible')).toHaveCount(2);
  await monitor.getByRole('button', { name: 'Продолжить' }).click();
  await verifyPlayback(monitor, 2);
  // A later track joins, disappears in a gap and rejoins without restarting the first.
  await monitor.getByLabel('Время записи').fill('01:00:00');
  await monitor.getByRole('button', { name: 'Смотреть вместе' }).click();
  const first = new Date('2025-03-01T01:00:00').getTime();
  const secondTile = monitor.locator('[data-camera-monitor-tile="1"]');
  await expect(secondTile).toContainText('Нет записи');
  await verifyPlayback(monitor, 2);
  const primary = [...mock.streams].find(([, stream]) => stream.archiveAt === first)[0];
  await expect(secondTile).toContainText('Нет записи', { timeout: 7000 });
  await expect(secondTile.locator('video:visible, canvas:visible')).toHaveCount(0);
  await verifyPlayback(monitor, 2);
  assert.ok(mock.streams.has(primary));
  assert.ok([...mock.streams.values()].some((row) => row.archiveAt >= first + 6500));
  await monitor.getByLabel('Время записи').fill('12:00:00');
  await expect(monitor.getByRole('button', { name: 'Смотреть вместе' })).toBeDisabled();
  await monitor.getByRole('button', { name: 'Эфир', exact: true }).click();
  await verifyPlayback(monitor, 2);
  await monitor.getByLabel('Раскладка').selectOption('focus');
  await expect(monitor.locator('.camera-monitor-tile')).toHaveCount(6);
  await monitor.screenshot({
    path: join(root, '.artifacts', 'home-window-focus.png'),
    scale: 'css',
  });
  await closeWindow(monitor);
  const restored = await open(() => page.locator('[data-monitor-window]').click());
  await expect(restored.locator('.camera-monitor-tile')).toHaveCount(6);
  await verifyPlayback(restored, 2);
  await closeWindow(restored);
}

async function check(app, dir, mock) {
  const page = await app.firstWindow({ timeout: 15000 });
  page.setDefaultTimeout(7500);
  if (process.env.HOME_TEST_EXECUTABLE) {
    const later = page.locator('#updates[open] [data-update="close"]').filter({ hasText: 'Позже' });
    await page.addLocatorHandler(later, () => later.click());
  }
  const errors = mock.errors;
  page.on('pageerror', (error) => errors.push(error.message));
  const downloads = join(dir, 'downloads');
  await fs.mkdir(downloads);
  // Trust only this test's loopback certificate in the short-lived Electron process.
  const profile = await app.evaluate(
    ({ app }, { downloads, cert }) => {
      app.setPath('downloads', downloads);
      process.getBuiltinModule('tls').setDefaultCACertificates([cert]);
      return app.getPath('userData');
    },
    { downloads, cert: mock.cert },
  );
  assert.equal(await fs.realpath(profile), await fs.realpath(dir));
  const field = (name) => page.locator('#login [name="' + name + '"]');
  await field('origin').fill(mock.origin);
  await field('username').fill(mock.user.username);
  await field('password').fill('camera-check');
  await field('remember').uncheck();
  await page.locator('#login button[type=submit]').click();
  await page.locator('[data-object]').first().click();
  await expect(page.locator('.overview')).toBeVisible();

  const shot = (name) =>
    page.screenshot({
      path: join(root, '.artifacts', 'home-camera-' + name + '.png'),
      scale: 'css',
    });
  await page.locator('.quick-panel [data-scene="0"]').click();
  await expect(page.locator('#toast')).toContainText('Хаб не видит ПЛК с охраной.');
  await expect(page.locator('.bell b')).toHaveText('1');
  await page.locator('.bell').click();
  await expect(page.locator('[data-cloud-notification]')).toContainText('Хаб подключён');
  await page.getByText('Отметить все прочитанными').click();
  await expect(page.locator('.bell b')).toHaveCount(0);
  await page.locator('[data-action=profile]').click();
  await page.locator('[data-tab=profile]').click();
  await expect(page.getByText('Профиль и безопасность')).toBeVisible();
  await page.locator('nav [data-tab=admin]').click();
  await expect(page.locator('[data-admin-user]')).toBeVisible();
  await shot('admin');
  await page.locator('nav [data-tab=scenes]').click();
  await expect(page.locator('[data-scene-create]')).toBeVisible();
  const settings = page.locator('[data-scene-settings=home]');
  await expect(settings).toBeVisible();
  await expect(page.locator('#toast')).toBeHidden();
  await shot('scenes');
  await settings.click();
  await expect(page.locator('[data-scene-fixed=security]')).toContainText('Снять с охраны');
  await expect(page.locator('[data-scene-fixed=leaks]')).toContainText('Открыть краны');
  await shot('scene-settings');
  await page.getByLabel('Закрыть настройки сценария').click();
  await checkControllerSearch(app, page, mock);
  await page.locator('nav [data-tab=events]').click();
  await page.getByText('Облачные действия').click();
  await page.locator('nav [data-tab=dashboard]').click();
  await page.locator('.pult-kind-leaks .pult-tile-source').click();
  await page.locator('[data-valve=open]').click();
  await page.locator('#dialog [data-action=confirm]').click();
  await expect(page.locator('[data-leak-valve-status]')).toHaveAttribute(
    'data-leak-valve-status',
    'open',
  );
  await page.locator('[data-action=security]').click();
  await expect(page.locator('#dialog')).toContainText('Сирена');
  await expect(page.locator('[data-house-security-count]')).toContainText('1 из 2');
  await expect(page.locator('[data-house-security-event]')).toContainText('Семейная');
  await page.locator('.house-security-details summary').click();
  await expect(page.locator('[data-house-security-device=fcplcn-garage]')).toContainText(
    'Нет связи',
  );
  await page.locator('.house-security-details summary').click();
  await expect(page.locator('[data-security-device]')).toHaveCount(2);
  await expect(page.locator('[data-security-zone=motion]')).toContainText('Нет свежих данных');
  await expect(page.locator('[data-security-zone=other]')).toContainText('Геркон окна');
  await expect(page.locator('[data-security-action]')).toHaveCount(1);
  const linked = page.locator('[data-security-camera-preview=door]');
  await expect(linked).toBeEnabled();
  await expect(page.locator('[data-security-camera-preview=other]')).toBeDisabled();
  await shot('security');
  await page.locator('[data-security-filter=fcplcn-demo]').click();
  await expect(page.locator('[data-security-device]')).toHaveCount(1);
  const door = page.locator('[data-security-zone=door]');
  await expect(door).toContainText('Норма');
  await linked.click();
  const preview = page.locator('.camera-media-dialog');
  await expect(preview.locator('img')).toBeVisible();
  mock.guard.active = true;
  await expect(door).toContainText('Сработка', { timeout: 6500 });
  await expect(preview.locator('img')).toBeVisible();
  await expect(page.locator('[data-security-device]')).toHaveCount(1);
  await preview.getByRole('button', { name: 'Закрыть' }).click();
  mock.guard.online = false;
  await expect(door).toContainText('Нет свежих данных', { timeout: 6500 });
  await expect(page.locator('[data-security-action]')).toHaveCount(0);
  await expect(linked).toBeDisabled();
  mock.guard.online = true;
  await expect(linked).toBeEnabled({ timeout: 6500 });
  await page.locator('[data-security-filter=""]').click();
  await expect(page.locator('[data-security-device]')).toHaveCount(2);
  await page.locator('[data-security-action]').click();
  await expect(page.locator('#dialog [data-action=confirm]')).toHaveText('Поставить под охрану');
  await page.locator('#dialog').getByRole('button', { name: 'Отмена' }).click();
  mock.snapshots.length = 0;

  const tab = page.locator('nav [data-tab="cameras"]');
  await tab.click();
  const tile = page.locator('[data-camera-card]').first();
  const photos = page.locator('[data-camera-thumbnail] img');
  await expect(photos).toHaveCount(mock.cameras.length);
  await expect(tile.locator('[data-camera-rec]').first()).toBeVisible();
  await shot('page');
  await page.locator('[data-camera-refresh-all]').click();
  await expect.poll(() => mock.snapshots.length).toBe(2 * mock.cameras.length);

  await page.locator('[data-camera-discover]').click();
  await page.locator('[data-camera-discover-field="address"]').fill('192.168.10.1');
  await page.locator('[data-camera-discover-run]').click();
  await page.locator('[data-camera-discovered] button').click();
  const draft = page.locator('.camera-add-card');
  await expect(draft.locator('[data-camera-field=host]')).toHaveValue('192.168.10.42');
  await draft.locator('[data-camera-profiles]').click();
  await draft.locator('[data-camera-field=channel]').selectOption('main');
  await page.locator('[data-camera-add]').click();
  await expect(draft).toHaveCount(0);

  const dialog = page.locator('.camera-media-dialog');
  const profileSelect = dialog.getByRole('combobox', { name: 'Профиль потока' });
  const close = () => dialog.getByRole('button', { name: 'Закрыть' }).click();
  await tile.locator('[data-camera-thumbnail]').click();
  await profileSelect.selectOption('sub');
  await expect.poll(() => mock.snapshots.at(-1)).toBe('sub');
  await expect(dialog.locator('img')).toBeVisible();
  await close();

  await tile.locator('[data-camera-settings] summary').click();
  await tile.locator('[data-camera-folder-open]').click();
  await page.locator('[data-camera-folder-entry="Двор"]').click();
  await page.locator('[data-camera-folder-confirm]').click();
  await expect(tile.locator('[data-camera-recording-folder]')).toHaveValue('Двор');
  assert.equal(mock.cameras[0].settings.recording.folder, 'Двор');
  await tile.locator('[data-camera-settings] summary').click();

  const playing = async (count = 1) => {
    await expect(page.locator('[data-camera-video-state=ready]')).toHaveCount(count, {
      timeout: 15000,
    });
    await expect
      .poll(() =>
        page
          .locator('video')
          .evaluateAll(
            (videos) => videos.filter((v) => v.currentTime > 0 && v.videoWidth === 640).length,
          ),
      )
      .toBe(count);
  };
  const stopped = () => expect.poll(() => mock.streams.size).toBe(0);
  await tile.locator('[data-camera-video]').click();
  await playing();
  await profileSelect.selectOption('sub');
  await expect.poll(() => [...mock.streams.values()].map((item) => item.channel)).toEqual(['sub']);
  await playing();
  await shot('live');
  await close();
  await stopped();

  await tile.locator('[data-camera-archive]').click();
  await dialog.locator('[data-camera-archive-date]').fill('2025-03-01');
  await expect(dialog.locator('[data-camera-archive-fragment]')).toHaveCount(1);
  await dialog.locator('[data-camera-archive-time]').fill('01:02:03');
  await dialog.locator('[data-camera-archive-play]').click();
  await playing();
  const at = new Date('2025-03-01T01:02:03').getTime();
  assert.equal([...mock.streams.values()][0].archiveAt, at);
  await expect(dialog.locator('[data-camera-archive-playing]')).toHaveCount(1);
  await shot('archive');
  await dialog.locator('[data-camera-download]').click();
  await expect(dialog.locator('[data-camera-download]')).toHaveText('Сохранено в загрузках');
  assert.ok(mock.downloadAt >= at && mock.downloadAt < at + 300000);
  assert.deepEqual(await fs.readdir(downloads), [filename]);
  assert.ok((await fs.readFile(join(downloads, filename))).equals(mock.clip));
  await close();
  await stopped();

  await checkMonitors(app, page, mock);
  await stopped();
  await page.locator('[data-camera-monitor]').click();
  const monitor = page.locator('.camera-monitor');
  const layout = monitor.locator('[data-camera-monitor-layout]');
  await playing();
  await layout.selectOption('focus');
  await expect(monitor.locator('[data-camera-monitor-tile]')).toHaveCount(6);
  await monitor.locator('[data-camera-monitor-camera]').nth(1).selectOption(mock.cameras[1].id);
  await playing(2);
  assert.equal(mock.monitor.screens[0].layout, 'focus');
  assert.equal(mock.monitor.screens[0].cameras[1], mock.cameras[1].id);
  await shot('monitor');
  const nativeView = await app.browserWindow(page);
  const macOS = process.platform === 'darwin';
  // A locked Mac allows HTML fullscreen but cannot create a new native Space.
  const locked = macOS && process.env.FCPLCN_TEST_LOCKED_SCREEN === '1';
  if (locked)
    console.info(
      'Screen locked. Checking HTML fullscreen only, skipping native macOS Space transition.',
    );
  if (macOS && !locked) {
    await nativeView.evaluate((win) => {
      win.once('enter-full-screen', () => {
        win.transitionDone = true;
      });
    });
  }
  await monitor.locator('[data-camera-monitor-fullscreen]').click();
  await page.waitForFunction(() => !!document.fullscreenElement);
  // A Mac window can still be entering its native fullscreen space after fullscreenchange.
  if (macOS && !locked)
    await expect
      .poll(() => nativeView.evaluate((win) => win.transitionDone === true), {
        timeout: 15000,
      })
      .toBe(true);
  await nativeView.dispose();
  await expect(monitor.locator('.camera-monitor-header')).toBeHidden();
  await shot('fullscreen');
  await monitor.locator('.camera-monitor-empty').first().dblclick();
  await page.waitForFunction(() => !document.fullscreenElement);

  // Simulate a forced tab change while modal playback is still running.
  await page.locator('nav [data-tab=dashboard]').dispatchEvent('click');
  await expect(page.locator('.overview')).toBeVisible();
  await stopped();
  mock.user.isAdmin = false;
  mock.user.notificationsEnabled = false;
  mock.home.canConfigure = false;
  mock.home.role = 'viewer';
  await page.locator('header [data-action=refresh]').click();
  await expect(page.locator('[data-tab=admin],[data-tab=controllers],.bell')).toHaveCount(0);
  await page.locator('nav [data-tab=scenes]').click();
  await expect(page.locator('[data-scene-run=home]')).toBeVisible();
  await expect(settings).toBeHidden();
  await page.locator('nav [data-tab=dashboard]').click();
  await page.locator('[data-action=security]').click();
  await expect(page.locator('[data-security-device]')).toHaveCount(2);
  await expect(page.locator('[data-security-action]')).toHaveCount(0);
  await page.locator('#dialog [data-action=close]').click();
  await tab.click();
  await expect(photos).toHaveCount(mock.cameras.length);
  await expect(
    page.locator('[data-camera-settings],[data-camera-add],[data-camera-discover]'),
  ).toHaveCount(0);
  await page.locator('[data-action=homes]').click();
  await expect(page.getByRole('heading', { name: 'Мои дома' })).toBeVisible();
  await page.locator('[data-object="' + mock.office.id + '"]').click();
  await expect(page.locator('[data-camera-card="' + mock.officeCamera.id + '"] img')).toBeVisible();
  await expect(photos).toHaveCount(1);
  await expect(tab).toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator('[data-camera-card="' + mock.cameras[0].id + '"]')).toHaveCount(0);
  await stopped();
  console.log(
    'FCPLCn Home passed notification, profile, admin, scene, hub PLC search, event, valve, security, camera, monitor, archive and role checks.',
  );
}

async function run() {
  const dir = await fs.mkdtemp(join(tmpdir(), 'fcplcn-home-camera-'));
  let mock, app;
  try {
    mock = await fixture(dir);
    app = await _electron.launch({
      executablePath: process.env.HOME_TEST_EXECUTABLE || require('electron'),
      args: [...(process.env.HOME_TEST_EXECUTABLE ? [] : ['.']), '--user-data-dir=' + dir],
      timeout: 15000,
      cwd: root,
    });
    await check(app, dir, mock);
    assert.deepEqual(mock.errors, []);
  } finally {
    await app?.close();
    mock?.server.close();
    mock?.server.closeAllConnections();
    await fs.rm(dir, { recursive: true, force: true });
  }
}

run().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
