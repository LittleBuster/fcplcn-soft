/**
 * @file hub-operations.ts
 * @brief Home-scoped hub operations, authorization and command audit.
 */
import { log } from '../../../hub/shared/node/service-log.js';
import {
  cloudPermitted,
  cloudRoute,
  type CloudActor,
  type CloudHubView,
  type CloudMethod,
} from '../../../hub/shared/cloud.js';
import { historyRoute } from '../../../hub/shared/history-routes.js';
import { systemMetricsPath } from '../../../hub/shared/system-metrics.js';
import { cameraRoute } from '../../../hub/shared/cameras.js';
import { projectPublicMonitoring } from '../../../hub/shared/monitoring.js';
import { sceneRequiresOwner, validSceneRunBody } from '../../../hub/shared/scene-targets.js';
import type { HubSnapshot } from '../../../hub/shared/types.js';
import { parsePublicSnapshot } from '../../../hub/shared/public-snapshot.js';
import type { CloudRole, HomeView } from '../../shared/api.js';
import type { Authenticated } from '../auth.js';
import type { CloudArtifacts } from '../artifacts.js';
import { CloudBridgeError, type HubIntent } from '../bridge.js';
import type { HubLinkEvidence } from '../hub-links.js';
import { CloudError, object } from '../errors.js';
import type { CloudPairing } from '../pairing.js';
import type { CloudHomes } from '../users.js';
import type { AuditOutcome, CloudAuditResults } from '../storage/audit-results.js';
import { recentSnapshot } from '../storage/history.js';

interface HubResult {
  status: number;
  data: unknown;
}

export interface CloudBridgeAPI {
  snapshot(hubId: string): CloudHubView;
  linkEvidence?(): HubLinkEvidence;
  pruneHistory?(): void;
  request(
    hubId: string,
    method: CloudMethod,
    path: string,
    body: Record<string, unknown> | undefined,
    actor: CloudActor,
    signal?: AbortSignal,
    authorizeAtSend?: () => Promise<CloudActor>,
    intent?: HubIntent,
  ): Promise<HubResult>;
  revoke(hubId: string): void;
}

const outcomeMessage: Record<AuditOutcome, string> = {
  confirmed: 'Хаб подтвердил выполнение команды.',
  accepted: 'Хаб принял команду.',
  partial: 'Хаб сообщил о частичном выполнении.',
  rejected: 'Хаб отклонил команду.',
  unknown: 'Хаб не подтвердил выполнение команды.',
};

/** @brief Map a hub response to its recorded audit outcome. */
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

/** @brief Resolve the caller’s effective role in this home. */
export function cloudHomeRole(membership: HomeView): CloudRole {
  if (membership.canConfigure) return 'owner';
  return membership.role === 'viewer' ? 'viewer' : 'operator';
}

/** @brief Build the actor sent to the hub from validated membership. */
function actorFor(current: Authenticated, membership: HomeView): CloudActor {
  return {
    userId: current.user.id,
    displayName: current.user.name || current.user.username,
    role: cloudHomeRole(membership),
    securityControl: membership.securityControl,
  };
}

/** @brief Route authorized home operations and persist their audit results. */
export class HubOperations {
  /** @brief Connect the hub transport to home permissions, pairing and audit storage. */
  constructor(
    private readonly bridge: CloudBridgeAPI,
    private readonly homes: Pick<CloudHomes, 'membership' | 'audit'>,
    private readonly pairing: Pick<CloudPairing, 'active' | 'cached'>,
    private readonly auditResults: Pick<CloudAuditResults, 'record'>,
  ) {}

  /** @brief Resolve the current hub view for one home. */
  async overview(homeId: string): Promise<HubSnapshot> {
    const hubId = await this.pairing.active(homeId);
    const live = hubId ? this.bridge.snapshot(hubId) : null;
    const cached = live?.snapshot ? null : await this.pairing.cached(homeId);
    const snapshot = live?.snapshot || parsePublicSnapshot(cached?.snapshot, true);
    if (!snapshot) throw new CloudError('Хаб ещё не передал состояния', 503);
    const result = recentSnapshot(structuredClone(snapshot));
    if (!live?.online) {
      result.broker = { connected: false, error: 'Нет связи с облачным хабом' };
      for (const device of result.devices) {
        device.online = false;
        device.status = 'stale';
        for (const module of Object.values(device.controllers)) if (module) module.fresh = false;
        if (device.monitoring)
          device.monitoring = projectPublicMonitoring(device.monitoring, false);
      }
    }
    result.cloud = {
      online: live?.online === true,
      lastSeenAt: live?.lastSeenAt ?? cached?.lastSeenAt ?? null,
    };
    return result;
  }

  /** @brief Forward an authorized request with its expected hub identity. */
  async forward(
    current: Authenticated,
    membership: HomeView,
    method: string,
    path: string,
    payload?: Record<string, unknown>,
    signal?: AbortSignal,
    expectedHubId?: string,
  ): Promise<HubResult> {
    const startedAt = performance.now();
    if (!cloudRoute(method, path)) throw new CloudError('Удалённый метод не поддерживается', 404);
    const actor = actorFor(current, membership);
    if (!cloudPermitted(actor, method, path, payload))
      throw new CloudError('Недостаточно прав для этого действия', 403);
    if (method === 'GET' && path === '/overview') {
      const data = await this.overview(membership.id);
      await this.homes.membership(current.user.id, membership.id);
      return { status: 200, data };
    }
    const hubId = await this.pairing.active(membership.id);
    if (expectedHubId && hubId !== expectedHubId)
      throw new CloudError('Подключение хаба изменилось во время запроса', 409);
    const live = hubId && this.bridge.snapshot(hubId);
    if (!hubId || !live || !live.online) {
      if (cameraRoute(method, path)) throw new CloudError('Хаб не в сети. Камеры недоступны.', 503);
      throw new CloudError(
        method === 'GET' && (historyRoute(path) || path === systemMetricsPath)
          ? 'Хаб не в сети. График недоступен.'
          : 'Хаб не в сети. Команда не отправлена.',
        503,
      );
    }
    const run = /^\/scenes\/([a-zA-Z0-9_-]{1,64})\/run$/.exec(path);
    const sceneBody = payload ?? {};
    if (run && !validSceneRunBody(sceneBody))
      throw new CloudError('Укажите только корректную версию сценария', 400);
    const baseRevision = run ? sceneBody.baseRevision : undefined;
    const authorize = (candidate: CloudActor) => {
      if (!cloudPermitted(candidate, method, path, payload))
        throw new CloudError('Недостаточно прав для этого действия', 403);
      if (run && (candidate.role === 'operator' || baseRevision !== undefined)) {
        const scenes = this.bridge.snapshot(hubId).snapshot?.scenes;
        const definition = scenes?.definitions.find((item) => item.id === run[1]);
        if (baseRevision !== undefined && definition?.revision !== baseRevision)
          throw new CloudError('Сценарий изменён или удалён. Обновите список сценариев.', 409);
        if (candidate.role !== 'operator') return candidate;
        if (!definition) throw new CloudError('Сценарий недоступен', 403);
        if (sceneRequiresOwner(definition.actions))
          throw new CloudError(
            'Для управления отоплением или открытия выбранных кранов нужны права владельца',
            403,
          );
        if (
          !candidate.securityControl &&
          (['home', 'away'].includes(run[1]) ||
            definition.actions.some((item) => item.controller === 'security'))
        )
          throw new CloudError('Нет разрешения управлять охраной в этом сценарии', 403);
      }
      return candidate;
    };
    authorize(actor);
    const result = await this.dispatch(
      membership.id,
      hubId,
      method as CloudMethod,
      path,
      payload,
      actor,
      { sessionId: live.sessionId, startedAt },
      async () => {
        const member = await this.homes.membership(current.user.id, membership.id);
        if (expectedHubId && (await this.pairing.active(membership.id)) !== expectedHubId)
          throw new CloudError('Подключение хаба изменилось во время запроса', 409);
        return authorize(actorFor(current, member));
      },
      undefined,
      signal,
    );
    return this.afterDispatch(result, method !== 'GET', async () => {
      const fresh = await this.homes.membership(current.user.id, membership.id);
      if (!cloudPermitted(actorFor(current, fresh), method, path, payload))
        throw new CloudError('Доступ изменён во время выполнения запроса', 403);
    });
  }

  /** @brief Recheck the viewer’s grants before continuing media delivery. */
  async confirmCameraViewer(userId: string, homeId: string, hubId: string): Promise<void> {
    await this.homes.membership(userId, homeId);
    if ((await this.pairing.active(homeId)) !== hubId)
      throw new CloudError('Подключение хаба изменилось во время запроса', 409);
  }

  /** @brief Start a hub installation with a scoped artifact ticket. */
  async installFirmware(
    current: Authenticated,
    homeId: string,
    artifacts: Pick<CloudArtifacts, 'issue'>,
    artifactId: string,
    deviceId: string,
    target?: { expectedBootId: string; expectedConnectionGeneration?: number },
  ): Promise<HubResult> {
    const startedAt = performance.now();
    const membership = await this.homes.membership(current.user.id, homeId, true);
    const hubId = await this.pairing.active(homeId);
    const live = hubId && this.bridge.snapshot(hubId);
    if (!hubId || !live || !live.online)
      throw new CloudError('Хаб не в сети. Обновление не отправлено.', 503);
    const { artifact, ticket } = artifacts.issue(artifactId, homeId, hubId);
    const result = await this.dispatch(
      homeId,
      hubId,
      'POST',
      `/devices/${deviceId}/firmware/install`,
      { artifactId: artifact.id, ticket, size: artifact.size, sha256: artifact.sha256, ...target },
      actorFor(current, membership),
      { sessionId: live.sessionId, startedAt },
      async () => actorFor(current, await this.homes.membership(current.user.id, homeId, true)),
      { operation: 'firmware.install', target: deviceId },
    );
    return this.afterDispatch(result, true, () =>
      this.homes.membership(current.user.id, homeId, true),
    );
  }

  /** @brief Read an installation job for the requesting account. */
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
      undefined,
      async () => actorFor(current, await this.homes.membership(current.user.id, homeId, true)),
    );
    await this.homes.membership(current.user.id, homeId, true);
    return result;
  }

  /** @brief Dispatch under the final access check and track the audit outcome. */
  private async dispatch(
    homeId: string,
    hubId: string,
    method: CloudMethod,
    path: string,
    payload: Record<string, unknown> | undefined,
    actor: CloudActor,
    intent: HubIntent,
    authorizeAtSend: () => Promise<CloudActor>,
    audit = { operation: method + ' ' + path, target: hubId },
    signal?: AbortSignal,
  ): Promise<HubResult> {
    const auditId =
      method === 'GET'
        ? null
        : await this.homes.audit(homeId, actor.userId, audit.operation, audit.target, 'pending');
    let result: HubResult;
    try {
      result = await this.bridge.request(
        hubId,
        method,
        path,
        payload,
        actor,
        signal,
        authorizeAtSend,
        intent,
      );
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

  /** @brief Record the operation result against its pending audit entry. */
  private async finishAudit(id: string, outcome: AuditOutcome): Promise<void> {
    try {
      await this.auditResults.record(id, outcome);
    } catch {
      log.warn('DATABASE', 'FCPLCn: не удалось сохранить результат команды в журнале облака.');
    }
  }

  /** @brief Check access again before exposing a completed response. */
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
