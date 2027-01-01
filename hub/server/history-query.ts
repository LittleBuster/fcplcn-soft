/**
 * @file history-query.ts
 * @brief Read graph data from the same local archives for LAN and cloud clients.
 */
import type { HistoryPeriod, HistoryRoute } from '../shared/history-routes.js';
import type { HeatingHistory } from '../shared/heating-history.js';
import type { ThermostatHistory } from '../shared/thermostat-history.js';
import type { HubEngine } from '../src/engine-types.js';
import {
  connectionFleetHistory,
  connectionHistory,
  connectionHistoryRange,
  type ReadConnectionOutages,
} from './connection-history.js';
import type { DispatchResult } from './control.js';
import type { ReadMeteoHistory } from './meteo-query.js';

export interface HistoryReaders {
  runtimeHistory?: import('./runtime-history.js').RuntimeHistoryStore['query'];
  powerHistory?: import('./power-history.js').PowerHistoryStore['query'];
  meteoHistory?: ReadMeteoHistory;
  thermostatHistory?: (
    deviceId: string,
    thermostatId: string,
    period: HistoryPeriod,
  ) => Promise<ThermostatHistory | null>;
  heatingHistory?: (deviceId: string, period: HistoryPeriod) => Promise<HeatingHistory | null>;
  connectionOutages?: ReadConnectionOutages;
}

const messages = {
  runtime: {
    missing: 'Нет данных о наработке оборудования',
    unavailable: 'История наработки оборудования недоступна',
  },
  power: {
    missing: 'Линия электропитания не найдена',
    unavailable: 'История электропитания недоступна',
  },
  meteo: {
    missing: 'Метеодатчик не найден',
    unavailable: 'История метеодатчиков недоступна',
  },
  thermostats: {
    missing: 'Термостат не найден',
    unavailable: 'История термостата недоступна',
  },
  heating: {
    missing: 'Отопление для этого PLC не найдено',
    unavailable: 'История отопления недоступна',
  },
  connection: {
    missing: 'PLC не найден',
    unavailable: 'История связи с PLC недоступна',
  },
};

type HistoryEngine = Pick<HubEngine, 'snapshot' | 'isDeviceForgotten'>;

/** @brief Read device or fleet connection history for the selected period. */
async function readConnection(
  engine: HistoryEngine,
  readOutages: ReadConnectionOutages | undefined,
  deviceId: string | null,
  period: HistoryPeriod,
) {
  const range = connectionHistoryRange(period);
  const stored = (await readOutages?.(deviceId, range.from, range.to)) ?? [];
  const visible = (id: string) => !engine.isDeviceForgotten?.(id);
  const snapshot = engine.snapshot();
  const devices = snapshot.devices.filter(({ id }) => visible(id));
  const current = (snapshot.outages ?? []).filter((entry) => visible(entry.deviceId));
  const history = connectionHistory(deviceId, range, [
    ...stored.filter((entry) => visible(entry.deviceId)),
    ...current,
  ]);
  if (deviceId === null) return connectionFleetHistory(history, devices);
  if (
    !history.outages.length &&
    !devices.some(({ id }) => id === deviceId) &&
    !current.some((entry) => entry.deviceId === deviceId)
  )
    return null;
  return history;
}

/** @brief Route graph queries to the appropriate local history reader. */
export async function readHubHistory(
  engine: HistoryEngine,
  readers: HistoryReaders,
  route: HistoryRoute,
  period: HistoryPeriod,
): Promise<DispatchResult> {
  const { missing, unavailable } = messages[route.kind];
  const { deviceId } = route;
  const forgotten = () => deviceId !== null && engine.isDeviceForgotten?.(deviceId);
  if (forgotten()) return { status: 404, data: { error: missing } };
  try {
    let data: unknown;
    switch (route.kind) {
      case 'runtime':
        data = await readers.runtimeHistory?.(route.deviceId, period);
        break;
      case 'power':
        data = await readers.powerHistory?.(route.deviceId, route.itemId, period);
        break;
      case 'meteo':
        data = await readers.meteoHistory?.(route.deviceId, route.itemId, period);
        break;
      case 'thermostats':
        data = await readers.thermostatHistory?.(route.deviceId, route.itemId, period);
        break;
      case 'heating':
        data = await readers.heatingHistory?.(route.deviceId, period);
        break;
      case 'connection':
        data = await readConnection(engine, readers.connectionOutages, route.deviceId, period);
        break;
    }
    // Awaiting a store read must not let an earlier copy escape after a controller was removed.
    if (forgotten() || data === null) return { status: 404, data: { error: missing } };
    if (data === undefined) return { status: 503, data: { error: unavailable } };
    return { status: 200, data };
  } catch (error) {
    if (forgotten()) return { status: 404, data: { error: missing } };
    // The meteo query already distinguishes an unknown sensor from storage failure.
    if (route.kind === 'meteo') throw error;
    return { status: 503, data: { error: unavailable } };
  }
}
