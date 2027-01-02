/**
 * @file leak-card.tsx
 * @brief Управление краном и отображение состояний датчиков одной зоны протечки.
 */
import { useState } from 'preact/hooks';
import { leakStatus, validLeakRevision, valveCommand } from '../../../shared/leaks.js';
import type { ControllerView, DeviceView } from '../../../shared/types.js';
import { api, jsonBody } from '../api';
import { useConfirmAction } from '../hooks/use-confirm-action';
import { Icon } from '../icons';
import { deviceName, text, type Row } from '../model';
import { canConfigure, canControl } from '../portal';
import './leak-card.css';

/** @brief Показывает состояние датчиков зоны и доступность управления краном. */
export function LeakCard({
  device,
  module,
  item,
  connected,
  controlsBlocked,
  openDevice,
}: {
  device: DeviceView;
  module: ControllerView;
  item: Row;
  connected: boolean;
  controlsBlocked: boolean;
  openDevice?: (id: string) => void;
}) {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const [confirmation, setConfirmation] = useState<{
    observation: string;
    valve: boolean | null;
  }>();
  const id = text(item.id);
  const name = text(item.name, id);
  const fresh = connected && device.online && module.fresh;
  const enabled = module.data.enabled === true;
  const baseRevision = module.data.revision;
  const { closeSequence, latched } = item;
  const observation = JSON.stringify([
    device.id,
    device.bootId,
    device.connectionGeneration,
    module.receivedAt,
    baseRevision,
    closeSequence,
    latched,
    id,
  ]);
  const relayFeedback =
    confirmation?.observation === observation ? confirmation.valve : item.valveOpen;
  const valve = fresh && typeof relayFeedback === 'boolean' ? relayFeedback : null;
  const valveStatus = valve === null ? 'unknown' : valve ? 'open' : 'closed';
  const state = leakStatus({ ...item, valveOpen: valve }, fresh, enabled);
  const canSend = canControl && fresh && device.management?.supported;
  const canOpen =
    canConfigure && !controlsBlocked && validLeakRevision(baseRevision) && state.canOpen;
  const confirmOpen = useConfirmAction(
    device.id,
    device.bootId,
    device.connectionGeneration,
    baseRevision,
    closeSequence,
    latched,
    id,
    canSend,
    canOpen,
    pending,
  );
  const tone = state.alarm
    ? 'error'
    : !fresh
      ? 'unknown'
      : !enabled
        ? 'off'
        : state.dry && item.available === true
          ? 'on'
          : 'error';

  /** @brief Отправляет запрос на открытие или закрытие крана в выбранной зоне. */
  async function setValve(open: boolean) {
    if (pending || !canSend || (open && !canOpen)) return;
    if (
      open &&
      !(await confirmOpen(
        `Открыть воду в зоне «${name}»? Убедитесь, что причина протечки устранена.`,
        'Открыть воду',
        true,
      ))
    )
      return;
    setPending(true);
    setError('');
    try {
      const reply = await api<{ ok?: boolean; revision?: number; items?: Row[] }>(
        `/devices/${encodeURIComponent(device.id)}/service/controllers/leaks/valve`,
        {
          method: 'POST',
          ...jsonBody(valveCommand(id, open, baseRevision, device.bootId, closeSequence)),
        },
      );
      const confirmed = Array.isArray(reply?.items)
        ? reply.items.find((row) => row?.id === id)?.valveOpen
        : undefined;
      if (reply?.ok !== true || confirmed !== open || (open && reply.revision !== baseRevision))
        throw new Error('PLC не подтвердил состояние реле крана.');
      setConfirmation({ observation, valve: confirmed });
    } catch (failure) {
      setConfirmation({ observation, valve: null });
      setError(failure instanceof Error ? failure.message : 'PLC не подтвердил операцию.');
    } finally {
      setPending(false);
    }
  }

  return (
    <article
      class={
        openDevice
          ? `pult-tile pult-kind-leaks pult-state-${tone} leak-card`
          : `equipment-card state-${tone} leak-card`
      }
      data-pult-tile={openDevice ? `${device.id}/leaks/${id}` : undefined}
      data-pult-state={openDevice ? tone : undefined}
      data-controller-kind="leaks"
      data-item-id={id}
    >
      <div class="leak-content" aria-busy={pending}>
        <div class="leak-heading">
          <Icon name={state.alarm ? 'alarm' : 'droplet'} />
          <div>
            <h3>{name}</h3>
            <p class={state.alarm ? 'inline-error' : ''}>{state.caption}</p>
          </div>
        </div>
        {openDevice ? (
          <span class="leak-valve-status" data-leak-valve-status={valveStatus}>
            {valve === null
              ? 'Реле крана · нет данных'
              : `Реле крана ${valve ? 'включено' : 'выключено'}`}
          </span>
        ) : (
          <p>Реле крана · {valve === null ? 'нет данных' : valve ? 'включено' : 'выключено'}</p>
        )}
        <ul class="leak-sensors" aria-label="Датчики протечки">
          {state.sensors.map((sensor) => {
            const latched = fresh && sensor.latched === true && sensor.wet !== true;
            const caption =
              !fresh || sensor.wet === null ? 'Нет данных' : sensor.wet ? 'Вода' : 'Сухо';
            return (
              <li key={text(sensor.id)}>
                <span>{text(sensor.name, text(sensor.inputId))}</span>
                <strong
                  class={
                    fresh && (sensor.wet === true || (openDevice && latched)) ? 'inline-error' : ''
                  }
                >
                  {openDevice && latched ? 'Срабатывал' : caption}
                  {!openDevice && latched ? ' · срабатывал' : ''}
                </strong>
              </li>
            );
          })}
        </ul>
        {fresh && (error || text(item.error)) ? (
          <p class="inline-error" role="status">
            {error || text(item.error)}
          </p>
        ) : null}
        {!openDevice && canControl ? (
          <div class="leak-actions">
            <button
              type="button"
              class="button secondary small"
              data-leak-valve="close"
              disabled={!canSend || pending}
              onClick={() => void setValve(false)}
            >
              Перекрыть воду
            </button>
            {canConfigure ? (
              <button
                type="button"
                class="button secondary small"
                data-leak-valve="open"
                disabled={!canSend || pending || !canOpen}
                onClick={() => void setValve(true)}
              >
                Открыть воду
              </button>
            ) : null}
          </div>
        ) : null}
      </div>
      {openDevice ? (
        <button type="button" class="pult-tile-source" onClick={() => openDevice(device.id)}>
          <span>{deviceName(device)}</span>
          <span>
            Протечки <Icon name="arrow" />
          </span>
        </button>
      ) : null}
    </article>
  );
}
