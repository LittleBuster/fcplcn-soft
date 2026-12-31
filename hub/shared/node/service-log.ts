/**
 * @file service-log.ts
 * @brief Bounded technical journal. Each service owns one private logs directory.
 */
import { constants } from 'node:fs';
import {
  lstat,
  mkdir,
  open,
  readdir,
  rename,
  statfs,
  unlink,
  type FileHandle,
} from 'node:fs/promises';
import { join } from 'node:path';
import { HISTORY_PRUNE_INTERVAL_MS, HISTORY_WINDOW_MS } from '../history-retention.js';

type Level = 'INFO' | 'WARN' | 'ERROR';
type Module =
  | 'HUB'
  | 'CLOUD'
  | 'MQTT'
  | 'DATABASE'
  | 'BACKUP'
  | 'TELEGRAM'
  | 'CAMERA'
  | 'AUTH'
  | 'HTTP'
  | 'LOGGER';
const dayMs = 86_400_000;
export const dailyBytes = 8 * 1024 * 1024;
const reserveBytes = 128 * 1024 * 1024;
const maxPending = 512;
const daily = /^(\d{4}-\d\d-\d\d)\.log$/;
const partial = '.rotating';
const safeFlags = constants.O_NOFOLLOW | constants.O_NONBLOCK;
/** @brief Recognize a missing log file error. */
const missing = (e: unknown) => (e as NodeJS.ErrnoException)?.code === 'ENOENT';

/** @brief Enumerate calendar days covered by log retention. */
function dates(now: number) {
  const valid = new Set<string>();
  for (let age = 0; age < HISTORY_WINDOW_MS; age += dayMs)
    valid.add(new Date(now - age).toISOString().slice(0, 10));
  return valid;
}

/** Do not pass exception messages, credentials, raw URLs, request bodies or device payloads here. */
function entry(now: number, level: Level, module: Module, message: string) {
  const iso = new Date(now).toISOString();
  const day = iso.slice(0, 10);
  const text = message.slice(0, 1024).replace(/[\p{Cc}\u2028\u2029]/gu, ' ');
  return {
    day,
    line: '[' + day + '][' + iso.slice(11, 19) + '][' + level + '][' + module + '] ' + text,
  };
}

/** @brief Verify that the service log directory can be used. */
async function checkFolder(directory: string) {
  if (!(await lstat(directory)).isDirectory()) throw Error('Недоступен каталог журналов');
}

/** @brief Reject nonregular log entries. */
async function regularFile(path: string, flags: number) {
  const file = await open(path, flags | safeFlags, 0o600);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.nlink !== 1) throw Error('Недопустимый файл журнала');
    return { file, size: stat.size };
  } catch (error) {
    await file.close();
    throw error;
  }
}

/** Keep only complete UTF-8 lines even if a read begins inside a multi-byte character. */
export async function logTail(file: FileHandle, size: number, limit: number) {
  const start = Math.max(0, size - limit);
  const result = Buffer.alloc(size - start);
  const { bytesRead } = await file.read(result, 0, result.length, start);
  const data = result.subarray(0, bytesRead);
  if (!start) return data;
  const newline = data.indexOf(10);
  return data.subarray(newline === -1 ? data.length : newline + 1);
}

/** @brief Load a selected daily service log. */
export async function readLog(directory: string, day: string, now = Date.now()) {
  if (!dates(now).has(day)) return;
  await checkFolder(directory);
  return regularFile(join(directory, day + '.log'), constants.O_RDONLY);
}

/** @brief List available log files without exposing internal paths. */
export async function listLogs(directory: string, now = Date.now()) {
  const files: { date: string; size: number }[] = [];
  try {
    await checkFolder(directory);
  } catch (error) {
    if (missing(error)) return files;
    throw error;
  }
  for (const date of dates(now)) {
    try {
      const row = await lstat(join(directory, date + '.log'));
      if (row.isFile() && row.nlink === 1) files.push({ date, size: row.size });
    } catch (error) {
      if (!missing(error)) throw error;
    }
  }
  return files;
}

/** @brief Buffer and rotate technical journal entries by day. */
export class ServiceLog {
  readonly directory: string;
  private readonly timer: NodeJS.Timeout;
  private queue: ReturnType<typeof entry>[] = [];
  private skipped = 0;
  private lastCleanup = -Infinity;
  private failed = false;
  private scheduled?: NodeJS.Timeout;
  private flushing?: Promise<void>;
  private closed = false;

  /** @brief Start the initial log flush and schedule subsequent maintenance. */
  constructor(
    dataDir: string,
    private readonly clock = Date.now,
  ) {
    this.directory = join(dataDir, 'logs');
    this.timer = setInterval(() => void this.flush(), HISTORY_PRUNE_INTERVAL_MS).unref();
    void this.flush();
  }

  /** @brief Queue one labeled journal message. */
  write(level: Level, module: Module, message: string) {
    const item = entry(this.clock(), level, module, message);
    if (this.closed) return;
    if (this.queue.length >= maxPending) {
      this.skipped++;
      return;
    }
    this.queue.push(item);
    if (!this.scheduled) this.scheduled = setTimeout(() => void this.flush(), 250).unref();
  }

  /** @brief Drain pending messages to disk. */
  async flush(): Promise<void> {
    clearTimeout(this.scheduled);
    this.scheduled = undefined;
    if (this.flushing) {
      await this.flushing;
      if (!this.queue.length) return;
      return this.flush();
    }
    const now = this.clock();
    const batch = this.queue;
    this.queue = [];
    if (this.skipped) {
      batch.push(
        entry(now, 'WARN', 'LOGGER', 'Переполнение очереди. Пропущено записей: ' + this.skipped),
      );
      this.skipped = 0;
    }
    this.flushing = this.save(now, batch)
      .then(() => {
        this.failed = false;
      })
      .catch(() => {
        // Logging must not block a controller or recursively log its own error.
        if (!this.failed)
          console.error(
            'FCPLCn: запись журнала приостановлена. Проверьте права и свободное место.',
          );
        this.failed = true;
      })
      .finally(() => {
        this.flushing = undefined;
      });
    await this.flushing;
  }

  /** @brief Group a batch by log day and enforce retention. */
  private async save(now: number, batch: ReturnType<typeof entry>[]) {
    const keep = dates(now);
    const cleanup =
      Math.floor(this.lastCleanup / dayMs) !== Math.floor(now / dayMs) ||
      now - this.lastCleanup >= HISTORY_PRUNE_INTERVAL_MS ||
      now < this.lastCleanup;
    if (!cleanup && !batch.length) return;
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    await checkFolder(this.directory);
    if (cleanup) {
      for (const item of await readdir(this.directory, { withFileTypes: true })) {
        const match = daily.exec(item.name);
        if (item.isFile() && (item.name === partial || (match && !keep.has(match[1]))))
          await unlink(join(this.directory, item.name));
      }
      this.lastCleanup = now;
    }
    if (!batch.length) return;
    const space = await statfs(this.directory);
    if (space.bavail * space.bsize < reserveBytes) throw Error('Мало свободного места');
    const groups = new Map<string, string[]>();
    for (const { day, line } of batch) {
      if (!keep.has(day)) continue;
      if (!groups.has(day)) groups.set(day, []);
      groups.get(day)!.push(line);
    }
    for (const [day, lines] of groups) await this.append(day, Buffer.from(lines.join('\n') + '\n'));
  }

  /** @brief Append one batch to a daily journal. */
  private async append(day: string, data: Buffer) {
    const path = join(this.directory, day + '.log');
    const { file, size } = await regularFile(
      path,
      constants.O_RDWR | constants.O_APPEND | constants.O_CREAT,
    );
    try {
      if (size + data.length <= dailyBytes) {
        await file.writeFile(data);
        return;
      }
      // Never truncate a file under a reader. Replace it atomically, retaining recent lines.
      const tail = await logTail(file, size, dailyBytes / 2);
      const temp = join(this.directory, partial);
      const out = await open(temp, 'wx', 0o600);
      try {
        try {
          await out.writeFile(tail);
          await out.writeFile(data);
          await out.sync();
        } finally {
          await out.close();
        }
        await rename(temp, path);
      } catch (error) {
        await unlink(temp).catch(() => {});
        throw error;
      }
    } finally {
      await file.close();
    }
  }

  /** @brief Release the logger after its final flush. */
  async close() {
    this.closed = true;
    clearInterval(this.timer);
    await this.flush();
  }
}

// A process runs one service. Hub maintenance reopens its HTTP listener in the same process.
let active: ServiceLog | undefined;
/** @brief Initialize the process-wide technical journal. */
export function startLogging(dataDir: string) {
  active ??= new ServiceLog(dataDir);
}

/** @brief Stop logging after pending writes complete. */
export async function stopLogging() {
  const writer = active;
  active = undefined;
  await writer?.close();
}

/** @brief Wait until buffered messages have been written. */
export async function flushLogs(directory: string) {
  if (active?.directory === directory) await active.flush();
}

/** @brief Route a message to the configured logging destination. */
function report(level: Level, module: Module, text: string) {
  const line = entry(Date.now(), level, module, text).line;
  if (level === 'INFO') console.log(line);
  else if (level === 'WARN') console.warn(line);
  else console.error(line);
  active?.write(level, module, text);
}
export const log = {
  info: (module: Module, text: string) => report('INFO', module, text),
  warn: (module: Module, text: string) => report('WARN', module, text),
  error: (module: Module, text: string) => report('ERROR', module, text),
};
