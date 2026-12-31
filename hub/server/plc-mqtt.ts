/**
 * @file plc-mqtt.ts
 * @brief Manage local Mosquitto accounts and isolated demo credentials.
 */
import { spawn } from 'node:child_process';
import { pbkdf2, randomBytes } from 'node:crypto';
import { open, readFile, rename, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { connect } from 'mqtt';

const derive = promisify(pbkdf2);
const usernamePattern = /^[A-Za-z0-9_-]{1,64}$/;
const sharedPrefix = '# fcplcn-shared-account:';

interface IssuedPlcCredentials {
  deviceId: string;
  username: string;
  password: string;
}

/** @brief Derive a broker username for one PLC. */
function accountName(row: string): string {
  const end = row.indexOf(':');
  return end > 0 && !row.startsWith('#') ? row.slice(0, end).trim() : '';
}

/** @brief Parse individual rows of the broker password file. */
function passwordRows(contents: string): string[] {
  return contents ? contents.replace(/\n$/, '').split('\n') : [];
}

/** @brief Identify a shared PLC broker account. */
function sharedName(rows: string[]): string | null {
  const records = rows.filter((row) => row.startsWith(sharedPrefix));
  if (records.length !== 1) return null;
  const record = records[0].slice(sharedPrefix.length);
  const match = /^([A-Za-z0-9_-]{1,64}):\$7\$20000\$[A-Za-z0-9+/]{16}\$[A-Za-z0-9+/]{86}==$/.exec(
    record,
  );
  return match && !rows.some((row) => accountName(row) === match[1]) ? match[1] : null;
}

/** @brief Build a broker password entry for the selected account. */
async function passwordRecord(username: string, password: string): Promise<string> {
  // Mosquitto 2.0 password file format: PBKDF2-HMAC-SHA512, 12-byte salt, 64-byte hash.
  const iterations = 20_000;
  const salt = randomBytes(12);
  const hash = await derive(password, salt, iterations, 64, 'sha512');
  return `${username}:$7$${iterations}$${salt.toString('base64')}$${hash.toString('base64')}`;
}

/** @brief Report a broker account management failure. */
export class PlcMqttError extends Error {
  /** @brief Preserve the API status when PLC broker account management fails. */
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

/** @brief Maintain shared and individual PLC broker credentials. */
export class PlcMqttAccounts {
  private readonly passwordFile: string;
  private demoWritePending = false;

  /** @brief Keep simulator credentials separate from the broker password file. */
  constructor(
    private readonly options: { directory: string; hubUser: string; port: number } & (
      { mode: 'demo' } | { mode: 'broker'; brokerUrl: string }
    ),
  ) {
    this.passwordFile = join(
      options.directory,
      options.mode === 'demo' ? 'plc-mqtt.demo.passwords' : 'passwords',
    );
  }

  /** @brief Describe configured PLC broker access without passwords. */
  async snapshot() {
    const rows = passwordRows(await this.readPasswords());
    const username = sharedName(rows);
    const accounts = [...new Set(rows.map(accountName))]
      .filter((name) => usernamePattern.test(name) && name !== this.options.hubUser)
      .sort();
    return {
      enabled: true,
      port: this.options.port,
      accounts,
      shared: username ? { username } : null,
      ...(this.options.mode === 'demo' ? { simulated: true } : {}),
    };
  }

  /** @brief Provision an individual broker account for one PLC. */
  async issue(
    input: Record<string, unknown>,
    deliver?: (credentials: IssuedPlcCredentials) => Promise<void>,
  ) {
    const { deviceId, replace } = input;
    if (
      Object.keys(input).some((key) => key !== 'deviceId' && key !== 'replace') ||
      typeof deviceId !== 'string' ||
      !usernamePattern.test(deviceId) ||
      typeof replace !== 'boolean'
    )
      throw new PlcMqttError(
        400,
        'Введите deviceId PLC латиницей, цифрами, дефисами или подчёркиваниями.',
      );
    if (deviceId === this.options.hubUser)
      throw new PlcMqttError(400, 'Этот логин используется самим хабом.');

    return this.withWriteLock(async () => {
      const previous = await this.readPasswords();
      const rows = passwordRows(previous);
      if (sharedName(rows) === deviceId)
        throw new PlcMqttError(409, 'Этот логин уже используется для общего доступа MQTT.');
      const exists = rows.some((line) => accountName(line) === deviceId);
      if (exists !== replace)
        throw new PlcMqttError(
          409,
          exists
            ? 'Для этого PLC уже есть логин. Подтвердите смену пароля.'
            : 'Учётная запись PLC не найдена.',
        );
      const password = randomBytes(24).toString('base64url');
      const record = await passwordRecord(deviceId, password);
      const next = [...rows.filter((line) => accountName(line) !== deviceId), record];
      await this.applyPassword(previous, next, deviceId, password);
      const credentials = { deviceId, username: deviceId, password };
      try {
        await deliver?.(credentials);
      } catch (error) {
        await this.writePasswords(previous);
        throw error;
      }
      return credentials;
    });
  }

  /** @brief Revoke one device’s broker identity. */
  async revokeIndividual(deviceId: string): Promise<void> {
    if (!usernamePattern.test(deviceId) || deviceId === this.options.hubUser) return;
    await this.withWriteLock(async () => {
      const rows = passwordRows(await this.readPasswords());
      const remaining = rows.filter((line) => accountName(line) !== deviceId);
      if (remaining.length !== rows.length) await this.writePasswords(remaining.join('\n') + '\n');
    });
  }

  /** @brief Write replacement credentials for the shared account. */
  async saveShared(input: Record<string, unknown>) {
    const { username, password } = input;
    if (
      Object.keys(input).some((key) => key !== 'username' && key !== 'password') ||
      typeof username !== 'string' ||
      !usernamePattern.test(username)
    )
      throw new PlcMqttError(
        400,
        'Введите общий логин латиницей, цифрами, дефисами или подчёркиваниями.',
      );
    if (
      typeof password !== 'string' ||
      password.length < 8 ||
      Buffer.byteLength(password) > 128 ||
      /[\x00-\x1f\x7f\ud800-\udfff]/u.test(password)
    )
      throw new PlcMqttError(
        400,
        'Укажите пароль от 8 символов до 128 байт без управляющих символов.',
      );
    if (username === this.options.hubUser)
      throw new PlcMqttError(400, 'Этот логин используется самим хабом.');

    return this.withWriteLock(async () => {
      const previous = await this.readPasswords();
      const rows = passwordRows(previous);
      if (rows.some((row) => accountName(row) === username))
        throw new PlcMqttError(409, 'Такой логин уже есть у отдельной учётной записи PLC.');
      const record = sharedPrefix + (await passwordRecord(username, password));
      const next = [...rows.filter((row) => !row.startsWith(sharedPrefix)), record];
      await this.applyPassword(previous, next, username, password);
      return { username };
    });
  }

  /** @brief Disable shared access while retaining individual accounts. */
  async disableShared() {
    return this.withWriteLock(async () => {
      const rows = passwordRows(await this.readPasswords());
      const next = rows.filter((row) => !row.startsWith(sharedPrefix));
      if (next.length !== rows.length) await this.writePasswords(next.join('\n') + '\n');
      return { ok: true };
    });
  }

  /** @brief Serialize changes to the broker password file. */
  async withWriteLock<T>(update: () => Promise<T>): Promise<T> {
    if (this.options.mode === 'demo') {
      if (this.demoWritePending)
        throw new PlcMqttError(409, 'Учётные записи MQTT обновляются. Повторите попытку.');
      this.demoWritePending = true;
      try {
        return await update();
      } finally {
        this.demoWritePending = false;
      }
    }

    const lockPath = join(this.options.directory, '.accounts.lock');
    try {
      // Create the file before invoking flock, including on a first upgrade
      // from a release that did not have web account management.
      const file = await open(lockPath, 'a', 0o660);
      await file.close();
    } catch {
      throw new PlcMqttError(503, 'Файл учётных записей MQTT недоступен для записи.');
    }
    // Keep the lock process alive for the entire write. Docker Desktop releases
    // a lock taken by a child on a passed descriptor when that child exits.
    const lock = spawn(
      'flock',
      ['-x', '-n', '-E', '75', lockPath, 'sh', '-c', 'echo ready; cat >/dev/null'],
      { stdio: ['pipe', 'pipe', 'ignore'] },
    );
    lock.stdin.on('error', () => {});
    const exited = new Promise<number | null>((resolve) => {
      lock.once('error', () => resolve(null));
      lock.once('close', resolve);
    });
    try {
      await new Promise<void>((resolve, reject) => {
        lock.stdout.once('data', () => resolve());
        void exited.then((code) =>
          reject(
            code === 75
              ? new PlcMqttError(409, 'Учётные записи MQTT обновляются. Повторите попытку.')
              : new PlcMqttError(503, 'Не удалось заблокировать файл MQTT.'),
          ),
        );
      });

      return await update();
    } finally {
      lock.stdin.end();
      await exited;
    }
  }

  /** @brief Install a broker password change. */
  private async applyPassword(
    previous: string,
    next: string[],
    username: string,
    password: string,
  ) {
    await this.writePasswords(next.join('\n') + '\n');
    if (this.options.mode === 'demo') return;
    const { brokerUrl } = this.options;
    let confirmed = false;
    try {
      const deadline = performance.now() + 5000;
      do {
        confirmed = await this.canConnect(brokerUrl, username, password);
        if (confirmed) return;
        await delay(200);
      } while (performance.now() < deadline);
    } finally {
      if (!confirmed) await this.writePasswords(previous);
    }
    throw new PlcMqttError(
      503,
      'Брокер не подтвердил пароль. Предыдущие учётные записи восстановлены.',
    );
  }

  /** @brief Read the current broker password entries. */
  private async readPasswords() {
    try {
      return await readFile(this.passwordFile, 'utf8');
    } catch (error) {
      if (this.options.mode === 'demo' && (error as NodeJS.ErrnoException).code === 'ENOENT')
        return '';
      throw new PlcMqttError(503, 'Файл учётных записей MQTT недоступен.');
    }
  }

  /** @brief Replace the password file with validated entries. */
  private async writePasswords(contents: string) {
    const temporary = join(this.options.directory, `.passwords.${randomBytes(12).toString('hex')}`);
    const permissions = this.options.mode === 'demo' ? 0o600 : 0o640;
    try {
      const file = await open(temporary, 'wx', permissions);
      try {
        // Compose uses Mosquitto's group so the broker can read the replacement.
        await file.chmod(permissions);
        await file.writeFile(contents, 'utf8');
        await file.sync();
      } finally {
        await file.close();
      }
      await rename(temporary, this.passwordFile);
    } catch {
      throw new PlcMqttError(503, 'Не удалось сохранить учётные записи MQTT.');
    } finally {
      await unlink(temporary).catch(() => {});
    }
  }

  /** @brief Verify that the selected broker credentials can establish a session. */
  private async canConnect(brokerUrl: string, username: string, password: string) {
    const probe = connect(brokerUrl, {
      clientId: `fcplcn-auth-${randomBytes(8).toString('hex')}`,
      username,
      password,
      clean: true,
      reconnectPeriod: 0,
      connectTimeout: 500,
    });
    try {
      return await new Promise<boolean>((resolve) => {
        probe.once('connect', () => resolve(true));
        probe.on('error', () => resolve(false));
        probe.once('close', () => resolve(false));
      });
    } finally {
      probe.end(true);
    }
  }
}
