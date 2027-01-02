/**
 * @file alarm-publisher.ts
 * @brief Durable PLC alarm recording on the hub without credentials or Telegram transport.
 */
import type { HubEngine } from '../../src/engine-types.js';
import type { HubDatabase } from '../database.js';
import type { ActivityJournal } from '../activity-journal.js';
import { scheduleHistoryCleanup } from '../history-cleanup.js';
import { applyHubMigrations } from '../migrations.js';
import { AlarmObservationRecorder, type AlarmRecorderOptions } from '../telegram/alarm-recorder.js';
import type { SecurityAlarmCapture } from '../telegram/alarm-photos.js';
import { PostgresTelegramAlarmStore, pruneAlarmHistory } from '../telegram/postgres-alerts.js';
import type { CloudNotificationTarget } from './notifications.js';

/** @brief Stop PLC observations and drain their journal before closing the database. */
export async function stopEngineAndAlarms(
  engine: Pick<HubEngine, 'stop'>,
  recorder?: Pick<AlarmObservationRecorder, 'stop'>,
) {
  // MQTT and demo callbacks can enqueue observations up to the end of engine shutdown.
  try {
    await engine.stop();
  } finally {
    await recorder?.stop();
  }
}

/** @brief Forward confirmed local alarm events through the configured cloud channel. */
export class HubAlarmPublisher extends AlarmObservationRecorder {
  private stopCleanup?: () => Promise<void>;

  /** @brief Route recorded alarms to the cloud queue and notify its delivery worker. */
  private constructor(
    private readonly database: HubDatabase,
    options: AlarmRecorderOptions & { onQueued?: () => void },
    journal?: ActivityJournal,
  ) {
    super(new PostgresTelegramAlarmStore(database, false, options.onQueued, journal), options);
  }

  /** @brief Prepare stored alarm deliveries for publication. */
  static async open(
    database: HubDatabase,
    observationDirectory: string,
    cloudNotificationTarget: () => CloudNotificationTarget | undefined,
    captureSecurityAttachment?: SecurityAlarmCapture,
    delivery?: Pick<AlarmRecorderOptions, 'securityCameraId'> & {
      onQueued?: () => void;
      journal?: ActivityJournal;
    },
  ) {
    await database.transaction(async (sql) => {
      await sql.query('SELECT pg_advisory_xact_lock(646345)');
      await applyHubMigrations(sql, 'telegramAlarms');
      await pruneAlarmHistory(sql);
    });
    const { journal, ...options } = delivery ?? {};
    const publisher = new HubAlarmPublisher(
      database,
      {
        observationDirectory,
        cloudNotificationTarget,
        publishConnections: true,
        captureSecurityAttachment,
        durableReceipts: true,
        ...options,
      },
      journal,
    );
    if (journal) {
      const pending = await publisher.pendingConnections();
      if (pending.length) {
        // Committed files can survive a read-only disk, even after the PLC was unlinked.
        const { rows } = await database.query<{ id: string }>(
          'SELECT id FROM hub_alarm_receipts WHERE id = ANY($1::text[])',
          [pending.map(({ id }) => id)],
        );
        const saved = new Set(rows.map(({ id }) => id));
        await journal.recoverConnections(
          pending.filter(({ id }) => !saved.has(id)).map(({ outage }) => outage),
        );
      }
    }
    return publisher;
  }

  /** @brief Start forwarding eligible alarm events. */
  override start() {
    super.start();
    this.stopCleanup ??= scheduleHistoryCleanup(() => this.database.transaction(pruneAlarmHistory));
  }

  /** @brief Stop forwarding and release subscriptions. */
  override async stop() {
    await Promise.all([super.stop(), this.stopCleanup?.()]);
    this.stopCleanup = undefined;
  }
}
