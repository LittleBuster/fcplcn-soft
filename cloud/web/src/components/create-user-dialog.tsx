/**
 * @file create-user-dialog.tsx
 * @brief Account creation dialog with initial home permissions.
 */
import { useEffect, useRef, useState } from 'preact/hooks';
import type {
  AdminUserCreate,
  AdminUserUpdate,
  AdminUserView,
  AdminUsersView,
} from '../../../shared/api.js';
import { api } from '../api';
import { Icon } from '../icons';
import { failure } from '../lib/presentation';
import { AdminUserPermissions } from './admin-user-permissions';

/** @brief Submit initial credentials and home grants for a new account. */
export function CreateUserDialog({
  homes,
  onClose,
  onCreated,
}: {
  homes: AdminUsersView['homes'];
  onClose: () => void;
  onCreated: (user: AdminUserView) => void;
}) {
  const [permissions, setPermissions] = useState<AdminUserUpdate>({
    isAdmin: false,
    notificationsEnabled: true,
    homeIds: [],
  });
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const dialog = useRef<HTMLDialogElement>(null);
  const login = useRef<HTMLInputElement>(null);
  const pending = useRef<AbortController | null>(null);

  useEffect(() => {
    dialog.current?.showModal();
    login.current?.focus({ preventScroll: true });
    return () => pending.current?.abort();
  }, []);

  function dismiss() {
    dialog.current?.close();
    onClose();
  }

  async function create(form: HTMLFormElement) {
    if (pending.current) return;
    const data = new FormData(form);
    const username = String(data.get('username')).trim();
    const password = String(data.get('password'));
    const name = String(data.get('name')).trim();
    const encoder = new TextEncoder();
    if (!/^[A-Za-z0-9][A-Za-z0-9._@+-]{0,253}$/.test(username)) {
      setError(
        'Начните логин с латинской буквы или цифры. Длина до 254 символов, допустимы . _ @ + -.',
      );
      login.current?.focus();
      return;
    }
    if ((password && password.length < 10) || encoder.encode(password).length > 256) {
      setError('Пароль должен быть пустым или содержать от 10 символов до 256 байт.');
      return;
    }
    if (encoder.encode(name).length > 96) {
      setError('Имя для отображения должно занимать до 96 байт.');
      return;
    }

    const body: AdminUserCreate = {
      ...permissions,
      username: username.toLowerCase(),
      password,
      ...(name ? { name } : {}),
    };
    const request = new AbortController();
    pending.current = request;
    setSaving(true);
    setError('');
    try {
      const { user } = await api<{ user: AdminUserView }>(
        '/admin/users',
        body,
        'POST',
        request.signal,
      );
      if (request.signal.aborted) return;
      onCreated(user);
      dismiss();
    } catch (cause) {
      if (!request.signal.aborted) setError(failure(cause));
    } finally {
      pending.current = null;
      if (!request.signal.aborted) setSaving(false);
    }
  }

  return (
    <dialog
      ref={dialog}
      class="panel admin-create-user"
      aria-labelledby="create-user-heading"
      onCancel={(event) => {
        event.preventDefault();
        if (!pending.current) dismiss();
      }}
    >
      <form
        class="card"
        onSubmit={(event) => {
          event.preventDefault();
          void create(event.currentTarget);
        }}
      >
        <h2 id="create-user-heading">
          <Icon name="users" />
          Создать пользователя
        </h2>
        <fieldset class="admin-create-credentials" disabled={saving}>
          <label>
            Логин
            <input ref={login} name="username" required autoComplete="off" />
          </label>
          <label>
            Пароль
            <input
              type="password"
              name="password"
              autoComplete="new-password"
              aria-describedby="create-user-password-hint"
              maxLength={256}
            />
          </label>
          <p id="create-user-password-hint" class="hint">
            Пароль может быть пустым. Для непустого пароля минимум 10 символов.
          </p>
          <label class="admin-create-name">
            Имя для отображения
            <input name="name" autoComplete="off" maxLength={96} placeholder="По умолчанию логин" />
          </label>
        </fieldset>
        <AdminUserPermissions
          value={permissions}
          homes={homes}
          disabled={saving}
          onChange={(update) => setPermissions((current) => ({ ...current, ...update }))}
        />
        {error ? (
          <p class="row-error" role="alert">
            {error}
          </p>
        ) : null}
        <footer class="admin-user-footer">
          <button type="button" class="button secondary" disabled={saving} onClick={dismiss}>
            Отмена
          </button>
          <button type="submit" class="button" disabled={saving}>
            <Icon name="check" />
            {saving ? 'Создаём…' : 'Создать'}
          </button>
        </footer>
      </form>
    </dialog>
  );
}
