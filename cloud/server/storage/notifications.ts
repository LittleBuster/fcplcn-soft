/**
 * @file notifications.ts
 * @brief Durable alarm delivery and per-user read state, scoped by current home membership.
 */
import { randomUUID } from 'node:crypto';
import { log } from '../../../hub/shared/node/service-log.js';
import { cloudAccessLock, type CloudDatabase } from '../db.js';
import { CloudError, object, only, uuid } from '../errors.js';
import { HUB_LOSS_MS, type HubLinkEvidence } from '../hub-links.js';
import { insertCloudNotifications } from './notification-insert.js';
import { authenticatePairedHub } from './paired-hub-auth.js';
import { enqueueCloudTelegramNotifications } from './telegram-alerts.js';
import { MAX_ALARM_CAMERA_JPEG_BYTES } from '../../../hub/shared/cameras.js';
import { isAlarmMetadata, type AlarmMetadata } from '../../../hub/shared/notification.js';
import { decodeCameraJpeg } from '../camera-jpeg.js';
import { currentNotification, historyCutoff } from './history.js';

const PAGE_SIZE = 80;

/** @brief Validate an optional alarm image before storing it. */
function alarmJpeg(value: unknown): string | undefined {
  if (value === undefined) return;
  if (typeof value !== 'string' || value.length > 4 * Math.ceil(MAX_ALARM_CAMERA_JPEG_BYTES / 3))
    throw new CloudError('Недопустимый размер снимка тревоги');
  if (!decodeCameraJpeg(value, MAX_ALARM_CAMERA_JPEG_BYTES))
    throw new CloudError('Снимок тревоги должен быть в формате JPEG');
  return value;
}

/** @brief Decode accepted event fields from a hub notification. */
function notificationEvent(input: unknown) {
  if (
    !object(input) ||
    !only(input, ['id', 'at', 'message', 'telegram', 'jpeg', 'metadata']) ||
    (input.metadata !== undefined && !isAlarmMetadata(input.metadata)) ||
    !uuid(input.id) ||
    typeof input.at !== 'string' ||
    !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(input.at) ||
    !Number.isFinite(Date.parse(input.at)) ||
    typeof input.message !== 'string' ||
    !input.message.trim() ||
    input.message.length > 4096 ||
    input.message.includes('\0') ||
    (input.telegram !== undefined && typeof input.telegram !== 'boolean') ||
    (input.jpeg !== undefined && input.telegram !== true)
  )
    throw new CloudError('Некорректное событие хаба');
  return {
    id: input.id,
    at: input.at,
    message: input.message,
    metadata: input.metadata,
    telegram: input.telegram === true,
    jpeg: alarmJpeg(input.jpeg),
  };
}

/** @brief Store hub events and expose per-user inbox and read state. */
export class CloudNotifications {
  /** @brief Share the cloud database between event storage and inbox queries. */
  constructor(private readonly db: CloudDatabase) {}

  /** @brief Accept authenticated events and resolve their intended recipients. */
  async receive(
    input: Record<string, unknown>,
    authorization: unknown,
    admit?: (hubId: string, connectionsOnly: boolean) => void,
  ) {
    if (!only(input, ['hubId', 'installationId', 'events']))
      throw new CloudError('Необходима индивидуальная авторизация хаба', 401);
    return this.db.transaction(async (sql) => {
      // Serialize recipient selection with edits to notification flags and home grants.
      await sql.query('SELECT pg_advisory_xact_lock_shared($1)', [cloudAccessLock]);
      const { hubId, homeId } = await authenticatePairedHub(sql, input, authorization);
      if (!Array.isArray(input.events) || !input.events.length || input.events.length > 8)
        throw new CloudError('Укажите от одного до восьми событий хаба');
      const events = input.events.map(notificationEvent);
      admit?.(
        hubId,
        events.every((event) => event.metadata?.kind === 'offline'),
      );
      const added = await insertCloudNotifications(sql, { hubId, homeId }, events);
      const requested = new Set(events.filter(({ telegram }) => telegram).map(({ id }) => id));
      await enqueueCloudTelegramNotifications(
        sql,
        homeId,
        added.filter(({ event_id }) => requested.has(event_id)).map(({ id }) => id),
      );
      return new Set(added.flatMap(({ recipients }) => recipients));
    });
  }

  /** Only the cloud can detect a disconnected hub. Persist each edge with its receipts. */
  async hubConnections(readEvidence: () => HubLinkEvidence) {
    const result = await this.db.transaction(async (sql) => {
      await sql.query('SELECT pg_advisory_xact_lock_shared($1)', [cloudAccessLock]);
      // Sample after waiting for the pool and lock. Snapshot writes can lag live MQTT.
      const { recent, stable } = readEvidence();
      const { rows } = await sql.query<{
        hubId: string;
        homeId: string;
        name: string;
        recovered: boolean;
      }>(
        `WITH changed AS (
           SELECT id FROM cloud_hubs WHERE broker_state='active' AND revoked_at IS NULL
             AND ((link_lost AND id=ANY($2::uuid[]))
               OR (NOT link_lost AND id<>ALL($1::uuid[]) AND last_seen_at>${historyCutoff}
                   AND last_seen_at<=now()-$3 * interval '1 millisecond'))
           ORDER BY id LIMIT 16 FOR UPDATE SKIP LOCKED
         )
         UPDATE cloud_hubs h SET link_lost=NOT h.link_lost FROM changed WHERE h.id=changed.id
         RETURNING h.id AS "hubId",h.home_id AS "homeId",h.name,NOT h.link_lost AS recovered`,
        [recent, stable, HUB_LOSS_MS],
      );
      const recipients = new Set<string>();
      for (const hub of rows) {
        const status = hub.recovered ? 'Связь с хабом восстановлена' : 'Потеряна связь с хабом';
        const [added] = await insertCloudNotifications(sql, hub, [
          {
            id: randomUUID(),
            at: new Date().toISOString(),
            message: status + ' «' + hub.name + '»',
            metadata: { kind: 'offline', recovered: hub.recovered },
          },
        ]);
        for (const id of added?.recipients ?? []) recipients.add(id);
      }
      return { recipients, rows };
    });
    for (const { hubId, recovered } of result.rows) {
      if (recovered) log.info('MQTT', 'Подтверждено восстановление связи с хабом ' + hubId);
      else log.warn('MQTT', 'Подтверждена потеря связи с хабом ' + hubId);
    }
    return result.recipients;
  }

  /** @brief A batch shares one receipt time. Its order survives hub clock changes and pagination. */
  async list(userId: string, before: string | null = null) {
    if (before !== null && !uuid(before)) throw new CloudError('Некорректная страница уведомлений');
    const { rows } = await this.db.query<{
      id: string;
      homeId: string;
      homeName: string;
      at: Date;
      receivedUs: number;
      message: string;
      metadata: AlarmMetadata | null;
      hasPhoto: boolean;
      read: boolean;
      unread: number;
    }>(
      `WITH inbox AS (
         SELECT n.id,n.received_at,n.batch_position,n.observed_at,(r.read_at IS NOT NULL) AS read,
                (count(*) FILTER (WHERE r.read_at IS NULL) OVER ())::integer AS unread
           FROM cloud_notification_receipts r JOIN cloud_notifications n ON n.id=r.notification_id
           JOIN cloud_users u ON u.id=r.user_id AND u.notifications_enabled
          WHERE r.user_id=$1 AND ${currentNotification}
       ), page AS (
         SELECT i.* FROM inbox i LEFT JOIN inbox boundary ON boundary.id=$2::uuid
          WHERE $2 IS NULL
             OR (i.received_at,i.batch_position,i.observed_at)
                < (boundary.received_at,boundary.batch_position,boundary.observed_at)
             OR (i.received_at,i.batch_position,i.observed_at)
                = (boundary.received_at,boundary.batch_position,boundary.observed_at)
                AND i.id > boundary.id
          ORDER BY i.received_at DESC,i.batch_position DESC,i.observed_at DESC,i.id LIMIT $3
       )
       SELECT n.id,n.home_id AS "homeId",h.name AS "homeName",n.observed_at AS at,n.message,
              (extract(epoch FROM n.received_at) * 1000000)::float8 AS "receivedUs",
              n.metadata,(n.jpeg IS NOT NULL) AS "hasPhoto",p.read,p.unread
         FROM page p JOIN cloud_notifications n ON n.id=p.id
         JOIN cloud_homes h ON h.id=n.home_id
        ORDER BY p.received_at DESC,p.batch_position DESC,p.observed_at DESC,p.id`,
      [userId, before, PAGE_SIZE + 1],
    );
    return {
      unread: rows[0]?.unread ?? 0,
      ...(rows.length > PAGE_SIZE && { nextBefore: rows[PAGE_SIZE - 1].id }),
      notifications: rows.slice(0, PAGE_SIZE).map(({ unread: _, metadata, ...row }) => ({
        ...row,
        ...metadata,
        at: row.at.toISOString(),
      })),
    };
  }

  /** Fetch one attachment on demand. A receipt is deleted when membership is revoked. */
  async photo(userId: string, id: string) {
    if (!uuid(id)) throw new CloudError('Снимок недоступен', 404);
    const { rows } = await this.db.query<{ jpeg: Buffer }>(
      `SELECT n.jpeg FROM cloud_notification_receipts r JOIN cloud_notifications n ON n.id=r.notification_id
         JOIN cloud_users u ON u.id=r.user_id AND u.notifications_enabled
        WHERE r.user_id=$1 AND n.id=$2 AND n.jpeg IS NOT NULL AND ${currentNotification}`,
      [userId, id],
    );
    if (!rows.length) throw new CloudError('Снимок недоступен', 404);
    return { jpeg: rows[0].jpeg.toString('base64') };
  }

  /** @brief Acknowledge selected inbox entries for one account. */
  async markRead(userId: string, input: Record<string, unknown>): Promise<void> {
    if (!only(input, ['id', 'ids']) || (input.id !== undefined && input.ids !== undefined))
      throw new CloudError('Некорректный идентификатор уведомления');
    let ids = input.id === undefined ? input.ids : [input.id];
    // Older clients send {} after displaying just the first page.
    if (ids === undefined) ids = (await this.list(userId)).notifications.map(({ id }) => id);
    if (!Array.isArray(ids) || ids.length > PAGE_SIZE || !ids.every(uuid))
      throw new CloudError('Некорректный список уведомлений');
    if (!ids.length) return;
    await this.db.query(
      `UPDATE cloud_notification_receipts r SET read_at=now()
         FROM cloud_notifications n,cloud_users u
        WHERE r.user_id=$1 AND u.id=r.user_id AND u.notifications_enabled
          AND r.notification_id=n.id AND r.read_at IS NULL
          AND r.notification_id=ANY($2::uuid[]) AND ${currentNotification}`,
      [userId, ids],
    );
  }
}
