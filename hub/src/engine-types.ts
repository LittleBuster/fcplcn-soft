/**
 * @file engine-types.ts
 * @brief In-process hub engine contract and runtime options.
 */
import type { ActivityContext, DeviceOutage } from '../shared/activity.js';
import type { DeviceIllustrationId } from '../shared/device-art.js';
import type { HeatingMonitorState } from '../shared/monitoring.js';
import type { DiscoveredPlc } from '../shared/plc-discovery.js';
import type { DemoPreset } from './protocol/demo-presets.js';
import type {
  SecurityCommandFence,
  SecurityLeaseInput,
  SecurityTouchEvent,
} from '../shared/security-sync.js';
import type {
  CommandView,
  ControllerView,
  DeviceLabel,
  DeviceView,
  ManagementReply,
  Product,
  SwitchCommandTarget,
  WritableControllerKind,
} from '../shared/types.js';

export interface PowerAlarmStatus {
  bootId: string;
  uptimeMs: number;
  enabled: boolean;
  items: {
    id: string;
    name: string;
    notify: boolean;
    inputIds: string[];
    phasePresent: (boolean | null)[];
    phaseAlarms: (boolean | null)[];
  }[];
}

export interface BoilerProtectionReport {
  targetC: number;
  thresholdC: number;
  recovered: boolean;
  restartEnabled: boolean;
  restartOutcome: 'idle' | 'pulsing' | 'relay-cycle-confirmed' | 'interrupted' | 'unconfirmed';
}

export interface HeatingAlarmStatus {
  bootId: string;
  uptimeMs: number;
  alarm: boolean;
  notify: boolean;
  monitoring?: HeatingMonitorState;
  protection?: BoilerProtectionReport;
}

export interface EngineSnapshot {
  broker: { connected: boolean; error: string | null };
  devices: DeviceView[];
  commands: CommandView[];
  outages?: DeviceOutage[];
  /** null means the persisted roster is unavailable, an empty array means everyone reported. */
  unconfirmedLeakPlcs?: string[] | null;
}

/** @brief Bound publication to the original request's monotonic clock and connection lifetime. */
export interface CommandGuard {
  deadline?: number;
  signal?: AbortSignal;
}

/** Hub-local evidence from the queue, separate from the PLC's MQTT reply. */
export interface ServiceReply extends ManagementReply {
  connectionGeneration?: number;
}

export interface HubEngine {
  start(): Promise<void>;
  stop(): Promise<void>;
  snapshot(): EngineSnapshot;
  command(
    deviceId: string,
    controller: WritableControllerKind,
    itemId: string,
    value: boolean,
    timeoutMs?: number,
    fence?: SecurityCommandFence,
    target?: SwitchCommandTarget,
    guard?: CommandGuard,
  ): Promise<CommandView>;
  sendSecurityLease?(deviceId: string, input: SecurityLeaseInput): Promise<SecurityCommandFence>;
  onSecurityTouch?(handler: (event: SecurityTouchEvent) => void): () => void;
  demoSecurityTouch?(deviceId: string, keyId?: string): Promise<{ status: number; data: unknown }>;
  demoButtonPress?(deviceId: string, inputId: string): Promise<{ status: number; data: unknown }>;
  discoverDemoDevices?(): DiscoveredPlc[];
  enrollDemoDevice?(deviceId?: string): string;
  forgetDevice?(deviceId: string): Promise<void>;
  isDeviceForgotten?(deviceId: string): boolean;
  permitDevice?(deviceId: string): void;
  clearRetainedDevice?(deviceId: string): Promise<void>;
  pendingDeviceCleanups?(): string[];
  completeDeviceCleanup?(deviceId: string): void;
  rename(deviceId: string, name: string, room: string, illustrationId?: DeviceIllustrationId): void;
  service?(
    deviceId: string,
    method: 'GET' | 'POST',
    path: string,
    body?: Record<string, unknown>,
    signal?: AbortSignal,
    timeoutMs?: number,
    admit?: (snapshot: EngineSnapshot) => void,
  ): Promise<ServiceReply>;
}

export interface EngineOptions {
  product: Product;
  mode: 'demo' | 'mqtt';
  brokerUrl: string;
  username?: string;
  password?: string;
  clientId: string;
  staleAfterMs: number;
  commandTimeoutMs: number;
  labels: Record<string, DeviceLabel>;
  onLabelsChanged(labels: Record<string, DeviceLabel>): void;
  onMeteo?(deviceId: string, data: Record<string, unknown>, receivedAt: string): void;
  onOutput?(deviceId: string, generation: number, report: ControllerView): void;
  onThermostats?(
    device: Pick<
      DeviceView,
      'id' | 'name' | 'online' | 'controllers' | 'bootId' | 'connectionGeneration'
    >,
  ): void;
  onLeaks?(deviceId: string, deviceName: string, data: Record<string, unknown>): void;
  /** Current live security status, including all-clear observations. */
  onSecurityAlarm?(deviceId: string, deviceName: string, data: Record<string, unknown>): void;
  onHeatingAlarm?(deviceId: string, deviceName: string, data: HeatingAlarmStatus): void;
  onHeating?(
    device: Pick<
      DeviceView,
      'id' | 'name' | 'online' | 'bootId' | 'connectionGeneration' | 'monitoring'
    > & { heatingReceivedAt?: string },
    protectionAlarm: boolean,
  ): void;
  onPowerAlarm?(
    deviceId: string,
    deviceName: string,
    data: PowerAlarmStatus,
    receivedAt: string,
    connectionGeneration: number,
  ): void;
  activity?: EngineActivityHooks;
  demoDataDir?: string;
  demoPresets?: readonly DemoPreset[];
  deviceRegistryDataDir?: string;
  knownPlcIds?: readonly string[];
}

interface EngineActivityHooks {
  commands?: CommandView[];
  outages?: DeviceOutage[];
  context?(): ActivityContext | undefined;
  commandStarted?(command: CommandView): Promise<void>;
  commandFinished?(command: CommandView): Promise<void>;
  outageChanged?(outage: DeviceOutage): void;
}
