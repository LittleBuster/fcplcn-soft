/** @file Per-incident Telegram delivery contract and local demo implementation. */
import { createHash, randomUUID } from 'node:crypto';

export interface TelegramAlarm {
  key: string;
  message: string;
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
  attempts: number;
}

export type TelegramAlarmResult = 'delivered' | 'failed' | number;

export interface TelegramAlarmStore {
  observe(
    source: string,
    active: TelegramAlarm[],
    audience: TelegramAlarmAudience,
    at: number,
  ): Promise<void>;
  cancelRevoked?(audience: TelegramAlarmAudience): Promise<void>;
  forgetDevice(deviceId: string): Promise<void>;
  claim(audience: TelegramAlarmAudience, at: number): Promise<TelegramAlarmDelivery[]>;
  finish(delivery: TelegramAlarmDelivery, result: TelegramAlarmResult, at: number): Promise<void>;
}

export const alarmTokenHash = (token: string | null) =>
  token ? createHash('sha256').update(token).digest('hex') : '';
export const alarmClaimLimit = 12;
export const alarmLeaseMs = 60_000;

/** Virtual PLCs can exercise the same queue without a database. */
export class DemoTelegramAlarmStore implements TelegramAlarmStore {
  private readonly active = new Map<string, Set<string>>();
  private readonly pending = new Map<
    string,
    TelegramAlarmDelivery & { source: string; due: number; tokenHash: string }
  >();

  async observe(
    source: string,
    active: TelegramAlarm[],
    audience: TelegramAlarmAudience,
    at: number,
  ) {
    const previous = this.active.get(source);
    for (const alarm of active) {
      if (previous?.has(alarm.key)) continue;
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
    if (active.length) this.active.set(source, new Set(active.map(({ key }) => key)));
    else this.active.delete(source);
  }

  async cancelRevoked({ tokenHash, chatIds }: TelegramAlarmAudience) {
    for (const [key, pending] of this.pending)
      if (pending.tokenHash !== tokenHash || !chatIds.includes(pending.chatId))
        this.pending.delete(key);
  }

  async forgetDevice(deviceId: string) {
    const sources = deviceAlarmSources(deviceId);
    for (const source of sources) this.active.delete(source);
    for (const [key, pending] of this.pending)
      if (sources.includes(pending.source)) this.pending.delete(key);
  }

  async claim({ tokenHash, chatIds }: TelegramAlarmAudience, at: number) {
    const due = [...this.pending.values()]
      .filter(
        (item) => item.tokenHash === tokenHash && item.due <= at && chatIds.includes(item.chatId),
      )
      .sort((left, right) => left.due - right.due)
      .slice(0, alarmClaimLimit);
    return due.map((item) => {
      item.lease = randomUUID();
      item.due = at + alarmLeaseMs;
      item.attempts++;
      const { eventId, chatId, lease, message, attempts } = item;
      return { eventId, chatId, lease, message, attempts };
    });
  }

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

export function deviceAlarmSources(deviceId: string): string[] {
  return [`${deviceId}/leaks`, `${deviceId}/security`];
}
