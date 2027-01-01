/**
 * @file meteo.ts
 * @brief Convert a meteo history response to a Telegram chart attachment.
 */
import { renderMeteoChart } from '../meteo-chart.js';
import type { ReadMeteoHistory } from '../meteo-query.js';

/** @brief Prepare a weather graph attachment for the selected sensor. */
export function createTelegramMeteoChart(readHistory: ReadMeteoHistory) {
  return async (...args: Parameters<ReadMeteoHistory>) => {
    const data = await readHistory(...args);
    if (!data.points.some((point) => point.temperatureC !== null || point.humidityPct !== null))
      return null;

    const period = data.period === 'day' ? '24 часа' : '7 дней';
    return {
      photo: await renderMeteoChart(data),
      caption: `📈 ${data.sensorName} · ${period}\nПочасовые средние · ${data.deviceName}`,
    };
  };
}
