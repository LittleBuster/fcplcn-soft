/** @file The archive owns only its completed fragments and protects active playback. */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  access,
  mkdir,
  mkdtemp,
  readFile,
  rename,
  rm,
  symlink,
  truncate,
  utimes,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { cameraSource, type StoredCamera } from '../server/cameras/config.js';
import { CameraRecorder } from '../server/cameras/recorder.js';
import { CameraArchiveStorage } from '../server/cameras/recorder-store.js';
import { CameraService } from '../server/cameras/service.js';
import { CameraStore } from '../server/cameras/store.js';
import { CAMERA_ARCHIVE_DOWNLOAD_CHUNK_BYTES, cameraArchiveFolder } from '../shared/cameras.js';

const first: StoredCamera = {
  id: '11111111-2222-4333-8444-555555555555',
  revision: 1,
  name: 'Участок',
  host: '192.168.10.70',
  protocol: 'onvif',
  onvifPort: 80,
  rtspPort: 554,
  rtspPath: '',
  rtspAuthentication: 'userinfo',
  channel: 'main',
  username: '',
  password: '',
  recording: { enabled: true, channel: 'sub', retentionDays: 1, folder: 'Участок' },
};
const second = { ...first, id: '33333333-4444-4555-8666-777777777777' };
const exists = (path: string) =>
  access(path).then(
    () => true,
    () => false,
  );

/** @brief Build a recording segment with the time and size values used by the test. */
async function clip(
  storage: CameraArchiveStorage,
  camera: StoredCamera,
  startAt: number,
  tag: string,
  { durationMs = 4000, size = 188 } = {},
) {
  const session = tag.repeat(32);
  const path = await storage.createCameraDirectory(camera);
  const working = await storage.beginWriting(path, session);
  const pending = join(working, 'clip-00000000.ts');
  const ts = Buffer.alloc(188);
  ts[0] = 0x47;
  await writeFile(pending, ts);
  if (size > ts.length) await truncate(pending, size);
  const endAt = startAt + durationMs;
  await storage.publish(pending, path, { startAt, endAt, session });
  await storage.finishWriting(working);
  return join(
    path,
    new Date(startAt).toISOString().slice(0, 10),
    `${startAt}_${endAt}_${session}.ts`,
  );
}

test('external archives require their mounted marker before recording or clearing files', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'fcplcn-test-recording-mount-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const storage = new CameraArchiveStorage(root, undefined, true);
  const path = join(root, first.recording!.folder);
  await assert.rejects(storage.ensureFolder('Участок/Ворота'), /Внешний диск/);
  await assert.rejects(storage.folders(), /Внешний диск/);
  await assert.rejects(storage.createCameraDirectory(first), /Внешний диск/);
  await assert.rejects(storage.removeCamera(first.id), /Внешний диск/);
  assert.equal(await exists(path), false);
  await writeFile(join(root, '.fcplcn-recordings'), '');
  await storage.createCameraDirectory(first);
  assert.equal(await exists(path), true);
});

test('recording folders are relative, bounded and cannot address camera-owned files', () => {
  for (const valid of ['Въезд', 'Въезд/Улица 2', '1/2/3/4/5/6', first.id, 'x'.repeat(64)])
    assert.ok(cameraArchiveFolder(valid), valid);
  for (const invalid of [
    '',
    '../Видео',
    '/Видео',
    'Видео/',
    'A//B',
    'A/ B',
    'A /B',
    'A/../B',
    'A/./B',
    'A\\B',
    'A/.recording-1',
    'A/' + first.id,
    'A/' + first.id.replaceAll('1', 'A'),
    'A/' + 'x'.repeat(65),
    '1/2/3/4/5/6/7',
  ])
    assert.equal(cameraArchiveFolder(invalid), false, invalid);
});

test('the picker hides managed subtrees and nested archives remain readable, rotated and removable', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'fcplcn-test-nested-archive-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const storage = new CameraArchiveStorage(root, async () => ({
    available: 2n * 1024n ** 3n,
    capacity: 8n * 1024n ** 3n,
  }));
  const nested = { ...first, recording: { ...first.recording!, folder: 'Участок/Ворота/Въезд' } };
  await storage.ensureFolder(nested.recording.folder);
  await storage.ensureFolder(nested.recording.folder);
  const now = Date.now();
  const expired = await clip(storage, nested, now - 2 * 86_400_000, 'a');
  const previous = await clip(storage, first, now - 30_000, 'b');
  const current = await clip(storage, nested, now - 10_000, 'c');
  assert.deepEqual(await storage.folders(), ['Участок', 'Участок/Ворота', nested.recording.folder]);
  assert.deepEqual(
    (await storage.clips(first.id, 0, now)).map((item) => item.path),
    [expired, previous, current],
  );
  await storage.prune(new Map([[first.id, nested]]));
  assert.equal(await exists(expired), false);
  assert.equal(await exists(current), true);
  await storage.removeCamera(first.id);
  assert.equal(await exists(current), false);
  assert.equal(await exists(previous), false);
  assert.equal(await exists(join(root, nested.recording.folder)), true);
});

test('a replaced parent folder cannot redirect archive access or cleanup through a link', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'fcplcn-test-nested-link-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const root = join(directory, 'archive');
  const external = join(directory, 'external');
  const storage = new CameraArchiveStorage(root);
  const nested = { ...first, recording: { ...first.recording!, folder: 'Участок/Ворота/Въезд' } };
  const now = Date.now();
  const target = await clip(storage, nested, now - 10_000, 'a');
  const [recording] = await storage.clips(first.id, now - 15_000, now);
  const path = await storage.createCameraDirectory(nested);
  const old = join(root, 'Участок', 'Ворота');
  await rename(old, external);
  await symlink(external, old);
  await assert.rejects(storage.ensureFolder('Участок/Ворота/Новая'), /недоступна/);
  await assert.rejects(storage.createCameraDirectory(nested), /недоступна/);
  await assert.rejects(storage.beginWriting(path, 'b'.repeat(32)), /недоступна/);
  await assert.rejects(storage.acquire(recording), /недоступна/);
  assert.deepEqual(await storage.folders(), ['Участок']);
  assert.deepEqual(await storage.clips(first.id, 0, now), []);
  await storage.removeCamera(first.id);
  assert.equal(await exists(join(external, 'Новая')), false);
  assert.equal(await exists(target), true);
});

test('a restored hub keeps the camera and its archive until the disk is confirmed', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'fcplcn-test-restored-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const archive = join(root, 'archive');
  const from = Date.now() - 10_000;
  const to = from + 4000;
  const video = await clip(new CameraArchiveStorage(archive), first, from, 'a');
  new CameraStore(root).save([{ ...first, recording: { ...first.recording!, enabled: false } }]);
  const timeline = (service: CameraService) =>
    service.dispatch({ kind: 'archive', id: first.id }, { from, to }, {});
  const remove = (service: CameraService) =>
    service.dispatch({ kind: 'remove', id: first.id }, { baseRevision: first.revision }, {});
  const paused = new CameraService(root, false, undefined, undefined, null);
  try {
    await assert.rejects(timeline(paused), { statusCode: 503 });
    await assert.rejects(remove(paused), { statusCode: 409 });
    assert.equal(new CameraStore(root).cameras[0].id, first.id);
    assert.equal(await exists(video), true);
  } finally {
    await paused.close();
  }
  const confirmed = new CameraService(root, false, undefined, undefined, archive);
  try {
    assert.deepEqual((await timeline(confirmed)).data, {
      from,
      to,
      intervals: [{ startAt: from, endAt: to }],
    });
    assert.equal((await remove(confirmed)).status, 200);
    assert.equal(await exists(video), false);
  } finally {
    await confirmed.close();
  }
});

test('camera deletion commits settings first and resumes unavailable archive cleanup on restart', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'fcplcn-test-recording-removal-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const settings = join(root, 'settings');
  const archive = join(root, 'archive');
  const archiveClip = await clip(new CameraArchiveStorage(archive), first, Date.now(), 'a');
  new CameraStore(settings).save([
    { ...first, recording: { ...first.recording!, enabled: false } },
  ]);
  const service = new CameraService(settings, false, undefined, undefined, archive, true);
  const remove = () =>
    service.dispatch({ kind: 'remove', id: first.id }, { baseRevision: first.revision }, {});
  try {
    const savedSettings = join(root, 'settings-saved');
    await rename(settings, savedSettings);
    await writeFile(settings, '');
    await assert.rejects(remove(), /сохранить настройки камер/);
    assert.equal(await exists(archiveClip), true);
    await rm(settings);
    await rename(savedSettings, settings);

    const result = await remove();
    assert.equal(result.status, 202);
    assert.deepEqual(result.data, { ok: true, cleanupPending: true });
    const store = new CameraStore(settings);
    assert.deepEqual(store.cameras, []);
    assert.deepEqual(store.pendingRemovals, [first.id]);
    assert.equal(await exists(archiveClip), true);
  } finally {
    await service.close();
  }

  const paused = new CameraService(settings, false, undefined, undefined, null);
  await paused.close();
  assert.deepEqual(new CameraStore(settings).pendingRemovals, [first.id]);
  await writeFile(join(archive, '.fcplcn-recordings'), '');
  const restarted = new CameraService(settings, false, undefined, undefined, archive, true);
  await restarted.close();
  assert.deepEqual(new CameraStore(settings).pendingRemovals, []);
  assert.equal(await exists(archiveClip), false);
});

test('circular camera recording removes the oldest playable-sized unpinned fragment across cameras', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'fcplcn-test-recording-space-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  let freed = '';
  const storage = new CameraArchiveStorage(root, async () => ({
    available: freed && !(await exists(freed)) ? 1024n ** 3n : 1n,
    capacity: 8n * 1024n ** 3n,
  }));
  const now = Date.now();
  const oldest = await clip(storage, first, now - 60_000, 'a');
  freed = await clip(storage, second, now - 40_000, 'b');
  const latest = await clip(storage, first, now - 20_000, 'c');
  const unrecognized = join(root, 'Участок', 'unrelated.txt');
  await writeFile(unrecognized, 'leave alone');
  const [recording] = await storage.clips(first.id, now - 90_000, now - 50_000);
  const playback = await storage.acquire(recording);
  try {
    await storage.prune(
      new Map([
        [first.id, first],
        [second.id, second],
      ]),
      false,
    );
    assert.equal(await exists(freed), false);
    assert.equal(await exists(oldest), true);
    assert.equal(await exists(latest), true);
    assert.equal(await exists(unrecognized), true);
    assert.equal((await playback.handle.stat()).size, 188);
  } finally {
    await playback.close();
  }
});

test('a five-minute recording across UTC midnight remains playable and eligible for rotation', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'fcplcn-test-five-minute-recording-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const storage = new CameraArchiveStorage(root, async () => ({
    available: 1n,
    capacity: 8n * 1024n ** 3n,
  }));
  const startAt = Date.UTC(2026, 0, 1, 23, 56);
  const from = Date.UTC(2026, 0, 2, 0, 0, 30);
  const durationMs = 5 * 60_000;
  const size = 600 * 1024 * 1024;
  const path = await clip(storage, first, startAt, 'a', { durationMs, size });
  const clips = await storage.clips(first.id, from, from + 1000);
  assert.deepEqual(clips, [
    { path, startAt, endAt: startAt + durationMs, session: 'a'.repeat(32) },
  ]);
  const playback = await storage.acquire(clips[0]);
  try {
    assert.equal((await playback.handle.stat()).size, size);
  } finally {
    await playback.close();
  }
  await storage.prune(new Map([[first.id, first]]), false);
  assert.equal(await exists(path), false);
});

test('the archive timeline keeps individual fragment boundaries and clips them to the requested range', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'fcplcn-test-recording-timeline-'));
  const recorder = new CameraRecorder(root);
  t.after(async () => {
    await recorder.close();
    await rm(root, { recursive: true, force: true });
  });
  const storage = new CameraArchiveStorage(root);
  const start = Date.UTC(2026, 0, 1, 23, 58);
  await clip(storage, first, start + 8100, 'c');
  await clip(storage, first, start, 'a');
  await clip(storage, first, start + 4000, 'b');

  const from = start + 1000;
  const to = start + 10_000;
  assert.deepEqual(await recorder.archive(first, from, to), {
    from,
    to,
    intervals: [
      { startAt: from, endAt: start + 4000 },
      { startAt: start + 4000, endAt: start + 8000 },
      { startAt: start + 8100, endAt: to },
    ],
  });
});

test('archive retention removes expired records and stale work while ignoring symlinks', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'fcplcn-test-recording-retention-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const storage = new CameraArchiveStorage(root, async () => ({
    available: 2n * 1024n ** 3n,
    capacity: 8n * 1024n ** 3n,
  }));
  const now = Date.now();
  const expired = await clip(storage, first, now - 2 * 86_400_000, 'a');
  const fresh = await clip(storage, first, now - 10_000, 'b');
  const path = await storage.createCameraDirectory(first);
  const orphan = join(path, `.recording-${'d'.repeat(32)}`);
  await mkdir(orphan);
  await writeFile(join(orphan, 'clip-00000000.ts'), 'partial from a crash');
  const past = new Date(now - 3600_000);
  await utimes(orphan, past, past);
  const orphanMarker = join(path, '.retention-' + first.id + '.tmp');
  await writeFile(orphanMarker, '1');
  await utimes(orphanMarker, past, past);
  const active = await storage.beginWriting(path, 'e'.repeat(32));
  const staged = join(active, 'clip-00000000.ts');
  await writeFile(staged, 'active bytes');
  for (const endAt of [now, now - 1, now + 500000, 1e15])
    await assert.rejects(
      storage.publish(staged, path, { startAt: now, endAt, session: 'e'.repeat(32) }),
      { statusCode: 424 },
    );
  await utimes(active, past, past);
  await symlink(path, join(root, 'Ссылка'));
  await storage.prune(new Map([[first.id, first]]));
  assert.equal(await exists(expired), false);
  assert.equal(await exists(orphan), false);
  assert.equal(await exists(orphanMarker), false);
  assert.equal(await exists(fresh), true);
  assert.equal(await exists(staged), true);
  assert.deepEqual(await storage.folders(), ['Участок']);
  await storage.finishWriting(active);
});

test('removing a camera clears its recordings across folders and preserves unrelated files', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'fcplcn-test-recording-remove-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const root = join(directory, 'archive');
  const storage = new CameraArchiveStorage(root);
  const previous = { ...first, recording: { ...first.recording!, folder: 'Прежняя папка' } };
  const now = Date.now();
  const currentClip = await clip(storage, first, now - 10_000, 'a');
  const previousClip = await clip(storage, previous, now - 20_000, 'b');
  const otherClip = await clip(storage, second, now - 10_000, 'c');
  const cameraFolder = join(root, first.recording!.folder, first.id);
  const orphan = join(cameraFolder, `.recording-${'d'.repeat(32)}`);
  await mkdir(orphan);
  await writeFile(join(orphan, 'clip-00000000.ts'), 'unfinished recording');
  const unrelated = join(cameraFolder, 'notes.txt');
  await writeFile(unrelated, 'keep this file');

  const externalRoot = join(directory, 'external');
  const external = await clip(new CameraArchiveStorage(externalRoot), first, now - 10_000, 'e');
  await symlink(join(externalRoot, first.recording!.folder), join(root, 'Ссылка'));

  await storage.removeCamera(first.id);
  await storage.removeCamera(first.id);
  for (const removed of [currentClip, previousClip, orphan, join(cameraFolder, '.retention')])
    assert.equal(await exists(removed), false, removed);
  for (const preserved of [otherClip, external, unrelated, join(root, previous.recording.folder)])
    assert.equal(await exists(preserved), true, preserved);
});

const ffmpegAvailable = spawnSync('ffmpeg', ['-version'], { stdio: 'ignore' }).status === 0;

test(
  'archive seeks retain the preceding keyframe and the final seconds of the original TS',
  { skip: !ffmpegAvailable, timeout: 20000 },
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'fcplcn-test-archive-seek-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const archive = join(root, 'recordings');
    const start = Date.now() - 15000;
    const file = await clip(new CameraArchiveStorage(archive), first, start, 'a', {
      durationMs: 13000,
    });
    const source = spawnSync('ffmpeg', [
      '-v',
      'error',
      '-y',
      '-f',
      'lavfi',
      '-i',
      'testsrc2=size=128x72:rate=15',
      '-t',
      '13',
      '-c:v',
      'libx264',
      '-threads',
      '1',
      '-g',
      '30',
      '-sc_threshold',
      '0',
      '-f',
      'mpegts',
      file,
    ]);
    assert.equal(source.status, 0, String(source.stderr));
    const hashes = (path: string) => {
      const read = spawnSync(
        'ffprobe',
        [
          '-v',
          'error',
          '-select_streams',
          'v:0',
          '-show_packets',
          '-show_entries',
          'packet=flags,data_hash',
          '-show_data_hash',
          'sha256',
          '-of',
          'json',
          path,
        ],
        { encoding: 'utf8' },
      );
      assert.equal(read.status, 0, read.stderr);
      const { packets } = JSON.parse(read.stdout) as {
        packets: { flags: string; data_hash: string }[];
      };
      return packets
        .filter((packet) => packet.flags.startsWith('K'))
        .map((packet) => packet.data_hash);
    };
    const original = hashes(file);
    assert.equal(original.length, 7);
    new CameraStore(root).save([{ ...first, recording: { ...first.recording!, enabled: false } }]);
    const service = new CameraService(root);
    try {
      for (const skip of [2100, 12200]) {
        const { data } = await service.dispatch(
          { kind: 'stream', id: first.id },
          { archiveAt: start + skip },
          {},
        );
        const { id, archiveStartAt } = data as { id: string; archiveStartAt: number };
        const index = Math.floor(skip / 2000);
        assert.equal(archiveStartAt, start + index * 2000);
        await waitFor(() => service.streams.status(id).ready);
        const segment = await service.streams.media(id, 'segment-00000000.ts');
        const result = join(root, 'played.ts');
        await writeFile(result, segment);
        assert.ok(original[index]);
        assert.equal(hashes(result)[0], original[index]);
        await service.streams.stop(id, {});
      }
    } finally {
      await service.close();
    }
  },
);

/** @brief Poll the observable state up to the test deadline. */
async function waitFor<T>(check: () => T | Promise<T>): Promise<NonNullable<T>> {
  for (let attempt = 0; attempt < 75; attempt++) {
    const result = await check();
    if (result) return result;
    await delay(200);
  }
  assert.fail('Camera recording or playback did not reach the expected state');
}

test('removing a camera cancels its download and waits for the file to close', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'fcplcn-test-remove-download-'));
  const recorder = new CameraRecorder(root);
  t.after(async () => {
    await recorder.close();
    await rm(root, { recursive: true, force: true });
  });
  const storage = new CameraArchiveStorage(root);
  const start = Date.now() - 10_000;
  const targetPath = await clip(storage, first, start, 'a');
  const otherPath = await clip(storage, second, start, 'b');
  const target = await recorder.openDownload(first, start);
  try {
    const other = await recorder.openDownload(second, start);
    try {
      const removal = recorder.removeCamera(first.id);
      try {
        await waitFor(() => target.signal.aborted);
        assert.ok(await exists(targetPath), 'the pinned clip must remain until its handle closes');
        await assert.rejects(recorder.openDownload(first, start), { statusCode: 409 });
      } finally {
        await target.close();
        await removal;
      }
      assert.equal(await exists(targetPath), false);
      assert.equal(other.signal.aborted, false);
      assert.ok(await exists(otherPath));
    } finally {
      await other.close();
    }
  } finally {
    await target.close();
  }
});

test('download transfers the complete selected source and pins it until the last chunk', async () => {
  const root = await mkdtemp(join(tmpdir(), 'fcplcn-test-recording-download-'));
  const recorder = new CameraRecorder(root);
  let releaseFirst!: () => void;
  const paused = new Promise<void>((resolve) => {
    releaseFirst = resolve;
  });
  try {
    const storage = new CameraArchiveStorage(root);
    const startAt = Date.now() - 3 * 86_400_000;
    const older = await clip(storage, first, startAt - 5000, 'a');
    const path = await clip(storage, first, startAt, 'b', { durationMs: 5 * 60_000 });
    const original = Buffer.concat([
      Buffer.alloc(CAMERA_ARCHIVE_DOWNLOAD_CHUNK_BYTES, 0x47),
      Buffer.alloc(213, 0x54),
    ]);
    await writeFile(path, original);
    const at = startAt + 70_000;
    const received: { offset: number; size: number; filename: string; bytes: Buffer }[] = [];

    const local = await recorder.openDownload(first, at);
    try {
      await recorder.startDownload(
        first,
        { id: 'download', ticket: 'ticket', at },
        async (_id, _ticket, { filename, size, offset, content }) => {
          received.push({ filename, size, offset, bytes: Buffer.from(content) });
          if (offset === 0) await paused;
        },
      );
      await assert.rejects(() => recorder.openDownload(first, at), { statusCode: 429 });
    } finally {
      await local.close();
    }

    const disabled = { ...first, recording: { ...first.recording!, enabled: false } };
    recorder.reconcile([disabled]);
    await waitFor(async () => !(await exists(older)));
    assert.ok(await exists(path), 'retention must keep the active download');
    assert.equal(received.length, 1);
    releaseFirst();
    await waitFor(() => received.length === 2);
    assert.deepEqual(
      received.map(({ offset }) => offset),
      [0, CAMERA_ARCHIVE_DOWNLOAD_CHUNK_BYTES],
    );
    assert.deepEqual(
      received.map(({ size }) => size),
      [original.length, original.length],
    );
    assert.ok(received.every(({ filename }) => filename === local.filename));
    assert.deepEqual(Buffer.concat(received.map(({ bytes }) => bytes)), original);
    await waitFor(async () => {
      recorder.reconcile([disabled]);
      return !(await exists(path));
    });
  } finally {
    releaseFirst();
    await recorder.close();
    await rm(root, { recursive: true, force: true });
  }
});

test(
  'live on the recorded profile shares capture and closing the viewer keeps recording',
  { skip: !ffmpegAvailable, timeout: 30_000 },
  async () => {
    const root = await mkdtemp(join(tmpdir(), 'fcplcn-test-shared-capture-'));
    const recorder = new CameraRecorder(join(root, 'recordings'), true);
    const camera = { ...first, channel: first.recording!.channel };
    const viewer = new AbortController();
    let live: Promise<void> | undefined;
    try {
      recorder.reconcile([camera]);
      live = recorder.stream(camera, cameraSource(camera), root, viewer.signal, async () => {
        assert.fail('Same-profile live viewing unexpectedly requested a new camera connection');
      });
      await Promise.race([
        waitFor(async () => {
          const playlist = await readFile(join(root, 'index.m3u8'), 'utf8').catch(() => undefined);
          if (playlist?.includes('#EXTINF:')) return recorder.status(camera).lastRecordedAt;
        }),
        live.then(() => assert.fail('Live output unexpectedly ended')),
      ]);
      const publishedWithViewer = recorder.status(camera).lastRecordedAt!;
      viewer.abort();
      await live.catch(() => {});
      await waitFor(() => (recorder.status(camera).lastRecordedAt ?? 0) > publishedWithViewer);
    } finally {
      viewer.abort();
      await live?.catch(() => {});
      await recorder.close();
      await rm(root, { recursive: true, force: true });
    }
  },
);
