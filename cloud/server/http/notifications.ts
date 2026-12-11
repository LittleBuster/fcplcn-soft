/** @file Paired-hub alarm ingestion and authenticated inbox endpoints. */
import type { Authenticated, CloudAuth } from '../auth.js';
import type { CloudNotifications } from '../storage/notifications.js';
import { body, reply, type RequestContext } from './request.js';

export async function notificationIngestRoute(
  { method, path, request, response, address }: RequestContext,
  auth: CloudAuth,
  notifications: CloudNotifications,
): Promise<boolean> {
  if (method !== 'POST' || path !== '/api/v1/hubs/notifications') return false;
  auth.limiter.take('notifications-ingest:' + address, 160);
  await notifications.receive(await body(request, 2 * 1024 * 1024), request.headers.authorization);
  reply(response, 200, { ok: true });
  return true;
}

export async function inboxRoutes(
  { method, path, request, response }: RequestContext,
  current: Authenticated,
  notifications: CloudNotifications,
): Promise<boolean> {
  if (path === '/api/v1/notifications' && method === 'GET') {
    reply(response, 200, await notifications.list(current.user.id));
    return true;
  }
  if (path === '/api/v1/notifications/read' && method === 'PATCH') {
    await notifications.markRead(current.user.id, await body(request));
    reply(response, 200, { ok: true });
    return true;
  }
  return false;
}
