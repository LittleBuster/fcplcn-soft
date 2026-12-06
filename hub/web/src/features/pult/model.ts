/** @file Реальные каналы домашнего пульта и правила отображения подтверждённых состояний. */
import type { ControllerView, DeviceView, HubSnapshot } from '../../../../shared/types.js';
import type { PultTemperatureSource } from '../../../../shared/pult.js';
import type { IconName } from '../../icons';
import { deviceName, number, rows, text, type Row } from '../../model';

const controlKinds = [
  'lights',
  'sockets',
  'thermostats',
  'meteo',
  'tanks',
  'irrigation',
  'leaks',
] as const;
export const pultKinds = [...controlKinds, 'power', 'heating'] as const;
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
};
export const pultIcons: Record<PultFilter, IconName> = {
  all: 'home',
  lights: 'light',
  sockets: 'socket',
  thermostats: 'thermometer',
  meteo: 'weather',
  tanks: 'tank',
  irrigation: 'irrigation',
  leaks: 'droplet',
  power: 'electricity',
  heating: 'boiler',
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

type Monitoring = NonNullable<DeviceView['monitoring']>;
type PowerMonitoring = NonNullable<Monitoring['power']>;
type HeatingMonitoring = NonNullable<Monitoring['heating']>;

export type PultMonitoringEntry = PultTileLocation &
  (
    | { kind: 'power'; module: PowerMonitoring; line: PowerMonitoring['items'][number] }
    | { kind: 'heating'; module: HeatingMonitoring }
  );

/** Преобразует снимок в устойчивый порядок каналов, сохраняя их исходный PLC и модуль. */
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

export function pultMonitoringEntries(snapshot: HubSnapshot): PultMonitoringEntry[] {
  const entries: PultMonitoringEntry[] = [];
  for (const device of snapshot.devices) {
    const power = device.monitoring?.power;
    const heating = device.monitoring?.heating;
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
    if (heating && (heating.boilerAssigned || heating.pumpAssigned))
      entries.push({ key: `${device.id}/heating`, kind: 'heating', device, room, module: heating });
  }
  return entries;
}

/** Проверяет свежесть устройства и модуля; потеря соединения отменяет знание состояния. */
export function pultFresh(entry: PultEntry | PultMonitoringEntry, connected: boolean): boolean {
  return connected && entry.device.online && entry.device.status === 'online' && entry.module.fresh;
}

/** Читает только закреплённый датчик; потеря его связи не подменяет источник температуры. */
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
