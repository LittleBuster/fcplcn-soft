/**
 * @file notifications.ts
 * @brief Paired-hub alarm ingestion and authenticated inbox endpoints.
 */
import type { Authenticated, CloudAuth } from '../auth.js';
import type { CloudNotifications } from '../storage/notifications.js';
import type { NotificationStreams } from './notification-streams.js';
import { body, reply, type RequestContext } from './request.js';

/** @brief Accept notification events from a linked hub. */
export async function notificationIngestRoute(
  { method, path, request, response, address }: RequestContext,
  auth: CloudAuth,
  notifications: CloudNotifications,
  streams: NotificationStreams,
): Promise<boolean> {
  if (method !== 'POST' || path !== '/api/v1/hubs/notifications') return false;
  const retry = (seconds: number) => response.setHeader('Retry-After', seconds);
  // Charge malformed and unauthenticated uploads by IP. Confirmed hubs behind one
  // router must not exhaust one another's allowance or block alarms with link events.
  const release = auth.limiter.take('notifications-ingest:' + address, 160, retry);
  const recipients = await notifications.receive(
    await body(request, 2 * 1024 * 1024),
    request.headers.authorization,
    (hubId, connectionsOnly) => {
      release();
      const channel = connectionsOnly ? 'links' : 'alarms';
      auth.limiter.take('notifications-' + channel + ':' + hubId.toLowerCase(), 160, retry);
    },
  );
  streams.notify(recipients);
  reply(response, 200, { ok: true });
  return true;
}

/** @brief Read or acknowledge the signed-in user’s inbox. */
export async function inboxRoutes(
  { method, path, request, response }: RequestContext,
  current: Authenticated,
  notifications: CloudNotifications,
  auth: CloudAuth,
  streams: NotificationStreams,
  query: URLSearchParams,
): Promise<boolean> {
  if (method === 'GET' && path === '/api/v1/notifications/stream') {
    if (!current.user.notificationsEnabled) response.writeHead(204).end();
    else
      streams.open(current.user.id, response, async () => {
        const session = await auth.session(request);
        return session?.user.id === current.user.id && session.user.notificationsEnabled;
      });
    return true;
  }
  const photo = /^\/api\/v1\/notifications\/([a-f0-9-]{36})\/photo$/.exec(path);
  if (method === 'GET' && photo) {
    reply(response, 200, await notifications.photo(current.user.id, photo[1]));
    return true;
  }
  if (path === '/api/v1/notifications' && method === 'GET') {
    reply(response, 200, await notifications.list(current.user.id, query.get('before')));
    return true;
  }
  if (path === '/api/v1/notifications/read' && method === 'PATCH') {
    await notifications.markRead(current.user.id, await body(request));
    streams.notify(new Set([current.user.id]));
    reply(response, 200, { ok: true });
    return true;
  }
  return false;
}
