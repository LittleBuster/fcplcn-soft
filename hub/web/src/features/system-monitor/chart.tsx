/**
 * @file chart.tsx
 * @brief Временные ряды с общей отметкой времени и разрывами при потере показаний.
 */
import { useId, useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks';
import {
  liveWindowMs,
  type SystemMetricsView,
  type SystemPoint,
} from '../../../../shared/system-metrics.js';

type Field = Exclude<keyof SystemPoint, 'at'>;
interface ChartProps {
  view: SystemMetricsView;
  label: string;
  fields: Field[];
  selected?: number;
  setSelected: (at: number | undefined) => void;
}

const span = { live: liveWindowMs, hour: 3_600_000, day: 86_400_000, week: 604_800_000 };
export const clock = new Intl.DateTimeFormat('ru-RU', {
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
});
const time = new Intl.DateTimeFormat('ru-RU', { hour: '2-digit', minute: '2-digit' });
const date = new Intl.DateTimeFormat('ru-RU', { day: '2-digit', month: '2-digit' });
export const timestamp = new Intl.DateTimeFormat('ru-RU', {
  day: '2-digit',
  month: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
});
const decimal = new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 1 });
const units = ['Б', 'КиБ', 'МиБ', 'ГиБ', 'ТиБ', 'ПиБ'];
/** @brief Форматирует процент загрузки для шкалы монитора. */
export const formatPercent = (value: number) => decimal.format(value);
/** @brief Выбирает единицы объёма по порядку величины числа байтов. */
export function formatBytes(value: number) {
  const scale = Math.min(units.length - 1, Math.floor(Math.log2(Math.max(1, value)) / 10));
  return decimal.format(value / 1024 ** scale) + '\u00a0' + units[scale];
}
/** @brief Выводит скорость передачи данных в подходящих единицах за секунду. */
export const formatRate = (value: number) => formatBytes(value) + '/с';

/** @brief Округляет верхнюю границу шкалы с учётом пиковой скорости. */
function rateLimit(peak: number) {
  const scale = 1024 ** Math.floor(Math.log2(Math.max(1, peak)) / 10);
  const step = 10 ** Math.floor(Math.log10(Math.max(1, peak / scale)));
  const unit = step * scale;
  return (peak <= unit * 2 ? 2 : peak <= unit * 5 ? 5 : 10) * unit;
}

/** @brief Размещает выборки и разрывы измерений в координатах графика ресурсов. */
function plot(view: SystemMetricsView, fields: Field[], width: number, height: number) {
  const { period, now, current, intervalMs } = view;
  const from = now - span[period];
  const samples = period !== 'live' && !view.points.length && current ? [current] : view.points;
  const points = samples.filter(({ at }) => at >= from && at <= now);
  const rates = fields[0] === 'readBps' || fields[0] === 'writeBps';
  const peak = points.reduce(
    (max, point) => Math.max(max, ...fields.map((key) => point[key] ?? 0)),
    0,
  );
  const limit = rates
    ? rateLimit(peak)
    : fields[0] === 'cpuPercent'
      ? Math.max(20, Math.ceil(peak / 20) * 20)
      : 100;
  const left = rates ? 78 : 39;
  const right = width - 8;
  const top = 10;
  const bottom = height - 26;
  /** @brief Размещает выборку на общей временной шкале ресурсов. */
  const x = (at: number) => left + ((at - from) / span[period]) * (right - left);
  /** @brief Переводит показатель в высоту относительно текущего предела шкалы. */
  const y = (value: number) => bottom - (value / limit) * (bottom - top);
  const live = period === 'live';
  const formatter = live ? clock : period === 'week' ? date : time;
  const steps = live
    ? ([6, 4, 3, 2].find((n) => right - left >= n * 84) ?? 1)
    : right - left > 640
      ? period === 'week'
        ? 7
        : 8
      : right - left > 254
        ? 4
        : 2;
  const ticks = Array.from({ length: steps + 1 }, (_, index) => {
    const at = from + (span[period] * index) / steps;
    return { x: x(at), label: formatter.format(at) };
  });
  const series = fields.map((key) => {
    let line = '';
    let area = '';
    const dots: SystemPoint[] = [];
    /** @brief Проверяет, можно ли соединить соседние точки без пропуска данных. */
    const connected = (a?: SystemPoint, b?: SystemPoint) =>
      a?.[key] != null &&
      b?.[key] != null &&
      (live
        ? b.at - a.at <= 1.5 * intervalMs
        : Math.floor(b.at / intervalMs) - Math.floor(a.at / intervalMs) <= 1);
    points.forEach((point, index) => {
      const value = point[key];
      if (value == null) return;
      const start = !connected(points[index - 1], point);
      const end = !connected(point, points[index + 1]);
      const px = x(point.at).toFixed(1);
      const coords = px + ' ' + y(value).toFixed(1);
      line += (start ? 'M' : 'L') + coords;
      area += (start ? 'M' + px + ' ' + bottom : '') + 'L' + coords;
      if (end) area += 'L' + px + ' ' + bottom + 'Z';
      if ((start && end) || index === points.length - 1) dots.push(point);
    });
    return { key, line, area, dots };
  });
  return { points, rates, limit, from, left, right, top, bottom, x, y, ticks, series };
}

/** @brief Отображает ряд показателей и значение в выбранный момент. */
export function SystemChart({ view, fields, label, selected, setSelected }: ChartProps) {
  const id = useId().replace(/:/g, '-');
  const root = useRef<HTMLDivElement>(null);
  const [{ width, height }, setSize] = useState({ width: 360, height: 156 });
  useLayoutEffect(() => {
    const element = root.current!;
    const observer = new ResizeObserver(() => {
      if (element.clientWidth)
        setSize({ width: element.clientWidth, height: element.clientHeight });
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  const { points, rates, limit, from, left, right, top, bottom, x, y, ticks, series } = useMemo(
    () => plot(view, fields, width, height),
    [view, fields[0], fields[1], width, height],
  );

  /** @brief Выбирает представление скорости или доли ресурса. */
  const format = (value: number) => (rates ? formatRate(value) : formatPercent(value) + ' %');
  /** @brief Дополняет показание подписью операции чтения или записи. */
  const describe = (point: SystemPoint, key: Field) => {
    const prefix = key === 'readBps' ? 'Чтение ' : key === 'writeBps' ? 'Запись ' : '';
    return prefix + (point[key] == null ? '—' : format(point[key]));
  };
  const last = points.at(-1);
  const hovered = points.find((point) => point.at === selected);
  const active = hovered ?? last;
  const available = active && series.some(({ line }) => line);
  const tooltipWidth = rates ? 162 : 118;
  const tooltipX =
    hovered &&
    Math.max(
      0,
      Math.min(
        width - tooltipWidth,
        x(hovered.at) + (x(hovered.at) > width / 2 ? -tooltipWidth - 10 : 10),
      ),
    );

  /** @brief Находит ближайшую к указателю отметку времени. */
  function inspect(clientX: number) {
    if (!available) return;
    const px = clientX - root.current!.getBoundingClientRect().left;
    const closest = points.reduce((a, b) =>
      Math.abs(x(a.at) - px) < Math.abs(x(b.at) - px) ? a : b,
    );
    // В больших пропусках не подставляем показания с края соседнего участка.
    const radius = Math.max(12, (view.intervalMs / span[view.period]) * (right - left));
    setSelected(Math.abs(x(closest.at) - px) <= radius ? closest.at : undefined);
  }

  return (
    <div
      class="monitor-chart"
      ref={root}
      role={available ? 'slider' : 'img'}
      aria-label={available ? label : label + ' · Нет показаний'}
      tabIndex={available ? 0 : undefined}
      aria-valuemin={available ? from : undefined}
      aria-valuemax={available ? view.now : undefined}
      aria-valuenow={available ? active.at : undefined}
      aria-valuetext={
        available
          ? [timestamp.format(active.at), ...fields.map((key) => describe(active, key))].join(', ')
          : undefined
      }
      onPointerMove={(event) => inspect(event.clientX)}
      onPointerDown={(event) => inspect(event.clientX)}
      onPointerLeave={(event) => {
        if (event.pointerType === 'mouse') setSelected(undefined);
      }}
      onFocus={() => {
        if (!selected && available) setSelected(last?.at);
      }}
      onBlur={() => setSelected(undefined)}
      onKeyDown={(event) => {
        if (!available) return;
        const index = points.indexOf(active);
        const keys: Record<string, number> = {
          ArrowLeft: index - 1,
          ArrowDown: index - 1,
          ArrowRight: index + 1,
          ArrowUp: index + 1,
          Home: 0,
          End: points.length - 1,
        };
        if (event.key === 'Escape') setSelected(undefined);
        if (!Object.hasOwn(keys, event.key)) return;
        event.preventDefault();
        setSelected(points[Math.max(0, Math.min(points.length - 1, keys[event.key]))].at);
      }}
    >
      {available ? (
        <svg viewBox={`0 0 ${width} ${height}`} aria-hidden="true">
          {ticks.map(({ x, label }, index) => (
            <g key={index}>
              <line class="monitor-guide" x1={x} y1={top} x2={x} y2={bottom} />
              <text
                x={x}
                y={height - 3}
                text-anchor={index === 0 ? 'start' : index === ticks.length - 1 ? 'end' : 'middle'}
              >
                {label}
              </text>
            </g>
          ))}
          {[limit, limit / 2, 0].map((value) => (
            <g key={value}>
              <line class="monitor-grid" x1={left} y1={y(value)} x2={right} y2={y(value)} />
              <text x={left - 8} y={y(value)} text-anchor="end" dominant-baseline="middle">
                {value ? format(value) : '0'}
              </text>
            </g>
          ))}
          {series.map(({ key, line, area, dots }) => (
            <g key={key} data-resource={key}>
              <defs>
                <linearGradient
                  id={id + key}
                  x1="0"
                  x2="0"
                  y1={top}
                  y2={bottom}
                  gradientUnits="userSpaceOnUse"
                >
                  <stop stop-color="var(--trace)" stop-opacity=".32" />
                  <stop offset="1" stop-color="var(--trace)" stop-opacity=".02" />
                </linearGradient>
              </defs>
              <path d={area} fill={`url(#${id + key})`} />
              <path class="monitor-line" d={line} />
              {dots.map((point) => (
                <circle
                  key={point.at}
                  cx={x(point.at)}
                  cy={y(point[key]!)}
                  r={point === last ? 4 : 2.5}
                />
              ))}
            </g>
          ))}
          {hovered && (
            <>
              <line
                class="monitor-cursor"
                x1={x(hovered.at)}
                x2={x(hovered.at)}
                y1={top}
                y2={bottom}
              />
              {fields.map(
                (key) =>
                  hovered[key] != null && (
                    <circle
                      key={key}
                      data-resource={key}
                      cx={x(hovered.at)}
                      cy={y(hovered[key])}
                      r="5"
                    />
                  ),
              )}
              <g class="monitor-tooltip" transform={`translate(${tooltipX} 0)`}>
                <rect width={tooltipWidth} height={32 + fields.length * 19} x="0" y="1" rx="8" />
                <text x="10" y="19">
                  {timestamp.format(hovered.at)}
                </text>
                {fields.map((key, index) => (
                  <text key={key} data-resource={key} x="10" y={38 + index * 19}>
                    {describe(hovered, key)}
                  </text>
                ))}
              </g>
            </>
          )}
        </svg>
      ) : (
        <span>
          {view.period === 'live' ? 'Ждём первых показаний…' : 'Нет показаний за этот период'}
        </span>
      )}
    </div>
  );
}
