/**
 * @file portal-client.cts
 * @brief Authorized portal routes, response filtering and downloads.
 */
'use strict';
import type { WireObject, CloudSession, User, Home } from './model.js';

const { open, unlink }: typeof import('node:fs/promises') = require('node:fs/promises');
const { join }: typeof import('node:path') = require('node:path');
const {
  cloudPermitted,
  historyRoute,
  parsePublicSnapshot,
  sceneRequiresOwner,
} = require('./generated/cloud.cjs');

// These are operations of the embedded pages. No renderer-supplied host, headers,
// session or file path is accepted. Camera streams retain their own narrower bridge.
const uuid = '[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}';
const userUpdate = new RegExp('^PATCH /admin/users/' + uuid + '$');
const userAvatar = new RegExp('^(GET|POST) /admin/users/' + uuid + '/avatar$');
const member = new RegExp('^(?:PATCH|DELETE) /members/' + uuid + '$');
const revoke = new RegExp('^DELETE /hubs/' + uuid + '$');
const alarmPhoto = new RegExp('^GET /notifications/' + uuid + '/photo$');
const inboxPage = new RegExp('^GET /notifications\\?before=' + uuid + '$');
const install = new RegExp('^POST /firmware/' + uuid + '/install$');
const journal = /^GET \/system\/logs\/(\d{4}-\d{2}-\d{2})(\?download=1)?$/;
const metrics = /^GET \/system\/metrics\?period=(live|hour|day|week)$/;
const account = new Set([
  'GET /notifications',
  'PATCH /notifications/read',
  'GET /homes',
  'POST /auth/account',
  'GET /auth/avatar',
  'POST /auth/avatar',
  'POST /auth/totp/setup',
  'POST /auth/totp/confirm',
  'POST /auth/totp/disable',
]);
const administration = new Set([
  'GET /admin/users',
  'POST /admin/users',
  'POST /homes',
  'GET /system/logs',
  'GET /system/update',
  'POST /system/update/check',
  'POST /system/update/install',
]);
const configuration = new Set([
  'PATCH ',
  'GET /members',
  'POST /invites',
  'POST /pairing',
  'GET /telegram',
  'POST /telegram',
  'POST /telegram/test',
]);
const record = (value: unknown) =>
  value && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype;

/** @brief Resolve a home-specific hub request within the session permissions. */
function hubRequest(
  user: User,
  home: Home,
  route: string,
  method: string,
  body: WireObject,
  snapshot: WireObject | undefined,
) {
  if (!home) return;
  const [path, query] = route.split('?');
  if (
    route.includes('?') &&
    (method !== 'GET' ||
      !historyRoute(path) ||
      !/^period=(day|week)$/.test(query) ||
      route !== path + '?' + query)
  )
    return;
  if (
    !/^\/(?:overview$|devices\/|plc-discovery\/|security\/cameras$|scenes(?:\/|$)|pult\/settings$)/.test(
      path,
    ) ||
    /\/firmware\//.test(path)
  )
    return;
  const actor = {
    role:
      user.isAdmin && home.canConfigure ? 'owner' : home.role === 'viewer' ? 'viewer' : 'operator',
    securityControl: home.securityControl,
    userId: user.id,
  };
  if (!cloudPermitted(actor, method, path, body)) return;
  const run = /^\/scenes\/([a-zA-Z0-9_-]+)\/run$/.exec(path);
  if (run && actor.role === 'operator') {
    const scene = snapshot?.scenes?.definitions?.find((item: WireObject) => item.id === run[1]);
    if (
      !Array.isArray(scene?.actions) ||
      sceneRequiresOwner(scene.actions) ||
      (!actor.securityControl &&
        scene.actions.some((item: WireObject) => item.controller === 'security'))
    )
      return;
  }
  return { path: '/homes/' + home.id + '/hub' + route, overview: path === '/overview' };
}

/** @brief Check the route and HTTP verb before forwarding panel data. */
function portalRoute(
  user: User,
  home: Home | undefined,
  scope: string,
  route: string,
  method: string,
  body: WireObject,
  snapshot: WireObject | undefined,
) {
  if (
    !['GET', 'POST', 'PATCH', 'PUT', 'DELETE'].includes(method) ||
    typeof route !== 'string' ||
    route.length > 512 ||
    !/^\/[a-zA-Z0-9_/?=-]+$/.test(route)
  )
    return;
  const base = home && '/homes/' + home.id;
  const owner = user.isAdmin && home?.canConfigure;
  if (scope === 'cloud' && owner && method === 'POST' && route === base + '/firmware') {
    if (body instanceof ArrayBuffer && body.byteLength >= 288 && body.byteLength <= 6 * 1024 * 1024)
      return { path: route, upload: true, timeout: 125000 };
    return;
  }
  if (method === 'GET') {
    if (body !== undefined) return;
  } else {
    if (!record(body)) return;
    try {
      if (Buffer.byteLength(JSON.stringify(body)) > 80 * 1024) return;
    } catch {
      return;
    }
  }
  if (scope === 'hub') return hubRequest(user, home!, route, method, body, snapshot);
  if (scope !== 'cloud') return;
  const operation = method + ' ' + route;
  if (account.has(operation)) return { path: route };
  if (user.notificationsEnabled && (alarmPhoto.test(operation) || inboxPage.test(operation)))
    return { path: route };
  if (user.isAdmin) {
    if (
      administration.has(operation) ||
      userUpdate.test(operation) ||
      userAvatar.test(operation) ||
      metrics.test(operation)
    )
      return { path: route };
    const file = journal.exec(operation);
    if (file) return { path: route, log: file[1], download: !!file[2] };
  }
  if (!home || !base || !route.startsWith(base)) return;
  const suffix = method + ' ' + route.slice(base.length);
  if (suffix === 'GET ' || suffix === 'GET /history') return { path: route };
  if (!owner) return;
  const hub = base + '/hub';
  if (route.startsWith(hub) && metrics.test(method + ' ' + route.slice(hub.length)))
    return { path: route };
  if (suffix === 'GET /hub/overview') return { path: route, overview: true };
  if (
    configuration.has(suffix) ||
    member.test(suffix) ||
    revoke.test(suffix) ||
    install.test(suffix) ||
    /^GET \/firmware\/jobs\/[a-zA-Z0-9_-]{1,80}$/.test(suffix)
  )
    return { path: route };
}

// A public hub snapshot and a service response are different contracts. Never
// expose the web session, even if a future server adds it to a nested response.
/** @brief Return only fields allowed in the embedded portal. */
function portalResult(request: WireObject, data: unknown, session: CloudSession) {
  if (request.log) {
    if (typeof data !== 'string') throw Error('Invalid log');
    return redact(data, session);
  }
  if (!record(data) && !(request.path.endsWith('/service/board-profiles') && Array.isArray(data)))
    throw Error('Invalid response');
  if (request.overview) {
    data = parsePublicSnapshot(data, true);
    if (!data) throw Error('Invalid snapshot');
  }
  return JSON.parse(
    JSON.stringify(data, (key, value) => {
      if (
        /^(?:(?:x-fcplcn-)?csrf(?:[-_]?token)?|(?:set-?)?cookies?|authorization|password|botToken|ticket|__proto__)$/i.test(
          key,
        )
      )
        return undefined;
      if (key === 'token' && !request.path.endsWith('/invites')) return undefined;
      if (typeof value === 'string') return redact(value, session);
      return value;
    }),
  );
}

/** @brief Remove sensitive fields from panel responses. */
function redact(value: string, session: CloudSession) {
  return value
    .replaceAll(session.csrf, '[скрыто]')
    .replaceAll(session.cookie.split('=')[1], '[скрыто]');
}

// Only date-derived filenames in the operating system's Downloads directory.
/** @brief Export the selected log to the downloads folder. */
async function saveLog(date: string, data: string, directory: string, signal: AbortSignal) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw Error('Invalid log date');
  const filename = await saveDownload(directory, 'FCPLCn-cloud-' + date, '.log', data, signal);
  return { filename };
}

// The stem is derived from a validated PLC ID, never a user-editable device
// name or a filename supplied in an HTTP header.
/** @brief Persist a validated configuration backup. */
function saveBackup(
  directory: string,
  deviceId: string,
  product: string,
  data: string,
  signal: AbortSignal,
  check?: () => void,
) {
  const stem = deviceId.replace(/^fcplcn-/, product + '-') + '-config';
  return saveDownload(directory, stem, '.json', data, signal, check);
}

/** @brief Save an allowed attachment under its designated filename. */
async function saveDownload(
  directory: string,
  stem: string,
  extension: string,
  data: string,
  signal: AbortSignal,
  check?: () => void,
) {
  for (let i = 0; i < 1000; i++) {
    const filename = stem + (i ? ' (' + i + ')' : '') + extension;
    const target = join(directory, filename);
    signal?.throwIfAborted();
    let file;
    try {
      file = await open(target, 'wx', 0o600);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') continue;
      throw error;
    }
    try {
      check?.();
      await file.writeFile(data, { signal });
      await file.close();
      check?.();
      return filename;
    } catch (error) {
      await file.close().catch(() => {});
      await unlink(target).catch(() => {});
      throw error;
    }
  }
  throw Error('Download name in use');
}

module.exports = { portalRoute, portalResult, saveLog, saveBackup };
