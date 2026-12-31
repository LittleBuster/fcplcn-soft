/**
 * @file admin-users-page.tsx
 * @brief Cloud administrator view for accounts and per-home permissions.
 */
import { useEffect, useRef, useState } from 'preact/hooks';
import type {
  AdminUserUpdate,
  AdminUserView,
  AdminUsersView,
  CloudUser,
} from '../../../shared/api.js';
import { api } from '../api';
import { AdminUserPermissions } from '../components/admin-user-permissions';
import { ChangePasswordDialog } from '../components/change-password-dialog';
import { CreateUserDialog } from '../components/create-user-dialog';
import { Icon } from '../icons';
import { useAvatar } from '../hooks/use-avatar';
import { UserPhoto } from '../components/user-photo';
import { failure } from '../lib/presentation';

/** @brief Edit one account’s role, notification preference and home access. */
function UserCard({
  user,
  homes,
  onSaved,
  onPhotoSaved,
  onChangePassword,
}: {
  user: AdminUserView;
  homes: AdminUsersView['homes'];
  onSaved: (user: AdminUserView) => void;
  onPhotoSaved: (id: string) => void;
  onChangePassword?: (button: HTMLButtonElement) => void;
}) {
  const [draft, setDraft] = useState<AdminUserUpdate>(user);
  const [saving, setSaving] = useState(false);
  const [editingPhoto, setEditingPhoto] = useState(false);
  const photo = useAvatar(user, true);
  const [status, setStatus] = useState<{ error: boolean; message: string }>();
  const pending = useRef<AbortController | null>(null);
  const changed =
    draft.isAdmin !== user.isAdmin ||
    draft.notificationsEnabled !== user.notificationsEnabled ||
    draft.homeIds.length !== user.homeIds.length ||
    draft.homeIds.some((id) => !user.homeIds.includes(id));

  useEffect(() => () => pending.current?.abort(), []);

  function edit(update: Partial<AdminUserUpdate>) {
    setDraft((current) => ({ ...current, ...update }));
    setStatus(undefined);
  }

  async function save() {
    if (pending.current || !changed) return;
    const request = new AbortController();
    pending.current = request;
    setSaving(true);
    setStatus(undefined);
    try {
      const { user: saved } = await api<{ user: AdminUserView }>(
        '/admin/users/' + encodeURIComponent(user.id),
        {
          isAdmin: draft.isAdmin,
          notificationsEnabled: draft.notificationsEnabled,
          homeIds: draft.homeIds,
        },
        'PATCH',
        request.signal,
      );
      if (request.signal.aborted) return;
      setDraft(saved);
      setStatus({ error: false, message: 'Изменения сохранены' });
      onSaved(saved);
    } catch (error) {
      if (!request.signal.aborted) setStatus({ error: true, message: failure(error) });
    } finally {
      pending.current = null;
      if (!request.signal.aborted) setSaving(false);
    }
  }

  return (
    <form
      class="panel card admin-user-card"
      data-admin-user={user.id}
      onSubmit={(event) => {
        event.preventDefault();
        void save();
      }}
    >
      <header class="admin-user-identity">
        <button
          type="button"
          class="person-avatar"
          aria-label={`Фото профиля «${user.name}»`}
          aria-expanded={editingPhoto}
          onClick={() => setEditingPhoto(!editingPhoto)}
        >
          {photo.avatar ? (
            <img src={'data:image/jpeg;base64,' + photo.avatar} alt="" />
          ) : (
            user.name.slice(0, 1).toLocaleUpperCase('ru')
          )}
          <Icon name="pencil" />
        </button>
        <div>
          <h2>{user.name}</h2>
          <span>
            {user.username}
            {user.email && user.email !== user.username ? ` · ${user.email}` : ''}
          </span>
        </div>
        {onChangePassword && (
          <button
            type="button"
            class="button secondary"
            aria-haspopup="dialog"
            disabled={saving}
            onClick={(event) => onChangePassword(event.currentTarget)}
          >
            <Icon name="key" />
            Изменить пароль
          </button>
        )}
      </header>
      {editingPhoto && (
        <UserPhoto name={user.name} photo={photo} onSaved={() => onPhotoSaved(user.id)} />
      )}
      <AdminUserPermissions value={draft} homes={homes} disabled={saving} onChange={edit} />
      <footer class="admin-user-footer">
        {status ? (
          <span class={status.error ? 'admin-user-error' : 'admin-user-saved'} role="status">
            {status.message}
          </span>
        ) : null}
        <button class="button" disabled={!changed || saving}>
          <Icon name="check" />
          {saving ? 'Сохраняем…' : 'Сохранить'}
        </button>
      </footer>
    </form>
  );
}

/** @brief List cloud accounts and coordinate user creation and access updates. */
export function AdminUsersPage({
  onBack,
  onUserSaved,
  currentUser,
  onPasswordChanged,
}: {
  onBack: () => void;
  onUserSaved: (userId: string) => void;
  currentUser: CloudUser | null;
  onPasswordChanged: () => void;
}) {
  const [directory, setDirectory] = useState<AdminUsersView>();
  const [error, setError] = useState('');
  const [attempt, setAttempt] = useState(0);
  const [creating, setCreating] = useState(false);
  const [message, setMessage] = useState('');
  const [passwordTrigger, setPasswordTrigger] = useState<HTMLButtonElement | null>(null);
  const createTrigger = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    const request = new AbortController();
    void api<AdminUsersView>('/admin/users', undefined, 'GET', request.signal)
      .then((value) => {
        if (!request.signal.aborted) setDirectory(value);
      })
      .catch((cause) => {
        if (!request.signal.aborted) setError(failure(cause));
      });
    return () => request.abort();
  }, [attempt]);

  function acceptUser(user: AdminUserView) {
    setDirectory((current) =>
      current
        ? { ...current, users: current.users.map((row) => (row.id === user.id ? user : row)) }
        : current,
    );
    onUserSaved(user.id);
  }

  function userCreated(user: AdminUserView) {
    setDirectory((current) => {
      if (!current) return current;
      const users = current.users.some((row) => row.id === user.id)
        ? current.users.map((row) => (row.id === user.id ? user : row))
        : [...current.users, user];
      return { ...current, users };
    });
    setMessage(`Пользователь «${user.username}» создан`);
  }

  return (
    <>
      <section class="section-heading">
        <h1>Пользователи</h1>
        <div class="admin-users-actions">
          <button
            ref={createTrigger}
            type="button"
            class="button"
            disabled={!directory}
            aria-haspopup="dialog"
            onClick={() => {
              setMessage('');
              setCreating(true);
            }}
          >
            <Icon name="plus" />
            Создать пользователя
          </button>
          <button type="button" class="button secondary" onClick={onBack}>
            <Icon name="back" />К дому
          </button>
        </div>
      </section>
      {message ? (
        <p class="notice success" role="status">
          <Icon name="check" />
          {message}
        </p>
      ) : null}
      {passwordTrigger && currentUser?.isAdmin && (
        <ChangePasswordDialog
          user={currentUser}
          onClose={(changed) => {
            setPasswordTrigger(null);
            passwordTrigger.focus({ preventScroll: true });
            if (changed) {
              setMessage('Пароль изменён. На других устройствах потребуется войти заново.');
              onPasswordChanged();
            }
          }}
        />
      )}
      {creating && directory ? (
        <CreateUserDialog
          homes={directory.homes}
          onClose={() => {
            setCreating(false);
            createTrigger.current?.focus({ preventScroll: true });
          }}
          onCreated={userCreated}
        />
      ) : null}
      {error ? (
        <div class="notice error" role="status">
          {error}
          <button
            type="button"
            class="text-button"
            onClick={() => {
              setError('');
              setAttempt((current) => current + 1);
            }}
          >
            Повторить
          </button>
        </div>
      ) : directory ? (
        <div class="admin-users-grid">
          {directory.users.map((user) => (
            <UserCard
              key={user.id}
              user={user}
              homes={directory.homes}
              onSaved={acceptUser}
              onPhotoSaved={onUserSaved}
              onChangePassword={
                currentUser?.isAdmin && user.id === currentUser.id && user.isAdmin
                  ? (button) => {
                      setMessage('');
                      setPasswordTrigger(button);
                    }
                  : undefined
              }
            />
          ))}
        </div>
      ) : (
        <p role="status">Загружаем пользователей…</p>
      )}
    </>
  );
}
