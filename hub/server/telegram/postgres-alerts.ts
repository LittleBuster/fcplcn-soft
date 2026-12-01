/** @file Durable alarm journal and leased Telegram deliveries on the Linux hub. */
import { randomUUID } from 'node:crypto';
import type { HubDatabase, HubSql } from '../database.js';
import {
  alarmClaimLimit,
  alarmLeaseMs,
  alarmTokenHash,
  deviceAlarmSources,
  type TelegramAlarm,
  type TelegramAlarmAudience,
  type TelegramAlarmDelivery,
  type TelegramAlarmResult,
  type TelegramAlarmStore,
} from './alerts.js';

/** Call inside the Telegram settings transaction when a token or chat grant changes. */
export async function cancelRevokedTelegramAlerts(
  sql: HubSql,
  token: string | null,
  chatIds: string[],
): Promise<void> {
  await cancelRevoked(sql, { tokenHash: alarmTokenHash(token), chatIds });
}

async function cancelRevoked(sql: HubSql, { tokenHash, chatIds }: TelegramAlarmAudience) {
  await sql.query(
    `UPDATE hub_telegram_alarm_deliveries
        SET state = 'canceled', finished_at = now(), lease = NULL
      WHERE state = 'pending' AND (token_hash <> $1 OR NOT (chat_id = ANY($2::text[])))`,
    [tokenHash, chatIds],
  );
}

export class PostgresTelegramAlarmStore implements TelegramAlarmStore {
  constructor(private readonly database: HubDatabase) {}

  async observe(
    source: string,
    active: TelegramAlarm[],
    audience: TelegramAlarmAudience,
    at: number,
  ) {
    const observed = active.map(({ key, message }) => ({ id: randomUUID(), key, message }));
    await this.database.transaction(async (sql) => {
      // Grant updates lock the same row before canceling pending deliveries.
      await sql.query('SELECT id FROM hub_telegram_settings WHERE id = 1 FOR SHARE');
      await sql.query(
        `WITH resolved AS (
         UPDATE hub_telegram_alarms SET resolved_at = $3
          WHERE source = $1 AND resolved_at IS NULL AND NOT (alarm_key = ANY($2::text[]))
       ), incidents AS (
         INSERT INTO hub_telegram_alarms(id, source, alarm_key, observed_at, message)
         SELECT item.id, $1, item.key, $3, item.message
           FROM jsonb_to_recordset($4::jsonb) AS item(id uuid, key text, message text)
         ON CONFLICT (source, alarm_key) WHERE resolved_at IS NULL DO NOTHING
         RETURNING id
       )
       INSERT INTO hub_telegram_alarm_deliveries(event_id, chat_id, token_hash, next_attempt_at)
       SELECT incidents.id, approved.chat_id, settings.token_hash, $3
         FROM incidents CROSS JOIN hub_telegram_settings settings
         JOIN hub_telegram_users approved ON approved.settings_id = settings.id
        WHERE settings.enabled AND settings.token_hash = $5
          AND approved.chat_id = ANY($6::text[])`,
        [
          source,
          active.map(({ key }) => key),
          new Date(at),
          JSON.stringify(observed),
          audience.tokenHash,
          audience.chatIds,
        ],
      );
    });
  }

  async claim({ tokenHash, chatIds }: TelegramAlarmAudience, at: number) {
    if (!chatIds.length) return [];
    const lease = randomUUID();
    const result = await this.database.query<TelegramAlarmDelivery>(
      `WITH due AS (
         SELECT d.event_id, d.chat_id
           FROM hub_telegram_alarm_deliveries d
           JOIN hub_telegram_users u ON u.chat_id = d.chat_id
           JOIN hub_telegram_settings s ON s.id = u.settings_id
          WHERE d.state = 'pending' AND d.token_hash = $1 AND s.token_hash = d.token_hash
            AND s.enabled AND d.chat_id = ANY($2::text[]) AND d.next_attempt_at <= $3
          ORDER BY d.next_attempt_at, d.event_id, d.chat_id
          LIMIT $4 FOR UPDATE OF d SKIP LOCKED
       ), claimed AS (
         UPDATE hub_telegram_alarm_deliveries d
            SET lease = $5, next_attempt_at = $6, attempts = attempts + 1
           FROM due WHERE (d.event_id, d.chat_id) = (due.event_id, due.chat_id)
         RETURNING d.event_id, d.chat_id, d.attempts, d.lease
       )
       SELECT c.event_id AS "eventId", c.chat_id AS "chatId", c.attempts, c.lease, a.message
         FROM claimed c JOIN hub_telegram_alarms a ON a.id = c.event_id`,
      [tokenHash, chatIds, new Date(at), alarmClaimLimit, lease, new Date(at + alarmLeaseMs)],
    );
    return result.rows;
  }

  async forgetDevice(deviceId: string) {
    await this.database.query('DELETE FROM hub_telegram_alarms WHERE source = ANY($1::text[])', [
      deviceAlarmSources(deviceId),
    ]);
  }

  async finish(
    { eventId, chatId, lease }: TelegramAlarmDelivery,
    result: TelegramAlarmResult,
    at: number,
  ) {
    const retry = typeof result === 'number';
    await this.database.query(
      `UPDATE hub_telegram_alarm_deliveries
          SET state = $4, next_attempt_at = $5, finished_at = $6, lease = NULL
        WHERE event_id = $1 AND chat_id = $2 AND lease = $3 AND state = 'pending'`,
      [
        eventId,
        chatId,
        lease,
        retry ? 'pending' : result,
        new Date(retry ? result : at),
        retry ? null : new Date(at),
      ],
    );
  }
}
