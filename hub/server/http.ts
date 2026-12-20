/** @file Same-origin web and API server for local PLC supervision. */
import { dispatchHubRoute } from './control-routes.js';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, resolve, sep } from 'node:path';
import { pipeline } from 'node:stream/promises';
import type { HubEngine } from '../src/engine-types.js';
import type { Product } from '../shared/types.js';
import { Sessions } from './auth.js';
import { WebUpdates } from './web-update.js';
import { SystemMetrics } from '../shared/node/system-metrics.js';
import { systemMetricsPath, systemPeriod, invalidSystemPeriod } from '../shared/system-metrics.js';
import { logsEndpoint, serveLogs, trackServerErrors } from '../shared/node/log-http.js';
import { log } from '../shared/node/service-log.js';
import { TileLayoutStore, tileLayoutBytes } from './pult-settings.js';
import { backupRoute, type BackupEndpoint } from './backup/http.js';
import { startNightly } from './backup/nightly.js';
import { CredentialStore, type HubCredentials } from './credentials.js';
import { isLoopback, type HubConfig } from './config.js';
import { Scenes } from './scenes.js';
import type { SceneScheduler } from './scheduler.js';
import { HubControl } from './control.js';
import type { CloudMethod, HubCloudView } from '../shared/cloud.js';
import {
  cameraMediaType,
  cameraArchiveDownloadQuery,
  cameraArchiveQuery,
  cameraRoute,
  cameraSnapshotQuery,
  cameraStreamRoute,
} from '../shared/cameras.js';
import {
  HISTORY_PERIOD_ERROR,
  historyPeriodFromQuery,
  historyRoute,
} from '../shared/history-routes.js';
import type { HistoryReaders } from './history-query.js';
import { withActivity } from './activity-context.js';
import { PlcMqttAccounts, PlcMqttError } from './plc-mqtt.js';
import { PlcDiscovery, PlcDiscoveryError } from './plc-discovery.js';

const mime: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.woff2': 'font/woff2',
  '.ico': 'image/x-icon',
};

function reply(response: ServerResponse, status: number, data: unknown): void {
  response.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  response.end(JSON.stringify(data));
}

async function body(
  request: IncomingMessage,
  maximumBytes = 8192,
): Promise<Record<string, unknown>> {
  if (request.headers['content-type']?.split(';')[0] !== 'application/json')
    throw Object.assign(new Error('Нужен запрос application/json'), { status: 415 });
  let size = 0;
  const parts: Buffer[] = [];
  const timer = setTimeout(() => request.destroy(), 15000).unref();
  try {
    for await (const part of request) {
      const bytes = Buffer.from(part as Uint8Array);
      size += bytes.length;
      if (size > maximumBytes)
        throw Object.assign(new Error('Слишком большой запрос'), { status: 413 });
      parts.push(bytes);
    }
  } finally {
    clearTimeout(timer);
  }
  let data: unknown;
  try {
    data = JSON.parse(Buffer.concat(parts).toString('utf8'));
  } catch {
    throw Object.assign(new Error('Некорректный JSON'), { status: 400 });
  }
  if (!data || typeof data !== 'object' || Array.isArray(data))
    throw Object.assign(new Error('Ожидается объект JSON'), { status: 400 });
  return data as Record<string, unknown>;
}

/** Reject cross-site writes and DNS-rebinding hostnames on the default loopback listener. */
function allowedOrigin(request: IncomingMessage, config: HubConfig): boolean {
  try {
    const host = request.headers.host;
    if (!host) return false;
    const target = new URL(`http://${host}`);
    if (isLoopback(config.host) && !['localhost', '127.0.0.1', '[::1]'].includes(target.hostname))
      return false;
    const origin = request.headers.origin;
    if (!origin) return true;
    const source = new URL(origin);
    return ['http:', 'https:'].includes(source.protocol) && source.host === target.host;
  } catch {
    return false;
  }
}

export interface HubCloudAPI {
  snapshot(): HubCloudView;
  pair(body: unknown): Promise<HubCloudView>;
  update(body: unknown): HubCloudView;
  disconnect(): Promise<HubCloudView>;
}

export interface ServerOptions extends HistoryReaders {
  backup?: BackupEndpoint;
  config: HubConfig;
  engine: HubEngine;
  product: Product;
  webDir: string;
  scenes?: Scenes;
  scheduler?: SceneScheduler;
  onManualCommandBusy?: (busy: boolean) => void;
  plcDir?: string;
  onControlReady?: (actions: HubControl) => void;
  control?: HubControl;
  cloud?: HubCloudAPI;
  credentials?: HubCredentials;
  clearDeviceHistory?: (deviceId: string) => Promise<void>;
}

export function createHubServer({
  backup,
  config,
  engine,
  product,
  webDir,
  scenes: suppliedScenes,
  scheduler,
  onManualCommandBusy,
  plcDir,
  onControlReady,
  control: suppliedControl,
  cloud,
  credentials,
  meteoHistory,
  thermostatHistory,
  heatingHistory,
  runtimeHistory,
  powerHistory,
  connectionOutages,
  clearDeviceHistory,
}: ServerOptions) {
  const sessions = new Sessions(
    credentials || new CredentialStore(config.dataDir, config.password),
  );
  const mqttPort = config.mqttPublishedPort || 1883;
  const plcMqtt =
    config.mode === 'demo'
      ? new PlcMqttAccounts({
          mode: 'demo',
          directory: config.dataDir,
          hubUser: config.mqttUsername || 'fcplcn-hub',
          port: mqttPort,
        })
      : config.mqttAuthDirectory && config.mqttUsername
        ? new PlcMqttAccounts({
            mode: 'broker',
            directory: config.mqttAuthDirectory,
            brokerUrl: config.brokerUrl,
            hubUser: config.mqttUsername,
            port: mqttPort,
          })
        : undefined;
  const scenes = suppliedScenes || new Scenes(engine);
  const controls =
    suppliedControl ||
    new HubControl({
      metrics: new SystemMetrics('hub', config),
      engine,
      scenes,
      scheduler,
      product,
      mode: config.mode,
      demoLanCameras: config.demoLanCameras,
      dataDir: config.dataDir,
      recordingsDir: config.recordingsDir,
      recordingsRequireMarker: config.recordingsRequireMarker,
      onBusy: onManualCommandBusy,
    });
  controls.setHistoryReaders({
    meteoHistory,
    thermostatHistory,
    heatingHistory,
    runtimeHistory,
    powerHistory,
    connectionOutages,
  });
  onControlReady?.(controls);
  const discovery = new PlcDiscovery({
    engine,
    product,
    demo: config.mode === 'demo',
    accounts: plcMqtt,
    mqttPort,
    control: controls,
    clearAutomation: (deviceId) => {
      scenes.forgetDevice(deviceId);
      controls.houseSecurity?.forgetDevice(deviceId);
      controls.cameras.forgetSecurityDevice(deviceId);
    },
    clearDeviceHistory,
  });
  return createPanel(
    { config, sessions, product, webDir, plcDir, backup },
    { engine, controls, discovery, plcMqtt, mqttPort, cloud },
  );
}

export function createPanel(
  {
    config,
    sessions,
    product,
    webDir,
    plcDir,
    backup,
  }: Pick<ServerOptions, 'config' | 'product' | 'webDir' | 'plcDir' | 'backup'> & {
    sessions: Sessions;
  },
  active?: {
    engine: HubEngine;
    controls: HubControl;
    discovery: PlcDiscovery;
    plcMqtt?: PlcMqttAccounts;
    mqttPort: number;
    cloud?: HubCloudAPI;
  },
) {
  const directory = resolve(webDir);
  const plcDirectory = resolve(plcDir || resolve(directory, '../plc'));
  const session = (request: IncomingMessage, response: ServerResponse) => ({
    authenticated: sessions.authenticated(request, response),
    requiresLogin: sessions.required,
    ...(!active && { maintenance: true }),
    product,
    mode: config.mode,
  });
  let writers = 0;
  const tileLayout = active && new TileLayoutStore(config.dataDir);
  const updates = active && new WebUpdates(config, active.controls);
  const server = createServer(async (request, response) => {
    let writing = false;
    response.setHeader('X-Content-Type-Options', 'nosniff');
    response.setHeader('Referrer-Policy', 'same-origin');
    response.setHeader(
      'Content-Security-Policy',
      "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; media-src 'self' blob:; connect-src 'self'; object-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
    );
    try {
      if (!allowedOrigin(request, config)) {
        reply(response, 403, { error: 'Недопустимый источник запроса' });
        return;
      }
      const url = new URL(request.url || '/', 'http://fcplcn.local');
      const path = decodeURIComponent(url.pathname);
      trackServerErrors(response, path);
      const method = request.method || 'GET';
      if (method === 'GET' && path === '/health') {
        reply(response, 200, {
          status: 'ok',
          product: product.name,
          mode: config.mode,
          brokerConnected: active?.engine.snapshot().broker.connected ?? false,
          ...(!active && { maintenance: true }),
        });
        return;
      }
      if (method === 'GET' && path === '/api/v1/session') {
        reply(response, 200, session(request, response));
        return;
      }
      if (method === 'POST' && path === '/api/v1/auth/login') {
        const data = await body(request);
        const status = sessions.login(request, response, data.username, data.password);
        if (status === 200) log.info('AUTH', 'Вход в панель хаба');
        else if (status !== 429) log.warn('AUTH', 'Вход в панель хаба отклонён');
        reply(
          response,
          status,
          status === 200
            ? session(requestAfterLogin(request, response), response)
            : {
                error:
                  status === 503
                    ? 'Хранилище учётной записи хаба недоступно'
                    : status === 429
                      ? 'Слишком много попыток. Повторите через минуту'
                      : 'Проверьте логин и пароль',
              },
        );
        return;
      }
      if ((method === 'GET' || method === 'HEAD') && path.startsWith('/plc-assets/')) {
        const file = resolve(plcDirectory, `.${path.slice('/plc-assets'.length)}`);
        if (
          !file.startsWith(plcDirectory + sep) ||
          !mime[extname(file)] ||
          extname(file) === '.html' ||
          path.includes('\0') ||
          path.includes('\\')
        ) {
          reply(response, 404, { error: 'Файл панели PLC не найден' });
          return;
        }
        try {
          const content = await readFile(file);
          response.writeHead(200, {
            'Content-Type': mime[extname(file)],
            'Cache-Control': 'no-cache',
          });
          response.end(method === 'HEAD' ? undefined : content);
        } catch {
          reply(response, 404, { error: 'Файл панели PLC не найден' });
        }
        return;
      }
      const plcFrame = /^\/plc\/(fcplcn-[a-zA-Z0-9_-]{1,96})\/?$/.exec(path);
      if (method === 'GET' && plcFrame) {
        if (!sessions.authenticated(request, response)) {
          reply(response, 401, { error: 'Войдите в хаб' });
          return;
        }
        const device = active?.engine
          .snapshot()
          .devices.find((device) => device.id === plcFrame[1]);
        if (!device) {
          reply(response, 404, { error: 'PLC не найден' });
          return;
        }
        const html = (await readFile(resolve(plcDirectory, 'index.html'), 'utf8')).replaceAll(
          '__FCPLCN_API_BASE__',
          `/api/v1/devices/${plcFrame[1]}/service`,
        );
        response.setHeader(
          'Content-Security-Policy',
          "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; object-src 'none'; frame-ancestors 'self'; base-uri 'none'; form-action 'self'",
        );
        response.setHeader('X-Frame-Options', 'SAMEORIGIN');
        response.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store',
        });
        response.end(html);
        return;
      }
      if (path.startsWith('/api/')) {
        if (!sessions.authenticated(request, response)) {
          reply(response, 401, { error: 'Войдите в хаб' });
          return;
        }
        if (method === 'POST' && path === '/api/v1/auth/logout') {
          await body(request);
          sessions.logout(request, response);
          reply(response, 200, { ok: true });
          return;
        }
        if (
          active &&
          method === 'GET' &&
          (path === logsEndpoint || path.startsWith(logsEndpoint + '/'))
        ) {
          await serveLogs(response, config.dataDir, path, url.searchParams);
          return;
        }
        if (updates && path === '/api/v1/system/update' && method === 'GET') {
          reply(response, 200, updates.status());
          return;
        }
        if (
          updates &&
          method === 'POST' &&
          (path === '/api/v1/system/update/check' || path === '/api/v1/system/update/install')
        ) {
          const input = await body(request);
          const install = path.endsWith('/install');
          if (
            !sessions.authenticated(request) ||
            backup?.service.busy ||
            backup?.service.maintenance ||
            backup?.service.pausedForBackup ||
            (install && writers)
          ) {
            reply(response, 409, { error: 'Дождитесь окончания текущей операции хаба.' });
            return;
          }
          if (install) {
            const verified = sessions.verifyAdmin(request, input.adminPassword);
            if (verified !== 200) {
              reply(response, verified, {
                error:
                  verified === 429
                    ? 'Слишком много попыток. Повторите через минуту.'
                    : 'Проверьте пароль администратора хаба.',
              });
              return;
            }
          }
          reply(response, 202, await updates.request(install ? 'install' : 'check', input.version));
          return;
        }
        if (updates?.busy && method !== 'GET') {
          reply(response, 409, { error: 'Дождитесь завершения обновления хаба.' });
          return;
        }
        if (
          backup &&
          (path === '/api/v1/system/backup' || path.startsWith('/api/v1/system/backup/'))
        ) {
          await backupRoute(
            backup,
            sessions,
            request,
            response,
            path.slice('/api/v1/system/backup'.length),
            body,
            reply,
            () => writers > 0,
          );
          return;
        }
        if (!active || backup?.service.pausedForBackup) {
          reply(response, 503, { error: 'Обслуживание хаба. Дождитесь окончания операции.' });
          return;
        }
        if (method !== 'GET') {
          writing = true;
          writers++;
        }
        const { controls, discovery, plcMqtt, mqttPort, cloud } = active;
        // The LAN dashboard belongs to this hub. Cloud members keep independent layouts.
        if (
          tileLayout &&
          path === '/api/v1/tile-layout' &&
          (method === 'GET' || method === 'PATCH')
        ) {
          const input = method === 'PATCH' ? await body(request, tileLayoutBytes) : undefined;
          if (input && !sessions.authenticated(request)) {
            reply(response, 401, { error: 'Войдите в хаб' });
            return;
          }
          reply(response, 200, input ? tileLayout.update(input) : tileLayout.load());
          return;
        }
        if (method === 'POST' && path === '/api/v1/plc-discovery/scan') {
          reply(response, 200, await discovery.scan(await body(request), request.headers.host));
          return;
        }
        if (method === 'POST' && path === '/api/v1/plc-discovery/add') {
          reply(response, 202, await discovery.add(await body(request), request.headers.host));
          return;
        }
        const unlinkPlc = /^\/api\/v1\/devices\/([^/]+)\/unlink$/.exec(path);
        if (method === 'POST' && unlinkPlc) {
          reply(response, 200, await discovery.unlink(unlinkPlc[1], await body(request)));
          return;
        }
        if (path === '/api/v1/plc-mqtt' && method === 'GET') {
          reply(
            response,
            200,
            plcMqtt
              ? await plcMqtt.snapshot()
              : {
                  enabled: false,
                  port: mqttPort,
                  accounts: [],
                  shared: null,
                },
          );
          return;
        }
        if (
          method === 'POST' &&
          [
            '/api/v1/plc-mqtt',
            '/api/v1/plc-mqtt/shared',
            '/api/v1/plc-mqtt/shared/disable',
          ].includes(path)
        ) {
          if (!plcMqtt)
            throw new PlcMqttError(
              503,
              'Этой настройкой управляет локальный Mosquitto из Docker Compose.',
            );
          const input = await body(request);
          if (path === '/api/v1/plc-mqtt/shared/disable') {
            if (Object.keys(input).length)
              throw new PlcMqttError(400, 'Для отключения общего доступа параметры не нужны.');
            reply(response, 200, await plcMqtt.disableShared());
          } else if (path === '/api/v1/plc-mqtt/shared') {
            reply(response, 200, await plcMqtt.saveShared(input));
          } else {
            reply(response, 200, await plcMqtt.issue(input));
          }
          return;
        }
        if (method === 'GET' && path === '/api/v1/account') {
          reply(response, 200, sessions.account());
          return;
        }
        if (method === 'POST' && path === '/api/v1/account') {
          const status = await sessions.change(request, response, await body(request));
          reply(
            response,
            status,
            status === 200
              ? { ok: true, requiresLogin: true }
              : {
                  error:
                    status === 503
                      ? 'Хранилище учётной записи хаба недоступно'
                      : status === 403
                        ? 'Текущий пароль неверен'
                        : status === 429
                          ? 'Слишком много попыток. Повторите через минуту'
                          : 'Укажите логин и пароль от 8 символов либо оставьте новый пароль пустым',
                },
          );
          return;
        }
        if (path === '/api/v1/cloud' || path.startsWith('/api/v1/cloud/')) {
          if (!cloud) {
            reply(response, 503, { error: 'Служба облака не запущена' });
            return;
          }
          if (method === 'GET' && path === '/api/v1/cloud') {
            reply(response, 200, cloud.snapshot());
            return;
          }
          if (method === 'POST' && path === '/api/v1/cloud') {
            reply(response, 200, cloud.update(await body(request)));
            return;
          }
          if (method === 'POST' && path === '/api/v1/cloud/pair') {
            reply(response, 200, await cloud.pair(await body(request)));
            return;
          }
          if (method === 'POST' && path === '/api/v1/cloud/disconnect') {
            if (Object.keys(await body(request)).length) {
              reply(response, 400, { error: 'Отключение не принимает параметры' });
              return;
            }
            reply(response, 200, await cloud.disconnect());
            return;
          }
          reply(response, 404, { error: 'Метод облака не найден' });
          return;
        }
        const relative = path.slice('/api/v1'.length);
        const camera = cameraRoute(method, relative);
        if (camera?.kind === 'playback-profiles' && url.searchParams.size > 0) {
          reply(response, 400, { error: 'Запрос профилей камеры не принимает параметры' });
          return;
        }
        if (camera?.kind === 'archive-download') {
          const query = cameraArchiveDownloadQuery(url.searchParams);
          if (!query) {
            reply(response, 400, { error: 'Укажите время архивного фрагмента' });
            return;
          }
          const file = await controls.cameras.openArchiveDownload(camera.id, query.at);
          try {
            if (response.destroyed) return;
            response.writeHead(200, {
              'Content-Type': 'video/mp2t',
              'Content-Length': file.size,
              'Content-Disposition': `attachment; filename="${file.filename}"`,
              'Cache-Control': 'no-store',
              'X-Content-Type-Options': 'nosniff',
            });
            await pipeline(
              file.handle.createReadStream({ start: 0, end: file.size - 1, autoClose: false }),
              response,
              {
                signal: file.signal,
              },
            );
          } finally {
            await file.close();
          }
          return;
        }
        const stream = cameraStreamRoute(method, relative);
        if (stream?.kind === 'media') {
          const bytes = await controls.cameras.streams.media(stream.id, stream.filename);
          if (!response.destroyed) {
            response.writeHead(200, {
              'Content-Type': cameraMediaType(stream.filename),
              'Content-Length': bytes.length,
              'Cache-Control': 'no-store',
            });
            response.end(bytes);
          }
          return;
        }
        const mutating = ['POST', 'PUT', 'PATCH', 'DELETE'].includes(method);
        const maximum =
          camera?.kind === 'create' || camera?.kind === 'update'
            ? 64 * 1024
            : relative.includes('/service/')
              ? 40 * 1024
              : relative.startsWith('/scenes')
                ? 32 * 1024
                : 8192;
        let payload: Record<string, unknown> = {};
        if (method === 'GET' && relative === systemMetricsPath) {
          const period = systemPeriod(url.searchParams);
          if (!period) {
            reply(response, 400, { error: invalidSystemPeriod });
            return;
          }
          payload = { period };
        } else if (method === 'GET' && historyRoute(relative)) {
          const period = historyPeriodFromQuery(url.searchParams);
          if (!period) {
            reply(response, 400, { error: HISTORY_PERIOD_ERROR });
            return;
          }
          payload = { period };
        } else if (camera?.kind === 'snapshot') {
          const query = cameraSnapshotQuery(url.searchParams);
          if (!query) {
            reply(response, 400, { error: 'Некорректные параметры снимка камеры' });
            return;
          }
          payload = query;
        } else if (camera?.kind === 'archive') {
          const query = cameraArchiveQuery(url.searchParams);
          if (!query) {
            reply(response, 400, { error: 'Укажите период записей в пределах одного дня' });
            return;
          }
          payload = query;
        } else if (mutating) {
          payload = await body(request, maximum);
        }
        const abort = new AbortController();
        const cancel = () => {
          if (!response.writableFinished) abort.abort();
        };
        response.once('close', cancel);
        try {
          const result = await withActivity(
            { actor: { source: 'web', name: sessions.account().username } },
            () =>
              dispatchHubRoute(controls, method as CloudMethod, relative, payload, {
                signal: abort.signal,
                localHost: request.headers.host,
              }),
          );
          if (!response.destroyed) reply(response, result.status, result.data);
        } finally {
          response.off('close', cancel);
        }
        return;
      }
      if (method !== 'GET' && method !== 'HEAD') {
        reply(response, 405, { error: 'Метод не поддерживается' });
        return;
      }
      const file = resolve(directory, path === '/' ? 'index.html' : `.${path}`);
      if (
        !file.startsWith(directory + sep) ||
        !mime[extname(file)] ||
        path.includes('\0') ||
        path.includes('\\')
      ) {
        reply(response, 404, { error: 'Файл не найден' });
        return;
      }
      try {
        const content = await readFile(file);
        response.writeHead(200, {
          'Content-Type': mime[extname(file)],
          'Cache-Control': path.startsWith('/assets/')
            ? 'public, max-age=31536000, immutable'
            : 'no-cache',
        });
        response.end(method === 'HEAD' ? undefined : content);
      } catch (error) {
        if (['ENOENT', 'EISDIR'].includes((error as NodeJS.ErrnoException).code || ''))
          reply(response, 404, { error: 'Файл не найден' });
        else throw error;
      }
    } catch (error) {
      const failure = error as { status?: number; statusCode?: number; message?: string };
      const status = failure.status || failure.statusCode || 500;
      if (!response.headersSent)
        reply(response, status, {
          error:
            status < 500 || error instanceof PlcMqttError || error instanceof PlcDiscoveryError
              ? failure.message
              : 'Не удалось выполнить запрос',
        });
      else response.destroy();
    } finally {
      if (writing) writers--;
    }
  });
  const nightly = backup && active && startNightly(backup, () => writers === 0 && !updates?.busy);
  const retryCleanup =
    active &&
    setInterval(() => {
      if (!backup?.service.busy && !updates?.busy) void active.discovery.retryCleanups();
    }, 15_000).unref();
  server.once('listening', () => active?.controls.metrics.start());
  server.once('close', () => {
    updates?.close();
    clearInterval(nightly);
    clearInterval(retryCleanup);
    void active?.controls.close();
  });
  server.headersTimeout = 10_000;
  server.requestTimeout = backup ? 30 * 60_000 : 15_000;
  server.keepAliveTimeout = 5_000;
  return server;
}

/** Build the login response from the newly issued cookie without a second request round trip. */
function requestAfterLogin(request: IncomingMessage, response: ServerResponse): IncomingMessage {
  const header = response.getHeader('Set-Cookie');
  if (typeof header === 'string') request.headers.cookie = header.split(';')[0];
  return request;
}
