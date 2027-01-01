/**
 * @file model.ts
 * @brief Реальные каналы домашнего пульта и правила отображения подтверждённых состояний.
 */
import type { ControllerView, DeviceView, HubSnapshot } from '../../../../shared/types.js';
import type { PultTemperatureSource } from '../../../../shared/pult.js';
import type { IconName } from '../../icons';
import { configuredHeating, deviceName, number, rows, text, type Row } from '../../model';

const controlKinds = [
  'lights',
  'sockets',
  'thermostats',
  'meteo',
  'tanks',
  'irrigation',
  'leaks',
] as const;
export const pultKinds = [...controlKinds, 'power', 'heating', 'security'] as const;
export type PultKind = (typeof pultKinds)[number];
export type PultFilter = PultKind | 'all';

export const pultLabels: Record<PultFilter, string> = {
  all: 'Всё',
  lights: 'Свет',
  sockets: 'Розетки',
  thermostats: 'Климат',
  meteo: 'Датчики',
  tanks: 'Баки',
  irrigation: 'Полив',
  leaks: 'Протечки',
  power: 'Электричество',
  heating: 'Отопление',
  security: 'Охрана',
};
export const pultIcons: Record<PultFilter, IconName> = {
  all: 'home',
  lights: 'light',
  sockets: 'socket',
  thermostats: 'heating',
  meteo: 'weather',
  tanks: 'tank',
  irrigation: 'irrigation',
  leaks: 'droplet',
  power: 'electricity',
  heating: 'boiler',
  security: 'shield',
};

interface PultTileLocation {
  key: string;
  device: DeviceView;
  room: string;
}

export interface PultEntry extends PultTileLocation {
  kind: (typeof controlKinds)[number];
  module: ControllerView;
  item: Row;
}

export interface PultSecurityEntry extends PultTileLocation {
  kind: 'security';
  module: ControllerView;
}

type Monitoring = NonNullable<DeviceView['monitoring']>;
type PowerMonitoring = NonNullable<Monitoring['power']>;
export type HeatingMonitoring = NonNullable<Monitoring['heating']>;

export type PultMonitoringEntry = PultTileLocation &
  (
    | { kind: 'power'; module: PowerMonitoring; line: PowerMonitoring['items'][number] }
    | { kind: 'heating'; module: HeatingMonitoring }
  );

/** @brief Преобразует снимок в устойчивый порядок каналов, сохраняя их исходный PLC и модуль. */
export function pultEntries(snapshot: HubSnapshot): PultEntry[] {
  return controlKinds.flatMap((kind) =>
    snapshot.devices.flatMap((device) => {
      const module = device.controllers[kind];
      if (!module) return [];
      return rows(module.data.items)
        .filter((item) => text(item.id))
        .map((item) => ({
          key: `${device.id}/${kind}/${text(item.id)}`,
          kind,
          device,
          module,
          item,
          room: device.room || deviceName(device),
        }));
    }),
  );
}

/** @brief Собирает элементы мониторинга питания и отопления из снимков ПЛК. */
export function pultMonitoringEntries(snapshot: HubSnapshot): PultMonitoringEntry[] {
  const entries: PultMonitoringEntry[] = [];
  for (const device of snapshot.devices) {
    const power = device.monitoring?.power;
    const heating = configuredHeating(device);
    const room = device.room || deviceName(device);
    if (power)
      for (const line of power.items)
        entries.push({
          key: `${device.id}/power/${line.id}`,
          kind: 'power',
          device,
          room,
          module: power,
          line,
        });
    if (heating)
      entries.push({
        key: `${device.id}/heating/automation`,
        kind: 'heating',
        device,
        room,
        module: heating,
      });
  }
  return entries;
}

export type Equipment = PultEntry | PultMonitoringEntry | PultSecurityEntry;
export type DashboardTile = { id: string; name: string; entry: Equipment };

// Match FCPLCn Home discovery order for new channels, before any personal overrides.
const discovery = [
  'lights',
  'sockets',
  'thermostats',
  'tanks',
  'irrigation',
  'security',
  'meteo',
  'leaks',
  'power',
  'heating',
];
/** @brief Объединяет управляемые каналы и показания оборудования для сетки пульта. */
export function dashboardTiles(snapshot: HubSnapshot, controls: PultEntry[]): DashboardTile[] {
  const entries: Equipment[] = [...controls, ...pultMonitoringEntries(snapshot)];
  const ranks = new Map(snapshot.devices.map((device, i) => [device.id, i]));
  for (const device of snapshot.devices) {
    const module = device.controllers.security;
    if (module)
      entries.push({
        key: `${device.id}/security/alarm`,
        kind: 'security',
        module,
        device,
        room: device.room || deviceName(device),
      });
  }
  entries.sort(
    (a, b) =>
      ranks.get(a.device.id)! - ranks.get(b.device.id)! ||
      discovery.indexOf(a.kind) - discovery.indexOf(b.kind),
  );
  return entries.map((entry) => ({
    id: entry.key,
    name:
      entry.kind === 'heating' || entry.kind === 'security'
        ? pultLabels[entry.kind]
        : text(entry.kind === 'power' ? entry.line.name : entry.item.name, pultLabels[entry.kind]),
    entry,
  }));
}

/** @brief Проверяет свежесть устройства и модуля; потеря соединения отменяет знание состояния. */
export function pultFresh(entry: Equipment, connected: boolean): boolean {
  return connected && entry.device.online && entry.device.status === 'online' && entry.module.fresh;
}

/** @brief Читает только закреплённый датчик; потеря его связи не подменяет источник температуры. */
export function pultAirReading(
  entries: PultEntry[],
  connected: boolean,
  source: PultTemperatureSource | null | undefined,
): PultEntry | undefined {
  if (!source) return undefined;
  return entries.find(
    (entry) =>
      entry.kind === 'meteo' &&
      entry.device.id === source.deviceId &&
      text(entry.item.id) === source.itemId &&
      pultFresh(entry, connected) &&
      entry.module.data.enabled === true &&
      entry.item.available === true &&
      number(entry.item.temperatureC) !== null,
  );
}
