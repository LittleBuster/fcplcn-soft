/** @file The cloud HLS relay only serves a viewer's own short-lived media session. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { MAX_CAMERA_SEGMENT_BYTES } from '../../hub/shared/cameras.js';
import { CloudCameraMedia } from '../server/camera-media.js';

const filename = 'segment-00000001.ts';
const contents = Buffer.alloc(10_000 * 188);
contents[0] = 0x47;
const playlist = Buffer.from(
  '#EXTM3U\n#EXT-X-VERSION:6\n#EXT-X-TARGETDURATION:1\n#EXT-X-MEDIA-SEQUENCE:1\n' +
    `#EXTINF:1.000000,\n${filename}\n`,
);

test('Camera media takes a ticket, requires segments before the playlist and stays viewer-scoped', async () => {
  const media = new CloudCameraMedia();
  const { id, ticket } = media.create('home', 'hub', 'user');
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
  const media = new CloudCameraMedia();
  const first = media.create('home', 'hub', 'user');
  const second = media.create('home', 'hub', 'user');
  const maximumSegment = Buffer.alloc(
    Math.floor((MAX_CAMERA_SEGMENT_BYTES - 32 * 1024) / 188) * 188,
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
