/**
 * @file camera-check.cts
 * @brief End-to-end tests for PLC, camera and security dialogs.
 */
'use strict';
import type { WireObject } from '../model.js';

/** Run after build:tiles with a desktop session, OpenSSL and FFmpeg. No physical hub required. */
const assert: typeof import('node:assert/strict') = require('node:assert/strict');
const { execFileSync }: typeof import('node:child_process') = require('node:child_process');
const { randomUUID }: typeof import('node:crypto') = require('node:crypto');
const fs: typeof import('node:fs/promises') = require('node:fs/promises');
const https: typeof import('node:https') = require('node:https');
const { tmpdir }: typeof import('node:os') = require('node:os');
const { join }: typeof import('node:path') = require('node:path');
const { _electron, expect }: typeof import('@playwright/test') = require('@playwright/test');
const { createMock } = require('../../firmware/simulator/service.cts');

type Mock = Awaited<ReturnType<typeof fixture>>;
import type { Page, FrameLocator, Locator, ElectronApplication } from '@playwright/test';
const root = join(__dirname, '..');
const filename = 'FCPLCn-archive-test.ts';
const officePrerollMs = 1250;

// The hub publishes the heating module through monitoring, separately from channel lists.
/** @brief Convert simulator state into a heating monitoring record. */
function heatingMonitor(heating: WireObject) {
  const state = heating.snapshot();
  return {
    fresh: true,
    enabled: state.enabled,
    sceneControl: state.sceneControl,
    revision: state.revision,
    boilerAssigned: Boolean(state.boilerRelayId),
    pumpAssigned: Boolean(state.pumpRelayId),
    boilerActual: state.boilerActual,
    pumpActual: state.pumpActual,
    supplyTemperatureC: state.supplyTemperatureC,
    returnTemperatureC: state.returnTemperatureC,
    pumpSupplyTemperatureC: state.pumpSupplyTemperatureC,
    pumpReturnTemperatureC: state.pumpReturnTemperatureC,
    floorTemperatures: state.floorTemperatures,
  };
}

/** @brief Prepare isolated test state and controlled service responses. */
async function fixture(dir: string) {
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
  const notice: WireObject = {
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
  const pending = {
    scene: Promise.withResolvers<'completed' | 'failed'>(),
    close: Promise.withResolvers<void>(),
    starts: 0,
    closes: 0,
    water,
  };
  const leakModule = {
    expectedBootId: 'start-1',
    revision: 7,
    enabled: true,
    ports: { relays: [water.relayId], inputs: [water.sensors[0].inputId] },
    items: [water],
  };
  const guard = { active: false, online: true, lastTouch: new Date().toISOString() };
  const zones = [
    { id: 'door', name: 'Дверь', sensorType: 'reed', inputId: 'in-0/15', entryDelay: false },
    { id: 'other', name: 'Окно', sensorType: 'window', inputId: 'in-0/16', entryDelay: false },
  ];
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
  const cameras = [
    'Ворота',
    'Гараж',
    'Двор',
    'Терраса',
    'Крыльцо',
    'Сад',
    'Калитка',
    'Парковка',
    'Мастерская',
  ].map((name, i) => ({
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
  const securityCameras = {
    bindings: { door: cameras[0].id } as Record<string, string>,
    cameras: [{ id: cameras[0].id, name: cameras[0].name }],
  };
  const monitor = {
    owner: 'cloud:' + user.id,
    screens: [{ screen: 1, layout: '4', cameras: [cameras[0].id], revision: 1 }],
  };
  const streams = new Map(),
    snapshots: (string | null)[] = [],
    errors: string[] = [];
  let downloadAt: number;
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
  const managementToken = randomUUID();
  const extraBoards = ['kincony-b16', 'kincony-b8', 'fcplc-080806-3v1', 'waveshare-lcd-4'];
  const plcs = new Map();
  const demo: WireObject = {
    showEquipment: false,
    cameraWrites: [],
    socketBoot: 'boot-a',
    socketReads: 0,
  };
  const reading = { enabled: true, available: true, temperatureC: 21 };
  const climateModule = (item: WireObject) => ({
    fresh: true,
    data: { enabled: true, revision: 1, items: [{ ...reading, ...item }] },
  });
  for (const [index, boardId] of ['fcplcn-161608-1v0', ...extraBoards].entries()) {
    const deviceId = index ? 'fcplcn-room-' + (index - 1) : 'fcplcn-demo';
    const mock = createMock({ managementToken, deviceId, boardId });
    const { server: plc } = mock;
    if (deviceId === 'fcplcn-demo') {
      demo.sockets = mock.sockets;
      demo.security = mock.security;
      demo.heating = mock.controllers.modules.heating;
      const saved = await mock.security.save({
        baseRevision: 1,
        enabled: true,
        sirenRelayId: '',
        readerPortId: '',
        exitDelaySeconds: 30,
        entryDelaySeconds: 15,
        keys: [],
        items: [
          ...zones,
          ...Array.from({ length: 5 }, (_, i) => ({
            id: 'hall-' + i,
            name: 'Движение в холле ' + (i + 1),
            sensorType: 'motion',
            inputId: 'in-0/' + (i + 4),
            entryDelay: false,
          })),
        ],
      });
      assert.equal(saved.status, 200);
      await seedIdleThermostat(mock);
      demo.tanks = await seedTank(mock);
    }
    await new Promise((resolve) => plc.listen(0, '127.0.0.1', resolve));
    plcs.set(deviceId, plc);
  }
  async function route(
    req: import('node:http').IncomingMessage,
    res: import('node:http').ServerResponse,
  ) {
    const { pathname, searchParams } = new URL(req.url!, 'https://localhost');
    const json = (object: unknown, status = 200) =>
      res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(object));
    const binary = (type: string, data: Buffer) =>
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
    if (pathname === base + '/firmware/jobs/active') return json({ job: null });
    if (pathname === base + '/tile-layout') return json({ revision: 0, order: [] });
    const second = '/api/v1/homes/' + office.id + '/hub/cameras';
    if (pathname === second) return json({ cameras: [officeCamera] });
    if (pathname === second + '/' + officeCamera.id + '/snapshot')
      return json({ jpeg, capturedAt: new Date().toISOString() });
    const officeBase = '/api/v1/homes/' + office.id;
    const target = pathname.startsWith(officeBase + '/hub/') ? officeBase : base;
    assert.ok(pathname.startsWith(target + '/hub/'), 'Unexpected camera route ' + pathname);
    const path = pathname.slice(target.length + 4);
    if (path === '/devices/fcplcn-demo/heating/history') {
      assert.equal(req.method, 'GET');
      const period = searchParams.get('period');
      assert.ok(period === 'day' || period === 'week');
      const hours = period === 'week' ? 168 : 24;
      const end = Date.now();
      const at = (i: number) => new Date(end - (hours - i) * 3600000).toISOString();
      return json({
        demo: true,
        deviceName: 'Контроллер',
        period,
        from: at(0),
        to: at(hours),
        sampleIntervalMs: 3600000,
        circuits: [],
        points: Array.from({ length: hours + 1 }, (_, i) => ({
          at: at(i),
          boilerSupplyC: 52 + 6 * Math.sin(i),
          boilerReturnC: 43 + 4 * Math.sin(i),
          pumpSupplyC: null,
          pumpReturnC: null,
          floor: [],
        })),
        intervals: Array.from({ length: hours }, (_, i) => ({
          from: at(i),
          to: at(i + 1),
          boilerOn: i % 6 < 3,
          pumpOn: null,
          alarmOn: false,
        })),
      });
    }
    if (demo.showEquipment) {
      assert.notEqual(path, '/devices/fcplcn-demo/commands', 'History must not switch equipment');
      if (
        path === '/devices/fcplcn-demo/thermostats/heat/history' ||
        path === '/devices/fcplcn-demo/meteo/air/history'
      ) {
        assert.equal(req.method, 'GET');
        assert.equal(searchParams.get('period'), 'day');
        const to = Date.now();
        const history = { period: 'day', deviceName: 'Контроллер', points: [] };
        return json(
          path.includes('/meteo/')
            ? { ...history, sensorName: 'Воздух' }
            : {
                ...history,
                thermostatName: 'Обогрев',
                from: new Date(to - 86400000).toISOString(),
                to: new Date(to).toISOString(),
                intervals: [],
              },
        );
      }
    }
    if (/^\/devices\/[^/]+\/security\/cameras$/.test(path)) {
      if (req.method === 'PUT') {
        assert.equal(path, '/devices/fcplcn-demo/security/cameras');
        assert.equal(target, base);
        assert.ok(home.canConfigure);
        demo.cameraWrites.push(body);
        if (demo.rejectCamera) return json({ error: 'Ошибка привязки камеры' }, 409);
        if (body.cameraId === null) delete securityCameras.bindings[body.zoneId];
        else securityCameras.bindings[body.zoneId] = body.cameraId;
      } else assert.equal(req.method, 'GET');
      return json(securityCameras);
    }
    const service = path.match(/^\/devices\/([^/]+)\/service\//);
    if (service && path !== '/devices/fcplcn-demo/service/controllers/leaks/valve') {
      const plc = plcs.get(service[1]);
      assert.ok(plc);
      const sockets = '/devices/fcplcn-demo/service/controllers/sockets';
      if (path.startsWith(sockets) && body?.expectedBootId !== undefined) {
        if (body.expectedBootId !== demo.socketBoot) return json({ error: 'ПЛК перезапущен' }, 409);
        delete body.expectedBootId;
        bytes = JSON.stringify(body);
      }
      const response = await fetch(
        'http://127.0.0.1:' + plc.address().port + '/api/v1/' + path.slice(service[0].length),
        {
          method: req.method,
          headers: {
            'x-fcplcn-management-token': managementToken,
            'content-type': 'application/json',
          },
          body: bytes || undefined,
        },
      );
      const result = await response.json();
      if (response.ok && path === '/devices/fcplcn-demo/service/controllers') {
        if (pending.starts) result.leaks = leakModule;
        result.sockets.expectedBootId = demo.socketBoot;
        demo.socketReads++;
      } else if (response.ok && path.startsWith(sockets)) result.expectedBootId = demo.socketBoot;
      return json(result, response.status);
    }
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
    if (path === '/scenes/prepare/run') {
      pending.starts++;
      const status = await pending.scene.promise;
      return json({ id: randomUUID(), sceneId: 'prepare', status });
    }
    if (path === '/scenes/home/run') {
      assert.equal(req.method, 'POST');
      return json({ id: randomUUID(), sceneId: 'home', status: 'empty', results: [] });
    }
    if (path === '/devices/fcplcn-demo/service/controllers/leaks/valve') {
      if (body.open === false) {
        assert.deepEqual(body, { id: 'water', open: false, expectedBootId: 'start-1' });
        pending.closes++;
        await pending.close.promise;
        assert.ok(!res.destroyed, 'The dashboard scene cancelled the valve request');
        water.valveOpen = false;
        return json({ ok: true, ...leakModule });
      }
      assert.deepEqual(body, {
        id: 'water',
        open: true,
        baseRevision: 7,
        expectedBootId: 'start-1',
      });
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
            boardId: 'fcplcn-161608-1v0',
            bootId: 'start-1',
            connectionGeneration: 1,
            uptimeSec: 7200,
            firmwareVersion: '1.0.0',
            management: { supported: true, busy: false },
            status: 'online',
            online: true,
            name: 'Контроллер',
            room: 'Прихожая',
            monitoring: { heating: heatingMonitor(demo.heating) },
            controllers: {
              ...(demo.showEquipment
                ? {
                    sockets: { fresh: true, data: demo.sockets.snapshot() },
                    tanks: { fresh: true, data: demo.tanks.snapshot() },
                    meteo: climateModule({ id: 'air', name: 'Воздух', humidityPct: 45 }),
                    thermostats: climateModule({
                      id: 'heat',
                      name: 'Обогрев',
                      actual: true,
                      setpointC: 22,
                      hysteresisC: 0.5,
                      meteoId: 'air',
                    }),
                  }
                : {}),
              lights: {
                fresh: true,
                data: {
                  enabled: true,
                  revision: 1,
                  items: [
                    {
                      id: 'hall',
                      name: 'Свет в прихожей',
                      enabled: true,
                      available: true,
                      actual: demo.showEquipment,
                    },
                  ],
                },
              },
              leaks: { fresh: true, data: { enabled: true, revision: 7, items: [water] } },
              security: {
                fresh: true,
                data: {
                  enabled: true,
                  armed: false,
                  readyToArm: true,
                  phase: 'disarmed',
                  sirenActual: false,
                  items: (demo.showEquipment ? demo.security.snapshot().items : zones).map(
                    (zone: WireObject) => ({
                      ...zone,
                      available: true,
                      active: zone.id === 'door' && guard.active,
                    }),
                  ),
                },
              },
            },
          },
          {
            id: 'fcplcn-garage',
            uptimeSec: null,
            boardId: 'kincony-b8',
            room: 'Гараж',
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
          ...['Котельная', 'Кабинет', 'Кухня', 'Гостиная', 'Сад', 'Баня', 'Спальня'].map(
            (room, i) => ({
              id: 'fcplcn-room-' + i,
              name: [
                'Главный щит',
                'Освещение',
                'Розетки',
                'Сенсорная панель',
                'Полив участка',
                'Отопление',
                'Климат',
              ][i],
              boardId: extraBoards[i % extraBoards.length],
              management: { supported: plcs.has('fcplcn-room-' + i), busy: false },
              uptimeSec: 3600 + i * 613,
              firmwareVersion: '1.0.0',
              online: true,
              status: 'online',
              room,
              controllers: {},
            }),
          ),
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
    if (path === '/security/cameras') return json({ devices: { 'fcplcn-demo': securityCameras } });
    if (path === '/cameras/archive-folders') {
      if (req.method === 'GET') return json({ folders: ['Архив', 'Двор'] });
      const camera = cameras.find((c) => c.id === body.id);
      assert.ok(camera);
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
    if (group === 'cameras' && !file && req.method === 'PUT') {
      const camera = available.find((camera) => camera.id === id);
      assert.ok(camera);
      assert.equal(camera.revision, body.baseRevision);
      camera.name = body.name;
      camera.revision++;
      return json(camera);
    }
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
  server.once('close', () => plcs.forEach((plc) => plc.close()));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    server,
    cert,
    demo,
    pending,
    origin: 'https://127.0.0.1:' + (server.address() as import('node:net').AddressInfo).port,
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

/** @brief Verify both rows and keyboard paging. */
async function checkPages(page: Page) {
  const collection = page.locator('.collection');
  const dots = collection.locator('.page-dot');
  await expect(dots.nth(1)).toBeVisible();
  const cells = collection.locator('.collection-cell:visible');
  const first = await cells.first().boundingBox();
  const last = await cells.last().boundingBox();
  assert.ok(
    last && first && last.y > first.y && first.y + first.height <= last.y,
    'Two complete rows',
  );
  assert.ok(await page.locator('.inside').evaluate((el) => el.scrollHeight <= el.clientHeight + 1));
  await dots.nth(1).click();
  await expect(dots.nth(1)).toHaveAttribute('aria-current', 'page');
  await page.keyboard.press('ArrowLeft');
  await expect(dots.first()).toHaveAttribute('aria-current', 'page');
}

/** @brief Exercise network controls and unsaved change handling. */
async function checkPlcNetwork(page: Page, plc: FrameLocator) {
  const field = (id: string) => plc.locator('#' + id);
  const group = (kind: string, name: string) => plc.locator(`[data-${kind}-group=${name}]`).click();
  const discard = async () => {
    const prompt = page.locator('dialog.home-confirm[open]');
    await field('reload-config').click();
    await expect(prompt).toContainText('Загрузить сохранённые');
    await expect(prompt).not.toHaveClass(/danger/);
    await page.screenshot({
      path: join(root, '.artifacts', 'home-confirm-settings.png'),
      scale: 'css',
    });
    await page.keyboard.press('Escape');
    await expect(prompt).toHaveCount(0);
    await field('reload-config').click();
    await prompt.locator('[data-accept]').click();
    await expect(plc.locator('[data-dirty=network]')).toBeHidden();
  };
  await field('tab-network').click();
  await expect(field('status-ap-ssid')).toBeVisible();
  await expect(field('ap-ssid')).toBeHidden();
  await group('wifi', 'ap');
  await expect(field('sta-ssid')).toBeHidden();
  const ssid = await field('ap-ssid').inputValue();
  await field('ap-ssid').fill('Home-AP');
  await field('ap-channel').fill('12');
  await group('wifi', 'sta');
  await expect(field('ap-ssid')).toBeHidden();
  await field('sta-enabled').check();
  await field('sta-ssid').fill('Home-router');
  // Both modes share one form. An invalid AP field should reopen its own tab.
  await plc.locator('#wifi-form [type=submit]').click();
  await expect(field('ap-channel')).toBeVisible();
  await expect(plc.locator('.home-field-hint')).toBeVisible();
  const channelBox = await field('ap-channel').boundingBox();
  const hintBox = await plc.locator('.home-field-hint').boundingBox();
  assert.ok(hintBox && channelBox && Math.abs(hintBox.y - channelBox.y - channelBox.height) < 12);
  await page.screenshot({
    path: join(root, '.artifacts', 'home-validation-settings.png'),
    scale: 'css',
  });
  await field('ap-channel').fill('6');
  await expect(plc.locator('.home-field-hint')).toHaveCount(0);
  await group('wifi', 'status');
  await expect(field('sta-ssid')).toBeHidden();

  await field('network-open-ethernet').click();
  await expect(field('status-ethernet-ip')).toBeVisible();
  await expect(field('ethernet-ip')).toBeHidden();
  await group('ethernet', 'address');
  await expect(field('ethernet-ip')).toBeDisabled();
  await field('ethernet-dhcp').uncheck();
  await field('ethernet-ip').fill('192.168.1.77');
  await group('ethernet', 'status');
  await group('ethernet', 'address');
  await expect(field('ethernet-ip')).toHaveValue('192.168.1.77');
  await field('network-open-wifi').click();
  await group('wifi', 'sta');
  await expect(field('sta-ssid')).toHaveValue('Home-router');
  await group('wifi', 'ap');
  await expect(field('ap-ssid')).toHaveValue('Home-AP');
  await discard();
  await expect(field('ap-ssid')).toHaveValue(ssid);
  await expect(field('ethernet-dhcp')).toBeChecked();

  await field('network-open-rs485').click();
  await expect(field('rs485-baud-rate')).toBeVisible();
  const parity = field('rs485-parity');
  const originalParity = await parity.inputValue();
  await parity.click();
  await expect.poll(() => parity.evaluate((s) => s.matches(':open'))).toBe(true);
  assert.equal(
    await parity.evaluate((s) => getComputedStyle(s, '::picker(select)').appearance),
    'base-select',
  );
  await page.screenshot({
    path: join(root, '.artifacts', 'home-select-settings.png'),
    scale: 'css',
  });
  await page.keyboard.press('Escape');
  await expect(parity).toHaveValue(originalParity);
  await group('rs485', 'diagnostics');
  await expect(field('rs485-probe-submit')).toBeEnabled();
  await field('rs485-probe-submit').click();
  await expect(field('rs485-probe-result')).toHaveClass(/success/, { timeout: 6500 });
  await group('rs485', 'port');
  await field('rs485-mode').selectOption('server');
  await group('rs485', 'channels');
  await expect(field('rs485-add-channel')).toBeVisible();
  await group('rs485', 'controls');
  await expect(field('rs485-add-control')).toBeVisible();
  await group('rs485', 'port');
  await discard();
  await expect(field('rs485-mode')).toHaveValue('client');
}

const socketNames = [
  'Мастерская',
  'Кабинет',
  'Телевизор',
  'Торшер',
  'Кофемашина',
  'Принтер',
  'Терраса',
];

/** @brief Check socket creation, editing and failure recovery. */
async function checkSocketTiles(plc: FrameLocator, demo: WireObject) {
  const { sockets } = demo;
  const add = plc.locator('#sockets-add');
  const grid = plc.locator('#sockets-items');
  const editor = plc.locator('dialog.plc-item-editor[open]');
  const name = editor.locator('[data-socket-name]');
  const relay = editor.locator('[data-socket-relay]');
  const input = editor.locator('[data-socket-input]');
  const save = editor.locator('[data-item-save]');
  const cancel = editor.locator('[data-item-cancel]');
  await add.click();
  await name.fill('Не сохранять');
  await cancel.click();
  await expect(editor).toHaveCount(0);
  await expect(grid.locator('[data-item-settings]')).toHaveCount(0);
  assert.equal(sockets.counts.save, 0);

  for (const [index, label] of socketNames.entries()) {
    await add.click();
    await name.fill(label);
    await relay.selectOption('rly-0/' + (index + 1));
    if (!index) {
      // Saving must keep the dialog and its draft intact if the PLC rejects the write.
      sockets.setFaults({ save: 'Ошибка сохранения розетки' });
      try {
        await save.click();
        // Home translates the service's HTTP 503 into its own user-facing error.
        await expect(editor.locator('.item-message')).toHaveText(/\S/);
        await expect(editor.locator('.item-message')).toBeVisible();
        assert.equal(sockets.counts.save, 1);
        await expect(name).toHaveValue(label);
        assert.equal(sockets.snapshot().items.length, 0);
      } finally {
        sockets.setFaults({ save: '' });
      }
    }
    await save.click();
    await expect(editor).toHaveCount(0);
    assert.deepEqual(
      sockets.snapshot().items.map((item: WireObject) => item.name),
      socketNames.slice(0, index + 1),
    );
  }
  const pages = plc.locator('#sockets-view .page-dot');
  await expect(pages).toHaveCount(2);
  await pages.last().click();
  await expect(grid.locator('[data-item-settings]:visible')).toHaveCount(1);
  await expect(grid.locator('[data-item-action]:visible')).toContainText(socketNames[6]);
  await pages.first().click();
  await expect(grid.locator('[data-item-settings]:visible')).toHaveCount(6);

  const first = sockets.snapshot().items[0];
  const gear = grid.locator(`[data-item-settings="${first.id}"]`);
  const writes = sockets.counts.save;
  await gear.click();
  await expect(name).toHaveValue(first.name);
  await name.fill('Временное имя');
  await relay.selectOption('rly-0/10');
  await input.selectOption('in-0/1');
  await cancel.click();
  await expect(editor).toHaveCount(0);
  await gear.click();
  await expect(name).toHaveValue(first.name);
  await expect(relay).toHaveValue(first.relayId);
  await expect(input).toHaveValue(first.inputId);
  await cancel.click();
  assert.equal(sockets.counts.save, writes);

  // A rejected removal must put the same tile back at its original position.
  await gear.click();
  const prompt = editor.page().locator('dialog.home-confirm[open]');
  await editor.locator('.socket-remove').click();
  await expect(prompt).toContainText(first.name);
  await expect(prompt).toHaveClass(/danger/);
  await prompt.locator('.cancel').click();
  await expect(editor).toBeVisible();
  assert.equal(sockets.counts.save, writes);

  // An identical configuration on another boot must not inherit the previous confirmation.
  await editor.locator('.socket-remove').click();
  await expect(prompt).toContainText(first.name);
  demo.socketBoot = 'boot-b';
  demo.socketReads = 0;
  // Polls run sequentially, so the first reply has reached the editor when the next one starts.
  await expect.poll(() => demo.socketReads).toBeGreaterThanOrEqual(2);
  await prompt.locator('[data-accept]').click();
  const message = editor.locator('.item-message');
  await expect
    .poll(
      async () => sockets.counts.save > writes || (await message.allTextContents()).some(Boolean),
    )
    .toBe(true);
  assert.equal(sockets.snapshot().items.length, socketNames.length);
  assert.equal(sockets.counts.save, writes);
  await expect(message).toContainText('ПЛК перезапущен');

  // Another operator can advance the revision without changing any saved assignments.
  await editor.locator('.socket-remove').click();
  await expect(prompt).toContainText(first.name);
  const { revision, enabled: wasEnabled, items } = sockets.snapshot();
  for (const enabled of [!wasEnabled, wasEnabled]) {
    const saved = await sockets.save({
      enabled,
      baseRevision: sockets.snapshot().revision,
      items: items.map(({ id, name, inputId, relayId }: WireObject) => ({
        id,
        name,
        inputId,
        relayId,
      })),
    });
    assert.equal(saved.status, 200);
  }
  await expect(plc.locator('#sockets-revision')).toHaveText(new RegExp(` ${revision + 2}$`));
  await prompt.locator('[data-accept]').click();
  await expect(message).toContainText('Настройки изменились');
  const updatedWrites = sockets.counts.save;
  assert.equal(updatedWrites, writes + 2);

  sockets.setFaults({ save: 'Ошибка удаления розетки' });
  try {
    await editor.locator('.socket-remove').click();
    await prompt.locator('[data-accept]').click();
    await expect.poll(() => sockets.counts.save).toBe(updatedWrites + 1);
    await expect(grid.locator('[data-item-settings]').first()).toHaveAttribute(
      'data-item-settings',
      first.id,
    );
    await expect(gear).toBeEnabled();
    assert.equal(sockets.snapshot().items.length, socketNames.length);
  } finally {
    sockets.setFaults({ save: '' });
  }

  const enabled = plc.locator('#sockets-enabled');
  await enabled.click();
  await expect(enabled).toHaveAttribute('aria-pressed', 'true');
  const action = grid.locator('[data-item-action]:visible').first();
  for (const value of [true, false]) {
    await action.click();
    await expect(action).toHaveAttribute('aria-pressed', String(value));
    await expect(editor).toHaveCount(0);
    assert.equal(sockets.snapshot().items[0].actual, value);
  }
}

/** @brief Verify that every supported PLC module appears in the shared grid. */
async function checkAllItems(sheet: Locator, sockets: WireObject[], zones: WireObject[]) {
  const all = sheet.locator('.module-tabs button').first();
  await expect(all).toHaveAttribute('data-module-tab', 'all');
  await expect(all).toContainText('Все');
  const expected = [
    ...sockets.map(({ id }) => 'sockets/' + id),
    'lights/hall',
    'meteo/air',
    'thermostats/heat',
    'heating/automation',
    'tanks/drinking',
    'leaks/water',
    ...zones.map(({ id }) => 'security/' + id),
  ];
  // Wait for the next snapshot with the new sockets before inspecting the shared pager.
  await expect(sheet.locator('.live-item')).toHaveCount(expected.length, { timeout: 10000 });
  await expect(all).toHaveClass(/\bactive\b/);
  await expect(all.locator('span')).toHaveText(String(expected.length));
  const grid = sheet.locator('.collection');
  await expect(grid).toHaveCount(1);
  await expect(grid.locator('[data-security-camera]')).toHaveCount(0);
  const dots = grid.locator('.page-dot');
  await expect(dots.nth(1)).toBeVisible();
  await expect(dots.first()).toHaveAttribute('aria-current', 'page');
  // Compare resting borders without the brighter pointer highlight.
  await sheet.page().mouse.move(0, 0);
  for (const kind of ['lights', 'thermostats', 'meteo']) {
    const active = grid.locator(`[data-live-kind=${kind}]:has(.state-on)`);
    await expect(active).toHaveCSS('border-top-color', 'rgb(63, 107, 91)');
  }
  const seen = [];
  let socketPage;
  for (const dot of await dots.all()) {
    await dot.click();
    await expect(dot).toHaveAttribute('aria-current', 'page');
    const items = await grid
      .locator('.live-item:visible [data-item-settings]')
      .evaluateAll((buttons) =>
        buttons.map(({ dataset }) => dataset.settingsKind + '/' + dataset.itemSettings),
      );
    assert.ok(items.length, 'Each page of the mixed PLC grid has devices');
    seen.push(...items);
    if (items.includes('sockets/' + sockets[1].id)) socketPage = dot;
    if (items.includes('security/door'))
      await expect(
        grid.locator('.live-item-heading [data-security-camera-preview=door]'),
      ).toBeEnabled();
    if (items.includes('meteo/air'))
      await expect(grid.locator('[data-live-kind=meteo] .meteo-history-trigger')).toBeVisible();
    if (items.includes('heating/automation'))
      await expect(grid.locator('[data-live-kind=heating]')).toBeVisible();
  }
  assert.deepEqual(seen.sort(), expected.sort(), 'Exactly the items of the selected PLC');
  assert.ok(socketPage);
  await socketPage.click();
}

/** @brief Create a simulated tank with known level readings. */
async function seedTank(mock: WireObject) {
  const tank = {
    id: 'drinking',
    name: 'Питьевая вода',
    pumpRelayId: 'rly-0/11',
    valveRelayId: 'rly-0/12',
    levelInputs: ['in-0/10', 'in-0/11'],
    fillLevel: 2,
  };
  const tanks = mock.controllers.modules.tanks;
  const saved = await tanks.save({ baseRevision: 1, enabled: true, items: [tank] });
  assert.equal(saved.status, 200);
  assert.equal((await tanks.enabled({ id: tank.id, value: true })).status, 200);
  assert.equal(mock.controllers.simulateTankLevel({ id: tank.id, wet: [true, false] }).status, 200);
  return tanks;
}

/** @brief Verify level markers and readings in the tank editor. */
async function checkTankTile(sheet: Locator, editor: Locator) {
  await sheet.locator('[data-module-tab=tanks]').click();
  const tile = sheet.locator('[data-live-kind=tanks]');
  const markers = 'svg[data-tank-level] g[data-tank-sensor]';
  const labels = tile.locator('.tank-levels > span');
  await expect(tile.locator(markers)).toHaveCount(2);
  await expect(labels).toContainText(['Нижний', 'Верхний']);
  await expect(labels.locator('b')).toHaveText(['Вода', 'Сухо']);
  await tile.locator('[data-item-settings=drinking]').click();
  const diagram = editor.locator('svg[data-tank-level]');
  const count = editor.locator('[data-tank-field=levelCount]');
  const inputs = editor.locator('[data-tank-level-index]:visible');
  await expect(diagram).toHaveAttribute('data-tank-level', '50');
  await expect(diagram.locator('[data-state=wet]')).toHaveCount(1);
  await expect(diagram.locator('[data-state=dry]')).toHaveCount(1);
  await expect(editor.locator(markers)).toHaveCount(2);
  for (const n of [1, 3]) {
    await count.selectOption(String(n));
    await expect(inputs).toHaveCount(n);
    await expect(editor.locator(markers)).toHaveCount(n);
    await expect(diagram).toHaveAttribute('data-tank-level', 'unknown');
    await expect(diagram.locator('[data-state=unknown]')).toHaveCount(n);
  }
  const tops = await inputs.evaluateAll((fields) =>
    fields.map((f) => f.getBoundingClientRect().top),
  );
  assert.ok(Math.max(...tops) - Math.min(...tops) < 2, 'All three level inputs share one row');
  await inputs.nth(1).selectOption('in-0/11');
  await inputs.nth(2).selectOption('in-0/12');
  await editor.locator('[data-item-save]').click();
  await expect(sheet.locator('.item-editor-sheet')).toHaveCount(0);
  await expect(tile.locator(markers)).toHaveCount(3);
  await expect(labels).toContainText(['Нижний', 'Средний', 'Верхний']);
  await expect(labels.locator('b')).toHaveText(['Вода', 'Сухо', 'Сухо'], { timeout: 6500 });
  await checkCompactTile(tile);
  const tankStroke = await sheet
    .locator('[data-module-tab=tanks] .icon')
    .evaluate((icon) => getComputedStyle(icon).stroke);
  await expect(sheet.locator('[data-module-tab=leaks] .icon path')).toHaveCSS('stroke', tankStroke);
  await sheet.locator('[data-module-tab=leaks]').click();
  const leak = sheet.locator('[data-live-kind=leaks]');
  await checkCompactTile(leak);
  const drop = leak.locator('.leak-heading > svg');
  await expect(drop).toHaveCSS('color', 'rgb(119, 197, 250)');
  assert.ok((await drop.boundingBox())!.width >= 52, 'Leak icon matches other equipment icons');
  await expect(leak.locator('[data-leak-valve=open]')).toBeInViewport({ ratio: 1 });
}

/** @brief Check the tile dimensions in a compact layout. */
async function checkCompactTile(tile: Locator) {
  await expect(tile).toBeVisible();
  await expect
    .poll(() =>
      tile.evaluate((item: WireObject) => {
        const grid = item.closest('.collection-grid');
        const contents = item.querySelector('.equipment-card');
        return (
          item.clientHeight <= grid.clientHeight / 2 &&
          item.clientWidth <= grid.clientWidth / 3 &&
          contents.scrollHeight <= contents.clientHeight + 1
        );
      }),
    )
    .toBe(true);
}

/** @brief Check history controls and equipment icon sizes. */
async function checkHistoryTiles(sheet: Locator) {
  for (const kind of ['thermostats', 'meteo']) {
    await sheet.locator(`[data-module-tab=${kind}]`).click();
    const tile = sheet.locator(`[data-live-kind=${kind}]`);
    if (kind === 'meteo')
      await expect(tile.locator('.humidity b')).toHaveCSS('color', 'rgb(119, 197, 250)');
    const heading = tile.locator('.live-item-heading');
    const graph = heading.locator('.meteo-history-trigger');
    await expect(tile.locator('.meteo-history-trigger')).toHaveCount(1);
    await expect(graph).toHaveText('');
    await expect(graph.locator('svg')).toBeVisible();
    const equipment = await tile.locator('.equipment-icon').boundingBox();
    assert.ok(equipment && equipment.width >= 48 && equipment.height >= 48, 'Large equipment icon');
    const icon = await graph.boundingBox();
    const gear = await heading.locator('[data-item-settings]').boundingBox();
    assert.ok(
      icon && gear && icon.x + icon.width <= gear.x && Math.abs(icon.y - gear.y) < 2,
      'History beside settings',
    );
    if (kind === 'thermostats') {
      const visual = tile.locator('button.equipment-visual');
      await expect(visual).toBeEnabled();
      await expect(visual.locator('.equipment-icon rect')).toHaveCSS(
        'stroke',
        'rgb(255, 204, 128)',
      );
      await expect(visual.locator('.heat-waves')).toHaveCSS('stroke', 'rgb(255, 204, 128)');
      const reading = await visual.locator('.reading').boundingBox();
      const power = await visual.locator('.visual-action').boundingBox();
      assert.ok(
        power &&
          reading &&
          power.x >= reading.x + reading.width &&
          power.y < reading.y + reading.height &&
          power.y + power.height > reading.y,
        'Power on the right of the thermostat reading',
      );
    }
    await graph.click();
    const dialog = sheet.locator('dialog.meteo-history-dialog[open]');
    await expect(dialog.locator('.meteo-history-status')).toContainText('пока нет');
    await dialog.getByRole('button', { name: 'Закрыть' }).click();
    await expect(dialog).toHaveCount(0);
  }
}

/** @brief Verify assignment of cameras to security zones. */
async function checkSecurityTileCameras(sheet: Locator, editor: Locator, demo: WireObject) {
  await sheet.locator('[data-module-tab=security]').click();
  await expect(sheet.locator('[data-security-camera]')).toHaveCount(0);
  const cards = sheet.locator('[data-live-kind=security]:visible .equipment-card');
  const dots = sheet.locator('.collection .page-dot');
  await expect(cards).toHaveCount(6);
  const tops = await cards.evaluateAll((items) =>
    items.map((item: WireObject) => item.getBoundingClientRect().top),
  );
  assert.equal(new Set(tops).size, 2, 'Six security sensors in two rows');
  assert.ok(
    await cards.evaluateAll((items) =>
      items.every(
        (item: WireObject) =>
          item.scrollHeight <= item.clientHeight + 1 && item.scrollWidth <= item.clientWidth + 1,
      ),
    ),
    'Sensor status, port and type fit without scrolling',
  );
  await expect(dots).toHaveCount(2);
  await dots.last().click();
  await expect(cards).toHaveCount(1);
  await expect(cards).toHaveAttribute('data-item-id', 'hall-4');
  await dots.first().click();
  for (const id of ['door', 'other']) {
    const tile = sheet.locator(`[data-live-kind=security]:has([data-item-settings="${id}"])`);
    await expect(tile.locator('[data-security-camera-preview]')).toHaveCount(1);
    const camera = tile.locator(`.live-item-heading > [data-security-camera-preview="${id}"]`);
    await expect(camera).toBeVisible();
    const icon = await camera.boundingBox();
    const gear = await tile.locator('[data-item-settings]').boundingBox();
    assert.ok(
      icon && gear && icon.x + icon.width <= gear.x && Math.abs(icon.y - gear.y) < 2,
      'Camera beside sensor settings',
    );
  }
  await expect(sheet.locator('[data-security-camera-preview=other]')).toBeDisabled();
  const linked = sheet.locator('[data-security-camera-preview=door]');
  await expect(linked).toBeEnabled();
  await linked.click();
  const preview = sheet.locator('.camera-media-dialog');
  await expect(preview.locator('[data-camera-full-photo] img')).toBeVisible();
  await preview.getByRole('button', { name: 'Закрыть' }).click();
  await expect(preview).toHaveCount(0);

  const gear = sheet.locator('[data-settings-kind=security][data-item-settings=door]');
  const camera = editor.locator('[data-security-camera=door]');
  const save = editor.locator('[data-item-save]');
  const panel = sheet.locator('.item-editor-sheet');
  const plcWrites = demo.security.counts.save;
  await gear.click();
  await expect(camera).toBeVisible();
  await expect(camera.locator('option:checked')).toHaveText('Ворота');
  const cameraId = await camera.inputValue();
  await camera.selectOption('');
  await editor.locator('[data-item-cancel]').click();
  await expect(panel).toHaveCount(0);
  assert.deepEqual(demo.cameraWrites, []);
  await expect(linked).toBeEnabled();

  await gear.click();
  await expect(camera).toHaveValue(cameraId);
  await camera.selectOption('');
  demo.rejectCamera = true;
  try {
    await save.click();
    await expect(editor.locator('.item-message')).toHaveText(/\S/);
    await expect(camera).toHaveValue('');
    await expect(linked).toBeEnabled();
  } finally {
    demo.rejectCamera = false;
  }
  await save.click();
  await expect(panel).toHaveCount(0);
  await expect(linked).toBeDisabled();
  await gear.click();
  await expect(camera).toBeEnabled();
  await expect(camera).toHaveValue('');
  await camera.selectOption(cameraId);
  await save.click();
  await expect(panel).toHaveCount(0);
  await expect(linked).toBeEnabled();
  assert.deepEqual(demo.cameraWrites, [
    { zoneId: 'door', cameraId: null },
    { zoneId: 'door', cameraId: null },
    { zoneId: 'door', cameraId },
  ]);
  assert.equal(demo.security.counts.save, plcWrites, 'Camera-only edits must not rewrite the PLC');
}

/** @brief Prepare a thermostat without an active heat request. */
async function seedIdleThermostat(mock: WireObject) {
  const sensor = {
    id: 'room',
    name: 'Комната',
    portId: 'sens-0/1',
    sensorType: 'dht22',
    address: '',
  };
  const thermostat = {
    id: 'idle',
    name: 'Спальня',
    meteoId: sensor.id,
    relayId: 'rly-0/16',
    inputId: '',
    mode: 'heating',
    setpointC: 22,
    hysteresisC: 1,
  };
  for (const [module, item] of [
    [mock.meteo, sensor],
    [mock.thermostats, thermostat],
  ]) {
    const result = await module.save({ baseRevision: 1, enabled: true, items: [item] });
    assert.equal(result.status, 200);
  }
  mock.setMeteoTemperature(sensor.id, 18.6);
}

/** @brief Verify the controller assignments needed for heating. */
async function checkHeatingBindings(plc: FrameLocator) {
  const enabled = plc.locator('#heating-enabled');
  const air = plc.locator('[data-heating-group=air]');
  const boiler = plc.locator('[data-heating-group=boiler]');
  const assignAir = async () => {
    await air.click();
    await plc.locator('#heating-air-add').click();
    const editor = plc.locator('dialog.plc-item-editor[open]');
    await editor.locator('#heating-air-thermostat-1').selectOption('idle');
    await editor.locator('[data-item-save]').click();
    await expect(editor).toHaveCount(0);
  };
  await assignAir();
  await enabled.click();
  await expect(boiler).toHaveAttribute('aria-pressed', 'true');
  await expect(enabled).toHaveAttribute('aria-pressed', 'false');
  await expect(plc.locator('#heating-notice')).toContainText('выберите реле запроса тепла');
  const relay = plc.locator('#heating-boiler-relay');
  await expect(relay.locator('option[value="rly-0/16"]')).toBeDisabled();
  await relay.selectOption('rly-0/15');
  await enabled.click();
  await expect(plc.locator('#heating-notice')).toContainText('Сохраните изменения');
  await expect(enabled).toHaveAttribute('aria-pressed', 'false');
  await expect(relay).toHaveValue('rly-0/15');
  const saveAndEnable = async () => {
    await plc.locator('#heating-save').click();
    await expect(plc.locator('[data-save-state="heating"]')).toHaveText('Все изменения сохранены');
    await enabled.click();
    await expect(enabled).toHaveAttribute('aria-pressed', 'true');
  };
  await saveAndEnable();

  // Home must confirm destructive changes above its embedded PLC frame.
  const prompt = enabled.page().locator('dialog.home-confirm[open]');
  await enabled.click();
  await expect(prompt).toHaveClass(/danger/);
  await expect(prompt).toContainText(/отопление/i);
  await prompt.locator('.cancel').click();
  await expect(prompt).toHaveCount(0);
  await expect(enabled).toHaveAttribute('aria-pressed', 'true');
  await expect(relay).toHaveValue('rly-0/15');
  await enabled.click();
  await prompt.locator('[data-accept]').click();
  await expect(enabled).toHaveAttribute('aria-pressed', 'false');
  await expect(relay).toHaveValue('');
  await expect(plc.locator('#heating-air-items [data-item-settings]')).toHaveCount(0);

  // The thermostat still belongs to its own module and can be assigned again.
  await assignAir();
  await boiler.click();
  await relay.selectOption('rly-0/15');
  await saveAndEnable();
}

/** @brief Check the heating module tile and its power control. */
async function checkHeatingTile(sheet: Locator, plc: FrameLocator) {
  await sheet.locator('[data-module-tab=heating]').click();
  const tile = sheet.locator('[data-live-kind=heating]');
  await expect(tile).toBeVisible();
  await checkCompactTile(tile);
  await expect(tile.locator('[data-heating-output=boiler]')).toHaveAttribute(
    'data-reading-state',
    'off',
  );
  await tile.getByRole('button', { name: 'Графики отопления' }).click();
  const history = tile.locator('.heating-history-dialog');
  await expect(history.locator('.heating-history-tabs')).toBeVisible();
  await history.getByRole('button', { name: 'Закрыть' }).click();
  await expect(history).toHaveCount(0);
  await expect(sheet.locator('.live-item')).toHaveCount(1);
  await tile.locator('[data-settings-kind=heating]').click();
  await expect(plc.locator('#heating-boiler-relay')).toBeVisible();
  await expect(plc.locator('#heating-boiler-relay')).toHaveValue('rly-0/15');
  await expect(plc.locator('#heating-enabled')).toHaveAttribute('aria-pressed', 'true');
  await sheet.getByRole('button', { name: 'К управлению' }).click();
  await expect(tile).toBeVisible();
}

/** @brief Exercise the controller module selector and editors. */
async function checkModuleGallery(plc: FrameLocator, demo: WireObject) {
  const gallery = plc.locator('#controllers-list-view');
  const dots = gallery.locator('.page-dot');
  await expect(dots).toHaveCount(2);
  await expect(dots.first()).toHaveAttribute('aria-current', 'page');
  await plc.getByRole('button', { name: 'О портах' }).click();
  await expect(gallery.locator('.controllers-port-hint')).toBeVisible();
  await plc.locator('.ports-help').click();
  await expect(gallery.locator('.controllers-port-hint')).toBeHidden();
  const pages = [
    ['lights', 'meteo', 'thermostats', 'heating', 'tanks', 'sockets'],
    ['power', 'leaks', 'irrigation', 'buttons', 'security'],
  ];
  // Visit page two first, then return to the sockets editor for the save/undo checks.
  for (const index of [1, 0]) {
    const dot = dots.nth(index);
    await dot.click();
    const pictures = gallery.locator('.controller-open svg.tile-icon:visible');
    await expect(pictures).toHaveCount(pages[index].length);
    assert.ok(
      await pictures.evaluateAll((icons) =>
        icons.every(
          (icon) =>
            icon.getBoundingClientRect().width >= 74 &&
            (icon as SVGGraphicsElement).getBBox().width > 0,
        ),
      ),
      'Large module illustrations',
    );
    assert.ok(
      await plc
        .locator('#panel-controllers')
        .evaluate((panel) => panel.scrollHeight <= panel.clientHeight + 1),
      'Module pages fit without vertical scrolling',
    );
    for (const kind of pages[index]) {
      await gallery.locator('#' + kind + '-open').click();
      if (kind === 'security') {
        await plc.locator('[data-security-group=sensors]').click();
        await plc.locator('#security-items [data-item-settings=door]').click();
        const editor = plc.locator('dialog.plc-item-editor[open]');
        await expect(editor.locator('[data-security-camera=door] option:checked')).toHaveText(
          'Ворота',
        );
        await editor.locator('[data-item-cancel]').click();
        await expect(editor).toHaveCount(0);
      }
      if (kind === 'thermostats') {
        // An idle thermostat does not publish a control sample. Its sensor is still live.
        const face = plc.locator('[data-thermostat-id="idle"] [data-item-action]');
        await expect(face).toHaveAttribute('aria-pressed', 'false');
        await expect(face).toContainText('Выключен');
        const current = face.locator('[data-item-temperature]');
        await expect(current).toBeVisible();
        await expect(current).toHaveText(/18[.,]6\s*°C/);
        const settings = plc.locator('#thermostats-items [data-item-settings=idle]');
        await settings.click();
        const editor = plc.locator('dialog.plc-item-editor[open]');
        const minOn = editor.locator('[data-thermostat-field=minOnSeconds]');
        const minOff = editor.locator('[data-thermostat-field=minOffSeconds]');
        await expect(minOn).toHaveValue('60');
        await expect(minOff).toHaveValue('60');
        await minOn.fill('15');
        await minOff.fill('0');
        await editor.locator('[data-item-save]').click();
        await expect(editor).toHaveCount(0);
        await settings.click();
        await expect(minOn).toHaveValue('15');
        await expect(minOff).toHaveValue('0');
        await editor.locator('[data-item-cancel]').click();
        await expect(editor).toHaveCount(0);
      }
      if (kind === 'heating') await checkHeatingBindings(plc);
      if (kind === 'sockets') await checkSocketTiles(plc, demo);
      await plc.locator('#' + kind + '-back').click();
      await expect(dot).toHaveAttribute('aria-current', 'page');
      await expect(gallery.locator('#' + kind + '-open')).toBeVisible();
    }
  }
}

/** @brief Check the embedded PLC configuration interface. */
async function checkPlc(page: Page, dir: string, demo: WireObject) {
  const sheet = page.locator('dialog.controller-sheet');
  await page.locator('[data-device-id=fcplcn-demo]').click();
  await expect(sheet.locator('.controller-controls')).toBeVisible();
  await expect(sheet.locator('[data-module-tab=heating], [data-live-kind=heating]')).toHaveCount(0);
  await page.keyboard.press('ArrowRight');
  await expect(page.locator('[data-device-id=fcplcn-demo]')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(sheet).toHaveCount(0);
  await page.locator('[data-controller-settings=fcplcn-demo]').click();
  const plc = page.frameLocator('iframe.home-plc-editor');
  await checkModuleGallery(plc, demo);
  await plc.locator('#tab-hardware').click();
  const relays = plc.locator('#hardware-relays [data-channel-id]');
  await expect(relays).toHaveCount(16);
  const pager = plc.locator('.hardware-paging .page-dot');
  await pager.nth(1).click();
  await expect(relays.first()).toBeHidden();
  await plc.locator('[data-hardware-group=flash]').click();
  await expect(plc.locator('#hardware-flash-total')).toBeVisible();
  await plc.locator('[data-hardware-group=relays]').click();
  await expect(pager.nth(1)).toHaveAttribute('aria-current', 'page');
  await plc.locator('[data-hardware-group=pins]').click();
  await pager.nth(1).click();
  await expect(plc.locator('#hardware-pin-map tr').first()).toBeHidden();
  await plc.locator('#tab-system').click();
  await expect(plc.locator('#reboot')).toBeVisible();
  await plc.locator('#desktop-firmware').click();
  await expect(page.locator('.firmware-sheet select')).toHaveValue('fcplcn-demo');
  await expect(page.locator('.firmware-sheet option:checked')).toHaveText(
    'Контроллер (fcplcn-demo)',
  );
  await page.locator('.firmware-sheet input[type=file]').setInputFiles({
    name: 'FCPLCn.bin',
    mimeType: 'application/octet-stream',
    buffer: Buffer.alloc(300),
  });
  await page
    .locator('.firmware-sheet')
    .getByRole('button', { name: 'Загрузить и обновить' })
    .click();
  const confirmation = page.locator('dialog.home-confirm[open]');
  await expect(confirmation).toContainText('Контроллер (fcplcn-demo)');
  await confirmation.getByRole('button', { name: 'Отмена' }).click();
  await expect(confirmation).toHaveCount(0);
  await page.keyboard.press('Escape');
  await plc.locator('[data-system-group=time]').click();
  await expect(plc.locator('#time-from-browser')).toBeVisible();
  await plc.locator('[data-system-group=config]').click();
  await plc.locator('#config-backup-download').click();
  const backup = join(dir, 'downloads', 'FCPLCn-demo-config.json');
  await expect
    .poll(() =>
      fs.stat(backup).then(
        (s) => s.size,
        () => 0,
      ),
    )
    .toBeGreaterThan(0);
  const config = JSON.parse(await fs.readFile(backup, 'utf8'));
  assert.equal(config.version, 24);
  const idle = config.controllers.thermostats.items.find((item: WireObject) => item.id === 'idle');
  assert.equal(idle.minOnSeconds, 15);
  assert.equal(idle.minOffSeconds, 0);
  assert.deepEqual(
    config.controllers.sockets.items.map((item: WireObject) => item.name),
    socketNames,
  );
  await checkPlcNetwork(page, plc);
  await sheet.locator('.collection-close').click();
  await expect(sheet).toHaveCount(0);
  // Keep the dashboard fixture small outside the live equipment checks.
  demo.showEquipment = true;
  try {
    const sockets = demo.sockets.snapshot().items;
    const second = sockets[1];
    await page.locator('[data-device-id=fcplcn-demo]').click();
    await checkAllItems(sheet, sockets, demo.security.snapshot().items);
    await sheet.locator(`[data-settings-kind=sockets][data-item-settings="${second.id}"]`).click();
    await expect(page.locator('.item-editor-sheet iframe.home-plc-editor')).toBeVisible();
    const editor = plc.locator('dialog.plc-item-editor[open]');
    await expect(editor.locator('[data-socket-name]')).toHaveValue(second.name);
    await expect(editor.locator('[data-socket-relay]')).toHaveValue(second.relayId);
    await editor.locator('[data-item-cancel]').click();
    await expect(page.locator('.item-editor-sheet')).toHaveCount(0);
    await expect(sheet.locator('.controller-controls')).toBeVisible();
    await expect(sheet.locator('[data-module-tab=all].active')).toBeVisible();
    await sheet.locator('[data-module-tab=sockets]').click();
    await expect(sheet.locator('.live-item')).toHaveCount(sockets.length);
    await expect(sheet.locator('.collection .page-dot').first()).toHaveAttribute(
      'aria-current',
      'page',
    );
    await sheet.locator(`[data-settings-kind=sockets][data-item-settings="${second.id}"]`).click();
    await editor.locator('[data-socket-name]').fill('Кабинет у окна');
    await editor.locator('[data-socket-input]').selectOption('in-0/1');
    await editor.locator('[data-item-save]').click();
    await expect(page.locator('.item-editor-sheet')).toHaveCount(0);
    const saved = demo.sockets.snapshot().items;
    assert.equal(saved[1].name, 'Кабинет у окна');
    assert.equal(saved[1].inputId, 'in-0/1');
    assert.equal(saved[0].name, socketNames[0]);
    await checkTankTile(sheet, editor);
    await checkHistoryTiles(sheet);
    await checkSecurityTileCameras(sheet, editor, demo);
    await checkHeatingTile(sheet, plc);
    await sheet.locator('.collection-close').click();
    await expect(sheet).toHaveCount(0);
  } finally {
    demo.showEquipment = false;
  }
  // The touchscreen profile has no relay bank. The first supported group must open instead.
  await page.locator('[data-controller-settings=fcplcn-room-3]').click();
  await plc.locator('#tab-hardware').click();
  await expect(plc.locator('[data-hardware-group=i2c]')).toHaveAttribute('aria-pressed', 'true');
  await expect(plc.locator('[data-hardware-group=relays]')).toBeHidden();
  await plc.locator('#tab-network').click();
  await expect(plc.locator('#network-open-ethernet')).toBeDisabled();
  await expect(plc.locator('#network-open-rs485')).toBeVisible();
  await sheet.locator('.collection-close').click();
}

/** @brief Verify the PLC discovery flow and controller list. */
async function checkControllerSearch(
  app: ElectronApplication,
  page: Page,
  mock: Mock,
  dir: string,
) {
  const count = app.windows().length;
  await page.locator('nav [data-tab=controllers]').click();
  await expect(page.locator('[data-device-id=fcplcn-demo]')).toBeVisible();
  await checkPages(page);
  const view = await app.browserWindow(page);
  const size = await view.evaluate((win) => win.getContentSize());
  await view.evaluate((win) => win.setContentSize(1344, 856));
  await checkPlc(page, dir, mock.demo);
  await view.evaluate((win, [width, height]) => win.setContentSize(width, height), size);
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
    picture && picture.width >= 240 && picture.height >= 150,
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
  assert.ok(remaining && remaining.width >= 240 && remaining.height >= 150);
  await dialog.getByRole('button', { name: 'Закрыть поиск ПЛК' }).click();
  await expect(dialog).toBeHidden();
  assert.equal(app.windows().length, count);
}

/** @brief Exercise detached monitors and synchronized playback. */
async function checkMonitors(app: ElectronApplication, page: Page, mock: Mock) {
  async function open(trigger: () => Promise<unknown>) {
    const [window] = await Promise.all([app.waitForEvent('window', { timeout: 10000 }), trigger()]);
    window.setDefaultTimeout(7500);
    window.on('pageerror', (e) => mock.errors.push(e.message));
    await expect(window.locator('.camera-monitor-grid')).toBeVisible();
    return window;
  }
  async function closeWindow(view: Page) {
    const closed = view.waitForEvent('close');
    // Click the native close button path. A renderer-initiated close bypasses that event.
    const native = await app.browserWindow(view);
    await native.evaluate((window) => window.close());
    await closed;
  }
  async function verifyPlayback(view: Page, count: number) {
    await expect(view.locator('[data-camera-video-state=ready]')).toHaveCount(count, {
      timeout: 15000,
    });
    await expect
      .poll(() =>
        view
          .locator('video')
          .evaluateAll(
            (videos) =>
              videos.filter(
                (v) =>
                  v instanceof HTMLVideoElement &&
                  !v.paused &&
                  v.currentTime > 0.1 &&
                  v.videoWidth === 640,
              ).length,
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
          (videos, offset) =>
            Math.abs(
              (videos[0] as HTMLVideoElement).currentTime -
                ((videos[1] as HTMLVideoElement).currentTime - offset),
            ),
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
  const primary = [...mock.streams].find(([, stream]) => stream.archiveAt === first)![0];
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

/** @brief Preserve the PLC draft and valve acknowledgement across dashboard scene completion. */
async function checkSceneClose(page: Page, { pending }: Mock) {
  const start = async () => {
    pending.scene = Promise.withResolvers();
    const count = pending.starts;
    await page.locator('.quick-panel [data-scene="2"]').click();
    await expect.poll(() => pending.starts).toBe(count + 1);
  };
  const plc = page.frameLocator('iframe.home-plc-editor');
  for (const sceneFirst of [true, false]) {
    pending.water.valveOpen = true;
    pending.close = Promise.withResolvers();
    await start();
    await page.locator('nav [data-tab=controllers]').click();
    await page.locator('[data-controller-settings=fcplcn-demo]').click();
    await plc.locator('#controllers-list-view .page-dot').nth(1).click();
    await plc.locator('#leaks-open').click();
    await plc.locator('[data-item-settings=water]').click();
    const name = plc.locator('dialog[open] [data-leak-field="name"]');
    const draft = pending.water.name + ' (черновик)';
    await expect(name).toHaveValue(pending.water.name);
    await name.fill(draft);
    const close = plc.locator('[data-leak-close]');
    const count = pending.closes;
    await close.click();
    await expect.poll(() => pending.closes).toBe(count + 1);
    async function finishScene() {
      pending.scene.resolve(sceneFirst ? 'completed' : 'failed');
      await expect(page.locator('#toast')).toContainText(
        sceneFirst ? 'Сценарий выполнен' : 'Не удалось выполнить сценарий',
      );
      await expect(page.locator('[data-action=refresh]')).not.toHaveClass(/spin/);
      await expect(close).toBeVisible();
    }
    async function finishClose() {
      pending.close.resolve();
      await expect(plc.locator('[data-leak-valve]')).toHaveText('Реле крана выключено');
    }
    for (const finish of sceneFirst ? [finishScene, finishClose] : [finishClose, finishScene]) {
      await finish();
      await expect(name).toHaveValue(draft);
    }
    await expect(plc.locator('[data-leak-valve]')).toHaveText('Реле крана выключено');
    await plc.locator('dialog[open] [data-item-cancel]').click();
    await page.locator('dialog.controller-sheet .collection-close').click();
    await page.locator('nav [data-tab=dashboard]').click();
  }
  await start();
  pending.water.valveOpen = true;
  pending.scene.resolve('completed');
  await expect(page.locator('[data-leak-valve-status]')).toHaveAttribute(
    'data-leak-valve-status',
    'open',
  );
  pending.water.valveOpen = false;
  pending.starts = 0;
  await page.locator('[data-action=refresh]').click();
}

/** @brief Run the Home interface checks against the local fixture. */
async function check(app: ElectronApplication, dir: string, mock: Mock) {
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
  const field = (name: string) => page.locator('#login [name="' + name + '"]');
  await field('origin').fill(mock.origin);
  await field('username').fill(mock.user.username);
  await field('password').fill('camera-check');
  await field('remember').uncheck();
  await page.locator('#login button[type=submit]').click();
  await page.locator('[data-object]').first().click();
  await expect(page.locator('.overview')).toBeVisible();

  const shot = (name: string) =>
    page.screenshot({
      path: join(root, '.artifacts', 'home-camera-' + name + '.png'),
      scale: 'css',
    });
  await expect(page.locator('.pult-kind-heating')).toHaveCount(0);
  await checkSceneClose(page, mock);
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
  await page.locator('[data-scene-mode="scheduled"]').check();
  const timeZone = page.locator('[data-scene-schedule-timezone]');
  const presets = page.getByLabel('Выбрать часовой пояс');
  await expect(timeZone).not.toHaveAttribute('list');
  await presets.selectOption({ label: 'Europe/Moscow' });
  await expect(timeZone).toHaveValue('Europe/Moscow');
  await timeZone.fill('Asia/Tokyo');
  await expect(presets).toHaveValue('');
  await presets.click();
  await expect.poll(() => presets.evaluate((s) => s.matches(':open'))).toBe(true);
  await shot('timezones');
  await page.keyboard.press('Escape');
  await expect(timeZone).toHaveValue('Asia/Tokyo');
  await presets.focus();
  await page.keyboard.press('Space');
  await expect.poll(() => presets.evaluate((s) => s.matches(':open'))).toBe(true);
  await page.keyboard.press('End');
  await page.keyboard.press('Enter');
  await expect(timeZone).toHaveValue('UTC');
  await page.getByLabel('Закрыть настройки сценария').click();
  await checkControllerSearch(app, page, mock, dir);
  await page.locator('nav [data-tab=events]').click();
  await page.getByText('Облачные действия').click();
  await page.locator('nav [data-tab=dashboard]').click();
  await page.locator('[data-filter="Климат"]').click();
  const heating = page.locator('.pult-kind-heating');
  await expect(heating).toBeVisible();
  await expect(heating.locator('.pult-tile-state')).toHaveText('Ожидание');
  const automation = heating.locator('[data-pult-command]');
  await expect(automation).toHaveAttribute('aria-pressed', 'true');
  await expect(automation).toHaveCSS('background-color', 'rgb(131, 229, 193)');
  await heating.locator('.pult-monitoring-face').click();
  await expect(automation).toHaveAttribute('aria-pressed', 'false');
  await expect(automation).not.toHaveCSS('background-color', 'rgb(131, 229, 193)');
  await expect(heating.locator('.pult-tile-state')).toHaveText('Модуль выключен');
  await automation.click();
  await expect(automation).toHaveAttribute('aria-pressed', 'true');
  await expect(heating.locator('.pult-tile-state')).toHaveText('Ожидание');
  await expect(heating.locator('[data-heating-output=boiler]')).toHaveAttribute(
    'data-reading-state',
    'off',
  );
  await page.locator('[data-filter="Все"]').click();
  await page.locator('.pult-kind-leaks .pult-tile-source').click();
  await page.locator('[data-valve=open]').click();
  await page.locator('#dialog [data-action=confirm]').click();
  await expect(page.locator('[data-leak-valve-status]')).toHaveAttribute(
    'data-leak-valve-status',
    'open',
  );
  mock.demo.showEquipment = true;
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
  const zones = page.locator('.security-zone-grid [data-security-zone]');
  const dots = page.locator('.security-details .page-dot');
  await expect(zones).toHaveCount(8, { timeout: 6500 });
  await expect(zones.filter({ visible: true })).toHaveCount(6);
  await expect(dots).toHaveCount(2);
  await expect(page.locator('[data-security-zone=motion]')).toHaveClass(/unknown/);
  await shot('security');
  await dots.last().click();
  await expect(page.locator('[data-security-zone=hall-4]')).toBeVisible();
  await expect(linked).not.toBeVisible();
  await page.keyboard.press('ArrowLeft');
  await expect(linked).toBeVisible();
  await dots.last().click();
  await page.locator('[data-security-filter=fcplcn-demo]').click();
  await expect(page.locator('[data-security-device]')).toHaveCount(1);
  await expect(zones).toHaveCount(7);
  await expect(dots.first()).toHaveAttribute('aria-current', 'page');
  await shot('security-filter');
  const door = page.locator('[data-security-zone=door]');
  await expect(door).toHaveClass(/normal/);
  await expect(door).toContainText('Норма');
  await linked.click();
  const preview = page.locator('.camera-media-dialog');
  await expect(preview.locator('img')).toBeVisible();
  mock.guard.active = true;
  await expect(door).toContainText('Сработка', { timeout: 6500 });
  await expect(door).toHaveClass(/alarm/);
  await expect(preview.locator('img')).toBeVisible();
  await expect(page.locator('[data-security-device]')).toHaveCount(1);
  await preview.getByRole('button', { name: 'Закрыть' }).click();
  mock.guard.online = false;
  await expect(door).toContainText('Нет свежих данных', { timeout: 6500 });
  await expect(door).toHaveClass(/unknown/);
  await expect(page.locator('[data-security-action]')).toHaveCount(0);
  await expect(linked).toBeDisabled();
  mock.guard.online = true;
  await expect(linked).toBeEnabled({ timeout: 6500 });
  await page.locator('[data-security-filter=""]').click();
  await expect(page.locator('[data-security-device]')).toHaveCount(2);
  await page.locator('[data-security-action]').click();
  await expect(page.locator('#dialog [data-action=confirm]')).toHaveText('Поставить под охрану');
  await page.locator('#dialog').getByRole('button', { name: 'Отмена' }).click();
  mock.demo.showEquipment = false;
  mock.snapshots.length = 0;

  const tab = page.locator('nav [data-tab="cameras"]');
  await tab.click();
  const tile = page.locator('[data-camera-card]').first();
  const photos = page.locator('[data-camera-thumbnail] img');
  await expect(photos).toHaveCount(mock.cameras.length);
  await expect(tile.locator('[data-camera-rec]').first()).toBeVisible();
  await checkPages(page);
  await shot('page');
  await page.locator('[data-camera-refresh-all]').click();
  await expect.poll(() => mock.snapshots.length).toBe(2 * mock.cameras.length);
  const secondPage = page.locator('.collection .page-dot').nth(1);
  await secondPage.click();
  const last = page.locator('[data-camera-card]:visible').last();
  await last.locator('[data-camera-settings]').click();
  const editCamera = page.locator('dialog.home-camera-editor');
  await editCamera.locator('[data-camera-field=name]').fill('Задний двор');
  await editCamera.locator('[data-camera-save]').click();
  await expect(editCamera).toHaveCount(0);
  await expect(last.locator('h2')).toHaveText('Задний двор');
  await expect(secondPage).toHaveAttribute('aria-current', 'page');
  await page.locator('.collection .page-dot').first().click();

  await page.locator('[data-camera-discover]').click();
  await page.locator('[data-camera-discover-field="address"]').fill('192.168.10.1');
  await page.locator('[data-camera-discover-run]').click();
  await page.locator('[data-camera-discovered] button').click();
  const draft = page.locator('.camera-add-card');
  await expect(draft.locator('[data-camera-field=host]')).toHaveValue('192.168.10.42');
  await draft.locator('[data-camera-profiles]').click();
  await draft.locator('[data-camera-field=channel]').selectOption('main');
  await draft.getByRole('button', { name: 'Отмена' }).click();
  await expect(draft).toHaveCount(0);

  const dialog = page.locator('.camera-media-dialog');
  const profileSelect = dialog.getByRole('combobox', { name: 'Профиль потока' });
  const close = () => dialog.getByRole('button', { name: 'Закрыть' }).click();
  await tile.locator('[data-camera-thumbnail]').click();
  await profileSelect.selectOption('sub');
  await expect.poll(() => mock.snapshots.at(-1)).toBe('sub');
  await expect(dialog.locator('img')).toBeVisible();
  await close();

  await tile.locator('[data-camera-settings]').click();
  await expect(page.locator('dialog.home-camera-editor')).toBeVisible();
  await tile.locator('[data-camera-folder-open]').click();
  await page.locator('[data-camera-folder-entry="Двор"]').click();
  await page.locator('[data-camera-folder-confirm]').click();
  await expect(tile.locator('[data-camera-recording-folder]')).toHaveValue('Двор');
  assert.equal(mock.cameras[0].settings.recording.folder, 'Двор');
  await page.keyboard.press('Escape');
  await expect(page.locator('dialog.home-camera-editor')).toHaveCount(0);

  const playing = async (count = 1) => {
    await expect(page.locator('[data-camera-video-state=ready]')).toHaveCount(count, {
      timeout: 15000,
    });
    await expect
      .poll(() =>
        page
          .locator('video')
          .evaluateAll(
            (videos) =>
              videos.filter(
                (v) => v instanceof HTMLVideoElement && v.currentTime > 0 && v.videoWidth === 640,
              ).length,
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
  assert.deepEqual((await fs.readdir(downloads)).sort(), [filename, 'FCPLCn-demo-config.json']);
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
        (win as Electron.BrowserWindow & { transitionDone?: boolean }).transitionDone = true;
      });
    });
  }
  await monitor.locator('[data-camera-monitor-fullscreen]').click();
  await page.waitForFunction(() => !!document.fullscreenElement);
  // A Mac window can still be entering its native fullscreen space after fullscreenchange.
  if (macOS && !locked)
    await expect
      .poll(
        () =>
          nativeView.evaluate(
            (win) =>
              (win as Electron.BrowserWindow & { transitionDone?: boolean }).transitionDone ===
              true,
          ),
        {
          timeout: 15000,
        },
      )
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

/** @brief Launch an isolated Electron session and release test resources on exit. */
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

/** @brief Launch an isolated Electron session and release test resources on exit. */
run().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
