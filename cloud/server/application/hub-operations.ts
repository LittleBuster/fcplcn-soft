/** @file Home-scoped hub operations, authorization and command audit. */
import {
  cloudPermitted,
  cloudRoute,
  type CloudActor,
  type CloudHubView,
  type CloudMethod,
} from '../../../hub/shared/cloud.js';
import type { HubSnapshot } from '../../../hub/shared/types.js';
import { parsePublicSnapshot } from '../../../hub/shared/public-snapshot.js';
import type { HomeView } from '../../shared/api.js';
import type { Authenticated } from '../auth.js';
import type { CloudArtifacts } from '../artifacts.js';
import { CloudBridgeError } from '../bridge.js';
import { CloudError, object } from '../errors.js';
import type { CloudPairing } from '../pairing.js';
import type { CloudHomes } from '../users.js';

interface HubResult {
  status: number;
  data: unknown;
}

export interface CloudBridgeAPI {
  snapshot(hubId: string): CloudHubView;
  request(
    hubId: string,
    method: CloudMethod,
    path: string,
    body: Record<string, unknown> | undefined,
    actor: CloudActor,
  ): Promise<HubResult>;
  revoke(hubId: string): void;
}

type AuditOutcome = 'confirmed' | 'accepted' | 'partial' | 'rejected' | 'unknown';
const outcomeMessage: Record<AuditOutcome, string> = {
  confirmed: 'Хаб подтвердил выполнение команды.',
  accepted: 'Хаб принял команду.',
  partial: 'Хаб сообщил о частичном выполнении.',
  rejected: 'Хаб отклонил команду.',
  unknown: 'Хаб не подтвердил выполнение команды.',
};

function auditOutcome(result: HubResult): AuditOutcome {
  const data = object(result.data) ? result.data : {};
  if (data.unknown === true || data.status === 'unknown' || data.status === 'interrupted')
    return 'unknown';
  if (result.status >= 400 || data.status === 'rejected' || data.status === 'failed')
    return 'rejected';
  if (data.status === 'partial') return 'partial';
  if (
    result.status === 202 ||
    data.rebootRequired === true ||
    data.status === 'pending' ||
    data.status === 'running'
  )
    return 'accepted';
  return 'confirmed';
}

function actorFor(current: Authenticated, membership: HomeView): CloudActor {
  return {
    userId: current.user.id,
    displayName: current.user.name || current.user.username,
    role: membership.role,
    securityControl: membership.securityControl,
  };
}

export class HubOperations {
  private auditRetries = 0;

  constructor(
    private readonly bridge: CloudBridgeAPI,
    private readonly homes: CloudHomes,
    private readonly pairing: CloudPairing,
  ) {}

  async overview(homeId: string): Promise<HubSnapshot> {
    const hubId = await this.pairing.active(homeId);
    const live = hubId ? this.bridge.snapshot(hubId) : null;
    const cached = live?.snapshot ? null : await this.pairing.cached(homeId);
    const snapshot = live?.snapshot || parsePublicSnapshot(cached?.snapshot, true);
    if (!snapshot) throw new CloudError('Хаб ещё не передал состояния', 503);
    const result = structuredClone(snapshot);
    if (!live?.online) {
      result.broker = { connected: false, error: 'Нет связи с облачным хабом' };
      for (const device of result.devices) {
        device.online = false;
        device.status = 'stale';
        for (const module of Object.values(device.controllers)) if (module) module.fresh = false;
      }
    }
    result.cloud = {
      online: live?.online === true,
      lastSeenAt: live?.lastSeenAt ?? cached?.lastSeenAt ?? null,
    };
    return result;
  }

  async forward(
    current: Authenticated,
    membership: HomeView,
    method: string,
    path: string,
    payload?: Record<string, unknown>,
  ): Promise<HubResult> {
    if (!cloudRoute(method, path)) throw new CloudError('Удалённый метод не поддерживается', 404);
    const actor = actorFor(current, membership);
    if (!cloudPermitted(actor, method, path, payload))
      throw new CloudError('Недостаточно прав для этого действия', 403);
    if (method === 'GET' && path === '/overview')
      return { status: 200, data: await this.overview(membership.id) };
    const hubId = await this.pairing.active(membership.id);
    const live = hubId && this.bridge.snapshot(hubId);
    if (!hubId || !live || !live.online)
      throw new CloudError('Хаб не в сети. Команда не отправлена.', 503);
    const run = /^\/scenes\/([a-zA-Z0-9_-]{1,64})\/run$/.exec(path);
    if (run && actor.role === 'operator' && !actor.securityControl) {
      const definition = live.snapshot?.scenes.definitions.find((item) => item.id === run[1]);
      if (
        !definition ||
        ['home', 'away'].includes(run[1]) ||
        definition.actions.some((item) => item.controller === 'security')
      )
        throw new CloudError('Нет разрешения управлять охраной в этом сценарии', 403);
    }
    const result = await this.dispatch(
      membership.id,
      hubId,
      method as CloudMethod,
      path,
      payload,
      actor,
    );
    return this.afterDispatch(result, method !== 'GET', async () => {
      const fresh = await this.homes.membership(current.user.id, membership.id);
      if (!cloudPermitted(actorFor(current, fresh), method, path, payload))
        throw new CloudError('Доступ изменён во время выполнения запроса', 403);
    });
  }

  async installFirmware(
    current: Authenticated,
    homeId: string,
    artifacts: CloudArtifacts,
    artifactId: string,
    deviceId: string,
  ): Promise<HubResult> {
    const membership = await this.homes.membership(current.user.id, homeId, true);
    const hubId = await this.pairing.active(homeId);
    if (!hubId || !this.bridge.snapshot(hubId).online)
      throw new CloudError('Хаб не в сети. Обновление не отправлено.', 503);
    const { artifact, ticket } = artifacts.issue(artifactId, homeId, hubId);
    const result = await this.dispatch(
      homeId,
      hubId,
      'POST',
      `/devices/${deviceId}/firmware/install`,
      { artifactId: artifact.id, ticket, size: artifact.size, sha256: artifact.sha256 },
      actorFor(current, membership),
      { operation: 'firmware.install', target: deviceId },
    );
    return this.afterDispatch(result, true, () =>
      this.homes.membership(current.user.id, homeId, true),
    );
  }

  async firmwareStatus(current: Authenticated, homeId: string, jobId: string): Promise<HubResult> {
    const membership = await this.homes.membership(current.user.id, homeId, true);
    const hubId = await this.pairing.active(homeId);
    if (!hubId) throw new CloudError('Хаб не привязан', 503);
    const result = await this.bridge.request(
      hubId,
      'GET',
      `/firmware/jobs/${jobId}`,
      undefined,
      actorFor(current, membership),
    );
    await this.homes.membership(current.user.id, homeId, true);
    return result;
  }

  private async dispatch(
    homeId: string,
    hubId: string,
    method: CloudMethod,
    path: string,
    payload: Record<string, unknown> | undefined,
    actor: CloudActor,
    audit = { operation: method + ' ' + path, target: hubId },
  ): Promise<HubResult> {
    const auditId =
      method === 'GET'
        ? null
        : await this.homes.audit(homeId, actor.userId, audit.operation, audit.target, 'pending');
    let result: HubResult;
    try {
      result = await this.bridge.request(hubId, method, path, payload, actor);
    } catch (error) {
      if (auditId)
        await this.finishAudit(
          auditId,
          error instanceof CloudBridgeError && !error.unknown ? 'rejected' : 'unknown',
        );
      throw error;
    }
    if (auditId) await this.finishAudit(auditId, auditOutcome(result));
    return result;
  }

  private async finishAudit(id: string, outcome: AuditOutcome): Promise<void> {
    try {
      await this.homes.finishAudit(id, outcome);
    } catch {
      // Retry only the idempotent audit update, never the command.
      console.warn('FCPLCn: не удалось сохранить результат команды в журнале облака.');
      if (this.auditRetries >= 64) return;
      this.auditRetries++;
      setTimeout(() => {
        void this.homes
          .finishAudit(id, outcome)
          .catch(() => {})
          .finally(() => this.auditRetries--);
      }, 2000).unref();
    }
  }

  private async afterDispatch(
    result: HubResult,
    writes: boolean,
    authorize: () => Promise<unknown>,
  ): Promise<HubResult> {
    try {
      await authorize();
      return result;
    } catch (error) {
      if (!writes || error instanceof CloudError) throw error;
      // The user's intent was authorized and the hub answered. Reveal only the outcome
      // until current membership can be verified, since the payload may contain private data.
      const outcome = auditOutcome(result);
      return {
        status: result.status >= 400 ? result.status : 503,
        data: {
          error: `${outcomeMessage[outcome]} Подробности временно недоступны.`,
          outcome,
          ...(outcome === 'unknown' ? { unknown: true } : {}),
        },
      };
    }
  }
}
