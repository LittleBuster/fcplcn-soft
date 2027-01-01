/**
 * @file history-chart.tsx
 * @brief Совместное отображение измерений термостата и уставки.
 */
import { useId, useLayoutEffect, useRef, useState } from 'preact/hooks';
import type { ThermostatHistory } from '../../../../shared/thermostat-history.js';

const tickFormat = {
  day: new Intl.DateTimeFormat('ru-RU', { hour: '2-digit', minute: '2-digit' }),
  week: new Intl.DateTimeFormat('ru-RU', { day: '2-digit', month: '2-digit' }),
};
const dateTime = new Intl.DateTimeFormat('ru-RU', {
  day: '2-digit',
  month: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
});
const number = new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 1 });
const relayLabels = { on: 'Включено', off: 'Выключено', unknown: 'Нет данных' } as const;

/** @brief Plot temperature and confirmed relay intervals on one shared time axis. */
export function ThermostatHistoryChart({ history }: { history: ThermostatHistory }) {
  const plot = useRef<SVGSVGElement>(null);
  const description = useId();
  const hatch = useId().replace(/:/g, '-');
  const [{ width, height }, setSize] = useState({ width: 720, height: 320 });
  useLayoutEffect(() => {
    const svg = plot.current;
    if (!svg) return;
    /** @brief Подстраивает область построения графика под размер контейнера. */
    const resize = () => {
      const { clientWidth: width, clientHeight: height } = svg;
      if (!width || !height) return;
      setSize((previous) =>
        previous.width === width && previous.height === height ? previous : { width, height },
      );
    };
    resize();
    const observer = new ResizeObserver(resize);
    observer.observe(svg);
    return () => observer.disconnect();
  }, []);

  const from = Date.parse(history.from);
  const to = Date.parse(history.to);
  const span = to - from;
  const intervals = history.intervals
    .map((interval) => ({
      ...interval,
      start: Math.max(from, Date.parse(interval.from)),
      end: Math.min(to, Date.parse(interval.to)),
    }))
    .filter(({ start, end }) => start < end);
  const points = history.points
    .map((point) => ({ ...point, time: Date.parse(point.at) }))
    .filter(({ time }) => time >= from && time <= to);
  const readings = [
    ...points.flatMap(({ temperatureC }) => (temperatureC === null ? [] : [temperatureC])),
    ...intervals.flatMap(({ setpointC }) => (setpointC === null ? [] : [setpointC])),
  ];
  const minimum = readings.length ? Math.min(...readings) : 0;
  const maximum = readings.length ? Math.max(...readings) : 0;
  const middle = (minimum + maximum) / 2;
  const padding = Math.max(maximum - minimum, 2) * 0.65;

  const left = 44;
  const right = width - 25;
  const top = 14;
  const bottom = height - 79;
  const relayTop = height - 47;
  const relayHeight = 16;
  /** @brief Переводит время события в горизонтальную координату графика. */
  const x = (time: number) => left + ((time - from) / span) * (right - left);
  /** @brief Преобразует показание в вертикальную координату графика. */
  const y = (value: number) => top + ((middle + padding - value) / (padding * 2)) * (bottom - top);
  const ticks = width < 360 ? [0, 0.5, 1] : [0, 0.25, 0.5, 0.75, 1];

  const actualTrace = points
    .map(({ time, temperatureC }, index) => {
      if (temperatureC === null) return '';
      const command = points[index - 1]?.temperatureC == null ? 'M' : 'L';
      return `${command}${x(time)} ${y(temperatureC)}`;
    })
    .join(' ')
    .trim();

  let previousSetpointEnd: number | null = null;
  const setpointTrace: string[] = [];
  for (const { start, end, setpointC } of intervals) {
    if (setpointC === null) {
      previousSetpointEnd = null;
      continue;
    }
    const position = y(setpointC);
    setpointTrace.push(
      `${previousSetpointEnd === start ? `V${position}` : `M${x(start)} ${position}`} H${x(end)}`,
    );
    previousSetpointEnd = end;
  }

  return (
    <figure class="thermostat-history-chart">
      <figcaption class="thermostat-history-caption">
        <strong>Температура, °C</strong>
        <span class="thermostat-history-legend">
          <span data-temperature-key="actual">Фактическая</span>
          <span data-temperature-key="setpoint">Заданная</span>
        </span>
      </figcaption>
      <svg
        ref={plot}
        viewBox={`0 0 ${width} ${height}`}
        role="img"
        aria-label="История температуры и работы реле"
        aria-describedby={description}
        data-from={history.from}
        data-to={history.to}
      >
        <desc id={description}>
          Фактическая температура показана сплошной линией, заданная — пунктирной. Под графиком на
          той же шкале отмечены интервалы работы реле. Штриховка обозначает отсутствие данных.
        </desc>
        <defs>
          <pattern id={hatch} width="6" height="6" patternUnits="userSpaceOnUse">
            <path class="thermostat-history-hatch" d="M-1 1L1 -1M0 6L6 0M5 7L7 5" />
          </pattern>
        </defs>
        {ticks.map((fraction) => {
          const time = from + span * fraction;
          const position = x(time);
          return (
            <g key={fraction}>
              <line x1={position} x2={position} y1={top} y2={relayTop + relayHeight} />
              <text x={position} y={height - 7} text-anchor="middle">
                {tickFormat[history.period].format(time)}
              </text>
            </g>
          );
        })}
        {readings.length ? (
          [middle + padding, middle, middle - padding].map((tick) => (
            <g key={tick}>
              <line x1={left} x2={right} y1={y(tick)} y2={y(tick)} />
              <text x={left - 7} y={y(tick)} text-anchor="end" dominant-baseline="middle">
                {number.format(tick)}
              </text>
            </g>
          ))
        ) : (
          <text x={(left + right) / 2} y={(top + bottom) / 2} text-anchor="middle">
            Нет данных о температуре
          </text>
        )}
        <path data-thermostat-actual d={actualTrace} />
        <path data-thermostat-setpoint d={setpointTrace.join(' ')} />
        {points.map(({ at, time, temperatureC }) =>
          temperatureC === null ? null : (
            <circle
              key={at}
              data-thermostat-point={at}
              cx={x(time)}
              cy={y(temperatureC)}
              r={history.period === 'day' ? 2 : 1.15}
            >
              <title>{`${dateTime.format(time)} · ${number.format(temperatureC)} °C`}</title>
            </circle>
          ),
        )}
        <text x={left} y={relayTop - 8} class="thermostat-history-relay-label">
          Реле
        </text>
        <rect
          class="thermostat-history-relay-background"
          x={left}
          y={relayTop}
          width={right - left}
          height={relayHeight}
          fill={`url(#${hatch})`}
        />
        {intervals.map(({ start, end, relayOn }) => {
          const state = relayOn === null ? 'unknown' : relayOn ? 'on' : 'off';
          return (
            <rect
              key={start}
              data-thermostat-relay={state}
              data-from={new Date(start).toISOString()}
              data-to={new Date(end).toISOString()}
              x={x(start)}
              y={relayTop}
              width={x(end) - x(start)}
              height={relayHeight}
              fill={state === 'unknown' ? `url(#${hatch})` : undefined}
            >
              <title>{`${relayLabels[state]} · ${dateTime.format(start)} — ${dateTime.format(end)}`}</title>
            </rect>
          );
        })}
        <rect
          x={left}
          y={relayTop}
          width={right - left}
          height={relayHeight}
          class="thermostat-history-relay-outline"
        />
      </svg>
      <div class="thermostat-history-legend" role="group" aria-label="Состояния реле">
        {(['on', 'off', 'unknown'] as const).map((state) => (
          <span key={state} data-relay-key={state}>
            {relayLabels[state]}
          </span>
        ))}
      </div>
    </figure>
  );
}
