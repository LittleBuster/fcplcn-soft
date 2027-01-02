/** @file Portable backup contract, including failures before and after the journaled cutover. */
import assert from 'node:assert/strict';
import { createReadStream, existsSync } from 'node:fs';
import {
  cp,
  mkdtemp,
  mkdir,
  open,
  readFile,
  rm,
  symlink,
  utimes,
  writeFile,
  type FileHandle,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { test, type TestContext } from 'node:test';
import { BlobReader, ZipReader } from '@zip.js/zip.js';
import { openAsBlob } from 'node:fs';
import { HubBackups } from '../server/backup/service.js';
import { nightlyBackup } from '../server/backup/nightly.js';
import { BackupError, checkSpace, maxBytes } from '../server/backup/archive.js';
import { allowedFile, exists, json, refreshEditorRevisions } from '../server/backup/files.js';
import { loadConfig } from '../server/config.js';
import { CredentialStore } from '../server/credentials.js';
import { CameraMonitorStore } from '../server/cameras/monitor.js';
import { CameraService } from '../server/cameras/service.js';
import { CameraStore } from '../server/cameras/store.js';
import { checkRevision } from '../server/scenes/definition.js';
import { SceneStore } from '../server/scenes/store.js';
import { LabelStore } from '../server/storage.js';
import {
  PultSettings,
  PultSettingsStore,
  TileLayoutStore,
  tileLayoutBytes,
} from '../server/pult-settings.js';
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

test('restore fences open editors and supersedes cached dashboard sensors, including an unset source', async (t) => {
  const { source, target, app, dest } = await fixture(t);
  const scenes = new SceneStore({ directory: dest });
  scenes.saveDefinitions(scenes.definitions.map((scene) => ({ ...scene, revision: 2 })));
  const camera = new CameraStore(app).cameras[0];
  new CameraStore(dest).save([{ ...camera, revision: 5 }]);
  const sensor = {
    deviceId: 'fcplcn-living',
    itemId: 'air',
    deviceName: 'Гостиная',
    itemName: 'Воздух',
  };
  new PultSettingsStore(dest).save({ revision: 5, temperatureSource: sensor }, () => {});

  const { file } = await source.export(password, false, 'hub.local');
  for (let attempt = 0; attempt < 2; attempt++) {
    const previous = new PultSettingsStore(dest).load().revision;
    const preview = await target.inspect(createReadStream(file), password);
    await target.restore(preview.id, false);
    const restored = new SceneStore({ directory: dest }).definitions[0];
    assert.ok(restored.revision > 2);
    assert.throws(() => checkRevision(restored, 2), /Сценарий изменился/);
    checkRevision(restored, restored.revision);
    const cameras = new CameraStore(dest).cameras;
    assert.ok(cameras[0].revision > 5);
    const monitor = new CameraMonitorStore(dest);
    assert.throws(
      () =>
        monitor.settings(undefined, cameras, {
          screen: 3,
          layout: '4',
          cameras: [cameraId],
          baseRevision: 1,
        }),
      /Раскладка изменилась/,
    );
    const settings = new PultSettingsStore(dest).load();
    assert.ok(settings.revision > previous);
    assert.equal(settings.temperatureSource, null);
    assert.throws(
      () => new PultSettings(dest).update({ baseRevision: previous, temperatureSource: null }, []),
      /уже изменены/,
    );
    assert.equal(
      new PultSettingsStore(join(target.root, 'previous', 'app')).load().revision,
      previous,
    );
  }
  assert.equal(new CameraStore(app).cameras[0].revision, 1);
  new PultSettingsStore(app).save({ revision: 1, temperatureSource: sensor }, () => {});
  const configured = await source.export(password, false, 'hub.local');
  const previous = new PultSettingsStore(dest).load().revision;
  const preview = await target.inspect(createReadStream(configured.file), password);
  await target.restore(preview.id, false);
  const settings = new PultSettingsStore(dest).load();
  assert.ok(settings.revision > previous);
  assert.deepEqual(settings.temperatureSource, sensor);
});

test('a replacement hub with an earlier clock rejects the first edits after the ZIP', async (t) => {
  const { source, target, app, dest } = await fixture(t);
  // An earlier restore on the source used a clock one hour ahead of this hub.
  t.mock.method(Date, 'now', () => 1_800_000_000_000);
  const revision = 1_800_003_600;
  const scenes = new SceneStore({ directory: app });
  scenes.saveDefinitions(scenes.definitions.map((scene) => ({ ...scene, revision })));
  const cameras = new CameraStore(app);
  cameras.save([{ ...cameras.cameras[0], revision }]);
  const file = join(app, 'camera-monitor.json');
  const monitor = await json(file);
  for (const screen of monitor.screens) screen.revision = revision;
  await writeFile(file, JSON.stringify(monitor));
  new PultSettingsStore(app).save({ revision, temperatureSource: null }, () => {});

  const archive = await source.export(password, false, 'hub.local');
  const preview = await target.inspect(createReadStream(archive.file), password);
  await target.restore(preview.id, true);
  // The old hub had one further edit before migration. Its cloud tabs remain open.
  const baseRevision = revision + 1;
  const service = new CameraService(dest, true);
  t.after(() => service.close());
  await assert.rejects(service.dispatch({ kind: 'remove', id: cameraId }, { baseRevision }, {}), {
    statusCode: 409,
  });
  assert.ok(new CameraStore(dest).cameras[0].revision > baseRevision);
  for (const scene of new SceneStore({ directory: dest }).definitions) {
    assert.throws(() => checkRevision(scene, baseRevision), { statusCode: 409 });
    checkRevision(scene, scene.revision);
  }
  const screens = new CameraMonitorStore(dest);
  assert.throws(
    () => screens.settings(undefined, [], { screen: 3, layout: '4', cameras: [], baseRevision }),
    { statusCode: 409 },
  );
  assert.ok(new PultSettingsStore(dest).load().revision > baseRevision);
});

test('recreating a missing monitor screen after repeated restores rejects old editor revisions', async (t) => {
  t.mock.method(Date, 'now', () => 1_800_000_000_000);
  const root = await mkdtemp(join(tmpdir(), 'fcplcn-monitor-restore-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const viewer = { userId: 'viewer', role: 'viewer' } as const;
  const patch = { screen: 2, layout: '4', cameras: [], name: 'Крыльцо', baseRevision: 0 };
  let previous = join(root, 'original');
  const original = new CameraMonitorStore(join(previous, 'app'));
  const old = original.settings(viewer, [], patch).screens[0];
  assert.equal(old.revision, 1);

  // The ZIP predates this screen. The first restore removes it and the second
  // must retain the revision boundary even when there are no screens left.
  const restore = async (anotherScreen = false) => {
    const incoming = await mkdtemp(join(root, 'incoming-'));
    const app = join(incoming, 'app');
    await mkdir(app);
    if (anotherScreen) new CameraMonitorStore(app).settings(undefined, [], { ...patch, screen: 1 });
    await refreshEditorRevisions(incoming, previous);
    previous = incoming;
    return new CameraMonitorStore(app);
  };
  const recreate = (store: CameraMonitorStore) => {
    assert.deepEqual(store.settings(viewer, []).screens, []);
    return store.settings(viewer, [], { ...patch, name: 'Гараж' }).screens[0];
  };
  const stale = (store: CameraMonitorStore, baseRevision: number) =>
    assert.throws(() => store.settings(viewer, [], { ...patch, layout: '9', baseRevision }), {
      statusCode: 409,
    });
  await restore();
  const restored = await restore();
  const saved = recreate(restored);
  stale(restored, old.revision);
  assert.deepEqual(restored.settings(viewer, []).screens, [saved]);
  const edited = restored.settings(viewer, [], { ...patch, baseRevision: saved.revision })
    .screens[0];
  await restore();
  const empty = await restore();
  const recreated = recreate(empty);
  stale(empty, saved.revision);
  stale(empty, edited.revision);
  assert.ok(recreated.revision > edited.revision);

  // An unrelated local edit must preserve the boundary for cloud viewers.
  const partial = await restore(true);
  const local = partial.settings(undefined, []).screens[0];
  partial.settings(undefined, [], { ...patch, screen: 1, baseRevision: local.revision });
  const again = new CameraMonitorStore(join(previous, 'app'));
  const latest = recreate(again);
  stale(again, recreated.revision);
  assert.ok(latest.revision > recreated.revision);
  assert.deepEqual(new CameraMonitorStore(join(previous, 'app')).settings(viewer, []).screens, [
    latest,
  ]);
});

test('a restore near either revision limit skips the next edit and reserves one new save', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'fcplcn-restore-revisions-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const previous = join(root, 'previous');
  const incoming = join(root, 'incoming');
  const app = join(incoming, 'app');
  const scenes = new SceneStore({ directory: app });
  const limit = 0xffff_ffff;
  scenes.saveDefinitions(scenes.definitions.map((scene) => ({ ...scene, revision: limit - 3 })));
  // The maximum can also come from the destination, even when the ZIP omits pult.json.
  await mkdir(join(previous, 'app'), { recursive: true });
  const max = Number.MAX_SAFE_INTEGER;
  new PultSettingsStore(join(previous, 'app')).save(
    { revision: max - 3, temperatureSource: null },
    () => {},
  );
  await refreshEditorRevisions(incoming, previous);
  const scene = new SceneStore({ directory: app }).definitions[0];
  assert.equal(scene.revision, limit - 1);
  checkRevision(scene, scene.revision);
  const pult = new PultSettings(app);
  assert.equal(pult.snapshot().revision, max - 1);
  assert.equal(pult.update({ baseRevision: max - 1, temperatureSource: null }, []).revision, max);
  await assert.rejects(refreshEditorRevisions(incoming, previous), /Исчерпан счётчик версий/);
});

test('exhausted scene revisions stop a restore before switching or changing the destination', async (t) => {
  const { source, target, app, dest } = await fixture(t);
  const scenes = new SceneStore({ directory: app });
  scenes.saveDefinitions(scenes.definitions.map((scene) => ({ ...scene, revision: 0xffff_ffff })));
  const { file } = await source.export(password, false, 'hub.local');
  const preview = await target.inspect(createReadStream(file), password);
  await assert.rejects(target.restore(preview.id, false), /Исчерпан счётчик версий/);
  assert.equal(target.maintenance, false);
  assert.equal(new SceneStore({ directory: dest }).definitions[0].revision, 1);
  assert.deepEqual(Object.keys(new LabelStore(dest).load()), ['fcplcn-target']);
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

/** @brief Fail only the first directory sync after publishing the specified marker. */
async function failMarkerSync(t: TestContext, target: HubBackups, phase: string) {
  const marker = join(target.root, 'state.json');
  const directory = await open(target.root, 'r');
  const prototype = Object.getPrototypeOf(directory) as FileHandle;
  await directory.close();
  const sync = prototype.sync;
  const failure = t.mock.method(prototype, 'sync', async function (this: FileHandle) {
    if (
      (await this.stat()).isDirectory() &&
      existsSync(marker) &&
      (await json(marker)).phase === phase
    ) {
      failure.mock.restore();
      throw Object.assign(new Error('Directory sync failed after rename'), { code: 'EIO' });
    }
    await sync.call(this);
  });
}

test('recording permission follows the selected storage even if the restore reply is lost', async (t) => {
  const { source, target, dest } = await fixture(t);
  const { file } = await source.export(password, false, 'hub.local');
  const other = { ...target.config, recordingsDir: join(dest, 'replacement') };
  await mkdir(other.recordingsDir);
  const restoring = await new HubBackups(other, product).open();
  const preview = await restoring.inspect(createReadStream(file), password);
  await restoring.restore(preview.id, true);
  assert.equal((await new HubBackups(other, product).open()).recordingsPaused, false);
  const original = await new HubBackups(target.config, product).open();
  assert.equal(original.recordingsPaused, true);
  await original.resume('recordings');
  assert.equal((await new HubBackups(target.config, product).open()).recordingsPaused, false);
  assert.equal((await new HubBackups(other, product).open()).recordingsPaused, true);
});

test('a sync error after publishing the switching marker keeps the live hub in recovery', async (t) => {
  const { source, target, dest } = await fixture(t);
  const { file } = await source.export(password, false, 'hub.local');
  const preview = await target.inspect(createReadStream(file), password);
  const marker = join(target.root, 'state.json');
  await failMarkerSync(t, target, 'switching');
  await assert.rejects(target.restore(preview.id, true), { code: 'EIO' });

  assert.equal((await json(marker)).phase, 'switching');
  assert(target.maintenance && target.recovery);
  assert(await exists(join(target.root, 'incoming', 'app', 'scenes.json')));
  assert.deepEqual(Object.keys(new LabelStore(dest).load()), ['fcplcn-target']);
  // Continue under another mount. The pending recording consent belongs to
  // the original storage, even if the replacement directory is fully usable.
  const replacement = { ...target.config, recordingsDir: join(dest, 'replacement') };
  await mkdir(replacement.recordingsDir);
  const rebooted = await new HubBackups(replacement, product).open();
  assert(rebooted.recovery);
  await rebooted.resume('continue');
  assert(!rebooted.maintenance);
  assert(rebooted.recordingsPaused);
  assert.deepEqual(Object.keys(new LabelStore(dest).load()), ['fcplcn-source']);
});

test('a failed committed marker sync rolls back recording consent and restore time', async (t) => {
  for (const recordingsPaused of [true, false]) {
    const { source, target, dest } = await fixture(t);
    const { file } = await source.export(password, false, 'hub.local');
    const marker = join(target.root, 'state.json');
    const previous = { phase: 'active', restoredAt: '2026-01-02T03:04:05.000Z', recordingsPaused };
    await writeFile(marker, JSON.stringify(previous));
    const hub = await new HubBackups(target.config, product).open();
    const before = await hub.status();
    const preview = await hub.inspect(createReadStream(file), password);
    await failMarkerSync(t, hub, 'committed');
    await assert.rejects(hub.restore(preview.id, recordingsPaused), { code: 'EIO' });

    assert.deepEqual(Object.keys(new LabelStore(dest).load()), ['fcplcn-target']);
    assert.deepEqual(await hub.status(), before);
    assert.deepEqual(await json(marker), previous);
    const rebooted = await new HubBackups(hub.config, product).open();
    assert.deepEqual(await rebooted.status(), before);
  }
});

test('a failed active marker sync does not undo a committed restore or block transfer', async (t) => {
  const { source, target, dest } = await fixture(t);
  const { file } = await source.export(password, false, 'hub.local');
  const preview = await target.inspect(createReadStream(file), password);
  await failMarkerSync(t, target, 'active');
  await target.restore(preview.id, false);
  assert.equal(target.maintenance, false);
  assert.match((await target.status()).error ?? '', /Хаб восстановлен/);
  assert.deepEqual(Object.keys(new LabelStore(dest).load()), ['fcplcn-source']);
  await target.export(password, true, 'hub.local');
  assert(target.transfer);
  assert.equal((await target.status()).error, undefined);
  await target.resume('cancel');
  assert.equal((await new HubBackups(target.config, product).open()).maintenance, false);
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
