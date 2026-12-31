/**
 * @file cloud-topbar.tsx
 * @brief Верхняя панель: переход между домами, профиль и выход из облака.
 */
import type { CloudSession, HomeView } from '../../../shared/api.js';
import type { CloudView } from '../app/types';
import { Icon } from '../icons';
import { useAvatar } from '../hooks/use-avatar';

interface CloudTopbarProps {
  session: CloudSession;
  isAdmin: boolean;
  notificationCount?: number;
  homes: HomeView[];
  selected: string;
  view: CloudView;
  setView: (view: CloudView) => void;
  onSelectHome: (id: string) => void;
  onCreateHome: () => void;
  onLogout: () => Promise<void>;
}

/** @brief Display home selection, inbox status and the current account. */
export function CloudTopbar({
  session,
  isAdmin,
  notificationCount,
  homes,
  selected,
  view,
  setView,
  onSelectHome,
  onCreateHome,
  onLogout,
}: CloudTopbarProps) {
  const { avatar } = useAvatar(session.user);
  return (
    <header class="cloud-topbar">
      <a
        class="brand"
        href="/"
        onClick={(event) => {
          event.preventDefault();
          setView('control');
        }}
      >
        <span class="brand-symbol">
          <Icon name="home" />
        </span>
        <span>
          <strong>{session.product.name}</strong>
          <small>Ваш дом в облаке</small>
        </span>
      </a>
      {view === 'monitoring' ? (
        <button class="button secondary monitor-back" onClick={() => setView('control')}>
          <Icon name="back" />К дому
        </button>
      ) : (
        <div class="home-select">
          <Icon name="objects" />
          <label class="sr-only" for="selected-home">
            Выбрать дом
          </label>
          <select
            id="selected-home"
            value={selected}
            onChange={(event) => onSelectHome(event.currentTarget.value)}
          >
            {homes.length ? (
              homes.map((entry) => (
                <option value={entry.id} key={entry.id}>
                  {entry.name}
                </option>
              ))
            ) : (
              <option value="">Нет домов</option>
            )}
          </select>
          {isAdmin ? (
            <button class="icon-button" aria-label="Добавить дом" onClick={onCreateHome}>
              <Icon name="plus" />
            </button>
          ) : null}
        </div>
      )}
      <div class="account-actions">
        {isAdmin && !session.setupRequired ? (
          <button
            type="button"
            class={`icon-button monitor-nav${view === 'monitoring' ? ' active' : ''}`}
            aria-label="Мониторинг"
            aria-current={view === 'monitoring' ? 'page' : undefined}
            title="Мониторинг"
            data-cloud-nav="monitoring"
            onClick={() => setView('monitoring')}
          >
            <Icon name="activity" />
            <span>Мониторинг</span>
          </button>
        ) : null}
        {isAdmin ? (
          <button
            type="button"
            class={`icon-button admin-users-nav${view === 'users' ? ' active' : ''}`}
            aria-label="Пользователи"
            aria-current={view === 'users' ? 'page' : undefined}
            title="Пользователи"
            data-cloud-nav="users"
            onClick={() => setView('users')}
          >
            <Icon name="users" />
          </button>
        ) : null}
        {notificationCount !== undefined ? (
          <button
            type="button"
            class={`icon-button notification-trigger${view === 'notifications' ? ' active' : ''}`}
            aria-label={
              notificationCount > 0
                ? `Уведомления, непрочитанных: ${notificationCount}`
                : 'Уведомления'
            }
            aria-current={view === 'notifications' ? 'page' : undefined}
            title="Уведомления"
            data-cloud-nav="notifications"
            onClick={() => setView('notifications')}
          >
            <Icon name="bell" />
            {notificationCount > 0 ? (
              <span class="notification-count" aria-hidden="true">
                {notificationCount > 99 ? '99+' : notificationCount}
              </span>
            ) : null}
          </button>
        ) : null}
        <button
          class={view === 'account' ? 'account-button active' : 'account-button'}
          aria-label="Профиль и безопасность"
          onClick={() => setView('account')}
        >
          <span class="avatar">
            {avatar ? (
              <img src={'data:image/jpeg;base64,' + avatar} alt="" />
            ) : (
              session.user?.name.slice(0, 1).toLocaleUpperCase('ru')
            )}
          </span>
          <span>{session.user?.name}</span>
        </button>
        <button class="icon-button" aria-label="Выйти из облака" onClick={onLogout}>
          <Icon name="logout" />
        </button>
      </div>
    </header>
  );
}
