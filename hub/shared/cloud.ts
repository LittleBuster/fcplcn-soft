/**
 * @file cloud.ts
 * @brief Bounded cloud uplink contract; the local hub remains the sole PLC command authority.
 */
import { historyRoute } from './history-routes.js';
import { plcDiscoveryRoute } from './plc-discovery.js';
import { isSystemPeriod, systemMetricsPath } from './system-metrics.js';
import {
  cameraArchiveDownloadGrant,
  cameraArchiveOptions,
  cameraRoute,
  cameraSecurityRoute,
  cameraSnapshotOptions,
  cameraStreamGrant,
  cameraStreamRoute,
  monitorPatch,
} from './cameras.js';
import type { HubSnapshot } from './types.js';

export const CLOUD_PROTOCOL_VERSION = 1;
export const CLOUD_TOPIC_PREFIX = 'fcplcn-cloud/v1/hubs';
export const CLOUD_MAX_PACKET = 2 * 1024 * 1024;
export type CloudMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
export interface CloudActor {
  userId: string;
  displayName?: string;
  source?: 'telegram';
  role: 'owner' | 'operator' | 'viewer';
  securityControl?: boolean;
}
export interface CloudRequest {
  version: 1;
  id: string;
  hubId: string;
  sessionId: string;
  sequence: number;
  expiresAtUptimeMs: number;
  method: CloudMethod;
  path: string;
  body?: Record<string, unknown>;
  actor: CloudActor;
}
export interface CloudReply {
  version: 1;
  id: string;
  hubId: string;
  sessionId: string;
  sequence: number;
  status: number;
  data: unknown;
}
export interface CloudState {
  version: 1;
  hubId: string;
  sessionId: string;
  sequence: number;
  uptimeMs: number;
  requestSequence: number;
  snapshot: HubSnapshot;
}
export interface CloudBrokerCredentials {
  username: string;
  password: string;
  brokerUrl: string;
  ca?: string;
}
export interface CloudClaim {
  protocolVersion: 1;
  hubId: string;
  homeId: string;
  broker: CloudBrokerCredentials;
}
export interface HubCloudView {
  config: {
    revision: number;
    enabled: boolean;
    url: string;
    paired: boolean;
    hubId: string;
    homeId: string;
    name: string;
  };
  status: {
    state: 'disabled' | 'connecting' | 'online' | 'error';
    error: string | null;
    lastConnectedAt: string | null;
    lastPublishedAt: string | null;
  };
}
export interface CloudHubView {
  online: boolean;
  sessionId: string | null;
  lastSeenAt: string | null;
  snapshot: HubSnapshot | null;
}
/** @brief Validate an uplink hub identifier. */
export const cloudHubId = (value: unknown): value is string =>
  typeof value === 'string' && /^[a-zA-Z0-9_-]{1,80}$/.test(value);
/** @brief Narrow a cloud payload to a non-array record. */
export const cloudObject = (value: unknown): value is Record<string, unknown> =>
  Boolean(value && typeof value === 'object' && !Array.isArray(value));

/** A slow LAN search or photo must not hold up an unrelated command to the house. */
export function cloudBackgroundRead(method: string, path: string): boolean {
  return (
    plcDiscoveryRoute(method, path) === 'scan' || cameraRoute(method, path)?.kind === 'snapshot'
  );
}

/** Exact application allowlist; the uplink cannot issue arbitrary HTTP, MQTT or shell operations. */
export function cloudRoute(method: string, path: string): boolean {
  if (
    plcDiscoveryRoute(method, path) ||
    cameraRoute(method, path) ||
    cameraSecurityRoute(method, path) ||
    cameraStreamRoute(method, path)?.kind === 'stop'
  )
    return true;
  if (method === 'GET')
    return (
      ['/overview', '/scenes', '/pult/settings', systemMetricsPath].includes(path) ||
      Boolean(historyRoute(path)) ||
      /^\/firmware\/jobs\/[a-zA-Z0-9_-]{1,96}$/.test(path) ||
      /^\/devices\/fcplcn-[a-zA-Z0-9_-]{1,96}\/service\/network\/rs485\/diagnostics$/.test(path) ||
      /^\/devices\/fcplcn-[a-zA-Z0-9_-]{1,96}\/service\/(?:config(?:\/backup|-storage)?|status|board-profiles|hardware|controllers(?:\/(?:sockets|lights|meteo|thermostats|security|tanks|irrigation|buttons|leaks|heating|power))?|firmware)$/.test(
        path,
      )
    );
  if (method === 'POST')
    return (
      path === '/scenes' ||
      /^\/devices\/fcplcn-[a-zA-Z0-9_-]{1,96}\/security\/key$/.test(path) ||
      /^\/scenes\/[a-zA-Z0-9_-]{1,64}\/run$/.test(path) ||
      /^\/devices\/fcplcn-[a-zA-Z0-9_-]{1,96}\/service\/controllers\/heating\/enabled$/.test(
        path,
      ) ||
      /^\/devices\/fcplcn-[a-zA-Z0-9_-]{1,96}\/service\/network\/rs485\/probe$/.test(path) ||
      /^\/devices\/fcplcn-[a-zA-Z0-9_-]{1,96}\/(?:commands|firmware\/install|service\/(?:login|logout|config(?:\/(?:restore|factory-reset)|-storage)?|hardware\/(?:scan|relay)|controllers\/(?:(?:sockets|lights|meteo|thermostats|security|tanks)(?:\/(?:state|enabled|armed|scan))?|irrigation(?:\/enabled)?|buttons|leaks(?:\/valve)?|heating|power)|user|time|reboot|firmware\/(?:begin|chunk|finish|abort)))$/.test(
        path,
      )
    );
  if (
    method === 'PUT' &&
    (path === '/pult/settings' || /^\/scenes\/[a-zA-Z0-9_-]{1,64}\/schedule$/.test(path))
  )
    return true;
  return method === 'PATCH'
    ? /^\/devices\/fcplcn-[a-zA-Z0-9_-]{1,96}$/.test(path)
    : (method === 'PUT' || method === 'DELETE') && /^\/scenes\/[a-zA-Z0-9_-]{1,64}$/.test(path);
}

/** Recheck identity privileges at both ends; role strings and home membership originate in the cloud API. */
export function cloudPermitted(
  actor: CloudActor,
  method: string,
  path: string,
  body?: Record<string, unknown>,
): boolean {
  if (!actor || !['owner', 'operator', 'viewer'].includes(actor.role) || !cloudRoute(method, path))
    return false;
  const discovery = plcDiscoveryRoute(method, path);
  if (discovery) {
    if (actor.role !== 'owner' || actor.source === 'telegram') return false;
    if (discovery === 'network' && body === undefined) return true;
    if (!cloudObject(body)) return false;
    // The hub alone decides which network to use. It also checks the selected
    // identity and IP against its own fresh search before any login attempt.
    if (discovery !== 'add') return Object.keys(body).length === 0;
    return (
      Object.keys(body).every((key) => ['deviceId', 'ip', 'username', 'password'].includes(key)) &&
      typeof body.deviceId === 'string' &&
      /^fcplcn-[a-zA-Z0-9_-]{1,57}$/.test(body.deviceId) &&
      typeof body.ip === 'string' &&
      /^\d{1,3}(?:\.\d{1,3}){3}$/.test(body.ip) &&
      ((body.username === undefined && body.password === undefined) ||
        (typeof body.username === 'string' && typeof body.password === 'string'))
    );
  }
  if (path.endsWith('/service/controllers/heating/enabled'))
    return (
      actor.role === 'owner' &&
      actor.source !== 'telegram' &&
      cloudObject(body) &&
      Object.keys(body).every((key) => ['value', 'baseRevision', 'expectedBootId'].includes(key)) &&
      (!Object.hasOwn(body, 'expectedBootId') ||
        (typeof body.expectedBootId === 'string' &&
          /^[a-zA-Z0-9_-]{1,96}$/.test(body.expectedBootId))) &&
      typeof body.value === 'boolean' &&
      typeof body.baseRevision === 'number' &&
      Number.isInteger(body.baseRevision) &&
      body.baseRevision >= 1 &&
      body.baseRevision <= 0xffff_ffff
    );
  if (path === systemMetricsPath)
    return (
      actor.role === 'owner' &&
      actor.source !== 'telegram' &&
      cloudObject(body) &&
      Object.keys(body).length === 1 &&
      isSystemPeriod(body.period)
    );
  const camera = cameraRoute(method, path);
  if (camera && actor.source === 'telegram')
    return (
      actor.role === 'viewer' &&
      (camera.kind === 'list' || camera.kind === 'snapshot') &&
      Object.keys(body ?? {}).length === 0
    );
  if (camera?.kind === 'archive-folders')
    return actor.role === 'owner' && Object.keys(body ?? {}).length === 0;
  if (camera?.kind === 'archive-folder-select') return actor.role === 'owner';
  if (camera?.kind === 'monitor') return Object.keys(body ?? {}).length === 0;
  if (camera?.kind === 'monitor-update') return monitorPatch(body ?? {});
  if (camera?.kind === 'archive') return cameraArchiveOptions(body ?? {});
  if (camera?.kind === 'archive-download') return cameraArchiveDownloadGrant(body);
  if (camera?.kind === 'snapshot') return cameraSnapshotOptions(body ?? {});
  if (camera?.kind === 'playback-profiles') return Object.keys(body ?? {}).length === 0;
  if (camera?.kind === 'stream') return cameraStreamGrant(body);
  if (cameraStreamRoute(method, path)?.kind === 'stop')
    return actor.source !== 'telegram' && (!body || Object.keys(body).length === 0);
  const binding = cameraSecurityRoute(method, path);
  if (binding)
    return actor.source !== 'telegram' && (binding.kind !== 'update' || actor.role === 'owner');
  if (actor.role === 'owner') return true;
  if (method === 'GET')
    return (
      path === '/overview' || path === '/scenes' || Boolean(historyRoute(path)) || Boolean(camera)
    );
  if (actor.role !== 'operator') return false;
  if (method === 'POST' && /\/service\/controllers\/leaks\/valve$/.test(path))
    return body?.open === false;
  if (/\/security\/key$/.test(path)) return actor.securityControl === true;
  if (/\/commands$/.test(path))
    return body?.controller !== 'security' || actor.securityControl === true;
  return (
    /^\/scenes\/[a-zA-Z0-9_-]{1,64}\/run$/.test(path) &&
    (!/^\/scenes\/(?:home|away)\/run$/.test(path) || actor.securityControl === true)
  );
}
