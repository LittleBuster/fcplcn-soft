/** @file Durable alarm delivery and per-user read state, scoped by current home membership. */
import { cloudAccessLock, type CloudDatabase } from '../db.js';
import { CloudError, object, only, uuid } from '../errors.js';
import { insertCloudNotifications } from './notification-insert.js';
import { authenticatePairedHub } from './paired-hub-auth.js';
import { enqueueCloudTelegramNotifications } from './telegram-alerts.js';
import { MAX_ALARM_CAMERA_JPEG_BYTES } from '../../../hub/shared/cameras.js';

const retention = "interval '30 days'";

function alarmJpeg(value: unknown): string | undefined {
  if (value === undefined) return;
  if (typeof value !== 'string' || value.length > 4 * Math.ceil(MAX_ALARM_CAMERA_JPEG_BYTES / 3))
    throw new CloudError('Недопустимый размер снимка тревоги');
  const image = Buffer.from(value, 'base64');
  if (
    image.length < 4 ||
    image.length > MAX_ALARM_CAMERA_JPEG_BYTES ||
    image.toString('base64') !== value ||
    image.readUInt16BE(0) !== 0xffd8 ||
    image.readUInt16BE(image.length - 2) !== 0xffd9
  )
    throw new CloudError('Снимок тревоги должен быть в формате JPEG');
  return value;
}

function notificationEvent(input: unknown) {
  if (
    !object(input) ||
    !only(input, ['id', 'at', 'message', 'telegram', 'jpeg']) ||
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
    telegram: input.telegram === true,
    jpeg: alarmJpeg(input.jpeg),
  };
}

export class CloudNotifications {
  constructor(private readonly db: CloudDatabase) {}

  async receive(input: Record<string, unknown>, authorization: unknown): Promise<void> {
    if (!only(input, ['hubId', 'installationId', 'events']))
      throw new CloudError('Необходима индивидуальная авторизация хаба', 401);
    await this.db.transaction(async (sql) => {
      // Serialize recipient selection with edits to notification flags and home grants.
      await sql.query('SELECT pg_advisory_xact_lock_shared($1)', [cloudAccessLock]);
      const { hubId, homeId } = await authenticatePairedHub(sql, input, authorization);
      if (!Array.isArray(input.events) || !input.events.length || input.events.length > 8)
        throw new CloudError('Укажите от одного до восьми событий хаба');
      const events = input.events.map(notificationEvent);
      const added = await insertCloudNotifications(sql, { hubId, homeId }, events);
      const requested = new Set(events.filter(({ telegram }) => telegram).map(({ id }) => id));
      await enqueueCloudTelegramNotifications(
        sql,
        homeId,
        added.filter(({ event_id }) => requested.has(event_id)).map(({ id }) => id),
      );
    });
  }

  async list(userId: string) {
    const { rows } = await this.db.query<{
      id: string;
      homeId: string;
      homeName: string;
      at: Date;
      message: string;
      read: boolean;
      unread: number;
    }>(
      `SELECT n.id,n.home_id AS "homeId",h.name AS "homeName",n.observed_at AS at,n.message,
              (r.read_at IS NOT NULL) AS read,
              (count(*) FILTER (WHERE r.read_at IS NULL) OVER ())::integer AS unread
         FROM cloud_notification_receipts r JOIN cloud_notifications n ON n.id=r.notification_id
         JOIN cloud_users u ON u.id=r.user_id AND u.notifications_enabled
         JOIN cloud_homes h ON h.id=r.home_id
        WHERE r.user_id=$1 AND n.received_at >= now()-${retention}
        ORDER BY n.received_at DESC,n.observed_at DESC,n.id LIMIT 80`,
      [userId],
    );
    return {
      unread: rows[0]?.unread ?? 0,
      notifications: rows.map(({ unread: _, ...row }) => ({ ...row, at: row.at.toISOString() })),
    };
  }

  async markRead(userId: string, input: Record<string, unknown>): Promise<void> {
    if (!only(input, ['id']) || (input.id !== undefined && !uuid(input.id)))
      throw new CloudError('Некорректный идентификатор уведомления');
    await this.db.query(
      `UPDATE cloud_notification_receipts r SET read_at=now()
         FROM cloud_notifications n,cloud_users u
        WHERE r.user_id=$1 AND u.id=r.user_id AND u.notifications_enabled
          AND r.notification_id=n.id AND r.read_at IS NULL
          AND ($2::uuid IS NULL OR r.notification_id=$2) AND n.received_at >= now()-${retention}`,
      [userId, input.id ?? null],
    );
  }

  async prune(): Promise<void> {
    await this.db.query(`DELETE FROM cloud_notifications WHERE received_at < now()-${retention}`);
  }
}
