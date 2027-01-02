/** @file Simulate storage faults while preserving the original filesystem bindings between tests. */
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import type { TestContext } from 'node:test';

/** @brief Fail the O_SYNC write and keep the volume read-only during all recovery attempts. */
export async function withReadOnlyCommit(
  t: TestContext,
  operation: () => void | Promise<void>,
  append = true,
) {
  const { writeSync, renameSync, ftruncateSync } = fs;
  let failed = false;
  const writable = () => {
    if (failed) throw Object.assign(new Error('Read-only volume'), { code: 'EROFS' });
  };
  const write = t.mock.method(fs, 'writeSync', (fd: number, data: string) => {
    if (data !== '\0') return writeSync(fd, data);
    if (append) writeSync(fd, data);
    failed = true;
    throw Object.assign(new Error('Commit write failed'), { code: 'EIO' });
  });
  const truncate = t.mock.method(fs, 'ftruncateSync', (fd: number, size?: number) => {
    writable();
    ftruncateSync(fd, size);
  });
  const rename = t.mock.method(fs, 'renameSync', (from: fs.PathLike, to: fs.PathLike) => {
    writable();
    renameSync(from, to);
  });
  syncBuiltinESMExports();
  try {
    await operation();
  } finally {
    rename.mock.restore();
    truncate.mock.restore();
    write.mock.restore();
    syncBuiltinESMExports();
  }
}

/** @brief Model EIO from lstat and the false result of the same lookup via existsSync. */
export function withLookupFailure<T>(t: TestContext, file: string, start: () => T): T {
  const { existsSync, lstatSync } = fs;
  let pending = true;
  const fail = (path: fs.PathLike) => {
    if (!pending || path !== file) return false;
    pending = false;
    return true;
  };
  const exists = t.mock.method(
    fs,
    'existsSync',
    (path: fs.PathLike) => !fail(path) && existsSync(path),
  );
  const stat = t.mock.method(fs, 'lstatSync', (path: fs.PathLike, ...args: unknown[]) => {
    if (fail(path)) throw Object.assign(new Error('Metadata read failed'), { code: 'EIO' });
    return Reflect.apply(lstatSync, fs, [path, ...args]);
  });
  syncBuiltinESMExports();
  try {
    return start();
  } finally {
    exists.mock.restore();
    stat.mock.restore();
    syncBuiltinESMExports();
  }
}
