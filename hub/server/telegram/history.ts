/**
 * @file history.ts
 * @brief Reuse the Hub history service for Telegram chart attachments.
 */
import type { ConnectionFleetHistory, ConnectionHistory } from '../../shared/activity.js';
import type { HeatingHistory } from '../../shared/heating-history.js';
import type { HistoryPeriod } from '../../shared/history-routes.js';
import type { ThermostatHistory } from '../../shared/thermostat-history.js';
import type { EngineSnapshot } from '../../src/engine-types.js';
import { renderChartImage } from '../chart-image.js';
import type { HubControl } from '../control.js';
import type { TelegramPhoto } from './client.js';
import { connectionChartSvg, heatingChartSvg, thermostatChartSvg } from './history-chart.js';

export type TelegramHistoryRoute =
  | { kind: 'thermostats'; deviceId: string; itemId: string }
  | { kind: 'heating'; deviceId: string }
  | { kind: 'connection'; deviceId: string | null };

/** @brief Render the selected history query as a bot chart attachment. */
export function createTelegramHistoryChart(
  readHistory: HubControl['readHistory'],
  snapshot: () => EngineSnapshot,
) {
  return async (
    route: TelegramHistoryRoute,
    period: HistoryPeriod,
  ): Promise<TelegramPhoto | null> => {
    const result = await readHistory(route, period);
    if (result.status === 404) return null;
    if (result.status !== 200) throw new Error('История временно недоступна');

    let svg: string | null;
    let title: string;
    switch (route.kind) {
      case 'thermostats': {
        const history = result.data as ThermostatHistory;
        svg = thermostatChartSvg(history);
        title = `${history.thermostatName} · ${history.deviceName}`;
        break;
      }
      case 'heating': {
        const history = result.data as HeatingHistory;
        svg = heatingChartSvg(history);
        title = `Отопление · ${history.deviceName}`;
        break;
      }
      case 'connection': {
        const history = result.data as ConnectionHistory | ConnectionFleetHistory;
        const id = route.deviceId;
        const name =
          id === null
            ? undefined
            : snapshot().devices.find((device) => device.id === id)?.name ||
              history.outages[0]?.deviceName ||
              id;
        svg = connectionChartSvg(history, name);
        title = `Связь · ${name ?? 'все ПЛК'}`;
        break;
      }
    }
    if (!svg) return null;
    return {
      photo: await renderChartImage(svg),
      caption: `📈 ${title} · ${period === 'day' ? '24 часа' : '7 дней'}`,
    };
  };
}
