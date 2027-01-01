/**
 * @file index.tsx
 * @brief Мониторинг сервера облака и локальных или удалённых хабов.
 */
import { useEffect, useState } from 'preact/hooks';
import {
  liveIntervalMs,
  systemMetricsPath,
  type SystemMetricsView,
  type SystemPeriod,
  type SystemSample,
} from '../../../../shared/system-metrics.js';
import { SystemChart, clock, formatBytes, formatPercent, formatRate, timestamp } from './chart';
import './style.css';

interface MonitorProps {
  service: 'hub' | 'cloud';
  get: (path: string, signal: AbortSignal) => Promise<SystemMetricsView>;
  homes?: { id: string; name: string }[];
}

const periods = { live: 'Сейчас', hour: 'Час', day: 'Сутки', week: 'Неделя' };
const systems = { linux: 'Linux', macos: 'macOS', docker: 'Docker', other: '' };
const cores = new Intl.PluralRules('ru-RU');
const cards = [
  {
    key: 'cpuPercent',
    title: 'Процессор',
    icon: 'M5 5h14v14H5z M9 9h6v6H9z M9 2v3m6-3v3M9 19v3m6-3v3M2 9h3m-3 6h3M19 9h3m-3 6h3',
    detail: (sample: SystemSample) => {
      const form = cores.select(sample.cores);
      return (
        sample.cores + ' ' + (form === 'one' ? 'поток' : form === 'few' ? 'потока' : 'потоков')
      );
    },
  },
  {
    key: 'memoryPercent',
    title: 'Оперативная память',
    icon: 'M2 6h20v10H2z M5 10v2m4-2v2m6-2v2m4-2v2 M5 16v3m4-3v3m6-3v3m4-3v3',
    detail: ({ memoryTotal, memoryAvailable }: SystemSample) =>
      `Занято ${formatBytes(memoryTotal - memoryAvailable)} из ${formatBytes(memoryTotal)}`,
  },
  {
    key: 'diskPercent',
    title: 'Занято на диске',
    icon: 'M2 14l3-9h14l3 9v5H2z M2 14h20 M6 16.5h.2m3 0h.2',
    detail: ({ diskAvailable, diskTotal }: SystemSample) =>
      `Свободно ${formatBytes(diskAvailable)} из ${formatBytes(diskTotal)}`,
  },
] as const;
const io = { title: 'Активность дисков', icon: 'M7 3v18m-5-5 5 5 5-5 M17 21V3m-5 5 5-5 5 5' };
const rates = [
  { key: 'readBps', label: 'Чтение' },
  { key: 'writeBps', label: 'Запись' },
] as const;

/** @brief Показывает название ресурса и последнее доступное измерение. */
function ChartTitle({ title, icon }: { title: string; icon: string }) {
  return (
    <h2>
      <svg
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        stroke-width="1.7"
        stroke-linecap="round"
        stroke-linejoin="round"
        aria-hidden="true"
      >
        <path d={icon} />
      </svg>
      {title}
    </h2>
  );
}

/** @brief Запросы для разных источников и периодов никогда не используют общий снимок. */
function useMetrics(path: string, period: SystemPeriod, get: MonitorProps['get']) {
  const [result, setResult] = useState<{
    path: string;
    view?: SystemMetricsView;
    stale?: boolean;
    failed?: boolean;
  }>();
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    const live = period === 'live';
    const maxAge = live ? 4 * liveIntervalMs : 60_000;
    let pending: AbortController | undefined;
    let timer: number | undefined;
    let timeout: number | undefined;
    let expiry: number | undefined;
    /** @brief Останавливает ожидание следующего замера и текущую загрузку. */
    function cancel() {
      clearTimeout(timeout);
      pending?.abort();
      pending = undefined;
    }
    /** @brief Обрабатывает потерю свежих данных мониторинга. */
    function fail() {
      cancel();
      clearTimeout(expiry);
      setResult({ path, failed: true });
    }
    /** @brief Обновляет измерения ресурсов без перекрывающихся запросов. */
    async function read() {
      if (pending || document.hidden) return;
      const request = new AbortController();
      pending = request;
      const start = performance.now();
      timeout = window.setTimeout(fail, live ? 5_000 : 14_000);
      try {
        const view = await get(path, request.signal);
        if (pending !== request) return;
        if (view?.period !== period || !Array.isArray(view.points)) throw new Error();
        clearTimeout(expiry);
        // Учитываем задержку запроса без сравнения часов браузера и сервера.
        const freshFor = view.current
          ? maxAge - Math.max(0, view.now - view.current.at) - (performance.now() - start)
          : 0;
        setResult({ path, view, stale: freshFor <= 0 });
        if (freshFor > 0) {
          expiry = window.setTimeout(() => setResult({ path, view, stale: true }), freshFor);
        }
      } catch {
        if (pending === request) fail();
      } finally {
        if (pending === request) {
          clearTimeout(timeout);
          pending = undefined;
        }
      }
    }
    /** @brief Приостанавливает опрос скрытой вкладки и возобновляет его при возврате. */
    function visibility() {
      clearInterval(timer);
      if (document.hidden) {
        cancel();
        clearTimeout(expiry);
        setResult((last) => (last?.view ? { ...last, stale: true } : last));
        return;
      }
      void read();
      timer = window.setInterval(read, live ? liveIntervalMs : 15_000);
    }
    visibility();
    document.addEventListener('visibilitychange', visibility);
    return () => {
      clearInterval(timer);
      clearTimeout(expiry);
      document.removeEventListener('visibilitychange', visibility);
      cancel();
    };
  }, [path, period, get, revision]);

  /** @brief Запускает повторное чтение показателей после ошибки. */
  function retry() {
    setResult(undefined);
    setRevision((value) => value + 1);
  }
  return { ...(result?.path === path ? result : {}), retry };
}

/** @brief Объединяет графики доступных ресурсов системы. */
function ResourceCharts({
  view,
  current,
}: {
  view: SystemMetricsView;
  current: SystemSample | null;
}) {
  const [selected, setSelected] = useState<number>();
  const speeds = rates.filter(
    ({ key }) => view.current?.[key] != null || view.points.some((point) => point[key] != null),
  );
  const common = { view, selected, setSelected };
  return (
    <div class="monitor-cards">
      {cards.map(({ key, title, icon, detail }) => (
        <section key={key} class="panel monitor-card" data-resource={key}>
          <ChartTitle title={title} icon={icon} />
          <strong class="monitor-number">
            {current?.[key] == null ? (
              '—'
            ) : (
              <>
                {formatPercent(current[key])}
                <span> %</span>
              </>
            )}
          </strong>
          <div class="monitor-detail">{current ? detail(current) : 'Нет текущих данных'}</div>
          <SystemChart {...common} label={title} fields={[key]} />
        </section>
      ))}
      {speeds.length > 0 && (
        <section class="panel monitor-card monitor-io">
          <div class="monitor-io-head">
            <ChartTitle {...io} />
            <div class="monitor-speeds">
              {speeds.map(({ key, label }) => (
                <div key={key} data-resource={key}>
                  {label} <strong>{current?.[key] == null ? '—' : formatRate(current[key])}</strong>
                </div>
              ))}
            </div>
          </div>
          <SystemChart {...common} label={io.title} fields={speeds.map(({ key }) => key)} />
        </section>
      )}
    </div>
  );
}

/** @brief Управляет выбором периода и обновлением системных показателей. */
export function SystemMonitor({ service, get, homes }: MonitorProps) {
  const [period, setPeriod] = useState<SystemPeriod>('live');
  const [source, setSource] = useState('');
  const home = service === 'cloud' ? homes?.find(({ id }) => id === source) : undefined;
  const prefix = home ? '/homes/' + encodeURIComponent(home.id) + '/hub' : '';
  const path = prefix + systemMetricsPath + '?period=' + period;
  const { view, stale, failed, retry } = useMetrics(path, period, get);
  const current = view?.current;
  const live = period === 'live' && !stale && !!view?.points.length;
  const hub = service === 'hub' || home;
  return (
    <section class="system-monitor" aria-label="Мониторинг">
      <div class="monitor-toolbar">
        <div>
          <h1>
            Мониторинг<span>.</span>
          </h1>
          <div class="monitor-meta">
            <span>
              {hub ? 'Хаб' : 'Облако'}
              {current && systems[current.system] && ' · ' + systems[current.system]}
            </span>
            {current && (
              <span class="monitor-status" data-stale={Boolean(stale)} data-live={live}>
                {live ? (
                  <>
                    <strong>{clock.format(current.at)}</strong>
                    Последняя минута · каждые {liveIntervalMs / 1000} с
                  </>
                ) : (
                  <>
                    {stale ? 'Данные устарели' : 'Обновлено'} · {timestamp.format(current.at)}
                  </>
                )}
              </span>
            )}
            {view?.hostUnavailable && (
              <span class="monitor-status" data-stale="true">
                Нет свежих данных
              </span>
            )}
          </div>
        </div>
        <div class="monitor-controls">
          {service === 'cloud' && !!homes?.length && (
            <select
              aria-label="Источник данных"
              value={home?.id ?? ''}
              onChange={(event) => setSource(event.currentTarget.value)}
            >
              <option value="">Облако</option>
              {homes.map(({ id, name }) => (
                <option key={id} value={id}>
                  Хаб · {name}
                </option>
              ))}
            </select>
          )}
          <div class="monitor-period" role="group" aria-label="Период мониторинга">
            {(Object.keys(periods) as SystemPeriod[]).map((value) => (
              <button
                type="button"
                key={value}
                aria-pressed={period === value}
                onClick={() => setPeriod(value)}
              >
                {periods[value]}
              </button>
            ))}
          </div>
        </div>
      </div>
      {failed ? (
        <div class="panel monitor-message" role="alert">
          Не удалось получить данные {hub ? 'хаба' : 'облака'}.
          <button type="button" class="button secondary" onClick={retry}>
            Повторить
          </button>
        </div>
      ) : !view || (!current && !view.points.length) ? (
        <div class="panel monitor-message" role="status">
          {view?.hostUnavailable
            ? 'Нет показаний. Проверьте службу веб-обновлений FCPLCn.'
            : view
              ? 'Ждём первых показаний. Данные появятся автоматически.'
              : 'Загружаем показания…'}
        </div>
      ) : (
        <>
          <ResourceCharts key={path} view={view} current={stale ? null : view.current} />
          {view.intervalMs >= 60_000 && (
            <p class="monitor-interval">
              На графиках показаны средние значения за каждые {view.intervalMs / 60_000} мин.
            </p>
          )}
        </>
      )}
    </section>
  );
}
