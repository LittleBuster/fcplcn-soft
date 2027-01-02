/**
 * @file bot.ts
 * @brief Cancellable private-chat polling; checkpoints precede every possible PLC operation.
 */
import { log } from '../../shared/node/service-log.js';
import { formatTelegramMessage } from '../../shared/telegram-format.js';
import type { TelegramContact, TelegramRuntimeStatus } from '../../shared/telegram.js';
import {
  TelegramAPIError,
  TelegramClient,
  type TelegramReply,
  type TelegramTransport,
} from './client.js';
import { TelegramMenu, type TelegramActions } from './menu.js';
import { type HubTelegramStore, telegramChatId } from './store.js';
import { withActivity } from '../activity-context.js';
import { AlarmObservationRecorder } from './alarm-recorder.js';
import { plainMessage, type CloudNotificationTarget } from '../cloud/notifications.js';
import {
  alarmTokenHash,
  DemoTelegramAlarmStore,
  type TelegramAlarmAudience,
  type TelegramAlarmResult,
  type TelegramAlarmDeliveryStore,
  type TelegramAlarmStore,
} from './alerts.js';
export type { TelegramActions } from './menu.js';

export interface TelegramBotOptions {
  productName?: string;
  settingsLocation?: 'хаба' | 'облака';
  withChat?<T>(chat: TelegramChatContext, operation: () => Promise<T>): Promise<T>;
  /** Test-only transport injection; production always uses the official HTTPS Bot API. */
  transportFactory?: (token: string) => TelegramTransport;
  now?: () => number;
  backoffMs?: number;
  pollingTimeout?: number;
  settleMs?: number;
  alarms?: TelegramAlarmDeliveryStore;
  observationDirectory?: string;
  cloudNotificationTarget?: () => CloudNotificationTarget | undefined;
}
export interface TelegramChatContext {
  chatId: string;
  name: string;
  permitted(): boolean;
  signal: AbortSignal;
  resetMenus(): void;
}
interface Message {
  chatId: string;
  name: string;
  username: string;
  date: number;
  text: string;
}
interface Context {
  generation: number;
  revision: number;
  token: string;
  tokenHash: string;
  abort: AbortController;
  transport: TelegramTransport;
}
/** @brief Narrow a Telegram payload to a record. */
const object = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
/** @brief Normalize user-facing Telegram text. */
const safeText = (value: unknown, limit: number) =>
  typeof value === 'string' ? value.replace(/[\x00-\x1f\x7f]/g, ' ').slice(0, limit) : '';

/** @brief Trust only genuine human private messages; group membership never grants PLC access. */
function privateMessage(update: Record<string, unknown>): Message | null {
  const message = update.message;
  if (
    !object(message) ||
    !object(message.chat) ||
    !object(message.from) ||
    message.chat.type !== 'private' ||
    message.from.is_bot !== false ||
    !Number.isSafeInteger(message.chat.id) ||
    message.chat.id !== message.from.id ||
    !telegramChatId(String(message.chat.id)) ||
    !Number.isSafeInteger(message.date) ||
    Number(message.date) <= 0
  )
    return null;
  const name = [safeText(message.from.first_name, 96), safeText(message.from.last_name, 96)]
    .filter(Boolean)
    .join(' ');
  const username =
    typeof message.from.username === 'string' && /^[A-Za-z0-9_]{1,64}$/.test(message.from.username)
      ? message.from.username
      : '';
  return {
    chatId: String(message.chat.id),
    name,
    username,
    date: Number(message.date),
    text: typeof message.text === 'string' ? message.text.slice(0, 4096) : '',
  };
}

/** @brief Delay without preventing shutdown or configuration-revocation cancellation. */
function delay(milliseconds: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const complete = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', complete);
      resolve();
    };
    const timer = setTimeout(complete, milliseconds);
    signal.addEventListener('abort', complete, { once: true });
  });
}

/** @brief Check whether the configured store supports durable alarm recording. */
function canRecordAlarms(store: TelegramAlarmDeliveryStore): store is TelegramAlarmStore {
  return 'observe' in store && 'forgetDevice' in store;
}

/** @brief Own one generation of outgoing polling, with no command outbox or incoming webhook. */
export class TelegramBot {
  private generation = 0;
  private context: Context | null = null;
  private task: Promise<void> | null = null;
  private readonly menu: TelegramMenu;
  private readonly now: () => number;
  private readonly factory: (token: string) => TelegramTransport;
  private readonly denied = new Map<string, number>();
  private readonly alarms: TelegramAlarmDeliveryStore;
  private readonly recorder?: AlarmObservationRecorder;
  private observationAudience: TelegramAlarmAudience = { tokenHash: '', chatIds: [] };
  private alarmWrites: Promise<void> = Promise.resolve();
  private alarmTask: Promise<void> | null = null;
  private alarmTimer?: ReturnType<typeof setInterval>;
  private acceptingAlarms = true;
  private alarmStorageError = false;
  private status: TelegramRuntimeStatus = {
    state: 'disabled',
    botUsername: '',
    botName: '',
    lastPollAt: null,
    error: null,
  };

  /** @brief Configure the conversation menu, update clock and Telegram transport factory. */
  constructor(
    private readonly store: HubTelegramStore,
    actions: TelegramActions,
    private readonly options: TelegramBotOptions = {},
  ) {
    this.menu = new TelegramMenu(actions, options.settleMs, options.productName);
    this.now = options.now || Date.now;
    this.factory = options.transportFactory || ((token) => new TelegramClient(token));
    this.alarms = options.alarms || new DemoTelegramAlarmStore();
    if (canRecordAlarms(this.alarms))
      this.recorder = new AlarmObservationRecorder(this.alarms, {
        now: this.now,
        observationDirectory: options.observationDirectory,
        cloudNotificationTarget: options.cloudNotificationTarget,
        audience: () => {
          this.rememberObservationAudience();
          return this.observationAudience;
        },
      });
    this.rememberObservationAudience();
  }

  /** @brief Start the bot polling and delivery loop. */
  start(): void {
    this.acceptingAlarms = true;
    this.recorder?.start();
    this.reload();
  }

  /** @brief Invalidate old menus and queued work immediately when access or credentials change. */
  reload(): void {
    if (!this.acceptingAlarms) return;
    clearInterval(this.alarmTimer);
    this.alarmTimer = undefined;
    this.context?.abort.abort();
    this.context = null;
    this.generation++;
    this.menu.clear();
    this.denied.clear();
    const config = this.store.config();
    const audience = this.alarmAudience(config.token);
    this.rememberObservationAudience();
    if (!this.store.error && this.alarms.cancelRevoked)
      this.writeAlarms(() => this.alarms.cancelRevoked!(audience));
    this.status = {
      state: this.store.error ? 'error' : 'disabled',
      botUsername: '',
      botName: '',
      lastPollAt: null,
      error: this.store.error,
    };
    if (!config.enabled || !config.token || this.store.error) return;
    let transport: TelegramTransport;
    try {
      transport = this.factory(config.token);
    } catch {
      this.status = { ...this.status, state: 'error', error: 'Неверный формат токена Telegram' };
      return;
    }
    const context = {
      generation: this.generation,
      revision: config.revision,
      token: config.token,
      tokenHash: audience.tokenHash,
      abort: new AbortController(),
      transport,
    };
    this.context = context;
    this.alarmTimer = setInterval(() => void this.flushAlarms(), 2000).unref();
    this.status.state = 'connecting';
    this.task = this.loop(context).catch(() => {
      if (this.current(context))
        this.status = {
          ...this.status,
          state: 'error',
          error: this.store.error || 'Бот остановлен из-за ошибки подключения',
        };
    });
  }

  /** @brief Cancel outstanding bot work and release the active context. */
  async stop(): Promise<void> {
    this.acceptingAlarms = false;
    clearInterval(this.alarmTimer);
    this.alarmTimer = undefined;
    this.generation++;
    this.context?.abort.abort();
    this.context = null;
    this.menu.clear();
    this.denied.clear();
    const pending = this.task;
    this.task = null;
    this.status = { ...this.status, state: 'disabled', error: this.store.error };
    // Transport is required to honor its abort signal. The public HTTP transport always does.
    await Promise.all([pending, this.alarmWrites, this.recorder?.stop(), this.alarmTask]);
  }

  /** @brief Describe public bot configuration and runtime availability. */
  snapshot(): TelegramRuntimeStatus {
    return this.store.error
      ? { ...this.status, state: 'error', error: this.store.error }
      : { ...this.status };
  }

  /** @brief Accept a leak alarm for configured recipients. */
  async notifyLeaks(...args: Parameters<AlarmObservationRecorder['notifyLeaks']>) {
    await this.recorder?.notifyLeaks(...args);
    await this.flushAlarms();
  }

  /** @brief Accept an intrusion event and its optional photograph. */
  async notifySecurityAlarm(...args: Parameters<AlarmObservationRecorder['notifySecurityAlarm']>) {
    await this.recorder?.notifySecurityAlarm(...args);
    await this.flushAlarms();
  }

  /** @brief Accept a heating protection event. */
  async notifyHeatingAlarm(...args: Parameters<AlarmObservationRecorder['notifyHeatingAlarm']>) {
    await this.recorder?.notifyHeatingAlarm(...args);
    await this.flushAlarms();
  }

  /** @brief Accept a confirmed device link transition. */
  async notifyConnection(...args: Parameters<AlarmObservationRecorder['notifyConnection']>) {
    await this.recorder?.notifyConnection(...args);
    await this.flushAlarms();
  }

  /** @brief Accept a power monitoring alarm. */
  async notifyPowerAlarm(...args: Parameters<AlarmObservationRecorder['notifyPowerAlarm']>) {
    await this.recorder?.notifyPowerAlarm(...args);
    await this.flushAlarms();
  }

  /** @brief Resolve the currently authorized bot and chat recipients. */
  private alarmAudience(
    token: string | null,
    tokenHash = alarmTokenHash(token),
  ): TelegramAlarmAudience {
    return {
      tokenHash,
      chatIds: token ? this.store.config().chats.map(({ chatId }) => chatId) : [],
    };
  }

  /** @brief Retain the audience present when a transition was observed. */
  private rememberObservationAudience(): void {
    // PostgreSQL rechecks the audience before creating a delivery. Keep its last
    // known value for journaling while an unavailable store disables commands.
    if (this.store.error) return;
    const config = this.store.config();
    this.observationAudience = this.alarmAudience(config.enabled ? config.token : null);
  }

  /** @brief Report failure to persist pending alarms. */
  private reportAlarmStorageError() {
    if (!this.alarmStorageError)
      log.error('TELEGRAM', 'Не удалось записать или прочитать журнал тревог Telegram.');
    this.alarmStorageError = true;
  }

  /** @brief Run an alarm persistence operation in order. */
  private writeAlarms(operation: () => Promise<void>): Promise<void> {
    const next = this.alarmWrites.then(operation);
    this.alarmWrites = next.catch(() => this.reportAlarmStorageError());
    return this.alarmWrites;
  }

  /** @brief Drop pending alerts belonging to an unlinked device. */
  async forgetDeviceAlarms(deviceId: string): Promise<void> {
    await this.recorder?.forgetDeviceAlarms(deviceId);
  }

  /** @brief Wait for outstanding alarm updates. */
  private async flushAlarms(): Promise<void> {
    if (this.alarmTask) return this.alarmTask;
    const context = this.context;
    if (!context || this.status.state !== 'running' || !this.current(context)) return;
    this.alarmTask = this.deliverAlarms(context)
      .then(() => {
        this.alarmStorageError = false;
      })
      .catch(() => this.reportAlarmStorageError())
      .finally(() => {
        this.alarmTask = null;
      });
    await this.alarmTask;
  }

  /** @brief Send leased alerts to still-authorized recipients. */
  private async deliverAlarms(context: Context): Promise<void> {
    const audience = this.alarmAudience(context.token, context.tokenHash);
    const deliveries = await this.alarms.claim(audience, this.now());
    const results = await Promise.allSettled(
      deliveries.map(async (delivery) => {
        let result: TelegramAlarmResult = this.now();
        if (this.current(context) && this.store.allowed(delivery.chatId)) {
          try {
            const text: TelegramReply = {
              text: delivery.message,
              parse_mode: 'HTML',
              reply_markup: {},
            };
            // After an uncertain photo upload, use the next scheduled attempt for the text.
            // Another photo failure would keep every later alarm for this chat waiting.
            const picture = delivery.attempts === 1 &&
              delivery.jpeg && {
                photo: delivery.jpeg,
                caption: plainMessage(delivery.message),
              };
            const send = (reply: TelegramReply) =>
              context.transport.send(delivery.chatId, reply, context.abort.signal);
            try {
              await send(picture ? { ...text, alarmPhoto: picture } : text);
            } catch (error) {
              if (
                !picture ||
                !(error instanceof TelegramAPIError) ||
                (error.code !== 400 && error.code !== 413)
              )
                throw error;
              if (!this.current(context) || !this.store.allowed(delivery.chatId)) throw error;
              // A rejected photo must not prevent the original alarm text from arriving.
              await send(text);
            }
            result = 'delivered';
          } catch (failure) {
            if (this.current(context)) {
              const code = failure instanceof TelegramAPIError ? failure.code : 0;
              if (code === 408 || code === 429 || code < 400 || code >= 500) {
                const retryAfter = failure instanceof TelegramAPIError ? failure.retryAfter : 0;
                const backoff = 30 * 2 ** Math.min(5, delivery.attempts - 1);
                result = this.now() + Math.max(backoff, retryAfter) * 1000;
              } else result = 'failed';
            }
          }
        }
        await this.alarms.finish(delivery, result, this.now());
      }),
    );
    if (results.some(({ status }) => status === 'rejected'))
      throw new Error('Не удалось сохранить результат отправки тревоги.');
  }

  /** @brief Validate a saved token without sending anybody a message or modifying webhook state. */
  async test(): Promise<{ ok: true; botUsername: string; botName: string }> {
    const config = this.store.config();
    if (this.store.error) throw new TelegramAPIError(this.store.error);
    if (!config.token) throw new TelegramAPIError('Сначала сохраните API-токен бота', 401);
    const abort = new AbortController();
    const transport = this.factory(config.token);
    const unchanged = () => {
      if (this.store.error || this.store.config().token !== config.token)
        throw new TelegramAPIError('Настройки бота изменились. Повторите проверку', 409);
    };
    const identity = await transport.identity(abort.signal);
    unchanged();
    if (await transport.webhook(abort.signal))
      throw new TelegramAPIError('Для бота настроен вебхук. Отключите его перед подключением', 409);
    unchanged();
    return { ok: true, botUsername: identity.username, botName: identity.name };
  }

  /** @brief Check that a polling context remains active. */
  private current(context: Context): boolean {
    const config = this.store.config();
    return (
      this.context === context &&
      this.generation === context.generation &&
      !context.abort.signal.aborted &&
      config.enabled &&
      config.revision === context.revision &&
      config.token === context.token &&
      !this.store.error
    );
  }

  /** @brief Extract the latest contact from a bot message. */
  private contact(message: Message): TelegramContact {
    return {
      chatId: message.chatId,
      name: message.name,
      username: message.username,
      receivedAt: new Date(this.now()).toISOString(),
    };
  }

  /** @brief Check message age before acting on user input. */
  private fresh(message: Message): boolean {
    const age = this.now() - message.date * 1000;
    return age >= 0 && age <= 30_000;
  }

  /** @brief Process an update once and advance the saved checkpoint. */
  private async consume(
    context: Context,
    value: unknown,
    execute: boolean,
  ): Promise<number | null> {
    if (
      !object(value) ||
      !Number.isSafeInteger(value.update_id) ||
      Number(value.update_id) < 1 ||
      !this.current(context)
    )
      return null;
    const id = Number(value.update_id);
    const current = () => this.current(context);
    if (execute && !(await this.store.checkpoint(id, current))) return id;
    const message = privateMessage(value);
    if (!message || !current()) return id;
    await this.store.observeContact(this.contact(message), current);
    if (!execute || !current()) return id;
    const permitted = () => current() && this.store.allowed(message.chatId) && this.fresh(message);
    if (!this.fresh(message)) return id;
    if (!this.store.allowed(message.chatId)) {
      const now = this.now();
      const last = this.denied.get(message.chatId);
      if (last === undefined || now - last >= 60_000) {
        if (this.denied.size >= 128) this.denied.delete(this.denied.keys().next().value!);
        this.denied.set(message.chatId, now);
        await this.sendReply(context, message.chatId, {
          text: formatTelegramMessage([
            '🔒 Доступ к управлению не разрешён.',
            `Ваш Chat ID: ${message.chatId}`,
            `Попросите администратора добавить его в настройках ${this.options.settingsLocation ?? 'хаба'}.`,
          ]),
          parse_mode: 'HTML',
          reply_markup: { remove_keyboard: true },
        });
      }
      return id;
    }
    const account = this.store.config().chats.find((chat) => chat.chatId === message.chatId);
    const name =
      account?.name ||
      message.name ||
      (message.username && `@${message.username}`) ||
      message.chatId;
    const signal = context.abort.signal;
    const operation = () => this.menu.handle(message.chatId, message.text, permitted, signal);
    const reply = await withActivity(
      { actor: { source: 'telegram', name, id: message.chatId } },
      () =>
        this.options.withChat
          ? this.options.withChat(
              {
                chatId: message.chatId,
                name,
                permitted,
                signal,
                resetMenus: () => this.menu.clear(),
              },
              operation,
            )
          : operation(),
    );
    if (permitted()) await this.sendReply(context, message.chatId, reply);
    return id;
  }

  /** @brief Send a menu response to the selected conversation. */
  private async sendReply(context: Context, chatId: string, reply: TelegramReply): Promise<void> {
    // The update is checkpointed. An outbound error must not discard other incoming updates.
    await context.transport.send(chatId, reply, context.abort.signal).catch(() => {});
  }

  /** @brief Maintain polling, checkpointing and retry timing for the active bot. */
  private async loop(context: Context): Promise<void> {
    let failures = 0;
    let offset = this.store.cursor() + 1;
    let bootstrap = true;
    while (this.current(context)) {
      try {
        if (bootstrap) {
          this.status = { ...this.status, state: 'connecting', error: null };
          const identity = await context.transport.identity(context.abort.signal);
          if (!this.current(context)) return;
          if (await context.transport.webhook(context.abort.signal))
            throw new TelegramAPIError(
              'Для бота настроен вебхук. Отключите его перед подключением',
              409,
            );
          if (!this.current(context)) return;
          this.status.botName = identity.name;
          this.status.botUsername = identity.username;
          const pending = await context.transport.updates(-1, 0, context.abort.signal);
          if (!this.current(context)) return;
          let latest = 0;
          // Negative offset discards the backlog. Its last contact helps pairing, but never actuates.
          for (const update of pending) {
            if (!this.current(context)) return;
            const id = await this.consume(context, update, false);
            if (id !== null) latest = id;
          }
          if (!this.current(context)) return;
          await this.store.bootstrapCheckpoint(latest, () => this.current(context));
          if (!this.current(context)) return;
          offset = latest + 1;
          bootstrap = false;
          this.status = {
            ...this.status,
            state: 'running',
            lastPollAt: new Date(this.now()).toISOString(),
            error: null,
          };
          void this.flushAlarms();
        }
        const updates = await context.transport.updates(
          offset,
          this.options.pollingTimeout ?? 30,
          context.abort.signal,
        );
        if (!this.current(context)) return;
        this.status = {
          ...this.status,
          state: 'running',
          lastPollAt: new Date(this.now()).toISOString(),
          error: null,
        };
        void this.flushAlarms();
        failures = 0;
        for (const update of updates) {
          if (!this.current(context)) return;
          const id = await this.consume(context, update, true);
          if (id !== null) offset = Math.max(offset, id + 1);
        }
        if (!updates.length && (this.options.pollingTimeout ?? 30) === 0)
          await delay(10, context.abort.signal);
      } catch (error) {
        if (!this.current(context)) return;
        const safe =
          error instanceof TelegramAPIError
            ? error.message
            : this.store.error || 'Бот не подтвердил обработку сообщения';
        this.status = { ...this.status, state: 'error', error: safe };
        if (this.store.error) return;
        if (error instanceof TelegramAPIError && [401, 409].includes(error.code)) return;
        bootstrap = true;
        const seconds = error instanceof TelegramAPIError ? error.retryAfter : 0;
        const backoff = seconds
          ? seconds * 1000
          : Math.min(30_000, (this.options.backoffMs ?? 1000) * 2 ** Math.min(failures++, 5));
        await delay(backoff, context.abort.signal);
      }
    }
  }
}
