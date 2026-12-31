/**
 * @file pairing.ts
 * @brief Hub pairing, claim and revocation endpoints.
 */
import type { CloudAuth } from '../auth.js';
import type { CloudPairing } from '../pairing.js';
import { body, reply, type HomeContext, type RequestContext } from './request.js';

/** @brief Handle pairing requests made by a local hub. */
export async function pairingClientRoutes(
  { method, path, request, response, address }: RequestContext,
  auth: CloudAuth,
  pairing: CloudPairing,
): Promise<boolean> {
  if (path === '/api/v1/hubs/claim' && method === 'POST') {
    auth.limiter.take('claim-ip:' + address, 20);
    reply(response, 200, await pairing.claim(await body(request)));
    return true;
  }
  if (path === '/api/v1/hubs/disconnect' && method === 'POST') {
    auth.limiter.take('disconnect-ip:' + address, 40);
    await pairing.disconnect(await body(request), request.headers.authorization);
    reply(response, 200, { ok: true });
    return true;
  }
  return false;
}

/** @brief Route owner operations for pairing and unlinking a hub. */
export async function homePairingRoutes(
  { method, suffix, current, homeId, request, response }: HomeContext,
  auth: CloudAuth,
  pairing: CloudPairing,
): Promise<boolean> {
  if (suffix === '/pairing' && method === 'POST') {
    auth.limiter.take('pair-create:' + current.user.id, 20);
    await body(request);
    reply(response, 201, await pairing.create(current.user.id, homeId));
    return true;
  }
  const hub = /^\/hubs\/([a-f0-9-]{36})$/.exec(suffix);
  if (hub && method === 'DELETE') {
    await body(request);
    await pairing.revoke(current.user.id, homeId, hub[1]);
    reply(response, 200, { ok: true });
    return true;
  }
  return false;
}
