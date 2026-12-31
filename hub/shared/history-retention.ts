/**
 * @file history-retention.ts
 * @brief Rolling seven-day window used by the hub's graph and event stores.
 */
export const HISTORY_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
export const HISTORY_PRUNE_INTERVAL_MS = 60_000;
// 512 × 720 KiB = 360 MiB per database. Older alarms are still delivered as text.
export const MAX_ALARM_PHOTOS = 512;
