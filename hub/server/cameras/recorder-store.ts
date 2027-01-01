/**
 * @file recorder-store.ts
 * @brief Durable video fragments, time index and disk retention for a dedicated archive root.
 */
import { randomUUID } from 'node:crypto';
import { constants, type Dirent } from 'node:fs';
import {
  access,
  lstat,
  mkdir,
  open,
  opendir,
  rename,
  rmdir,
  statfs,
  unlink,
  type FileHandle,
} from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, sep } from 'node:path';
import {
  cameraArchiveFolder,
  cameraIdPattern,
  MAX_CAMERA_ARCHIVE_DOWNLOAD_BYTES,
  MAX_CAMERA_RECORDING_SEGMENT_SECONDS,
  MAX_CAMERA_RETENTION_DAYS,
} from '../../shared/cameras.js';
import { CameraError, type StoredCamera } from './config.js';

const cameraDirectory = new RegExp(`^${cameraIdPattern}$`);
const dayDirectory = /^\d{4}-\d{2}-\d{2}$/;
const clipName = /^(\d{1,14})_(\d{1,14})_([a-f0-9]{32})\.ts$/;
const dayMs = 86_400_000;
const mebibyte = 1024n * 1024n;
const maxClipMs = MAX_CAMERA_RECORDING_SEGMENT_SECONDS * 1000;
const maxEntries = 50_000;
const pressureBatch = 512;
const pendingDirectory = /^\.recording-[a-f0-9]{32}$/;
const pendingClip = /^clip-\d{8}\.ts$/;
const retentionFile = new RegExp(`^\\.retention(?:-${cameraIdPattern}\\.tmp)?$`);
const orphanMs = 10 * 60_000;
const archiveMarker = '.fcplcn-recordings';

export interface ArchiveClip {
  path: string;
  session: string;
  startAt: number;
  endAt: number;
}

interface ArchiveLocation {
  path: string;
  cameraId: string;
}

interface ArchiveDirectory {
  path: string;
  folder: string;
  device: number;
  cameraId?: string;
}

type DiskSpace = (path: string) => Promise<{ available: bigint; capacity: bigint }>;

/** @brief Query available space on the recording volume. */
async function diskSpace(path: string) {
  const stat = await statfs(path, { bigint: true });
  return { available: stat.bavail * stat.bsize, capacity: stat.blocks * stat.bsize };
}

/** @brief Resolve the calendar day associated with a clip. */
const dayOf = (time: number) => new Date(time).toISOString().slice(0, 10);

/** @brief Recognize a missing recording entry. */
function missing(error: unknown) {
  return (error as NodeJS.ErrnoException).code === 'ENOENT';
}

/** @brief Allow cleanup to tolerate files already removed. */
function ignoreMissing(error: unknown): void {
  if (!missing(error)) throw error;
}

/** Validate every archive-owned pathname component before creating or listing children. */
async function directory(path: string, create = false, recursive = false): Promise<boolean> {
  if (create) {
    try {
      await mkdir(path, { recursive, mode: 0o700 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
  }
  try {
    if ((await lstat(path)).isDirectory()) return true;
    if (!create) return false;
    throw new CameraError('Выбранная папка архива недоступна', 503);
  } catch (error) {
    if (missing(error) && !create) return false;
    throw error;
  }
}

/** @brief List a recording directory while handling absent paths. */
async function* entries(path: string) {
  if (!(await directory(path))) return;
  let handle;
  try {
    handle = await opendir(path);
  } catch (error) {
    if (missing(error)) return;
    throw error;
  }
  for await (const entry of handle) yield entry;
}

/** @brief Decode the timestamp and identity of a stored clip. */
function parseClip(path: string, entry: Dirent): ArchiveClip | undefined {
  const match = entry.isFile() && clipName.exec(entry.name);
  if (!match) return;
  const startAt = Number(match[1]);
  const endAt = Number(match[2]);
  if (!(startAt < endAt) || endAt - startAt > maxClipMs) return;
  return { path: join(path, entry.name), startAt, endAt, session: match[3] };
}

/** @brief Manage recording retention and leases on archived video fragments. */
export class CameraArchiveStorage {
  private readonly pins = new Map<string, number>();
  private readonly writing = new Set<string>();

  /** @brief Set the archive root, disk space provider and volume marker policy. */
  constructor(
    readonly root: string,
    private readonly space: DiskSpace = diskSpace,
    private readonly requireMarker = false,
  ) {}

  /** Walk only valid folder names. Never descend into a camera's clips or temporary files. */
  private async *archiveTree(parent = '', device?: number): AsyncGenerator<ArchiveDirectory> {
    if (device === undefined) {
      await this.verifyRoot();
      const root = await lstat(this.root).catch(ignoreMissing);
      if (!root?.isDirectory()) return;
      device = root.dev;
    }
    for await (const entry of entries(join(this.root, parent))) {
      if (!entry.isDirectory()) continue;
      const folder = parent ? `${parent}/${entry.name}` : entry.name;
      const cameraId = parent && cameraDirectory.test(entry.name) ? entry.name : undefined;
      if (!cameraId && !cameraArchiveFolder(folder)) continue;
      const path = join(this.root, folder);
      if (!(await this.sameDisk(path, device))) continue;
      yield { path, folder, device, cameraId };
      if (!cameraId) yield* this.archiveTree(folder, device);
    }
  }

  /** @brief Resolve managed recording folders for this volume. */
  async folders(): Promise<string[]> {
    const folders: string[] = [];
    for await (const entry of this.archiveTree()) {
      if (!entry.cameraId) folders.push(entry.folder);
      // The picker is bounded independently of playback, retention and deletion.
      if (folders.length >= 256) break;
    }
    return folders.sort((a, b) => a.localeCompare(b, 'ru'));
  }

  /** @brief Verify a managed directory before creating or reusing it. */
  async ensureFolder(folder: string): Promise<void> {
    if (!cameraArchiveFolder(folder)) throw new CameraError('Некорректная папка записи');
    try {
      await this.verifyRoot();
      await directory(this.root, !this.requireMarker, true);
      const { dev } = await lstat(this.root);
      let path = this.root;
      for (const part of folder.split('/')) {
        path = join(path, part);
        // Recursive mkdir would follow a symbolic link before we can check it.
        await directory(path, true);
        if (!(await this.sameDisk(path, dev)))
          throw new CameraError('Выберите папку на диске архива', 503);
      }
      await access(path, constants.R_OK | constants.W_OK | constants.X_OK);
    } catch (error) {
      if (error instanceof CameraError) throw error;
      if ((error as NodeJS.ErrnoException).code === 'ENOSPC')
        throw new CameraError('Место для записей закончилось', 503);
      throw new CameraError('Не удалось открыть папку архива для записи', 503);
    }
  }

  /** @brief Prepare a camera-specific recording directory. */
  async createCameraDirectory(camera: StoredCamera): Promise<string> {
    const { recording, id } = camera;
    if (!cameraDirectory.test(id) || !recording) throw new CameraError('Некорректная папка записи');
    await this.ensureFolder(recording.folder);
    const path = join(this.root, recording.folder, id);
    await directory(path, true);
    if (!(await this.sameDisk(path))) throw new CameraError('Папка архива недоступна', 503);
    await this.updateRetention(path, recording.retentionDays);
    return path;
  }

  /** @brief Publish a completed clip for archive readers. */
  async publish(workingFile: string, cameraPath: string, clip: Omit<ArchiveClip, 'path'>) {
    await this.verifyDirectory(dirname(workingFile));
    if (
      !Number.isSafeInteger(clip.startAt) ||
      !Number.isSafeInteger(clip.endAt) ||
      clip.startAt < 0 ||
      clip.endAt >= 1e14 ||
      clip.startAt >= clip.endAt ||
      clip.endAt - clip.startAt > maxClipMs ||
      !/^[a-f0-9]{32}$/.test(clip.session)
    )
      throw new CameraError('Некорректные границы фрагмента записи', 424);
    const day = join(cameraPath, dayOf(clip.startAt));
    await directory(day, true);
    if (!(await this.sameDisk(day))) throw new CameraError('Папка архива недоступна', 503);
    const handle = await open(
      workingFile,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    try {
      const stat = await handle.stat();
      if (!stat.isFile() || stat.size < 188 || stat.size > MAX_CAMERA_ARCHIVE_DOWNLOAD_BYTES)
        throw new CameraError('Камера вернула недопустимый размер фрагмента записи', 424);
      await handle.sync();
    } finally {
      await handle.close();
    }
    const target = join(day, `${clip.startAt}_${clip.endAt}_${clip.session}.ts`);
    await rename(workingFile, target);
    // The closed fragment and its time index share one atomic rename.
    await this.syncDirectory(day);
    await this.syncDirectory(cameraPath);
  }

  /** @brief Mark a camera fragment as actively recording. */
  async beginWriting(path: string, session: string): Promise<string> {
    await this.verifyDirectory(path);
    const destination = join(path, `.recording-${session}`);
    this.writing.add(destination);
    try {
      await mkdir(destination, { mode: 0o700 });
      return destination;
    } catch (error) {
      this.writing.delete(destination);
      throw error;
    }
  }

  /** @brief Release the active writer reservation. */
  async finishWriting(path: string): Promise<void> {
    try {
      await this.verifyDirectory(path);
      await this.deletePending(path);
    } finally {
      this.writing.delete(path);
    }
  }

  /** Remove managed recordings wherever this camera has previously written them. */
  async removeCamera(cameraId: string): Promise<void> {
    if (!cameraDirectory.test(cameraId)) throw new CameraError('Некорректный идентификатор камеры');
    for await (const entry of this.archiveTree()) {
      if (entry.cameraId !== cameraId) continue;
      await this.removeCameraDirectory(entry.path, entry.device);
      await this.syncDirectory(dirname(entry.path)).catch(ignoreMissing);
    }
  }

  /** @brief Remove managed data for one camera without crossing storage roots. */
  private async removeCameraDirectory(path: string, device: number): Promise<void> {
    for await (const entry of entries(path)) {
      const child = join(path, entry.name);
      if (entry.isFile() && retentionFile.test(entry.name)) {
        await unlink(child).catch(ignoreMissing);
        continue;
      }
      const day = dayDirectory.test(entry.name);
      if (!entry.isDirectory() || (!day && !pendingDirectory.test(entry.name))) continue;
      if (!(await this.sameDisk(child, device))) continue;
      if (this.writing.has(child)) throw new CameraError('Архив камеры ещё используется', 409);
      await this.deleteManagedFiles(child, day ? clipName : pendingClip);
      await this.removeOrSyncDirectory(child);
    }
    await this.removeOrSyncDirectory(path);
  }

  /** @brief List eligible archive fragments for the requested interval. */
  async clips(cameraId: string, from: number, to: number): Promise<ArchiveClip[]> {
    if (!cameraDirectory.test(cameraId)) return [];
    const clips: ArchiveClip[] = [];
    const first = dayOf(Math.max(0, from - maxClipMs));
    const last = dayOf(to);
    for await (const location of this.archiveTree()) {
      if (location.cameraId !== cameraId) continue;
      const { path } = location;
      for await (const entry of entries(path)) {
        if (
          !entry.isDirectory() ||
          !dayDirectory.test(entry.name) ||
          entry.name < first ||
          entry.name > last
        )
          continue;
        for await (const clip of this.dayClips(join(path, entry.name))) {
          if (clip.startAt < to && clip.endAt > from) clips.push(clip);
          if (clips.length >= maxEntries) break;
        }
        if (clips.length >= maxEntries) break;
      }
      if (clips.length >= maxEntries) break;
    }
    return clips.sort((a, b) => a.startAt - b.startAt || a.endAt - b.endAt);
  }

  /** @brief Hold selected clips against concurrent retention cleanup. */
  async acquire(
    clip: ArchiveClip,
  ): Promise<{ handle: FileHandle; size: number; close: () => Promise<void> }> {
    await this.verifyDirectory(dirname(clip.path));
    this.pins.set(clip.path, (this.pins.get(clip.path) ?? 0) + 1);
    const release = () => {
      const count = this.pins.get(clip.path) ?? 1;
      if (count === 1) this.pins.delete(clip.path);
      else this.pins.set(clip.path, count - 1);
    };
    let handle;
    let size: number;
    try {
      handle = await open(
        clip.path,
        constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
      );
      const stat = await handle.stat();
      if (!stat.isFile() || stat.size < 188 || stat.size > MAX_CAMERA_ARCHIVE_DOWNLOAD_BYTES)
        throw new CameraError('Фрагмент архива недоступен', 404);
      size = stat.size;
    } catch (error) {
      release();
      await handle?.close().catch(() => {});
      if (missing(error)) throw new CameraError('Фрагмент архива недоступен', 404);
      throw error;
    }
    const opened = handle;
    let closing: Promise<void> | undefined;
    return {
      handle: opened,
      size,
      close: () => (closing ??= opened.close().finally(release)),
    };
  }

  /** @brief Reserve recording capacity while accounting for other writers. */
  async reserveAvailable(): Promise<boolean> {
    await this.verifyRoot();
    const { available, capacity } = await this.space(this.root);
    const percentage = capacity / 20n;
    const reserve =
      percentage < 128n * mebibyte
        ? 128n * mebibyte
        : percentage > 5120n * mebibyte
          ? 5120n * mebibyte
          : percentage;
    return available >= reserve;
  }

  /** @brief Expire old clips subject to current playback leases. */
  async prune(cameras: ReadonlyMap<string, StoredCamera>, expired = true): Promise<void> {
    await this.verifyRoot();
    const locations = await this.locations();
    const now = Date.now();
    if (expired) {
      for (const { path, cameraId } of locations) {
        await this.prunePending(path, now);
        const setting = cameras.get(cameraId)?.recording?.retentionDays;
        if (setting) await this.updateRetention(path, setting);
        const days = setting ?? (await this.readRetention(path));
        if (days === undefined) continue;
        const cutoff = now - days * dayMs;
        const boundary = dayOf(cutoff);
        for await (const entry of entries(path)) {
          if (!entry.isDirectory() || !dayDirectory.test(entry.name) || entry.name > boundary)
            continue;
          const day = join(path, entry.name);
          for await (const clip of this.dayClips(day)) {
            if (clip.endAt <= cutoff) await this.deleteClip(clip);
          }
          await rmdir(day).catch(() => {}); // Unknown files and pinned fragments keep their directory.
        }
      }
    }
    if (!locations.length || (await this.reserveAvailable())) return;

    // Directory dates allow global oldest-first cleanup without indexing the whole disk in RAM.
    const days: { name: string; path: string }[] = [];
    for (const location of locations) {
      for await (const entry of entries(location.path)) {
        if (entry.isDirectory() && dayDirectory.test(entry.name))
          days.push({ name: entry.name, path: join(location.path, entry.name) });
        if (days.length >= maxEntries) break;
      }
      if (days.length >= maxEntries) break;
    }
    days.sort((a, b) => a.name.localeCompare(b.name));
    for (let index = 0; index < days.length;) {
      const date = days[index].name;
      const paths: string[] = [];
      do {
        paths.push(days[index].path);
      } while (++index < days.length && days[index].name === date);
      while (true) {
        const clips: ArchiveClip[] = [];
        for (const path of paths) {
          for await (const clip of this.dayClips(path)) {
            if (this.pins.has(clip.path)) continue;
            clips.push(clip);
            if (clips.length >= pressureBatch * 2) {
              clips.sort((a, b) => a.startAt - b.startAt);
              clips.length = pressureBatch;
            }
          }
        }
        if (!clips.length) break;
        clips.sort((a, b) => a.startAt - b.startAt);
        for (const clip of clips) {
          if ((await this.deleteClip(clip)) && (await this.reserveAvailable())) return;
        }
        if (clips.length < pressureBatch) break;
      }
    }
  }

  /** @brief Enumerate valid managed recording locations. */
  private async locations(): Promise<ArchiveLocation[]> {
    const result: ArchiveLocation[] = [];
    for await (const { path, cameraId } of this.archiveTree()) {
      if (cameraId) result.push({ path, cameraId });
      if (result.length >= 2048) break;
    }
    return result;
  }

  /** @brief Read the ordered fragments for one recording day. */
  private async *dayClips(path: string) {
    if (!(await this.sameDisk(path))) return;
    let seen = 0;
    for await (const entry of entries(path)) {
      const clip = parseClip(path, entry);
      if (clip) yield clip;
      if (++seen >= maxEntries) break;
    }
  }

  /** @brief Verify that a path remains on the intended recording volume. */
  private async sameDisk(path: string, expected?: number): Promise<boolean> {
    try {
      const stat = await lstat(path);
      return stat.isDirectory() && stat.dev === (expected ?? (await lstat(this.root)).dev);
    } catch (error) {
      if (missing(error)) return false;
      throw error;
    }
  }

  /** Recheck long-lived paths if an archive folder was replaced during recording or playback. */
  private async verifyDirectory(path: string): Promise<void> {
    await this.verifyRoot();
    const root = await lstat(this.root).catch(ignoreMissing);
    const local = relative(this.root, path);
    if (!root?.isDirectory() || !local || isAbsolute(local))
      throw new CameraError('Папка архива недоступна', 503);
    let current = this.root;
    for (const part of local.split(sep)) {
      current = join(current, part);
      if (part === '..' || !(await this.sameDisk(current, root.dev)))
        throw new CameraError('Папка архива недоступна', 503);
    }
  }

  /** @brief Check the storage root and required volume marker. */
  private async verifyRoot(): Promise<void> {
    if (!this.requireMarker) return;
    const root = await lstat(this.root).catch(ignoreMissing);
    const marker =
      root?.isDirectory() && (await lstat(join(this.root, archiveMarker)).catch(ignoreMissing));
    if (!marker || !marker.isFile() || marker.dev !== root?.dev)
      throw new CameraError(
        'Внешний диск архива не подключён или отсутствует .fcplcn-recordings',
        503,
      );
  }

  /** @brief Identify unfinished files eligible for cleanup. */
  private async prunePending(path: string, now: number): Promise<void> {
    for await (const entry of entries(path)) {
      const target = join(path, entry.name);
      if (entry.isFile() && entry.name.endsWith('.tmp') && retentionFile.test(entry.name)) {
        const stat = await lstat(target).catch(ignoreMissing);
        if (stat?.isFile() && now - stat.mtimeMs >= orphanMs)
          await unlink(target).catch(ignoreMissing);
        continue;
      }
      if (!entry.isDirectory() || !pendingDirectory.test(entry.name)) continue;
      if (this.writing.has(target) || !(await this.sameDisk(target))) continue;
      try {
        if (now - (await lstat(target)).mtimeMs >= orphanMs) await this.deletePending(target);
      } catch (error) {
        if (!missing(error)) throw error;
      }
    }
  }

  /** @brief Remove an abandoned recording fragment. */
  private async deletePending(path: string): Promise<void> {
    await this.deleteManagedFiles(path, pendingClip);
    await rmdir(path).catch(() => {});
  }

  /** @brief Delete only recognized recorder-managed files. */
  private async deleteManagedFiles(path: string, pattern: RegExp): Promise<void> {
    for await (const entry of entries(path)) {
      if (!entry.isFile() || !pattern.test(entry.name)) continue;
      const file = join(path, entry.name);
      if (this.pins.has(file)) throw new CameraError('Архив камеры ещё используется', 409);
      await unlink(file).catch(ignoreMissing);
    }
  }

  /** @brief Remove an empty directory or sync its contents. */
  private async removeOrSyncDirectory(path: string): Promise<void> {
    try {
      await rmdir(path);
    } catch (error) {
      if (missing(error)) return;
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'ENOTEMPTY' && code !== 'EEXIST') throw error;
      await this.syncDirectory(path).catch(ignoreMissing);
    }
  }

  /** @brief Flush recording directory changes to the volume. */
  private async syncDirectory(path: string): Promise<void> {
    const handle = await open(
      path,
      constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
    );
    try {
      await handle.sync();
    } catch (error) {
      if (!['EINVAL', 'ENOTSUP'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
    } finally {
      await handle.close();
    }
  }

  /** @brief Remove one eligible clip from storage. */
  private async deleteClip(clip: ArchiveClip): Promise<boolean> {
    if (this.pins.has(clip.path)) return false;
    try {
      await unlink(clip.path);
      return true;
    } catch (error) {
      if (!missing(error)) throw error;
      return false;
    }
  }

  /** @brief Read the persisted camera retention policy. */
  private async readRetention(path: string): Promise<number | undefined> {
    let file;
    try {
      file = await open(
        join(path, '.retention'),
        constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
      );
      const { size } = await file.stat();
      if (size < 1 || size > 5) return;
      const value = Number(await file.readFile('utf8'));
      if (Number.isInteger(value) && value >= 1 && value <= MAX_CAMERA_RETENTION_DAYS) return value;
    } catch (error) {
      if (!missing(error)) throw error;
    } finally {
      await file?.close();
    }
  }

  /** @brief Save the new retention period for future cleanup. */
  private async updateRetention(path: string, retentionDays: number): Promise<void> {
    if ((await this.readRetention(path)) === retentionDays) return;
    const temporary = join(path, `.retention-${randomUUID()}.tmp`);
    const file = await open(temporary, 'wx', 0o600);
    try {
      await file.writeFile(String(retentionDays));
      await file.sync();
      await file.close();
      await rename(temporary, join(path, '.retention'));
    } finally {
      await file.close().catch(() => {});
      await unlink(temporary).catch(() => {});
    }
  }
}
