/**
 * @file token-cipher.ts
 * @brief Keep the PostgreSQL bot credential encrypted with a hub-local key.
 */
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import {
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { telegramStorageError, TelegramStoreError, validTelegramToken } from './store.js';

const KEY_BYTES = 32;
const NONCE_BYTES = 12;
const TAG_BYTES = 16;
const VERSION = 'aes-256-gcm.v1.';
const CONTEXT = Buffer.from('fcplcn-hub/telegram-token/v1');

/** @brief Recognize the requested filesystem error code. */
function isFileError(error: unknown, code: string): boolean {
  return error instanceof Error && (error as NodeJS.ErrnoException).code === code;
}

/** @brief Load the local key used to protect bot credentials. */
function readKey(path: string): Buffer | undefined {
  let descriptor: number;
  try {
    descriptor = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    if (isFileError(error, 'ENOENT')) return undefined;
    throw error;
  }
  try {
    const stat = fstatSync(descriptor);
    if (
      !stat.isFile() ||
      stat.size !== KEY_BYTES ||
      (stat.mode & 0o777) !== 0o600 ||
      (process.getuid && stat.uid !== process.getuid())
    )
      throw new Error('Invalid Telegram key file');
    const key = readFileSync(descriptor);
    if (key.length !== KEY_BYTES) throw new Error('Invalid Telegram key length');
    return key;
  } finally {
    closeSync(descriptor);
  }
}

/** Publish a new key atomically and durably before storing any ciphertext. */
export function telegramTokenKey(directory: string, create: boolean): Buffer {
  try {
    const path = join(directory, 'telegram-token.key');
    const current = readKey(path);
    if (current) return current;
    if (!create) throw new Error('Missing Telegram key');

    mkdirSync(directory, { recursive: true, mode: 0o700 });
    const staging = mkdtempSync(join(directory, '.telegram-key-'));
    try {
      const temporary = join(staging, 'key');
      const descriptor = openSync(temporary, 'wx', 0o600);
      try {
        writeFileSync(descriptor, randomBytes(KEY_BYTES));
        fsyncSync(descriptor);
      } finally {
        closeSync(descriptor);
      }
      try {
        linkSync(temporary, path);
      } catch (error) {
        if (!isFileError(error, 'EEXIST')) throw error;
      }
      const parent = openSync(directory, 'r');
      try {
        fsyncSync(parent);
      } finally {
        closeSync(parent);
      }
      const published = readKey(path);
      if (!published) throw new Error('Missing published Telegram key');
      return published;
    } finally {
      rmSync(staging, { recursive: true, force: true });
    }
  } catch {
    throw new TelegramStoreError(telegramStorageError, 503);
  }
}

/** @brief Identify a supported protected bot token record. */
export function isSealedTelegramToken(value: unknown): value is string {
  return typeof value === 'string' && value.startsWith(VERSION);
}

/** @brief Protect a bot token before persistence. */
export function sealTelegramToken(token: string, key: Buffer): string {
  const nonce = randomBytes(NONCE_BYTES);
  const cipher = createCipheriv('aes-256-gcm', key, nonce, { authTagLength: TAG_BYTES });
  cipher.setAAD(CONTEXT);
  const encrypted = Buffer.concat([cipher.update(token, 'utf8'), cipher.final()]);
  return VERSION + Buffer.concat([nonce, cipher.getAuthTag(), encrypted]).toString('base64url');
}

/** @brief Recover a stored bot token for the bot runtime. */
export function openTelegramToken(value: string, key: Buffer): string {
  try {
    const encoded = value.slice(VERSION.length);
    if (!isSealedTelegramToken(value) || !/^[A-Za-z0-9_-]{1,420}$/.test(encoded))
      throw new Error('Invalid encrypted Telegram token');
    const bytes = Buffer.from(encoded, 'base64url');
    if (bytes.length <= NONCE_BYTES + TAG_BYTES || bytes.toString('base64url') !== encoded)
      throw new Error('Invalid encrypted Telegram token');
    const decipher = createDecipheriv('aes-256-gcm', key, bytes.subarray(0, NONCE_BYTES), {
      authTagLength: TAG_BYTES,
    });
    decipher.setAAD(CONTEXT);
    decipher.setAuthTag(bytes.subarray(NONCE_BYTES, NONCE_BYTES + TAG_BYTES));
    const token = Buffer.concat([
      decipher.update(bytes.subarray(NONCE_BYTES + TAG_BYTES)),
      decipher.final(),
    ]).toString('utf8');
    if (!validTelegramToken(token)) throw new Error('Invalid decrypted Telegram token');
    return token;
  } catch {
    throw new TelegramStoreError(telegramStorageError, 503);
  }
}
