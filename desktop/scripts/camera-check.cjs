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
  const office = { ...home, id: randomUUID(), name: 'Офис', canConfigure: false, role: 'viewer' };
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
    assert.ok(pathname.startsWith(base + '/hub/'));
    const path = pathname.slice(base.length + 4);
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
        cloud: { online: true },
        broker: { connected: true },
        devices: [
          {
            id: 'fcplcn-demo',
            bootId: 'start-1',
            management: { supported: true, busy: false },
            status: 'online',
            online: true,
            name: 'Контроллер',
            room: 'Прихожая',
            controllers: {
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
                      active: false,
                    },
                    {
                      id: 'other',
                      name: 'Окно',
                      inputId: 'in-0/2',
                      available: true,
                      active: false,
                    },
                  ],
                },
              },
            },
          },
        ],
        scenes: { definitions: [], runs: [] },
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
    if (group === 'cameras' && cameras.some((camera) => camera.id === id)) {
      if (file === 'snapshot') {
        snapshots.push(searchParams.get('channel'));
        return json({ jpeg, capturedAt: new Date().toISOString() });
      }
      if (file === 'profiles') return json({ channel: 'main', profiles });
      if (file === 'stream') {
        const stream = randomUUID();
        streams.set(stream, body);
        return json({ id: stream }, 202);
      }
      if (file === 'archive') {
        const from = Number(searchParams.get('from')),
          to = Number(searchParams.get('to'));
        const startAt = from + 3600000;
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

async function check(app, dir, mock) {
  const page = await app.firstWindow({ timeout: 15000 });
  page.setDefaultTimeout(7500);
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
  await expect(page.locator('.overview')).toBeVisible();

  const shot = (name) =>
    page.screenshot({
      path: join(root, '.artifacts', 'home-camera-' + name + '.png'),
      scale: 'css',
    });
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
  const linked = page.locator('[data-security-camera-preview=door]');
  await expect(linked).toBeEnabled();
  await expect(page.locator('[data-security-camera-preview=other]')).toBeDisabled();
  await shot('security');
  await linked.click();
  const preview = page.locator('.camera-media-dialog');
  await expect(preview.locator('img')).toBeVisible();
  await preview.getByRole('button', { name: 'Закрыть' }).click();
  await page.locator('#dialog [data-action=close]').click();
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
  if (process.platform === 'darwin')
    await app.evaluate(({ BrowserWindow }) => {
      const win = BrowserWindow.getAllWindows()[0];
      win.once('enter-full-screen', () => {
        win.transitionDone = true;
      });
    });
  await monitor.locator('[data-camera-monitor-fullscreen]').click();
  await page.waitForFunction(() => !!document.fullscreenElement);
  // A Mac window can still be entering its native fullscreen space after fullscreenchange.
  if (process.platform === 'darwin')
    await expect
      .poll(() =>
        app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].transitionDone),
      )
      .toBe(true);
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
  await tab.click();
  await expect(photos).toHaveCount(mock.cameras.length);
  await expect(
    page.locator('[data-camera-settings],[data-camera-add],[data-camera-discover]'),
  ).toHaveCount(0);
  await page.locator('[data-action=homes]').click();
  await page.locator('[data-home="' + mock.office.id + '"]').click();
  await expect(page.locator('[data-camera-card="' + mock.officeCamera.id + '"] img')).toBeVisible();
  await expect(photos).toHaveCount(1);
  await expect(tab).toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator('[data-camera-card="' + mock.cameras[0].id + '"]')).toHaveCount(0);
  await stopped();
  console.log(
    'FCPLCn Home passed notification, profile, admin, scene, event, valve, security, camera, monitor, archive and role checks.',
  );
}

async function run() {
  const dir = await fs.mkdtemp(join(tmpdir(), 'fcplcn-home-camera-'));
  let mock, app;
  try {
    mock = await fixture(dir);
    app = await _electron.launch({
      executablePath: require('electron'),
      args: ['.', '--user-data-dir=' + dir],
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
