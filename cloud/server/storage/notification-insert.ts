/**
 * @file notification-insert.ts
 * @brief Atomically record paired hub incidents and the home recipients at first receipt.
 */
import type { SQL } from '../db.js';
import type { AlarmMetadata } from '../../../hub/shared/notification.js';
import { historyCutoff, limitAlarmPhotos } from './history.js';

/** @brief Insert notification events and their recipient inbox entries together. */
export async function insertCloudNotifications(
  sql: SQL,
  { hubId, homeId }: { hubId: string; homeId: string },
  events: { id: string; at: string; message: string; jpeg?: string; metadata?: AlarmMetadata }[],
) {
  const { rows } = await sql.query<{ id: string; event_id: string; recipients: string[] }>(
    `WITH inserted AS (
       INSERT INTO cloud_notifications (hub_id,home_id,event_id,observed_at,message,jpeg,metadata)
       SELECT $1,$2,event.id,event.at,event.message,decode(event.jpeg,'base64'),event.metadata
         FROM jsonb_to_recordset($3::jsonb) AS event(id uuid, at timestamptz, message text, jpeg text, metadata jsonb)
        WHERE event.at > ${historyCutoff}
       ON CONFLICT (hub_id,event_id) DO NOTHING
       RETURNING id,home_id,event_id
     ), receipts AS (
       INSERT INTO cloud_notification_receipts (notification_id,home_id,user_id)
       SELECT n.id,n.home_id,m.user_id FROM inserted n
         JOIN cloud_members m ON m.home_id=n.home_id
         JOIN cloud_users u ON u.id=m.user_id AND u.notifications_enabled
       RETURNING notification_id,user_id
     )
     SELECT id,event_id, ARRAY(SELECT user_id FROM receipts WHERE notification_id=inserted.id) AS recipients
       FROM inserted ORDER BY array_position($4::uuid[],event_id)`,
    [hubId, homeId, JSON.stringify(events), events.map(({ id }) => id)],
  );
  if (events.some(({ jpeg }) => jpeg)) await limitAlarmPhotos(sql);
  return rows;
}
