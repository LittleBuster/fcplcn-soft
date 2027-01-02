/**
 * @file actions.ts
 * @brief Route Telegram menu operations only to the same paired home and live hub session.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { cameraRoute, MAX_CAMERA_JPEG_BYTES } from '../../../hub/shared/cameras.js';
import type { CloudActor, CloudMethod } from '../../../hub/shared/cloud.js';
import type { HistoryPeriod, HistoryRoute } from '../../../hub/shared/history-routes.js';
import type { MeteoHistory } from '../../../hub/shared/meteo-history.js';
import {
  matchesTelegramScene,
  telegramSceneTarget,
  type TelegramSceneTarget,
} from '../../../hub/shared/telegram-format.js';
import type {
  CommandView,
  HubSnapshot,
  SceneRun,
  SwitchCommandTarget,
  WritableControllerKind,
} from '../../../hub/shared/types.js';
import type { EngineSnapshot } from '../../../hub/src/engine-types.js';
import type { TelegramActions, TelegramChatContext } from '../../../hub/server/telegram/bot.js';
import { createTelegramHistoryChart } from '../../../hub/server/telegram/history.js';
import { createTelegramMeteoChart } from '../../../hub/server/telegram/meteo.js';
import type { CloudBridgeAPI } from '../application/hub-operations.js';
import { CloudBridgeError } from '../bridge.js';
import { decodeCameraJpeg } from '../camera-jpeg.js';
import { CloudError, label, object } from '../errors.js';
import type { CloudHomes } from '../users.js';
import type { AuditOutcome, CloudAuditResults } from '../storage/audit-results.js';

export interface TelegramHubOptions {
  activeHub(homeId: string): Promise<string | null>;
  bridge: CloudBridgeAPI;
  audit?: Pick<CloudHomes, 'audit'>;
  auditResults?: Pick<CloudAuditResults, 'record'>;
}

interface ChatSession extends TelegramChatContext {
  hubId: string | null;
  sessionId: string | null;
}

const disconnected: EngineSnapshot = {
  broker: { connected: false, error: 'Хаб не в сети' },
  devices: [],
  commands: [],
};

/** @brief Require a successful hub response before formatting a bot reply. */
function requireReply<T>(result: { status: number; data: unknown }): T {
  if (result.status >= 400)
    throw new CloudError(
      object(result.data) && typeof result.data.error === 'string'
        ? result.data.error
        : 'Хаб не подтвердил операцию',
      result.status,
    );
  return result.data as T;
}

/** @brief Build the snapshot route for the selected camera profile. */
function cameraSnapshotPath(id: unknown): string | undefined {
  if (typeof id !== 'string') return;
  const path = `/cameras/${id}/snapshot`;
  if (cameraRoute('GET', path)?.kind === 'snapshot') return path;
}

/** @brief Select the hub history endpoint for a graph request. */
function historyPath(route: HistoryRoute): string {
  if (route.kind === 'connection')
    return route.deviceId
      ? `/devices/${route.deviceId}/connection-history`
      : '/devices/connection-history';
  if (!('itemId' in route)) return `/devices/${route.deviceId}/${route.kind}/history`;
  return `/devices/${route.deviceId}/${route.kind}/${route.itemId}/history`;
}

/** @brief Translate a dispatched bot action into a cloud audit outcome. */
function auditOutcome({ status, data }: { status: number; data: unknown }): AuditOutcome {
  const state = object(data) ? data.status : null;
  if (state === 'unknown' || (object(data) && data.unknown === true)) return 'unknown';
  if (status >= 400 || state === 'rejected' || state === 'failed') return 'rejected';
  if (state === 'partial') return 'partial';
  if (status === 202 || state === 'pending' || state === 'running') return 'accepted';
  return 'confirmed';
}

/** @brief Forward permitted Telegram actions to the home’s active hub. */
export class CloudTelegramActions {
  private readonly chat = new AsyncLocalStorage<ChatSession>();
  private lastConnection?: string;

  /** @brief Scope bot commands and connection state to a single home. */
  constructor(
    private readonly homeId: string,
    private readonly options: TelegramHubOptions,
  ) {}

  withChat = async <T>(chat: TelegramChatContext, operation: () => Promise<T>): Promise<T> => {
    const hubId = await this.options.activeHub(this.homeId).catch(() => null);
    const view = hubId ? this.options.bridge.snapshot(hubId) : null;
    const sessionId = view?.online ? view.sessionId : null;
    const connection = sessionId ? `${hubId}/${sessionId}` : '';
    if (this.lastConnection !== connection) {
      chat.resetMenus();
      this.lastConnection = connection;
    }
    return this.chat.run({ ...chat, hubId, sessionId }, operation);
  };

  /** @brief Check freshness of the selected home’s hub session. */
  private live(session = this.chat.getStore()): HubSnapshot | undefined {
    if (!session?.hubId || !session.sessionId || !session.permitted() || session.signal.aborted)
      return;
    const current = this.options.bridge.snapshot(session.hubId);
    return current.online && current.sessionId === session.sessionId
      ? (current.snapshot ?? undefined)
      : undefined;
  }

  /** Capture the menu selection before the asynchronous cloud authorization and audit. */
  private selectedScene(id: string, revision: number) {
    const scene = this.live()?.scenes.definitions.find((entry) => entry.id === id);
    if (scene?.revision !== revision)
      throw new CloudError('Сценарий изменён или удалён. Обновите меню.', 409);
    return telegramSceneTarget(scene);
  }

  /** @brief Send the requested operation using the bot actor’s permissions. */
  private async request(
    method: CloudMethod,
    path: string,
    body?: Record<string, unknown>,
    signal?: AbortSignal,
    selection?:
      { controller: WritableControllerKind; target?: SwitchCommandTarget } | TelegramSceneTarget,
  ) {
    const startedAt = performance.now();
    const session = this.chat.getStore();
    if (!session?.permitted()) throw new CloudError('Доступ Telegram отозван', 403);
    const { hubId } = session;
    const snapshot = this.live(session);
    if (!hubId || !snapshot) throw new CloudError('Хаб не в сети. Команда не отправлена.', 503);
    const camera = cameraRoute(method, path);
    const actor: CloudActor = {
      userId: session.chatId,
      displayName: session.name.slice(0, 128),
      role: camera ? 'viewer' : 'owner',
      securityControl: !camera,
      source: 'telegram',
    };
    const deviceId = /^\/devices\/(fcplcn-[a-zA-Z0-9_-]+)\/(?:commands$|service\/)/.exec(path)?.[1];
    const device = snapshot.devices.find(({ id }) => id === deviceId);
    const authorize = async () => {
      if (!session.permitted()) throw new CloudError('Доступ Telegram отозван', 403);
      const currentHub = await this.options.activeHub(this.homeId);
      const current = this.live(session);
      if (currentHub !== hubId || !current)
        throw new CloudError('Связь с хабом изменилась. Команда не отправлена.', 503);
      if (
        selection &&
        'content' in selection &&
        !matchesTelegramScene(current.scenes.definitions, selection)
      )
        throw new CloudError('Сценарий изменён или удалён. Обновите меню.', 409);
      if (method !== 'GET' && deviceId) {
        const plc = current.devices.find(({ id }) => id === deviceId);
        if (
          !plc?.online ||
          !device?.online ||
          plc.bootId !== device.bootId ||
          plc.connectionGeneration !== device.connectionGeneration
        )
          throw new CloudError('Связь с ПЛК изменилась. Команда не отправлена.', 503);
        if (selection && 'controller' in selection) {
          const module = plc.controllers[selection.controller];
          if (
            !selection.target ||
            !module?.fresh ||
            plc.bootId !== selection.target.bootId ||
            (selection.target.connectionGeneration !== undefined &&
              plc.connectionGeneration !== selection.target.connectionGeneration) ||
            module.data.revision !== selection.target.baseRevision
          )
            throw new CloudError('Настройки модуля изменились. Обновите меню.', 409);
        }
      }
      return actor;
    };
    await authorize();
    const auditId =
      method !== 'GET' && this.options.audit
        ? await this.options.audit.audit(
            this.homeId,
            null,
            `${method} ${path}`,
            hubId,
            'pending',
            `Telegram · ${session.name} (${session.chatId})`,
          )
        : undefined;
    const finish = async (outcome: AuditOutcome) => {
      if (auditId && this.options.auditResults)
        await this.options.auditResults.record(auditId, outcome).catch(() => {});
    };
    try {
      const result = await this.options.bridge.request(
        hubId,
        method,
        path,
        body,
        actor,
        signal && signal !== session.signal
          ? AbortSignal.any([signal, session.signal])
          : session.signal,
        authorize,
        { sessionId: session.sessionId, startedAt },
      );
      await finish(auditOutcome(result));
      if (camera) await authorize();
      return result;
    } catch (error) {
      await finish(error instanceof CloudBridgeError && !error.unknown ? 'rejected' : 'unknown');
      throw error;
    }
  }

  private readHistory = (route: HistoryRoute, period: HistoryPeriod) =>
    this.request('GET', historyPath(route), { period });

  readonly actions: TelegramActions = {
    snapshot: () => this.live() ?? disconnected,
    scenes: () => this.live()?.scenes ?? { definitions: [], activeRun: null, runs: [] },
    houseStatus: () => this.live()?.houseSecurity,
    cameras: async () => {
      const data = requireReply<unknown>(await this.request('GET', '/cameras'));
      if (!object(data) || !Array.isArray(data.cameras))
        throw new CloudError('Хаб вернул некорректный список камер', 502);
      return data.cameras.map((camera: unknown) => {
        if (
          !object(camera) ||
          typeof camera.id !== 'string' ||
          !cameraSnapshotPath(camera.id) ||
          !label(camera.name)
        )
          throw new CloudError('Хаб вернул некорректный список камер', 502);
        return { id: camera.id, name: camera.name };
      });
    },
    cameraSnapshot: async (id) => {
      const path = cameraSnapshotPath(id);
      if (!path) throw new CloudError('Камера не найдена', 404);
      const data = requireReply<unknown>(await this.request('GET', path));
      const image = decodeCameraJpeg(object(data) ? data.jpeg : undefined, MAX_CAMERA_JPEG_BYTES);
      if (!image) throw new CloudError('Хаб вернул некорректный снимок камеры', 502);
      return image;
    },
    command: async (deviceId, controller, itemId, value, selected) => {
      const device = this.live()?.devices.find(({ id }) => id === deviceId);
      const data = device?.controllers[controller]?.data;
      const revision = data?.revision;
      // A reply keyboard selects the binding at render time. Never replace it with a newer one.
      const target =
        selected ??
        (device?.bootId &&
        typeof revision === 'number' &&
        Number.isInteger(revision) &&
        revision >= 1 &&
        revision <= 0xffff_ffff
          ? {
              bootId: device.bootId,
              baseRevision: revision,
              ...(controller === 'security' && {
                connectionGeneration: device.connectionGeneration,
              }),
            }
          : undefined);
      const supportsTarget =
        controller === 'lights' || controller === 'sockets' || data?.commandRevisionVersion === 1;
      return requireReply<CommandView>(
        await this.request(
          'POST',
          `/devices/${deviceId}/commands`,
          {
            controller,
            itemId,
            value,
            ...(supportsTarget && target && { target }),
          },
          undefined,
          { controller, target },
        ),
      );
    },
    runScene: async (id, signal, revision) =>
      requireReply<SceneRun>(
        await this.request(
          'POST',
          `/scenes/${id}/run`,
          revision !== undefined && this.live()?.scenes.runRevisionVersion === 1
            ? { baseRevision: revision }
            : {},
          signal,
          revision === undefined ? undefined : this.selectedScene(id, revision),
        ),
      ),
    setSceneSchedule: async (id, baseRevision, enabled) => {
      requireReply(
        await this.request(
          'PUT',
          `/scenes/${id}/schedule`,
          { baseRevision, enabled },
          undefined,
          this.selectedScene(id, baseRevision),
        ),
      );
    },
    service: (deviceId, method, path, body) =>
      this.request(method, `/devices/${deviceId}/service${path}`, body),
    meteoChart: createTelegramMeteoChart(async (deviceId, itemId, period) =>
      requireReply<MeteoHistory>(
        await this.readHistory({ kind: 'meteo', deviceId, itemId }, period),
      ),
    ),
    historyChart: createTelegramHistoryChart(this.readHistory, () => this.live() ?? disconnected),
  };
}
