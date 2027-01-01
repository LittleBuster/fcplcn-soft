/**
 * @file history-button.tsx
 * @brief Просмотр истории выбранного термостата.
 */
import { useEffect, useId, useRef, useState } from 'preact/hooks';
import type { ThermostatHistory } from '../../../../shared/thermostat-history.js';
import { api } from '../../api';
import { useHistoryDialog } from '../../hooks/use-history-dialog';
import { Icon } from '../../icons';
import { ThermostatHistoryChart } from './history-chart';
import '../meteo/history.css';
import './history.css';

interface ThermostatRef {
  deviceId: string;
  thermostatId: string;
  name: string;
}

type Period = ThermostatHistory['period'];
type RequestState =
  { period: Period; history: ThermostatHistory } | { period: Period; error: string };

const periods = { day: '24 часа', week: '7 дней' } as const;

/** @brief Сопоставляет историю температуры и уставки выбранного термостата. */
function ThermostatHistoryDialog({
  deviceId,
  thermostatId,
  name,
  onClose,
}: ThermostatRef & { onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const title = useId();
  const [period, setPeriod] = useState<Period>('day');
  const [result, setResult] = useState<RequestState | null>(null);

  useHistoryDialog(dialog);

  useEffect(() => {
    setResult(null);
    const abort = new AbortController();
    const route = `/devices/${encodeURIComponent(deviceId)}/thermostats/${encodeURIComponent(thermostatId)}/history?period=${period}`;
    void api<ThermostatHistory>(route, { signal: abort.signal })
      .then((history) => {
        if (!abort.signal.aborted) setResult({ period, history });
      })
      .catch((error: unknown) => {
        if (!abort.signal.aborted)
          setResult({
            period,
            error: error instanceof Error ? error.message : 'Не удалось загрузить историю.',
          });
      });
    return () => abort.abort();
  }, [deviceId, thermostatId, period]);

  const current = result?.period === period ? result : null;
  const history = current && 'history' in current ? current.history : null;
  const hasData =
    history?.points.some((point) => point.temperatureC !== null) ||
    history?.intervals.some((interval) => interval.setpointC !== null || interval.relayOn !== null);

  return (
    <dialog
      ref={dialog}
      class="meteo-history-dialog thermostat-history-dialog"
      onClose={onClose}
      aria-labelledby={title}
    >
      <header class="meteo-history-heading">
        <div>
          {history ? <p>{history.deviceName}</p> : null}
          <h2 id={title}>{history?.thermostatName || name}</h2>
        </div>
        <button
          type="button"
          class="button secondary small"
          onClick={() => dialog.current?.close()}
        >
          Закрыть
        </button>
      </header>
      <div class="meteo-history-period" role="group" aria-label="Период графика">
        {(['day', 'week'] as const).map((choice) => (
          <button
            type="button"
            key={choice}
            class={`button small${choice === period ? '' : ' secondary'}`}
            aria-pressed={choice === period}
            onClick={() => setPeriod(choice)}
          >
            {periods[choice]}
          </button>
        ))}
      </div>
      {!current ? (
        <p class="meteo-history-status" role="status">
          Загружаем историю термостата…
        </p>
      ) : 'error' in current ? (
        <p class="meteo-history-status inline-error" role="alert">
          {current.error}
        </p>
      ) : history && hasData ? (
        <ThermostatHistoryChart history={history} />
      ) : (
        <p class="meteo-history-status" role="status">
          За этот период данных пока нет.
        </p>
      )}
    </dialog>
  );
}

/** @brief Open recorded thermostat history, including while the PLC is offline. */
export function ThermostatHistoryButton({
  iconOnly = false,
  ...thermostat
}: ThermostatRef & { iconOnly?: boolean }) {
  const [open, setOpen] = useState(false);
  if (!thermostat.thermostatId) return null;
  return (
    <>
      <button
        type="button"
        class={`button secondary small meteo-history-trigger thermostat-history-trigger${iconOnly ? ' thermostat-history-trigger-icon' : ''}`}
        aria-label={iconOnly ? 'График' : undefined}
        title={iconOnly ? 'График работы термостата' : undefined}
        aria-haspopup="dialog"
        onClick={() => setOpen(true)}
      >
        <Icon name="activity" />
        {!iconOnly && 'График'}
      </button>
      {open ? <ThermostatHistoryDialog {...thermostat} onClose={() => setOpen(false)} /> : null}
    </>
  );
}
