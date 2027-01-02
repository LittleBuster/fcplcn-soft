/**
 * @file durable-queue.ts
 * @brief Ordered local spool for database writes that must survive a process restart.
 */
import { randomUUID } from 'node:crypto';
import { lstat, mkdir, open, readFile, readdir, rename, unlink } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { HISTORY_WINDOW_MS } from './history-retention.js';

const recordName = /^\d{16}\.json$/;
const temporaryName = /^\.new-[a-f0-9-]{36}$/;
const maxRecords = 4096;
const maxBytes = 32 * 1024 * 1024;

/** @brief Only an absent path or a regular file rules out earlier spool entries. */
async function spoolAbsent(directory: string): Promise<boolean> {
  try {
    return (await lstat(directory)).isFile();
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT';
  }
}

/** @brief Flush directory metadata after a queue file is replaced. */
async function syncDirectory(path: string) {
  const directory = await open(path, 'r');
  try {
    await directory.sync();
  } finally {
    await directory.close();
  }
}

/** One writer per directory. The consumer must be idempotent if a commit response is lost. */
export class DurableQueue<T> {
  private readonly memory: T[] = [];
  private writing: Promise<void> = Promise.resolve();
  private draining?: Promise<void>;
  private sequence = 0;
  private loaded?: Promise<void>;
  private readonly pending = new Map<
    string,
    { size: number; written: number; committed?: boolean }
  >();
  private bytes = 0;

  /** An omitted directory is for an ephemeral simulation. */
  constructor(
    private readonly directory?: string,
    private readonly onExpired?: () => void,
    // Only consumers with durable duplicate detection may advance past a failed unlink.
    private readonly durableReceipts = false,
  ) {}

  /** Rebuild the budget once per boot, before any append or drain can proceed. */
  private initialize(directory: string) {
    return (this.loaded ??= this.load(directory).catch((error) => {
      this.loaded = undefined;
      throw error;
    }));
  }

  /** @brief Recover pending queue entries from disk. */
  private async load(directory: string) {
    await mkdir(directory, { recursive: true, mode: 0o700 });
    if (!(await lstat(directory)).isDirectory()) throw Error('Каталог очереди недоступен');
    await syncDirectory(dirname(directory));
    this.pending.clear();
    this.bytes = 0;
    for (const name of (await readdir(directory)).sort()) {
      if (!recordName.test(name) && !temporaryName.test(name)) continue;
      const file = join(directory, name);
      const info = await lstat(file);
      if (!info.isFile() || info.nlink !== 1) throw Error('Повреждён файл очереди');
      if (temporaryName.test(name) || info.mtimeMs <= Date.now() - HISTORY_WINDOW_MS) {
        try {
          await unlink(file);
        } catch (error) {
          if (!this.durableReceipts) throw error;
          if (recordName.test(name)) {
            this.sequence = Number(name.slice(0, 16));
            this.pending.set(name, { size: info.size, written: info.mtimeMs, committed: true });
            this.bytes += info.size;
          }
        }
        continue;
      }
      this.pending.set(name, { size: info.size, written: info.mtimeMs });
      this.bytes += info.size;
      this.sequence = Number(name.slice(0, 16));
    }
  }

  /** @brief Persist an entry before allowing delivery. */
  append(value: T): Promise<void> {
    const directory = this.directory;
    if (!directory) {
      this.memory.push(value);
      return Promise.resolve();
    }
    const write = this.writing.then(async () => {
      await this.initialize(directory);
      const encoded = JSON.stringify(value);
      const size = Buffer.byteLength(encoded);
      // Never evict a pending alarm for a newer one. Callers can still write directly to PostgreSQL.
      if (this.pending.size >= maxRecords || this.bytes + size > maxBytes)
        throw Error('Исчерпан лимит дисковой очереди');
      const name = String(++this.sequence).padStart(16, '0') + '.json';
      const final = join(directory, name);
      const temporary = join(directory, '.new-' + randomUUID());
      try {
        const out = await open(temporary, 'wx', 0o600);
        try {
          await out.writeFile(encoded);
          await out.sync();
        } finally {
          await out.close();
        }
        await rename(temporary, final);
        this.pending.set(name, { size, written: Date.now() });
        this.bytes += size;
        await syncDirectory(directory);
      } finally {
        await unlink(temporary).catch(() => {});
      }
    });
    this.writing = write.catch(() => {});
    return write;
  }

  /** @brief Schedule ordered consumption of pending entries. */
  drain(consume: (entry: T) => Promise<void>): Promise<void> {
    if (this.draining) return this.draining.then(() => this.drain(consume));
    this.draining = this.consume(consume).finally(() => {
      this.draining = undefined;
    });
    return this.draining;
  }

  /** @brief Read the spool at startup, before any producer or delivery worker starts. */
  async visitPending(visit: (entry: T) => void): Promise<void> {
    await this.consume(async (entry) => visit(entry), false);
  }

  /** @brief Remove an entry only after the consumer succeeds. */
  private async consume(apply: (entry: T) => Promise<void>, remove = true): Promise<void> {
    const directory = this.directory;
    if (!directory) {
      if (!remove) {
        for (const entry of this.memory) await apply(entry);
        return;
      }
      while (this.memory.length) {
        await apply(this.memory[0]);
        this.memory.shift();
      }
      return;
    }
    await this.writing;
    try {
      await this.initialize(directory);
    } catch (error) {
      // Permit the alarm writer to fall back to PostgreSQL only when the spool
      // cannot contain an older edge. Retry initialization on the next append.
      if (!remove || !this.durableReceipts || this.pending.size || !(await spoolAbsent(directory)))
        throw error;
      return;
    }
    for (const [name, record] of [...this.pending]) {
      const path = join(directory, name);
      if (!record.committed) {
        if (record.written > Date.now() - HISTORY_WINDOW_MS)
          await apply(JSON.parse(await readFile(path, 'utf8')) as T);
        else this.onExpired?.();
      }
      if (!remove) continue;
      if (this.durableReceipts) record.committed = true;
      try {
        await unlink(path);
      } catch (error) {
        if (!this.durableReceipts) throw error;
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') continue;
      }
      this.pending.delete(name);
      this.bytes -= record.size;
      await syncDirectory(directory);
    }
  }
}
