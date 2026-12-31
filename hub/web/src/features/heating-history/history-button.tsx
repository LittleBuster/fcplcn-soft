/**
 * @file history-button.tsx
 * @brief Open recorded Heating history for the selected controller.
 */
import { useEffect, useId, useRef, useState } from 'preact/hooks';
import type { HeatingHistory } from '../../../../shared/heating-history.js';
import { api } from '../../api';
import { useHistoryDialog } from '../../hooks/use-history-dialog';
import { Icon } from '../../icons';
import { HeatingHistoryPanels, type HeatingPanel } from './history-panels';
import '../meteo/history.css';
import './history.css';

type Period = HeatingHistory['period'];
type RequestState = { period: Period; history: HeatingHistory } | { period: Period; error: string };
const periods = { day: '24 часа', week: '7 дней' } as const;

/** @brief Загружает историю контуров и работы отопления за выбранный период. */
function HeatingHistoryDialog({
  deviceId,
  name,
  onClose,
}: {
  deviceId: string;
  name: string;
  onClose: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const title = useId();
  const [period, setPeriod] = useState<Period>('day');
  const [panel, setPanel] = useState<HeatingPanel>('boiler');
  const [result, setResult] = useState<RequestState | null>(null);

  useHistoryDialog(dialog);

  useEffect(() => {
    setResult(null);
    const abort = new AbortController();
    const route = `/devices/${encodeURIComponent(deviceId)}/heating/history?period=${period}`;
    void api<HeatingHistory>(route, { signal: abort.signal })
      .then((history) => {
        if (!abort.signal.aborted) setResult({ period, history });
      })
      .catch((error: unknown) => {
        if (!abort.signal.aborted)
          setResult({
            period,
            error:
              error instanceof Error ? error.message : 'Не удалось загрузить историю отопления.',
          });
      });
    return () => abort.abort();
  }, [deviceId, period]);

  const current = result?.period === period ? result : null;
  const history = current && 'history' in current ? current.history : null;
  return (
    <dialog
      ref={dialog}
      class="meteo-history-dialog heating-history-dialog"
      onClose={onClose}
      aria-labelledby={title}
    >
      <header class="meteo-history-heading">
        <div>
          <p>{history?.deviceName || name}</p>
          <h2 id={title}>Графики отопления</h2>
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
            key={choice}
            type="button"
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
          Загружаем историю отопления…
        </p>
      ) : 'error' in current ? (
        <p class="meteo-history-status inline-error" role="alert">
          {current.error}
        </p>
      ) : history ? (
        <>
          {history.demo && (
            <p class="meteo-history-caption heating-history-demo">Демонстрационные данные</p>
          )}
          <HeatingHistoryPanels history={history} panel={panel} setPanel={setPanel} />
        </>
      ) : null}
    </dialog>
  );
}

/** @brief Открывает историю отопления для выбранного ПЛК. */
export function HeatingHistoryButton({
  deviceId,
  name,
  footer = false,
  iconOnly = false,
}: {
  deviceId: string;
  name: string;
  footer?: boolean;
  iconOnly?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  return (
    <>
      <button
        ref={trigger}
        type="button"
        class={
          footer
            ? 'heating-history-trigger heating-history-trigger-footer'
            : 'button secondary small heating-history-trigger'
        }
        data-heating-history-trigger
        aria-label="Графики отопления"
        title={iconOnly ? 'Графики отопления' : undefined}
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={() => setOpen(true)}
      >
        <Icon name="activity" />
        {!iconOnly && 'Графики'}
      </button>
      {open && (
        <HeatingHistoryDialog
          deviceId={deviceId}
          name={name}
          onClose={() => {
            setOpen(false);
            trigger.current?.focus({ preventScroll: true });
          }}
        />
      )}
    </>
  );
}
