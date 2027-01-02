/**
 * @file management.ts
 * @brief Bounded, private configuration RPC; no stored commands or automatic retries.
 */
import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import type { EngineSnapshot, ServiceReply } from '../engine-types.js';
import type { ManagementReply, ManagementRequest } from '../../shared/types.js';

const MAX_REQUEST = 40 * 1024;
const MAX_REPLY = 64 * 1024;
const MAX_QUEUE = 8;
const reads = new Set([
  '/config',
  '/config-storage',
  '/status',
  '/board-profiles',
  '/hardware',
  '/controllers',
  '/config/backup',
  '/firmware',
  '/network/rs485/diagnostics',
]);
const writes = new Set([
  '/config',
  '/config-storage',
  '/config/restore',
  '/config/factory-reset',
  '/hardware/relay',
  '/hardware/scan',
  '/user',
  '/time',
  '/reboot',
  '/firmware/begin',
  '/firmware/chunk',
  '/firmware/finish',
  '/firmware/abort',
  '/network/rs485/probe',
]);

/** Keep the private service surface identical to the explicit PLC service API. */
export function serviceRoute(method: string, path: string): boolean {
  if (method === 'GET')
    return (
      reads.has(path) ||
      /^\/controllers\/(sockets|lights|meteo|thermostats|security|tanks|irrigation|buttons|leaks|heating|power)$/.test(
        path,
      )
    );
  return (
    method === 'POST' &&
    (writes.has(path) ||
      /^\/controllers\/(sockets|lights|meteo|thermostats|security|tanks|irrigation|buttons|leaks|heating|power)$/.test(
        path,
      ) ||
      /^\/controllers\/(sockets|lights)\/state$/.test(path) ||
      [
        '/controllers/thermostats/enabled',
        '/controllers/tanks/enabled',
        '/controllers/irrigation/enabled',
        '/controllers/heating/enabled',
        '/controllers/leaks/valve',
      ].includes(path) ||
      path === '/controllers/security/armed' ||
      path === '/controllers/meteo/scan' ||
      path === '/controllers/security/scan')
  );
}

/** @brief Associate a PLC management failure with its response status. */
export class ManagementError extends Error {
  /** @brief Distinguish a rejected request from one whose result is still unknown. */
  constructor(
    message: string,
    readonly statusCode = 503,
    readonly unknown = false,
  ) {
    super(message);
  }
}

interface Entry {
  deviceId: string;
  bootId: string;
  generation?: number;
  requestId: string;
  method: 'GET' | 'POST';
  path: string;
  body?: Record<string, unknown>;
  expires: number;
  sequence: number;
  sent: boolean;
  resolve(reply: ServiceReply): void;
  reject(error: Error): void;
  timer: ReturnType<typeof setTimeout>;
  signal?: AbortSignal;
  admit?: (snapshot: EngineSnapshot) => void;
  abort(): void;
}

/** @brief Coordinate time-limited management operations for each connected PLC. */
export class ManagementClient {
  private readonly queues = new Map<string, Entry[]>();
  private readonly sequences = new Map<string, { bootId: string; sequence: number }>();
  /** @brief Supply device snapshots, request transport and the clock for operation timeouts. */
  constructor(
    private readonly snapshot: () => EngineSnapshot,
    private readonly publish: (
      deviceId: string,
      request: ManagementRequest,
      expiry: number,
    ) => Promise<void>,
    private readonly timeoutMs = 8000,
    private readonly now = () => performance.now(),
  ) {}

  /** @brief Check whether the PLC has a pending management operation. */
  busy(deviceId: string): boolean {
    return Boolean(this.queues.get(deviceId)?.length);
  }

  /** @brief Queue a bounded operation subject to admission and cancellation. */
  request(
    deviceId: string,
    method: 'GET' | 'POST',
    path: string,
    body?: Record<string, unknown>,
    signal?: AbortSignal,
    budgetMs?: number,
    admit?: (snapshot: EngineSnapshot) => void,
  ): Promise<ServiceReply> {
    const timeoutMs =
      budgetMs === undefined ? this.timeoutMs : Math.min(this.timeoutMs, Math.floor(budgetMs));
    if (!Number.isFinite(timeoutMs) || timeoutMs < 250)
      return Promise.reject(new ManagementError('Срок запроса истёк до отправки', 408));
    const expires = this.now() + timeoutMs;
    if (!serviceRoute(method, path))
      return Promise.reject(new ManagementError('Метод настройки PLC не поддерживается', 404));
    const snapshot = this.snapshot(),
      device = snapshot.devices.find((entry) => entry.id === deviceId);
    if (
      !snapshot.broker.connected ||
      !device?.online ||
      !device.bootId ||
      device.uptimeSec === null
    )
      return Promise.reject(new ManagementError('Нет свежей связи с PLC. Настройки не отправлены'));
    if (!device.management?.supported)
      return Promise.reject(
        new ManagementError(
          'Обновите прошивку PLC: настройка через хаб ещё не поддерживается',
          426,
        ),
      );
    if (signal?.aborted)
      return Promise.reject(new ManagementError('Запрос отменён до отправки', 499));
    if (method === 'GET' && body !== undefined)
      return Promise.reject(new ManagementError('Чтение настроек не принимает тело запроса', 400));
    if (body !== undefined && (!body || typeof body !== 'object' || Array.isArray(body)))
      return Promise.reject(new ManagementError('Нужен объект настроек', 400));
    const queue = this.queues.get(deviceId) || [];
    if (
      queue.length >= MAX_QUEUE ||
      [...this.queues.values()].reduce((count, rows) => count + rows.length, 0) >= 128
    )
      return Promise.reject(
        new ManagementError('PLC занят. Повторите после завершения текущей операции', 429),
      );
    let copied: Record<string, unknown> | undefined;
    try {
      if (body !== undefined) {
        const text = JSON.stringify(body);
        if (Buffer.byteLength(text) > MAX_REQUEST - 512) throw new Error('size');
        copied = JSON.parse(text) as Record<string, unknown>;
      }
    } catch {
      return Promise.reject(
        new ManagementError('Настройки слишком велики или имеют неверный формат', 413),
      );
    }
    const delay = Math.ceil(expires - this.now());
    if (delay < 250 || signal?.aborted)
      return Promise.reject(new ManagementError('Срок запроса истёк до отправки', 408));
    return new Promise<ServiceReply>((resolve, reject) => {
      const entry: Entry = {
        deviceId,
        bootId: device.bootId!,
        generation: device.connectionGeneration,
        requestId: randomUUID(),
        method,
        path,
        body: copied,
        expires,
        sequence: 0,
        sent: false,
        resolve,
        reject,
        timer: setTimeout(
          () =>
            this.fail(
              entry,
              new ManagementError(
                entry.sent
                  ? 'PLC не подтвердил операцию. Загрузите актуальные настройки перед повтором'
                  : 'PLC занят: запрос истёк до отправки',
                entry.sent ? 504 : 503,
                entry.sent && entry.method === 'POST',
              ),
            ),
          delay,
        ),
        signal,
        admit,
        abort: () =>
          this.fail(
            entry,
            new ManagementError(
              entry.sent
                ? 'Запрос отменён; результат операции неизвестен'
                : 'Запрос отменён до отправки',
              499,
              entry.sent && entry.method === 'POST',
            ),
          ),
      };
      queue.push(entry);
      this.queues.set(deviceId, queue);
      signal?.addEventListener('abort', entry.abort, { once: true });
      if (queue.length === 1) this.dispatch(entry);
    });
  }

  /** Accept only a live, fully correlated private reply. Its data never enters telemetry. */
  receive(deviceId: string, payload: Uint8Array | string, retained = false): void {
    if (retained || Buffer.byteLength(payload) > MAX_REPLY) return;
    const entry = this.queues.get(deviceId)?.[0];
    if (!entry?.sent) return;
    let reply: ManagementReply;
    try {
      reply = JSON.parse(
        typeof payload === 'string' ? payload : Buffer.from(payload).toString('utf8'),
      ) as ManagementReply;
    } catch {
      return;
    }
    if (
      !reply ||
      reply.schemaVersion !== 1 ||
      reply.requestId !== entry.requestId ||
      reply.bootId !== entry.bootId ||
      reply.sequence !== entry.sequence ||
      !Number.isInteger(reply.status) ||
      reply.status < 200 ||
      reply.status > 599 ||
      !reply.data ||
      typeof reply.data !== 'object'
    )
      return;
    if (this.now() >= entry.expires) {
      this.fail(
        entry,
        new ManagementError(
          'Ответ PLC пришёл после срока запроса; проверьте актуальные настройки',
          504,
          entry.method === 'POST',
        ),
      );
      return;
    }
    this.remove(entry);
    entry.resolve({ ...reply, connectionGeneration: entry.generation });
  }

  /** Reboots/offline observations cancel queued work instead of moving it onto a new boot. */
  observe(liveBootId: (deviceId: string, generation?: number) => string | undefined): void {
    for (const [id, entries] of this.queues) {
      const bootId = liveBootId(id, entries[0].generation);
      for (const entry of [...entries])
        if (bootId !== entry.bootId)
          this.fail(
            entry,
            new ManagementError(
              'Связь с PLC потеряна или PLC перезапущен. Запрос не будет повторён',
              503,
              entry.sent && entry.method === 'POST',
            ),
          );
    }
  }

  /** @brief Fail outstanding requests on broker loss. */
  disconnect(): void {
    for (const entries of [...this.queues.values()])
      for (const entry of [...entries])
        this.fail(
          entry,
          new ManagementError(
            'Связь с брокером потеряна. Запрос не будет повторён',
            503,
            entry.sent && entry.method === 'POST',
          ),
        );
  }

  /** @brief Publish a queued operation within its remaining time budget. */
  private dispatch(entry: Entry): void {
    const snapshot = this.snapshot(),
      device = snapshot.devices.find((device) => device.id === entry.deviceId);
    if (
      !snapshot.broker.connected ||
      !device?.online ||
      device.bootId !== entry.bootId ||
      device.connectionGeneration !== entry.generation ||
      device.uptimeSec === null ||
      entry.expires - this.now() < 250
    ) {
      this.fail(
        entry,
        new ManagementError('PLC недоступен или срок запроса истёк. Настройки не отправлены'),
      );
      return;
    }
    try {
      // Scene safety predicates must be checked when a queued request actually leaves the hub.
      entry.admit?.(snapshot);
    } catch (error) {
      this.fail(entry, error instanceof Error ? error : new ManagementError('Запрос заблокирован'));
      return;
    }
    const reserved = this.sequences.get(entry.deviceId);
    const sequence =
      Math.max(
        reserved?.bootId === entry.bootId ? reserved.sequence : 0,
        device.management?.sequence || 0,
      ) + 1;
    if (sequence > 0xffff_ffff) {
      this.fail(entry, new ManagementError('Исчерпан счётчик настройки; перезапустите PLC', 409));
      return;
    }
    // An admission callback may do synchronous work while the timeout is pending.
    const remaining = Math.floor(entry.expires - this.now());
    if (remaining < 250 || entry.signal?.aborted) {
      this.fail(entry, new ManagementError('Срок запроса истёк до отправки', 408));
      return;
    }
    const packet: ManagementRequest = {
      schemaVersion: 1,
      requestId: entry.requestId,
      bootId: entry.bootId,
      sequence,
      expiresAtUptimeMs: device.uptimeSec * 1000 + remaining,
      method: entry.method,
      path: entry.path,
      ...(entry.body !== undefined ? { body: entry.body } : {}),
    };
    if (Buffer.byteLength(JSON.stringify(packet)) > MAX_REQUEST) {
      this.fail(entry, new ManagementError('Настройки превышают размер пакета PLC', 413));
      return;
    }
    this.sequences.set(entry.deviceId, { bootId: entry.bootId, sequence });
    entry.sequence = sequence;
    entry.sent = true;
    void this.publish(entry.deviceId, packet, Math.max(1, Math.ceil(remaining / 1000))).catch(() =>
      this.fail(
        entry,
        new ManagementError(
          'Отправка не подтверждена. Загрузите актуальную конфигурацию; автоматического повтора нет',
          503,
          entry.method === 'POST',
        ),
      ),
    );
  }

  /** @brief Reject one pending exchange with its original failure. */
  private fail(entry: Entry, error: Error): void {
    if (!this.queues.get(entry.deviceId)?.includes(entry)) return;
    this.remove(entry);
    entry.reject(error);
  }

  /** @brief Release the pending slot and cancellation handlers. */
  private remove(entry: Entry): void {
    const queue = this.queues.get(entry.deviceId);
    if (!queue) return;
    const first = queue[0] === entry;
    const index = queue.indexOf(entry);
    if (index < 0) return;
    queue.splice(index, 1);
    clearTimeout(entry.timer);
    entry.signal?.removeEventListener('abort', entry.abort);
    if (!queue.length) this.queues.delete(entry.deviceId);
    else if (first) {
      const next = queue[0];
      queueMicrotask(() => {
        if (this.queues.get(entry.deviceId)?.[0] === next && !next.sent) this.dispatch(next);
      });
    }
  }
}
