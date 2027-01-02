/**
 * @file files.ts
 * @brief The portable state boundary. No blind recursive copies of mounts, caches or sessions.
 */
import { randomInt, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import {
  access,
  chmod,
  copyFile,
  cp,
  lstat,
  mkdir,
  open,
  readFile,
  readdir,
  rename,
  rm,
  utimes,
} from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { DatabaseSync } from 'node:sqlite';
import { DeviceVisibility } from '../../src/protocol/device-visibility.js';
import { LeakProtectionRoster } from '../../src/protocol/leak-protection-roster.js';
import type { Product } from '../../shared/types.js';
import { CameraStore } from '../cameras/store.js';
import { readMonitorFile } from '../cameras/monitor.js';
import { HubCloudStore } from '../cloud/store.js';
import type { HubConfig } from '../config.js';
import { CredentialStore } from '../credentials.js';
import { recoverReplacement } from '../durable-replace.js';
import { decodeStoredHouse } from '../house-security.js';
import { PlcMqttAccounts } from '../plc-mqtt.js';
import { PultSettingsStore, TileLayoutStore, tileLayoutBytes } from '../pult-settings.js';
import { SceneStore } from '../scenes/store.js';
import { validSchedulerStore } from '../scheduler.js';
import { LabelStore } from '../storage.js';
import { readTelegramFile } from '../telegram/store.js';
import { BackupError, maxBytes } from './archive.js';
import { databaseFiles } from './database.js';

const recoverableFiles = new Set(['devices.json', 'scenes.json', 'house-security.json']);
const common = [
  'devices.json',
  'pult.json',
  'tile-layout.json',
  'plc-visibility.json',
  'leak-protection-plcs.json',
  'cloud.json',
  'scenes.json',
  'scheduler.json',
  'house-security.json',
  'camera-monitor.json',
  'cameras.json',
  'telegram-token.key',
  'telegram.json',
  'pending-security-photos',
  'pending-telegram-alarms',
];
const demo = [
  'credentials.json',
  'meteo-history.demo.sqlite',
  'plc-mqtt.demo.passwords',
  'demo-plcs',
];
const legacy = [
  'credentials.json',
  'meteo-history.sqlite',
  'meteo-history.sqlite-wal',
  'meteo-history.sqlite-shm',
];
const MiB = 1024 ** 2;
/** @brief Resolve the filesystem roots included in hub backups. */
const roots = (config: HubConfig) => [...common, ...(config.mode === 'demo' ? demo : [])];
/** @brief Reject an unsafe or unsupported backup entry. */
const bad = () =>
  new BackupError('В копии отсутствуют обязательные данные или повреждены настройки хаба.');
/** @brief Check whether a path belongs to the backup allowlist. */
export function allowedFile(config: HubConfig, path: string, size: number) {
  if (!Number.isSafeInteger(size) || size < 0 || size > maxBytes || /[\r\n\x00\\]/.test(path))
    return false;
  if (config.mode === 'mqtt') {
    if (path.startsWith('db/') && databaseFiles.includes(path.slice(3))) return true;
    if (/^broker\/(acl|passwords|username)$/.test(path)) return size <= 4 * MiB;
  }
  if (!path.startsWith('app/')) return false;
  const name = path.slice(4);
  if (config.mode === 'demo' && name === 'meteo-history.demo.sqlite') return true;
  if (size > 16 * MiB) return false;
  if (name === 'telegram-token.key') return size === 32;
  if (name === 'tile-layout.json') return size <= tileLayoutBytes;
  if (name === 'camera-monitor.json' || name === 'house-security.json') return size <= MiB;
  if (name.endsWith('.json') || name === 'plc-mqtt.demo.passwords')
    if (roots(config).includes(name)) return true;
  return (
    /^pending-security-photos\/[0-9a-f-]{36}\.jpg$/.test(name) ||
    /^pending-telegram-alarms\/\d{16}\.json$/.test(name) ||
    (config.mode === 'demo' &&
      /^demo-plcs\/(?:[\w-]{1,104}\/(?:config|controllers)\.json|[\w-]{1,120}-(?:enrolled|unlinked))$/.test(
        name,
      ))
  );
}
/** @brief Prepare a private working directory. */
export async function dir(path: string) {
  await mkdir(path, { recursive: true, mode: 0o700 });
  if (!(await lstat(path)).isDirectory()) throw bad();
  return path;
}
/** @brief Check for a path without following an unexpected entry. */
export async function exists(file: string) {
  try {
    await lstat(file);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}
/** @brief Sync directory metadata before completing a replacement. */
export async function syncDir(path: string) {
  const parent = await open(path, 'r');
  try {
    await parent.sync();
  } finally {
    await parent.close();
  }
}
/** @brief Notify the caller when the replacement becomes visible, before directory sync. */
export async function atomic(path: string, value: string, mode = 0o600, onRenamed?: () => void) {
  const temporary = path + '.' + randomUUID();
  const file = await open(temporary, 'wx', mode);
  try {
    try {
      await file.chmod(mode);
      await file.writeFile(value);
      await file.sync();
    } finally {
      await file.close();
    }
    await rename(temporary, path);
    onRenamed?.();
    await syncDir(dirname(path));
  } finally {
    await rm(temporary, { force: true });
  }
}
/** @brief Read a JSON file from the backup workspace. */
export const json = async (file: string) => JSON.parse(await readFile(file, 'utf8'));
/** Flush file contents and directory entries before publishing a recovery milestone. */
export async function syncTree(path: string): Promise<void> {
  const info = await lstat(path);
  if (info.isDirectory()) {
    for (const name of await readdir(path)) await syncTree(join(path, name));
    await syncDir(path);
  } else {
    if (!info.isFile() || info.nlink !== 1) throw bad();
    const handle = await open(path, 'r');
    try {
      await handle.sync();
    } finally {
      await handle.close();
    }
  }
}
/** @brief Copy a validated regular file into the snapshot. */
async function copy(source: string, target: string) {
  const info = await lstat(source);
  if (!info.isFile() || info.nlink !== 1) throw bad();
  await dir(dirname(target));
  await copyFile(source, target, constants.COPYFILE_EXCL);
  await chmod(target, 0o600);
  await utimes(target, info.atime, info.mtime);
  const handle = await open(target, 'r');
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}
/** @brief Walk the selected roots and collect permitted files. */
async function collect(
  config: HubConfig,
  target: string | undefined,
  name: string,
  paths: string[],
) {
  const path = join(config.dataDir, name);
  if (recoverableFiles.has(name)) recoverReplacement(path);
  if (!(await exists(path))) return;
  const info = await lstat(path);
  if (info.isDirectory()) {
    if (
      !/^(pending-security-photos|pending-telegram-alarms|demo-plcs(?:\/[\w-]{1,104})?)$/.test(name)
    )
      throw bad();
    for (const file of await readdir(path)) {
      if (file.endsWith('.tmp')) continue;
      await collect(config, target, name + '/' + file, paths);
    }
    return;
  }
  const key = 'app/' + name;
  if (!allowedFile(config, key, info.size)) throw bad();
  if (target) await copy(path, join(target, key));
  paths.push(key);
}

/** @brief Estimate the size of the file portion of a backup. */
export async function currentFileBytes(config: HubConfig) {
  const paths: string[] = [];
  for (const name of roots(config)) await collect(config, undefined, name, paths);
  let total = 0;
  for (const path of paths) total += (await lstat(join(config.dataDir, path.slice(4)))).size;
  return total;
}

/** @brief Locate broker state associated with the local installation. */
function broker(config: HubConfig) {
  if (!config.mqttAuthDirectory || !config.mqttUsername)
    throw new BackupError('Для переноса нужен локальный каталог учётных записей MQTT.');
  return { directory: config.mqttAuthDirectory, hubUser: config.mqttUsername };
}
/** @brief Serialize backup work with broker credential changes. */
export function lockAccounts<T>(config: HubConfig, work: () => Promise<T>): Promise<T> {
  if (config.mode === 'demo') return work();
  return new PlcMqttAccounts({
    ...broker(config),
    mode: 'broker',
    brokerUrl: config.brokerUrl,
    port: config.mqttPublishedPort || 1883,
  }).withWriteLock(work);
}
/** @brief Capture current configuration and broker files. */
export async function snapshotFiles(config: HubConfig, root: string) {
  const paths: string[] = [];
  await dir(join(root, 'app'));
  for (const name of roots(config)) await collect(config, root, name, paths);
  if (config.mode === 'mqtt') {
    const { directory, hubUser } = broker(config);
    const folder = await dir(join(root, 'broker'));
    for (const name of ['acl', 'passwords']) await copy(join(directory, name), join(folder, name));
    await atomic(join(folder, 'username'), hubUser);
    paths.push('broker/acl', 'broker/passwords', 'broker/username');
  }
  return paths;
}

/** Preserve the receiving broker's own hash and match its service ACL to that login. */
async function brokerFiles(config: HubConfig, root: string) {
  const { directory, hubUser } = broker(config);
  const load = (name: string) => readFile(join(root, 'broker', name), 'utf8');
  const source = await load('username');
  if (!/^[\w-]{1,64}$/.test(source)) throw bad();
  const local = (await readFile(join(directory, 'passwords'), 'utf8'))
    .split('\n')
    .filter((row) => row.startsWith(hubUser + ':'));
  const users = new Set<string>();
  let shared = false;
  const rows = (await load('passwords'))
    .split('\n')
    .filter(Boolean)
    .map((row) => {
      const match =
        /^(# fcplcn-shared-account:)?([\w-]{1,64}):\$7\$(\d{1,6})\$[a-zA-Z0-9+/]{16}\$[a-zA-Z0-9+/]{86}==$/.exec(
          row,
        );
      if (!match || Number(match[3]) < 1 || Number(match[3]) > 200000 || users.has(match[2]))
        throw bad();
      const name = match[2];
      if (match[1]) {
        if (shared || name === source) throw bad();
        shared = true;
      }
      users.add(name);
      if (name === source) return local[0];
      if (name === hubUser) throw bad();
      return row;
    });
  const acl = await load('acl');
  if (
    local.length !== 1 ||
    !users.has(source) ||
    !acl.split('\n').includes('user ' + source) ||
    acl.includes('\0') ||
    acl
      .split('\n')
      .some(
        (line) =>
          line &&
          !line.startsWith('#') &&
          line !== 'user ' + source &&
          !/^(?:pattern|topic) (?:read|write) fcplcn\/[\w%+/-]+$/.test(line),
      )
  )
    throw bad();
  return {
    passwords: rows.join('\n') + '\n',
    acl: acl.replace(/^user [\w-]+$/m, 'user ' + hubUser),
    accounts: [...users].filter(
      (name) =>
        name !== source &&
        !rows.some((row) => row.startsWith('# fcplcn-shared-account:' + name + ':')),
    ),
  };
}
/** @brief Separate restores even when the previous hub's edits and clock are unavailable. */
function restoredRevision(highest: number, limit: number, file: string) {
  // Skip at least the first edit after the ZIP and leave room for a subsequent save.
  // A bounded random gap reduces collisions with unseen edits on the old installation.
  // Spend at most 1/256 of the remaining range per restore until only small gaps fit.
  const remaining = limit - highest - 1;
  if (remaining < 2) throw new BackupError('Исчерпан счётчик версий в ' + file);
  const gap = Math.max(2, Math.floor(remaining / 256));
  return highest + randomInt(Math.max(2, Math.floor(gap / 2)), gap + 1);
}

/** @brief Fence clients that stay connected through the cloud across a restore.
 * Change only the staged settings, once, before the recoverable switch. Keep
 * historical runs, the original ZIP and the rollback copy at their old revisions.
 */
export async function refreshEditorRevisions(incoming: string, previous: string) {
  // A replacement hub may have no local counters. Reserve the upper half of the
  // 32-bit scene range for edits even if the system clock is far in the future.
  const floor = Math.min(Math.floor(Date.now() / 1000), 0x7fff_ffff);
  for (const [file, collection] of [
    ['scenes.json', 'definitions'],
    ['cameras.json', 'cameras'],
    ['camera-monitor.json', 'screens'],
    ['pult.json', null],
  ] as const) {
    const staged = join(incoming, 'app', file);
    const saved = join(previous, 'app', file);
    const present = await exists(staged);
    if (!present && collection && collection !== 'screens') continue;
    const document = present
      ? await json(staged)
      : collection === 'screens'
        ? { version: 1, screens: [] }
        : { version: 1, revision: 0, temperatureSource: null };
    const limit = collection === 'definitions' ? 0xffff_ffff : Number.MAX_SAFE_INTEGER;
    const rows = (data: Record<string, unknown> | undefined): { revision: number }[] => {
      const entries = collection ? data?.[collection] : [data];
      return Array.isArray(entries) ? entries : [];
    };
    let highest = floor;
    if (await exists(saved)) {
      // A damaged old preference file must not prevent recovery from a valid copy.
      const old = await json(saved).catch((error) => {
        if (!(error instanceof SyntaxError)) throw error;
      });
      if (collection === 'screens' && Number.isSafeInteger(old?.revisionFloor))
        highest = Math.max(highest, old.revisionFloor);
      for (const row of rows(old))
        if (Number.isSafeInteger(row?.revision) && row.revision <= limit)
          highest = Math.max(highest, row.revision);
    }
    const restored = rows(document);
    if (!restored.length && collection !== 'screens') continue;
    if (collection === 'screens') highest = Math.max(highest, document.revisionFloor ?? 0);
    for (const row of restored) highest = Math.max(highest, row.revision);
    const revision = restoredRevision(highest, limit, file);
    // Missing monitor slots start at revisionFloor + 1 when they are recreated.
    if (collection === 'screens') document.revisionFloor = revision - 1;
    for (const row of restored) row.revision = revision;
    await atomic(staged, JSON.stringify(document) + '\n');
  }
}

/** @brief Validate restored files against the target installation. */
export async function validateFiles(config: HubConfig, product: Product, root: string) {
  const app = join(root, 'app');
  const path = (name: string) => join(app, name);
  try {
    if (!(await exists(path('scenes.json')))) throw bad();
    const scenes = new SceneStore({ directory: app, demo: config.mode === 'demo' }).definitions
      .length;
    const labels = new LabelStore(app).load();
    new PultSettingsStore(app).load();
    new TileLayoutStore(app).load();
    new DeviceVisibility(product.id, app);
    if (!new LeakProtectionRoster(product.id, app).available) throw bad();
    if (
      (await exists(path('scheduler.json'))) &&
      !validSchedulerStore(await json(path('scheduler.json')))
    )
      throw bad();
    if (await exists(path('house-security.json')))
      decodeStoredHouse(await json(path('house-security.json')));
    const cloud = new HubCloudStore(app, process.env.FCPLCN_CLOUD_ALLOW_INSECURE_LOOPBACK === '1');
    if (cloud.error) throw bad();
    const cameras = new CameraStore(app).cameras.length;
    const screens = (await exists(path('camera-monitor.json')))
      ? readMonitorFile(await json(path('camera-monitor.json'))).screens.length
      : 0;
    readTelegramFile(path('telegram.json'));
    const devices = new Set(Object.keys(labels));
    let historyFrom: string | undefined;
    let historyTo: string | undefined;
    if (config.mode === 'mqtt') {
      for (const name of (await brokerFiles(config, root)).accounts) devices.add(name);
    } else {
      if (!(await exists(path('credentials.json')))) throw bad();
      new CredentialStore(app);
      const file = path('meteo-history.demo.sqlite');
      if (await exists(file)) {
        const db = new DatabaseSync(file, { readOnly: true });
        try {
          if (db.prepare('PRAGMA quick_check').get()?.quick_check !== 'ok') throw bad();
          const hours = db
            .prepare('SELECT min(hour) AS first, max(hour) AS last FROM meteo_hourly')
            .get();
          if (typeof hours?.first === 'number' && typeof hours.last === 'number') {
            historyFrom = new Date(hours.first).toISOString();
            historyTo = new Date(hours.last).toISOString();
          }
        } finally {
          db.close();
        }
      }
      const demoDir = path('demo-plcs');
      if (await exists(demoDir))
        for (const item of await readdir(demoDir, { withFileTypes: true }))
          if (item.isDirectory()) devices.add(item.name);
    }
    return {
      plcs: devices.size,
      cameras,
      screens,
      scenes,
      cloud: Boolean(cloud.privateConfig().claim),
      historyFrom,
      historyTo,
    };
  } catch {
    throw bad();
  }
}

/** @brief Resolve the configured camera recordings directory. */
export function recordingsPath(config: HubConfig) {
  return (
    process.env.FCPLCN_HUB_RECORDINGS_STORAGE ||
    config.recordingsDir ||
    join(config.dataDir, 'recordings')
  );
}
/** @brief Check recording storage availability before restoring configuration. */
export async function recordingsReady(config: HubConfig) {
  const folder = config.recordingsDir || join(config.dataDir, 'recordings');
  try {
    if (!config.recordingsRequireMarker) await dir(folder);
    const root = await lstat(folder);
    if (!root.isDirectory()) return false;
    await access(folder, constants.W_OK | constants.R_OK | constants.X_OK);
    if (!config.recordingsRequireMarker) return true;
    const marker = await lstat(join(folder, '.fcplcn-recordings'));
    return marker.isFile() && marker.dev === root.dev;
  } catch {
    return false;
  }
}

/** Repeatable under a durable recovery marker. Restore never consumes the only staged copy. */
export async function installFiles(config: HubConfig, root: string, importing: boolean) {
  const source = join(root, 'app');
  const app = config.dataDir;
  const auth = config.mode === 'mqtt' ? await brokerFiles(config, root) : undefined;
  for (const name of roots(config)) {
    const target = join(app, name);
    if (recoverableFiles.has(name)) recoverReplacement(target);
    const from = join(source, name);
    if (await exists(from)) {
      const next = target + '.restore';
      await rm(next, { recursive: true, force: true });
      await cp(from, next, { recursive: true, preserveTimestamps: true });
      await syncTree(next);
      if ((await lstat(next)).isDirectory()) await rm(target, { recursive: true, force: true });
      await rename(next, target);
    } else await rm(target, { recursive: true, force: true });
  }
  for (const name of [
    'sessions.json',
    'cloud-ota',
    ...(config.mode === 'mqtt'
      ? legacy
      : ['meteo-history.demo.sqlite-shm', 'meteo-history.demo.sqlite-wal']),
  ])
    await rm(join(app, name), { recursive: true, force: true });
  if (importing) {
    for (const name of [
      'house-security.json',
      'cloud.json',
      'cameras.json',
      'plc-visibility.json',
    ]) {
      const path = join(app, name);
      if (!(await exists(path))) continue;
      const value = await json(path);
      if (name === 'house-security.json') {
        value.desiredArmed = null;
        value.awaitingMode = [];
      }
      if (name === 'cloud.json') delete value.pendingPair;
      if (name === 'cameras.json') value.pendingRemovals = [];
      if (name === 'plc-visibility.json')
        for (const id of Object.keys(value))
          if (['unlinked', 'cleanup-pending'].includes(value[id])) value[id] = 'cleanup-complete';
      await atomic(path, JSON.stringify(value) + '\n');
    }
  }
  await syncDir(app);
  if (auth) {
    const { directory } = broker(config);
    await atomic(join(directory, 'acl'), auth.acl, 0o640);
    await atomic(join(directory, 'passwords'), auth.passwords, 0o640);
    if (process.env.FCPLCN_HUB_BROKER_RESET === '1') {
      const file = join(directory, '.hub-reset');
      await atomic(file, randomUUID(), 0o640);
      for (let i = 0; i < 100; i++) {
        if (!(await exists(file))) return;
        await delay(200);
      }
      throw new BackupError('Брокер MQTT не подтвердил сброс прежних соединений.', 503);
    }
  }
}
