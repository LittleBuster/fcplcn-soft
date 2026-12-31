/**
 * @file files.ts
 * @brief Private, bounded and atomically replaced camera documents in the hub volume.
 */
import { randomUUID } from 'node:crypto';
import {
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';

type Filename = 'cameras.json' | 'camera-monitor.json';

/** @brief Read a persisted camera configuration file. */
export function readCameraFile(directory: string, filename: Filename, maxBytes: number): unknown {
  let descriptor: number;
  try {
    descriptor = openSync(
      join(directory, filename),
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
  try {
    const stat = fstatSync(descriptor);
    if (
      !stat.isFile() ||
      stat.size > maxBytes ||
      (stat.mode & 0o777) !== 0o600 ||
      (process.getuid && stat.uid !== process.getuid())
    )
      throw new Error('Invalid camera store');
    return JSON.parse(readFileSync(descriptor, 'utf8'));
  } finally {
    closeSync(descriptor);
  }
}

/** @brief Replace camera configuration through a private temporary file. */
export function writeCameraFile(
  directory: string,
  filename: Filename,
  maxBytes: number,
  value: unknown,
  committed: () => void,
): void {
  const encoded = JSON.stringify(value) + '\n';
  const path = join(directory, filename);
  const temporary = `${path}.${randomUUID()}.tmp`;
  let renamed = false;
  try {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    if (Buffer.byteLength(encoded) > maxBytes) throw new Error('Camera store exceeds bound');
    const file = openSync(temporary, 'wx', 0o600);
    try {
      writeFileSync(file, encoded);
      fsyncSync(file);
    } finally {
      closeSync(file);
    }
    renameSync(temporary, path);
    renamed = true;
    committed();
    const parent = openSync(directory, 'r');
    try {
      fsyncSync(parent);
    } finally {
      closeSync(parent);
    }
  } finally {
    if (!renamed) {
      try {
        unlinkSync(temporary);
      } catch {
        /* A failed open or successful cleanup leaves no temporary file. */
      }
    }
  }
}
