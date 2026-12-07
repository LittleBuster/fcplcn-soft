/** @file Cancellable private-chat polling; checkpoints precede every possible PLC operation. */
import { join } from 'node:path';
import { DurableQueue } from '../../shared/durable-queue.js';
import { formatTelegramMessage } from '../../shared/telegram-format.js';
import type { TelegramContact, TelegramRuntimeStatus } from '../../shared/telegram.js';
import { TelegramAPIError, TelegramClient, type TelegramTransport } from './client.js';
import { TelegramMenu, type TelegramActions } from './menu.js';
import { type HubTelegramStore, telegramChatId } from './store.js';
import { withActivity } from '../activity-context.js';
import type { CloudNotificationTarget } from '../cloud/notifications.js';
import type { HeatingAlarmStatus, PowerAlarmStatus } from '../../src/engine-types.js';
import type { DeviceOutage } from '../../shared/activity.js';
import { rows, itemName, text } from '../../shared/controller-items.js';
import { heatingRestartOutcomeLabel } from '../../shared/telegram-controller-status.js';
import {
  alarmTokenHash,
  DemoTelegramAlarmStore,
  deviceAlarmSources,
  type TelegramAlarm,
  type TelegramAlarmAudience,
  type TelegramAlarmResult,
  type TelegramAlarmStore,
} from './alerts.js';
export type { TelegramActions } from './menu.js';

export interface TelegramBotOptions {
  productName?: string;
  /** Test-only transport injection; production always uses the official HTTPS Bot API. */
  transportFactory?: (token: string) => TelegramTransport;
  now?: () => number;
  backoffMs?: number;
  pollingTimeout?: number;
  settleMs?: number;
  alarms?: TelegramAlarmStore;
  observationDirectory?: string;
  cloudNotificationTarget?: () => CloudNotificationTarget | undefined;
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
interface Alarm {
  id: string;
  lines: string[];
  heading?: string;
  group?: { key: string; size: number; lines: string[] };
}
interface AlarmObservation {
  source: string;
  events: TelegramAlarm[];
  held?: string[];
  recovered?: TelegramAlarm[];
  audience: TelegramAlarmAudience;
  at: number;
  cloudTarget?: CloudNotificationTarget;
}
const object = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const safeText = (value: unknown, limit: number) =>
  typeof value === 'string' ? value.replace(/[\x00-\x1f\x7f]/g, ' ').slice(0, limit) : '';
const temperature = (value: number) =>
  `${value.toLocaleString('ru-RU', { maximumFractionDigits: 1 })} °C`;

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

/** @brief Own one generation of outgoing polling, with no command outbox or incoming webhook. */
export class TelegramBot {
  private generation = 0;
  private context: Context | null = null;
  private task: Promise<void> | null = null;
  private readonly menu: TelegramMenu;
  private readonly now: () => number;
  private readonly factory: (token: string) => TelegramTransport;
  private readonly denied = new Map<string, number>();
  private readonly alarms: TelegramAlarmStore;
  private readonly alarmObservations: DurableQueue<AlarmObservation>;
  private observationAudience: TelegramAlarmAudience = { tokenHash: '', chatIds: [] };
  private readonly observedAlarms = new Map<string, string>();
  private alarmWrites: Promise<void> = Promise.resolve();
  private alarmObservationTask?: Promise<void>;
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

  constructor(
    private readonly store: HubTelegramStore,
    actions: TelegramActions,
    private readonly options: TelegramBotOptions = {},
  ) {
    this.menu = new TelegramMenu(actions, options.settleMs, options.productName);
    this.now = options.now || Date.now;
    this.factory = options.transportFactory || ((token) => new TelegramClient(token));
    this.alarms = options.alarms || new DemoTelegramAlarmStore();
    this.alarmObservations = new DurableQueue(
      options.observationDirectory && join(options.observationDirectory, 'pending-telegram-alarms'),
    );
    this.rememberObservationAudience();
  }

  start(): void {
    this.acceptingAlarms = true;
    this.alarmTimer ??= setInterval(() => void this.retryAlarms(), 2000).unref();
    this.reload();
  }

  /** @brief Invalidate old menus and queued work immediately when access or credentials change. */
  reload(): void {
    if (!this.acceptingAlarms) return;
    this.context?.abort.abort();
    this.context = null;
    this.generation++;
    this.menu.clear();
    this.denied.clear();
    const config = this.store.config();
    const audience = this.alarmAudience(config.token);
    this.rememberObservationAudience();
    if (this.alarms.cancelRevoked) this.writeAlarms(() => this.alarms.cancelRevoked!(audience));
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
    await Promise.all([
      pending,
      this.alarmWrites,
      this.alarmObservationTask?.catch(() => {}),
      this.alarmTask,
    ]);
  }

  snapshot(): TelegramRuntimeStatus {
    return this.store.error
      ? { ...this.status, state: 'error', error: this.store.error }
      : { ...this.status };
  }

  notifyLeaks(deviceId: string, deviceName: string, data: Record<string, unknown>) {
    const active = rows(data.items)
      .filter((item) => item.latched === true)
      .map((item) => {
        const sensors = rows(item.sensors).filter(
          (sensor) => sensor.wet === true || sensor.latched === true,
        );
        const relay =
          item.valveOpen === false ? 'Реле крана отключено' : 'Перекрытие воды не подтверждено';
        return {
          id: String(item.id),
          lines: [itemName(item), ...sensors.map((sensor) => '💧 ' + itemName(sensor)), relay],
        };
      });
    return this.notifyAlarms(`${deviceId}/leaks`, deviceName, '🚨 Обнаружена протечка', active);
  }

  async notifySecurityAlarm(deviceId: string, deviceName: string, data: Record<string, unknown>) {
    const source = `${deviceId}/security`;
    const phase = data.phase;
    if (
      data.enabled === false ||
      data.armed === false ||
      phase === 'disarmed' ||
      phase === 'armed' ||
      phase === 'entry_delay' ||
      phase === 'exit_delay'
    ) {
      return this.notifyAlarms(source, deviceName, '🚨 Тревога охраны', []);
    }
    // The PLC can preserve a triggered marker during the entry delay. Its phase is authoritative.
    if (
      data.enabled !== true ||
      data.armed !== true ||
      data.triggered !== true ||
      phase !== 'alarm' ||
      data.pendingEntry === true
    )
      return;

    const zones = rows(data.items).filter(
      (zone) =>
        zone.latched === true ||
        (zone.available === true && zone.active === true) ||
        (typeof data.alarmZoneId === 'string' && zone.id === data.alarmZoneId),
    );
    const reason = text(data.alarmReason);
    const lines = [
      ...(reason ? [`Причина тревоги: ${reason}`] : []),
      ...zones.map((zone) =>
        zone.available === true || zone.latched === true
          ? `🔴 ${itemName(zone)}`
          : `⚠️ ${itemName(zone)} · нет данных`,
      ),
    ];
    return this.notifyAlarms(source, deviceName, '🚨 Тревога охраны', [{ id: 'alarm', lines }]);
  }

  notifyHeatingAlarm(deviceId: string, deviceName: string, data: HeatingAlarmStatus) {
    const source = `${deviceId}/heating`;
    const heading = '⚠️ Температура подачи котла ниже порога';
    if (!data.notify) return this.notifyAlarms(source, deviceName, heading, []);

    const { monitoring, protection } = data;
    const supply = monitoring?.supplyTemperatureC;
    const readings = [
      ...(typeof supply === 'number' ? [`Подача: ${temperature(supply)}`] : []),
      ...(protection
        ? [
            `Порог тревоги: ${temperature(protection.thresholdC)}`,
            `Целевая температура: ${temperature(protection.targetC)}`,
          ]
        : []),
    ];
    const outcome = protection?.restartOutcome;
    const result =
      outcome && outcome !== 'idle' && outcome !== 'pulsing'
        ? heatingRestartOutcomeLabel(outcome)
        : undefined;
    const alarmId = 'boiler-low-supply';
    if (data.alarm) {
      const active: Alarm[] = [
        {
          id: alarmId,
          lines: [
            'ПЛК подтвердил запрос тепла.',
            ...readings,
            ...(protection
              ? [`Автоперезапуск: ${protection.restartEnabled ? 'включён' : 'выключен'}`]
              : []),
          ],
        },
      ];
      if (result)
        active.push({
          id: 'boiler-restart-result',
          heading: '🔄 Результат автоперезапуска котла',
          lines: [`Реле: ${result}`],
        });
      const held = result ? [] : ['boiler-restart-result'];
      return this.notifyAlarms(source, deviceName, heading, active, held);
    }
    return this.notifyAlarms(
      source,
      deviceName,
      heading,
      [],
      [],
      protection?.recovered
        ? [
            {
              id: alarmId,
              heading: '✅ Температура подачи котла восстановилась',
              lines: [...readings, ...(result ? [`Реле: ${result}`] : [])],
            },
          ]
        : [],
    );
  }

  notifyConnection(outage: DeviceOutage) {
    const offline = '⚠️ Потеряна связь с ПЛК';
    const source = `${outage.deviceId}/connection`;
    if (!outage.onlineAt)
      return this.notifyAlarms(
        source,
        outage.deviceName,
        offline,
        [
          {
            id: outage.id,
            lines: [
              outage.reason === 'timeout'
                ? 'Хаб перестал получать сообщения о состоянии ПЛК.'
                : 'Локальный брокер сообщил об отключении ПЛК.',
            ],
          },
        ],
        [],
        [],
        { at: Date.parse(outage.offlineAt), cloud: false },
      );

    const onlineAt = Date.parse(outage.onlineAt);
    const seconds = Math.max(0, Math.round((onlineAt - Date.parse(outage.offlineAt)) / 1000));
    const duration = [
      ...(seconds >= 3600 ? [`${Math.floor(seconds / 3600)} ч`] : []),
      ...(seconds >= 60 ? [`${Math.floor(seconds / 60) % 60} мин`] : []),
      `${seconds % 60} с`,
    ].join(' ');
    return this.notifyAlarms(
      source,
      outage.deviceName,
      offline,
      [],
      [],
      [
        {
          id: outage.id,
          heading: '✅ Связь с ПЛК восстановлена',
          lines: [`Без связи: ${duration}`],
        },
      ],
      { at: onlineAt, cloud: false },
    );
  }

  notifyPowerAlarm(deviceId: string, deviceName: string, { enabled, items }: PowerAlarmStatus) {
    const active: Alarm[] = [];
    const held: string[] = [];
    const recovered: Alarm[] = [];
    if (enabled)
      for (const { id, name, notify, inputIds, phaseAlarms, phasePresent } of items) {
        if (!notify) continue;
        const label = safeText(name, 128);
        const threePhase = inputIds.length === 3;
        const outageGroup =
          threePhase && phaseAlarms.every((alarm) => alarm === true)
            ? { key: id, size: 3, lines: [label, 'Отключились все три фазы'] }
            : undefined;
        const recoveryGroup =
          threePhase && phasePresent.every((present) => present === true)
            ? { key: id, size: 3, lines: [label, 'Все три фазы восстановлены'] }
            : undefined;
        for (const [phase, alarm] of phaseAlarms.entries()) {
          const phaseName = `L${phase + 1}`;
          const key = `${id}/${phaseName}/${inputIds[phase]}`;
          if (alarm === true)
            active.push({
              id: key,
              lines: [label, threePhase ? `Пропала фаза ${phaseName}` : 'Питание отключено'],
              group: outageGroup,
            });
          else if (phasePresent[phase] === true)
            recovered.push({
              id: key,
              heading: '✅ Питание восстановлено',
              lines: [label, ...(threePhase ? [`Вернулась фаза ${phaseName}`] : [])],
              group: recoveryGroup,
            });
          else held.push(key);
        }
      }
    return this.notifyAlarms(
      `${deviceId}/power`,
      deviceName,
      '⚡ Пропало питание',
      active,
      held,
      recovered,
    );
  }

  private alarmAudience(
    token: string | null,
    tokenHash = alarmTokenHash(token),
  ): TelegramAlarmAudience {
    return {
      tokenHash,
      chatIds: token ? this.store.config().chats.map(({ chatId }) => chatId) : [],
    };
  }

  private rememberObservationAudience(): void {
    // PostgreSQL rechecks the audience before creating a delivery. Keep its last
    // known value for journaling while an unavailable store disables commands.
    if (this.store.error) return;
    const config = this.store.config();
    this.observationAudience = this.alarmAudience(config.enabled ? config.token : null);
  }

  private reportAlarmStorageError() {
    if (!this.alarmStorageError)
      console.error('Не удалось записать или прочитать журнал тревог Telegram.');
    this.alarmStorageError = true;
  }

  private writeAlarms(operation: () => Promise<void>): Promise<void> {
    const next = this.alarmWrites.then(operation);
    this.alarmWrites = next.catch(() => this.reportAlarmStorageError());
    return this.alarmWrites;
  }

  async forgetDeviceAlarms(deviceId: string): Promise<void> {
    const pending = this.alarmWrites.then(async () => {
      await this.flushAlarmObservations();
      await this.alarms.forgetDevice(deviceId);
      for (const source of deviceAlarmSources(deviceId)) this.observedAlarms.delete(source);
    });
    this.alarmWrites = pending.catch(() => this.reportAlarmStorageError());
    await pending;
  }

  /** Journal edges independently of Telegram connectivity. Resolving an alarm keeps its deliveries. */
  private async notifyAlarms(
    source: string,
    deviceName: string,
    heading: string,
    active: Alarm[],
    held: string[] = [],
    recovered: Alarm[] = [],
    timing: { at?: number; cloud?: boolean } = {},
  ) {
    if (!this.acceptingAlarms) return;
    const at = timing.at ?? this.now();
    if (!Number.isFinite(at)) return;
    this.rememberObservationAudience();
    const audience = this.observationAudience;
    const cloudTarget =
      timing.cloud === false ? undefined : this.options.cloudNotificationTarget?.();
    const time = new Date(at).toISOString().slice(0, 19).replace('T', ' ') + ' UTC';
    const message = (title: string, lines: string[]) =>
      formatTelegramMessage([title, safeText(deviceName, 96), `Время фиксации: ${time}`, ...lines]);
    const event = ({ id, heading: title = heading, lines, group }: Alarm) => ({
      key: id,
      message: message(title, lines),
      ...(group && {
        group: { key: group.key, size: group.size, message: message(title, group.lines) },
      }),
    });
    const events = active.map(event);
    const recoveries = recovered.map(event);
    const keys = JSON.stringify([
      events.map(({ key }) => key).sort(),
      [...held].sort(),
      recoveries.map(({ key }) => key).sort(),
    ]);
    await this.writeAlarms(async () => {
      if (keys === this.observedAlarms.get(source)) return;
      try {
        await this.alarmObservations.append({
          source,
          events,
          held,
          recovered: recoveries,
          audience,
          at,
          cloudTarget,
        });
      } catch {
        // A local write failure should still allow journaling to a reachable database.
        await this.flushAlarmObservations();
        await this.alarms.observe(source, events, audience, at, held, recoveries, cloudTarget);
      }
      this.observedAlarms.set(source, keys);
    });
    await this.retryAlarms();
  }

  private flushAlarmObservations(): Promise<void> {
    this.alarmObservationTask ??= this.alarmObservations
      .drain(({ source, events, audience, at, held, recovered, cloudTarget }) =>
        this.alarms.observe(source, events, audience, at, held, recovered, cloudTarget),
      )
      .finally(() => {
        this.alarmObservationTask = undefined;
      });
    return this.alarmObservationTask;
  }

  private async retryAlarms(): Promise<void> {
    try {
      await this.flushAlarmObservations();
      this.alarmStorageError = false;
    } catch {
      this.reportAlarmStorageError();
    }
    await this.flushAlarms();
  }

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

  private async deliverAlarms(context: Context): Promise<void> {
    const audience = this.alarmAudience(context.token, context.tokenHash);
    const deliveries = await this.alarms.claim(audience, this.now());
    const results = await Promise.allSettled(
      deliveries.map(async (delivery) => {
        let result: TelegramAlarmResult = this.now();
        if (this.current(context) && this.store.allowed(delivery.chatId)) {
          try {
            await context.transport.send(
              delivery.chatId,
              { text: delivery.message, parse_mode: 'HTML', reply_markup: {} },
              context.abort.signal,
            );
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
      throw new TelegramAPIError(
        'Для бота настроен вебхук. Отключите его перед подключением к хабу',
        409,
      );
    unchanged();
    return { ok: true, botUsername: identity.username, botName: identity.name };
  }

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

  private contact(message: Message): TelegramContact {
    return {
      chatId: message.chatId,
      name: message.name,
      username: message.username,
      receivedAt: new Date(this.now()).toISOString(),
    };
  }

  private fresh(message: Message): boolean {
    const age = this.now() - message.date * 1000;
    return age >= 0 && age <= 30_000;
  }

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
        await context.transport.send(
          message.chatId,
          {
            text: formatTelegramMessage([
              '🔒 Доступ к управлению не разрешён.',
              `Ваш Chat ID: ${message.chatId}`,
              'Попросите администратора добавить его в настройках хаба.',
            ]),
            parse_mode: 'HTML',
            reply_markup: { remove_keyboard: true },
          },
          context.abort.signal,
        );
      }
      return id;
    }
    const account = this.store.config().chats.find((chat) => chat.chatId === message.chatId);
    const name =
      account?.name ||
      message.name ||
      (message.username && `@${message.username}`) ||
      message.chatId;
    const reply = await withActivity(
      { actor: { source: 'telegram', name, id: message.chatId } },
      () => this.menu.handle(message.chatId, message.text, permitted, context.abort.signal),
    );
    if (permitted()) await context.transport.send(message.chatId, reply, context.abort.signal);
    return id;
  }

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
              'Для бота настроен вебхук. Отключите его перед подключением к хабу',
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
