/**
 * @file history-cleanup.ts
 * @brief Scheduled retention of bounded device and connection histories.
 */
import { log } from '../shared/node/service-log.js';
import { HISTORY_PRUNE_INTERVAL_MS } from '../shared/history-retention.js';

/** Run cleanup while idle too. Drain outstanding work before closing the database. */
export function scheduleHistoryCleanup(cleanup: () => Promise<void>): () => Promise<void> {
  let running: Promise<void> | undefined;
  let failed = false;
  const timer = setInterval(() => {
    if (running) return;
    running = Promise.resolve()
      .then(cleanup)
      .then(() => {
        failed = false;
      })
      .catch(() => {
        if (!failed) log.error('DATABASE', 'Не удалось удалить записи истории старше семи дней.');
        failed = true;
      })
      .finally(() => {
        running = undefined;
      });
  }, HISTORY_PRUNE_INTERVAL_MS).unref();
  return async () => {
    clearInterval(timer);
    await running;
  };
}

/** Recheck the window when draining a queue after a database outage. */
export function takeHistoryRows<T>(
  pending: Map<string, T>,
  cutoff: number,
  timestamp: (row: T) => number,
): T[] {
  const rows: T[] = [];
  for (const row of pending.values()) if (timestamp(row) >= cutoff) rows.push(row);
  pending.clear();
  return rows;
}
