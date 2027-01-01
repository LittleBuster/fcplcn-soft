/**
 * @file camera-client.test.cts
 * @brief Access control, session and streaming tests for cameras.
 */
'use strict';
import type { WireObject } from '../model.js';

const { test }: typeof import('node:test') = require('node:test');
const assert: typeof import('node:assert/strict') = require('node:assert/strict');
const { HomeCloud } = require('../cloud.cts');
const {
  MAX_CAMERA_ARCHIVE_DOWNLOAD_BYTES,
  MAX_CAMERA_SEGMENT_BYTES,
} = require('../generated/cameras.cjs');

const origin = 'https://home.example.test:8443';
const homeId = 'c3466274-8240-40bb-9969-a9ce18fef344';
const userId = '00ed6ad2-bd56-4bc4-86c7-ac1a813c6ca5';
const cameraId = 'c3466274-8240-40bb-9969-a9ce18fef346';
const streamId = '1c602743-4a46-4273-aa58-56dbf9f26f75';
const camera = '/cameras/' + cameraId;
const stream = '/camera-streams/' + streamId;
const archive = camera + '/archive-download?at=1500';
const segment = stream + '/segment-00000001.ts';
const cookie = '__Host-fcplcn_cloud=' + 'a'.repeat(43);
const csrf = 'x'.repeat(43);
const listing = {
  cameras: [
    {
      id: cameraId,
      revision: 1,
      name: 'Гараж',
      settings: {
        host: '192.168.10.70',
        password: 'private',
        username: 'camera',
        hasPassword: true,
      },
      recordingStatus: { state: 'recording' },
      secret: 'private',
    },
  ],
};
const filename = 'attachment; filename="FCPLCn-2026-03-19.ts"';
const denied = { code: 'FORBIDDEN', status: 403 };

/** @brief Build an authenticated camera client with controlled responses. */
async function account(owner = false) {
  const home = { id: homeId, role: owner ? 'owner' : 'viewer', canConfigure: owner };
  const rooms = [home];
  const calls: WireObject[] = [];
  let respond: (request: WireObject) => unknown;
  const client = new HomeCloud(async (url: URL, options: WireObject) => {
    if (url.pathname === '/api/v1/auth/login')
      return {
        status: 200,
        cookies: [cookie + '; Secure; HttpOnly'],
        data: { user: { id: userId, username: 'user' }, authenticated: true, csrfToken: csrf },
      };
    if (url.pathname === '/api/v1/homes') return { status: 200, data: { homes: rooms } };
    if (url.pathname === '/api/v1/auth/logout') return { status: 200, data: { ok: true } };
    calls.push({ url, ...options });
    return respond(options);
  });
  await client.login({ origin, username: 'user', password: 'fake-password' });
  return {
    client,
    calls,
    rooms,
    home,
    answer: (data: unknown) => {
      respond = () => ({ status: 200, data });
    },
    handle: (fn: (request: WireObject) => unknown) => {
      respond = fn;
    },
  };
}

test('Home cameras use the selected cloud home, preserve per-viewer layouts and hide owner settings', async () => {
  const { client, calls, answer } = await account();
  answer(listing);
  const list = await client.camera(homeId, '/cameras');
  assert.equal(list.cameras[0].name, 'Гараж');
  assert.equal(list.cameras[0].settings, undefined);
  assert.deepEqual(list.cameras[0].recordingStatus, { state: 'recording' });
  assert.equal(calls[0].url.href, origin + '/api/v1/homes/' + homeId + '/hub/cameras');
  assert.equal(calls[0].headers.Cookie, cookie);
  assert.equal(calls[0].headers.Origin, origin);
  assert.equal(calls[0].headers['X-FCPLCN-CSRF'], undefined);
  assert.equal(JSON.stringify(list).includes('private'), false);

  const patch = { screen: 1, layout: '4', cameras: [cameraId], baseRevision: 0, name: 'Улица' };
  const screen: WireObject = { ...patch, revision: 1 };
  delete screen.baseRevision;
  const layout = { owner: 'cloud:' + userId, screens: [screen] };
  answer(layout);
  assert.deepEqual(await client.camera(homeId, '/cameras/monitor', 'PUT', patch), layout);
  assert.equal(calls.at(-1)!.headers['X-FCPLCN-CSRF'], csrf);
  assert.deepEqual(JSON.parse(calls.at(-1)!.body), patch);
  answer({ jpeg: '/9j/AA==', capturedAt: '2026-01-02T03:04:05Z' });
  const channel = encodeURIComponent('High +&/Канал');
  await client.camera(homeId, camera + '/snapshot?channel=' + channel);
  assert.equal(calls.at(-1)!.url.search, '?channel=' + channel);
  answer({ id: streamId, ticket: 'private' });
  assert.deepEqual(await client.camera(homeId, camera + '/stream', 'POST', { archiveAt: 1500 }), {
    id: streamId,
  });
  answer({ id: streamId, ticket: 'private', archiveStartAt: 1000 });
  assert.deepEqual(await client.camera(homeId, camera + '/stream', 'POST', { archiveAt: 1500 }), {
    id: streamId,
    archiveStartAt: 1000,
  });
  answer({ ready: true });
  assert.deepEqual(await client.camera(homeId, stream + '/status'), { ready: true });
  answer({ ok: true });
  await client.camera(homeId, stream, 'DELETE', {});
  assert.equal(calls.at(-1)!.headers['X-FCPLCN-CSRF'], csrf);
});

test('Home camera bridge rejects unrelated routes, invalid queries, upload grants and owner-only operations before transport', async () => {
  const { client, calls } = await account();
  for (const [route, method, payload] of [
    ['/overview'],
    ['/security/cameras', 'PUT', {}],
    ['https://another.example/cameras'],
    ['/cameras/../users'],
    ['/cameras?path=/users'],
    ['/cameras#fragment'],
    [camera + '/snapshot?channel=a&channel=b'],
    [camera + '/archive?from=2&to=1'],
    ['/cameras/monitor', 'PUT', { name: 'missing grid' }],
    [camera + '/stream', 'POST', { id: streamId, ticket: 'bad' }],
    ['/cameras/discover', 'POST', {}],
    ['/cameras/profiles', 'POST', {}],
    ['/cameras/archive-folders'],
    ['/cameras/archive-folders', 'POST', { folder: 'Двор' }],
    ['/cameras', 'POST', {}],
    [camera, 'PUT', {}],
    [camera, 'DELETE', { baseRevision: 1 }],
    [archive],
    [segment],
  ])
    await assert.rejects(client.camera(homeId, route, method, payload), denied);
  await assert.rejects(client.camera(cameraId, '/cameras'), denied);
  await assert.rejects(client.cameraMedia(homeId, archive), denied);
  await assert.rejects(client.cameraMedia(homeId, segment + '?ticket=xx'), denied);
  await assert.rejects(client.cameraDownload(homeId, segment), denied);
  await assert.rejects(client.cameraDownload(homeId, camera + '/archive-download?at=-1'), denied);
  assert.equal(calls.length, 0);
});

test('Home camera configuration protects passwords and drops an owner result after a change of access', async () => {
  const { client, home, handle, answer, calls } = await account(true);
  answer(listing.cameras[0]);
  const result = await client.camera(homeId, camera, 'PUT', { name: 'Гараж', password: 'private' });
  assert.equal(result.settings.hasPassword, true);
  assert.equal(result.settings.username, 'camera');
  assert.equal(JSON.stringify(result).includes('private'), false);
  assert.equal(calls.at(-1)!.headers['X-FCPLCN-CSRF'], csrf);
  answer({ folders: ['Дача/Ворота', '../private'], root: '/private' });
  assert.deepEqual(await client.camera(homeId, '/cameras/archive-folders'), {
    folders: ['Дача/Ворота'],
  });
  const pending = Promise.withResolvers();
  handle(() => pending.promise);
  const late = client.camera(homeId, '/cameras');
  home.canConfigure = false;
  await client.homes();
  pending.resolve({ status: 200, data: listing });
  await assert.rejects(late, denied);
});

/** @brief Create an HTTP response for a simulated media segment. */
function media(bytes: Buffer<ArrayBuffer> | ReadableStream<Uint8Array>, headers = {}) {
  return new Response(bytes, {
    headers: {
      'Content-Type': 'video/mp2t',
      'Content-Length': String('byteLength' in bytes ? bytes.byteLength : 0),
      'Set-Cookie': 'private',
      ...headers,
    },
  });
}

test('Home HLS verifies playlist references, response sizes, MIME types and sessions', async () => {
  const { client, handle, calls } = await account();
  const url = stream + '/index.m3u8';
  const playlist = '#EXTM3U\n#EXT-X-VERSION:3\n#EXTINF:2.000000,\nsegment-00000001.ts\n';
  const reply = (value: string) =>
    media(Buffer.from(value), { 'Content-Type': 'application/vnd.apple.mpegurl' });
  handle(() => reply(playlist));
  const result = await client.cameraMedia(homeId, url);
  assert.equal(await result.text(), playlist);
  assert.equal(calls.at(-1)!.headers.Cookie, cookie);
  assert.equal(calls.at(-1)!.media, true);
  assert.equal(result.headers.has('Set-Cookie'), false);
  assert.equal(result.headers.get('Cache-Control'), 'no-store');
  handle(() => reply(playlist.replace('segment-00000001.ts', 'https://foreign.example/video')));
  await assert.rejects(client.cameraMedia(homeId, url), { status: 502 });
  handle(() => media(Buffer.from('clip')));
  assert.equal(await (await client.cameraMedia(homeId, segment)).text(), 'clip');
  await assert.rejects(client.cameraMedia(homeId, url), { status: 502 });
  handle(() =>
    media(Buffer.from('huge'), { 'Content-Length': String(MAX_CAMERA_SEGMENT_BYTES + 1) }),
  );
  await assert.rejects(client.cameraMedia(homeId, segment), { status: 502 });
  handle(() => Response.redirect('https://foreign.example'));
  await assert.rejects(client.cameraMedia(homeId, segment), { status: 302 });
  handle(() => new Response(null, { status: 401 }));
  await assert.rejects(client.cameraMedia(homeId, segment), { code: 'SESSION_EXPIRED' });
  await assert.rejects(client.camera(homeId, '/cameras'), { code: 'SESSION_EXPIRED' });
});

test('Archive download streams only complete, bounded TS files with safe names, and stops on sign-out', async () => {
  const { client, handle } = await account();
  const options = { 'Content-Disposition': filename };
  handle(() => media(Buffer.from('clip'), options));
  const fragment = await client.cameraDownload(homeId, archive);
  assert.equal(fragment.headers.get('Content-Disposition'), filename);
  assert.equal(await fragment.text(), 'clip');
  for (const headers of [
    { 'Content-Disposition': 'attachment; filename="../../fake.ts"' },
    { ...options, 'Content-Length': String(MAX_CAMERA_ARCHIVE_DOWNLOAD_BYTES + 1) },
  ]) {
    handle(() => media(Buffer.from('clip'), headers));
    await assert.rejects(client.cameraDownload(homeId, archive), { status: 502 });
  }
  handle(() => media(Buffer.from('cut'), { ...options, 'Content-Length': '10' }));
  await assert.rejects((await client.cameraDownload(homeId, archive)).text());

  let source;
  handle(() =>
    media(
      new ReadableStream({
        start(controller) {
          source = controller;
        },
      }),
      { ...options, 'Content-Length': '8' },
    ),
  );
  const reader = (await client.cameraDownload(homeId, archive)).body.getReader();
  source!.enqueue(Buffer.from('part'));
  assert.equal((await reader.read()).value.toString(), 'part');
  await client.logout();
  source!.enqueue(Buffer.from('done'));
  await assert.rejects(reader.read(), { code: 'SESSION_EXPIRED' });
});

test('Camera queries propagate cancellation and retry status without exposing cloud errors', async () => {
  const { client, handle, calls } = await account();
  handle(() => ({ status: 429, data: { error: 'private' } }));
  await assert.rejects(
    client.camera(homeId, camera + '/profiles'),
    (e) =>
      e instanceof Error && 'status' in e && e.status === 429 && !e.message.includes('private'),
  );
  const abort = new AbortController();
  handle(
    ({ signal }) =>
      new Promise((resolve, reject) =>
        signal.addEventListener('abort', () => reject(signal.reason)),
      ),
  );
  const request = client.camera(homeId, camera + '/snapshot', 'GET', undefined, abort.signal);
  abort.abort();
  await assert.rejects(request, { code: 'ABORTED' });
  assert.equal(calls.at(-1)!.signal.aborted, true);
});
