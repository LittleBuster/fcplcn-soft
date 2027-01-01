/**
 * @file notification.ts
 * @brief Public alarm routing data only. Keep credentials, streams and local addresses on the hub.
 */
import { cameraIdPattern } from './cameras.js';

const cameraId = new RegExp(`^${cameraIdPattern}$`);
const deviceId = /^fcplcn-[\w-]{1,96}$/;
const kinds = ['security', 'leak', 'power', 'offline', 'other'] as const;

export interface AlarmMetadata {
  kind: (typeof kinds)[number];
  deviceId?: string;
  recovered?: boolean;
  cameraId?: string;
}

/** @brief Extract allowed public alarm details. */
export function alarmMetadata(source: string, recovered: boolean, camera?: string): AlarmMetadata {
  const [device, controller] = source.split('/');
  const kind =
    controller === 'security' || controller === 'power'
      ? controller
      : controller === 'leaks'
        ? 'leak'
        : controller === 'connection'
          ? 'offline'
          : 'other';
  return {
    kind,
    ...(deviceId.test(device) && { deviceId: device }),
    ...(recovered && { recovered }),
    ...(kind === 'security' && camera && cameraId.test(camera) && { cameraId: camera }),
  };
}

/** @brief Validate alarm metadata before exposing it in a notification. */
export function isAlarmMetadata(value: unknown): value is AlarmMetadata {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const data = value as AlarmMetadata;
  return (
    Object.keys(data).every((key) => ['kind', 'deviceId', 'recovered', 'cameraId'].includes(key)) &&
    kinds.includes(data.kind) &&
    (data.recovered === undefined || typeof data.recovered === 'boolean') &&
    (data.deviceId === undefined ||
      (typeof data.deviceId === 'string' && deviceId.test(data.deviceId))) &&
    (data.cameraId === undefined ||
      (data.kind === 'security' &&
        typeof data.cameraId === 'string' &&
        cameraId.test(data.cameraId)))
  );
}
