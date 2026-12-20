/** @file Pin the actual FFmpeg output options without a camera or installed codecs. */
import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import test from 'node:test';
import { captureCamera, startHlsCapture, startRecording } from '../server/cameras/capture.js';
import {
  playRecordedVideo,
  playRecordingLive,
  startDemoHlsCapture,
} from '../server/cameras/capture-rtsp.js';

test('RTSP, recorder feed and prepared archive remux preserve the original video without encoding', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'fcplcn-test-original-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const signal = AbortSignal.timeout(5000);
  const camera = {
    protocol: 'rtsp',
    host: '192.168.10.70',
    onvifPort: 80,
    rtspPath: '/stream0',
    channel: 'main',
    username: '',
    password: '',
  } as const;

  // Stop before any subprocess can connect to the loopback RTSP relay. The driver
  // imports spawn by name, so synchronise its ESM binding on both setup and teardown.
  const intercepted = new Error('spawn intercepted');
  const calls: { program: string; args: string[] }[] = [];
  const spawn = t.mock.method(childProcess, 'spawn', (program: string, args: string[]) => {
    calls.push({ program, args });
    throw intercepted;
  });
  syncBuiltinESMExports();
  t.after(() => {
    spawn.mock.restore();
    syncBuiltinESMExports();
  });

  async function command(run: () => Promise<unknown>) {
    calls.length = 0;
    await assert.rejects(run, (error) => error === intercepted);
    assert.deepEqual(
      calls.map(({ program }) => program),
      ['ffmpeg'],
    );
    return calls[0].args;
  }

  async function expectCopy(run: () => Promise<void>, outputs = 1) {
    const args = await command(run);
    const codecs = args.flatMap((arg, index) =>
      ['-c:v', '-codec:v', '-vcodec', '-c', '-codec'].includes(arg) ? [args[index + 1]] : [],
    );
    assert.deepEqual(codecs, Array(outputs).fill('copy'));
    assert.ok(
      !args.some((arg) => ['-vf', '-filter:v', '-filter_complex', '-r', '-s'].includes(arg)),
    );
  }

  // Older clients may still send quality and decoder capability hints.
  for (const videoQuality of ['low', 'medium', 'high'] as const) {
    for (const allowHevc of [false, true]) {
      const source = { ...camera, videoQuality, allowHevc };
      await expectCopy(() => startHlsCapture(source, directory, signal));
    }
  }
  await expectCopy(
    () =>
      startRecording(camera, {
        directory,
        signal,
        segment: async () => {},
        active() {},
        packet() {},
      }),
    2, // Disk and live feed.
  );
  await expectCopy(() => playRecordingLive(() => Readable.from([]), directory, signal));
  await expectCopy(() => playRecordedVideo([{ fd: 3, seconds: 300 }], 1880, directory, signal));

  // JPEG snapshots and the synthetic demo pattern still need an encoder.
  const photo = await command(() => captureCamera(camera, signal));
  assert.equal(photo[photo.indexOf('-frames:v') + 1], '1');
  assert.ok(photo.includes('mjpeg'));
  const demo = await command(() => startDemoHlsCapture(directory, signal));
  assert.ok(demo.includes('lavfi'));
  assert.ok(!demo.includes('copy'));
});
