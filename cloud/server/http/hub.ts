/** @file Home-scoped browser adapter for the local hub API. */
import type { Product } from '../../../hub/shared/types.js';
import type { HubOperations } from '../application/hub-operations.js';
import { body, reply, type HomeContext } from './request.js';

export async function homeHubRoutes(
  { method, suffix, request, response, current, membership }: HomeContext,
  product: Product,
  operations: HubOperations,
): Promise<boolean> {
  if (suffix === '/hub/session' && method === 'GET') {
    reply(response, 200, {
      authenticated: true,
      requiresLogin: false,
      product,
      mode: 'mqtt',
      csrfToken: current.csrfToken,
      cloudRole: membership.role,
      capabilities: {
        canControl: membership.role !== 'viewer',
        canConfigure: membership.role === 'owner',
        canManageSecurity: membership.securityControl,
      },
    });
    return true;
  }
  if (!suffix.startsWith('/hub/')) return false;
  const payload = ['GET', 'HEAD'].includes(method) ? undefined : await body(request);
  const result = await operations.forward(current, membership, method, suffix.slice(4), payload);
  reply(response, result.status, result.data);
  return true;
}
