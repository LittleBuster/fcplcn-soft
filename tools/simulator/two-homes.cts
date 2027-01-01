/**
 * @file two-homes.cts
 * @brief Serve an isolated Home account backed by two independent virtual houses.
 */
'use strict';

// Private in-memory cloud adapter. The ordinary Home client still authenticates over
// HTTPS. Each home has its own real hub engine, operating only on simulated PLCs.
const { randomBytes, randomUUID }: typeof import('node:crypto') = require('node:crypto');
const { readFileSync, renameSync, writeFileSync }: typeof import('node:fs') = require('node:fs');
const { createServer }: typeof import('node:https') = require('node:https');
const { join }: typeof import('node:path') = require('node:path');
const { once }: typeof import('node:events') = require('node:events');
const { dispatchHubRoute } = require('../../hub/dist/server/control-routes.js');
const { TileLayoutStore } = require('../../hub/dist/server/pult-settings.js');
const illustrations = require('../../cloud/shared/home-illustrations.json');
const { readAvatar } = require('../../cloud/shared/avatar.ts');
import type { StartHub } from './two-hubs.cts';
const { startHub }: { startHub: StartHub } = require('./two-hubs.cts');
const { certificate } = require('./tls.cts');

const token = () => randomBytes(32).toString('base64url');

type Home = {
  id: string;
  name: string;
  illustration: string;
  role: string;
  canConfigure: boolean;
  securityControl: boolean;
};
type DemoUser = {
  id: string;
  username: string;
  name: string;
  isAdmin: boolean;
  avatarVersion?: string;
};
type Hub = Awaited<ReturnType<StartHub>> & {
  home: Home;
  tiles: import('../../hub/server/pult-settings.js').TileLayoutStore;
};
/** @brief Route private Home requests to the matching in-memory hub. */
function adapter(
  homes: Home[],
  hubs: Map<string, Hub>,
  user: DemoUser,
  password: string,
): import('node:http').RequestListener {
  const actor = { userId: user.id, role: 'owner', securityControl: true };
  let cookie: string | undefined;
  let session: { authenticated: boolean; user: DemoUser; csrfToken: string } | undefined;
  let avatar: string | null = null;
  return async (req, res) => {
    const reply = (status: number, data: unknown) =>
      res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(data));
    const ok = (data: unknown) => reply(200, data);
    const deny = () => reply(401, { error: 'Требуется вход в симулятор.' });
    const missing = () => reply(404, { error: 'В симуляторе этот раздел недоступен.' });
    try {
      const { method, headers } = req;
      const { pathname, searchParams } = new URL(req.url ?? '/', 'https://127.0.0.1');
      const path = pathname.slice('/api/v1'.length);
      if (!pathname.startsWith('/api/v1/')) return missing();
      const login = method === 'POST' && path === '/auth/login';
      if (!login && (!session || headers.cookie !== cookie)) return deny();
      if (!login && method !== 'GET' && headers['x-fcplcn-csrf'] !== session?.csrfToken)
        return deny();

      let text = '';
      req.setEncoding('utf8');
      for await (const chunk of req) {
        text += chunk;
        if (text.length > 1024 * 1024) return reply(413, {});
      }
      const payload = text ? JSON.parse(text) : Object.fromEntries(searchParams);
      if (login) {
        if (payload.username !== user.username || payload.password !== password) return deny();
        cookie = '__Host-fcplcn_cloud=' + token();
        res.setHeader('Set-Cookie', cookie + '; Secure; HttpOnly; SameSite=Strict; Path=/');
        session = { authenticated: true, user, csrfToken: token() };
        return ok(session);
      }
      if (path === '/auth/logout' && method === 'POST') {
        session = undefined;
        return ok({ ok: true });
      }
      if (path === '/auth/avatar' || path === '/admin/users/' + user.id + '/avatar') {
        if (method === 'POST') {
          try {
            avatar = readAvatar(payload);
          } catch {
            return reply(400, { error: 'Некорректное фото профиля.' });
          }
          if (avatar) user.avatarVersion = randomUUID();
          else delete user.avatarVersion;
        } else if (method !== 'GET') return missing();
        return ok({ avatar });
      }
      if (method === 'GET') {
        if (path === '/session') return ok(session);
        if (path === '/homes') return ok({ homes });
        if (path === '/notifications') return ok({ notifications: [], unread: 0 });
        if (path === '/admin/users')
          return ok({ users: [{ ...user, homeIds: homes.map((h) => h.id) }], homes });
      }
      const match = /^\/homes\/([^/]+)\/(.+)$/.exec(path);
      const hub = match && hubs.get(match[1]);
      if (!hub) return missing();
      const route = match[2];
      if (method === 'GET' && route === 'history') return ok({ events: [] });
      if (route === 'tile-layout') {
        if (method === 'PATCH') return ok(hub.tiles.update(payload));
        if (method === 'GET') return ok(hub.tiles.load());
      }
      if (
        route === 'illustration' &&
        method === 'PATCH' &&
        Object.hasOwn(illustrations, payload.illustration)
      ) {
        hub.home.illustration = payload.illustration;
        return ok({ home: hub.home });
      }
      if (!route.startsWith('hub/')) return missing();
      const { status, data } = await dispatchHubRoute(
        hub.control,
        method,
        route.slice(3),
        payload,
        { actor },
      );
      if (route === 'hub/overview')
        data.cloud = { online: true, lastSeenAt: new Date().toISOString() };
      return reply(status, data);
    } catch (error) {
      const status =
        (error as { statusCode?: number }).statusCode || (error instanceof SyntaxError ? 400 : 500);
      if (status === 500) console.error(error);
      return reply(status, { error: error instanceof Error ? error.message : String(error) });
    }
  };
}

/** @brief Create both hubs and atomically signal readiness once HTTPS is listening. */
async function start() {
  process.umask(0o077);
  const { FCPLCN_SIM_DIR: dir, FCPLCN_SIM_READY: ready, FCPLCN_SIM_CONFIG: file } = process.env;
  if (!dir || !ready) throw new Error('Для запуска используйте simulate.sh');
  const config = JSON.parse(readFileSync(file || join(__dirname, 'homes.json'), 'utf8'));
  if (!Array.isArray(config.homes) || !config.homes.length)
    throw new Error('В homes.json требуется непустой массив homes.');
  const user = { id: randomUUID(), username: 'admin', name: 'Администратор', isAdmin: true };
  const password = token();
  const hubs = new Map<string, Hub>();
  const homes: Home[] = [];
  const { key, cert } = certificate(dir);
  const server = createServer({ key, cert }, adapter(homes, hubs, user, password));
  let offset = 0;
  try {
    for (const { name, illustration, plcs } of config.homes) {
      if (
        !name?.trim() ||
        !Object.hasOwn(illustrations, illustration) ||
        !Array.isArray(plcs) ||
        !plcs.length
      )
        throw new Error('Для каждого дома задайте name, illustration и непустой список plcs.');
      const home = {
        id: randomUUID(),
        name,
        illustration,
        role: 'owner',
        canConfigure: true,
        securityControl: true,
      };
      const hub = await startHub(dir, { plcs }, offset);
      hubs.set(home.id, { ...hub, home, tiles: new TileLayoutStore(hub.dataDir) });
      homes.push(home);
      offset += plcs.length;
      console.log(`${name} — ${plcs.length} ПЛК`);
    }
    const stop = Promise.race([once(process, 'SIGINT'), once(process, 'SIGTERM')]);
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const origin = 'https://127.0.0.1:' + (server.address() as import('node:net').AddressInfo).port;
    writeFileSync(ready + '.tmp', JSON.stringify({ origin, user: user.username, password, cert }), {
      mode: 0o600,
    });
    renameSync(ready + '.tmp', ready);
    await stop;
  } finally {
    server.close();
    server.closeAllConnections();
    await Promise.all([...hubs.values()].map((hub) => hub.close()));
  }
}

start().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
