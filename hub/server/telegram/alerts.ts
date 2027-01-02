/**
 * @file alerts.ts
 * @brief Per-incident Telegram delivery contract and local demo implementation.
 */
import { createHash, randomUUID } from 'node:crypto';
import type { DeviceOutage } from '../../shared/activity.js';
import type { CloudNotificationTarget } from '../cloud/notifications.js';

export interface TelegramAlarm {
  key: string;
  message: string;
  jpeg?: string;
  group?: { key: string; size: number; message: string };
}

export interface TelegramAlarmAudience {
  tokenHash: string;
  chatIds: string[];
}

export interface TelegramAlarmDelivery {
  eventId: string;
  chatId: string;
  lease: string;
  message: string;
  jpeg?: Buffer;
  attempts: number;
}

export type TelegramAlarmResult = 'delivered' | 'failed' | number;

export interface TelegramAlarmDeliveryStore {
  cancelRevoked?(audience: TelegramAlarmAudience): Promise<void>;
  claim(audience: TelegramAlarmAudience, at: number): Promise<TelegramAlarmDelivery[]>;
  finish(delivery: TelegramAlarmDelivery, result: TelegramAlarmResult, at: number): Promise<void>;
}

export interface TelegramAlarmStore extends TelegramAlarmDeliveryStore {
  observe(
    source: string,
    active: TelegramAlarm[],
    audience: TelegramAlarmAudience,
    at: number,
    held?: string[],
    recovered?: TelegramAlarm[],
    cloudTarget?: CloudNotificationTarget,
    cameraId?: string,
    receipt?: { id: string; outage?: DeviceOutage },
  ): Promise<void>;
  forgetDevice(deviceId: string): Promise<void>;
}

/** @brief Derive a token identity for the alarm delivery audience. */
export const alarmTokenHash = (token: string | null) =>
  token ? createHash('sha256').update(token).digest('hex') : '';
export const alarmClaimLimit = 12;
export const alarmLeaseMs = 60_000;

/** @brief Legacy PLCs and latches restored after boot can lack the current incident ID. */
export function needsLatchLookup(source: string, active: TelegramAlarm[]) {
  return (
    (source.endsWith('/leaks') || source.endsWith('/security')) &&
    active.some(({ key }) => !key.includes('/'))
  );
}

/** @brief Preserve an open zone/incident key until a confirmed reset or a new ID arrives. */
export function matchRestoredLatches(active: TelegramAlarm[], previous: ReadonlySet<string>) {
  const byZone = new Map<string, string>();
  for (const key of previous) byZone.set(key.split('/')[0], key);
  return active.map((event) => {
    const key = byZone.get(event.key);
    return key ? { ...event, key } : event;
  });
}

/** Deliver one message for a complete group without losing the individual phase keys. */
function groupAlarmDeliveries(incidents: TelegramAlarm[]) {
  const groupCounts = new Map<string, number>();
  const sentGroups = new Set<string>();
  for (const { group } of incidents)
    if (group) groupCounts.set(group.key, (groupCounts.get(group.key) ?? 0) + 1);
  return incidents.map(({ key, message, group, jpeg }) => {
    if (!group || groupCounts.get(group.key) !== group.size)
      return { key, message, ...(jpeg && { jpeg }), deliver: true };
    const deliver = !sentGroups.has(group.key);
    sentGroups.add(group.key);
    return { key, message: deliver ? group.message : message, ...(jpeg && { jpeg }), deliver };
  });
}

/** @brief Create pending delivery records for the authorized chats. */
export function newAlarmDeliveries(active: TelegramAlarm[], previous?: ReadonlySet<string>) {
  return groupAlarmDeliveries(active.filter(({ key }) => !previous?.has(key)));
}

/** Recovery messages require a previously recorded incident for the same phase. */
export function recoveredAlarmDeliveries(
  recovered: TelegramAlarm[],
  previous?: ReadonlySet<string>,
) {
  return groupAlarmDeliveries(recovered.filter(({ key }) => previous?.has(key)));
}

/** Virtual PLCs can exercise the same queue without a database. */
export class DemoTelegramAlarmStore implements TelegramAlarmStore {
  private readonly active = new Map<string, Set<string>>();
  private readonly pending = new Map<
    string,
    TelegramAlarmDelivery & { source: string; due: number; tokenHash: string }
  >();

  /** @brief Compare an observation with the previous alarm state. */
  async observe(
    source: string,
    active: TelegramAlarm[],
    audience: TelegramAlarmAudience,
    at: number,
    held: string[] = [],
    recovered: TelegramAlarm[] = [],
  ) {
    const previous = this.active.get(source);
    if (previous && needsLatchLookup(source, active))
      active = matchRestoredLatches(active, previous);
    const stillActive = new Set([
      ...active.map(({ key }) => key),
      ...held.filter((key) => previous?.has(key)),
    ]);
    const deliveries = [
      ...newAlarmDeliveries(active, previous),
      ...recoveredAlarmDeliveries(
        recovered.filter(({ key }) => !stillActive.has(key)),
        previous,
      ),
    ];
    for (const alarm of deliveries) {
      if (!alarm.deliver) continue;
      const eventId = randomUUID();
      for (const chatId of audience.chatIds) {
        this.pending.set(`${eventId}/${chatId}`, {
          eventId,
          chatId,
          source,
          message: alarm.message,
          lease: '',
          attempts: 0,
          due: at,
          tokenHash: audience.tokenHash,
        });
      }
    }
    if (stillActive.size) this.active.set(source, stillActive);
    else this.active.delete(source);
  }

  /** @brief Cancel deliveries whose recipients lost access. */
  async cancelRevoked({ tokenHash, chatIds }: TelegramAlarmAudience) {
    for (const [key, pending] of this.pending)
      if (pending.tokenHash !== tokenHash || !chatIds.includes(pending.chatId))
        this.pending.delete(key);
  }

  /** @brief Drop queued alarms for an unlinked PLC. */
  async forgetDevice(deviceId: string) {
    const sources = deviceAlarmSources(deviceId);
    for (const source of sources) this.active.delete(source);
    for (const [key, pending] of this.pending)
      if (sources.includes(pending.source)) this.pending.delete(key);
  }

  /** @brief Lease messages eligible for the selected bot audience. */
  async claim({ tokenHash, chatIds }: TelegramAlarmAudience, at: number) {
    const due: TelegramAlarmDelivery[] = [];
    const recipients = new Set(chatIds);
    for (const item of this.pending.values()) {
      // Map iteration preserves enqueue order, including for a delayed retry.
      if (item.tokenHash !== tokenHash || !recipients.delete(item.chatId) || item.due > at)
        continue;
      item.lease = randomUUID();
      item.due = at + alarmLeaseMs;
      item.attempts++;
      const { eventId, chatId, lease, message, attempts } = item;
      due.push({ eventId, chatId, lease, message, attempts });
      if (due.length === alarmClaimLimit) break;
    }
    return due;
  }

  /** @brief Apply a delivery result to the matching lease. */
  async finish({ eventId, chatId, lease }: TelegramAlarmDelivery, result: TelegramAlarmResult) {
    const key = `${eventId}/${chatId}`;
    const item = this.pending.get(key);
    if (!item || item.lease !== lease) return;
    if (typeof result === 'number') {
      item.due = result;
      item.lease = '';
    } else {
      this.pending.delete(key);
    }
  }
}

/** @brief Identify alarm sources present on a device. */
export function deviceAlarmSources(deviceId: string): string[] {
  return ['leaks', 'security', 'heating', 'power', 'connection'].map(
    (module) => `${deviceId}/${module}`,
  );
}
