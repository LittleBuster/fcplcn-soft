/** @file Home-scoped browser adapter for the local hub API. */
import {
  historyPeriodFromQuery,
  historyRoute,
  HISTORY_PERIOD_ERROR,
} from '../../../hub/shared/history-routes.js';
import type { Product } from '../../../hub/shared/types.js';
import { cloudHomeRole, type HubOperations } from '../application/hub-operations.js';
import { CloudError } from '../errors.js';
import { body, reply, type HomeContext } from './request.js';

function historyPeriod(query: URLSearchParams) {
  const period = historyPeriodFromQuery(query);
  if (!period) throw new CloudError(HISTORY_PERIOD_ERROR);
  return period;
}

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
  const payload =
    method === 'GET' && historyRoute(path)
      ? { period: historyPeriod(query) }
      : ['GET', 'HEAD'].includes(method)
        ? undefined
        : await body(request);
  const result = await operations.forward(current, membership, method, path, payload);
  reply(response, result.status, result.data);
  return true;
}
