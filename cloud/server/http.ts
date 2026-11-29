/** @file Same-origin HTTP composition for the FCPLCn cloud application. */
import { createServer, type IncomingMessage } from 'node:http';
import type { Product } from '../../hub/shared/types.js';
import type { CloudConfig } from './config.js';
import type { CloudDatabase } from './db.js';
import type { CloudAuth } from './auth.js';
import type { CloudHomes } from './users.js';
import { CloudPairing, type HubProvisioner } from './pairing.js';
import type { CloudHubRepository } from './storage/hubs.js';
import { CloudError } from './errors.js';
import { CloudBridgeError } from './bridge.js';
import type { CloudArtifacts } from './artifacts.js';
import { createCloudAccounts } from './application/accounts.js';
import { HubOperations, type CloudBridgeAPI } from './application/hub-operations.js';
import { publicAuthRoutes, privateAuthRoutes } from './http/auth.js';
import { invitationRoutes, homesListRoutes, homeRoutes } from './http/homes.js';
import { pairingClientRoutes, homePairingRoutes } from './http/pairing.js';
import { firmwareDownload, homeFirmwareRoutes } from './http/firmware.js';
import { homeHubRoutes } from './http/hub.js';
import { requireSession, reply } from './http/request.js';
import { serveCloudWeb } from './http/web.js';

export interface CloudServerOptions {
  config: CloudConfig;
  db: CloudDatabase;
  product: Product;
  bridge: CloudBridgeAPI;
  broker: HubProvisioner;
  webDir: string;
  portalDir: string;
  plcDir: string;
  artifacts?: CloudArtifacts;
  accounts?: ReturnType<typeof createCloudAccounts>;
  hubRepository?: CloudHubRepository;
  mqttReady?: () => boolean;
}
const loopback = (host: string) => ['localhost', '127.0.0.1', '[::1]', '::1'].includes(host);
function originAllowed(request: IncomingMessage, config: CloudConfig): boolean {
  try {
    const configured = new URL(config.publicOrigin),
      target = new URL(`${configured.protocol}//${request.headers.host || ''}`);
    if (
      target.username ||
      target.password ||
      (config.secureCookies ? target.host !== configured.host : !loopback(target.hostname))
    )
      return false;
    const origin = request.headers.origin;
    return (
      !origin ||
      (new URL(origin).host === target.host && new URL(origin).protocol === configured.protocol)
    );
  } catch {
    return false;
  }
}
function errorBody(error: unknown) {
  return error instanceof CloudError || error instanceof CloudBridgeError
    ? {
        status: error.statusCode,
        message: error.message,
        ...(error instanceof CloudBridgeError && error.unknown ? { unknown: true } : {}),
      }
    : { status: 503, message: 'Сервис временно недоступен' };
}
export function createCloudServer(options: CloudServerOptions) {
  const { config, db, product, bridge, broker, artifacts } = options;
  const { auth, homes, initialize } = options.accounts ?? createCloudAccounts(db, config);
  const pairing = new CloudPairing(
    db,
    homes,
    broker,
    (id) => bridge.snapshot(id),
    (id) => bridge.revoke(id),
    options.hubRepository,
  );
  const operations = new HubOperations(bridge, homes, pairing);
  const server = createServer(async (request, response) => {
    response.setHeader('X-Content-Type-Options', 'nosniff');
    response.setHeader('Referrer-Policy', 'no-referrer');
    response.setHeader('X-Frame-Options', 'DENY');
    response.setHeader(
      'Content-Security-Policy',
      "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; object-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
    );
    if (config.secureCookies) response.setHeader('Strict-Transport-Security', 'max-age=31536000');
    try {
      await initialize();
      if (!originAllowed(request, config))
        throw new CloudError('Недопустимый источник запроса', 403);
      const url = new URL(request.url || '/', 'http://fcplcn.invalid');
      let path: string;
      try {
        path = decodeURIComponent(url.pathname);
      } catch {
        throw new CloudError('Некорректный адрес');
      }
      const method = request.method || 'GET';
      const address = request.socket.remoteAddress || 'unknown';
      if (method === 'GET' && (path === '/health' || path === '/ready')) {
        await db.query('SELECT 1');
        if (path === '/ready' && !options.mqttReady?.())
          throw new CloudError('Облачный MQTT пока недоступен', 503);
        reply(response, 200, { ok: true, product: product.name });
        return;
      }
      const context = { path, method, address, request, response };
      if (await firmwareDownload(context, pairing, artifacts)) return;
      const session = await auth.session(request);
      if (await publicAuthRoutes(context, auth, product, session)) return;
      if (await pairingClientRoutes(context, auth, pairing)) return;
      if (await invitationRoutes(context, auth, homes, product, session)) return;

      if (path.startsWith('/api/')) {
        const current = requireSession(session);
        if (!['GET', 'HEAD'].includes(method)) auth.csrf(request, current);
        if (await privateAuthRoutes(context, auth, product, current)) return;
        if (await homesListRoutes(context, homes, current)) return;
        const home = /^\/api\/v1\/homes\/([a-f0-9-]{36})(.*)$/.exec(path);
        if (home) {
          const [, homeId, suffix] = home;
          const membership = await homes.membership(current.user.id, homeId);
          const scope = { ...context, current, homeId, suffix, membership };
          if (await homeRoutes(scope, homes, auth, pairing, config.publicOrigin)) return;
          if (await homePairingRoutes(scope, auth, pairing)) return;
          if (await homeFirmwareRoutes(scope, homes, operations, artifacts)) return;
          if (await homeHubRoutes(scope, product, operations)) return;
        }
        throw new CloudError('Метод API не найден', 404);
      }
      await serveCloudWeb(context, homes, session, options);
    } catch (error) {
      const failure = errorBody(error);
      if (!response.headersSent)
        reply(response, failure.status, {
          error: failure.message,
          ...('unknown' in failure ? { unknown: true } : {}),
        });
      else response.destroy();
    }
  });
  server.headersTimeout = 10000;
  server.requestTimeout = 120000;
  server.keepAliveTimeout = 5000;
  server.maxConnections = 256;
  const application = Object.assign(server, { auth, homes, pairing }) as typeof server & {
    auth: CloudAuth;
    homes: CloudHomes;
    pairing: CloudPairing;
    readonly ready: Promise<void>;
  };
  Object.defineProperty(application, 'ready', { get: initialize });
  return application;
}
