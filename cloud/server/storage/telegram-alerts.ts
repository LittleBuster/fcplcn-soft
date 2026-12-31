/**
 * @file telegram-alerts.ts
 * @brief Per-home Telegram delivery leases for durable, authenticated hub alarms.
 */
import { randomUUID } from 'node:crypto';
import {
  alarmClaimLimit,
  alarmLeaseMs,
  type TelegramAlarmAudience,
  type TelegramAlarmDelivery,
  type TelegramAlarmDeliveryStore,
  type TelegramAlarmResult,
} from '../../../hub/server/telegram/alerts.js';
import { formatTelegramMessage } from '../../../hub/shared/telegram-format.js';
import { telegramChatId } from '../../../hub/server/telegram/store.js';
import type { CloudDatabase, SQL } from '../db.js';
import { CloudError, object, only, uuid } from '../errors.js';
import { insertCloudNotifications } from './notification-insert.js';
import { currentNotification, historyCutoff } from './history.js';

const tokenDigest = /^[a-f0-9]{64}$/;

/** Insert grants current at durable receipt. Later grants never receive past incidents. */
export async function enqueueCloudTelegramNotifications(sql: SQL, homeId: string, ids: string[]) {
  if (!ids.length) return;
  await sql.query(
    `WITH settings AS MATERIALIZED (
       SELECT state FROM cloud_telegram_settings
        WHERE home_id = $1 AND state#>>'{config,enabled}' = 'true'
          AND state#>>'{cursor,tokenHash}' ~ '^[0-9a-f]{64}$' FOR SHARE
     )
     INSERT INTO cloud_telegram_deliveries (notification_id,home_id,chat_id,token_hash)
     SELECT n.id,n.home_id,approved.value->>'chatId',settings.state#>>'{cursor,tokenHash}'
       FROM unnest($2::uuid[]) WITH ORDINALITY AS event(id,position)
       JOIN cloud_notifications n ON n.id=event.id AND n.home_id=$1 AND ${currentNotification}
       CROSS JOIN settings
       CROSS JOIN jsonb_array_elements(settings.state#>'{config,chats}') WITH ORDINALITY AS approved(value,position)
      ORDER BY event.position,approved.position
     ON CONFLICT (notification_id,chat_id) DO NOTHING`,
    [homeId, ids],
  );
}

/** @brief Cancel queued alarm deliveries whose grants have been revoked. */
export async function cancelRevokedCloudTelegramAlerts(
  sql: SQL,
  homeId: string,
  { tokenHash, chatIds }: TelegramAlarmAudience,
): Promise<void> {
  await sql.query(
    `UPDATE cloud_telegram_deliveries
        SET state='canceled',finished_at=now(),lease=NULL
      WHERE home_id=$1 AND state='pending' AND (token_hash<>$2 OR NOT (chat_id=ANY($3::text[])))`,
    [homeId, tokenHash, chatIds],
  );
}

/** @brief Decode a database delivery row for the Telegram worker. */
function parseDelivery(value: unknown) {
  if (
    !object(value) ||
    !only(value, ['eventId', 'chatId', 'at', 'message']) ||
    !uuid(value.eventId) ||
    typeof value.chatId !== 'string' ||
    !telegramChatId(value.chatId) ||
    typeof value.at !== 'string' ||
    !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value.at) ||
    !Number.isFinite(Date.parse(value.at)) ||
    typeof value.message !== 'string' ||
    !value.message.trim() ||
    value.message.length > 4096 ||
    value.message.includes('\0')
  )
    throw new CloudError('Некорректная запись очереди Telegram');
  return { event_id: value.eventId, chat_id: value.chatId, at: value.at, message: value.message };
}

/** Continue only the pending deliveries of a matching, authenticated legacy installation. */
export async function importTelegramDeliveries(
  sql: SQL,
  { homeId, hubId }: { homeId: string; hubId: string },
  input: Record<string, unknown>,
): Promise<void> {
  if (
    !only(input, ['tokenHash', 'deliveries']) ||
    typeof input.tokenHash !== 'string' ||
    !tokenDigest.test(input.tokenHash) ||
    !Array.isArray(input.deliveries) ||
    !input.deliveries.length ||
    input.deliveries.length > 16
  )
    throw new CloudError('Некорректная очередь Telegram');
  const deliveries = input.deliveries.map(parseDelivery);
  const { rows } = await sql.query<{ state: unknown }>(
    `SELECT s.state FROM cloud_telegram_settings s
       JOIN cloud_telegram_imports i ON i.home_id=s.home_id AND i.hub_id=$2
      WHERE s.home_id=$1 AND s.state#>>'{cursor,tokenHash}'=$3 FOR SHARE OF s`,
    [homeId, hubId, input.tokenHash],
  );
  if (!rows.length) throw new CloudError('Учётные данные Telegram в облаке изменились', 409);
  const records = JSON.stringify(deliveries);
  await insertCloudNotifications(
    sql,
    { hubId, homeId },
    deliveries.map(({ event_id, at, message }) => ({ id: event_id, at, message })),
  );
  await sql.query(
    `INSERT INTO cloud_telegram_deliveries (notification_id,home_id,chat_id,token_hash)
     SELECT n.id,n.home_id,d.value->>'chat_id',$4
       FROM jsonb_array_elements($3::jsonb) WITH ORDINALITY AS d(value,position)
       JOIN cloud_notifications n ON n.hub_id=$1 AND n.home_id=$2 AND n.event_id=(d.value->>'event_id')::uuid
       JOIN cloud_telegram_settings s ON s.home_id=n.home_id
      WHERE ${currentNotification} AND (d.value->>'at')::timestamptz > ${historyCutoff}
        AND EXISTS (SELECT 1 FROM jsonb_array_elements(s.state#>'{config,chats}') AS approved(value)
                     WHERE approved.value->>'chatId'=d.value->>'chat_id')
      ORDER BY d.position
     ON CONFLICT (notification_id,chat_id) DO NOTHING`,
    [hubId, homeId, records, input.tokenHash],
  );
}

/** @brief Lease and finalize home-scoped Telegram alarm deliveries. */
export class CloudTelegramAlarmStore implements TelegramAlarmDeliveryStore {
  /** @brief Restrict delivery leases and acknowledgements to one home. */
  constructor(
    private readonly db: CloudDatabase,
    private readonly homeId: string,
  ) {}

  /** @brief Reconcile queued notifications with the current audience. */
  async cancelRevoked(audience: TelegramAlarmAudience): Promise<void> {
    await cancelRevokedCloudTelegramAlerts(this.db, this.homeId, audience);
  }

  /** @brief Reserve eligible messages for the delivery worker. */
  async claim(
    { tokenHash, chatIds }: TelegramAlarmAudience,
    at: number,
  ): Promise<TelegramAlarmDelivery[]> {
    if (!chatIds.length || !tokenDigest.test(tokenHash)) return [];
    const lease = randomUUID();
    const { rows } = await this.db.query<TelegramAlarmDelivery>(
      `WITH due AS (
         SELECT d.notification_id,d.chat_id FROM cloud_telegram_settings s
           CROSS JOIN jsonb_array_elements(s.state#>'{config,chats}') AS approved(value)
           CROSS JOIN LATERAL (
             SELECT q.notification_id,q.chat_id FROM cloud_telegram_deliveries q
               JOIN cloud_notifications n ON n.id=q.notification_id
              WHERE q.home_id=$1 AND q.token_hash=$2 AND q.state='pending'
                AND q.chat_id=approved.value->>'chatId' AND ${currentNotification}
              ORDER BY q.queue_position LIMIT 1
           ) head
           JOIN cloud_telegram_deliveries d ON d.notification_id=head.notification_id AND d.chat_id=head.chat_id
          WHERE s.home_id=$1 AND s.state#>>'{config,enabled}'='true' AND s.state#>>'{cursor,tokenHash}'=$2
            AND d.chat_id=ANY($3::text[]) AND d.state='pending' AND d.next_attempt_at<=$4
          ORDER BY d.queue_position LIMIT $5 FOR UPDATE OF d SKIP LOCKED
       ), claimed AS (
         UPDATE cloud_telegram_deliveries d SET lease=$6,next_attempt_at=$7,attempts=d.attempts+1
           FROM due WHERE (d.notification_id,d.chat_id)=(due.notification_id,due.chat_id)
         RETURNING d.notification_id,d.chat_id,d.attempts,d.lease
       )
       SELECT c.notification_id AS "eventId",c.chat_id AS "chatId",c.attempts,c.lease,n.message,n.jpeg
         FROM claimed c JOIN cloud_notifications n ON n.id=c.notification_id`,
      [
        this.homeId,
        tokenHash,
        chatIds,
        new Date(at),
        alarmClaimLimit,
        lease,
        new Date(at + alarmLeaseMs),
      ],
    );
    return rows.map(({ message, jpeg, ...target }) => ({
      ...target,
      message: formatTelegramMessage(message.split('\n')),
      ...(jpeg && { jpeg }),
    }));
  }

  /** @brief Commit delivery results and any retry deadline. */
  async finish(
    { eventId, chatId, lease }: TelegramAlarmDelivery,
    result: TelegramAlarmResult,
    at: number,
  ): Promise<void> {
    const retry = typeof result === 'number';
    await this.db.query(
      `UPDATE cloud_telegram_deliveries SET state=$5,next_attempt_at=$6,finished_at=$7,lease=NULL
        WHERE home_id=$1 AND notification_id=$2 AND chat_id=$3 AND lease=$4 AND state='pending'`,
      [
        this.homeId,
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
