/**
 * @file http.ts
 * @brief Same-origin HTTP composition for the FCPLCn cloud application.
 */
import { createServer, type IncomingMessage } from 'node:http';
import { lookup } from 'node:dns/promises';
import { isIP, SocketAddress } from 'node:net';
import type { Product } from '../../hub/shared/types.js';
import { HostUpdates, WebUpdateError } from '../../hub/shared/node/web-update.js';
import { SystemMetrics } from '../../hub/shared/node/system-metrics.js';
import {
  systemMetricsPath,
  systemPeriod,
  invalidSystemPeriod,
} from '../../hub/shared/system-metrics.js';
import { logsEndpoint, serveLogs, trackServerErrors } from '../../hub/shared/node/log-http.js';
import { log } from '../../hub/shared/node/service-log.js';
import { LinkDiagnostics } from '../../hub/shared/node/link-diagnostics.js';
import { scheduleHistoryCleanup } from '../../hub/server/history-cleanup.js';
import type { CloudConfig } from './config.js';
import type { CloudDatabase } from './db.js';
import type { CloudAuth } from './auth.js';
import type { CloudHomes } from './users.js';
import { CloudPairing, type HubProvisioner } from './pairing.js';
import type { CloudHubRepository } from './storage/hubs.js';
import { CloudError } from './errors.js';
import { CloudBridgeError } from './bridge.js';
import { HUB_LOSS_MS } from './hub-links.js';
import type { CloudArtifacts } from './artifacts.js';
import { createCloudAccounts } from './application/accounts.js';
import { HubOperations, type CloudBridgeAPI } from './application/hub-operations.js';
import { publicAuthRoutes, privateAuthRoutes } from './http/auth.js';
import { adminUserRoutes } from './http/admin.js';
import { avatarRoutes } from './http/avatar.js';
import { cloudUpdateRoutes } from './http/web-update.js';
import { invitationRoutes, homesListRoutes, homeRoutes } from './http/homes.js';
import { pairingClientRoutes, homePairingRoutes } from './http/pairing.js';
import { firmwareDownload, homeFirmwareRoutes } from './http/firmware.js';
import { homeHubRoutes } from './http/hub.js';
import { homeCameraRoutes, uploadCameraMedia } from './http/cameras.js';
import { homeCameraArchiveDownload, uploadCameraArchive } from './http/camera-downloads.js';
import { CloudCameraDownloads } from './camera-downloads.js';
import { CloudCameraMedia } from './camera-media.js';
import { requireSession, reply } from './http/request.js';
import { serveCloudWeb } from './http/web.js';
import { inboxRoutes, notificationIngestRoute } from './http/notifications.js';
import { NotificationStreams } from './http/notification-streams.js';
import { CloudNotifications } from './storage/notifications.js';
import { pruneCloudHistory } from './storage/history.js';
import { CloudTelegram } from './telegram/index.js';
import {
  homeTelegramRoutes,
  telegramImportRoutes,
  type CloudTelegramAPI,
} from './http/telegram.js';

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
  telegram?: CloudTelegramAPI;
}
/** @brief Identify requests received on a local loopback address. */
const loopback = (host: string) => ['localhost', '127.0.0.1', '[::1]', '::1'].includes(host);
/** @brief Normalize client address representations before comparison. */
function normalizedAddress(address: string): string {
  const parsed = SocketAddress.parse(isIP(address) === 6 ? `[${address}]:0` : `${address}:0`);
  const value = parsed?.address ?? address;
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(value);
  return mapped?.[1] ?? value;
}

/** Caddy overwrites the private header; direct connections never supply their own limiter key. */
export async function clientAddress(
  remoteAddress: string | undefined,
  forwarded: string | string[] | undefined,
  proxy?: string,
): Promise<string> {
  const peer = normalizedAddress(remoteAddress || 'unknown');
  if (!proxy || typeof forwarded !== 'string' || !isIP(forwarded)) return peer;
  if (isIP(proxy)) return normalizedAddress(proxy) === peer ? normalizedAddress(forwarded) : peer;
  const addresses = await lookup(proxy, { all: true }).catch(() => []);
  return addresses.some(({ address }) => normalizedAddress(address) === peer)
    ? normalizedAddress(forwarded)
    : peer;
}

/** @brief Check the browser origin against the public cloud endpoint. */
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
/** @brief Project errors into a response safe for the web client. */
function errorBody(error: unknown) {
  return error instanceof CloudError ||
    error instanceof CloudBridgeError ||
    error instanceof WebUpdateError
    ? {
        status: error.statusCode,
        message: error.message,
        ...(error instanceof CloudBridgeError && error.unknown ? { unknown: true } : {}),
      }
    : { status: 503, message: 'Сервис временно недоступен' };
}
/** @brief Assemble cloud routes, authenticated APIs and static web delivery. */
export function createCloudServer(options: CloudServerOptions) {
  const { config, db, product, bridge, broker, artifacts } = options;
  const {
    auth,
    homes,
    auditResults,
    initialize: initializeAccounts,
  } = options.accounts ?? createCloudAccounts(db, config);
  const pruneHistory = async () => {
    bridge.pruneHistory?.();
    artifacts?.expire();
    await db.transaction(pruneCloudHistory);
  };
  let ready: Promise<void> | undefined;
  const initialize = () =>
    (ready ??= initializeAccounts().then(() =>
      pruneHistory().catch(() => {
        log.error(
          'DATABASE',
          'Не удалось очистить историю облака при запуске. Очистка повторится через минуту.',
        );
      }),
    ));
  const pairing = new CloudPairing(
    db,
    homes,
    broker,
    (id) => bridge.snapshot(id),
    (id) => bridge.revoke(id),
    options.hubRepository,
    config.masterKey,
  );
  const operations = new HubOperations(bridge, homes, pairing, auditResults);
  const metrics = new SystemMetrics('cloud', config, db);
  const updates = new HostUpdates({
    role: 'cloud',
    webUpdateDir: config.webUpdateDir,
    release: config.release,
    version: config.cloudVersion,
  });
  const cameraMedia = new CloudCameraMedia();
  const cameraDownloads = new CloudCameraDownloads();
  const notifications = new CloudNotifications(db);
  const diagnostics = new LinkDiagnostics('HTTP');
  const streams = new NotificationStreams();
  const telegram =
    options.telegram ??
    new CloudTelegram({
      db,
      masterKey: config.masterKey,
      productName: product.name,
      bridge,
      activeHub: (homeId) => pairing.active(homeId),
      audit: homes,
      auditResults,
    });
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
      if (method === 'GET' && (path === '/health' || path === '/ready')) {
        await db.query('SELECT 1');
        if (path === '/ready' && !options.mqttReady?.())
          throw new CloudError('Облачный MQTT пока недоступен', 503);
        reply(response, 200, { ok: true, product: product.name });
        return;
      }
      const address = await clientAddress(
        request.socket.remoteAddress,
        request.headers['x-fcplcn-client-ip'],
        config.trustedProxy,
      );
      const context = { path, method, address, request, response };
      trackServerErrors(response, path);
      if (
        method === 'GET' &&
        (path.endsWith('/hub/overview') || path === '/api/v1/notifications')
      ) {
        const source = path.endsWith('/hub/overview') ? 'пульт' : 'уведомления';
        const started = performance.now();
        response.once('close', () => {
          const ms = Math.round(performance.now() - started);
          if (ms < 2000) return;
          const result = response.writableFinished
            ? 'HTTP ' + response.statusCode
            : 'соединение прервано';
          diagnostics.warn('slow:' + source, `Облачный клиент, ${source}, ${ms} мс, ${result}`);
        });
      }
      if (method === 'POST' && path === '/api/v1/auth/login')
        response.once('finish', () => {
          if (response.statusCode === 200) log.info('AUTH', 'Вход в облако');
          else if (response.statusCode !== 429) log.warn('AUTH', 'Вход в облако отклонён');
        });
      if (await uploadCameraArchive(context, cameraDownloads)) return;
      if (await uploadCameraMedia(context, cameraMedia)) return;
      if (await firmwareDownload(context, pairing, artifacts)) return;
      const session = await auth.session(
        request,
        method === 'GET' && path === '/api/v1/session' ? response : undefined,
      );
      if (await publicAuthRoutes(context, auth, product, session)) return;
      if (await pairingClientRoutes(context, auth, pairing)) return;
      if (await notificationIngestRoute(context, auth, notifications, streams)) return;
      if (await telegramImportRoutes(context, auth, db, telegram)) return;
      if (await invitationRoutes(context, auth, homes, product, session)) return;

      if (path.startsWith('/api/')) {
        const current = requireSession(session);
        if (!['GET', 'HEAD'].includes(method)) auth.csrf(request, current);
        if (await privateAuthRoutes(context, auth, product, current)) return;
        if (await avatarRoutes(context, homes, current)) return;
        if (method === 'GET' && path === '/api/v1' + systemMetricsPath) {
          if (!current.user.isAdmin)
            throw new CloudError('Действие доступно администратору облака', 403);
          const period = systemPeriod(url.searchParams);
          if (!period) throw new CloudError(invalidSystemPeriod);
          reply(response, 200, await metrics.view(period));
          return;
        }
        if (method === 'GET' && (path === logsEndpoint || path.startsWith(logsEndpoint + '/'))) {
          if (!current.user.isAdmin)
            throw new CloudError('Действие доступно администратору облака', 403);
          await serveLogs(response, config.dataDir, path, url.searchParams);
          return;
        }
        if (await cloudUpdateRoutes(context, auth, current, updates)) return;
        if (await adminUserRoutes(context, homes, current)) return;
        if (await inboxRoutes(context, current, notifications, auth, streams, url.searchParams))
          return;
        if (await homesListRoutes(context, homes, current)) return;
        const home = /^\/api\/v1\/homes\/([a-f0-9-]{36})(.*)$/.exec(path);
        if (home) {
          const [, homeId, suffix] = home;
          const membership = await homes.membership(current.user.id, homeId);
          const scope = { ...context, current, homeId, suffix, membership };
          if (await homeRoutes(scope, homes, auth, pairing, config.publicOrigin)) return;
          if (await homePairingRoutes(scope, auth, pairing)) return;
          if (await homeFirmwareRoutes(scope, homes, operations, artifacts)) return;
          if (await homeTelegramRoutes(scope, homes, telegram)) return;
          if (
            await homeCameraArchiveDownload(
              scope,
              url.searchParams,
              auth,
              cameraDownloads,
              pairing,
              operations,
            )
          )
            return;
          if (await homeCameraRoutes(scope, cameraMedia, pairing, operations)) return;
          if (await homeHubRoutes(scope, product, operations, url.searchParams)) return;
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
  let auditRetry: ReturnType<typeof setInterval> | undefined;
  let stopHistoryCleanup: (() => Promise<void>) | undefined;
  let cameraPrune: ReturnType<typeof setInterval> | undefined;
  let linkCheck: ReturnType<typeof setInterval> | undefined;
  server.on('listening', () => {
    metrics.start();
    const linkEvidence = bridge.linkEvidence?.bind(bridge);
    if (linkEvidence) {
      // Allow hubs to publish fresh state after a cloud restart before reporting outages.
      const after = performance.now() + HUB_LOSS_MS;
      let checking = false;
      linkCheck = setInterval(async () => {
        if (checking || performance.now() < after) return;
        checking = true;
        const started = performance.now();
        try {
          streams.notify(await notifications.hubConnections(linkEvidence));
          const ms = Math.round(performance.now() - started);
          if (ms >= 2000)
            diagnostics.warn('slow-links', `Проверка связи с хабами заняла ${ms} мс`, 'DATABASE');
        } catch {
          diagnostics.warn(
            'links',
            'Не удалось сохранить результат проверки связи с хабами. Проверка повторится',
            'DATABASE',
          );
        } finally {
          checking = false;
        }
      }, 5000).unref();
    }
    stopHistoryCleanup = scheduleHistoryCleanup(async () => {
      if (!ready) return initialize();
      await ready;
      await pruneHistory();
    });
    cameraPrune = setInterval(() => cameraMedia.expire(), 5000).unref();
    let writing = false;
    auditRetry = setInterval(() => {
      if (writing) return;
      writing = true;
      void auditResults
        .flush()
        .catch(() => {})
        .finally(() => {
          writing = false;
        });
    }, 2000).unref();
  });
  server.on('close', () => {
    void metrics.close();
    updates.close();
    clearInterval(auditRetry);
    void stopHistoryCleanup?.();
    clearInterval(cameraPrune);
    clearInterval(linkCheck);
    cameraMedia.clear();
    cameraDownloads.clear();
  });
  const application = Object.assign(server, { auth, homes, pairing, telegram }) as typeof server & {
    auth: CloudAuth;
    homes: CloudHomes;
    pairing: CloudPairing;
    telegram: CloudTelegramAPI;
    readonly ready: Promise<void>;
  };
  Object.defineProperty(application, 'ready', { get: initialize });
  return application;
}
