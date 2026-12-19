'use strict';

const { randomUUID } = require('node:crypto');
const { mkdir, readFile, rename, rm, writeFile } = require('node:fs/promises');
const { join } = require('node:path');
const { ClientError, originOf } = require('./cloud.cjs');

// Keep one successful login in the main process. The renderer only gets a
// username and a flag telling it whether an empty field can use that password.
function createLogin({ directory, storage, cloud, platform = process.platform, preview = false }) {
  const file = join(directory, 'cloud-login.json');

  async function available() {
    if (!(await storage.isAsyncEncryptionAvailable())) return false;
    return (
      platform !== 'linux' ||
      ['gnome_libsecret', 'kwallet', 'kwallet5', 'kwallet6'].includes(
        storage.getSelectedStorageBackend(),
      )
    );
  }

  async function saved() {
    if (preview) return {};
    let data;
    try {
      data = JSON.parse(await readFile(file, 'utf8'));
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      // Older versions remembered just the HTTPS address.
      try {
        return { origin: originOf(await readFile(join(directory, 'cloud-origin.txt'), 'utf8')) };
      } catch {
        return {};
      }
    }
    const origin = originOf(data.origin);
    if (!data.encrypted) return { origin, remember: data.remember };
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
      const { origin, username, password, remember } = await saved();
      return { origin, username, remember: remember !== false, saved: !!password };
    } catch {
      throw new ClientError('Не удалось прочитать сохранённые данные. Введите их заново.');
    }
  }

  async function persist(data) {
    const temp = file + '.' + randomUUID();
    await mkdir(directory, { recursive: true, mode: 0o700 });
    try {
      await writeFile(temp, JSON.stringify(data), { flag: 'wx', mode: 0o600 });
      await rename(temp, file);
    } finally {
      await rm(temp, { force: true });
    }
  }

  async function forget() {
    if (preview) return;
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

  async function login(input) {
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
    const record = { origin, remember: input.remember === true };
    let warning;
    if (record.remember && password) {
      try {
        if (!(await available())) throw new Error('Storage unavailable');
        const bytes = await storage.encryptStringAsync(
          JSON.stringify({ origin, username, password }),
        );
        record.encrypted = bytes.toString('base64');
      } catch {
        warning = 'Защищённое хранилище недоступно. Логин и пароль не сохранены.';
      }
    }
    try {
      await persist(record);
    } catch {
      warning = 'Не удалось сохранить настройки входа.';
      await forget().catch(() => {
        warning = 'Не удалось удалить прежние данные входа.';
      });
    }
    return warning ? { ...result, warning } : result;
  }

  return { hint, login, forget };
}

module.exports = { createLogin };
