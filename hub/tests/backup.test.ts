/** @file Portable backup contract, including failures before and after the journaled cutover. */
import assert from 'node:assert/strict';
import { createReadStream } from 'node:fs';
import { cp, mkdtemp, mkdir, readFile, rm, symlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { test, type TestContext } from 'node:test';
import { BlobReader, ZipReader } from '@zip.js/zip.js';
import { openAsBlob } from 'node:fs';
import { HubBackups } from '../server/backup/service.js';
import { nightlyBackup } from '../server/backup/nightly.js';
import { BackupError, checkSpace, maxBytes } from '../server/backup/archive.js';
import { allowedFile, exists, json } from '../server/backup/files.js';
import { loadConfig } from '../server/config.js';
import { CredentialStore } from '../server/credentials.js';
import { CameraMonitorStore } from '../server/cameras/monitor.js';
import { CameraStore } from '../server/cameras/store.js';
import { SceneStore } from '../server/scenes/store.js';
import { LabelStore } from '../server/storage.js';
import { TileLayoutStore, tileLayoutBytes } from '../server/pult-settings.js';
import { MeteoHistoryStore } from '../server/meteo-history.js';

const product = { id: 'fcplcn', name: 'FCPLCn', fullName: 'Future City PLC Next' };
const password = 'Пароль архива 1934!';
const cameraId = '4a4872cc-9372-4c0a-b011-be2585c934f8';

/** @brief Create an isolated backup fixture for this test. */
async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'fcplcn-backup-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  async function hub(name: string) {
    const dataDir = join(root, name);
    const config = loadConfig({ FCPLCN_HUB_DATA_DIR: dataDir }, ['--demo']);
    new CredentialStore(dataDir, name + '-password');
    new SceneStore({ directory: dataDir });
    new LabelStore(dataDir).save({ ['fcplcn-' + name]: { name, room: 'Комната' } });
    new MeteoHistoryStore(dataDir, true).close();
    await writeFile(join(dataDir, 'sessions.json'), 'session-secret');
    await mkdir(join(dataDir, 'recordings'));
    await writeFile(join(dataDir, 'recordings', 'clip.ts'), name);
    return new HubBackups(config, product).open();
  }
  const source = await hub('source'),
    target = await hub('target');
  const app = source.config.dataDir;
  const store = new CameraStore(app);
  store.save([
    {
      id: cameraId,
      name: 'Крыльцо',
      revision: 1,
      host: '192.168.10.20',
      protocol: 'onvif',
      onvifPort: 80,
      rtspPort: 554,
      rtspPath: '',
      channel: 'main',
      username: 'camera',
      password: 'unique-camera-test-secret',
      rtspAuthentication: 'query',
    },
  ]);
  const screens = new CameraMonitorStore(app);
  screens.settings(undefined, store.cameras, {
    screen: 3,
    name: 'Прихожая',
    layout: '4',
    cameras: [cameraId],
    baseRevision: 0,
  });
  screens.settings({ userId: 'viewer', role: 'viewer' }, store.cameras, {
    screen: 1,
    layout: 'focus',
    cameras: [cameraId],
    baseRevision: 0,
  });
  await writeFile(
    join(app, 'house-security.json'),
    JSON.stringify({
      version: 1,
      desiredArmed: false,
      revision: 1,
      devices: [],
      awaitingMode: [],
      consumed: [],
      lastEvent: null,
      lastRunId: null,
    }),
  );
  return { source, target, app, dest: target.config.dataDir };
}

test('encrypted transfer replaces a home, keeps local footage and requires fresh intent and login', async (t) => {
  const { source, target, app, dest } = await fixture(t);
  const layout = new TileLayoutStore(app).update({
    order: ['fcplcn-source/lights/living', 'fcplcn-source/heating/automation'],
    revision: 0,
  });
  source.config.hubVersion = '0.1.52';
  const { file, name } = await source.export(password, true, 'hub.local');
  assert.match(name, /^FCPLCn-Hub-\d{8}-\d{6}\.zip$/);
  const bytes = await readFile(file);
  const zip = new ZipReader(new BlobReader(await openAsBlob(file)));
  const entries = await zip.getEntries();
  assert(entries.length >= 6);
  assert(entries.every((entry) => entry.encrypted && entry.extraFieldAES?.strength === 3));
  assert(entries.every((entry) => /^(manifest\.json|data-\d+)$/.test(entry.filename)));
  await zip.close();
  assert(!bytes.includes(Buffer.from('unique-camera-test-secret')));
  const preview = await target.inspect(createReadStream(file), password);
  assert.equal(preview.version, '0.1.52');
  assert.equal(preview.cameras, 1);
  assert.equal(preview.screens, 2);
  assert.equal(preview.mqttHost, 'hub.local');
  await assert.rejects(target.restore('different-preview', false), BackupError);
  assert(new CredentialStore(dest).matches('admin', 'target-password'));
  await target.restore(preview.id, false);
  assert(new CredentialStore(dest).matches('admin', 'source-password'));
  assert.deepEqual(Object.keys(new LabelStore(dest).load()), ['fcplcn-source']);
  assert.deepEqual(new TileLayoutStore(dest).load(), layout);
  assert.equal(await exists(join(dest, 'sessions.json')), false);
  assert.equal((await json(join(dest, 'house-security.json'))).desiredArmed, null);
  assert.equal(await readFile(join(dest, 'recordings', 'clip.ts'), 'utf8'), 'target');
  assert.equal(await exists(join(target.root, 'previous', 'app', 'credentials.json')), true);
  const cameras = new CameraStore(dest).cameras;
  assert.equal(cameras[0].password, 'unique-camera-test-secret');
  const monitor = new CameraMonitorStore(dest);
  assert.equal(monitor.settings(undefined, cameras).screens[0].screen, 3);
  assert.equal(monitor.settings(undefined, cameras).screens[0].name, 'Прихожая');
  assert.equal(
    monitor.settings({ userId: 'viewer', role: 'viewer' }, cameras).screens[0].layout,
    'focus',
  );
  assert.equal(monitor.settings({ userId: 'other', role: 'viewer' }, cameras).screens.length, 0);
  const restarted = await new HubBackups(target.config, product).open();
  assert(restarted.recordingsPaused);
  await restarted.resume('recordings');
  assert(!restarted.recordingsPaused);
  const old = await new HubBackups(source.config, product).open();
  assert(old.maintenance);
  await old.resume('cancel');
  assert(!old.maintenance);
});

test('rejects invalid archives, paths, symlinks, size limits and disk shortages without resetting the destination', async (t) => {
  const { source, target, app, dest } = await fixture(t);
  const { file } = await source.export(password, false, 'hub.local');
  assert(!source.maintenance);
  const bytes = await readFile(file);
  await assert.rejects(target.inspect(createReadStream(file), 'incorrect-password'), BackupError);
  const broken = Buffer.from(bytes);
  broken[Math.floor(broken.length / 3)] ^= 64;
  await assert.rejects(target.inspect(Readable.from([broken]), password), BackupError);
  await assert.rejects(
    target.inspect(Readable.from([bytes]), password, bytes.length, '0'.repeat(64)),
    BackupError,
  );
  await assert.rejects(target.inspect(Readable.from([]), password, maxBytes + 1), BackupError);
  await assert.rejects(checkSpace(dest, Number.MAX_SAFE_INTEGER), BackupError);
  for (const name of [
    'app/../devices.json',
    'app/sessions.json',
    'app/recordings/clip.ts',
    'app/demo-plcs/../config.json',
    'db/database.json',
    'broker/passwords',
    'app/unknown.json',
  ])
    assert(!allowedFile(source.config, name, 1));
  assert(!allowedFile(source.config, 'app/camera-monitor.json', 1024 * 1024 + 1));
  assert(!allowedFile(source.config, 'app/tile-layout.json', tileLayoutBytes + 1));
  await symlink(join(app, 'devices.json'), join(app, 'pult.json'));
  await assert.rejects(source.export(password, true, 'localhost'), BackupError);
  assert(!source.maintenance);
  assert(new CredentialStore(dest).matches('admin', 'target-password'));
  assert.equal(await exists(join(target.root, 'incoming')), false);
});

test('restoring an older archive clears the previous layout, damaged layouts block export', async (t) => {
  const { source, target, app, dest } = await fixture(t);
  const { file } = await source.export(password, false, 'hub.local');
  new TileLayoutStore(dest).update({ order: ['fcplcn-old/power/l1'], revision: 0 });
  const preview = await target.inspect(createReadStream(file), password);
  await target.restore(preview.id, false);
  assert.deepEqual(new TileLayoutStore(dest).load(), { order: [], revision: 0 });
  await writeFile(join(app, 'tile-layout.json'), '{"version":1,"order":["unknown"],"revision":1}');
  await assert.rejects(source.export(password, false, 'localhost'), BackupError);
});

test('power loss after staging keeps the hub fenced until explicit rollback or continuation', async (t) => {
  for (const action of ['continue', 'rollback'] as const) {
    const { source, target, dest } = await fixture(t);
    const { file } = await source.export(password, false, 'hub.local');
    await target.inspect(createReadStream(file), password);
    const folder = join(target.root, 'previous', 'app');
    await mkdir(folder, { recursive: true });
    for (const name of ['credentials.json', 'scenes.json', 'devices.json'])
      await cp(join(dest, name), join(folder, name));
    await writeFile(
      join(target.root, 'state.json'),
      JSON.stringify({ phase: 'switching', enableRecordings: false }),
    );
    await rm(join(dest, 'devices.json'));
    const rebooted = await new HubBackups(target.config, product).open();
    assert(rebooted.maintenance && rebooted.recovery);
    await assert.rejects(rebooted.export(password, false, 'localhost'), BackupError);
    await rebooted.resume(action);
    assert(!rebooted.maintenance);
    assert.deepEqual(Object.keys(new LabelStore(dest).load()), [
      'fcplcn-' + (action === 'continue' ? 'source' : 'target'),
    ]);
    await target.discard();
  }
});

test('failed import restores pre-switch data and leaves the target operational', async (t) => {
  const { source, target, dest } = await fixture(t);
  const { file } = await source.export(password, false, 'hub.local');
  const preview = await target.inspect(createReadStream(file), password);
  await writeFile(join(target.root, 'incoming', 'app', 'camera-monitor.json'), '{}');
  await assert.rejects(target.restore(preview.id, false), BackupError);
  assert(!target.maintenance);
  assert.deepEqual(Object.keys(new LabelStore(dest).load()), ['fcplcn-target']);
  assert(new CredentialStore(dest).matches('admin', 'target-password'));
});

test('nightly rotation keeps seven validated archives, unrelated files and same-day copy', async (t) => {
  const { source, app } = await fixture(t);
  const folder = join(app, 'nightly');
  await mkdir(folder);
  const key = join(app, 'archive-key');
  await writeFile(key, password + '\n', { mode: 0o600 });
  await writeFile(join(folder, 'manual.zip'), 'untouched');
  const orphan = join(folder, '.nightly-' + crypto.randomUUID());
  const fresh = join(folder, '.nightly-' + crypto.randomUUID());
  await writeFile(orphan, 'partial');
  await utimes(orphan, new Date(0), new Date(0));
  await writeFile(fresh, 'active');
  const day = (n: number) => join(folder, 'FCPLCn-Hub-nightly-2026-01-0' + n + '.zip');
  for (let n = 1; n < 8; n++) await writeFile(day(n), 'old');
  let captures = 0;
  const run = () =>
    nightlyBackup(
      {
        service: source,
        offline: (task) => {
          captures++;
          return task();
        },
      },
      folder,
      key,
      'hub.local',
      new Date('2026-01-08T03:02:00Z'),
    );
  await run();
  await run();
  assert.equal(captures, 1);
  assert(!(await exists(orphan)));
  assert(await exists(fresh));
  assert(!(await exists(day(1))));
  assert(await exists(day(2)));
  assert((await readFile(day(8))).length > 100);
  assert.equal(await readFile(join(folder, 'manual.zip'), 'utf8'), 'untouched');
});
