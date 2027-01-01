/**
 * @file camera-media.test.ts
 * @brief The cloud HLS relay only serves a viewer's own short-lived media session.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { CAMERA_STREAM_IDLE_MS, MAX_CAMERA_SEGMENT_BYTES } from '../../hub/shared/cameras.js';
import { CloudCameraMedia } from '../server/camera-media.js';
import { deferred } from './deferred.js';

const filename = 'segment-00000001.ts';
const contents = Buffer.alloc(10_000 * 188);
contents[0] = 0x47;
const playlist = Buffer.from(
  '#EXTM3U\n#EXT-X-VERSION:6\n#EXT-X-TARGETDURATION:1\n#EXT-X-MEDIA-SEQUENCE:1\n' +
    `#EXTINF:1.000000,\n${filename}\n`,
);

const scope = { homeId: 'home', hubId: 'hub', userId: 'user' };

/** @brief Open an isolated camera media stream for a test viewer. */
async function open(media: CloudCameraMedia, archive = false) {
  let ticket = '';
  const { id } = await media.open(
    scope,
    { cameraId: randomUUID(), ...(archive && { archiveAt: 1 }) },
    async (grant) => {
      ticket = grant.ticket;
    },
  );
  assert.ok(ticket);
  return { id, ticket };
}

test('Camera media takes a ticket, requires segments before the playlist and stays viewer-scoped', async () => {
  const media = new CloudCameraMedia();
  const { id, ticket } = await open(media);
  assert.throws(() => media.view(id, 'other-home', 'user', 'hub'), { statusCode: 404 });
  assert.throws(() => media.view(id, 'home', 'other-user', 'hub'), { statusCode: 404 });
  assert.throws(() => media.view(id, 'home', 'user', 'other-hub'), { statusCode: 404 });
  await assert.rejects(
    media.upload(id, 'other-ticket', filename, contents.length, async () => contents),
    {
      statusCode: 403,
    },
  );
  await assert.rejects(
    media.upload(id, ticket, 'index.m3u8', playlist.length, async () => playlist),
    {
      statusCode: 409,
    },
  );
  await media.upload(id, ticket, filename, contents.length, async () => contents);
  assert.equal(media.view(id, 'home', 'user', 'hub'), undefined);
  const foreignPlaylist = Buffer.from(
    playlist.toString().replace(filename, 'https://other.invalid/example.ts'),
  );
  await assert.rejects(
    media.upload(id, ticket, 'index.m3u8', foreignPlaylist.length, async () => foreignPlaylist),
    { statusCode: 422 },
  );
  await media.upload(id, ticket, 'index.m3u8', playlist.length, async () => playlist);
  assert.deepEqual(media.view(id, 'home', 'user', 'hub', 'index.m3u8'), playlist);
  assert.deepEqual(media.view(id, 'home', 'user', 'hub', filename), contents);
  media.remove(id);
  await assert.rejects(
    media.upload(id, ticket, filename, contents.length, async () => contents),
    { statusCode: 410 },
  );
});

test('Camera media reserves upload bytes and retires only segments no longer in a playlist', async () => {
  const media = new CloudCameraMedia(128 * 1024 * 1024);
  const first = await open(media);
  const second = await open(media);
  const maximumSegment = Buffer.alloc(
    Math.floor((MAX_CAMERA_SEGMENT_BYTES - 128 * 1024) / 188) * 188,
  );
  maximumSegment[0] = 0x47;
  const filenames = Array.from(
    { length: 8 },
    (_, index) => `segment-${String(index).padStart(8, '0')}.ts`,
  );
  const readSegment = async () => maximumSegment;
  const publish = async ({ id, ticket }: typeof first, names: string[]) => {
    const manifest = Buffer.from(
      '#EXTM3U\n' + names.map((name) => `#EXTINF:1.0,\n${name}\n`).join(''),
    );
    await media.upload(id, ticket, 'index.m3u8', manifest.length, async () => manifest);
  };
  for (const { id, ticket } of [first, second])
    for (const name of filenames)
      await media.upload(id, ticket, name, maximumSegment.length, readSegment);
  await publish(first, filenames);
  await publish(second, filenames);
  const mustNotRead = async () => assert.fail('Reject before reading an upload over budget');
  const newName = 'segment-00000008.ts';
  await assert.rejects(
    media.upload(first.id, first.ticket, newName, MAX_CAMERA_SEGMENT_BYTES + 1, mustNotRead),
    { statusCode: 413 },
  );
  await assert.rejects(
    media.upload(second.id, second.ticket, newName, maximumSegment.length, mustNotRead),
    { statusCode: 429 },
  );
  await publish(first, filenames.slice(1));
  await media.upload(second.id, second.ticket, newName, maximumSegment.length, readSegment);
  assert.equal(media.view(first.id, 'home', 'user', 'hub', filenames[0]), undefined);
  assert.equal(media.view(first.id, 'home', 'user', 'hub', filenames[1]), maximumSegment);
  assert.equal(media.view(second.id, 'home', 'user', 'hub', filenames[0]), maximumSegment);
});

test('the final archive playlist remains available until the viewer lease expires', async (t) => {
  let now = 0;
  t.mock.method(performance, 'now', () => now);
  const media = new CloudCameraMedia();
  const archive = await open(media, true);
  const unfinishedArchive = await open(media, true);
  const finalPlaylist = Buffer.concat([playlist, Buffer.from('#EXT-X-ENDLIST\n')]);
  await media.upload(archive.id, archive.ticket, filename, contents.length, async () => contents);
  await media.upload(
    archive.id,
    archive.ticket,
    'index.m3u8',
    finalPlaylist.length,
    async () => finalPlaylist,
  );
  await media.upload(
    unfinishedArchive.id,
    unfinishedArchive.ticket,
    filename,
    contents.length,
    async () => contents,
  );
  await media.upload(
    unfinishedArchive.id,
    unfinishedArchive.ticket,
    'index.m3u8',
    playlist.length,
    async () => playlist,
  );
  media.reportFailure(archive.id, archive.ticket);
  now += 16_000;
  assert.throws(() => media.view(unfinishedArchive.id, 'home', 'user', 'hub'), { statusCode: 404 });
  assert.deepEqual(media.view(archive.id, 'home', 'user', 'hub', filename), contents);
  assert.throws(() => media.view(archive.id, 'home', 'other-user', 'hub'), { statusCode: 404 });
  now += CAMERA_STREAM_IDLE_MS + 1;
  assert.throws(() => media.view(archive.id, 'home', 'user', 'hub'), { statusCode: 404 });
});

test('a live publisher can send a new playlist through the same viewer after reconnecting', async (t) => {
  let now = 0;
  t.mock.method(performance, 'now', () => now);
  const media = new CloudCameraMedia();
  const { id, ticket } = await open(media);
  await media.upload(id, ticket, filename, contents.length, async () => contents);
  await media.upload(id, ticket, 'index.m3u8', playlist.length, async () => playlist);

  now += 28_000;
  assert.equal(media.view(id, 'home', 'user', 'hub', 'index.m3u8'), playlist);
  const nextSegment = 'segment-00000002.ts';
  const nextPlaylist = Buffer.from(
    playlist.toString().replace(filename, nextSegment).replace('SEQUENCE:1', 'SEQUENCE:2'),
  );
  await media.upload(id, ticket, nextSegment, contents.length, async () => contents);
  await media.upload(id, ticket, 'index.m3u8', nextPlaylist.length, async () => nextPlaylist);
  assert.equal(media.view(id, 'home', 'user', 'hub', 'index.m3u8'), nextPlaylist);

  now += 29_000;
  assert.deepEqual(media.status(id, 'home', 'user', 'hub'), { ready: true });
  now += 7_000;
  assert.throws(() => media.status(id, 'home', 'user', 'hub'), { statusCode: 404 });
});

test('only the stream ticket can report failure, and the viewer sees it until the original deadline', async (t) => {
  let now = 0;
  t.mock.method(performance, 'now', () => now);
  const media = new CloudCameraMedia();
  const { id, ticket } = await open(media);

  assert.throws(() => media.reportFailure(id, 'other-ticket'), { statusCode: 403 });
  assert.deepEqual(media.status(id, 'home', 'user', 'hub'), { ready: false });
  now += 1_000;
  await media.upload(id, ticket, filename, contents.length, async () => contents);
  media.reportFailure(id, ticket);

  assert.throws(() => media.status(id, 'home', 'other-user', 'hub'), { statusCode: 404 });
  assert.throws(() => media.status(id, 'home', 'user', 'hub'), {
    statusCode: 503,
    message: 'Камера не запустила видео. Проверьте подключение и канал',
  });
  assert.equal(media.view(id, 'home', 'user', 'hub', filename), undefined);
  await assert.rejects(
    media.upload(id, ticket, filename, contents.length, async () => contents),
    {
      statusCode: 410,
    },
  );
  now = CAMERA_STREAM_IDLE_MS + 1;
  assert.throws(() => media.status(id, 'home', 'user', 'hub'), { statusCode: 404 });
});

test('a publisher that stops after going live does not block a replacement', async () => {
  const media = new CloudCameraMedia();
  const camera = { cameraId: 'gate' };
  let ticket = '';
  const { id } = await media.open(scope, camera, async (grant) => {
    ticket = grant.ticket;
  });
  const viewer = await media.open({ ...scope, userId: 'family' }, camera, async () => {
    assert.fail('Family members should share the playing publisher');
  });
  await media.upload(id, ticket, filename, contents.length, async () => contents);
  await media.upload(id, ticket, 'index.m3u8', playlist.length, async () => playlist);
  assert.deepEqual(media.status(id, 'home', 'user', 'hub'), { ready: true });

  media.reportFailure(id, ticket);
  const failure = { statusCode: 503, message: 'Видеопоток камеры прервался' };
  assert.throws(() => media.status(id, 'home', 'user', 'hub'), failure);
  assert.throws(() => media.view(viewer.id, 'home', 'family', 'hub', 'index.m3u8'), failure);
  let replacement = '';
  const { id: nextId } = await media.open(scope, camera, async (grant) => {
    replacement = grant.id;
  });
  assert.equal(nextId, replacement);
  assert.notEqual(nextId, id);
});

test('family viewers share a single pending and playing upload and can only close their own view', async () => {
  const media = new CloudCameraMedia();
  const started = deferred<{ id: string; ticket: string }>();
  const confirmed = deferred<void>();
  const camera = { cameraId: 'gate', allowHevc: true };
  const first = media.open(scope, camera, (grant) => {
    started.resolve(grant);
    return confirmed.promise;
  });
  const second = media.open({ ...scope, userId: 'family' }, camera, async () => {
    assert.fail('Simultaneous viewers of a profile must reuse its pending upload');
  });
  const transport = await started.promise;
  confirmed.resolve();
  const [owner, family] = await Promise.all([first, second]);
  assert.equal(owner.id, transport.id);
  assert.notEqual(family.id, owner.id);
  assert.throws(() => media.status(owner.id, 'home', 'family', 'hub'), { statusCode: 404 });
  assert.throws(() => media.stop(family.id, 'home', 'user', 'hub'), { statusCode: 404 });
  await media.upload(
    transport.id,
    transport.ticket,
    filename,
    contents.length,
    async () => contents,
  );
  await media.upload(
    transport.id,
    transport.ticket,
    'index.m3u8',
    playlist.length,
    async () => playlist,
  );
  assert.equal(media.view(owner.id, 'home', 'user', 'hub', 'index.m3u8'), playlist);
  assert.equal(media.view(family.id, 'home', 'family', 'hub', 'index.m3u8'), playlist);

  assert.equal(media.stop(owner.id, 'home', 'user', 'hub'), undefined);
  assert.throws(() => media.status(owner.id, 'home', 'user', 'hub'), { statusCode: 404 });
  assert.equal(media.view(family.id, 'home', 'family', 'hub', filename), contents);
  await media.upload(
    transport.id,
    transport.ticket,
    filename,
    contents.length,
    async () => contents,
  );
  assert.equal(media.stop(family.id, 'home', 'family', 'hub'), undefined);
  await assert.rejects(
    media.upload(transport.id, transport.ticket, filename, contents.length, async () => contents),
    { statusCode: 410 },
  );
});

test('an aborted first viewer does not cancel the shared startup of another viewer', async () => {
  const media = new CloudCameraMedia();
  const camera = { cameraId: 'gate' };
  const confirmed = deferred<void>();
  const abort = new AbortController();
  const first = media.open(scope, camera, () => confirmed.promise, abort.signal);
  const aborted = assert.rejects(first, { name: 'AbortError' });
  const second = media.open({ ...scope, userId: 'family' }, camera, async () => {
    assert.fail('The second viewer should join the pending upload');
  });
  abort.abort();
  confirmed.resolve();
  await aborted;
  const { id } = await second;
  assert.deepEqual(media.status(id, 'home', 'family', 'hub'), { ready: false });
});

test('different camera profiles, HEVC capabilities and homes keep separate upload sessions', async () => {
  const media = new CloudCameraMedia();
  let starts = 0;
  const start = async () => {
    starts += 1;
  };
  const camera = { cameraId: 'gate' };
  await media.open(scope, camera, start);
  await media.open(scope, { ...camera, quality: 'high', allowHevc: false }, start);
  assert.equal(starts, 1);
  await media.open(scope, { ...camera, channel: 'sub' }, start);
  await media.open(scope, { ...camera, allowHevc: true }, start);
  await media.open({ ...scope, homeId: 'elsewhere' }, camera, start);
  await media.open({ ...scope, hubId: 'replacement' }, camera, start);
  await media.open(scope, { ...camera, archiveAt: 1 }, start);
  await media.open(scope, { ...camera, archiveAt: 1 }, start);
  assert.equal(starts, 7);
});

test('nine-camera monitors for multiple viewers coexist with individual live and archive sessions', async () => {
  const media = new CloudCameraMedia();
  let starts = 0;
  const start = async () => {
    starts += 1;
  };
  for (let viewer = 0; viewer < 7; viewer++)
    for (let index = 0; index < 9; index++)
      await media.open(
        { ...scope, userId: `family-${viewer}` },
        { cameraId: `camera-${index}` },
        start,
      );
  assert.equal(starts, 9);
  for (let index = 9; index < 24; index++)
    await media.open(scope, { cameraId: `camera-${index}` }, start);
  for (let index = 0; index < 9; index++)
    await media.open(scope, { cameraId: `camera-${index}`, archiveAt: 1 }, start);
  assert.equal(starts, 33);
  await assert.rejects(media.open(scope, { cameraId: 'extra-live' }, start), { statusCode: 429 });
  await assert.rejects(media.open(scope, { cameraId: 'extra-archive', archiveAt: 1 }, start), {
    statusCode: 429,
  });
  for (let viewer = 0; viewer < 9; viewer++)
    await media.open({ ...scope, userId: `guest-${viewer}` }, { cameraId: 'camera-0' }, start);
  assert.equal(starts, 33);
  await assert.rejects(media.open(scope, { cameraId: 'camera-0' }, start), { statusCode: 429 });
});
