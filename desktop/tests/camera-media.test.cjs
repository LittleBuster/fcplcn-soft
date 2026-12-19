'use strict';

const assert = require('node:assert/strict');
const { mkdtemp, readFile, readdir, rm } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const test = require('node:test');
const { saveRecording, mediaResponse, scheme } = require('../camera-media.cjs');

const recording = (body, name = 'FCPLCn-clip.ts') =>
  new Response(body, { headers: { 'Content-Disposition': `attachment; filename="${name}"` } });

async function downloads(t) {
  const dir = await mkdtemp(join(tmpdir(), 'home-downloads-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test('Archive downloads preserve earlier clips with the same name', async (t) => {
  const dir = await downloads(t);
  const first = await saveRecording(recording('first'), dir);
  const second = await saveRecording(recording('second'), dir);
  assert.equal(first, 'FCPLCn-clip.ts');
  assert.equal(second, 'FCPLCn-clip (1).ts');
  assert.equal(await readFile(join(dir, first), 'utf8'), 'first');
  assert.equal(await readFile(join(dir, second), 'utf8'), 'second');
});

test('Invalid names and interrupted recordings leave no files behind', async (t) => {
  const dir = await downloads(t);
  await assert.rejects(saveRecording(recording('bad', '../FCPLCn-clip.ts'), dir));
  const partial = new ReadableStream({
    start(writer) {
      writer.enqueue(Uint8Array.of(42));
    },
    pull(writer) {
      writer.error(new Error('offline'));
    },
  });
  await assert.rejects(saveRecording(recording(partial), dir));
  assert.deepEqual(await readdir(dir), []);
});

test('Video scheme never sends cloud credentials to the player or accepts other endpoints', async () => {
  const base = scheme + '://12345678-0000-4000-8000-000000000001';
  const path = '/camera-streams/12345678-0000-4000-8000-000000000002/index.m3u8';
  const calls = [];
  const cloud = {
    async cameraMedia(home, route) {
      calls.push([home, route]);
      return new Response('ok', {
        headers: {
          'content-type': 'application/vnd.apple.mpegurl',
          'content-length': '2',
          'set-cookie': 'private',
        },
      });
    },
  };
  for (const uri of [base + '/cameras', base + path + '?query', 'https://example.com' + path]) {
    assert.equal((await mediaResponse(cloud, new Request(uri))).status, 403);
  }
  const result = await mediaResponse(cloud, new Request(base + path));
  assert.equal(await result.text(), 'ok');
  assert.equal(result.headers.has('set-cookie'), false);
  assert.deepEqual(calls, [[new URL(base).hostname, path]]);
});
