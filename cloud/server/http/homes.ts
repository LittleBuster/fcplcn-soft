/** @file Homes, memberships, invitations and cloud history endpoints. */
import type { Product } from '../../../hub/shared/types.js';
import type { Authenticated, CloudAuth } from '../auth.js';
import { only, CloudError } from '../errors.js';
import type { CloudPairing } from '../pairing.js';
import type { CloudHomes } from '../users.js';
import { sessionView } from './auth.js';
import { body, reply, type HomeContext, type RequestContext } from './request.js';

export async function invitationRoutes(
  { method, path, request, response, address }: RequestContext,
  auth: CloudAuth,
  homes: CloudHomes,
  product: Product,
  session: Authenticated | null,
): Promise<boolean> {
  const invite = /^\/api\/v1\/invites\/([A-Za-z0-9_-]{43})$/.exec(path);
  if (invite && method === 'GET') {
    auth.limiter.take('invite-read:' + address, 100);
    reply(response, 200, await homes.invitation(invite[1]));
    return true;
  }
  if (path === '/api/v1/invites/accept' && method === 'POST') {
    auth.limiter.take('invite-accept:' + address, 10);
    if (session) auth.csrf(request, session);
    const accepted = await homes.accept(await body(request), session?.user || null);
    reply(response, 200, {
      ...(await sessionView(auth, product, session || (await auth.issue(accepted.user, response)))),
      homeId: accepted.homeId,
    });
    return true;
  }
  return false;
}

export async function homesListRoutes(
  { method, path, request, response }: RequestContext,
  homes: CloudHomes,
  current: Authenticated,
): Promise<boolean> {
  if (path === '/api/v1/homes' && method === 'GET') {
    reply(response, 200, { homes: await homes.list(current.user.id) });
    return true;
  }
  if (path === '/api/v1/homes' && method === 'POST') {
    const value = await body(request);
    if (!only(value, ['name'])) throw new CloudError('Укажите название дома');
    reply(response, 201, await homes.create(current.user.id, value.name));
    return true;
  }
  return false;
}

export async function homeRoutes(
  { method, suffix, request, response, current, homeId, membership }: HomeContext,
  homes: CloudHomes,
  auth: CloudAuth,
  pairing: CloudPairing,
  publicOrigin: string,
): Promise<boolean> {
  if (suffix === '' && method === 'GET') {
    reply(response, 200, {
      home: membership,
      members: membership.role === 'owner' ? await homes.members(current.user.id, homeId) : [],
      hubs: await pairing.hubs(homeId),
    });
    return true;
  }
  if (suffix === '' && method === 'PATCH') {
    const value = await body(request);
    if (!only(value, ['name'])) throw new CloudError('Укажите название дома');
    reply(response, 200, await homes.rename(current.user.id, homeId, value.name));
    return true;
  }
  if (suffix === '/members' && method === 'GET') {
    reply(response, 200, { members: await homes.members(current.user.id, homeId) });
    return true;
  }
  const member = /^\/members\/([a-f0-9-]{36})$/.exec(suffix);
  if (member && (method === 'PATCH' || method === 'DELETE')) {
    const value = await body(request);
    await homes.updateMember(current.user.id, homeId, member[1], value, method === 'DELETE');
    reply(response, 200, { ok: true });
    return true;
  }
  if (suffix === '/invites' && method === 'POST') {
    auth.limiter.take('invite-create:' + current.user.id, 30);
    reply(
      response,
      201,
      await homes.invite(current.user.id, homeId, await body(request), publicOrigin),
    );
    return true;
  }
  if (suffix === '/history' && method === 'GET') {
    reply(response, 200, { events: await homes.history(current.user.id, homeId) });
    return true;
  }
  return false;
}
