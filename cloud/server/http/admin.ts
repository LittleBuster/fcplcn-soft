/**
 * @file admin.ts
 * @brief Administrator access to cloud users and their home assignments.
 */
import type { Authenticated } from '../auth.js';
import { CloudError } from '../errors.js';
import type { CloudHomes } from '../users.js';
import { body, reply, type RequestContext } from './request.js';

/** @brief Route administrative account creation, listing and access changes. */
export async function adminUserRoutes(
  { method, path, request, response }: RequestContext,
  homes: CloudHomes,
  current: Authenticated,
): Promise<boolean> {
  const collection = path === '/api/v1/admin/users' && (method === 'GET' || method === 'POST');
  const update = method === 'PATCH' && /^\/api\/v1\/admin\/users\/([^/]+)$/.exec(path);
  if (!collection && !update) return false;
  if (!current.user.isAdmin) throw new CloudError('Действие доступно администратору облака', 403);
  if (update) {
    const user = await homes.updateAdminUser(current.user.id, update[1], await body(request));
    reply(response, 200, { user });
  } else if (method === 'POST') {
    const user = await homes.createAdminUser(current.user.id, await body(request));
    reply(response, 201, { user });
  } else {
    reply(response, 200, await homes.adminUsers(current.user.id));
  }
  return true;
}
