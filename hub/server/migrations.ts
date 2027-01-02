/**
 * @file migrations.ts
 * @brief PostgreSQL schema resources shared by startup and deployment schema checks.
 */
import { readFile } from 'node:fs/promises';
import type { HubSql } from './database.js';

const migrations = {
  accounts: ['001_accounts.sql'],
  activity: ['002_activity.sql'],
  scenes: ['003_scene_journal.sql'],
  telegram: ['004_telegram.sql'],
  telegramAlarms: [
    '007_telegram_alarms.sql',
    '011_telegram_alarm_order.sql',
    '019_alarm_receipts.sql',
  ],
  meteo: ['005_meteo.sql', '006_meteo_sensor_names.sql'],
  thermostatHistory: ['008_thermostat_history.sql'],
  heatingHistory: ['009_heating_history.sql'],
  powerHistory: ['014_power_history.sql'],
  runtimeHistory: ['016_runtime_history.sql'],
  systemMetrics: ['017_system_metrics.sql'],
  cloudNotifications: [
    '010_cloud_notification_outbox.sql',
    '012_cloud_notification_telegram.sql',
    '013_cloud_notification_jpeg.sql',
    '015_cloud_notification_metadata.sql',
    '018_cloud_notification_order.sql',
  ],
};

/** Apply the store's idempotent migrations under its existing startup lock and transaction. */
export async function applyHubMigrations(sql: HubSql, store: keyof typeof migrations) {
  for (const file of migrations[store]) {
    const migration = await readFile(new URL(`./migrations/${file}`, import.meta.url), 'utf8');
    await sql.query(migration);
  }
}
