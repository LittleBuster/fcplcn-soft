/**
 * @file climate.mts
 * @brief Thermostat controls and climate history.
 */
import type { Channel, State, ThermostatPoint } from '../model.js';
import { icon } from './icons.mjs';
import { empty, esc, fmt, stateLabel, time } from './views.mjs';

const periods = [
  [6, '6 часов'],
  [24, 'Сутки'],
  [168, 'Неделя'],
];
const date = new Intl.DateTimeFormat('ru-RU', { day: 'numeric', month: 'short' });
const valid = (n: unknown): n is number =>
  typeof n === 'number' && Number.isFinite(n) && Math.abs(n) <= 300;
const reading = (n: unknown) => (valid(n) ? fmt(n) + ' °C' : '—');

/** @brief Render one selectable thermostat zone. */
function zone(d: Channel, selected: Channel) {
  const floor = /(?:^|\s)пол(?:$|\s)|floor/iu.test(d.name);
  const radiator = 'M4 5v14m4-14v14m4-14v14m4-14v14M2 8h2m12 0h5V5m-5 11h5v3M4 7h12M4 17h12';
  const underfloor = 'M2 20h20M6 16c3-4-3-7 0-11m6 11c3-4-3-7 0-11m6 11c3-4-3-7 0-11';
  const name = d.room || d.name;
  const detail = d.room ? d.name : d.deviceName;
  return `<button type="button" class="climate-zone" data-zone="${esc(d.id)}" aria-pressed="${d === selected}">
   <span class="climate-icon"><svg class="icon" width="23" height="23" viewBox="0 0 24 24" aria-hidden="true"><path d="${floor ? underfloor : radiator}"/></svg></span>
   <span class="climate-zone-name"><strong>${esc(name)}</strong><small>${esc(d.online ? detail : 'Нет связи')}</small></span>
   <b>${d.online ? reading(d.temperatureC) : '—'}</b>
 </button>`;
}

/** @brief Render the controls for the selected thermostat. */
function controls(s: State, d: Channel) {
  const writable =
    s.home.role !== 'viewer' &&
    s.data!.online &&
    d.online &&
    d.setpointWritable &&
    valid(d.setpointC);
  return `<div class="climate-readings row">
  <div class="climate-current">
   <div><h2>${esc(d.room || d.name)}</h2>
   <span class="climate-status ${d.online && d.actual === true ? 'climate-warm' : ''}">${stateLabel(d)}</span></div>
   <strong>${d.online && valid(d.temperatureC) ? fmt(d.temperatureC) + '<small> °C</small>' : '—'}</strong>
  </div>
  <div class="climate-target">
   <span>${writable ? '' : icon('lock', 14)} Заданная температура</span>
   <div class="climate-adjust">
    ${writable ? `<button type="button" data-adjust="-0.5" aria-label="Уменьшить заданную температуру">${icon('minus')}</button>` : ''}
    <strong>${d.online ? reading(d.setpointC) : '—'}</strong>
    ${writable ? `<button type="button" data-adjust="0.5" aria-label="Увеличить заданную температуру">${icon('plus')}</button>` : ''}
   </div>
  </div>
 </div>`;
}

// Split both series independently: a missing measurement need not hide a confirmed setpoint.
/** @brief Draw a series without bridging missing samples. */
function trace(
  points: (Omit<ThermostatPoint, 'at'> & { at: number; x: number })[],
  key: 'temperatureC' | 'setpointC',
  maxGap: number,
  scaleY: (value: number) => number,
) {
  const parts = [];
  let previous;
  for (const p of points) {
    if (valid(p[key])) {
      const y = scaleY(p[key]);
      if (!previous || p.at - previous.at > maxGap) {
        parts.push({ x: p.x, y, first: p.x, path: `M${p.x} ${y}` });
      } else {
        const segment = parts.at(-1)!;
        segment.path += key === 'setpointC' ? `H${p.x}V${y}` : `L${p.x} ${y}`;
        segment.x = p.x;
        segment.y = y;
      }
      previous = p;
    } else previous = null;
  }
  return parts;
}

/** @brief Render the temperature and setpoint history. */
function chart(s: State) {
  if (s.history === null) return empty('Загрузка истории…', '', 'clock');
  if (s.historyProblem) return empty('История недоступна', s.historyProblem, 'graph');
  const span = Number(s.hours) * 3600000;
  const end = Date.now();
  const start = end - span;
  const rows = s.history
    .map((p) => ({ ...p, at: Date.parse(p.at) }))
    .filter((p) => p.at >= start && p.at <= end)
    .sort((a, b) => a.at - b.at);
  const values = rows.flatMap((p) => [p.temperatureC, p.setpointC]).filter(valid);
  if (!values.length)
    return empty('Нет данных за этот период', 'Выберите другой интервал.', 'graph');

  const low = Math.min(...values),
    high = Math.max(...values);
  const step = [0.5, 1, 2, 5, 10, 20, 50, 100, 200].find((n) => high - low <= n * 4)!;
  const lower = Math.floor((low - 0.1 * step) / step),
    upper = Math.ceil((high + 0.1 * step) / step);
  const min = (lower - Math.max(0, Math.floor((4 - upper + lower) / 2))) * step;
  const max = Math.max(min + step * 4, upper * step);
  const round = (v: number) => Math.round(1000 * v) / 1000;
  const x = (at: number) => round(((at - start) * 100) / span);
  const y = (value: number) => round(((max - value) * 100) / (max - min));
  const points = rows.map((p) => ({ ...p, x: x(p.at) }));
  // Hub samples every 5 minutes or half an hour for a week. Demo uses 120 equal intervals.
  const gap = s.demo ? span / 60 : (s.hours === 168 ? 60 : 10) * 60000;
  const actual = trace(points, 'temperatureC', gap, y);
  const target = trace(points, 'setpointC', gap, y);

  const grid = [];
  for (let n = min; n <= max; n += step) {
    grid.push(`<line x2="100%" y1="${y(n)}%" y2="${y(n)}%"/>
    <text x="-14" y="${y(n)}%" dy=".35em" text-anchor="end">${fmt(n, Number.isInteger(n) ? 0 : 1)}°</text>`);
  }
  const weekly = s.hours === 168;
  const tick = new Date(end);
  const tickHours = weekly ? 24 : s.hours === 24 ? 4 : 1;
  tick.setMinutes(0, 0, 0);
  for (; tick.getTime() >= start; tick.setTime(tick.getTime() - 3600000)) {
    if (tick.getHours() % tickHours) continue;
    const tx = x(tick.getTime());
    if (tx > 85) continue;
    grid.push(`<line x1="${tx}%" x2="${tx}%" y2="100%" stroke-dasharray="3 5"/>
    <text x="${tx}%" y="100%" dy="26" text-anchor="middle">${weekly ? date.format(tick) : time(tick)}</text>`);
  }
  const markers = [];
  for (const [series, color] of [
    [actual, 'var(--mint)'],
    [target, 'var(--gold)'],
  ] as const) {
    for (const a of series)
      if (a.first === a.x)
        markers.push(`<circle cx="${a.x}%" cy="${a.y}%" r="3" fill="${color}"/>`);
  }
  const last = actual.at(-1);
  if (last)
    markers.push(`<g fill="var(--mint)">
   <circle cx="${last.x}%" cy="${last.y}%" r="10" opacity=".14"/>
   <circle cx="${last.x}%" cy="${last.y}%" r="5" stroke="var(--panel)" stroke-width="2"/>
 </g>`);

  // Only the paths stretch. Tick labels, strokes and markers keep their size at any window width.
  return `<div class="climate-plot"><svg role="img" aria-label="График температуры за ${Number(s.hours)} ч, °C" width="100%" height="100%">
  <defs><linearGradient id="climate-fill" x2="0" y2="1">
    <stop stop-color="var(--mint)" stop-opacity=".24"/>
    <stop offset="1" stop-color="var(--mint)" stop-opacity=".015"/>
  </linearGradient></defs>
  <g class="climate-grid">${grid.join('')}<text x="100%" y="100%" dy="26" text-anchor="end">Сейчас</text></g>
  <svg width="100%" height="100%" viewBox="0 0 100 100" preserveAspectRatio="none" fill="none">
   <path fill="url(#climate-fill)" d="${actual.map((a) => `${a.path}V100H${a.first}Z`).join('')}"/>
   <path stroke="var(--gold)" stroke-width="2" stroke-dasharray="7 6" d="${target.map((a) => a.path).join('')}"/>
   <path stroke="var(--mint)" stroke-width="2.6" d="${actual.map((a) => a.path).join('')}"/>
  </svg>
  ${markers.join('')}
 </svg></div>`;
}

/** @brief Render the thermostat section for this home. */
export function climate(s: State) {
  const zones = s.data!.devices.filter((d: Channel) => d.controller === 'thermostats');
  const chosen = zones.find((d: Channel) => d.id === s.selected) || zones[0];
  if (!chosen) return empty('В этом доме нет термостатов', '', 'thermo');
  return `<div class="climate-layout">
   <section class="panel climate-zones"><h2>Зоны <b>${zones.length}</b></h2>
     <div>${zones.map((d: Channel) => zone(d, chosen)).join('')}</div>
   </section>
   <section class="panel climate-detail">
    ${controls(s, chosen)}
    <div class="climate-toolbar row">
      <div class="climate-legend"><span>Фактическая</span><span>Заданная</span></div>
      <div class="climate-period" role="group" aria-label="Период графика">
       ${periods.map(([hours, label]) => `<button type="button" data-hours="${hours}" aria-pressed="${s.hours === hours}">${label}</button>`).join('')}
      </div>
    </div>
    ${chart(s)}
   </section>
 </div>`;
}
