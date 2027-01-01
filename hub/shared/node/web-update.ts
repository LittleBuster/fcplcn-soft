/**
 * @file web-update.ts
 * @brief One-use signals to the host updater. The same protocol serves isolated hub and cloud installations.
 */
import { mkdirSync, readFileSync, rmdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import type { WebUpdate } from '../web-update.js';

interface HostUpdateConfig {
  role: 'hub' | 'cloud';
  webUpdateDir?: string;
  release?: string;
  version?: string;
  demo?: boolean;
  holdMaintenance?: () => () => void;
}

/** @brief Report a failure from the host update service. */
export class WebUpdateError extends Error {
  /** @brief Preserve the response status of a rejected host update request. */
  constructor(
    message: string,
    readonly statusCode = 409,
  ) {
    super(message);
  }
}

const states = new Set<WebUpdate['status']>([
  'checking',
  'current',
  'available',
  'updating',
  'done',
  'error',
]);
const hash = /^[a-f0-9]{40}$/;
const number = /^\d+\.\d+\.\d+$/;
const token = /^[a-f0-9]{32}$/;
type Report = { view: WebUpdate; nonce?: string };

/** @brief Coordinate update requests and read installer status. */
export class HostUpdates {
  private sending = false;
  private unlock?: () => void;
  private timer?: NodeJS.Timeout;
  private lastCheck = 0;

  /** @brief Retain the update lock while a replacement container is undergoing health checks. */
  constructor(private readonly config: HostUpdateConfig) {
    // A replacement container can be running while Compose is still testing its health.
    if (config.webUpdateDir && this.read().view.status === 'updating') this.lock();
  }

  /** @brief Check whether an update operation is underway. */
  get busy() {
    return Boolean(this.unlock);
  }

  /** @brief Reserve exclusive access to the updater. */
  private lock() {
    if (!this.config.holdMaintenance) return;
    this.unlock = this.config.holdMaintenance();
    this.timer = setInterval(() => {
      if (!this.sending && this.read().view.status !== 'updating') this.close();
    }, 2000).unref();
  }

  /** @brief Release resources used by the updater. */
  close() {
    clearInterval(this.timer);
    this.unlock?.();
    this.unlock = undefined;
  }

  /** @brief Load the installer’s last reported state. */
  private read(): Report {
    const current = this.config.release ?? '';
    const installed = this.config.version;
    const cloud = this.config.role === 'cloud';
    const dir = this.config.webUpdateDir;
    if (!dir)
      return {
        view: {
          status: 'disabled',
          current,
          message: cloud
            ? 'Для обновлений через панель один раз обновите облако через install.sh.'
            : this.config.demo
              ? 'Обновление доступно на установленном хабе.'
              : 'Для обновлений через панель один раз обновите хаб через install.sh.',
        },
      };
    try {
      const file = join(dir, 'status', 'state.json');
      const info = statSync(file);
      if (Date.now() - info.mtimeMs > 45000 || info.size > 8192) throw Error();
      const raw = JSON.parse(readFileSync(file, 'utf8'));
      // Only the original hub agent published reports without an explicit role.
      const role = raw.role === undefined ? 'hub' : raw.role;
      if (
        role !== this.config.role ||
        !states.has(raw.status) ||
        typeof raw.nonce !== 'string' ||
        !token.test(raw.nonce) ||
        (raw.status !== 'updating' && raw.current !== current) ||
        (raw.status === 'updating' && raw.current !== current && raw.version !== current) ||
        (['available', 'updating', 'done'].includes(raw.status) &&
          (typeof raw.version !== 'string' || !hash.test(raw.version))) ||
        (raw.status === 'done' && raw.version !== current)
      )
        throw Error();
      const view: WebUpdate = { status: raw.status, current };
      const currentVersion =
        installed || (raw.current === current ? raw.currentVersion : raw.availableVersion);
      if (typeof currentVersion === 'string' && number.test(currentVersion))
        view.currentVersion = currentVersion;
      if (typeof raw.availableVersion === 'string' && number.test(raw.availableVersion))
        view.availableVersion = raw.availableVersion;
      if (typeof raw.version === 'string' && hash.test(raw.version)) view.version = raw.version;
      if (typeof raw.repository === 'string' && /^[\w.-]+\/[\w.-]+$/.test(raw.repository))
        view.repository = raw.repository;
      if (typeof raw.message === 'string') view.message = raw.message.slice(0, 512);
      if (Number.isFinite(raw.progress)) view.progress = Math.min(100, Math.max(0, raw.progress));
      if (typeof raw.checkedAt === 'string') view.checkedAt = raw.checkedAt;
      if (typeof raw.job === 'string' && token.test(raw.job)) view.job = raw.job;
      return { view, nonce: raw.nonce };
    } catch {
      return {
        view: {
          current,
          currentVersion: installed,
          status: 'disabled',
          message: cloud
            ? 'Служба обновлений облака недоступна. Проверьте её запуск на сервере.'
            : 'Служба обновлений хаба недоступна. Проверьте её запуск на компьютере хаба.',
        },
      };
    }
  }

  /** @brief Expose update status without private installer details. */
  status() {
    return this.read().view;
  }

  /** @brief Request a release check or installation of the specified version. */
  async request(action: 'install' | 'check', version: unknown): Promise<WebUpdate> {
    const { view, nonce } = this.read();
    const dir = this.config.webUpdateDir;
    if (!dir || !nonce) throw new WebUpdateError(view.message || 'Обновления недоступны');
    if (this.sending || this.busy || view.status === 'updating' || view.status === 'checking')
      throw new WebUpdateError('Дождитесь окончания текущей операции.');
    if (action === 'install') {
      if (view.status !== 'available' || version !== view.version || !hash.test(view.version!))
        throw new WebUpdateError('Список обновлений изменился. Проверьте версию ещё раз.');
      this.lock();
    } else {
      if (Date.now() - this.lastCheck < 15000)
        throw new WebUpdateError('Повторите проверку через 15 секунд.', 429);
      this.lastCheck = Date.now();
    }
    const signal = join(dir, 'requests', action + '-' + nonce);
    this.sending = true;
    try {
      // mkdir is an atomic one-shot signal. No user-supplied data is written to the host.
      mkdirSync(signal);
      try {
        for (let i = 0; i < 60; i++) {
          await wait(100);
          const next = this.read();
          if (next.nonce && next.nonce !== nonce) {
            if (action === 'check' || next.view.job === nonce) return next.view;
            break;
          }
        }
      } finally {
        try {
          rmdirSync(signal);
        } catch {}
      }
      throw Error();
    } catch {
      if (action === 'install') this.close();
      throw new WebUpdateError(
        'Служба обновлений не подтвердила запрос. Проверьте состояние сервера.',
      );
    } finally {
      this.sending = false;
    }
  }
}
