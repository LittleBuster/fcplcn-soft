/**
 * @file telegram-migration.ts
 * @brief One-way transfer of private legacy Telegram configuration to the paired cloud.
 */
import { log } from '../../shared/node/service-log.js';
import type { StoredTelegram } from '../telegram/store.js';
import { cloudNotificationTarget } from './notifications.js';
import type { HubCloudStore } from './store.js';

export interface LegacyTelegramSource {
  cloudTransferState(): StoredTelegram | undefined;
  finishCloudTransfer(state: StoredTelegram): void | Promise<void>;
}

export type TransferDeliveries = (
  state: StoredTelegram,
  send: (rows: unknown[]) => Promise<void>,
) => Promise<boolean>;

/** @brief Distinguish a conflicting remote Telegram configuration. */
class MigrationConflict extends Error {
  /** @brief Identify the hub whose Telegram settings conflict with the cloud copy. */
  constructor(readonly hubId: string) {
    super('Cloud Telegram settings conflict');
  }
}

/** @brief Check the cloud acknowledgement before retiring local settings. */
async function acknowledgement(response: Response): Promise<Record<string, unknown> | undefined> {
  if (!response.ok || !response.body) {
    await response.body?.cancel();
    return;
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > 1024) {
        await reader.cancel();
        return;
      }
      chunks.push(value);
    }
    const data: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (data && typeof data === 'object' && !Array.isArray(data))
      return data as Record<string, unknown>;
  } finally {
    reader.releaseLock();
  }
}

/** @brief Transfer legacy Telegram settings to the paired cloud. */
export class HubTelegramMigration {
  private lifetime?: AbortController;
  private interval?: ReturnType<typeof setInterval>;
  private pending?: Promise<void>;
  private conflictingHub?: string;
  private warned = false;

  /** @brief Connect legacy bot settings and pending deliveries to the paired cloud. */
  constructor(
    private readonly source: LegacyTelegramSource,
    private readonly cloud: Pick<HubCloudStore, 'privateConfig'>,
    private readonly transferDeliveries?: TransferDeliveries,
    private readonly request: typeof fetch = fetch,
  ) {}

  /** @brief Start checking for a pending local bot transfer. */
  start(): void {
    if (this.lifetime) return;
    this.lifetime = new AbortController();
    this.interval = setInterval(() => this.tick(), 10_000).unref();
    this.tick();
  }

  /** @brief Cancel future transfer attempts. */
  async stop(): Promise<void> {
    clearInterval(this.interval);
    this.lifetime?.abort();
    await this.pending;
    this.lifetime = undefined;
  }

  /** While credentials are waiting for transfer, keep newly detected alarms on the hub outbox. */
  canDeliverNotifications(): boolean {
    const target = cloudNotificationTarget(this.cloud.privateConfig());
    return !this.source.cloudTransferState() || target?.hubId === this.conflictingHub;
  }

  /** @brief Retry transfer when the active cloud link permits it. */
  private tick(): void {
    const signal = this.lifetime?.signal;
    if (this.pending || !signal || signal.aborted) return;
    this.pending = this.transfer(signal)
      .then(() => {
        this.warned = false;
      })
      .catch((error: unknown) => {
        if (error instanceof MigrationConflict) {
          this.conflictingHub = error.hubId;
          log.warn(
            'TELEGRAM',
            'FCPLCn: настройки Telegram этого дома уже заданы в облаке. Старые настройки сохранены на хабе.',
          );
          return;
        }
        if (!signal.aborted && !this.warned) {
          this.warned = true;
          log.warn('TELEGRAM', 'FCPLCn: перенос Telegram в облако ожидает подтверждения.');
        }
      })
      .finally(() => {
        this.pending = undefined;
      });
  }

  /** @brief Submit the legacy settings and verify the cloud acknowledgement. */
  private async transfer(signal: AbortSignal): Promise<void> {
    const state = this.source.cloudTransferState();
    if (!state) return;
    const config = this.cloud.privateConfig();
    const target = cloudNotificationTarget(config);
    if (!target || !config.claim || target.hubId === this.conflictingHub) return;
    const { hubId, installationId, origin } = target;
    const authorization = 'Bearer ' + config.claim.broker.password;
    const send = async (suffix: 'import' | 'import-deliveries', value: Record<string, unknown>) => {
      const current = cloudNotificationTarget(this.cloud.privateConfig());
      if (
        signal.aborted ||
        current?.hubId !== hubId ||
        current.origin !== origin ||
        current.installationId !== installationId
      )
        throw new Error('Legacy Telegram pairing changed');
      const response = await this.request(`${origin}/api/v1/hubs/telegram/${suffix}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: authorization },
        redirect: 'error',
        body: JSON.stringify({ hubId, installationId, ...value }),
        signal: AbortSignal.any([signal, AbortSignal.timeout(6000)]),
      });
      const reply = await acknowledgement(response);
      if (response.status === 409) throw new MigrationConflict(hubId);
      if (reply?.ok !== true) throw new Error('Legacy Telegram migration not acknowledged');
      return reply;
    };
    const imported = await send('import', { state });
    if (imported.status === 'existing') throw new MigrationConflict(hubId);
    if (imported.status !== 'imported')
      throw new Error('Invalid Telegram migration acknowledgement');
    if (
      this.transferDeliveries &&
      !(await this.transferDeliveries(state, async (deliveries) => {
        await send('import-deliveries', { tokenHash: state.cursor.tokenHash, deliveries });
      }))
    )
      return;
    await this.source.finishCloudTransfer(state);
  }
}
