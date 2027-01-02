/**
 * @file notifications.ts
 * @brief Durable HTTPS delivery of confirmed alarm notifications to the paired cloud.
 */
import { log } from '../../shared/node/service-log.js';
import type { HubDatabase, HubSql } from '../database.js';
import { MAX_ALARM_PHOTOS } from '../../shared/history-retention.js';
import type { AlarmMetadata } from '../../shared/notification.js';
import { applyHubMigrations } from '../migrations.js';
import type { CloudSettings, HubCloudStore } from './store.js';

export interface CloudNotificationTarget {
  hubId: string;
  installationId: string;
  origin: string;
}

interface CloudNotification {
  id: string;
  message: string;
  jpeg?: string;
  metadata?: AlarmMetadata;
}

const batchSize = 8;
const pollMs = 5000;
// Allow two attempts per batch on older clouds (160 uploads per 15 min).
const connectionBatchMs = 12_000;
const requestTimeoutMs = 5000;
const maximumRequestBytes = 80 * 1024;
const maximumPhotoRequestBytes = 2 * 1024 * 1024;
const maximumReplyBytes = 1024;

/** @brief Resolve the cloud endpoint for the current linked hub. */
export function cloudNotificationTarget(
  config: CloudSettings,
): CloudNotificationTarget | undefined {
  if (!config.enabled || !config.claim || !config.url) return;
  return { hubId: config.claim.hubId, installationId: config.installationId, origin: config.url };
}

/** @brief Identify a queued notification for delivery tracking. */
function identity(target: CloudNotificationTarget) {
  return [target.hubId, target.installationId, target.origin];
}

/** Convert only the markup and escapes emitted by formatTelegramMessage to plain text. */
export function plainMessage(message: string): string {
  return message
    .replace(/<\/?(?:b|i|code|blockquote)>/g, '')
    .replace(/&(amp|lt|gt);/g, (entity) =>
      entity === '&amp;' ? '&' : entity === '&lt;' ? '<' : '>',
    )
    .replaceAll('\0', '')
    .slice(0, 4096)
    .replace(/[\uD800-\uDBFF]$/u, '')
    .trim();
}

/** @brief Bound alarm image data attached to notification batches. */
async function limitAlarmPhotos(sql: HubSql) {
  await sql.query(
    `UPDATE hub_cloud_notification_outbox SET jpeg=NULL WHERE event_id IN (
       SELECT event_id FROM hub_cloud_notification_outbox WHERE jpeg IS NOT NULL
       ORDER BY queue_position DESC NULLS LAST, observed_at DESC, event_id DESC OFFSET $1
     )`,
    [MAX_ALARM_PHOTOS],
  );
}

/** Called under the alarm journal transaction, after filtering actual new incidents. */
export async function enqueueCloudNotifications(
  sql: HubSql,
  target: CloudNotificationTarget,
  observedAt: Date,
  incidents: CloudNotification[],
  telegram = false,
): Promise<void> {
  const rows = incidents
    .map(({ id, message, jpeg, metadata }) => ({
      id,
      metadata,
      message: plainMessage(message),
      ...(telegram && jpeg && { jpeg }),
    }))
    .filter(({ message }) => message.length > 0);
  if (!rows.length) return;
  await sql.query(
    `INSERT INTO hub_cloud_notification_outbox
       (event_id, hub_id, installation_id, cloud_origin, observed_at, message, telegram, jpeg, metadata)
     SELECT item.id, $1, $2, $3, $4, item.message, $6, decode(item.jpeg, 'base64'), item.metadata
       FROM jsonb_to_recordset($5::jsonb) AS item(id uuid, message text, jpeg text, metadata jsonb)
     ON CONFLICT (event_id) DO NOTHING`,
    [...identity(target), observedAt, JSON.stringify(rows), telegram],
  );
  if (rows.some(({ jpeg }) => jpeg)) await limitAlarmPhotos(sql);
}

/** @brief Check that the cloud accepted the delivered events. */
async function acknowledged(response: Response): Promise<boolean> {
  if (!response.body) return false;
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > maximumReplyBytes) {
        await reader.cancel();
        return false;
      }
      chunks.push(value);
    }
    const reply = JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown;
    return Boolean(reply && typeof reply === 'object' && 'ok' in reply && reply.ok === true);
  } finally {
    reader.releaseLock();
  }
}

/** @brief Persist and deliver hub notifications to the linked cloud. */
export class HubCloudNotifications {
  private readonly request: typeof fetch;
  private interval?: ReturnType<typeof setInterval>;
  private lifecycle?: AbortController;
  private task?: Promise<void>;
  private pending = false;
  private reportedFailure = false;
  private cooldown = { pairing: '', connections: 0, alarms: 0 };

  /** @brief Bind queued deliveries to the current cloud settings and permission check. */
  private constructor(
    private readonly database: HubDatabase,
    private readonly store: Pick<HubCloudStore, 'privateConfig'>,
    request = fetch,
    private readonly mayDeliver = () => true,
  ) {
    this.request = request;
  }

  /** @brief Recover persisted notifications awaiting cloud delivery. */
  static async open(
    database: HubDatabase,
    store: Pick<HubCloudStore, 'privateConfig'>,
    request?: typeof fetch,
    mayDeliver?: () => boolean,
  ) {
    await database.transaction(async (sql) => {
      await sql.query('SELECT pg_advisory_xact_lock(646339)');
      await applyHubMigrations(sql, 'cloudNotifications');
      await limitAlarmPhotos(sql);
    });
    return new HubCloudNotifications(database, store, request, mayDeliver);
  }

  /** @brief Start the background delivery worker. */
  start(): void {
    if (this.lifecycle) return;
    this.lifecycle = new AbortController();
    this.interval = setInterval(() => this.tick(), pollMs).unref();
    this.tick();
  }

  /** @brief Stop delivery and release the retry timer. */
  async stop(): Promise<void> {
    clearInterval(this.interval);
    this.interval = undefined;
    this.lifecycle?.abort();
    await this.task;
    this.lifecycle = undefined;
  }

  /** Wake on commit; keep the timer as a retry after downtime or failed transfers. */
  flush(): void {
    if (this.task) this.pending = true;
    else this.tick();
  }

  /** @brief Check the current link and outstanding delivery queue. */
  private tick(): void {
    const signal = this.lifecycle?.signal;
    if (this.task || !signal || signal.aborted) return;
    this.task = this.deliver(signal)
      .then(() => {
        this.reportedFailure = false;
      })
      .catch(() => {
        if (!signal.aborted && !this.reportedFailure) {
          this.reportedFailure = true;
          log.error('CLOUD', 'Уведомления не переданы в облако. Хаб повторит отправку.');
        }
      })
      .finally(() => {
        this.task = undefined;
        if (this.pending) {
          this.pending = false;
          this.tick();
        }
      });
  }

  /** @brief Send a batch and remove only acknowledged events. */
  private async deliver(signal: AbortSignal): Promise<void> {
    await this.database.query(
      "DELETE FROM hub_cloud_notification_outbox WHERE observed_at <= now() - interval '168 hours'",
    );
    const config = this.store.privateConfig();
    const target = cloudNotificationTarget(config);
    if (!target || signal.aborted || !this.mayDeliver()) return;
    const pairing = JSON.stringify(identity(target));
    if (this.cooldown.pairing !== pairing) this.cooldown = { pairing, connections: 0, alarms: 0 };
    const now = performance.now();
    const connections = now >= this.cooldown.connections;
    const alarms = now >= this.cooldown.alarms;
    if (!connections && !alarms) return;
    await this.database.transaction(async (sql) => {
      // One bounded attempt per pairing, even when two processes overlap during a restart.
      const { rows: locks } = await sql.query<{ acquired: boolean }>(
        "SELECT pg_try_advisory_xact_lock(hashtextextended(current_schema() || ':cloud-notifications:' || $1, 0)) AS acquired",
        [target.hubId],
      );
      if (!locks[0]?.acquired || signal.aborted) return;
      const { rows } = await sql.query<
        Omit<CloudNotification, 'jpeg'> & { at: Date; telegram: boolean; jpeg: Buffer | null }
      >(
        `SELECT event_id AS id, observed_at AS at, message, telegram, jpeg, metadata
           FROM hub_cloud_notification_outbox
          WHERE hub_id = $1 AND installation_id = $2 AND cloud_origin = $3
            AND observed_at > now() - interval '168 hours'
            AND ($5 OR (metadata->>'kind') IS DISTINCT FROM 'offline')
            AND ($6 OR metadata->>'kind' = 'offline')
          ORDER BY (metadata->>'kind' IS NOT DISTINCT FROM 'offline'),
                   queue_position NULLS FIRST, observed_at, event_id LIMIT $4`,
        [...identity(target), batchSize, connections, alarms],
      );
      const current = this.store.privateConfig();
      const destination = cloudNotificationTarget(current);
      if (
        !rows.length ||
        signal.aborted ||
        !this.mayDeliver() ||
        !destination ||
        destination.hubId !== target.hubId ||
        destination.installationId !== target.installationId ||
        destination.origin !== target.origin ||
        !current.claim
      )
        return;
      const events = rows.map(({ id, at, message, telegram, jpeg, metadata }) => ({
        id,
        at: at.toISOString(),
        message,
        ...(metadata && { metadata }),
        ...(telegram && { telegram: true }),
        ...(telegram && jpeg && { jpeg: jpeg.toString('base64') }),
      }));
      const payload = { hubId: target.hubId, installationId: target.installationId, events };
      const channel = events.every(({ metadata }) => metadata?.kind === 'offline')
        ? 'connections'
        : 'alarms';
      const authorization = 'Bearer ' + current.claim.broker.password;
      const send = (body: string, timeout: number) =>
        this.request(target.origin + '/api/v1/hubs/notifications', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: authorization,
          },
          body,
          redirect: 'error',
          signal: AbortSignal.any([signal, AbortSignal.timeout(timeout)]),
        });
      const upload = async (hasPhoto: boolean) => {
        const limit = hasPhoto ? maximumPhotoRequestBytes : maximumRequestBytes;
        let body = JSON.stringify(payload);
        while (Buffer.byteLength(body) > limit && events.length > 1) {
          events.pop();
          body = JSON.stringify(payload);
        }
        let response: Response;
        try {
          const timeout = hasPhoto ? 9000 : requestTimeoutMs;
          response = await send(body, timeout);
          // A photo failure can precede the first schema rejection on the text fallback.
          if (response.status === 400 && events.some(({ metadata }) => metadata)) {
            await response.body?.cancel();
            signal.throwIfAborted();
            for (const event of events) delete event.metadata;
            response = await send(JSON.stringify(payload), timeout);
          }
          // A reset may also interrupt the receipt after the cloud committed the events.
          if (response.status === 200) return await acknowledged(response);
        } catch (error) {
          // Transport and receipt failures (including truncated JSON) can differ by proxy.
          if (hasPhoto && !signal.aborted) return false;
          throw error;
        }
        if (response.status === 429) {
          // Link rate limits must not hold up the first leak, security or power alarm.
          const seconds = Number(response.headers.get('retry-after'));
          const wait =
            Number.isFinite(seconds) && seconds > 0 ? Math.min(seconds, 900) * 1000 : pollMs;
          this.cooldown[channel] = performance.now() + wait;
          this.pending = true;
        }
        // A broken error body must not change the decision made from the HTTP status.
        await response.body?.cancel().catch(() => {});
        if (hasPhoto && ([400, 408, 413].includes(response.status) || response.status >= 500))
          return false;
        throw new Error('Cloud notifications not acknowledged');
      };
      const hasPhoto = events.some(({ jpeg }) => jpeg);
      let accepted = await upload(hasPhoto);
      if (hasPhoto && !accepted) {
        // Keep the original event IDs so a lost receipt cannot create duplicate deliveries.
        signal.throwIfAborted();
        for (const event of events) delete event.jpeg;
        accepted = await upload(false);
      }
      if (!accepted) throw new Error('Cloud notifications not acknowledged');
      if (channel === 'connections')
        this.cooldown.connections = performance.now() + connectionBatchMs;
      await sql.query(
        `DELETE FROM hub_cloud_notification_outbox
          WHERE hub_id = $1 AND installation_id = $2 AND cloud_origin = $3
            AND event_id = ANY($4::uuid[])`,
        [...identity(target), events.map(({ id }) => id)],
      );
      if (rows.length === batchSize || events.length < rows.length) this.pending = true;
    });
  }
}
