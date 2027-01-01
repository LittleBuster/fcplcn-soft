/**
 * @file history.ts
 * @brief Rolling retention for cloud logs, including activity embedded in the last hub snapshot.
 */
import { pruneActivity } from '../../../hub/shared/activity.js';
import { HISTORY_WINDOW_MS, MAX_ALARM_PHOTOS } from '../../../hub/shared/history-retention.js';
import type { HubSnapshot } from '../../../hub/shared/types.js';
import type { SQL } from '../db.js';

// Use an elapsed interval, independent of DST or the database session's time zone.
export const historyCutoff = `(now() - interval '${HISTORY_WINDOW_MS} milliseconds')`;
export const currentNotification = `n.observed_at > ${historyCutoff} AND n.received_at > ${historyCutoff}`;

/** Leave live device state, open outages, scene definitions and permissions untouched. */
export function recentSnapshot(snapshot: HubSnapshot): HubSnapshot {
  const cutoff = new Date(Date.now() - HISTORY_WINDOW_MS).toISOString();
  const commands = snapshot.commands.slice();
  const outages = snapshot.outages?.slice();
  pruneActivity(commands, outages ?? [], cutoff);
  const scenes = { ...snapshot.scenes };
  scenes.runs = scenes.runs.filter((run) => run.startedAt > cutoff);
  if (scenes.activeRun && scenes.activeRun.startedAt <= cutoff) scenes.activeRun = null;
  if (scenes.scheduler) {
    scenes.scheduler = {
      ...scenes.scheduler,
      events: scenes.scheduler.events.filter((event) => event.dueAt > cutoff),
    };
  }
  return { ...snapshot, commands, ...(outages && { outages }), scenes };
}

/** Bound the image payload even during a flood. Keep recipients, text and retries intact. */
export async function limitAlarmPhotos(sql: SQL): Promise<void> {
  await sql.query(
    `UPDATE cloud_notifications SET jpeg=NULL WHERE id IN (
       SELECT id FROM cloud_notifications WHERE jpeg IS NOT NULL
       ORDER BY received_at DESC, id DESC OFFSET $1
     )`,
    [MAX_ALARM_PHOTOS],
  );
}

/** @brief Apply the cloud retention window to stored history and cached activity. */
export async function pruneCloudHistory(sql: SQL): Promise<void> {
  await sql.query('DELETE FROM cloud_sessions WHERE expires_at <= now()');
  await sql.query('DELETE FROM cloud_pair_codes WHERE expires_at <= now()');
  await sql.query('DELETE FROM cloud_invites WHERE expires_at <= now()');
  await sql.query(`DELETE FROM cloud_audit WHERE created_at <= ${historyCutoff}`);
  // Notification recipients and queued Telegram deliveries cascade with their parent.
  await sql.query(`DELETE FROM cloud_notifications n WHERE NOT (${currentNotification})`);
  await limitAlarmPhotos(sql);
  // Keep the broker's retry queue and any recent notifications linked to the old identity.
  await sql.query(
    `DELETE FROM cloud_hubs h WHERE broker_state='revoked' AND revoked_at <= ${historyCutoff}
       AND NOT EXISTS (SELECT 1 FROM cloud_notifications WHERE hub_id=h.id)`,
  );

  // Offline hubs may never publish again. Edit only expired entries in-place so that
  // a concurrent new snapshot cannot be overwritten by an older copy from the app.
  const cutoff = new Date(Date.now() - HISTORY_WINDOW_MS).toISOString();
  const lists = [
    [['commands'], 'createdAt'],
    [['outages'], 'onlineAt'],
    [['scenes', 'runs'], 'startedAt'],
    [['scenes', 'scheduler', 'events'], 'dueAt'],
  ] as const;
  for (const [path, field] of lists) {
    // Hub timestamps are canonical ISO strings in UTC. A null onlineAt is an open outage.
    await sql.query(
      `UPDATE cloud_hubs SET snapshot = jsonb_set(snapshot, $1::text[], (
         SELECT coalesce(jsonb_agg(item ORDER BY ord), '[]'::jsonb)
           FROM jsonb_array_elements(snapshot #> $1::text[]) WITH ORDINALITY AS rows(item, ord)
          WHERE item ->> $2::text IS NULL OR item ->> $2::text > $3
       ), false)
       WHERE CASE WHEN jsonb_typeof(snapshot #> $1::text[]) = 'array' THEN EXISTS (
         SELECT FROM jsonb_array_elements(snapshot #> $1::text[]) AS item
          WHERE item ->> $2::text <= $3
       ) END`,
      [path, field, cutoff],
    );
  }
  await sql.query(
    `UPDATE cloud_hubs SET snapshot = jsonb_set(snapshot, '{scenes,activeRun}', 'null', false)
      WHERE snapshot #>> '{scenes,activeRun,startedAt}' <= $1`,
    [cutoff],
  );
}
