/**
 * @file hub.ts
 * @brief Home-scoped browser adapter for the local hub API.
 */
import {
  historyPeriodFromQuery,
  historyRoute,
  HISTORY_PERIOD_ERROR,
} from '../../../hub/shared/history-routes.js';
import {
  systemPeriod,
  systemMetricsPath,
  invalidSystemPeriod,
} from '../../../hub/shared/system-metrics.js';
import type { Product } from '../../../hub/shared/types.js';
import { plcDiscoveryRoute } from '../../../hub/shared/plc-discovery.js';
import {
  cameraArchiveQuery,
  cameraRoute,
  cameraSnapshotQuery,
} from '../../../hub/shared/cameras.js';
import { cloudHomeRole, type HubOperations } from '../application/hub-operations.js';
import { CloudError } from '../errors.js';
import { body, reply, type HomeContext } from './request.js';

/** @brief Parse the requested graph period before forwarding to the hub. */
function historyPeriod(query: URLSearchParams) {
  const period = historyPeriodFromQuery(query);
  if (!period) throw new CloudError(HISTORY_PERIOD_ERROR);
  return period;
}

/** @brief Route the embedded portal’s authenticated hub operations. */
export async function homeHubRoutes(
  { method, suffix, request, response, current, membership }: HomeContext,
  product: Product,
  operations: HubOperations,
  query: URLSearchParams,
): Promise<boolean> {
  if (suffix === '/hub/session' && method === 'GET') {
    reply(response, 200, {
      authenticated: true,
      requiresLogin: false,
      product,
      mode: 'mqtt',
      csrfToken: current.csrfToken,
      cloudUserId: current.user.id,
      cloudRole: cloudHomeRole(membership),
      capabilities: {
        canControl: cloudHomeRole(membership) !== 'viewer',
        canConfigure: membership.canConfigure,
        canManageSecurity: membership.securityControl,
      },
    });
    return true;
  }
  if (!suffix.startsWith('/hub/')) return false;
  const path = suffix.slice(4);
  const discovery = plcDiscoveryRoute(method, path);
  if (discovery) {
    if (!current.user.isAdmin || !membership.canConfigure)
      throw new CloudError('Поиск ПЛК доступен администратору дома', 403);
    if (query.size) throw new CloudError('Параметры сети определяет хаб');
  }
  if (method === 'GET' && path === systemMetricsPath) {
    if (!current.user.isAdmin || !membership.canConfigure)
      throw new CloudError('Действие доступно администратору облака', 403);
    const period = systemPeriod(query);
    if (!period) throw new CloudError(invalidSystemPeriod);
    const result = await operations.forward(current, membership, method, path, { period });
    reply(response, result.status, result.data);
    return true;
  }
  const camera = cameraRoute(method, path);
  if (camera?.kind === 'playback-profiles' && query.size > 0)
    throw new CloudError('Запрос профилей камеры не принимает параметры');
  const snapshot =
    camera?.kind === 'snapshot' && query.size > 0 ? cameraSnapshotQuery(query) : undefined;
  if (snapshot === null) throw new CloudError('Некорректные параметры снимка камеры');
  const archive = camera?.kind === 'archive' ? cameraArchiveQuery(query) : undefined;
  if (archive === null) throw new CloudError('Укажите период просмотра архива камеры');
  const payload =
    method === 'GET' && historyRoute(path)
      ? { period: historyPeriod(query) }
      : ['GET', 'HEAD'].includes(method)
        ? (archive ?? snapshot)
        : await body(request);
  const abort =
    discovery === 'network' ||
    discovery === 'scan' ||
    camera?.kind === 'snapshot' ||
    camera?.kind === 'profiles' ||
    camera?.kind === 'playback-profiles' ||
    camera?.kind === 'archive'
      ? new AbortController()
      : null;
  const cancel = () => {
    if (!response.writableFinished) abort?.abort();
  };
  if (abort) response.once('close', cancel);
  try {
    const result = await operations.forward(
      current,
      membership,
      method,
      path,
      payload,
      abort?.signal,
    );
    if (!response.destroyed) reply(response, result.status, result.data);
  } catch (error) {
    if (!abort?.signal.aborted) throw error;
  } finally {
    if (abort) response.off('close', cancel);
  }
  return true;
}
