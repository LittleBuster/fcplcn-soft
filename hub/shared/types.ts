/**
 * @file types.ts
 * @brief Shared LAN hub contracts; operative control loops remain on each PLC.
 */
import type { DeviceIllustrationId } from './device-art.js';
import type { PultSettingsView } from './pult.js';
import type { ActivityActor, DeviceOutage } from './activity.js';
import type { DeviceMonitoringView } from './monitoring.js';
import type { SceneAppearance } from './scene-appearance.js';
export type {
  SecurityCommandFence,
  SecurityLeaseInput,
  SecurityTouchEvent,
} from './security-sync.js';
export const controllerKinds = [
  'sockets',
  'lights',
  'meteo',
  'thermostats',
  'security',
  'tanks',
  'irrigation',
  'leaks',
] as const;
export type ControllerKind = (typeof controllerKinds)[number];
export type WritableControllerKind = Exclude<ControllerKind, 'meteo' | 'leaks'>;

export interface Product {
  name: string;
  fullName: string;
  id: string;
}

export interface DeviceLabel {
  name: string;
  room: string;
  /** Hub-owned card appearance; omitted by legacy files and clients. */
  illustrationId?: DeviceIllustrationId;
}

export interface ControllerView {
  kind: ControllerKind;
  fresh: boolean;
  receivedAt: string;
  data: Record<string, unknown>;
}

/** Controller binding recorded by the caller when a target is selected. */
export interface SwitchCommandTarget {
  bootId: string;
  baseRevision: number;
  /** Manual security commands also bind the lease to the observed connection. */
  connectionGeneration?: number;
}

export interface DeviceView extends DeviceLabel {
  id: string;
  boardId: string;
  firmwareVersion: string;
  bootId: string | null;
  status: 'online' | 'offline' | 'stale' | 'unknown';
  online: boolean;
  /** Monotonic live-connection identity, including short offline intervals between UI/coordinator polls. */
  connectionGeneration?: number;
  lastSeenAt: string | null;
  uptimeSec: number | null;
  controllers: Partial<Record<ControllerKind, ControllerView>>;
  monitoring?: DeviceMonitoringView;
  management?: { version: number; supported: boolean; busy: boolean; sequence: number };
}

/** Private correlated service request; never retained, logged or placed in telemetry history. */
export interface ManagementRequest {
  schemaVersion: 1;
  requestId: string;
  bootId: string;
  sequence: number;
  expiresAtUptimeMs: number;
  method: 'GET' | 'POST';
  path: string;
  body?: Record<string, unknown>;
}
export interface ManagementReply {
  schemaVersion: 1;
  requestId: string;
  bootId: string;
  sequence: number;
  status: number;
  data: Record<string, unknown> | unknown[];
}

export interface CommandView {
  id: string;
  deviceId: string;
  deviceName?: string;
  actor?: ActivityActor;
  sceneRunId?: string;
  controller: WritableControllerKind;
  itemId: string;
  value: boolean;
  sequence: number;
  status: 'pending' | 'applied' | 'rejected' | 'unknown';
  createdAt: string;
  completedAt: string | null;
  error: string | null;
}

export interface HubSnapshot {
  broker: { connected: boolean; error: string | null };
  devices: DeviceView[];
  commands: CommandView[];
  outages?: DeviceOutage[];
  product: Product;
  mode: 'demo' | 'mqtt';
  now: string;
  scenes: ScenesSnapshot;
  houseSecurity?: HouseSecurityView;
  pult?: PultSettingsView;
  /** Present in cloud portal snapshots, including cached snapshots of an offline hub. */
  cloud?: { online: boolean; lastSeenAt: string | null };
  /** The uplink omitted part of the snapshot to stay within the packet size limit. */
  cloudTruncated?: boolean;
}

export interface HouseSecurityDeviceView {
  deviceId: string;
  name: string;
  online: boolean;
  configured: boolean;
  enabled: boolean;
  actualArmed: boolean | null;
  phase?: string | null;
  remainingSeconds?: number | null;
  status:
    'confirmed' | 'pending' | 'offline' | 'skipped' | 'not-configured' | 'unknown' | 'rejected';
  error: string | null;
}
export interface HouseSecurityView {
  desiredArmed: boolean | null;
  revision: number;
  busy: boolean;
  error: string | null;
  devices: HouseSecurityDeviceView[];
  lastEvent: {
    eventId: string;
    deviceId: string;
    keyName: string;
    at: string;
    value: boolean;
  } | null;
}

export const sceneIds = ['home', 'away', 'prepare'] as const;
export type BuiltinSceneId = (typeof sceneIds)[number];
export type SceneId = string;
export const sceneControllerKinds = [
  'sockets',
  'lights',
  'thermostats',
  'security',
  'tanks',
  'irrigation',
  'leaks',
  'heating',
] as const;
export type SceneControllerKind = (typeof sceneControllerKinds)[number];
export interface SceneAction {
  id: string;
  deviceId: string;
  controller: SceneControllerKind;
  itemId: string;
  value: boolean;
}
export interface SceneDefinition {
  id: SceneId;
  name: string;
  description: string;
  revision: number;
  actions: SceneAction[];
  builtin?: boolean;
  schedule?: SceneSchedule | null;
  appearance?: SceneAppearance;
}
export interface SceneSchedule {
  /** A weekly schedule is configured. Older manual scenes can carry an inactive schedule draft. */
  enabled: boolean;
  /** Temporarily suspend an existing weekly schedule, preserving its days and time. */
  paused?: boolean;
  /** ISO weekdays: Monday=1 through Sunday=7. */
  days: number[];
  time: string;
  timeZone: string;
}
export interface SceneActionResult {
  id: string;
  deviceId: string;
  deviceName: string;
  controller: SceneControllerKind;
  itemId: string;
  itemName: string;
  value: boolean;
  source: 'security' | 'configured' | 'water';
  status: 'pending' | 'applied' | 'rejected' | 'unknown' | 'unavailable' | 'skipped';
  error: string | null;
  commandId?: string;
}
export interface SceneRun {
  id: string;
  sceneId: SceneId;
  name: string;
  actor?: ActivityActor;
  status: 'running' | 'completed' | 'partial' | 'failed' | 'empty' | 'interrupted';
  startedAt: string;
  completedAt: string | null;
  results: SceneActionResult[];
  error?: string | null;
  trigger?: 'manual' | 'schedule';
}
export interface ScenesSnapshot {
  /** Supports an optional baseRevision on a manual scene run. */
  runRevisionVersion?: 1;
  definitions: SceneDefinition[];
  activeRun: SceneRun | null;
  runs: SceneRun[];
  storageError?: string | null;
  scheduler?: {
    running: boolean;
    error: string | null;
    events: ScheduleEvent[];
  };
}
export interface ScheduleEvent {
  sceneId: string;
  name: string;
  dueAt: string;
  status: 'started' | 'skipped' | 'error';
  reason: string | null;
}

export interface SessionView {
  maintenance?: boolean;
  authenticated: boolean;
  requiresLogin: boolean;
  product: Product;
  mode: 'demo' | 'mqtt';
}
