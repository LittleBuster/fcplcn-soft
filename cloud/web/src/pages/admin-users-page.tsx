import { useEffect, useRef, useState } from 'preact/hooks';
import type { AdminUserUpdate, AdminUserView, AdminUsersView } from '../../../shared/api.js';
import { api } from '../api';
import { AdminUserPermissions } from '../components/admin-user-permissions';
import { CreateUserDialog } from '../components/create-user-dialog';
import { Icon } from '../icons';
import { failure } from '../lib/presentation';

function UserCard({
  user,
  homes,
  onSaved,
}: {
  user: AdminUserView;
  homes: AdminUsersView['homes'];
  onSaved: (user: AdminUserView) => void;
}) {
  const [draft, setDraft] = useState<AdminUserUpdate>(user);
  const [saving, setSaving] = useState(false);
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
        <span class="person-avatar" aria-hidden="true">
          {user.name.slice(0, 1).toLocaleUpperCase('ru')}
        </span>
        <div>
          <h2>{user.name}</h2>
          <span>
            {user.username}
            {user.email && user.email !== user.username ? ` · ${user.email}` : ''}
          </span>
        </div>
      </header>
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

export function AdminUsersPage({
  onBack,
  onUserSaved,
}: {
  onBack: () => void;
  onUserSaved: (userId: string) => void;
}) {
  const [directory, setDirectory] = useState<AdminUsersView>();
  const [error, setError] = useState('');
  const [attempt, setAttempt] = useState(0);
  const [creating, setCreating] = useState(false);
  const [createdMessage, setCreatedMessage] = useState('');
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
    setCreatedMessage(`Пользователь «${user.username}» создан`);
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
              setCreatedMessage('');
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
      {createdMessage ? (
        <p class="notice success" role="status">
          <Icon name="check" />
          {createdMessage}
        </p>
      ) : null}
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
            <UserCard key={user.id} user={user} homes={directory.homes} onSaved={acceptUser} />
          ))}
        </div>
      ) : (
        <p role="status">Загружаем пользователей…</p>
      )}
    </>
  );
}
