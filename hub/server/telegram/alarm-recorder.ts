/**
 * @file alarm-recorder.ts
 * @brief Decode PLC alarms and spool observations independently of Telegram transport.
 */
import { log } from '../../shared/node/service-log.js';
import { join } from 'node:path';
import { DurableQueue } from '../../shared/durable-queue.js';
import { HISTORY_WINDOW_MS } from '../../shared/history-retention.js';
import { formatTelegramMessage } from '../../shared/telegram-format.js';
import type { CloudNotificationTarget } from '../cloud/notifications.js';
import type { HeatingAlarmStatus, PowerAlarmStatus } from '../../src/engine-types.js';
import type { DeviceOutage } from '../../shared/activity.js';
import { rows, itemName, text } from '../../shared/controller-items.js';
import { heatingRestartOutcomeLabel } from '../../shared/telegram-controller-status.js';
import { SecurityAlarmPhotos, type SecurityAlarmCapture } from './alarm-photos.js';
import {
  deviceAlarmSources,
  type TelegramAlarm,
  type TelegramAlarmAudience,
  type TelegramAlarmStore,
} from './alerts.js';

export interface AlarmRecorderOptions {
  now?: () => number;
  observationDirectory?: string;
  cloudNotificationTarget?: () => CloudNotificationTarget | undefined;
  publishConnections?: boolean;
  audience?: () => TelegramAlarmAudience;
  captureSecurityAttachment?: SecurityAlarmCapture;
  securityCameraId?: (deviceId: string, zoneId: string) => string | undefined;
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
  photoId?: string;
  cameraId?: string;
}
/** @brief Clean external values before including them in an alarm. */
const safeText = (value: unknown, limit: number) =>
  typeof value === 'string' ? value.replace(/[\x00-\x1f\x7f]/g, ' ').slice(0, limit) : '';
/** @brief Format the reported alarm temperature. */
const temperature = (value: number) =>
  `${value.toLocaleString('ru-RU', { maximumFractionDigits: 1 })} °C`;

/** Observe each edge and retain it across PostgreSQL or cloud outages. */
export class AlarmObservationRecorder {
  private readonly now: () => number;
  private readonly alarmObservations: DurableQueue<AlarmObservation>;
  private readonly photos: SecurityAlarmPhotos;
  private readonly observedAlarms = new Map<string, string>();
  private alarmWrites: Promise<void> = Promise.resolve();
  private alarmObservationTask?: Promise<void>;
  private alarmTimer?: ReturnType<typeof setInterval>;
  private acceptingAlarms = true;
  private alarmStorageError = false;

  /** @brief Open the pending alarm queue and select the timestamp source for observations. */
  constructor(
    private readonly alarms: Pick<TelegramAlarmStore, 'observe' | 'forgetDevice'>,
    private readonly options: AlarmRecorderOptions = {},
  ) {
    this.now = options.now ?? Date.now;
    this.alarmObservations = new DurableQueue(
      options.observationDirectory && join(options.observationDirectory, 'pending-telegram-alarms'),
      // Re-evaluate the next live statuses. PostgreSQL still deduplicates open incidents.
      () => this.observedAlarms.clear(),
    );
    this.photos = new SecurityAlarmPhotos(
      options.observationDirectory,
      options.captureSecurityAttachment,
    );
  }

  /** @brief Start recording confirmed alarm transitions. */
  start(): void {
    this.acceptingAlarms = true;
    this.alarmTimer ??= setInterval(() => void this.retryAlarms(), 2000).unref();
    void this.retryAlarms();
  }

  /** @brief Stop observations and release retry timers. */
  async stop(): Promise<void> {
    this.acceptingAlarms = false;
    this.photos.abort();
    clearInterval(this.alarmTimer);
    this.alarmTimer = undefined;
    await this.alarmWrites;
    await this.retryAlarms();
  }

  /** @brief Report failed persistence through the technical journal. */
  private reportAlarmStorageError() {
    if (!this.alarmStorageError)
      log.error('DATABASE', 'Не удалось записать или прочитать журнал тревог ПЛК.');
    this.alarmStorageError = true;
  }

  /** @brief Record a confirmed leak state change. */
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

  /** @brief Capture a security alarm and its optional camera image. */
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
    // Older firmware identifies the actual sensor in the reason, including a delayed entry.
    // Hardware faults and restored latches have no fresh attributable camera trigger.
    const rawReason = data.alarmReason;
    const byReason = zones.filter(
      ({ name }) =>
        typeof name === 'string' &&
        (rawReason === `Сработал датчик: ${name}` || rawReason === `Вход: ${name}`),
    );
    const actualZone =
      typeof data.alarmZoneId === 'string' && data.alarmZoneId
        ? data.alarmZoneId
        : byReason.length === 1 && typeof byReason[0].id === 'string'
          ? byReason[0].id
          : undefined;
    return this.notifyAlarms(
      source,
      deviceName,
      '🚨 Тревога охраны',
      [{ id: 'alarm', lines }],
      [],
      [],
      {
        ...(actualZone && { photo: { deviceId, zoneId: actualZone } }),
      },
    );
  }

  /** @brief Record a heating protection transition. */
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

  /** @brief Record a confirmed device connectivity change. */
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

  /** @brief Record a supply alarm transition. */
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

  /** @brief Serialize changes to durable alarm state. */
  private writeAlarms(operation: () => Promise<void>): Promise<void> {
    const next = this.alarmWrites.then(operation);
    this.alarmWrites = next.catch(() => this.reportAlarmStorageError());
    return this.alarmWrites;
  }

  /** @brief Discard alarm history for an unlinked PLC. */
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
    timing: { at?: number; cloud?: boolean; photo?: { deviceId: string; zoneId: string } } = {},
  ) {
    if (!this.acceptingAlarms) return;
    const at = timing.at ?? this.now();
    if (!Number.isFinite(at)) return;
    const audience = this.options.audience?.() ?? { tokenHash: '', chatIds: [] };
    const cloudTarget =
      timing.cloud !== false || this.options.publishConnections
        ? this.options.cloudNotificationTarget?.()
        : undefined;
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
      const photoId =
        cloudTarget && timing.photo
          ? this.photos.start(timing.photo.deviceId, timing.photo.zoneId)
          : undefined;
      const observation = {
        cameraId:
          cloudTarget && timing.photo
            ? this.options.securityCameraId?.(timing.photo.deviceId, timing.photo.zoneId)
            : undefined,
        source,
        events,
        held,
        recovered: recoveries,
        audience,
        at,
        cloudTarget,
        photoId,
      };
      try {
        await this.alarmObservations.append(observation);
      } catch {
        // A local write failure should still allow journaling to a reachable database.
        await this.flushAlarmObservations();
        await this.recordObservation(observation);
      }
      this.observedAlarms.set(source, keys);
    });
    await this.retryAlarms();
  }

  /** @brief Store an observation with its intended recipients. */
  private async recordObservation({
    source,
    events,
    audience,
    at,
    held,
    recovered,
    cloudTarget,
    photoId,
    cameraId,
  }: AlarmObservation) {
    if (at <= this.now() - HISTORY_WINDOW_MS) {
      // Do not republish a stale spool entry after a prolonged database outage.
      this.observedAlarms.delete(source);
      if (photoId) await this.photos.remove(photoId);
      return;
    }
    const jpeg = photoId && (await this.photos.read(photoId));
    const enriched = jpeg ? events.map((event) => ({ ...event, jpeg })) : events;
    await this.alarms.observe(
      source,
      enriched,
      audience,
      at,
      held,
      recovered,
      cloudTarget,
      cameraId,
    );
    if (photoId) await this.photos.remove(photoId);
  }

  /** @brief Flush outstanding observations before delivery. */
  private flushAlarmObservations(): Promise<void> {
    this.alarmObservationTask ??= this.alarmObservations
      .drain((observation) => this.recordObservation(observation))
      .finally(() => {
        this.alarmObservationTask = undefined;
      });
    return this.alarmObservationTask;
  }

  /** @brief Retry alarm writes retained after a storage error. */
  private async retryAlarms(): Promise<void> {
    try {
      await Promise.all([this.flushAlarmObservations(), this.photos.prune()]);
      this.alarmStorageError = false;
    } catch {
      this.reportAlarmStorageError();
    }
  }
}
