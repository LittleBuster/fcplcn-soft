/** @file Durable PLC alarm recording on the hub without credentials or Telegram transport. */
import type { HubDatabase } from '../database.js';
import { applyHubMigrations } from '../migrations.js';
import { AlarmObservationRecorder } from '../telegram/alarm-recorder.js';
import type { SecurityAlarmCapture } from '../telegram/alarm-photos.js';
import { PostgresTelegramAlarmStore } from '../telegram/postgres-alerts.js';
import type { CloudNotificationTarget } from './notifications.js';

export class HubAlarmPublisher extends AlarmObservationRecorder {
  static async open(
    database: HubDatabase,
    observationDirectory: string,
    cloudNotificationTarget: () => CloudNotificationTarget | undefined,
    captureSecurityAttachment?: SecurityAlarmCapture,
  ) {
    await database.transaction(async (sql) => {
      await sql.query('SELECT pg_advisory_xact_lock(646345)');
      await applyHubMigrations(sql, 'telegramAlarms');
    });
    return new HubAlarmPublisher(new PostgresTelegramAlarmStore(database, false), {
      observationDirectory,
      cloudNotificationTarget,
      publishConnections: true,
      captureSecurityAttachment,
    });
  }
}
