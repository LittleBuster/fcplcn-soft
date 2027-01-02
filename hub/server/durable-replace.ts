/**
 * @file durable-replace.ts
 * @brief Publish confirmed settings with a prewritten fallback for directory sync failures.
 */
import { randomUUID } from 'node:crypto';
import {
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  ftruncateSync,
  openSync,
  readSync,
  renameSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { dirname } from 'node:path';
import { storedFileInfo } from '../shared/node/stored-file.js';

/** @brief A failed commit may survive a restart despite the failed call. */
export class UncertainReplacement extends Error {
  readonly status = 503;
  readonly statusCode = 503;
  readonly unknown = true;

  /** @brief Keep the internal filesystem error out of the public warning. */
  constructor(
    message = 'Результат сохранения неизвестен. Проверьте настройки до перезапуска хаба.',
    cause?: unknown,
  ) {
    super(message, { cause });
  }
}

/** @brief Only this explicit failure carries a public warning about uncertain storage. */
export function isUncertainReplacement(error: unknown): error is UncertainReplacement {
  return error instanceof UncertainReplacement;
}

/** @brief Flush the directory entry after an atomic replacement on POSIX. */
function syncParent(path: string): void {
  const parent = openSync(dirname(path), 'r');
  try {
    fsyncSync(parent);
  } finally {
    closeSync(parent);
  }
}

/** @brief A trailing NUL cannot occur in a saved JSON document. */
function committed(path: string, size: number): boolean {
  if (!size) return false;
  const descriptor = openSync(path, 'r');
  try {
    const last = Buffer.alloc(1);
    if (readSync(descriptor, last, 0, 1, size - 1) !== 1)
      throw new Error('Не удалось проверить сохранение настроек');
    return last[0] === 0;
  } finally {
    closeSync(descriptor);
  }
}

/** @brief Remove a commit byte that became visible despite a failed synchronous write. */
function clearCommit(descriptor: number, size: number): void {
  ftruncateSync(descriptor, size);
  fsyncSync(descriptor);
}

/** @brief Finish with a synchronous byte in an already durable directory entry. */
function confirm(path: string, rollback: string, size: number): void {
  const descriptor = openSync(path, constants.O_WRONLY | constants.O_APPEND | constants.O_SYNC);
  try {
    if (writeSync(descriptor, '\0') !== 1)
      throw new Error('Не удалось подтвердить сохранение настроек');
  } catch (error) {
    // O_SYNC can report a writeback error after appending the byte. If the file
    // never grew, even a read-only volume still holds an uncommitted fallback.
    let unchanged = false;
    try {
      unchanged = fstatSync(descriptor).size === size;
    } catch {
      // Without metadata we must still try both forms of rollback.
    }
    if (unchanged) throw error;
    try {
      clearCommit(descriptor, size);
    } catch {
      // If the file cannot be repaired now, the legacy name forces rollback on restart.
      try {
        renameSync(path, rollback);
        syncParent(rollback);
      } catch (repairError) {
        throw new UncertainReplacement(undefined, repairError);
      }
    }
    throw error;
  } finally {
    try {
      closeSync(descriptor);
    } catch {
      // The synchronous write is the commit boundary. Closing never reverses it.
    }
  }
}

/** @brief Return true only if the previous document was restored and synced. */
export function recoverReplacement(path: string): boolean {
  const rollback = path + '.rollback';
  for (const fallback of [rollback, rollback + '.pending']) {
    const info = storedFileInfo(fallback);
    if (!info) continue;
    if (!info.isFile()) throw new Error('Не удалось восстановить файл настроек');
    if (committed(fallback, info.size)) {
      if (fallback !== rollback) return false;
      const descriptor = openSync(fallback, 'r+');
      try {
        clearCommit(descriptor, info.size - 1);
      } finally {
        closeSync(descriptor);
      }
    }
    renameSync(fallback, path);
    syncParent(path);
    return true;
  }
  return false;
}

/** @brief Revert visible but unconfirmed changes before returning a failed save to the caller. */
export function durableReplace(
  path: string,
  document: string,
  recovery?: { document: string; onSyncFailure?: () => void },
): void {
  const temporary = new Set<string>();
  const stage = (encoded: string) => {
    const file = path + '.' + randomUUID() + '.tmp';
    const descriptor = openSync(file, 'wx', 0o600);
    temporary.add(file);
    try {
      writeFileSync(descriptor, encoded);
      fsyncSync(descriptor);
    } finally {
      closeSync(descriptor);
    }
    return file;
  };
  try {
    // Node cannot open a directory for fsync on Windows. Prepare the recovery
    // file on POSIX before publication, while writes are still possible.
    recoverReplacement(path);
    const file = stage(document);
    if (!recovery || process.platform === 'win32') {
      renameSync(file, path);
      temporary.delete(file);
      if (process.platform !== 'win32') syncParent(path);
      return;
    }

    // Keep a known fallback until the new file and both directory entries are durable.
    const saved = stage(recovery.document);
    const rollback = path + '.rollback';
    const pending = rollback + '.pending';
    renameSync(saved, rollback);
    temporary.delete(saved);
    try {
      syncParent(path);
      renameSync(file, path);
      temporary.delete(file);
      syncParent(path);
      renameSync(rollback, pending);
      syncParent(path);
      confirm(pending, rollback, Buffer.byteLength(recovery.document));
    } catch (error) {
      recovery.onSyncFailure?.();
      let restored: boolean;
      try {
        restored = recoverReplacement(path);
      } catch (recoveryError) {
        throw isUncertainReplacement(error) ? error : recoveryError;
      }
      // An immediate successful repair turns an ambiguous write into a definite refusal.
      if (restored && isUncertainReplacement(error)) throw error.cause;
      throw error;
    }
    // Even if cleanup fails or a later reboot restores this entry, it is marked committed.
    temporary.add(pending);
  } finally {
    for (const file of temporary) {
      try {
        unlinkSync(file);
      } catch {
        /* A stale temporary file is not a committed document. */
      }
    }
  }
}
