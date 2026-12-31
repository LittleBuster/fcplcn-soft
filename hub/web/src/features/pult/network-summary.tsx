/**
 * @file network-summary.tsx
 * @brief Количество доступных ПЛК и переход к истории связи.
 */
import { useId, useRef, useState } from 'preact/hooks';
import type { HubSnapshot } from '../../../../shared/types.js';
import { useHistoryDialog } from '../../hooks/use-history-dialog';
import { Icon } from '../../icons';
import { DeviceConnectionHistory } from '../activity/connection-history';
import './network-summary.css';

/** @brief Считает доступные ПЛК и открывает историю соединений. */
export function PultNetworkSummary({
  snapshot,
  connected,
}: {
  snapshot: HubSnapshot;
  connected: boolean;
}) {
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const dialog = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const countId = useId();
  const statusId = useId();

  useHistoryDialog(dialog, open);

  const online = connected
    ? snapshot.devices.filter((device) => device.online && device.status === 'online').length
    : 0;
  return (
    <>
      <section
        class="pult-summary-card pult-summary-network pult-summary-with-chart"
        aria-label="Связь с устройствами"
      >
        <span class="pult-summary-icon">
          <Icon name="wifi" />
        </span>
        <span class="pult-network-content">
          <span class="pult-summary-label">Устройства</span>
          <strong id={countId}>
            {online}
            <span class="pult-summary-total"> / {snapshot.devices.length}</span>
          </strong>
          <small id={statusId}>
            {!connected
              ? 'Управление недоступно'
              : online === snapshot.devices.length && online > 0
                ? 'Все устройства на связи'
                : 'На связи с хабом'}
          </small>
        </span>
        <button
          ref={trigger}
          type="button"
          class="button secondary small pult-network-trigger"
          aria-label="Графики связи"
          aria-describedby={`${countId} ${statusId}`}
          aria-haspopup="dialog"
          title="Графики связи"
          onClick={() => setOpen(true)}
        >
          <Icon name="activity" />
        </button>
      </section>
      {open && (
        <dialog
          ref={dialog}
          class="pult-summary-dialog pult-network-dialog"
          aria-labelledby={titleId}
          onClose={() => {
            setOpen(false);
            trigger.current?.focus({ preventScroll: true });
          }}
        >
          <header class="pult-summary-dialog-header">
            <h2 id={titleId}>
              <Icon name="activity" />
              Графики связи
            </h2>
            <button
              type="button"
              class="button secondary small"
              onClick={() => dialog.current?.close()}
            >
              Закрыть
            </button>
          </header>
          <DeviceConnectionHistory
            devices={snapshot.devices}
            outages={snapshot.outages ?? []}
            now={snapshot.now}
            titleId={titleId}
          />
        </dialog>
      )}
    </>
  );
}
