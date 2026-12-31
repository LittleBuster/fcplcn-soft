/** @file Camera settings are private, persistent and use only confirmed endpoints for capture. */
import assert from 'node:assert/strict';
import {
  mkdir,
  mkdtemp,
  readFile,
  rename,
  rm,
  stat,
  symlink,
  utimes,
  writeFile,
} from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { dispatchHubRoute } from '../server/control-routes.js';
import { HubControl } from '../server/control.js';
import { createHubServer } from '../server/http.js';
import { engineOptions, loadConfig } from '../server/config.js';
import { Scenes } from '../server/scenes.js';
import { createEngine } from '../src/engine.js';
import type {
  CameraInput,
  CameraSecurityBindings,
  CameraSnapshot,
  CameraView,
} from '../shared/cameras.js';
import type { Product } from '../shared/types.js';
import type { CloudActor } from '../shared/cloud.js';
import type { CameraBackend } from '../server/cameras/service.js';
import { cameraSource, readCameraConfig, readStoredCamera } from '../server/cameras/config.js';
import { CameraDiscovery } from '../server/cameras/discovery.js';
import { CameraStreams, pruneHls } from '../server/cameras/streams.js';

const product: Product = { name: 'FCPLCn', fullName: 'Future City PLC Next', id: 'fcplcn' };
const input: CameraInput = {
  name: 'Въезд',
  host: '192.168.10.20',
  protocol: 'onvif',
  onvifPort: 80,
  rtspPort: 554,
  rtspPath: '',
  channel: 'main',
  username: 'test-camera',
  password: 'camera-test-password',
};
const observer: CloudActor = { userId: 'observer-camera-test', role: 'viewer' };

const segmentName = 'segment-00000000.ts';
const segment = Buffer.alloc(188 * 10_000);
segment[0] = 0x47;
const playlist =
  '#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:1\n#EXT-X-MEDIA-SEQUENCE:0\n' +
  `#EXTINF:1.000000,\n${segmentName}\n`;

const demoImage = new URL('../server/assets/camera-demo.jpg', import.meta.url);
const testedBackend: CameraBackend = {
  listChannels: async () => [
    { id: 'main', name: 'Основной поток' },
    { id: 'sub', name: 'Дополнительный поток' },
  ],
  capture: (_target, signal) => readFile(demoImage, { signal }),
  stream: async (_target, directory, signal) => {
    await writeFile(join(directory, segmentName), segment);
    await writeFile(join(directory, 'index.m3u8'), playlist);
    await delay(60_000, undefined, { signal, ref: false });
  },
};

/** @brief Poll the observable state up to the test deadline. */
async function waitFor(probe: () => boolean | Promise<boolean>): Promise<void> {
  for (let attempt = 0; attempt < 100; ++attempt) {
    if (await probe()) return;
    await delay(25);
  }
  assert.fail('Timed out waiting for the camera stream');
}

test('RTSP keeps auth separate from the path and resolves both channel numbering schemes', () => {
  const rtsp = {
    ...input,
    protocol: 'rtsp',
    channel: '1',
    rtspPath: '/stream{channel0}?profile=main',
  };
  const previous = readStoredCamera({
    ...rtsp,
    id: '00000000-0000-4000-8000-000000000001',
    revision: 1,
    photoQuality: 'low',
    videoQuality: 'medium',
  });
  assert.equal(previous.rtspAuthentication, 'userinfo');
  assert.equal(Object.hasOwn(previous, 'photoQuality'), false);
  assert.equal(Object.hasOwn(previous, 'videoQuality'), false);
  const { password: _password, ...settings } = rtsp;
  const query = cameraSource(
    readCameraConfig({ ...settings, rtspAuthentication: 'query' }, previous),
  );
  assert.deepEqual(
    { path: query.rtspPath, auth: query.rtspAuthentication, password: query.password },
    { path: '/stream0?profile=main', auth: 'query', password: input.password },
  );
  const conventional = cameraSource(
    readCameraConfig({
      ...rtsp,
      channel: '2',
      rtspPath: '/Streaming/Channels/{channel}01',
    }),
  );
  assert.equal(conventional.rtspPath, '/Streaming/Channels/201');
  assert.equal(cameraSource(previous, '3').rtspPath, '/stream2?profile=main');
  assert.throws(() => cameraSource(previous, '65'), { statusCode: 400 });
  assert.throws(() => cameraSource(readCameraConfig({ ...rtsp, rtspPath: '/stream0' }), '2'), {
    statusCode: 400,
  });
  for (const rtspPath of [
    '/stream{channel}/{channel0}',
    '/stream{channel0}/{channel0}',
    '/stream0?username=sample',
    '/stream0?%70assword=sample',
  ])
    assert.throws(() => readCameraConfig({ ...rtsp, rtspPath }), { statusCode: 400 });
});

test('Camera settings bind saved ONVIF profiles to the connection and reject malformed lists', () => {
  const profiles = [{ id: 'main', name: 'Основной поток' }];
  const current = {
    ...readCameraConfig({ ...input, profiles }),
    id: '00000000-0000-4000-8000-000000000001',
    revision: 1,
  };
  const { password: _password, ...settings } = input;
  assert.deepEqual(readCameraConfig({ ...settings, name: 'Двор' }, current).profiles, profiles);
  assert.equal(readCameraConfig({ ...settings, password: 'changed' }, current).profiles, undefined);
  assert.equal(readCameraConfig({ ...input, host: '192.168.10.21' }, current).profiles, undefined);
  const refreshed = [{ id: 'main', name: 'Вход' }];
  assert.deepEqual(
    readCameraConfig({ ...input, host: '192.168.10.21', profiles: refreshed }, current).profiles,
    refreshed,
  );
  for (const invalid of [
    [],
    [profiles[0], profiles[0]],
    [{ ...profiles[0], host: input.host }],
    [{ ...profiles[0], name: 'a'.repeat(101) }],
    [{ ...profiles[0], id: '\n' }],
  ])
    assert.throws(() => readCameraConfig({ ...input, profiles: invalid }, current), {
      statusCode: 400,
    });
});

test('Camera search limits probes to one explicit private subnet and caches positive media responses', async () => {
  const probed: string[] = [];
  let running = 0;
  let maximum = 0;
  const discovery = new CameraDiscovery(false, async (host, port, signal) => {
    assert.ok(host.startsWith('192.168.10.'));
    assert.equal(port, 8080);
    probed.push(host);
    maximum = Math.max(maximum, ++running);
    await delay(1, undefined, { signal });
    running--;
    return host === '192.168.10.70' || host === '192.168.10.72';
  });
  assert.deepEqual(await discovery.scan({}, {}), { address: null, subnet: null, cameras: [] });
  await assert.rejects(discovery.scan({ address: '203.0.113.1' }, {}), { statusCode: 400 });
  await assert.rejects(
    discovery.scan({ address: '192.168.11.1' }, { localHost: '192.168.10.1:8080' }),
    {
      statusCode: 400,
    },
  );
  const expected = {
    address: '192.168.10.1',
    subnet: '192.168.10.0/24',
    cameras: [
      { host: '192.168.10.70', onvifPort: 8080, name: 'Камера 192.168.10.70' },
      { host: '192.168.10.72', onvifPort: 8080, name: 'Камера 192.168.10.72' },
    ],
  };
  assert.deepEqual(
    await discovery.scan({ onvifPort: 8080 }, { localHost: '192.168.10.1:8080' }),
    expected,
  );
  assert.equal(probed.length, 253);
  assert.equal(new Set(probed).size, probed.length);
  assert.equal(probed.includes(expected.address), false);
  assert.ok(maximum > 1 && maximum <= 32);
  assert.deepEqual(await discovery.scan({ onvifPort: 8080 }, {}, expected.address), expected);
  assert.equal(probed.length, 253);
  assert.equal(running, 0);
});

test('Camera HTTP requires a session and projects settings and snapshots without credentials', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'fcplcn-cameras-http-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const config = loadConfig(
    {
      FCPLCN_HUB_MODE: 'demo',
      FCPLCN_HUB_PASSWORD: 'camera-http-password',
      FCPLCN_HUB_DATA_DIR: directory,
    },
    [],
  );
  const engine = createEngine(engineOptions(config, product, { labels: {}, onLabelsChanged() {} }));
  await engine.start();
  const scenes = new Scenes(engine);
  const captureOptions: [string, string | undefined, number | undefined][] = [];
  const playbackChannels: string[] = [];
  let profileQueries = 0;
  const control = new HubControl({
    engine,
    scenes,
    product,
    mode: 'demo',
    dataDir: directory,
    cameraBackend: {
      ...testedBackend,
      listChannels: async (target, signal) => {
        profileQueries++;
        const profiles = await testedBackend.listChannels(target, signal);
        if (profileQueries < 4) return profiles;
        return profiles.map((profile) =>
          profile.id === 'sub' ? { ...profile, name: 'Поток низкой нагрузки' } : profile,
        );
      },
      capture: (target, signal) => {
        captureOptions.push([target.channel, target.photoQuality, target.maxPhotoBytes]);
        return testedBackend.capture(target, signal);
      },
      stream: (target, directory, signal) => {
        playbackChannels.push(target.channel);
        return testedBackend.stream!(target, directory, signal);
      },
    },
  });
  const server = createHubServer({ config, engine, scenes, product, webDir: directory, control });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await scenes.stop();
    await engine.stop();
  });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1`;
  let cookie = '';
  const request = (route: string, method = 'GET', body?: unknown) =>
    fetch(base + route, {
      method,
      headers: {
        ...(cookie ? { Cookie: cookie } : {}),
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });

  assert.equal((await request('/cameras')).status, 401);
  const login = await request('/auth/login', 'POST', {
    username: 'admin',
    password: config.password,
  });
  assert.equal(login.status, 200);
  cookie = login.headers.get('set-cookie')!.split(';')[0];

  await assert.rejects(
    dispatchHubRoute(control, 'POST', '/cameras/discover', {}, { actor: observer }),
    { statusCode: 403 },
  );
  const discovered = await request('/cameras/discover', 'POST', {});
  assert.equal(discovered.status, 200);
  assert.deepEqual(await discovered.json(), {
    address: '192.168.10.1',
    subnet: '192.168.10.0/24',
    cameras: [
      { host: '192.168.10.70', onvifPort: 80, name: 'Камера у ворот' },
      { host: '192.168.10.71', onvifPort: 80, name: 'Камера во дворе' },
    ],
  });

  for (const host of ['203.0.113.32', '127.0.0.1', 'camera.lan'])
    assert.equal((await request('/cameras', 'POST', { ...input, host })).status, 400);
  assert.equal(
    (await request('/cameras', 'POST', { ...input, photoQuality: 'medium' })).status,
    400,
  );
  assert.equal((await request('/cameras', 'POST', { ...input, videoQuality: 'low' })).status, 400);
  const profiles = await request('/cameras/profiles', 'POST', { ...input, channel: '' });
  assert.equal(profiles.status, 200);
  assert.deepEqual(
    ((await profiles.json()) as { profiles: { id: string }[] }).profiles.map(({ id }) => id),
    ['main', 'sub'],
  );
  assert.deepEqual(await (await request('/cameras')).json(), { cameras: [] });
  const longProfiles = Array.from({ length: 64 }, (_, index) => ({
    id: `token-${index}-${'p'.repeat(240)}`,
    name: `Профиль ${index + 1}`,
  }));
  const added = await request('/cameras', 'POST', { ...input, profiles: longProfiles });
  assert.equal(added.status, 201);
  const addedCamera = (await added.json()) as CameraView;
  assert.deepEqual(addedCamera.settings?.profiles, longProfiles);
  assert.equal(
    (await request('/cameras/' + addedCamera.id, 'DELETE', { baseRevision: 1 })).status,
    200,
  );

  const result = await request('/cameras', 'POST', input);
  assert.equal(result.status, 201);
  const created = (await result.json()) as CameraView;
  assert.equal(created.settings?.hasPassword, true);
  assert.equal(created.settings?.rtspAuthentication, 'userinfo');
  assert.equal(Object.hasOwn(created.settings!, 'photoQuality'), false);
  assert.equal(Object.hasOwn(created.settings!, 'videoQuality'), false);
  assert.equal(Object.hasOwn(created.settings!, 'password'), false);
  const camera = '/cameras/' + created.id;

  const list = await dispatchHubRoute(control, 'GET', '/cameras', {}, { actor: observer });
  assert.deepEqual(list.data, { cameras: [{ id: created.id, name: input.name, revision: 1 }] });
  const discoveredPlaybackProfiles = {
    channel: 'main',
    profiles: [
      { id: 'main', name: 'Основной поток' },
      { id: 'sub', name: 'Дополнительный поток' },
    ],
  };
  assert.deepEqual(
    (await dispatchHubRoute(control, 'GET', camera + '/profiles', {}, { actor: observer })).data,
    discoveredPlaybackProfiles,
  );
  assert.equal(profileQueries, 2);
  assert.deepEqual(await (await request(camera + '/profiles')).json(), discoveredPlaybackProfiles);
  assert.equal(profileQueries, 2);
  assert.deepEqual(await (await request('/cameras')).json(), {
    cameras: [
      {
        ...created,
        settings: { ...created.settings, profiles: discoveredPlaybackProfiles.profiles },
      },
    ],
  });
  const { password: _password, ...settings } = input;
  const discovery = { ...settings, id: created.id, baseRevision: 1 };
  const refresh = (body: Record<string, unknown> = discovery) =>
    request('/cameras/profiles', 'POST', body);
  assert.deepEqual(await (await refresh()).json(), {
    profiles: discoveredPlaybackProfiles.profiles,
    saved: true,
  });
  const playbackProfiles = {
    channel: 'main',
    profiles: [
      { id: 'main', name: 'Основной поток' },
      { id: 'sub', name: 'Поток низкой нагрузки' },
    ],
  };
  assert.deepEqual(await (await refresh()).json(), {
    profiles: playbackProfiles.profiles,
    saved: true,
  });
  const cameraWithProfiles = {
    ...created,
    settings: { ...created.settings, profiles: playbackProfiles.profiles },
  };
  assert.deepEqual(await (await request('/cameras')).json(), { cameras: [cameraWithProfiles] });
  assert.deepEqual(await (await request(camera + '/profiles')).json(), playbackProfiles);
  assert.equal((await request(camera + '/profiles?host=192.168.10.1')).status, 400);
  assert.equal((await fetch(base + camera + '/profiles')).status, 401);
  assert.deepEqual(
    (await dispatchHubRoute(control, 'GET', camera + '/profiles', {}, { actor: observer })).data,
    playbackProfiles,
  );
  assert.equal(profileQueries, 4);
  assert.deepEqual(
    await (await refresh({ ...discovery, host: '192.168.10.21', password: input.password })).json(),
    { profiles: playbackProfiles.profiles },
  );
  assert.deepEqual(await (await request('/cameras')).json(), { cameras: [cameraWithProfiles] });
  await assert.rejects(
    dispatchHubRoute(control, 'POST', '/cameras/profiles', { ...input }, { actor: observer }),
    { statusCode: 403 },
  );
  await assert.rejects(
    dispatchHubRoute(
      control,
      'GET',
      camera + '/snapshot',
      { host: input.host },
      { actor: observer },
    ),
    { statusCode: 403 },
  );
  const snapshot = await request(camera + '/snapshot');
  assert.equal(snapshot.status, 200);
  assert.equal(snapshot.headers.get('cache-control'), 'no-store');
  const frame = (await snapshot.json()) as CameraSnapshot;
  assert.equal(Buffer.from(frame.jpeg, 'base64').readUInt16BE(0), 0xffd8);
  assert.ok(Number.isFinite(Date.parse(frame.capturedAt)));

  for (const query of [
    'quality=1080p',
    'quality=low&quality=medium',
    'host=192.168.10.1',
    'channel=',
    'channel=%0A',
    'channel=main&channel=sub',
    'channel=sub&host=192.168.10.1',
  ])
    assert.equal((await request(`${camera}/snapshot?${query}`)).status, 400);
  assert.equal((await request(camera + '/snapshot?quality=medium')).status, 200);
  assert.equal((await request(camera + '/snapshot?channel=sub')).status, 200);
  assert.equal(
    (
      await dispatchHubRoute(
        control,
        'GET',
        camera + '/snapshot',
        { channel: 'sub', quality: 'low' },
        { actor: observer },
      )
    ).status,
    200,
  );
  const afterSnapshot = (await (await request('/cameras')).json()) as {
    cameras: CameraView[];
  };
  assert.deepEqual(afterSnapshot.cameras, [cameraWithProfiles]);

  const streamStart = await request(camera + '/stream', 'POST', {});
  assert.equal(streamStart.status, 202);
  const { id: streamId } = (await streamStart.json()) as { id: string };
  const stream = '/camera-streams/' + streamId;
  const secondStart = await request(camera + '/stream', 'POST', {});
  assert.equal(secondStart.status, 202);
  const { id: secondStreamId } = (await secondStart.json()) as { id: string };
  assert.notEqual(secondStreamId, streamId);
  const secondStream = '/camera-streams/' + secondStreamId;
  await waitFor(
    async () => ((await (await request(stream + '/status')).json()) as { ready: boolean }).ready,
  );
  const manifest = await request(stream + '/index.m3u8');
  assert.equal(manifest.status, 200);
  assert.equal(manifest.headers.get('content-type'), 'application/vnd.apple.mpegurl');
  assert.equal(manifest.headers.get('cache-control'), 'no-store');
  assert.equal(await manifest.text(), playlist);
  const media = await request(stream + '/' + segmentName);
  assert.equal(media.status, 200);
  assert.equal(media.headers.get('content-type'), 'video/mp2t');
  assert.deepEqual(Buffer.from(await media.arrayBuffer()), segment);
  assert.equal((await fetch(base + stream + '/' + segmentName)).status, 401);
  assert.equal((await request(stream, 'DELETE', {})).status, 200);
  assert.equal((await request(stream + '/status')).status, 404);
  assert.equal(await (await request(secondStream + '/index.m3u8')).text(), playlist);
  assert.equal((await request(secondStream, 'DELETE', {})).status, 200);
  const selected = await request(camera + '/stream', 'POST', { channel: 'sub' });
  assert.equal(selected.status, 202);
  const { id: selectedId } = (await selected.json()) as { id: string };
  assert.equal((await request('/camera-streams/' + selectedId, 'DELETE', {})).status, 200);
  assert.deepEqual(playbackChannels, ['main', 'sub']);
  assert.deepEqual(await (await request('/cameras')).json(), { cameras: [cameraWithProfiles] });

  const securityDevice = 'fcplcn-demo-garage';
  const securityRoute = `/devices/${securityDevice}/security/cameras`;
  const allSecurityCameras = '/security/cameras';
  const binding = { zoneId: 'zone-door', cameraId: created.id };
  assert.deepEqual(await (await request(allSecurityCameras)).json(), { devices: {} });
  assert.deepEqual(
    (await dispatchHubRoute(control, 'GET', securityRoute, {}, { actor: observer })).data,
    { bindings: {}, cameras: [] },
  );
  await assert.rejects(
    dispatchHubRoute(control, 'PUT', securityRoute, binding, { actor: observer }),
    { statusCode: 403 },
  );
  assert.equal(
    (await request(securityRoute, 'PUT', { ...binding, zoneId: 'missing' })).status,
    404,
  );
  const security = await request(securityRoute, 'PUT', binding);
  assert.equal(security.status, 200);
  const cameraForDoor: CameraSecurityBindings = {
    bindings: { 'zone-door': created.id },
    cameras: [{ id: created.id, name: created.name }],
  };
  assert.deepEqual(await security.json(), cameraForDoor);
  assert.deepEqual(
    (await dispatchHubRoute(control, 'GET', securityRoute, {}, { actor: observer })).data,
    cameraForDoor,
  );
  const expected = { devices: { [securityDevice]: cameraForDoor } };
  assert.deepEqual(await (await request(allSecurityCameras)).json(), expected);
  assert.deepEqual(
    (await dispatchHubRoute(control, 'GET', allSecurityCameras, {}, { actor: observer })).data,
    expected,
  );
  assert.equal(
    (await control.cameras.captureSecurityAttachment(securityDevice, binding.zoneId))?.readUInt16BE(
      0,
    ),
    0xffd8,
  );
  assert.equal(
    await control.cameras.captureSecurityAttachment(securityDevice, 'zone-window'),
    undefined,
  );
  assert.deepEqual(captureOptions, [
    ['main', 'high', undefined],
    ['main', 'medium', undefined],
    ['sub', 'high', undefined],
    ['sub', 'low', undefined],
    ['main', 'medium', 720 * 1024],
  ]);

  assert.equal(
    (
      await request(camera, 'PUT', {
        ...settings,
        host: '192.168.10.21',
        baseRevision: 1,
      })
    ).status,
    400,
  );
  const recording = { enabled: false, channel: 'sub', retentionDays: 3, folder: 'Двор' };
  const invalidRecording = await request(camera, 'PUT', {
    ...settings,
    recording: { ...recording, folder: '../Двор' },
    baseRevision: 1,
  });
  assert.equal(invalidRecording.status, 400);
  const changed = await request(camera, 'PUT', {
    ...settings,
    channel: 'legacy',
    name: 'Ворота',
    recording,
    baseRevision: 1,
  });
  assert.equal(changed.status, 200);
  assert.equal(((await changed.json()) as CameraView).settings?.hasPassword, true);
  assert.deepEqual(await (await request(camera + '/profiles')).json(), {
    channel: 'legacy',
    profiles: [{ id: 'legacy', name: 'Профиль из настроек' }, ...playbackProfiles.profiles],
  });
  assert.equal((await request(camera + '/snapshot')).status, 200);
  assert.deepEqual(captureOptions.at(-1), ['legacy', 'high', undefined]);
  const start = Date.now() - 300_000;
  const archiveFiles = [];
  for (const folder of [recording.folder, 'Прежний архив']) {
    const day = new Date(start).toISOString().slice(0, 10);
    const dayPath = join(directory, 'recordings', folder, created.id, day);
    await mkdir(dayPath, { recursive: true });
    const path = join(dayPath, `${start}_${start + 300_000}_${'a'.repeat(32)}.ts`);
    await writeFile(path, segment);
    archiveFiles.push(path);
  }
  assert.equal((await request(camera, 'DELETE', { baseRevision: 1 })).status, 409);
  for (const path of archiveFiles) assert.equal((await stat(path)).size, segment.length);

  const restarted = new HubControl({ engine, scenes, product, mode: 'demo', dataDir: directory });
  try {
    const restored = await dispatchHubRoute(restarted, 'GET', '/cameras');
    const { cameras } = restored.data as { cameras: CameraView[] };
    assert.equal(cameras[0].name, 'Ворота');
    assert.equal(cameras[0].settings?.hasPassword, true);
    assert.deepEqual(cameras[0].settings?.recording, recording);
    assert.deepEqual(cameras[0].settings?.profiles, playbackProfiles.profiles);
    assert.deepEqual((await dispatchHubRoute(restarted, 'GET', camera + '/profiles')).data, {
      channel: 'legacy',
      profiles: [{ id: 'legacy', name: 'Профиль из настроек' }, ...playbackProfiles.profiles],
    });
    const saved = JSON.parse(await readFile(join(directory, 'cameras.json'), 'utf8'));
    assert.equal(Object.hasOwn(saved.cameras[0], 'recording'), false);
    assert.equal(Object.hasOwn(saved.cameras[0], 'profiles'), false);
    assert.deepEqual(saved.profiles[created.id], playbackProfiles.profiles);
    assert.deepEqual(saved.recordings[created.id], recording);
    assert.equal(Object.hasOwn(cameras[0].settings!, 'photoQuality'), false);
    assert.equal(Object.hasOwn(cameras[0].settings!, 'videoQuality'), false);
    assert.equal((await stat(join(directory, 'cameras.json'))).mode & 0o777, 0o600);
    assert.deepEqual(
      ((await dispatchHubRoute(restarted, 'GET', securityRoute)).data as CameraSecurityBindings)
        .bindings,
      { 'zone-door': created.id },
    );
    restarted.cameras.forgetSecurityDevice(securityDevice);
    assert.equal(
      await restarted.cameras.captureSecurityAttachment(securityDevice, binding.zoneId),
      undefined,
    );
    await dispatchHubRoute(restarted, 'PUT', securityRoute, binding);
    await dispatchHubRoute(restarted, 'DELETE', camera, { baseRevision: 2 });
    for (const path of archiveFiles) await assert.rejects(stat(path), { code: 'ENOENT' });
    assert.deepEqual((await dispatchHubRoute(restarted, 'GET', securityRoute)).data, {
      bindings: {},
      cameras: [],
    });
    await assert.rejects(dispatchHubRoute(restarted, 'GET', camera + '/snapshot'), {
      statusCode: 404,
    });
  } finally {
    await restarted.close();
  }
});

test('only abandoned private HLS caches from this hub are pruned', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'fcplcn-test-hls-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const prefix = 'fcplcn-hls-1234567890abcdef-';
  const cache = async (filename: string, dirPrefix = prefix) => {
    const path = await mkdtemp(join(root, dirPrefix));
    await writeFile(join(path, filename), 'working');
    await utimes(path, new Date(0), new Date(0));
    return path;
  };
  const abandoned = await cache(segmentName + '.tmp');
  const active = await cache(segmentName);
  const unknown = await cache('notes.txt');
  const other = await cache('index.m3u8', 'fcplcn-hls-other-');
  const recent = await mkdtemp(join(root, prefix));
  await symlink(other, join(root, prefix + 'aaaaaa'));
  await pruneHls(root, prefix, (path) => path === active);
  await assert.rejects(stat(abandoned), { code: 'ENOENT' });
  for (const path of [active, unknown, other, recent]) assert.ok((await stat(path)).isDirectory());
});

test('Camera live playback retains LAN and cloud viewers while the producer reconnects', async () => {
  const camera = {
    ...readCameraConfig({ ...input }),
    id: '00000000-0000-4000-8000-000000000001',
    revision: 1,
  };
  const interrupted = new AbortController();
  const replacementReady = new AbortController();
  const directories: string[] = [];
  const uploads: { name: string; content: Buffer }[] = [];
  const nextSegment = 'segment-00000001.ts';
  const nextPlaylist = playlist
    .replace(segmentName, nextSegment)
    .replace('SEQUENCE:0', 'SEQUENCE:1');
  const streams = new CameraStreams(async (_camera, _source, directory, signal) => {
    directories.push(directory);
    if (directories.length === 1) {
      await writeFile(join(directory, segmentName), segment);
      await writeFile(join(directory, 'index.m3u8'), playlist);
      await delay(60_000, undefined, {
        signal: AbortSignal.any([signal, interrupted.signal]),
        ref: false,
      }).catch(() => signal.throwIfAborted());
      return;
    }
    await delay(60_000, undefined, {
      signal: AbortSignal.any([signal, replacementReady.signal]),
      ref: false,
    }).catch(() => signal.throwIfAborted());
    await writeFile(join(directory, nextSegment), segment);
    await writeFile(join(directory, 'index.m3u8'), nextPlaylist);
    await delay(60_000, undefined, { signal, ref: false });
  });
  try {
    const viewer = streams.start(camera, {}, {});
    const grant = { id: 'ffffff00-0000-4000-8000-000000000001', ticket: 'A'.repeat(43) };
    streams.start(camera, grant, {
      actor: observer,
      cameraUpload: async (id, _ticket, name, content) => {
        assert.equal(id, grant.id);
        uploads.push({ name, content: Buffer.from(content) });
      },
    });
    await waitFor(() => streams.status(viewer.id).ready && uploads.length === 2);
    interrupted.abort();
    await waitFor(() => directories.length === 2);
    assert.equal(directories[0], directories[1]);
    assert.deepEqual(await streams.media(viewer.id, 'index.m3u8'), Buffer.from(playlist));
    replacementReady.abort();
    await waitFor(() => uploads.length === 4);
    assert.deepEqual(await streams.media(viewer.id, 'index.m3u8'), Buffer.from(nextPlaylist));
    assert.deepEqual(
      uploads.map(({ name }) => name),
      [segmentName, 'index.m3u8', nextSegment, 'index.m3u8'],
    );
  } finally {
    await streams.close();
  }
});

test('A stalled camera producer is cancelled and replaced without closing the viewing session', async (t) => {
  let now = 0;
  t.mock.method(performance, 'now', () => now);
  const camera = {
    ...readCameraConfig({ ...input }),
    id: '00000000-0000-4000-8000-000000000001',
    revision: 1,
  };
  const attempts: AbortSignal[] = [];
  let captureDirectory = '';
  const streams = new CameraStreams((_camera, source, directory, signal) => {
    attempts.push(signal);
    captureDirectory = directory;
    return testedBackend.stream!(source, directory, signal);
  });
  try {
    const { id } = streams.start(camera, {}, {});
    await waitFor(() => streams.status(id).ready);
    const temporaryPlaylist = join(captureDirectory, 'index.m3u8.tmp');
    await writeFile(temporaryPlaylist, playlist.replace('VERSION:3', 'VERSION:4'));
    now += 16_000;
    await rename(temporaryPlaylist, join(captureDirectory, 'index.m3u8'));
    await waitFor(() => attempts.length === 2);
    assert.ok(attempts[0].aborted);
    assert.equal(attempts[1].aborted, false);
    assert.deepEqual(streams.status(id), { ready: true });
    await streams.stop(id, {});
    assert.ok(attempts[1].aborted);
  } finally {
    await streams.close();
  }
});

test('Camera monitor shares nine captures across LAN and cloud viewer limits', async () => {
  const directories: string[] = [];
  const hold = (directory: string, signal: AbortSignal) => {
    directories.push(directory);
    return delay(60_000, undefined, { signal, ref: false });
  };
  const streams = new CameraStreams((_camera, _source, directory, signal) =>
    hold(directory, signal),
  );
  const playback = { archiveStartAt: 0, play: hold };
  const camera = (number: number) => ({
    ...readCameraConfig({ ...input }),
    id: `test-camera-${number}`,
    host: `192.168.10.${number}`,
    revision: 1,
  });
  const grant = (number: number) => ({
    id: `ffffff00-0000-4000-8000-${String(number).padStart(12, '0')}`,
    ticket: 'A'.repeat(43),
  });
  const remote = { actor: observer, cameraUpload: async () => {} };
  const busy = { statusCode: 429 };
  try {
    const first = streams.start(camera(1), {}, {});
    for (let index = 1; index < 36; index++) streams.start(camera(1 + (index % 9)), {}, {});
    assert.throws(() => streams.start(camera(1), {}, {}), busy);
    for (let index = 0; index < 32; index++)
      streams.start(camera(1 + (index % 9)), grant(index), remote);
    assert.throws(() => streams.start(camera(1), grant(32), remote), busy);
    assert.equal(directories.length, 9);

    for (let index = 0; index < 9; index++)
      streams.start(camera(index + 1), { ...grant(32 + index), archiveAt: 1 }, remote, playback);
    assert.throws(() => streams.start(camera(1), { archiveAt: 1 }, {}, playback), busy);
    assert.throws(
      () => streams.start(camera(1), { ...grant(41), archiveAt: 1 }, remote, playback),
      busy,
    );
    assert.equal(directories.length, 18);

    await streams.stop(first.id, {});
    assert.ok((await stat(directories[0])).isDirectory());
    streams.start(camera(12), {}, {});
    assert.equal(directories.length, 19);
  } finally {
    await streams.close();
  }
  for (const directory of directories) await assert.rejects(stat(directory), { code: 'ENOENT' });
});

test('Camera live uplink shares LAN video and releases only the departing viewer', async () => {
  const config = loadConfig({ FCPLCN_HUB_MODE: 'demo' }, []);
  const engine = createEngine(engineOptions(config, product, { labels: {}, onLabelsChanged() {} }));
  const scenes = new Scenes(engine);
  const playback: string[] = [];
  const control = new HubControl({
    engine,
    scenes,
    product,
    mode: 'demo',
    cameraBackend: {
      ...testedBackend,
      stream: (target, directory, signal) => {
        playback.push(target.channel);
        return testedBackend.stream!(target, directory, signal);
      },
    },
  });
  try {
    const stored = await dispatchHubRoute(control, 'POST', '/cameras', { ...input });
    const camera = '/cameras/' + (stored.data as CameraView).id + '/stream';
    const grant = { id: 'ffffff00-0000-4000-8000-000000000001', ticket: 'A'.repeat(43) };
    const uploads: { name: string; content: Buffer }[] = [];
    const options = {
      actor: observer,
      cameraUpload: async (id: string, ticket: string, name: string, content: Uint8Array) => {
        assert.equal(id, grant.id);
        assert.equal(ticket, grant.ticket);
        uploads.push({ name, content: Buffer.from(content) });
      },
    };
    await assert.rejects(dispatchHubRoute(control, 'POST', camera, { allowHevc: 'true' }), {
      statusCode: 400,
    });
    await assert.rejects(dispatchHubRoute(control, 'POST', camera, { quality: '4k' }), {
      statusCode: 400,
    });
    const sameSource = { channel: 'sub', quality: 'low', allowHevc: true };
    const playbackOptions = { ...grant, ...sameSource };
    // Different legacy codec and quality requests for one channel use a single original stream.
    const liveLocal = await dispatchHubRoute(control, 'POST', camera, { channel: 'sub' });
    const localId = (liveLocal.data as { id: string }).id;
    const started = await dispatchHubRoute(control, 'POST', camera, playbackOptions, options);
    assert.deepEqual(started, { status: 202, data: { id: grant.id } });
    assert.deepEqual(
      await dispatchHubRoute(control, 'POST', camera, playbackOptions, options),
      started,
    );
    await assert.rejects(
      dispatchHubRoute(control, 'POST', camera, { ...playbackOptions, channel: 'main' }, options),
      { statusCode: 409 },
    );
    await waitFor(() => uploads.length === 2);
    assert.deepEqual(uploads, [
      { name: segmentName, content: segment },
      { name: 'index.m3u8', content: Buffer.from(playlist) },
    ]);
    const stream = '/camera-streams/' + grant.id;
    await assert.rejects(control.cameras.streams.media(grant.id, 'index.m3u8'), {
      statusCode: 404,
    });
    await dispatchHubRoute(
      control,
      'DELETE',
      stream,
      {},
      { actor: { ...observer, userId: 'other' } },
    );
    await assert.rejects(
      dispatchHubRoute(control, 'POST', camera, { ...playbackOptions, quality: 'high' }, options),
      { statusCode: 409 },
    );
    assert.deepEqual(playback, ['sub']);
    await dispatchHubRoute(control, 'DELETE', stream, {}, options);
    assert.deepEqual(await control.cameras.streams.media(localId, segmentName), segment);

    // A disconnected relay must not interrupt LAN video from its existing capture.
    let disconnected = false;
    await dispatchHubRoute(control, 'POST', camera, playbackOptions, {
      ...options,
      cameraUpload: async () => {
        disconnected = true;
        throw Object.assign(new Error('Relay gone'), { statusCode: 410 });
      },
    });
    await waitFor(() => disconnected);
    assert.deepEqual(await control.cameras.streams.media(localId, segmentName), segment);

    const local = await dispatchHubRoute(control, 'POST', camera, {});
    assert.deepEqual(playback, ['sub', 'main']);
    await dispatchHubRoute(control, 'DELETE', '/camera-streams/' + localId);
    await dispatchHubRoute(
      control,
      'DELETE',
      '/camera-streams/' + (local.data as { id: string }).id,
    );
  } finally {
    await control.close();
    await scenes.stop();
    await engine.stop();
  }
});

test('Camera frames use a single active request per IP and abort when the configuration changes', async () => {
  const config = loadConfig({ FCPLCN_HUB_MODE: 'demo' }, []);
  const engine = createEngine(engineOptions(config, product, { labels: {}, onLabelsChanged() {} }));
  const scenes = new Scenes(engine);
  let started = 0;
  const backend: CameraBackend = {
    listChannels: async () => [],
    capture: async (target, signal) => {
      started++;
      assert.equal(target.rtspPath, '/Streaming/Channels/201?subtype=0');
      return new Promise<Buffer>((_resolve, reject) => {
        signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
      });
    },
  };
  const control = new HubControl({ engine, scenes, product, mode: 'demo', cameraBackend: backend });
  try {
    const rtsp = {
      ...input,
      protocol: 'rtsp',
      channel: '2',
      rtspPath: '/Streaming/Channels/{channel}01?subtype=0',
    };
    const first = await dispatchHubRoute(control, 'POST', '/cameras', rtsp);
    const second = await dispatchHubRoute(control, 'POST', '/cameras', rtsp);
    const firstPath = '/cameras/' + (first.data as CameraView).id;
    const secondPath = '/cameras/' + (second.data as CameraView).id;
    const pending = assert.rejects(dispatchHubRoute(control, 'GET', firstPath + '/snapshot'), {
      statusCode: 408,
    });
    await assert.rejects(dispatchHubRoute(control, 'GET', secondPath + '/snapshot'), {
      statusCode: 429,
    });
    assert.equal(started, 1);
    await dispatchHubRoute(control, 'PUT', firstPath, { ...rtsp, baseRevision: 1 });
    await pending;
  } finally {
    control.close();
    await scenes.stop();
    await engine.stop();
  }
});

test('Archive folder selection persists independently and rejects unauthorized or stale edits', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'fcplcn-archive-picker-'));
  const config = loadConfig({ FCPLCN_HUB_MODE: 'demo', FCPLCN_HUB_DATA_DIR: directory }, []);
  const engine = createEngine(engineOptions(config, product, { labels: {}, onLabelsChanged() {} }));
  const scenes = new Scenes(engine);
  const open = () => new HubControl({ engine, scenes, product, mode: 'demo', dataDir: directory });
  let control = open();
  t.after(async () => {
    await control.close();
    await scenes.stop();
    await engine.stop();
    await rm(directory, { recursive: true, force: true });
  });
  const endpoint = '/cameras/archive-folders';
  const choose = (body: Record<string, unknown>, actor?: CloudActor) =>
    dispatchHubRoute(control, 'POST', endpoint, body, { actor });
  const { id, revision } = (await dispatchHubRoute(control, 'POST', '/cameras', { ...input }))
    .data as CameraView;
  const folder = 'Дача/Ворота';
  const edit = { id, folder, baseRevision: revision };
  await assert.rejects(dispatchHubRoute(control, 'GET', endpoint, {}, { actor: observer }), {
    statusCode: 403,
  });
  await assert.rejects(choose(edit, observer), { statusCode: 403 });
  await assert.rejects(choose({ ...edit, password: 'draft' }), { statusCode: 400 });
  await assert.rejects(choose({ ...edit, folder: '../secret' }), { statusCode: 400 });
  await assert.rejects(choose({ ...edit, baseRevision: revision + 1 }), { statusCode: 409 });
  const root = join(directory, 'recordings');
  await assert.rejects(stat(join(root, 'Дача')), { code: 'ENOENT' });
  const { camera } = (await choose(edit)).data as { camera: CameraView };
  assert.equal(camera.revision, revision + 1);
  assert.equal(camera.settings?.recording?.enabled, false);
  assert.equal(camera.settings?.recording?.folder, folder);
  assert.ok(!JSON.stringify(camera).includes(input.password!));
  assert.ok((await stat(join(root, folder))).isDirectory());
  const owner: CloudActor = { role: 'owner', userId: 'owner' };
  assert.deepEqual((await choose({ ...edit, baseRevision: camera.revision }, owner)).data, {
    folder,
    camera,
  });
  await control.close();
  control = open();
  const folders = ['Архив', 'Дача', folder];
  assert.deepEqual((await dispatchHubRoute(control, 'GET', endpoint, {})).data, { root, folders });
  assert.deepEqual((await dispatchHubRoute(control, 'GET', endpoint, {}, { actor: owner })).data, {
    folders,
  });
  assert.deepEqual((await dispatchHubRoute(control, 'GET', '/cameras', {})).data, {
    cameras: [camera],
  });
});

test('Monitor layouts survive hub replacement, isolate cloud viewers and reject stale edits', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'fcplcn-monitor-'));
  const config = loadConfig({ FCPLCN_HUB_MODE: 'demo', FCPLCN_HUB_DATA_DIR: directory }, []);
  const engine = createEngine(engineOptions(config, product, { labels: {}, onLabelsChanged() {} }));
  const scenes = new Scenes(engine);
  const open = () => new HubControl({ engine, scenes, product, mode: 'demo', dataDir: directory });
  let control = open();
  t.after(async () => {
    await control.close();
    await scenes.stop();
    await engine.stop();
    await rm(directory, { recursive: true, force: true });
  });
  const endpoint = '/cameras/monitor';
  const inspect = async (actor?: CloudActor) =>
    (await dispatchHubRoute(control, 'GET', endpoint, {}, { actor })).data;
  const set = (patch: Record<string, unknown>, actor?: CloudActor) =>
    dispatchHubRoute(control, 'PUT', endpoint, patch, { actor });
  const { id } = (await dispatchHubRoute(control, 'POST', '/cameras', { ...input }))
    .data as CameraView;
  const patch = { screen: 1, layout: 'focus', cameras: [id, '', ''], baseRevision: 0 };
  assert.deepEqual(await inspect(), { owner: 'local', screens: [] });
  assert.equal((await set(patch)).status, 200);
  assert.equal((await set({ ...patch, layout: '1', name: 'Прихожая' }, observer)).status, 200);
  assert.equal((await set({ ...patch, screen: 8, layout: '9' }, observer)).status, 200);
  await assert.rejects(set(patch), { statusCode: 409 });
  await assert.rejects(set({ ...patch, owner: 'local' }, observer), { statusCode: 403 });
  await assert.rejects(set({ ...patch, cameras: [id, id] }), { statusCode: 400 });
  await assert.rejects(set({ ...patch, screen: 9 }), { statusCode: 400 });
  for (const name of [' ', 'а'.repeat(33), 'две\nстроки', 42, null])
    await assert.rejects(set({ ...patch, name }), { statusCode: 400 });
  await assert.rejects(set({ ...patch, cameras: Array(10).fill('') }), { statusCode: 400 });
  await assert.rejects(set({ ...patch, cameras: ['00000000-0000-4000-8000-000000000001'] }), {
    statusCode: 400,
  });
  await assert.rejects(inspect({ ...observer, source: 'telegram' }), { statusCode: 403 });
  const file = join(directory, 'camera-monitor.json');
  assert.equal((await stat(file)).mode & 0o777, 0o600);
  assert.ok(!(await readFile(file, 'utf8')).includes(input.password!));
  await control.close();
  control = open();
  const first = { revision: 1, screen: 1, layout: 'focus', cameras: [id, '', ''] };
  assert.deepEqual(await inspect(), { owner: 'local', screens: [first] });
  assert.deepEqual(await inspect(observer), {
    owner: 'cloud:' + observer.userId,
    screens: [
      { ...first, layout: '1', name: 'Прихожая' },
      { ...first, screen: 8, layout: '9' },
    ],
  });
  assert.deepEqual(await inspect({ role: 'owner', userId: 'other' }), {
    owner: 'cloud:other',
    screens: [],
  });
  const legacyEdit = await set({ ...patch, baseRevision: 1 }, observer);
  assert.deepEqual(legacyEdit.data, {
    owner: 'cloud:' + observer.userId,
    screens: [
      { ...first, screen: 8, layout: '9' },
      { ...first, revision: 2, name: 'Прихожая' },
    ],
  });
  const cleared = await set({ ...patch, baseRevision: 2, name: '' }, observer);
  assert.deepEqual(cleared.data, {
    owner: 'cloud:' + observer.userId,
    screens: [
      { ...first, screen: 8, layout: '9' },
      { ...first, revision: 3 },
    ],
  });
  await dispatchHubRoute(control, 'DELETE', '/cameras/' + id, { baseRevision: 1 });
  assert.deepEqual(await inspect(), {
    owner: 'local',
    screens: [{ ...first, cameras: ['', '', ''] }],
  });
  await control.close();
  const corrupted = JSON.stringify({
    version: 1,
    screens: [
      { ...first, owner: 'local' },
      { ...first, owner: 'local' },
    ],
  });
  await writeFile(file, corrupted);
  control = open();
  await assert.rejects(inspect(), { statusCode: 503 });
  await assert.rejects(set(patch), { statusCode: 503 });
  assert.equal(await readFile(file, 'utf8'), corrupted);
  assert.equal((await dispatchHubRoute(control, 'GET', '/cameras')).status, 200);
});
