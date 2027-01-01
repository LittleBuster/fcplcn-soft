/**
 * @file archive.ts
 * @brief Portable encrypted ZIP. Entry names are opaque, paths come only from the local allowlist.
 */
import { createHash } from 'node:crypto';
import { createReadStream, openAsBlob } from 'node:fs';
import { mkdir, open, stat, statfs, utimes } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { WritableStream } from 'node:stream/web';
import { BlobReader, TextReader, ZipReader, ZipWriter, type FileEntry } from '@zip.js/zip.js';
import type { Product } from '../../shared/types.js';
import type { HubConfig } from '../config.js';

const MiB = 1024 ** 2;
export const maxBytes = 32 * 1024 * MiB;
const maxFiles = 8192;
const manifestLimit = 2 * MiB;
export type ArchiveInfo = {
  createdAt: string;
  version: string;
  mqttHost: string;
  mqttPort: number;
  recordingsPath: string;
  schema: number;
  historyFrom?: string;
  historyTo?: string;
};
type Item = { path: string; size: number; sha256: string; mtime: number };
type Manifest = ArchiveInfo & {
  format: 1;
  product: string;
  role: 'hub';
  mode: HubConfig['mode'];
  files: Item[];
};
/** @brief Report a backup failure with operator-facing context. */
export class BackupError extends Error {
  /** @brief Pair a backup or restore failure with its HTTP response status. */
  constructor(
    message: string,
    readonly status = 400,
  ) {
    super(message);
  }
}
/** @brief Reject an invalid archive precondition. */
function check(condition: unknown): asserts condition {
  if (!condition) throw new BackupError('Формат, состав или целостность ZIP не прошли проверку.');
}
/** @brief Validate the supplied archive password. */
export function archivePassword(value: unknown): string {
  if (typeof value !== 'string' || value.length < 12 || Buffer.byteLength(value) > 256)
    throw new BackupError('Пароль архива должен содержать от 12 символов до 256 байт.');
  return value;
}
/** @brief Check free space before writing or expanding a backup. */
export async function checkSpace(directory: string, bytes: number) {
  const { bavail, bsize } = await statfs(directory);
  if (bavail * bsize < bytes + 32 * MiB)
    throw new BackupError('Недостаточно места для копии и безопасного отката.', 507);
}

/** @brief Compute the digest used by the archive manifest. */
async function digest(path: string) {
  const hash = createHash('sha256');
  for await (const part of createReadStream(path)) hash.update(part);
  return hash.digest('hex');
}
/** @brief Generate the numbered ZIP entry name for a manifest index. */
function entryName(index: number) {
  return 'data-' + String(index).padStart(5, '0');
}

/** @brief Write a backup archive from the prepared snapshot. */
export async function pack(
  path: string,
  directory: string,
  paths: string[],
  info: ArchiveInfo,
  product: Product,
  mode: HubConfig['mode'],
  password: string,
) {
  check(paths.length > 0 && paths.length <= maxFiles);
  const manifest: Manifest = {
    ...info,
    product: product.id,
    role: 'hub',
    format: 1,
    mode,
    files: [],
  };
  const output = await open(path, 'wx', 0o600);
  try {
    let written = 0;
    const zip = new ZipWriter(
      new WritableStream<Uint8Array>({
        async write(bytes) {
          written += bytes.byteLength;
          check(written <= maxBytes);
          await output.writeFile(bytes);
        },
      }),
      { password: archivePassword(password), encryptionStrength: 3, useWebWorkers: false },
    );
    let total = 0;
    for (const name of paths) {
      const file = join(directory, name);
      const { size, mtimeMs } = await stat(file);
      total += size;
      check(total <= maxBytes);
      const sha256 = await digest(file);
      await zip.add(entryName(manifest.files.length), new BlobReader(await openAsBlob(file)));
      manifest.files.push({ path: name, size, sha256, mtime: mtimeMs });
    }
    const meta = JSON.stringify(manifest);
    check(Buffer.byteLength(meta) <= manifestLimit);
    await zip.add('manifest.json', new TextReader(meta));
    await zip.close();
    await output.sync();
  } finally {
    await output.close();
  }
}

/** @brief Check a stored backup timestamp. */
function validDate(value: unknown) {
  return typeof value === 'string' && value.length < 40 && Number.isFinite(Date.parse(value));
}
/** @brief Verify manifest metadata and declared archive entries. */
function validate(m: Manifest, product: Product, mode: HubConfig['mode']) {
  check(
    m &&
      m.product === product.id &&
      m.role === 'hub' &&
      m.format === 1 &&
      typeof m.version === 'string' &&
      m.version.length <= 64 &&
      validDate(m.createdAt) &&
      Number.isSafeInteger(m.schema) &&
      typeof m.mqttHost === 'string' &&
      m.mqttHost.length <= 256 &&
      Number.isInteger(m.mqttPort) &&
      m.mqttPort > 0 &&
      m.mqttPort <= 65535 &&
      typeof m.recordingsPath === 'string' &&
      m.recordingsPath.length <= 4096 &&
      (m.historyFrom === undefined || validDate(m.historyFrom)) &&
      (m.historyTo === undefined || validDate(m.historyTo)) &&
      Array.isArray(m.files),
  );
  if (m.mode !== mode)
    throw new BackupError('Копии демонстрационного и рабочего хаба несовместимы.');
}
/** @brief Extract validated backup entries into the staging directory. */
async function extract(entry: FileEntry, write: (chunk: Uint8Array) => Promise<void>) {
  let left = entry.uncompressedSize;
  const hash = createHash('sha256');
  await entry.getData(
    new WritableStream<Uint8Array>({
      async write(chunk) {
        left -= chunk.byteLength;
        check(left >= 0);
        hash.update(chunk);
        await write(chunk);
      },
    }),
  );
  check(left === 0);
  return hash.digest('hex');
}

/** A dry read after export also verifies every AES tag and every uncompressed digest. */
export async function unpack(
  path: string,
  product: Product,
  mode: HubConfig['mode'],
  password: string,
  allowed: (path: string, size: number) => boolean,
  directory?: string,
) {
  check((await stat(path)).size <= maxBytes);
  const zip = new ZipReader(new BlobReader(await openAsBlob(path)), {
    password: archivePassword(password),
    useWebWorkers: false,
    checkSignature: true,
    checkOverlappingEntry: true,
    strictness: 'strict',
  });
  try {
    const entries = new Map<string, FileEntry>();
    for await (const entry of zip.getEntriesGenerator()) {
      const kind = (entry.externalFileAttributes >>> 16) & 0o170000;
      check(
        !entry.directory &&
          (!kind || kind === 0o100000) &&
          entry.encrypted &&
          entry.extraFieldAES?.strength === 3 &&
          !entry.zipCrypto &&
          /^(manifest\.json|data-\d{5})$/.test(entry.filename) &&
          !entries.has(entry.filename) &&
          entries.size <= maxFiles &&
          Number.isSafeInteger(entry.uncompressedSize) &&
          entry.uncompressedSize >= 0 &&
          entry.uncompressedSize <= maxBytes,
      );
      entries.set(entry.filename, entry);
    }
    const meta = entries.get('manifest.json');
    check(meta && meta.uncompressedSize <= manifestLimit);
    const chunks: Buffer[] = [];
    await extract(meta, async (chunk) => {
      chunks.push(Buffer.from(chunk));
    });
    const m: Manifest = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    validate(m, product, mode);
    check(m.files.length > 0 && entries.size === m.files.length + 1);
    let bytes = 0;
    const names = new Set<string>();
    for (const [index, item] of m.files.entries()) {
      check(
        item &&
          typeof item.path === 'string' &&
          item.path.length <= 180 &&
          Number.isFinite(item.mtime) &&
          item.mtime >= 0 &&
          !names.has(item.path) &&
          allowed(item.path, item.size) &&
          typeof item.sha256 === 'string' &&
          /^[a-f0-9]{64}$/.test(item.sha256) &&
          Number.isSafeInteger(item.size) &&
          item.size === entries.get(entryName(index))?.uncompressedSize,
      );
      names.add(item.path);
      bytes += item.size;
      check(bytes <= maxBytes);
    }
    if (directory) await checkSpace(directory, bytes);
    for (const [index, item] of m.files.entries()) {
      const file = directory && join(directory, item.path);
      if (file) await mkdir(dirname(file), { recursive: true, mode: 0o700 });
      const output = file ? await open(file, 'wx', 0o600) : undefined;
      try {
        const hash = await extract(entries.get(entryName(index))!, async (chunk) => {
          if (output) await output.writeFile(chunk);
        });
        check(hash === item.sha256);
        await output?.sync();
      } finally {
        await output?.close();
      }
      if (file) await utimes(file, new Date(), new Date(Math.min(item.mtime, Date.now())));
    }
    return { manifest: m, bytes };
  } catch (error) {
    if (error instanceof BackupError) throw error;
    throw new BackupError('Неверный пароль, повреждённый или неподдерживаемый ZIP.');
  } finally {
    await zip.close();
  }
}
