/** @file One-use, expiring home claims and individually revocable hub identities. */
import { createHmac, createPublicKey, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import type { CloudBrokerCredentials, CloudHubView } from '../../hub/shared/cloud.js';
import type { CloudDatabase } from './db.js';
import { CloudError, label, only, uuid } from './errors.js';
import { CloudHubRepository } from './storage/hubs.js';
import { digest } from './totp.js';
import type { CloudHomes } from './users.js';
import type { HubView } from '../shared/api.js';

export interface HubProvisioner {
  provision(hubId: string, password?: string): Promise<CloudBrokerCredentials>;
  credentials(hubId: string, password: string): CloudBrokerCredentials;
  revoke(hubId: string): Promise<unknown>;
}
export class CloudPairing {
  private readonly provisioning = new Set<string>();
  private readonly cleaning = new Map<string, Promise<void>>();
  private reconciliation: Promise<void> | null = null;

  constructor(
    readonly db: CloudDatabase,
    readonly homes: CloudHomes,
    readonly provisioner: HubProvisioner,
    readonly live: (id: string) => Pick<CloudHubView, 'online' | 'lastSeenAt'>,
    readonly disconnectHub: (id: string) => void,
    private readonly hubsStore = new CloudHubRepository(db),
    private readonly claimKey: Buffer,
  ) {}
  async create(actor: string, homeId: string) {
    const code = randomBytes(10).toString('hex').toUpperCase();
    const expiresAt = await this.db.transaction(async (sql) => {
      await this.homes.lockConfiguration(sql, actor, homeId);
      return this.hubsStore.createCode(sql, digest(code), homeId, actor);
    });
    return { code: code.match(/.{1,4}/g)!.join('-'), expiresAt: expiresAt.toISOString() };
  }
  async claim(input: Record<string, unknown>) {
    if (
      !only(input, ['code', 'installationId', 'name', 'publicKey', 'claimProof']) ||
      typeof input.code !== 'string' ||
      !/^[0-9A-Fa-f-]{20,24}$/.test(input.code) ||
      typeof input.installationId !== 'string' ||
      !/^[A-Za-z0-9_-]{16,128}$/.test(input.installationId) ||
      (input.name !== undefined && !label(input.name)) ||
      (input.claimProof !== undefined &&
        (typeof input.claimProof !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(input.claimProof))) ||
      (input.publicKey !== undefined &&
        (typeof input.publicKey !== 'string' || input.publicKey.length > 4096))
    )
      throw new CloudError('Укажите код привязки и идентификатор хаба');
    if (input.publicKey) {
      try {
        createPublicKey(input.publicKey as string);
      } catch {
        throw new CloudError('Некорректный открытый ключ хаба');
      }
    }
    const codeHash = digest(input.code.replaceAll('-', '').toUpperCase());
    const installationId = input.installationId;
    const proof = input.claimProof as string | undefined;
    if (proof) {
      const current = await this.hubsStore.recoverableClaim(installationId, codeHash);
      if (current) {
        const password = this.claimPassword(current.id, proof);
        const hash = digest(password);
        if (
          hash.length !== current.broker_secret_hash.length ||
          !timingSafeEqual(Buffer.from(hash), Buffer.from(current.broker_secret_hash))
        )
          throw new CloudError('Код привязки неверен, использован или истёк', 404);
        return {
          protocolVersion: 1,
          hubId: current.id,
          homeId: current.home_id,
          broker: this.provisioner.credentials(current.id, password),
        };
      }
    }

    const hubId = randomUUID();
    this.provisioning.add(hubId);
    try {
      const homeId = await this.db.transaction(async (sql) => {
        const pair = await this.hubsStore.lockValidPairCode(sql, codeHash);
        await this.hubsStore.reserve(sql, {
          id: hubId,
          homeId: pair.home_id,
          name: String(input.name || 'FCPLCn Хаб'),
          installationId,
          publicKey: input.publicKey ? String(input.publicKey) : null,
          claimCodeHash: proof ? codeHash : null,
        });
        return pair.home_id;
      });

      const broker = await this.provisioner.provision(
        hubId,
        proof ? this.claimPassword(hubId, proof) : undefined,
      );
      const secretHash = digest(broker.password);
      try {
        await this.db.transaction(async (sql) => {
          const pair = await this.hubsStore.lockValidPairCode(sql, codeHash, homeId);
          await this.hubsStore.activate(sql, hubId, codeHash, secretHash);
          await this.homes.audit(homeId, pair.created_by, 'hub.claim', hubId, 'applied', null, sql);
        });
      } catch (error) {
        // A lost COMMIT response does not necessarily mean PostgreSQL rolled back activation.
        if (!(await this.hubsStore.activationCommitted(hubId, secretHash).catch(() => false)))
          throw error;
      }
      return { protocolVersion: 1, hubId, homeId, broker };
    } catch (error) {
      this.provisioning.delete(hubId);
      await this.hubsStore
        .abandonReservation(hubId)
        .then(() => this.cleanBroker(hubId))
        .catch(() => {});
      throw error;
    } finally {
      this.provisioning.delete(hubId);
    }
  }
  /** Reconstruct the broker password for an authenticated retry without storing the proof. */
  private claimPassword(hubId: string, proof: string): string {
    return createHmac('sha256', this.claimKey)
      .update(`fcplcn-cloud-pair-credential-v1:${hubId}:${proof}`)
      .digest('base64url');
  }
  authorized(hubId: string): Promise<boolean> {
    return this.hubsStore.authorized(hubId);
  }
  async disconnect(input: Record<string, unknown>, authorization: unknown): Promise<void> {
    if (
      !only(input, ['hubId', 'installationId']) ||
      !uuid(input.hubId) ||
      typeof input.installationId !== 'string' ||
      typeof authorization !== 'string' ||
      !/^Bearer [A-Za-z0-9_-]{32,128}$/.test(authorization)
    )
      throw new CloudError('Необходима индивидуальная авторизация хаба', 401);
    const hubId = input.hubId;
    const installationId = input.installationId;
    const hash = digest(authorization.slice(7));
    await this.db.transaction(async (sql) => {
      const row = await this.hubsStore.hubForDisconnect(sql, hubId, installationId);
      if (
        !row?.broker_secret_hash ||
        row.broker_secret_hash.length !== hash.length ||
        !timingSafeEqual(Buffer.from(row.broker_secret_hash), Buffer.from(hash))
      )
        throw new CloudError('Необходима индивидуальная авторизация хаба', 401);
      if (await this.hubsStore.retire(sql, hubId))
        await this.homes.audit(row.home_id, null, 'hub.disconnect', hubId, 'applied', null, sql);
    });
    this.disconnectHub(hubId);
    await this.cleanBroker(hubId).catch(() => {});
  }
  active(homeId: string): Promise<string | null> {
    return this.hubsStore.active(homeId);
  }
  async hubs(homeId: string): Promise<HubView[]> {
    return (await this.hubsStore.hubs(homeId)).map((row) => {
      const live = this.live(row.id);
      return {
        id: row.id,
        homeId: row.home_id,
        name: row.name,
        revoked: Boolean(row.revoked_at),
        online: !row.revoked_at && live.online,
        lastSeenAt: live.lastSeenAt || row.last_seen_at?.toISOString() || null,
      };
    });
  }
  async revoke(actor: string, homeId: string, hubId: string): Promise<void> {
    if (!uuid(hubId)) throw new CloudError('Хаб не найден', 404);
    await this.db.transaction(async (sql) => {
      await this.homes.lockConfiguration(sql, actor, homeId);
      if (!(await this.hubsStore.homeHubExists(sql, hubId, homeId)))
        throw new CloudError('Хаб не найден', 404);
      if (await this.hubsStore.retire(sql, hubId))
        await this.homes.audit(homeId, actor, 'hub.revoke', hubId, 'applied', null, sql);
    });
    this.disconnectHub(hubId);
    // PostgreSQL has already revoked access. Retry broker cleanup if its reply is lost.
    await this.cleanBroker(hubId).catch(() => {});
  }
  cached(homeId: string) {
    return this.hubsStore.cached(homeId);
  }

  reconcilePending({ recoverProvisioning = false } = {}): Promise<void> {
    this.reconciliation ??= this.reconcile(recoverProvisioning).finally(() => {
      this.reconciliation = null;
    });
    return this.reconciliation;
  }

  private async reconcile(recoverProvisioning: boolean): Promise<void> {
    await this.hubsStore.retireAbandonedReservations([...this.provisioning], recoverProvisioning);
    const candidates = await this.hubsStore.cleanupCandidates();
    await Promise.allSettled(candidates.map((id) => this.cleanBroker(id)));
  }

  private cleanBroker(id: string): Promise<void> {
    if (this.provisioning.has(id)) return Promise.resolve();
    const existing = this.cleaning.get(id);
    if (existing) return existing;
    const cleanup = (async () => {
      if (!(await this.hubsStore.beginCleanup(id))) return;
      await this.provisioner.revoke(id);
      await this.hubsStore.finishCleanup(id);
    })().finally(() => this.cleaning.delete(id));
    this.cleaning.set(id, cleanup);
    return cleanup;
  }
}
