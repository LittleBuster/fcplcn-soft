/**
 * @file postgres-alerts.ts
 * @brief Durable alarm journal and leased Telegram deliveries on the Linux hub.
 */
import { randomUUID } from 'node:crypto';
import { HISTORY_WINDOW_MS } from '../../shared/history-retention.js';
import { alarmMetadata } from '../../shared/notification.js';
import type { HubDatabase, HubSql } from '../database.js';
import type { ActivityJournal } from '../activity-journal.js';
import type { DeviceOutage } from '../../shared/activity.js';
import { enqueueCloudNotifications, type CloudNotificationTarget } from '../cloud/notifications.js';
import {
  alarmClaimLimit,
  alarmLeaseMs,
  alarmTokenHash,
  deviceAlarmSources,
  matchRestoredLatches,
  needsLatchLookup,
  newAlarmDeliveries,
  recoveredAlarmDeliveries,
  type TelegramAlarm,
  type TelegramAlarmAudience,
  type TelegramAlarmDelivery,
  type TelegramAlarmResult,
  type TelegramAlarmStore,
} from './alerts.js';

/** Expire old deliveries even when their incident is still active. Its key prevents repeat alerts. */
export async function pruneAlarmHistory(sql: HubSql) {
  const cutoff = new Date(Date.now() - HISTORY_WINDOW_MS);
  await sql.query('DELETE FROM hub_alarm_receipts WHERE observed_at <= $1', [cutoff]);
  await sql.query(
    `DELETE FROM hub_telegram_alarm_deliveries d USING hub_telegram_alarms a
     WHERE d.event_id = a.id AND a.observed_at <= $1`,
    [cutoff],
  );
  await sql.query('DELETE FROM hub_telegram_alarms WHERE resolved_at <= $1', [cutoff]);
  // An incident still covering part of this week needs its identity, not its old message.
  await sql.query(
    "UPDATE hub_telegram_alarms SET message = '' WHERE observed_at <= $1 AND message <> ''",
    [cutoff],
  );
}

/** Call inside the Telegram settings transaction when a token or chat grant changes. */
export async function cancelRevokedTelegramAlerts(
  sql: HubSql,
  token: string | null,
  chatIds: string[],
): Promise<void> {
  await cancelRevoked(sql, { tokenHash: alarmTokenHash(token), chatIds });
}

/** @brief Cancel deliveries for chats that no longer have permission. */
async function cancelRevoked(sql: HubSql, { tokenHash, chatIds }: TelegramAlarmAudience) {
  await sql.query(
    `UPDATE hub_telegram_alarm_deliveries
        SET state = 'canceled', finished_at = now(), lease = NULL
      WHERE state = 'pending' AND (token_hash <> $1 OR NOT (chat_id = ANY($2::text[])))`,
    [tokenHash, chatIds],
  );
}

/** @brief Persist the bot’s pending alarm delivery queue in PostgreSQL. */
export class PostgresTelegramAlarmStore implements TelegramAlarmStore {
  /** @brief Select local or cloud delivery and notify the worker when an alarm is queued. */
  constructor(
    private readonly database: HubDatabase,
    private readonly deliverLocally = true,
    private readonly onQueued?: () => void,
    private readonly journal?: ActivityJournal,
  ) {}

  /** @brief Save an alarm transition and its eligible deliveries. */
  async observe(
    source: string,
    active: TelegramAlarm[],
    audience: TelegramAlarmAudience,
    at: number,
    held: string[] = [],
    recovered: TelegramAlarm[] = [],
    cloudTarget?: CloudNotificationTarget,
    cameraId?: string,
    receipt?: { id: string; outage?: DeviceOutage },
  ) {
    const queued = await this.database.transaction(async (sql) => {
      // A pairing upgrade keeps the old observation journal and all active incident keys.
      await sql.query('SELECT pg_advisory_xact_lock(646345)');
      if (receipt) {
        const inserted = await sql.query(
          'INSERT INTO hub_alarm_receipts(id, observed_at) VALUES ($1, $2) ON CONFLICT DO NOTHING',
          [receipt.id, new Date(at)],
        );
        if (!inserted.rowCount) return 0;
        if (receipt.outage) await this.journal?.persistConnection(sql, receipt.outage);
      }
      if (this.deliverLocally)
        await sql.query('SELECT id FROM hub_telegram_settings WHERE id = 1 FOR NO KEY UPDATE');
      let previous: Set<string> | undefined;
      const restore = needsLatchLookup(source, active);
      if (restore || recovered.length || active.some(({ group }) => group)) {
        const { rows } = await sql.query<{ alarm_key: string }>(
          'SELECT alarm_key FROM hub_telegram_alarms WHERE source = $1 AND resolved_at IS NULL',
          [source],
        );
        previous = new Set(rows.map(({ alarm_key }) => alarm_key));
        if (restore) active = matchRestoredLatches(active, previous);
      }
      const stillActive = new Set([...active.map(({ key }) => key), ...held]);
      const recoveries = recoveredAlarmDeliveries(
        recovered.filter(({ key }) => !stillActive.has(key)),
        previous,
      );
      const observed = [
        ...newAlarmDeliveries(active, previous).map((incident) => ({
          ...incident,
          recovered_from: null,
        })),
        ...recoveries
          .filter(({ deliver }) => deliver)
          .map((incident) => ({
            ...incident,
            key: `recovered/${incident.key}`,
            recovered_from: incident.key,
          })),
      ].map((incident) => ({
        id: randomUUID(),
        ...incident,
      }));
      const observedAt = new Date(at);
      const deliverable = observed.filter(({ deliver }) => deliver);
      const { rows } = await sql.query<{ id: string }>(
        `WITH resolved AS (
         UPDATE hub_telegram_alarms SET resolved_at = $3
          WHERE source = $1 AND resolved_at IS NULL AND NOT (alarm_key = ANY($2::text[]))
         RETURNING alarm_key
       ), incidents AS (
         INSERT INTO hub_telegram_alarms(id, source, alarm_key, observed_at, resolved_at, message)
         SELECT item.id, $1, item.key, $3, CASE WHEN item.recovered_from IS NOT NULL THEN $3 END, item.message
           FROM jsonb_to_recordset($4::jsonb) AS item(id uuid, key text, message text, recovered_from text)
          WHERE item.recovered_from IS NULL
             OR EXISTS (SELECT 1 FROM resolved WHERE alarm_key = item.recovered_from)
         ON CONFLICT (source, alarm_key) WHERE resolved_at IS NULL DO NOTHING
         RETURNING id
       )${
         this.deliverLocally
           ? `, telegram_deliveries AS (
         INSERT INTO hub_telegram_alarm_deliveries(event_id, chat_id, token_hash, next_attempt_at)
         SELECT incidents.id, approved.chat_id, settings.token_hash, $3
           FROM incidents CROSS JOIN hub_telegram_settings settings
           JOIN hub_telegram_users approved ON approved.settings_id = settings.id
          WHERE settings.enabled AND settings.token_hash = $5 AND incidents.id = ANY($7::uuid[])
            AND approved.chat_id = ANY($6::text[])
          ORDER BY array_position($7::uuid[], incidents.id), approved.chat_id
       )`
           : ''
       } SELECT id FROM incidents`,
        [
          source,
          [...stillActive],
          observedAt,
          JSON.stringify(observed.map(({ jpeg: _, ...incident }) => incident)),
          ...(this.deliverLocally
            ? [audience.tokenHash, audience.chatIds, deliverable.map(({ id }) => id)]
            : []),
        ],
      );
      if (cloudTarget && rows.length) {
        const inserted = new Set(rows.map(({ id }) => id));
        const messages = deliverable
          .filter(({ id }) => inserted.has(id))
          .map(({ id, message, jpeg, recovered_from }) => ({
            id,
            message,
            jpeg,
            metadata: alarmMetadata(source, recovered_from !== null, cameraId),
          }));
        await enqueueCloudNotifications(
          sql,
          cloudTarget,
          observedAt,
          messages,
          !this.deliverLocally,
        );
        return messages.length;
      }
    });
    if (queued) this.onQueued?.();
  }

  /** @brief Lease pending deliveries for the current audience. */
  async claim({ tokenHash, chatIds }: TelegramAlarmAudience, at: number) {
    if (!chatIds.length) return [];
    const lease = randomUUID();
    // Choose the oldest pending event before checking eligibility for retry.
    // A leased event or an event in backoff holds only its recipient's queue.
    const result = await this.database.query<TelegramAlarmDelivery>(
      `WITH due AS (
         SELECT d.event_id, d.chat_id
           FROM hub_telegram_users u
           JOIN hub_telegram_settings s ON s.id = u.settings_id
           CROSS JOIN LATERAL (
             SELECT event_id FROM hub_telegram_alarm_deliveries
              WHERE state = 'pending' AND token_hash = $1 AND chat_id = u.chat_id
              ORDER BY queue_position LIMIT 1
           ) head
           JOIN hub_telegram_alarm_deliveries d ON d.event_id = head.event_id AND d.chat_id = u.chat_id
          WHERE s.enabled AND s.token_hash = $1 AND u.chat_id = ANY($2::text[])
            AND d.state = 'pending' AND d.next_attempt_at <= $3
          ORDER BY d.queue_position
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

  /** @brief Retire stored alarm state for one device. */
  async forgetDevice(deviceId: string) {
    await this.database.query('DELETE FROM hub_telegram_alarms WHERE source = ANY($1::text[])', [
      deviceAlarmSources(deviceId),
    ]);
  }

  /** @brief Commit the result of a leased delivery. */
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
