/**
 * @file history-chart.ts
 * @brief Render Telegram history charts on the real time axis, with gaps for missing samples.
 */
import type { ConnectionFleetHistory, ConnectionHistory } from '../../shared/activity.js';
import type { HeatingHistory } from '../../shared/heating-history.js';
import type { HistoryPeriod } from '../../shared/history-routes.js';
import type { ThermostatHistory } from '../../shared/thermostat-history.js';
import { chartFontFamily } from '../chart-image.js';

type HistoryWindow = { from: string; to: string; period: HistoryPeriod };
type Reading = { at: string; value: number | null };
type Range = { from: string; to: string };
type Series = { name: string; color: string; readings: Reading[]; stepped?: boolean };
type Track = { name: string; bands: { value: boolean | null; range: Range }[]; color: string };
type Plot = { x: (at: string) => number; tick: { x: number; label: string }[] };
type Panel = { height: number; draw: (y: number) => string };

const width = 960;
const left = 202;
const right = 898;
const chartWidth = right - left;
const background = '#101a2a';
const surface = '#172536';
const text = '#e7effa';
const muted = '#aebfd5';
const grid = '#344762';
const warm = '#ffc67e';
const cool = '#87cdf7';
const green = '#8ed3ac';
const red = '#f39991';
const trackLegend = 'Цвет — активно · серо-синий — выключено · тёмный — нет данных';
const number = new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 1 });
const clock = new Intl.DateTimeFormat('ru-RU', {
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
});
const date = new Intl.DateTimeFormat('ru-RU', { day: '2-digit', month: '2-digit' });

/** @brief Format a plot label for a chat image. */
const label = (value: string, x: number, y: number, size: number, color = text, end = false) =>
  `<text x="${x}" y="${y}" font-size="${size}" fill="${color}"${end ? ' text-anchor="end"' : ''}>${value
    .replaceAll(/[\u0000-\u001f\ufffe\uffff]/gu, ' ')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')}</text>`;

/** @brief Fit a caption into the chart’s available width. */
function shorten(value: string, limit: number): string {
  const letters = Array.from(value);
  return letters.length <= limit ? value : letters.slice(0, limit - 1).join('') + '…';
}

/** @brief Map history timestamps to horizontal chart coordinates. */
function timeline(history: HistoryWindow): Plot {
  const start = Date.parse(history.from);
  const duration = Math.max(1, Date.parse(history.to) - start);
  const formatter = history.period === 'day' ? clock : date;
  const intervals = history.period === 'day' ? 6 : 7;
  return {
    x: (at) => left + Math.max(0, Math.min(1, (Date.parse(at) - start) / duration)) * chartWidth,
    tick: Array.from({ length: intervals + 1 }, (_, index) => {
      const position = index / intervals;
      return {
        x: left + position * chartWidth,
        label: formatter.format(new Date(start + position * duration)),
      };
    }),
  };
}

/** @brief Render time and value guides for a plot. */
function axis(plot: Plot, top: number, bottom: number): string {
  return plot.tick
    .map(
      ({ x, label: tick }) =>
        `<path d="M${x} ${top}V${bottom}" stroke="${grid}" stroke-dasharray="3 4"/>` +
        `<text x="${x}" y="${bottom + 25}" fill="${muted}" font-size="17" text-anchor="middle">${tick}</text>`,
    )
    .join('');
}

/** @brief Compose a single chart panel. */
function card(y: number, height: number, title: string): string {
  return `<rect x="39" y="${y}" width="882" height="${height}" rx="14" fill="${surface}"/>${label(title, 60, y + 34, 24)}`;
}

/** @brief Wrap the graph panels in a complete SVG image. */
function document(
  history: HistoryWindow,
  title: string,
  subtitle: string,
  panels: Panel[],
): string {
  let y = 124;
  const content = panels.map((panel) => {
    const body = panel.draw(y);
    y += panel.height + 16;
    return body;
  });
  const height = y + 23;
  const time = (at: string) => `${date.format(new Date(at))} ${clock.format(new Date(at))}`;
  return [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" font-family="${chartFontFamily}">`,
    `<rect width="${width}" height="${height}" fill="${background}"/>`,
    label(history.period === 'day' ? '24 ЧАСА' : '7 ДНЕЙ', 918, 46, 19, cool, true),
    label(shorten(title, 34), 42, 57, 34),
    label(shorten(subtitle, 62), 42, 94, 21, muted),
    ...content,
    label(`${time(history.from)} — ${time(history.to)}`, 42, height - 19, 17, muted),
    '</svg>',
  ].join('');
}

/** @brief Draw measured temperature series. */
function temperatures(title: string, plot: Plot, all: Series[]): Panel | null {
  const series = all.filter(({ readings }) => readings.some(({ value }) => value !== null));
  if (!series.length) return null;
  let min = Infinity;
  let max = -Infinity;
  for (const { readings } of series)
    for (const { value } of readings) {
      if (value === null) continue;
      min = Math.min(min, value);
      max = Math.max(max, value);
    }
  const margin = Math.max((max - min) * 0.1, 0.25);
  const low = min - margin;
  const high = max + margin;
  return {
    height: 245,
    draw(y) {
      const top = y + 84;
      const bottom = y + 199;
      const yAt = (value: number) => bottom - ((value - low) / (high - low)) * (bottom - top);
      const elements = [card(y, 245, title), axis(plot, top, bottom)];
      for (const value of [low, (high + low) / 2, high]) {
        const py = yAt(value);
        elements.push(`<path d="M${left} ${py}H${right}" stroke="${grid}"/>`);
        elements.push(label(`${number.format(value)} °C`, left - 11, py + 5, 17, muted, true));
      }
      for (const [index, { name, color, readings, stepped }] of series.entries()) {
        elements.push(label(name, left + index * 202, y + 67, 19, color));
        let next = 'M';
        const path: string[] = [];
        const marks: string[] = [];
        for (const { at, value } of readings) {
          if (value === null) {
            next = 'M';
            continue;
          }
          const x = plot.x(at).toFixed(1);
          const py = yAt(value).toFixed(1);
          path.push(`${next}${x} ${py}`);
          if (next === 'M') marks.push(`<circle cx="${x}" cy="${py}" r="2.5" fill="${color}"/>`);
          next = 'L';
        }
        elements.push(
          `<path d="${path.join(' ')}" fill="none" stroke="${color}" stroke-width="2.4"${stepped ? ' stroke-dasharray="6 4"' : ''}/>`,
          ...marks,
        );
      }
      return elements.join('');
    },
  };
}

/** @brief Draw confirmed equipment state intervals. */
function stateTracks(title: string, plot: Plot, tracks: Track[], description: string): Panel {
  const height = 100 + tracks.length * 36;
  return {
    height,
    draw(y) {
      const top = y + 62;
      const bottom = y + height - 38;
      const lines = tracks.map(({ name, color, bands }, index) => {
        const py = top + index * 36;
        const rects = bands.flatMap(({ range, value }) => {
          if (value === null) return [];
          const x = plot.x(range.from);
          return `<rect x="${x}" y="${py}" width="${Math.max(1.3, plot.x(range.to) - x)}" height="15" fill="${value ? color : '#537081'}"/>`;
        });
        return [
          label(shorten(name, 19), left - 11, py + 13, 17, text, true),
          `<rect x="${left}" y="${py}" width="${chartWidth}" height="15" fill="${grid}"/>`,
          ...rects,
        ].join('');
      });
      return (
        card(y, height, title) +
        label(description, right, y + 34, 16, muted, true) +
        axis(plot, top, bottom) +
        lines.join('')
      );
    },
  };
}

/** @brief Build a thermostat chart image for Telegram. */
export function thermostatChartSvg(history: ThermostatHistory): string | null {
  const plot = timeline(history);
  const setpoint: Reading[] = history.intervals.flatMap(({ from, to, setpointC }, index) => {
    if (history.intervals[index + 1]?.from === to)
      return [
        { at: from, value: setpointC },
        { at: to, value: setpointC },
      ];
    return [
      { at: from, value: setpointC },
      { at: to, value: setpointC },
      { at: to, value: null },
    ];
  });
  const temperature = temperatures('Температура и уставка', plot, [
    {
      name: 'Фактическая',
      color: warm,
      readings: history.points.map(({ at, temperatureC: value }) => ({ at, value })),
    },
    { name: 'Уставка', color: cool, readings: setpoint, stepped: true },
  ]);
  const relay = history.intervals.map(({ from, to, relayOn: value }) => ({
    range: { from, to },
    value,
  }));
  const panels = temperature ? [temperature] : [];
  if (relay.some(({ value }) => value !== null))
    panels.push(
      stateTracks('Работа реле', plot, [{ name: 'Реле', bands: relay, color: green }], trackLegend),
    );
  return panels.length
    ? document(history, history.thermostatName, `Термостат · ${history.deviceName}`, panels)
    : null;
}

/** @brief Build a heating chart image for Telegram. */
export function heatingChartSvg(history: HeatingHistory): string | null {
  const plot = timeline(history);
  const pipe = (
    title: string,
    supplyKey: 'boilerSupplyC' | 'pumpSupplyC',
    returnKey: 'boilerReturnC' | 'pumpReturnC',
  ) =>
    temperatures(title, plot, [
      {
        name: 'Подача',
        color: warm,
        readings: history.points.map((point) => ({ at: point.at, value: point[supplyKey] })),
      },
      {
        name: 'Обратка',
        color: cool,
        readings: history.points.map((point) => ({ at: point.at, value: point[returnKey] })),
      },
    ]);
  const difference = temperatures('Разница подачи и обратки', plot, [
    {
      name: 'Котёл',
      color: warm,
      readings: history.points.map(({ at, boilerSupplyC, boilerReturnC }) => ({
        at,
        value:
          boilerSupplyC !== null && boilerReturnC !== null ? boilerSupplyC - boilerReturnC : null,
      })),
    },
    {
      name: 'Контур пола',
      color: cool,
      readings: history.points.map(({ at, pumpSupplyC, pumpReturnC }) => ({
        at,
        value: pumpSupplyC !== null && pumpReturnC !== null ? pumpSupplyC - pumpReturnC : null,
      })),
    },
  ]);
  const bounds = history.points.map(({ at, floor }) => {
    const values = floor.flatMap(({ temperatureC }) =>
      temperatureC === null ? [] : [temperatureC],
    );
    return {
      at,
      min: values.length ? Math.min(...values) : null,
      max: values.length ? Math.max(...values) : null,
    };
  });
  const floor = temperatures('Тёплый пол · все контуры', plot, [
    { name: 'Минимум', color: cool, readings: bounds.map(({ at, min: value }) => ({ at, value })) },
    {
      name: 'Максимум',
      color: warm,
      readings: bounds.map(({ at, max: value }) => ({ at, value })),
    },
  ]);
  const panels = [
    pipe('Котёл', 'boilerSupplyC', 'boilerReturnC'),
    pipe('Контур тёплого пола', 'pumpSupplyC', 'pumpReturnC'),
    difference,
    floor,
  ].filter((panel) => panel !== null);
  const tracks = [
    { key: 'boilerOn', name: 'Котёл', color: green },
    { key: 'pumpOn', name: 'Насос пола', color: cool },
    { key: 'alarmOn', name: 'Тревога', color: red },
  ] as const;
  const work = tracks
    .map(({ key, name, color }) => ({
      name,
      color,
      bands: history.intervals.map((interval) => ({ range: interval, value: interval[key] })),
    }))
    .filter(({ bands }) => bands.some(({ value }) => value !== null));
  if (work.length) panels.push(stateTracks('Работа оборудования', plot, work, trackLegend));
  return panels.length ? document(history, 'Отопление', history.deviceName, panels) : null;
}

/** @brief Build a device connection chart image for Telegram. */
export function connectionChartSvg(
  history: ConnectionHistory | ConnectionFleetHistory,
  deviceName?: string,
): string | null {
  const plot = timeline(history);
  const devices = 'devices' in history ? history.devices : undefined;
  if (devices?.length === 0) return null;
  const groups: { name: string; ids?: ReadonlySet<string> }[] = devices
    ? devices.slice(0, 32).map(({ id, name }) => ({ name, ids: new Set([id]) }))
    : [{ name: deviceName ?? 'ПЛК', ids: undefined }];
  if (devices && devices.length > 32)
    groups.push({
      name: `Ещё ${devices.length - 32} ПЛК`,
      ids: new Set(devices.slice(32).map(({ id }) => id)),
    });
  const tracks = groups.map(({ name, ids }) => ({
    name,
    color: red,
    bands: [
      { range: history, value: false },
      ...history.outages
        .filter(({ deviceId }) => !ids || ids.has(deviceId))
        .map(({ offlineAt, onlineAt }) => ({
          range: { from: offlineAt, to: onlineAt ?? history.to },
          value: true,
        })),
    ],
  }));
  return document(history, 'Связь с ПЛК', deviceName ?? 'Все контроллеры', [
    stateTracks(
      'Перерывы связи',
      plot,
      tracks,
      'Красный — отключение · фон — без записей об обрывах',
    ),
  ]);
}
