/**
 * @file public-device.ts
 * @brief Telemetry explicitly available in LAN and cloud snapshots.
 */
import { isRecord } from './controller-items.js';
import { projectPublicMonitoring } from './monitoring.js';
import { publicFields, publicRows, publicValues } from './public-fields.js';
import { controllerKinds, type ControllerKind, type DeviceView } from './types.js';

const moduleFields = [
  'schemaVersion',
  'boardId',
  'bootId',
  'uptimeMs',
  'revision',
  'enabled',
  'commandSequence',
  'commandRevisionVersion',
  'error',
];
const securityFields = [
  'sirenRelayId',
  'readerPortId',
  'exitDelaySeconds',
  'entryDelaySeconds',
  'armed',
  'triggered',
  'pendingEntry',
  'inhibited',
  'phase',
  'remainingSeconds',
  'enrollmentRemainingSeconds',
  'readyToArm',
  'armBlockReason',
  'sirenAvailable',
  'sirenActual',
  'alarmReason',
  'alarmZoneId',
  'lastKeyName',
  'lastKeyError',
  'keyCount',
];
const itemFields = ['id', 'name', 'available', 'error'];
const relayFields = ['relayId', 'inputId', 'state', 'actual', 'inputLevel'];
const readingFields = [
  'address',
  'available',
  'error',
  'ageMs',
  'sampledAtUptimeMs',
  'temperatureC',
];
const controllerFields: Record<ControllerKind, readonly string[]> = {
  sockets: relayFields,
  lights: relayFields,
  meteo: [...readingFields, 'portId', 'sensorType', 'sensorModel', 'humidityPct'],
  thermostats: [
    ...relayFields,
    'meteoId',
    'enabled',
    'inhibited',
    'inputAvailable',
    'inputError',
    'mode',
    'setpointC',
    'hysteresisC',
    'holdReason',
    'holdRemainingSeconds',
    'usingCachedTemperature',
    'sensorName',
    'sensorAvailable',
    'temperatureC',
    'minOnSeconds',
    'minOffSeconds',
    'minimumOnSeconds',
    'minimumOffSeconds',
  ],
  security: ['inputId', 'sensorType', 'entryDelay', 'inputLevel', 'closed', 'active', 'latched'],
  tanks: [
    'pumpRelayId',
    'valveRelayId',
    'enabled',
    'fillLevel',
    'levelPct',
    'pumpActual',
    'valveActual',
  ],
  irrigation: [
    'relayId',
    'tankId',
    'tankSourceLabel',
    'startTime',
    'durationMinutes',
    'enabled',
    'actual',
    'valveActual',
    'waterAvailable',
    'remainingSeconds',
  ],
  leaks: ['relayId', 'latched', 'valveOpen', 'closeSequence'],
};

/** @brief Select public fields for one controller item. */
function projectItem(kind: ControllerKind, item: Record<string, unknown>) {
  const result = publicFields(item, [...itemFields, ...controllerFields[kind]]);
  if (kind === 'tanks') {
    if (Array.isArray(item.levelInputs)) result.levelInputs = publicValues(item.levelInputs);
    if (Array.isArray(item.levelsWet)) result.levelsWet = publicValues(item.levelsWet);
  }
  if (kind === 'irrigation' && Array.isArray(item.days)) result.days = publicValues(item.days);
  if (kind === 'leaks' && Array.isArray(item.sensors))
    result.sensors = publicRows(item.sensors, (sensor) =>
      publicFields(sensor, ['id', 'name', 'inputId', 'contact', 'wet', 'latched']),
    );
  if (kind === 'meteo' && Array.isArray(item.devices))
    result.devices = publicRows(item.devices, (entry) => publicFields(entry, readingFields));
  return result;
}

/** @brief Project controller-specific telemetry into an exportable view. */
function projectTelemetry(kind: ControllerKind, data: Record<string, unknown>) {
  const result = publicFields(data, moduleFields);
  if (!isRecord(data)) return result;
  if (Array.isArray(data.items))
    result.items = publicRows(data.items, (item) => projectItem(kind, item));
  if (isRecord(data.ports)) {
    const ports: Record<string, unknown> = {};
    for (const key of ['relays', 'inputs', 'sensors']) {
      if (Array.isArray(data.ports[key])) ports[key] = publicValues(data.ports[key]);
    }
    result.ports = ports;
  }
  if (kind === 'security') {
    Object.assign(result, publicFields(data, securityFields));
    if (isRecord(data.reader))
      result.reader = publicFields(data.reader, [
        'available',
        'present',
        'error',
        'updatedAtUptimeMs',
      ]);
    if (isRecord(data.hubSync))
      result.hubSync = publicFields(data.hubSync, [
        'version',
        'connected',
        'busy',
        'modeRevision',
        'queuedEvents',
      ]);
  }
  return result;
}

/** @brief Build the public PLC representation for the selected channel. */
export function projectPublicDevice(device: DeviceView): DeviceView {
  const controllers: DeviceView['controllers'] = {};
  if (isRecord(device.controllers)) {
    for (const kind of controllerKinds) {
      const controller = device.controllers[kind];
      if (isRecord(controller)) {
        controllers[kind] = {
          kind,
          ...publicFields(controller, ['fresh', 'receivedAt']),
          data: projectTelemetry(kind, controller.data),
        };
      }
    }
  }
  const monitoring = projectPublicMonitoring(
    device.monitoring,
    device.online === true && device.status === 'online',
  );
  return {
    ...publicFields(device, [
      'id',
      'name',
      'room',
      'illustrationId',
      'boardId',
      'firmwareVersion',
      'bootId',
      'status',
      'online',
      'connectionGeneration',
      'lastSeenAt',
      'uptimeSec',
    ]),
    controllers,
    ...(monitoring && { monitoring }),
    ...(isRecord(device.management) && {
      management: publicFields(device.management, ['version', 'supported', 'busy', 'sequence']),
    }),
  };
}
