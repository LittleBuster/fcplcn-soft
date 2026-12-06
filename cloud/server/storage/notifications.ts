/** @file Durable alarm delivery and per-user read state, scoped by current home membership. */
import { timingSafeEqual } from 'node:crypto';
import { cloudAccessLock, type CloudDatabase } from '../db.js';
import { CloudError, object, only, uuid } from '../errors.js';
import { digest } from '../totp.js';

const retention = "interval '30 days'";

function notificationEvent(input: unknown) {
  if (
    !object(input) ||
    !only(input, ['id', 'at', 'message']) ||
    !uuid(input.id) ||
    typeof input.at !== 'string' ||
    !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(input.at) ||
    !Number.isFinite(Date.parse(input.at)) ||
    typeof input.message !== 'string' ||
    !input.message.trim() ||
    input.message.length > 4096 ||
    input.message.includes('\0')
  )
    throw new CloudError('Некорректное событие хаба');
  return { id: input.id, at: input.at, message: input.message };
}

export class CloudNotifications {
  constructor(private readonly db: CloudDatabase) {}

  async receive(input: Record<string, unknown>, authorization: unknown): Promise<void> {
    if (
      !only(input, ['hubId', 'installationId', 'events']) ||
      !uuid(input.hubId) ||
      typeof input.installationId !== 'string' ||
      !/^[A-Za-z0-9_-]{16,128}$/.test(input.installationId) ||
      typeof authorization !== 'string' ||
      !/^Bearer [A-Za-z0-9_-]{32,128}$/.test(authorization)
    )
      throw new CloudError('Необходима индивидуальная авторизация хаба', 401);
    if (!Array.isArray(input.events) || !input.events.length || input.events.length > 8)
      throw new CloudError('Укажите от одного до восьми событий хаба');

    const events = input.events.map(notificationEvent);
    const hash = Buffer.from(digest(authorization.slice(7)));
    await this.db.transaction(async (sql) => {
      // Serialize recipient selection with edits to notification flags and home grants.
      await sql.query('SELECT pg_advisory_xact_lock_shared($1)', [cloudAccessLock]);
      const { rows } = await sql.query<{ home_id: string; broker_secret_hash: string }>(
        `SELECT home_id,broker_secret_hash FROM cloud_hubs
          WHERE id=$1 AND installation_id=$2 AND broker_state='active'
            AND revoked_at IS NULL AND broker_secret_hash IS NOT NULL FOR SHARE`,
        [input.hubId, input.installationId],
      );
      const hub = rows[0];
      const expected = hub && Buffer.from(hub.broker_secret_hash);
      if (!expected || expected.length !== hash.length || !timingSafeEqual(hash, expected))
        throw new CloudError('Необходима индивидуальная авторизация хаба', 401);
      await sql.query(
        `WITH inserted AS (
           INSERT INTO cloud_notifications (hub_id,home_id,event_id,observed_at,message)
           SELECT $1,$2,event.id,event.at,event.message
             FROM jsonb_to_recordset($3::jsonb) AS event(id uuid, at timestamptz, message text)
           ON CONFLICT (hub_id,event_id) DO NOTHING
           RETURNING id,home_id
         )
         INSERT INTO cloud_notification_receipts (notification_id,home_id,user_id)
         SELECT n.id,n.home_id,m.user_id FROM inserted n
           JOIN cloud_members m ON m.home_id=n.home_id
           JOIN cloud_users u ON u.id=m.user_id AND u.notifications_enabled`,
        [input.hubId, hub.home_id, JSON.stringify(events)],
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
