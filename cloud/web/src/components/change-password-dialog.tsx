/**
 * @file change-password-dialog.tsx
 * @brief Password change form and feedback for an administrator account.
 */
import { useEffect, useRef, useState } from 'preact/hooks';
import type { CloudUser } from '../../../shared/api.js';
import { api } from '../api';
import { Icon } from '../icons';
import { failure } from '../lib/presentation';

/** @brief Confirm and submit an administrator password change. */
export function ChangePasswordDialog({
  user,
  onClose,
}: {
  user: CloudUser;
  onClose: (changed: boolean) => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const pending = useRef(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    dialog.current?.showModal();
  }, []);

  function close(changed = false) {
    dialog.current?.close();
    onClose(changed);
  }

  async function submit(form: HTMLFormElement) {
    if (pending.current) return;
    const data = new FormData(form);
    const currentPassword = String(data.get('currentPassword'));
    const password = String(data.get('password'));
    const code = String(data.get('code') ?? '').trim();
    if (password.length < 10 || new TextEncoder().encode(password).length > 256) {
      setError('Используйте не менее 10 символов и не более 256 байт.');
      return;
    }
    if (password !== data.get('repeatPassword')) {
      setError('Пароли не совпадают.');
      form.querySelector<HTMLInputElement>('[name=repeatPassword]')?.select();
      return;
    }
    pending.current = true;
    setSaving(true);
    setError('');
    try {
      // Only the active session identifies the account. Permission drafts stay separate.
      await api('/auth/account', { currentPassword, password, ...(code ? { code } : {}) });
    } catch (reason) {
      pending.current = false;
      if (form.isConnected) {
        setSaving(false);
        setError(failure(reason));
      }
      return;
    }
    if (form.isConnected) close(true);
  }

  return (
    <dialog
      class="panel admin-password"
      ref={dialog}
      aria-labelledby="admin-password-heading"
      onCancel={(event) => {
        event.preventDefault();
        if (!pending.current) close();
      }}
    >
      <form
        class="card"
        onSubmit={(event) => {
          event.preventDefault();
          void submit(event.currentTarget);
        }}
      >
        <h2 id="admin-password-heading">
          <Icon name="key" />
          Изменить пароль
        </h2>
        <input type="hidden" name="username" autoComplete="username" value={user.username} />
        <p class="hint">
          Учётная запись «{user.username}». После смены пароля остальные сеансы завершатся.
        </p>
        <label>
          Текущий пароль
          <input
            type="password"
            name="currentPassword"
            autoComplete="current-password"
            placeholder="Оставьте пустым, если пароль не задан"
            maxLength={256}
            disabled={saving}
          />
        </label>
        <label>
          Новый пароль
          <input
            type="password"
            name="password"
            autoComplete="new-password"
            placeholder="Не менее 10 символов"
            minLength={10}
            maxLength={256}
            required
            disabled={saving}
          />
        </label>
        <label>
          Повторите новый пароль
          <input
            type="password"
            name="repeatPassword"
            autoComplete="new-password"
            required
            disabled={saving}
          />
        </label>
        {user.totpEnabled && (
          <label>
            Код подтверждения
            <input
              name="code"
              autoComplete="one-time-code"
              placeholder="Код 2FA или восстановления"
              required
              maxLength={64}
              disabled={saving}
            />
          </label>
        )}
        {error && (
          <p class="row-error" role="alert">
            {error}
          </p>
        )}
        <footer class="admin-user-footer">
          <button type="button" class="button secondary" onClick={() => close()} disabled={saving}>
            Отмена
          </button>
          <button type="submit" class="button" disabled={saving}>
            <Icon name="check" />
            {saving ? 'Сохраняем…' : 'Изменить пароль'}
          </button>
        </footer>
      </form>
    </dialog>
  );
}
