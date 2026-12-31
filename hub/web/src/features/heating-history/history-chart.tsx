/**
 * @file history-chart.tsx
 * @brief Temperature samples and confirmed Heating output intervals.
 */
import { useId, useLayoutEffect, useRef, useState } from 'preact/hooks';
import type { HeatingHistory } from '../../../../shared/heating-history.js';
import { temperature } from '../../model';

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

interface ChartWindow {
  period: HeatingHistory['period'];
  from: string;
  to: string;
}

export interface TemperatureSeries {
  id: 'supply' | 'return' | 'delta' | 'min' | 'max' | 'floor';
  label: string;
  values: (number | null)[];
}

/** @brief Измеряет доступную область для графика температур. */
function usePlot() {
  const ref = useRef<SVGSVGElement>(null);
  const [size, setSize] = useState({ width: 720, height: 240 });
  useLayoutEffect(() => {
    const svg = ref.current;
    if (!svg) return;
    /** @brief Подстраивает область построения графика под размер контейнера. */
    const resize = () => {
      const { clientWidth: width, clientHeight: height } = svg;
      if (width && height)
        setSize((previous) =>
          previous.width === width && previous.height === height ? previous : { width, height },
        );
    };
    resize();
    const observer = new ResizeObserver(resize);
    observer.observe(svg);
    return () => observer.disconnect();
  }, []);
  return { ref, ...size };
}

/** @brief Рассчитывает положение точек и плотность подписей временной оси. */
function timeAxis(history: ChartWindow, width: number, left: number) {
  const from = Date.parse(history.from);
  const to = Date.parse(history.to);
  const right = width - 25;
  const span = to - from;
  /** @brief Переводит время события в горизонтальную координату графика. */
  const x = (time: number) => left + ((time - from) / Math.max(span, 1)) * (right - left);
  const ticks = (width < 400 ? [0, 0.5, 1] : [0, 0.25, 0.5, 0.75, 1]).map((fraction) => {
    const at = from + span * fraction;
    return { position: x(at), label: tickFormat[history.period].format(at) };
  });
  return { from, to, right, x, ticks };
}

/** @brief Выводит метки времени в координатах графика. */
function TimeTicks({
  ticks,
  bottom,
  top = 14,
}: {
  ticks: ReturnType<typeof timeAxis>['ticks'];
  bottom: number;
  top?: number;
}) {
  return (
    <>
      {ticks.map(({ position, label }) => (
        <g key={position}>
          <line x1={position} x2={position} y1={top} y2={bottom} />
          <text x={position} y={bottom + 17} text-anchor="middle">
            {label}
          </text>
        </g>
      ))}
    </>
  );
}

/** @brief Сопоставляет измеренные температуры отопления на общей шкале. */
export function HeatingTemperatureChart({
  history,
  id,
  title,
  series,
}: {
  history: HeatingHistory;
  id: string;
  title: string;
  series: TemperatureSeries[];
}) {
  const values = series.flatMap(({ values }) => values.filter((value) => value !== null));
  if (!values.length)
    return (
      <p class="meteo-history-status" role="status">
        За этот период показаний нет.
      </p>
    );

  return (
    <TemperaturePlot history={history} id={id} title={title} series={series} values={values} />
  );
}

/** @brief Строит температурные кривые, сохраняя разрывы между измерениями. */
function TemperaturePlot({
  history,
  id,
  title,
  series,
  values,
}: {
  history: HeatingHistory;
  id: string;
  title: string;
  series: TemperatureSeries[];
  values: number[];
}) {
  const { ref, width, height } = usePlot();
  const description = useId();
  const left = 44;
  const top = 14;
  const bottom = height - 23;
  const { from, to, right, x, ticks } = timeAxis(history, width, left);
  const times = history.points.map(({ at }) => Date.parse(at));
  const minimum = Math.min(...values);
  const maximum = Math.max(...values);
  const middle = (minimum + maximum) / 2;
  const paddedHalf = Math.max(maximum - minimum, 2) * 0.62;
  /** @brief Преобразует показание в вертикальную координату графика. */
  const y = (value: number) =>
    top + ((middle + paddedHalf - value) / (paddedHalf * 2)) * (bottom - top);
  /** @brief Проверяет, попадает ли отсчёт в видимый период. */
  const inWindow = (time: number) => time >= from && time <= to;
  return (
    <figure class="heating-history-chart" data-heating-chart={id}>
      <figcaption class="heating-history-caption">
        <strong>{title}, °C</strong>
        <span class="heating-history-legend">
          {series.map(({ id, label }) => (
            <span key={id} data-heating-series={id}>
              {label}
            </span>
          ))}
        </span>
      </figcaption>
      <svg
        ref={ref}
        viewBox={`0 0 ${width} ${height}`}
        role="img"
        aria-label={`${title}, °C`}
        aria-describedby={description}
      >
        <desc id={description}>
          Точки показывают сохранённые значения. Пропуски остаются разрывами линии.
        </desc>
        <TimeTicks ticks={ticks} bottom={bottom} />
        {[middle + paddedHalf, middle, middle - paddedHalf].map((tick) => (
          <g key={tick}>
            <line x1={left} x2={right} y1={y(tick)} y2={y(tick)} />
            <text x={left - 7} y={y(tick)} text-anchor="end" dominant-baseline="middle">
              {temperature(tick)}
            </text>
          </g>
        ))}
        {series.map(({ id, values, label }) => {
          const trace = values
            .map((value, index) => {
              const time = times[index];
              if (value === null || !inWindow(time)) return '';
              const previousTime = times[index - 1];
              const interval = history.sampleIntervalMs;
              const bucketDistance =
                Math.floor(time / interval) - Math.floor(previousTime / interval);
              const connected =
                values[index - 1] != null &&
                inWindow(previousTime) &&
                time > previousTime &&
                bucketDistance <= 1;
              return `${connected ? 'L' : 'M'}${x(time)} ${y(value)}`;
            })
            .filter(Boolean)
            .join(' ');
          return (
            <g key={id} data-heating-series={id}>
              <path class="heating-history-trace" d={trace} />
              {values.map((value, index) => {
                const time = times[index];
                if (value === null || !inWindow(time)) return null;
                return (
                  <circle
                    key={time}
                    data-heating-point={history.points[index].at}
                    cx={x(time)}
                    cy={y(value)}
                    r={history.period === 'day' ? 2 : 1.4}
                  >
                    <title>{`${label} · ${dateTime.format(time)} · ${temperature(value)} °C`}</title>
                  </circle>
                );
              })}
            </g>
          );
        })}
      </svg>
    </figure>
  );
}

const stateLabels = { on: 'Активно', off: 'Неактивно', unknown: 'Нет данных' } as const;
const lanes = [
  { field: 'boilerOn', label: 'Запрос тепла' },
  { field: 'pumpOn', label: 'Насос пола' },
  { field: 'alarmOn', label: 'Тревога котла' },
] as const;

/** @brief Форматирует суммарное время работы за выбранный период. */
function formattedDuration(milliseconds: number): string {
  const seconds = Math.round(milliseconds / 1000);
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  if (hours) return `${hours} ч ${minutes} мин`;
  if (minutes) return `${minutes} мин ${seconds % 60} с`;
  return `${seconds} с`;
}

/** @brief Показывает интервалы работы оборудования отопления. */
export function HeatingWorkChart({ history }: { history: HeatingHistory }) {
  const { ref, width, height } = usePlot();
  const description = useId();
  const hatch = useId().replace(/:/g, '-');
  const left = 46;
  const { from, to, x, right, ticks } = timeAxis(history, width, left);
  const intervals = history.intervals
    .map((interval) => ({
      ...interval,
      start: Math.max(from, Date.parse(interval.from)),
      end: Math.min(to, Date.parse(interval.to)),
    }))
    .filter(({ start, end }) => start < end);
  const visible = lanes.filter(
    ({ field }) => field !== 'alarmOn' || intervals.some((row) => row[field] != null),
  );
  const hasData = intervals.some((interval) =>
    visible.some(({ field }) => interval[field] != null),
  );

  return (
    <figure class="heating-history-chart heating-history-work" data-heating-chart="work">
      <figcaption class="heating-history-caption">
        <strong>Работа отопления</strong>
        <span class="heating-history-legend">
          {(['on', 'off', 'unknown'] as const).map((state) => (
            <span key={state} data-heating-state-key={state}>
              {stateLabels[state]}
            </span>
          ))}
          {visible.some(({ field }) => field === 'alarmOn') && (
            <span data-heating-state-key="alarm">Тревога</span>
          )}
        </span>
      </figcaption>
      {!hasData && <p class="heating-history-muted">За этот период состояний реле нет.</p>}
      <svg
        ref={ref}
        viewBox={`0 0 ${width} ${height}`}
        role="img"
        aria-label="Интервалы работы отопления"
        aria-describedby={description}
      >
        <desc id={description}>
          Цветом показана работа, серым — выключенное состояние. Штриховка показывает время без
          подтверждённых данных.
        </desc>
        <defs>
          <pattern id={hatch} width="6" height="6" patternUnits="userSpaceOnUse">
            <path class="heating-history-hatch" d="M-1 1L1 -1M0 6L6 0M5 7L7 5" />
          </pattern>
        </defs>
        <TimeTicks ticks={ticks} top={24} bottom={height - 22} />
        {visible.map(({ field, label }, index) => {
          const row = 28 + index * 47;
          const activeTime = intervals.reduce(
            (duration, interval) =>
              duration + (interval[field] === true ? interval.end - interval.start : 0),
            0,
          );
          const known = intervals.some((interval) => interval[field] != null);
          return (
            <g key={field} data-heating-lane={field}>
              <text class="heating-history-lane-label" x={left} y={row - 7}>
                {label}
              </text>
              <text x={right} y={row - 7} text-anchor="end">
                {known ? formattedDuration(activeTime) : 'Нет данных'}
              </text>
              <rect x={left} y={row} width={right - left} height="14" fill={`url(#${hatch})`} />
              {intervals.map((interval) => {
                const { start, end } = interval;
                const state = interval[field] == null ? 'unknown' : interval[field] ? 'on' : 'off';
                return (
                  <rect
                    key={start}
                    data-heating-interval={state}
                    data-from={new Date(start).toISOString()}
                    data-to={new Date(end).toISOString()}
                    x={x(start)}
                    y={row}
                    width={x(end) - x(start)}
                    height="14"
                    fill={state === 'unknown' ? `url(#${hatch})` : undefined}
                  >
                    <title>{`${label} · ${stateLabels[state]} · ${dateTime.format(start)} — ${dateTime.format(end)}`}</title>
                  </rect>
                );
              })}
              <rect
                class="heating-history-lane-outline"
                x={left}
                y={row}
                width={right - left}
                height="14"
              />
            </g>
          );
        })}
      </svg>
    </figure>
  );
}
