/**
 * @file insights.mts
 * @brief Cross-home overview, historical plots and report controls.
 */
import type {
  Chart,
  History,
  State,
  Channel,
  Home,
  Dashboard,
  Notify,
  TemperatureReading,
} from '../model.js';
import { icon } from './icons.mjs';
import { homeTemperature } from './temperature.mjs';
import { securitySummary } from './security.mjs';
import { esc, fmt, illustrationPath, homePicker, empty } from './views.mjs';
import { duration, meanings, records, report } from './reports.mjs';

/** @brief Read multiple sources while the active report remains current. */
async function collect<T, R>(
  sources: T[],
  current: () => boolean,
  read: (source: T) => Promise<R>,
  onReady: (source: T, result: R | null, error?: unknown) => void,
) {
  let index = 0;
  async function worker() {
    while (index < sources.length && current()) {
      const source = sources[index++];
      try {
        const value = await read(source);
        if (current()) onReady(source, value);
      } catch (cause) {
        const error = cause as Error & { code?: string };
        if (error.code === 'SESSION_EXPIRED') throw error;
        if (current()) onReady(source, null, error);
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(3, sources.length) }, worker));
}

/** @brief Collect snapshots for all homes visible to this account. */
export async function loadOverview(s: State, current: () => boolean, render: () => void) {
  const entries = new Map();
  const first = !s.objects;
  if (first) s.objects = entries;
  await collect(
    s.homes,
    current,
    (home: Home) => s.api.snapshot(home.id),
    (home: Home, value: unknown) => {
      entries.set(home.id, value);
      if (first) render();
    },
  );
  return entries;
}
const row = (symbol: string, name: string, value: unknown, tone = '') =>
  `<span class="object-row">${icon(symbol, 18)}${name}<strong class="${tone}">${esc(value)}</strong></span>`;
/** @brief Render the overview card for one home. */
function objectCard(home: Home, data: Dashboard | null | undefined) {
  const available = data?.online;
  const list = (k: string) => (available ? data.devices.filter((d) => d.controller === k) : []);
  const { inside, name, primary, secondary } = homeTemperature(data, true);
  const temperature = ({
    name = 'Температура',
    label = name,
    deviceName,
    sensor,
  }: TemperatureReading) => {
    const title = deviceName ? deviceName + ' · ' + name : name;
    return row(
      'thermo',
      `<span class="object-temperature" title="${esc(title)}">${esc(label)}</span>`,
      sensor ? fmt(sensor.temperatureC) + ' °C' : '—',
    );
  };
  const security = available ? securitySummary(data) : null,
    power = list('power'),
    leaks = list('leaks');
  const wet = leaks.some((d) => d.value === true),
    cut = power.some((d) => d.value === false);
  function all(devices: Channel[], value: unknown) {
    return devices.length && devices.every((d) => d.online && d.value === value);
  }
  const state =
    data === undefined
      ? 'Проверка…'
      : available
        ? 'На связи'
        : data === null
          ? 'Нет данных'
          : 'Нет связи';
  const plcs = available
    ? data.plcs.filter((p) => p.online).length + ' / ' + data.plcs.length
    : '—';
  return `<button data-object="${esc(home.id)}" class="object-card panel">
    <span class="object-image${available ? '' : ' offline'}"><img src="${illustrationPath(home.illustration)}" alt="">
    <span class="object-state ${available ? 'mint' : data === undefined ? '' : 'red'}">${icon('wifi', 16)}${state}</span></span>
    <span class="object-title"><strong>${esc(home.name)}</strong>${icon('arrow')}</span>
    ${name || !secondary?.source ? temperature(primary ?? { name, sensor: inside }) : ''}
    ${secondary?.source ? temperature(secondary) : ''}
    ${row('shield', 'Охрана', security?.compact || security?.label || '—', security?.tone === 'red' ? 'red' : '')}
    ${row('power', 'Питание', cut ? 'Нет фазы' : all(power, true) ? 'В норме' : '—', cut ? 'red' : all(power, true) ? 'mint' : '')}
    ${row('drop', 'Протечки', wet ? 'Протечка' : all(leaks, false) ? 'Сухо' : '—', wet ? 'red' : all(leaks, false) ? 'mint' : '')}
    ${row('controllers', 'ПЛК на связи', plcs, available && data.plcs.some((p) => !p.online) ? 'gold' : '')}
  </button>`;
}
/** @brief Render the cross-home overview. */
export function objects(s: State) {
  const count = s.homes.filter((h) => s.objects?.get(h.id)?.online).length;
  return `<div class="row subhead"><h1>Мои дома</h1><span class="dim">На связи ${count} из ${s.homes.length}</span></div>
    <section class="objects-grid">${s.homes.map((h) => objectCard(h, s.objects?.get(h.id))).join('')}</section>`;
}
const types: Record<string, [string, string, string[]]> = {
  temperature: ['Температура', 'thermo', ['thermostats', 'meteo']],
  heating: ['Отопление', 'heating', ['heating']],
  power: ['Питание', 'power', ['power']],
  runtime: ['Наработка', 'clock', ['thermostats', 'heating']],
  connection: ['Связь', 'wifi', []],
};
/** @brief Select channels that supply the requested report category. */
function candidates(
  s: State,
  category: string,
): (Pick<Channel, 'id' | 'controller' | 'name'> & Partial<Channel>)[] {
  if (category === 'connection')
    return [{ id: 'connection', controller: 'connection', name: 'Все ПЛК' }];
  const items = s.data!.devices.filter((d) => types[category][2].includes(d.controller));
  if (category !== 'runtime') return items;
  const kinds: Record<string, string> = {
    lights: 'Свет',
    sockets: 'Розетки',
    irrigation: 'Полив',
    tanks: 'Насосы баков',
  };
  const outputs = [];
  for (const plc of s.data!.plcs) {
    const found = new Set(
      s.data!.devices.filter((d) => d.deviceId === plc.id).map((d) => d.controller),
    );
    const name = Object.keys(kinds)
      .filter((k) => found.has(k))
      .map((k) => kinds[k])
      .join(', ');
    if (name)
      outputs.push({
        id: plc.id + '/runtime',
        deviceId: plc.id,
        deviceName: plc.name,
        controller: 'runtime',
        name,
      });
  }
  return [...outputs, ...items];
}
/** @brief Initialize a fresh report selection. */
function reset(s: State, category: string, period: string) {
  const sources = candidates(s, category);
  const selected = new Set(sources.slice(0, category === 'heating' ? 1 : 4).map((d) => d.id));
  s.report = {
    category,
    period,
    selected,
    series: [],
    lanes: [],
    totals: [],
    errors: [],
    loading: true,
  };
}
/** @brief Apply a filter, period or series selection. */
export function changeReport(s: State, data: DOMStringMap, notify: Notify) {
  if (s.tab !== 'analytics' || !s.report) return false;
  const r = s.report!;
  if (data.category && Object.hasOwn(types, data.category)) reset(s, data.category, r.period);
  else if (data.period && ['day', 'week'].includes(data.period)) r.period = data.period;
  else if (data.source) {
    if (r.selected.has(data.source)) r.selected.delete(data.source);
    else if (r.selected.size < 8) r.selected.add(data.source);
    else {
      notify('Для сравнения можно выбрать до восьми источников.', true);
      return false;
    }
  } else return false;
  s.report.loading = true;
  return true;
}
/** @brief Fetch history for the selected devices. */
export async function loadReport(s: State, current: () => boolean, force: boolean) {
  if (!s.report)
    reset(
      s,
      Object.keys(types).find((k) => candidates(s, k).length)!,
      'day',
    );
  const r = s.report!;
  const sources = candidates(s, r.category).filter((d) => r.selected.has(d.id));
  const signature = JSON.stringify(sources.map((d) => [d.id, d.name, d.room]));
  if (!r.loading && !force && signature === r.signature && Date.now() - (r.stamp ?? 0) < 60000)
    return;
  const results = new Map();
  const home = s.home.id,
    period = r.period;
  await collect(
    sources,
    current,
    async (d) => {
      let history;
      if (['power', 'connection', 'runtime'].includes(d.controller)) {
        const path =
          d.controller === 'connection'
            ? '/devices/connection-history'
            : d.controller === 'runtime'
              ? '/devices/' + d.deviceId + '/runtime/history'
              : '/devices/' + d.deviceId + '/power/' + d.itemId + '/history';
        history = await s.api.portal<History>(
          crypto.randomUUID(),
          home,
          'hub',
          path + '?period=' + period,
          'GET',
        );
      } else history = await s.api.history(home, d.id, period);
      if (history.period !== period) throw Error('Неверный период');
      return report(history, d);
    },
    (source, value: unknown) => results.set(source.id, value),
  );
  if (!current()) return;
  const entries = sources.map((d) => results.get(d.id)).filter(Boolean);
  Object.assign(r, {
    signature,
    stamp: Date.now(),
    loading: false,
    series: r.category === 'runtime' ? [] : entries.flatMap((e) => e.series),
    lanes: r.category === 'temperature' ? [] : entries.flatMap((e) => e.lanes),
    totals: entries.flatMap((e) => e.totals),
    errors: sources.filter((d) => !results.get(d.id)).map((d) => d.name),
    truncated: entries.some((e) => e.truncated),
  });
}
const stamp = (at: number, period: string) =>
  new Date(at).toLocaleString(
    'ru-RU',
    period === 'week'
      ? { day: '2-digit', month: '2-digit' }
      : { hour: '2-digit', minute: '2-digit' },
  );
const colors = [
  '#83e5c1',
  '#ffcc80',
  '#a4bcff',
  '#f490a9',
  '#c9a1f7',
  '#6ad9f5',
  '#d5d990',
  '#efa377',
];
/** @brief Draw selected numeric series on shared axes. */
function graph(r: Chart) {
  if (!r.series.length) return '';
  let lo = Infinity,
    hi = -Infinity,
    end = 0;
  for (const s of r.series)
    for (const [t, v] of s.points) {
      end = Math.max(t, end);
      if (typeof v === 'number' && Number.isFinite(v)) {
        lo = Math.min(lo, v);
        hi = Math.max(hi, v);
      }
    }
  lo = Math.floor(lo) - 1;
  hi = Math.ceil(hi) + 1;
  const start = end - (r.period === 'week' ? 7 : 1) * 86400000;
  const x = (t: number) => +(60 + (910 * (t - start)) / (end - start)).toFixed(2);
  const y = (v: number) => +(16 + (212 * (hi - v)) / (hi - lo)).toFixed(2);
  let grid = '',
    paths = '',
    legend = '';
  for (let i = 0; i <= 4; ++i) {
    const value = lo + ((hi - lo) * i) / 4;
    grid +=
      '<text x="2" y="' +
      (y(value) + 4) +
      '">' +
      fmt(value) +
      '°</text><path d="M56 ' +
      y(value) +
      'H975"/>';
  }
  for (let i = 0; i <= 6; ++i) {
    const t = start + (i * (end - start)) / 6;
    grid += '<text x="' + x(t) + '" y="256" text-anchor="middle">' + stamp(t, r.period) + '</text>';
  }
  r.series.forEach((s, i) => {
    const color = colors[i % colors.length];
    let path = '',
      points = '',
      last,
      minimum = Infinity,
      maximum = -Infinity;
    for (const [t, v] of s.points) {
      if (t < start || typeof v !== 'number' || !Number.isFinite(v)) {
        last = null;
        continue;
      }
      const split = !last || t - last > s.gap;
      path += (split ? 'M' : 'L') + x(t) + ' ' + y(v);
      if (split || s.points.length <= 48)
        points +=
          '<circle cx="' +
          x(t) +
          '" cy="' +
          y(v) +
          '" r="2.6"><title>' +
          esc(s.label) +
          ' · ' +
          stamp(t, 'day') +
          ' · ' +
          fmt(v) +
          ' °C</title></circle>';
      last = t;
      minimum = Math.min(minimum, v);
      maximum = Math.max(maximum, v);
    }
    paths +=
      '<path stroke="' + color + '" d="' + path + '"/><g fill="' + color + '">' + points + '</g>';
    legend +=
      '<span><svg width="10" height="10"><circle cx="5" cy="5" r="5" fill="' +
      color +
      '"/></svg>' +
      esc(s.label) +
      ' <b>' +
      fmt(minimum) +
      '…' +
      fmt(maximum) +
      ' °C</b></span>';
  });
  return (
    '<div class="plot panel"><div class="plot-legend">' +
    legend +
    '</div><svg viewBox="0 0 1000 270" aria-label="График температур"><g class="plot-grid">' +
    grid +
    '</g><g fill="none" stroke-width="2.1">' +
    paths +
    '</g></svg></div>'
  );
}
/** @brief Render a timeline of observed device states. */
function laneView(l: Chart['lanes'][number], r: Chart) {
  const pos = (t: number) => (1000 * (t - l.from)) / (l.to - l.from);
  const fault = l.kind !== 'on',
    offline = l.kind === 'offline';
  const desc = offline ? 'Перерывы связи' : fault ? 'Без питания' : 'В работе';
  const bars = l.parts
    .map(
      (
        p,
      ) => `<rect x="${pos(p.start)}" width="${Math.max(0.7, pos(p.end) - pos(p.start))}" height="12"
    fill="${p.value ? (fault ? '#f68d8a' : '#83e5c1') : '#445762'}"><title>${meanings[l.kind][Number(p.value)]} · ${new Date(p.start).toLocaleString('ru-RU')} — ${new Date(p.end).toLocaleString('ru-RU')}</title></rect>`,
    )
    .join('');
  return `<div class="report-lane"><div class="row"><strong>${esc(l.label)}</strong>
    <span class="${fault && l.active ? 'red' : 'mint'}">${!offline && !l.observed ? 'Нет измерений' : desc + ' · ' + duration(l.active)}</span></div>
    <svg viewBox="0 0 1000 12" preserveAspectRatio="none">${bars}</svg>
    <div class="row"><small>${stamp(l.from, r.period)}</small><small>${offline ? 'Зафиксировано перерывов' : fault ? 'Отключений' : 'Периодов работы'} · ${l.count}${offline ? '' : '　 Данных за ' + duration(l.observed)}</small><small>${stamp(l.to, r.period)}</small></div></div>`;
}
/** @brief Format a device activity total. */
function totalView(d: Chart['totals'][number]) {
  const share = d.observed ? (100 * d.active) / d.observed : 0;
  return `<div class="report-total"><div class="row"><strong>${esc(d.label)}</strong>
    <span class="mint">${d.observed ? 'В работе · ' + duration(d.active) : 'Нет измерений'}</span></div>
    <svg viewBox="0 0 100 12" preserveAspectRatio="none"><rect width="${share}" height="12" fill="#83e5c1"/></svg>
    <div class="row"><small>${d.observed ? fmt(share) + ' % времени наблюдения' : 'Нет данных за период'}</small>
    <small>${d.observed ? 'Включений · ' + d.count + '　 Данных за ' + duration(d.observed) : ''}</small></div></div>`;
}
const tips: Record<string, string> = {
  temperature: 'Разрывы на графике показывают, когда показаний не было.',
  connection: 'Красным отмечены зарегистрированные перерывы связи.',
  power:
    'Серый цвет означает наличие питания, красный — отключение. Участки без показаний оставлены пустыми.',
  heating: 'Мятным отмечена работа котла и насоса. Интервалы без показаний оставлены пустыми.',
  runtime:
    'Наработка учитывает только подтверждённые состояния. Доли рассчитаны за время наблюдения, без пропусков связи.',
};
/** @brief Render the current report and its selection controls. */
export function analytics(s: State) {
  const r = s.report!;
  if (!s.data || !r) return empty('Запрашиваем историю…');
  const options = candidates(s, r.category);
  const hasData =
    r.series.length ||
    r.totals.some((d) => d.observed) ||
    r.lanes.some((l) => l.observed || l.kind === 'offline');
  const button = (key: string, value: unknown, on: boolean, text: string) =>
    '<button data-' + key + '="' + esc(value) + '" aria-pressed="' + on + '">' + text + '</button>';
  return `<div class="row subhead"><h1>Аналитика</h1>${homePicker(s)}</div>
  <div class="report-head"><div class="filters">${Object.entries(types)
    .map(([k, [label, glyph]]) => button('category', k, r.category === k, icon(glyph, 17) + label))
    .join('')}</div>
  <div class="filters">${button('period', 'day', r.period === 'day', 'Сутки')}${button('period', 'week', r.period === 'week', 'Неделя')}</div>
  <button data-action="export" ${!hasData || r.loading ? 'disabled' : ''}>${icon('download', 16)} CSV</button></div>
  ${r.category === 'connection' ? '' : '<div class="report-sources">' + options.map((d) => button('source', d.id, r.selected.has(d.id), esc((d.room || d.deviceName) + ' · ' + d.name))).join('') + '</div>'}
  ${
    r.loading
      ? empty('Получаем показания…')
      : !options.length
        ? empty('Нет подходящих устройств')
        : !r.selected.size
          ? empty('Выберите источник данных')
          : (r.errors.length
              ? '<p class="gold">История недоступна · ' + r.errors.map(esc).join(', ') + '</p>'
              : '') +
            (r.truncated
              ? '<p class="gold">Показаны последние 2 000 интервалов каждой линии.</p>'
              : '') +
            (hasData
              ? graph(r) +
                (r.totals.length
                  ? '<section class="panel lanes">' +
                    r.totals.map(totalView).join('') +
                    '</section>'
                  : '') +
                (r.lanes.length
                  ? '<section class="panel lanes">' +
                    r.lanes.map((l) => laneView(l, r)).join('') +
                    '</section>'
                  : '')
              : empty('Нет данных за этот период'))
  }
  ${r.loading || !hasData ? '' : '<p class="report-tip">' + tips[r.category] + '</p>'}`;
}
/** @brief Transfer the active report rows to the native CSV exporter. */
export async function exportReport(s: State, notify: Notify) {
  if (s.report?.loading || s.tab !== 'analytics') return;
  try {
    const filename = await s.api.saveReport(s.home.id, records(s.report!));
    notify('Сохранено в загрузках · ' + filename);
  } catch (cause) {
    const error = cause as Error & { code?: string };
    notify(error.message, true);
  }
}
