/** @file Camera settings are private, persistent and use only confirmed endpoints for capture. */
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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
  for (const rtspPath of [
    '/stream{channel}/{channel0}',
    '/stream{channel0}/{channel0}',
    '/stream0?username=sample',
    '/stream0?%70assword=sample',
  ])
    assert.throws(() => readCameraConfig({ ...rtsp, rtspPath }), { statusCode: 400 });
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
  const captureOptions: [string | undefined, number | undefined][] = [];
  const control = new HubControl({
    engine,
    scenes,
    product,
    mode: 'demo',
    dataDir: directory,
    cameraBackend: {
      ...testedBackend,
      capture: (target, signal) => {
        captureOptions.push([target.photoQuality, target.maxPhotoBytes]);
        return testedBackend.capture(target, signal);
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

  for (const query of ['quality=1080p', 'quality=low&quality=medium', 'host=192.168.10.1'])
    assert.equal((await request(`${camera}/snapshot?${query}`)).status, 400);
  assert.equal((await request(camera + '/snapshot?quality=medium')).status, 200);
  assert.equal(
    (
      await dispatchHubRoute(
        control,
        'GET',
        camera + '/snapshot',
        { quality: 'low' },
        { actor: observer },
      )
    ).status,
    200,
  );
  const afterQualityChange = (await (await request('/cameras')).json()) as {
    cameras: CameraView[];
  };
  assert.deepEqual(afterQualityChange.cameras, [created]);

  const streamStart = await request(camera + '/stream', 'POST', {});
  assert.equal(streamStart.status, 202);
  const { id: streamId } = (await streamStart.json()) as { id: string };
  const stream = '/camera-streams/' + streamId;
  assert.equal((await request(camera + '/stream', 'POST', {})).status, 429);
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

  const securityDevice = 'fcplcn-demo-garage';
  const securityRoute = `/devices/${securityDevice}/security/cameras`;
  const binding = { zoneId: 'zone-door', cameraId: created.id };
  await assert.rejects(dispatchHubRoute(control, 'GET', securityRoute, {}, { actor: observer }), {
    statusCode: 403,
  });
  assert.equal(
    (await request(securityRoute, 'PUT', { ...binding, zoneId: 'missing' })).status,
    404,
  );
  const security = await request(securityRoute, 'PUT', binding);
  assert.equal(security.status, 200);
  assert.deepEqual((await security.json()) as CameraSecurityBindings, {
    bindings: { 'zone-door': created.id },
    cameras: [{ id: created.id, name: created.name }],
  });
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
    ['high', undefined],
    ['medium', undefined],
    ['low', undefined],
    ['medium', 720 * 1024],
  ]);

  const { password: _password, ...settings } = input;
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
  const changed = await request(camera, 'PUT', {
    ...settings,
    name: 'Ворота',
    baseRevision: 1,
  });
  assert.equal(changed.status, 200);
  assert.equal(((await changed.json()) as CameraView).settings?.hasPassword, true);
  assert.equal((await request(camera + '/snapshot')).status, 200);
  assert.deepEqual(captureOptions.at(-1), ['high', undefined]);
  assert.equal((await request(camera, 'DELETE', { baseRevision: 1 })).status, 409);

  const restarted = new HubControl({ engine, scenes, product, mode: 'demo', dataDir: directory });
  try {
    const restored = await dispatchHubRoute(restarted, 'GET', '/cameras');
    const { cameras } = restored.data as { cameras: CameraView[] };
    assert.equal(cameras[0].name, 'Ворота');
    assert.equal(cameras[0].settings?.hasPassword, true);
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
    assert.deepEqual((await dispatchHubRoute(restarted, 'GET', securityRoute)).data, {
      bindings: {},
      cameras: [],
    });
    await assert.rejects(dispatchHubRoute(restarted, 'GET', camera + '/snapshot'), {
      statusCode: 404,
    });
  } finally {
    restarted.close();
  }
});

test('Camera live uplink transfers a segment before the playlist and only the viewer can stop it', async () => {
  const config = loadConfig({ FCPLCN_HUB_MODE: 'demo' }, []);
  const engine = createEngine(engineOptions(config, product, { labels: {}, onLabelsChanged() {} }));
  const scenes = new Scenes(engine);
  const playback: [string | undefined, boolean | undefined][] = [];
  const control = new HubControl({
    engine,
    scenes,
    product,
    mode: 'demo',
    cameraBackend: {
      ...testedBackend,
      stream: (target, directory, signal) => {
        playback.push([target.videoQuality, target.allowHevc]);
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
    const started = await dispatchHubRoute(
      control,
      'POST',
      camera,
      { ...grant, quality: 'low', allowHevc: true },
      options,
    );
    assert.deepEqual(started, { status: 202, data: { id: grant.id } });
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
    await assert.rejects(dispatchHubRoute(control, 'POST', camera, {}), { statusCode: 429 });
    await dispatchHubRoute(control, 'DELETE', stream, {}, options);
    const local = await dispatchHubRoute(control, 'POST', camera, {});
    assert.deepEqual(playback, [
      ['low', true],
      ['high', false],
    ]);
    await dispatchHubRoute(
      control,
      'DELETE',
      '/camera-streams/' + (local.data as { id: string }).id,
    );
  } finally {
    control.close();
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
