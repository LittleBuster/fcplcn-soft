/**
 * @file settings.tsx
 * @brief Учётные записи локального MQTT-брокера для подключения PLC.
 */
import { useEffect, useId, useRef, useState } from 'preact/hooks';
import type { DeviceView } from '../../../../shared/types.js';
import { api, jsonBody } from '../../api';
import { Icon } from '../../icons';
import { SharedMqttAccess, type SharedAccount } from './shared-access';
import './settings.css';

interface MqttAccounts {
  enabled: boolean;
  simulated?: boolean;
  port: number;
  accounts: string[];
  shared: SharedAccount | null;
}

interface PlcMqttCredentials {
  deviceId: string;
  username: string;
  password: string;
}

const endpoint = '/plc-mqtt';

/** @brief Управляет доступом выбранного ПЛК к локальному MQTT-брокеру. */
function PlcMqttDialog({ devices, onClose }: { devices: DeviceView[]; onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const passwordInput = useRef<HTMLInputElement>(null);
  const title = useId();
  const [settings, setSettings] = useState<MqttAccounts | null>(null);
  const [mode, setMode] = useState<'individual' | 'shared'>('shared');
  const [deviceId, setDeviceId] = useState('');
  const [credentials, setCredentials] = useState<PlcMqttCredentials | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [copyStatus, setCopyStatus] = useState('');
  const selected = settings?.accounts.includes(deviceId) ?? false;

  useEffect(() => {
    const element = dialog.current;
    const abort = new AbortController();
    element?.showModal();
    void api<MqttAccounts>(endpoint, { signal: abort.signal })
      .then((result) => {
        if (!abort.signal.aborted) setSettings(result);
      })
      .catch((failure: unknown) => {
        if (!abort.signal.aborted)
          setError(
            failure instanceof Error ? failure.message : 'Не удалось загрузить учётные записи.',
          );
      });
    return () => {
      abort.abort();
      if (element?.open) element.close();
    };
  }, []);

  /** @brief Переключает выбранный ПЛК и очищает сведения предыдущей учётной записи. */
  function selectDevice(id: string) {
    setDeviceId(id);
    setCredentials(null);
    setCopyStatus('');
    setError('');
  }

  /** @brief Меняет режим настройки доступа к брокеру. */
  function selectMode(next: typeof mode) {
    setMode(next);
    setError('');
  }

  /** @brief Запрашивает замену пароля выбранного ПЛК после подтверждения. */
  async function rotatePassword() {
    if (!settings?.enabled || !selected || busy) return;
    if (
      !window.confirm(
        settings.simulated
          ? `Сменить пароль PLC ${deviceId} в демо?`
          : `Сменить пароль PLC ${deviceId}? Для восстановления связи сохраните новый пароль во вкладке «Хаб» на контроллере.`,
      )
    )
      return;
    setBusy(true);
    setCredentials(null);
    setError('');
    setCopyStatus('');
    try {
      const result = await api<PlcMqttCredentials>(endpoint, {
        method: 'POST',
        ...jsonBody({ deviceId, replace: true }),
      });
      setCredentials(result);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : 'Не удалось сменить пароль.');
    } finally {
      setBusy(false);
    }
  }

  /** @brief Копирует выданный пароль в буфер обмена по запросу пользователя. */
  async function copyPassword(password: string) {
    try {
      if (navigator.clipboard) {
        await navigator.clipboard.writeText(password);
        setCopyStatus('Пароль скопирован.');
        return;
      }
    } catch {
      // Clipboard may be unavailable when the hub is opened over local HTTP.
    }
    const input = passwordInput.current;
    if (!input) return;
    input.focus();
    input.select();
    let copied = false;
    try {
      copied = document.execCommand('copy');
    } catch {
      // The selected value is available for manual copying.
    }
    setCopyStatus(copied ? 'Пароль скопирован.' : 'Скопируйте выделенный пароль.');
  }

  return (
    <dialog
      ref={dialog}
      class="plc-mqtt-dialog"
      onClose={onClose}
      onCancel={(event) => {
        if (busy) event.preventDefault();
      }}
      aria-labelledby={title}
    >
      <header>
        <h2 id={title}>
          <Icon name="key" /> Доступ PLC к MQTT
        </h2>
        <button
          type="button"
          class="button secondary small"
          disabled={busy}
          onClick={() => dialog.current?.close()}
        >
          Закрыть
        </button>
      </header>
      {!settings && !error && <p role="status">Загружаем учётные записи…</p>}
      {settings && !settings.enabled && (
        <p role="status">В этой установке управление MQTT из веб-панели недоступно.</p>
      )}
      {settings?.enabled && (
        <>
          {settings.simulated && (
            <p class="hint">Учётные данные сохраняются в демо. Виртуальные PLC уже подключены.</p>
          )}
          {mode === 'shared' && (
            <p>
              {settings.simulated
                ? 'Для реального подключения откройте'
                : 'В веб-панели PLC откройте'}{' '}
              вкладку «Хаб» и укажите локальный IP хаба, порт <strong>{settings.port}</strong> и
              выбранные здесь учётные данные.
            </p>
          )}
          <div class="plc-mqtt-modes" role="group" aria-label="Учётные записи MQTT">
            <button
              type="button"
              class={mode === 'shared' ? 'button small' : 'button secondary small'}
              aria-pressed={mode === 'shared'}
              disabled={busy}
              onClick={() => selectMode('shared')}
            >
              Общий доступ
            </button>
            <button
              type="button"
              class={mode === 'individual' ? 'button small' : 'button secondary small'}
              aria-pressed={mode === 'individual'}
              disabled={busy}
              onClick={() => selectMode('individual')}
            >
              Отдельные учётные записи
            </button>
          </div>
          {mode === 'shared' ? (
            <SharedMqttAccess
              account={settings.shared}
              simulated={settings.simulated}
              busy={busy}
              setBusy={setBusy}
              onChange={(shared) => setSettings({ ...settings, shared })}
            />
          ) : (
            <div class="plc-mqtt-individual">
              <p class="hint">
                Добавляйте PLC в разделе «Новые устройства». Хаб сам создаст учётную запись MQTT и
                передаст её контроллеру.
              </p>
              {settings.accounts.length ? (
                <section aria-label="Учётные записи PLC">
                  <h3>Учётные записи PLC</h3>
                  <ul class="plc-mqtt-accounts">
                    {settings.accounts.map((id) => (
                      <li key={id}>
                        <button
                          type="button"
                          class={deviceId === id ? 'button small' : 'button secondary small'}
                          aria-pressed={deviceId === id}
                          title={devices.find((device) => device.id === id)?.name}
                          disabled={busy}
                          onClick={() => selectDevice(id)}
                        >
                          {id}
                        </button>
                      </li>
                    ))}
                  </ul>
                </section>
              ) : (
                <p>Отдельных учётных записей пока нет.</p>
              )}
              {selected && (
                <button
                  type="button"
                  class="button secondary"
                  disabled={busy}
                  onClick={() => void rotatePassword()}
                >
                  <Icon name="key" />
                  {busy ? 'Сохраняем…' : 'Сменить пароль'}
                </button>
              )}
              {credentials && (
                <section class="plc-mqtt-credentials" aria-label="Данные для подключения PLC">
                  <p role="status">
                    Сохраните пароль во вкладке «Хаб» на PLC. После закрытия он больше не
                    показывается.
                  </p>
                  <p class="plc-mqtt-username">
                    Логин MQTT <code>{credentials.username}</code>
                  </p>
                  <label>
                    Пароль MQTT
                    <input
                      ref={passwordInput}
                      value={credentials.password}
                      autoComplete="off"
                      spellcheck={false}
                      readOnly
                    />
                  </label>
                  <button
                    type="button"
                    class="button secondary"
                    onClick={() => void copyPassword(credentials.password)}
                  >
                    <Icon name="copy" /> Скопировать пароль
                  </button>
                  {copyStatus && <p role="status">{copyStatus}</p>}
                </section>
              )}
            </div>
          )}
        </>
      )}
      {error && (
        <p class="inline-error" role="alert">
          {error}
        </p>
      )}
    </dialog>
  );
}

/** @brief Открывает настройки, даже когда к хабу ещё не подключён ни один PLC. */
export function PlcMqttSettings({ devices }: { devices: DeviceView[] }) {
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  return (
    <>
      <button
        ref={trigger}
        type="button"
        class="button secondary small"
        aria-haspopup="dialog"
        onClick={() => setOpen(true)}
      >
        <Icon name="key" /> Доступ MQTT
      </button>
      {open && (
        <PlcMqttDialog
          devices={devices}
          onClose={() => {
            setOpen(false);
            trigger.current?.focus({ preventScroll: true });
          }}
        />
      )}
    </>
  );
}
