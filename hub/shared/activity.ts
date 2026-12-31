/**
 * @file activity.ts
 * @brief Hub activity identities and controller connection intervals.
 */
import type { CommandView } from './types.js';

export interface ActivityActor {
  source: 'web' | 'cloud' | 'telegram' | 'schedule' | 'key' | 'system';
  name: string;
  id?: string;
}

export interface ActivityContext {
  actor: ActivityActor;
  sceneRunId?: string;
}

export interface DeviceOutage {
  id: string;
  deviceId: string;
  deviceName: string;
  offlineAt: string;
  onlineAt: string | null;
  reason: 'availability' | 'timeout';
}

/** Match the database window without closing a PLC outage that is still in progress. */
export function pruneActivity(commands: CommandView[], outages: DeviceOutage[], cutoff: string) {
  for (let i = commands.length - 1; i >= 0; --i) {
    if (commands[i].createdAt <= cutoff) commands.splice(i, 1);
  }
  for (let i = outages.length - 1; i >= 0; --i) {
    const { onlineAt } = outages[i];
    if (onlineAt !== null && onlineAt <= cutoff) outages.splice(i, 1);
  }
}

export type ConnectionHistoryPeriod = 'day' | 'week';

export interface ConnectionHistory {
  period: ConnectionHistoryPeriod;
  from: string;
  to: string;
  outages: DeviceOutage[];
}

export interface ConnectionFleetHistory extends ConnectionHistory {
  devices: { id: string; name: string; online: boolean | null }[];
}
