/** @file Durable PLC alarm recording on the hub without credentials or Telegram transport. */
import type { HubDatabase } from '../database.js';
import { scheduleHistoryCleanup } from '../history-cleanup.js';
import { applyHubMigrations } from '../migrations.js';
import { AlarmObservationRecorder, type AlarmRecorderOptions } from '../telegram/alarm-recorder.js';
import type { SecurityAlarmCapture } from '../telegram/alarm-photos.js';
import { PostgresTelegramAlarmStore, pruneAlarmHistory } from '../telegram/postgres-alerts.js';
import type { CloudNotificationTarget } from './notifications.js';

export class HubAlarmPublisher extends AlarmObservationRecorder {
  private stopCleanup?: () => Promise<void>;

  private constructor(
    private readonly database: HubDatabase,
    options: AlarmRecorderOptions & { onQueued?: () => void },
  ) {
    super(new PostgresTelegramAlarmStore(database, false, options.onQueued), options);
  }

  static async open(
    database: HubDatabase,
    observationDirectory: string,
    cloudNotificationTarget: () => CloudNotificationTarget | undefined,
    captureSecurityAttachment?: SecurityAlarmCapture,
    delivery?: Pick<AlarmRecorderOptions, 'securityCameraId'> & { onQueued?: () => void },
  ) {
    await database.transaction(async (sql) => {
      await sql.query('SELECT pg_advisory_xact_lock(646345)');
      await applyHubMigrations(sql, 'telegramAlarms');
      await pruneAlarmHistory(sql);
    });
    return new HubAlarmPublisher(database, {
      observationDirectory,
      cloudNotificationTarget,
      publishConnections: true,
      captureSecurityAttachment,
      ...delivery,
    });
  }

  override start() {
    super.start();
    this.stopCleanup ??= scheduleHistoryCleanup(() => this.database.transaction(pruneAlarmHistory));
  }

  override async stop() {
    await Promise.all([super.stop(), this.stopCleanup?.()]);
    this.stopCleanup = undefined;
  }
}
