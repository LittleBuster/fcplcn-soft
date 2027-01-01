/**
 * @file telegram-deliveries.ts
 * @brief Read and retire the original pending Telegram deliveries after cloud acknowledgement.
 */
import { HISTORY_WINDOW_MS } from '../../shared/history-retention.js';
import type { HubDatabase } from '../database.js';
import { plainMessage } from './notifications.js';

export interface LegacyTelegramDelivery {
  eventId: string;
  chatId: string;
  at: string;
  message: string;
}

/** @brief Read unacknowledged alarm deliveries from the legacy bot store. */
export async function readLegacyTelegramDeliveries(
  database: HubDatabase,
  tokenHash: string,
  chatIds: string[],
): Promise<LegacyTelegramDelivery[]> {
  if (!tokenHash || !chatIds.length) return [];
  const { rows } = await database.query<{
    eventId: string;
    chatId: string;
    at: Date;
    message: string;
  }>(
    `SELECT d.event_id AS "eventId", d.chat_id AS "chatId", a.observed_at AS at, a.message
       FROM hub_telegram_alarm_deliveries d
       JOIN hub_telegram_alarms a ON a.id = d.event_id
      WHERE d.state = 'pending' AND d.token_hash = $1 AND d.chat_id = ANY($2::text[])
        AND a.observed_at > $3
      ORDER BY d.queue_position LIMIT 16`,
    [tokenHash, chatIds, new Date(Date.now() - HISTORY_WINDOW_MS)],
  );
  const deliveries = rows.map(({ at, message, ...target }) => ({
    ...target,
    at: at.toISOString(),
    message: plainMessage(message),
  }));
  while (deliveries.length > 1 && Buffer.byteLength(JSON.stringify(deliveries)) > 76 * 1024)
    deliveries.pop();
  return deliveries;
}

/** @brief Mark migrated legacy alarm deliveries as transferred. */
export async function acknowledgeLegacyTelegramDeliveries(
  database: HubDatabase,
  tokenHash: string,
  deliveries: readonly LegacyTelegramDelivery[],
): Promise<void> {
  if (!deliveries.length) return;
  await database.query(
    `UPDATE hub_telegram_alarm_deliveries d
        SET state = 'canceled', finished_at = now(), lease = NULL
       FROM jsonb_to_recordset($2::jsonb) AS item(event_id uuid, chat_id text)
      WHERE d.state = 'pending' AND d.token_hash = $1
        AND d.event_id = item.event_id AND d.chat_id = item.chat_id`,
    [
      tokenHash,
      JSON.stringify(
        deliveries.map(({ eventId, chatId }) => ({ event_id: eventId, chat_id: chatId })),
      ),
    ],
  );
}
