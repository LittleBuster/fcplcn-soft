/**
 * @file meteo-query.ts
 * @brief Resolve meteo charts from the current inventory or the retained sensor history.
 */
import { itemName, rows } from '../shared/controller-items.js';
import type { MeteoHistory, MeteoHistoryPeriod } from '../shared/meteo-history.js';
import type { DeviceView } from '../shared/types.js';
import type { MeteoHistoryBackend } from './meteo-history.js';

export type ReadMeteoHistory = (
  deviceId: string,
  sensorId: string,
  period: MeteoHistoryPeriod,
) => Promise<MeteoHistory>;

/** @brief Build a query handler for the selected PLC and sensor. */
export function createMeteoHistoryQuery(
  history: Pick<MeteoHistoryBackend, 'read' | 'readSensorName'>,
  findDevice: (deviceId: string) => DeviceView | undefined,
  savedDeviceName: (deviceId: string) => string | undefined,
): ReadMeteoHistory {
  return async (deviceId, sensorId, period) => {
    const device = findDevice(deviceId);
    const sensor = rows(device?.controllers.meteo?.data.items).find(({ id }) => id === sensorId);
    const deviceName = device?.name || savedDeviceName(deviceId) || deviceId;
    try {
      const sensorName = sensor
        ? itemName(sensor)
        : await history.readSensorName(deviceId, sensorId);
      if (sensorName !== null) {
        return {
          deviceName,
          sensorName,
          period,
          points: await history.read(deviceId, sensorId, period),
        };
      }
    } catch {
      throw Object.assign(new Error('История метеодатчиков недоступна'), { statusCode: 503 });
    }
    throw Object.assign(new Error('Метеодатчик не найден'), { statusCode: 404 });
  };
}
