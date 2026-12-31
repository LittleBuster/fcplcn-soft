/**
 * @file device-unlink.tsx
 * @brief Подтверждение удаления PLC из локального хаба.
 */
import { useId, useRef, useState } from 'preact/hooks';
import type { DeviceView } from '../../../shared/types.js';
import { api, jsonBody } from '../api';
import { Icon } from '../icons';
import { deviceName } from '../model';

/** @brief Показывает действие отвязки выбранного ПЛК от хаба. */
export function DeviceUnlink({
  device,
  onUnlinked,
}: {
  device: DeviceView;
  onUnlinked: (deviceId: string, cleanupPending: boolean) => void;
}) {
  const title = useId();
  const dialog = useRef<HTMLDialogElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const cancel = useRef<HTMLButtonElement>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  /** @brief Запрашивает отвязку и сообщает об изменении списка устройств. */
  async function unlink() {
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      const result = await api<{ ok: boolean; cleanupPending?: boolean }>(
        `/devices/${encodeURIComponent(device.id)}/unlink`,
        {
          method: 'POST',
          ...jsonBody({}),
        },
      );
      if (result?.ok !== true) throw new Error('Хаб не подтвердил удаление PLC.');
      onUnlinked(device.id, result.cleanupPending === true);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : 'Не удалось удалить контроллер.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <button
        ref={trigger}
        type="button"
        class="button secondary small device-unlink-button"
        aria-haspopup="dialog"
        onClick={() => {
          setError('');
          dialog.current?.showModal();
          cancel.current?.focus();
        }}
      >
        <Icon name="trash" />
        Удалить контроллер
      </button>
      <dialog
        ref={dialog}
        class="device-unlink-dialog"
        aria-labelledby={title}
        onClose={() => trigger.current?.focus()}
        onCancel={(event) => {
          if (busy) event.preventDefault();
        }}
      >
        <form
          onSubmit={(event) => {
            event.preventDefault();
            void unlink();
          }}
        >
          <h2 id={title}>Удалить «{deviceName(device)}» из хаба?</h2>
          <p>
            Если PLC на связи, хаб снимет его привязку MQTT. Контроллер можно будет снова добавить в
            разделе «Новые устройства», когда он доступен в локальной сети.
          </p>
          <p>
            Хаб очистит сохранённое состояние MQTT и историю этого PLC и приостановит расписания,
            которые его используют. Локальные настройки и автоматика PLC сохранятся.
          </p>
          {error && (
            <p class="inline-error" role="alert">
              {error}
            </p>
          )}
          <div class="device-unlink-actions">
            <button
              ref={cancel}
              type="button"
              class="button secondary"
              disabled={busy}
              onClick={() => dialog.current?.close()}
            >
              Отмена
            </button>
            <button type="submit" class="button secondary device-unlink-button" disabled={busy}>
              <Icon name={busy ? 'refresh' : 'trash'} />
              {busy ? 'Удаляем…' : 'Удалить из хаба'}
            </button>
          </div>
        </form>
      </dialog>
    </>
  );
}
