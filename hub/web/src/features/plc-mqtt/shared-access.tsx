/**
 * @file shared-access.tsx
 * @brief Общая учётная запись PLC в локальном MQTT-брокере.
 */
import { useState } from 'preact/hooks';
import { api, jsonBody } from '../../api';

export interface SharedAccount {
  username: string;
}

const endpoint = '/plc-mqtt/shared';
const loginPattern = /^[A-Za-z0-9_-]{1,64}$/;

/** @brief Управляет общей локальной учётной записью для подключения ПЛК. */
export function SharedMqttAccess({
  account,
  simulated,
  busy,
  setBusy,
  onChange,
}: {
  account: SharedAccount | null;
  simulated?: boolean;
  busy: boolean;
  setBusy: (busy: boolean) => void;
  onChange: (account: SharedAccount | null) => void;
}) {
  const [username, setUsername] = useState(account?.username ?? '');
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const login = username.trim();
  const passwordInput = showPassword
    ? ({ type: 'text' } as const)
    : ({ type: 'password' } as const);
  const validLogin = loginPattern.test(login);
  const validPassword =
    password.length >= 8 &&
    new TextEncoder().encode(password).length <= 128 &&
    !/[\x00-\x1f\x7f]/.test(password);

  /** @brief Обновляет общую учётную запись или отключает её использование. */
  async function change(disable = false) {
    if (busy || (disable ? !account : !validLogin || !validPassword)) return;
    if (account) {
      const action = disable ? 'Выключить общий доступ MQTT' : 'Заменить общие учётные данные MQTT';
      const question = simulated ? `${action} в демо?` : `${action}?`;
      const consequence = disable
        ? 'Контроллеры с общим логином отключатся.'
        : 'Контроллеры с общим логином отключатся до обновления настроек.';
      if (!window.confirm(simulated ? question : `${question} ${consequence}`)) return;
    }
    setBusy(true);
    setError('');
    setNotice('');
    try {
      if (disable) {
        await api<{ ok: true }>(`${endpoint}/disable`, { method: 'POST', ...jsonBody({}) });
        onChange(null);
        setUsername('');
      } else {
        const next = await api<SharedAccount>(endpoint, {
          method: 'POST',
          ...jsonBody({ username: login, password }),
        });
        onChange(next);
        setUsername(next.username);
        setNotice('Учётные данные сохранены.');
      }
      setPassword('');
      setShowPassword(false);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : 'Не удалось сохранить общий доступ.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <section class="plc-mqtt-shared" aria-label="Общий доступ MQTT">
      <p class="plc-mqtt-state" role="status">
        {account ? (
          <>
            Включён для <code>{account.username}</code>
          </>
        ) : (
          'Общий доступ выключен.'
        )}
      </p>
      <p>
        Введите одинаковые логин и пароль на всех PLC, которым нужен общий доступ. Карточки
        останутся отдельными по <code>deviceId</code>. Индивидуальные учётные записи действуют
        одновременно с общей.
      </p>
      <form
        class="plc-mqtt-form"
        onSubmit={(event) => {
          event.preventDefault();
          void change();
        }}
      >
        <label>
          Общий логин
          <input
            value={username}
            maxLength={64}
            autoCapitalize="none"
            autoComplete="off"
            spellcheck={false}
            aria-invalid={Boolean(login && !validLogin)}
            disabled={busy}
            onInput={(event) => setUsername(event.currentTarget.value)}
            required
          />
        </label>
        {login && !validLogin && <p>Введите латинские буквы, цифры, дефис или подчёркивание.</p>}
        <label>
          {account ? 'Новый общий пароль' : 'Общий пароль'}
          <input
            {...passwordInput}
            value={password}
            minLength={8}
            maxLength={128}
            autoComplete="new-password"
            spellcheck={false}
            autoCapitalize="none"
            aria-invalid={Boolean(password && !validPassword)}
            disabled={busy}
            onInput={(event) => setPassword(event.currentTarget.value)}
            required
          />
        </label>
        {password && !validPassword && (
          <p>Пароль должен содержать от 8 символов и занимать до 128 байт.</p>
        )}
        <div class="plc-mqtt-shared-actions">
          <button
            type="button"
            class="button secondary small"
            disabled={busy}
            onClick={() => setShowPassword(!showPassword)}
          >
            {showPassword ? 'Скрыть пароль' : 'Показать пароль'}
          </button>
          <button type="submit" class="button" disabled={busy || !validLogin || !validPassword}>
            {account ? 'Сохранить общий доступ' : 'Включить общий доступ'}
          </button>
        </div>
        <p>После сохранения пароль скрывается. При необходимости задайте новый.</p>
      </form>
      {account && (
        <button
          type="button"
          class="button secondary small"
          disabled={busy}
          onClick={() => void change(true)}
        >
          Выключить общий доступ
        </button>
      )}
      {busy && <p role="status">Применяем настройки MQTT…</p>}
      {notice && <p role="status">{notice}</p>}
      {error && (
        <p class="inline-error" role="alert">
          {error}
        </p>
      )}
    </section>
  );
}
