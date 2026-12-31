/**
 * @file alarm-photos.ts
 * @brief Capture one optional security image without delaying the durable alarm text.
 */
import { randomUUID } from 'node:crypto';
import { mkdir, open, readdir, rename, stat, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { cameraIdPattern, MAX_ALARM_CAMERA_JPEG_BYTES } from '../../shared/cameras.js';
import { HISTORY_PRUNE_INTERVAL_MS, HISTORY_WINDOW_MS } from '../../shared/history-retention.js';

export type SecurityAlarmCapture = (
  deviceId: string,
  zoneId: string,
  signal: AbortSignal,
) => Promise<Buffer | undefined>;

const identifier = new RegExp(`^${cameraIdPattern}$`);
const maxPending = 4;
const maxFiles = 32;

/** @brief Check whether an alarm photograph can be retained. */
function acceptable(jpeg: Buffer) {
  return (
    jpeg.length >= 5 &&
    jpeg.length <= MAX_ALARM_CAMERA_JPEG_BYTES &&
    jpeg[0] === 0xff &&
    jpeg[1] === 0xd8 &&
    jpeg[2] === 0xff &&
    jpeg[jpeg.length - 2] === 0xff &&
    jpeg[jpeg.length - 1] === 0xd9
  );
}

/** @brief Store and retrieve private security alarm photographs. */
export class SecurityAlarmPhotos {
  private readonly pending = new Map<string, { abort: AbortController; work: Promise<void> }>();
  private readonly memory = new Map<string, Buffer>();
  private readonly directory?: string;
  private lastPrune = 0;

  /** @brief Set the pending photo location and optional camera capture callback. */
  constructor(
    directory?: string,
    private readonly capture?: SecurityAlarmCapture,
  ) {
    this.directory = directory && join(directory, 'pending-security-photos');
  }

  /** Capture at the observation edge. Its stable ID can be written to the text spool immediately. */
  start(deviceId: string, zoneId: string): string | undefined {
    const capture = this.capture;
    if (!capture || this.pending.size >= maxPending) return;
    const id = randomUUID();
    const abort = new AbortController();
    const signal = AbortSignal.any([abort.signal, AbortSignal.timeout(8500)]);
    const work = Promise.resolve()
      .then(async () => {
        if (signal.aborted) return;
        let canceled!: () => void;
        const stopping = new Promise<undefined>((resolve) => {
          canceled = () => resolve(undefined);
          signal.addEventListener('abort', canceled, { once: true });
        });
        try {
          const jpeg = await Promise.race([capture(deviceId, zoneId, signal), stopping]);
          if (jpeg && !signal.aborted && acceptable(jpeg)) await this.save(id, jpeg);
        } finally {
          signal.removeEventListener('abort', canceled);
        }
      })
      .catch(() => {
        // The text is available even when the camera or local photo storage fails.
      })
      .finally(() => this.pending.delete(id));
    this.pending.set(id, { abort, work });
    return id;
  }

  /** @brief Read a privately stored alarm image. */
  async read(id: string): Promise<string | undefined> {
    if (!identifier.test(id)) return;
    await this.pending.get(id)?.work;
    if (!this.directory) return this.memory.get(id)?.toString('base64');
    let file;
    try {
      file = await open(join(this.directory, id + '.jpg'), 'r');
      const { size, mtimeMs } = await file.stat();
      if (size > MAX_ALARM_CAMERA_JPEG_BYTES || Date.now() - mtimeMs >= HISTORY_WINDOW_MS) return;
      const jpeg = await file.readFile();
      if (acceptable(jpeg)) return jpeg.toString('base64');
    } catch {
      return;
    } finally {
      await file?.close().catch(() => {});
    }
  }

  /** @brief Delete an image no longer referenced by an alarm. */
  async remove(id: string): Promise<void> {
    if (!identifier.test(id)) return;
    this.memory.delete(id);
    if (this.directory) await unlink(join(this.directory, id + '.jpg')).catch(() => {});
  }

  /** @brief Cancel pending alarm image capture. */
  abort(): void {
    for (const { abort } of this.pending.values()) abort.abort();
  }

  /** Remove orphan attachments even if this camera never fires again. */
  async prune(): Promise<void> {
    const directory = this.directory;
    const now = Date.now();
    if (!directory || (now >= this.lastPrune && now - this.lastPrune < HISTORY_PRUNE_INTERVAL_MS))
      return;
    this.lastPrune = now;
    const entries = await readdir(directory, { withFileTypes: true }).catch((error) => {
      if (error.code === 'ENOENT') return [];
      throw error;
    });
    for (const entry of entries) {
      if (
        !entry.isFile() ||
        !/\.(jpg|tmp)$/.test(entry.name) ||
        !identifier.test(entry.name.slice(0, -4))
      )
        continue;
      const path = join(directory, entry.name);
      try {
        if (now - (await stat(path)).mtimeMs >= HISTORY_WINDOW_MS) await unlink(path);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
    }
  }

  /** @brief Save a validated photograph for a security event. */
  private async save(id: string, jpeg: Buffer): Promise<void> {
    const directory = this.directory;
    if (!directory) {
      if (this.memory.size < maxFiles) this.memory.set(id, jpeg);
      return;
    }
    await mkdir(directory, { mode: 0o700, recursive: true });
    await this.prune();
    if ((await readdir(directory)).filter((name) => name.endsWith('.jpg')).length >= maxFiles)
      return;
    const temporary = join(directory, id + '.tmp');
    try {
      const file = await open(temporary, 'wx', 0o600);
      try {
        await file.writeFile(jpeg);
        await file.sync();
      } finally {
        await file.close();
      }
      await rename(temporary, join(directory, id + '.jpg'));
      const location = await open(directory, 'r');
      try {
        await location.sync();
      } finally {
        await location.close();
      }
    } finally {
      await unlink(temporary).catch(() => {});
    }
  }
}
