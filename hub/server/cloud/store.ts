/**
 * @file store.ts
 * @brief Private, atomic cloud pairing credentials. Defaults never open an external connection.
 */
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  openSync,
  closeSync,
  fsyncSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { cloudHubId, cloudObject, type CloudClaim } from '../../shared/cloud.js';

export interface CloudSettings {
  version: 1;
  revision: number;
  installationId: string;
  enabled: boolean;
  url: string;
  name: string;
  claim: CloudClaim | null;
  pendingPair?: { origin: string; codeHash: string; proof: string };
}
/** @brief Report an invalid cloud link or rejected pairing response. */
export class HubCloudError extends Error {
  /** @brief Preserve the HTTP status of a hub-to-cloud configuration failure. */
  constructor(
    message: string,
    readonly statusCode = 400,
  ) {
    super(message);
  }
}
/** @brief Validate and normalize a configured cloud origin. */
export function checkedCloudOrigin(value: unknown, allowInsecureLoopback = false): string {
  if (typeof value !== 'string' || value.length > 512)
    throw new HubCloudError('Укажите HTTPS-адрес облака');
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new HubCloudError('Укажите HTTPS-адрес облака');
  }
  if (
    url.username ||
    url.password ||
    url.hash ||
    url.search ||
    !['', '/'].includes(url.pathname) ||
    (url.protocol !== 'https:' &&
      !(
        allowInsecureLoopback &&
        url.protocol === 'http:' &&
        ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
      ))
  )
    throw new HubCloudError('Нужен корневой HTTPS-адрес облака');
  return url.origin;
}
/** @brief Verify pairing response fields before storing a new link. */
export function checkedClaim(value: unknown, allowInsecureLoopback = false): CloudClaim {
  if (
    !cloudObject(value) ||
    value.protocolVersion !== 1 ||
    !cloudHubId(value.hubId) ||
    typeof value.homeId !== 'string' ||
    !/^[a-zA-Z0-9_-]{1,80}$/.test(value.homeId) ||
    !cloudObject(value.broker) ||
    value.broker.username !== value.hubId ||
    typeof value.broker.password !== 'string' ||
    value.broker.password.length < 32 ||
    value.broker.password.length > 256 ||
    typeof value.broker.brokerUrl !== 'string' ||
    (value.broker.ca !== undefined &&
      (typeof value.broker.ca !== 'string' || value.broker.ca.length > 32768))
  )
    throw new HubCloudError('Облако вернуло некорректные параметры подключения', 502);
  let broker: URL;
  try {
    broker = new URL(value.broker.brokerUrl);
  } catch {
    throw new HubCloudError('Облако вернуло некорректный адрес брокера', 502);
  }
  if (
    broker.username ||
    broker.password ||
    broker.hash ||
    broker.search ||
    broker.pathname ||
    (broker.protocol !== 'mqtts:' &&
      !(
        allowInsecureLoopback &&
        broker.protocol === 'mqtt:' &&
        ['localhost', '127.0.0.1', '[::1]'].includes(broker.hostname)
      ))
  )
    throw new HubCloudError('Облачный брокер должен использовать TLS', 502);
  return structuredClone(value) as unknown as CloudClaim;
}
/** @brief Keep private cloud pairing data separate from operator-facing state. */
export class HubCloudStore {
  readonly path: string;
  private value: CloudSettings = {
    version: 1,
    revision: 1,
    installationId: randomUUID(),
    enabled: false,
    url: '',
    name: 'FCPLCn Хаб',
    claim: null,
  };
  private failure: string | null = null;
  /** @brief Load the local cloud binding from the protected data directory. */
  constructor(
    directory: string,
    private readonly allowInsecureLoopback = false,
  ) {
    this.path = join(directory, 'cloud.json');
    try {
      mkdirSync(directory, { recursive: true, mode: 0o700 });
      let stat;
      try {
        stat = lstatSync(this.path);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
        throw error;
      }
      if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 65536) throw new Error('invalid');
      const value = JSON.parse(readFileSync(this.path, 'utf8')) as unknown;
      if (
        !cloudObject(value) ||
        value.version !== 1 ||
        !Number.isSafeInteger(value.revision) ||
        Number(value.revision) < 1 ||
        Number(value.revision) > 0xffffffff ||
        typeof value.installationId !== 'string' ||
        !/^[a-zA-Z0-9_-]{1,96}$/.test(value.installationId) ||
        typeof value.enabled !== 'boolean' ||
        typeof value.name !== 'string' ||
        value.name.length > 96 ||
        typeof value.url !== 'string' ||
        (value.enabled && !value.claim)
      )
        throw new Error('invalid');
      if (value.url) checkedCloudOrigin(value.url, allowInsecureLoopback);
      if (value.claim) checkedClaim(value.claim, allowInsecureLoopback);
      if (value.pendingPair !== undefined) {
        const pending = value.pendingPair;
        if (
          value.claim ||
          !cloudObject(pending) ||
          pending.origin !== checkedCloudOrigin(pending.origin, allowInsecureLoopback) ||
          typeof pending.codeHash !== 'string' ||
          !/^[a-f0-9]{64}$/.test(pending.codeHash) ||
          typeof pending.proof !== 'string' ||
          !/^[A-Za-z0-9_-]{43}$/.test(pending.proof)
        )
          throw new Error('invalid pending claim');
      }
      this.value = value as unknown as CloudSettings;
      chmodSync(this.path, 0o600);
    } catch {
      this.failure =
        'Не удалось прочитать настройки облака. Подключение остановлено; файл сохранён.';
    }
  }
  /** @brief Report the most recent cloud storage problem. */
  get error(): string | null {
    return this.failure;
  }
  /** @brief Check whether persisted connection settings can be used. */
  private healthy(): void {
    if (this.failure) throw new HubCloudError(this.failure, 503);
  }
  /** @brief Persist and publish a new link state. */
  private commit(next: CloudSettings, retryPairing = false): void {
    this.healthy();
    const temporary = this.path + '.' + randomUUID() + '.tmp';
    let descriptor: number | undefined;
    try {
      descriptor = openSync(temporary, 'wx', 0o600);
      writeFileSync(descriptor, JSON.stringify(next) + '\n');
      fsyncSync(descriptor);
      closeSync(descriptor);
      descriptor = undefined;
      renameSync(temporary, this.path);
      const parent = openSync(dirname(this.path), 'r');
      try {
        fsyncSync(parent);
      } finally {
        closeSync(parent);
      }
      this.value = next;
    } catch {
      if (descriptor !== undefined) closeSync(descriptor);
      try {
        unlinkSync(temporary);
      } catch {
        /* An absent temporary file is already cleaned. */
      }
      // The proof was already saved before the cloud call. Keep the staged settings
      // available so a temporary failure during the final save can be retried.
      if (retryPairing)
        throw new HubCloudError('Не удалось сохранить привязку. Повторите с тем же кодом.', 503);
      this.failure = 'Не удалось сохранить настройки облака. Подключение остановлено.';
      throw new HubCloudError(this.failure, 503);
    }
  }
  /** @brief Read connection settings including private broker details. */
  privateConfig(): CloudSettings {
    const value = structuredClone(this.value);
    if (this.failure) {
      value.enabled = false;
      value.claim = null;
    }
    return value;
  }
  /** @brief Prepare a new pairing attempt before network I/O. */
  stagePairing(origin: string, code: string): string {
    this.healthy();
    const codeHash = createHash('sha256')
      .update(code.replaceAll('-', '').toUpperCase())
      .digest('hex');
    const prior = this.value.pendingPair;
    if (prior?.origin === origin && prior.codeHash === codeHash) return prior.proof;
    const proof = randomBytes(32).toString('base64url');
    this.commit({ ...this.value, pendingPair: { origin, codeHash, proof } });
    return proof;
  }
  /** @brief Project cloud link status without credentials. */
  publicConfig() {
    const value = this.value;
    return {
      revision: value.revision,
      enabled: !this.failure && value.enabled,
      url: value.url,
      paired: Boolean(value.claim),
      hubId: value.claim?.hubId || '',
      homeId: value.claim?.homeId || '',
      name: value.name,
    };
  }
  /** @brief Claim a home pairing code and persist the assigned connection. */
  pair(url: string, claim: unknown, name: string): void {
    this.healthy();
    const checked = checkedClaim(claim, this.allowInsecureLoopback);
    const next = {
      ...this.value,
      revision: this.value.revision + 1,
      enabled: true,
      url: checkedCloudOrigin(url, this.allowInsecureLoopback),
      claim: checked,
      name: name.slice(0, 96) || this.value.name,
    };
    delete next.pendingPair;
    this.commit(next, Boolean(this.value.pendingPair));
  }
  /** @brief Save changes to an existing cloud connection. */
  update(body: unknown): void {
    this.healthy();
    if (
      !cloudObject(body) ||
      Object.keys(body).some((key) => !['baseRevision', 'enabled'].includes(key)) ||
      typeof body.enabled !== 'boolean' ||
      !Number.isSafeInteger(body.baseRevision)
    )
      throw new HubCloudError('Укажите ревизию и состояние подключения');
    if (body.baseRevision !== this.value.revision)
      throw new HubCloudError('Настройки облака изменены. Обновите страницу.', 409);
    if (this.value.revision >= 0xffffffff)
      throw new HubCloudError('Исчерпан номер ревизии настроек облака', 409);
    if (body.enabled && !this.value.claim)
      throw new HubCloudError('Сначала привяжите хаб к дому в облаке');
    this.commit({ ...this.value, revision: this.value.revision + 1, enabled: body.enabled });
  }
  /** @brief Clear only the association that was active when the unlink began. */
  disconnect(expected: CloudSettings): void {
    this.healthy();
    // Staging a claim persists its proof without advancing the public revision.
    if (
      expected.revision !== this.value.revision ||
      expected.claim?.hubId !== this.value.claim?.hubId ||
      expected.pendingPair?.proof !== this.value.pendingPair?.proof
    )
      throw new HubCloudError('Настройки облака изменены. Обновите страницу.', 409);
    const next = {
      ...this.value,
      revision: this.value.revision + 1,
      enabled: false,
      claim: null,
    };
    delete next.pendingPair;
    this.commit(next);
  }
}
