/** @file Ordered local spool for database writes that must survive a process restart. */
import { randomUUID } from 'node:crypto';
import { mkdir, open, readFile, readdir, rename, unlink } from 'node:fs/promises';
import { dirname, join } from 'node:path';

const recordName = /^\d{16}\.json$/;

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
  private sequence?: number;

  /** An omitted directory is for an ephemeral simulation. */
  constructor(private readonly directory?: string) {}

  append(value: T): Promise<void> {
    const directory = this.directory;
    if (!directory) {
      this.memory.push(value);
      return Promise.resolve();
    }
    const write = this.writing.then(async () => {
      if (this.sequence === undefined) {
        await mkdir(directory, { recursive: true, mode: 0o700 });
        await syncDirectory(dirname(directory));
        this.sequence = Number((await this.files(directory)).at(-1)?.slice(0, 16) ?? 0);
      }
      const final = join(directory, String(++this.sequence).padStart(16, '0') + '.json');
      const temporary = join(directory, '.new-' + randomUUID());
      try {
        const out = await open(temporary, 'wx', 0o600);
        try {
          await out.writeFile(JSON.stringify(value));
          await out.sync();
        } finally {
          await out.close();
        }
        await rename(temporary, final);
        await syncDirectory(directory);
      } finally {
        await unlink(temporary).catch(() => {});
      }
    });
    this.writing = write.catch(() => {});
    return write;
  }

  drain(consume: (entry: T) => Promise<void>): Promise<void> {
    if (this.draining) return this.draining.then(() => this.drain(consume));
    this.draining = this.consume(consume).finally(() => {
      this.draining = undefined;
    });
    return this.draining;
  }

  private async files(directory: string): Promise<string[]> {
    try {
      return (await readdir(directory)).filter((name) => recordName.test(name)).sort();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw error;
    }
  }

  private async consume(apply: (entry: T) => Promise<void>): Promise<void> {
    const directory = this.directory;
    if (!directory) {
      while (this.memory.length) {
        await apply(this.memory[0]);
        this.memory.shift();
      }
      return;
    }
    await this.writing;
    for (const name of await this.files(directory)) {
      const path = join(directory, name);
      await apply(JSON.parse(await readFile(path, 'utf8')) as T);
      await unlink(path);
      await syncDirectory(directory);
    }
  }
}
