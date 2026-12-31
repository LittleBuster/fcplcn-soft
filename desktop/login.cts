/**
 * @file login.cts
 * @brief Credential storage and session restoration in Home.
 */
'use strict';
import type { CloudSession, WireObject } from './model.js';

const { randomUUID }: typeof import('node:crypto') = require('node:crypto');
const {
  mkdir,
  readFile,
  rename,
  rm,
  writeFile,
}: typeof import('node:fs/promises') = require('node:fs/promises');
const { join }: typeof import('node:path') = require('node:path');
const { ClientError, originOf } = require('./cloud.cts');

// Passwords and optional session tickets stay in the main process. Only the
// most recent, explicitly remembered login can be resumed on this computer.
/** @brief Serialize credential changes and manage optional session restoration. */
function createLogin({
  directory,
  storage,
  cloud,
  platform = process.platform,
  preview = false,
}: {
  directory: string;
  storage: Electron.SafeStorage;
  cloud: import('./cloud.cts').Cloud;
  platform?: string;
  preview?: boolean;
}) {
  const file = join(directory, 'cloud-login.json');
  const retained = new WeakMap<CloudSession, string | null>();
  let writing: Promise<unknown> = Promise.resolve();
  let generation = 0;
  let restoring = false;
  let closing = false;

  // An old expiry, a profile edit and explicit sign-out can overlap.
  function write<T>(operation: () => Promise<T>) {
    const result = writing.then(operation);
    writing = result.catch(() => {});
    return result;
  }

  async function available() {
    if (!(await storage.isAsyncEncryptionAvailable())) return false;
    return (
      platform !== 'linux' ||
      ['gnome_libsecret', 'kwallet', 'kwallet5', 'kwallet6'].includes(
        storage.getSelectedStorageBackend(),
      )
    );
  }

  async function saved(): Promise<WireObject> {
    if (preview) return {};
    let data;
    try {
      data = JSON.parse(await readFile(file, 'utf8'));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      // Older versions remembered just the HTTPS address.
      try {
        return { origin: originOf(await readFile(join(directory, 'cloud-origin.txt'), 'utf8')) };
      } catch {
        return {};
      }
    }
    const origin = originOf(data.origin);
    if (!data.encrypted || data.remember === false) return { origin, remember: data.remember };
    if (!(await available())) throw new Error('Storage unavailable');
    const { result } = await storage.decryptStringAsync(Buffer.from(data.encrypted, 'base64'));
    const entry = JSON.parse(result);
    if (
      entry.origin !== origin ||
      typeof entry.username !== 'string' ||
      !entry.username ||
      typeof entry.password !== 'string' ||
      !entry.password
    )
      throw new Error('Invalid saved login');
    return entry;
  }

  async function hint() {
    try {
      await writing;
      const { origin, username, password, remember, restore } = await saved();
      return {
        origin,
        username,
        remember: remember !== false,
        saved: !!password,
        ...(typeof restore === 'boolean' && { restore }),
      };
    } catch {
      throw new ClientError('Не удалось прочитать сохранённые данные. Введите их заново.');
    }
  }

  async function persist(data: WireObject) {
    const temp = file + '.' + randomUUID();
    await mkdir(directory, { recursive: true, mode: 0o700 });
    try {
      await writeFile(temp, JSON.stringify(data), { flag: 'wx', mode: 0o600 });
      await rename(temp, file);
    } finally {
      await rm(temp, { force: true });
    }
  }

  async function clear() {
    try {
      // Keep the most recent address even if the keychain is locked.
      const { origin } = JSON.parse(await readFile(file, 'utf8'));
      await persist({ origin: originOf(origin), remember: false });
      return;
    } catch {
      // A damaged record or a full disk must not prevent removal.
    }
    try {
      await rm(file, { force: true });
    } catch {
      throw new ClientError('Не удалось удалить сохранённые данные входа.');
    }
  }

  function forget() {
    if (preview) return;
    ++generation;
    if (cloud.session) retained.delete(cloud.session);
    return write(clear);
  }

  async function encrypt(entry: WireObject) {
    if (!(await available())) throw new Error('Storage unavailable');
    const bytes = await storage.encryptStringAsync(JSON.stringify(entry));
    return bytes.toString('base64');
  }

  function ticketFor(session: CloudSession) {
    return { cookie: session.cookie, csrf: session.csrf };
  }

  // Keep the remembered password for an interactive login, including 2FA.
  function invalidate(cookie: string) {
    return write(async () => {
      try {
        const entry = await saved();
        if (!cookie || entry.ticket?.cookie !== cookie) return;
        delete entry.ticket;
        await persist({ origin: entry.origin, remember: true, encrypted: await encrypt(entry) });
      } catch {
        await clear();
      }
    });
  }

  function retain(session: CloudSession, enabled: boolean) {
    const watching = retained.has(session);
    retained.set(session, enabled ? session.cookie : null);
    if (watching) return;
    session.abort.signal.addEventListener(
      'abort',
      () => {
        const cookie = retained.get(session);
        if (cookie && session.abort.signal.reason === 'expired')
          void invalidate(cookie).catch(() => {});
      },
      { once: true },
    );
  }

  async function restore() {
    if (preview || closing || restoring || cloud.session) return null;
    restoring = true;
    const current = generation;
    let cookie;
    try {
      await writing;
      const entry = await saved().catch(() => null);
      if (current !== generation || closing || cloud.session) return null;
      if (entry?.restore !== true || !entry.ticket) return null;
      cookie = entry.ticket.cookie;
      const { origin, userId } = entry;
      const result = await cloud.restore({ origin, cookie, csrf: entry.ticket.csrf, userId });
      if (closing || !cloud.session) return null;
      if (current !== generation) {
        await cloud.logout();
        return null;
      }
      retain(cloud.session, true);
      return result;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'SESSION_EXPIRED') throw error;
      if (!closing && current === generation) await invalidate(cookie);
      return null;
    } finally {
      restoring = false;
    }
  }

  function setRestore(enabled: boolean) {
    return write(async () => {
      const session = cloud.session;
      const entry = await saved().catch(() => null);
      if (
        typeof enabled !== 'boolean' ||
        !session?.user ||
        !entry?.password ||
        entry.origin !== session.origin ||
        entry.userId !== session.user.id ||
        session.updatingAccount ||
        session !== cloud.session
      )
        throw new ClientError('Сначала войдите с включённым параметром «Запомнить меня».');
      entry.restore = enabled;
      if (enabled) entry.ticket = ticketFor(session);
      else delete entry.ticket;
      try {
        await persist({ origin: entry.origin, remember: true, encrypted: await encrypt(entry) });
      } catch {
        throw new ClientError('Не удалось сохранить настройку восстановления сеанса.');
      }
      retain(session, enabled);
      return enabled;
    });
  }

  async function close() {
    closing = true;
    const session = cloud.session;
    if (restoring || (session?.cookie && retained.get(session) === session.cookie))
      await cloud.disconnect();
    else await cloud.logout();
    await writing;
  }

  async function login(input: WireObject) {
    const origin = originOf(input?.origin);
    const username = typeof input.username === 'string' ? input.username.trim() : '';
    let password = input.password;
    if (input.useSaved === true && !password) {
      const entry = await saved().catch(() => null);
      if (!entry?.password || entry.origin !== origin || entry.username !== username)
        throw new ClientError('Введите пароль для этого облака и логина.', 'PASSWORD_REQUIRED');
      password = entry.password;
    }
    const result = await cloud.login({ origin, username, password, totp: input.totp });
    if (preview) return result;
    const session = cloud.session;
    return write(() => saveLogin(origin, username, password, input, result, session));
  }

  async function saveLogin(
    origin: string,
    username: string,
    password: string,
    input: WireObject,
    result: WireObject,
    session: CloudSession | undefined,
  ) {
    if (session !== cloud.session || closing) throw new ClientError('Сеанс уже завершён.');
    const record: { origin: string; remember: boolean; encrypted?: string } = {
      origin,
      remember: input.remember === true,
    };
    let warning;
    if (record.remember && password) {
      try {
        const entry: WireObject = { origin, username, password };
        if (session?.user && session.origin === origin) {
          entry.userId = session.user.id;
          entry.restore = input.restore === true;
          if (entry.restore) entry.ticket = ticketFor(session);
        }
        record.encrypted = await encrypt(entry);
      } catch {
        warning = 'Защищённое хранилище недоступно. Данные входа и сеанс не сохранены.';
      }
    }
    try {
      await persist(record);
      if (record.encrypted && session?.user && session === cloud.session)
        retain(session, input.restore === true);
    } catch {
      warning = 'Не удалось сохранить настройки входа.';
      await clear().catch(() => {
        warning = 'Не удалось удалить прежние данные входа.';
      });
    }
    return warning ? { ...result, warning } : result;
  }

  async function enroll(input: WireObject) {
    const result = await cloud.enroll(input);
    if (preview || input.existing) return result;
    // A new owner or invitee has not opted into saving their password.
    try {
      await write(() => persist({ origin: originOf(input.origin), remember: false }));
    } catch {
      try {
        await forget();
      } catch {
        return { ...result, warning: 'Не удалось удалить прежние данные входа.' };
      }
    }
    return result;
  }

  return { hint, login, forget, enroll, restore, setRestore, close };
}

module.exports = { createLogin };
