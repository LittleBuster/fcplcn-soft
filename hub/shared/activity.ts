/** @file Hub activity identities and controller connection intervals. */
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
