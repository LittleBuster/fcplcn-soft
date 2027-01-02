/**
 * @file notifications-page.tsx
 * @brief Cloud notifications grouped by day, including alarm photo previews.
 */
import { useEffect, useRef, useState } from 'preact/hooks';
import { api } from '../api';
import { Icon } from '../icons';
import type { CloudNotification, useCloudNotifications } from '../hooks/use-cloud-notifications';

/** @brief Group inbox entries by local calendar day. */
function notificationsByDay(notifications: CloudNotification[]) {
  const groups = new Map<string, CloudNotification[]>();
  for (const notification of notifications) {
    const day = new Date(notification.at).toLocaleDateString('ru-RU', { dateStyle: 'long' });
    const existing = groups.get(day);
    if (existing) existing.push(notification);
    else groups.set(day, [notification]);
  }
  return groups;
}

/** @brief Load the protected photo for a selected alarm. */
function AlarmPhoto({ id }: { id: string }) {
  const [open, setOpen] = useState(false);
  const [jpeg, setJpeg] = useState('');
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    if (!open) return;
    const request = new AbortController();
    api<{ jpeg: string }>(`/notifications/${id}/photo`, undefined, 'GET', request.signal)
      .then(({ jpeg }) => {
        if (typeof jpeg !== 'string' || !jpeg.startsWith('/9j/')) throw new Error();
        if (!request.signal.aborted) setJpeg(jpeg);
      })
      .catch(() => {
        if (!request.signal.aborted) setFailed(true);
      });
    return () => request.abort();
  }, [open, id]);

  return (
    <div class="alarm-photo">
      <button
        type="button"
        class="text-button"
        aria-expanded={open}
        onClick={() => {
          setJpeg('');
          setFailed(false);
          setOpen(!open);
        }}
      >
        <Icon name="camera" />
        {open ? 'Скрыть снимок' : 'Фото при тревоге'}
      </button>
      {open &&
        (failed ? (
          <p role="status">Снимок недоступен</p>
        ) : jpeg ? (
          <img
            alt="Кадр с камеры в момент тревоги"
            src={'data:image/jpeg;base64,' + jpeg}
            onError={() => setFailed(true)}
          />
        ) : (
          <p role="status">Загружаем снимок…</p>
        ))}
    </div>
  );
}

/** @brief Render grouped notifications and user read controls. */
export function NotificationsPage({
  inbox,
  onBack,
}: {
  inbox: ReturnType<typeof useCloudNotifications>;
  onBack: () => void;
}) {
  const heading = useRef<HTMLElement>(null);
  const move = async (older: boolean) => {
    await inbox.navigate(older);
    heading.current?.scrollIntoView({ block: 'start' });
  };
  const pagination = () =>
    inbox.hasOlder || inbox.page > 1 ? (
      <div class="notification-pages">
        <button
          type="button"
          class="button secondary"
          disabled={inbox.busy || inbox.page === 1}
          onClick={() => void move(false)}
        >
          Новее
        </button>
        <span>
          Страница {inbox.page} · Непрочитанных {inbox.unread}
        </span>
        <button
          type="button"
          class="button secondary"
          disabled={inbox.busy || !inbox.hasOlder}
          onClick={() => void move(true)}
        >
          Ранее
        </button>
      </div>
    ) : null;
  return (
    <>
      <section class="section-heading notifications-heading" ref={heading}>
        <h1>Уведомления</h1>
        <div>
          {inbox.pageUnread > 0 ? (
            <button
              type="button"
              class="button"
              disabled={inbox.busy}
              onClick={() => void inbox.markRead()}
            >
              <Icon name="check" />
              {inbox.hasOlder || inbox.page > 1
                ? 'Отметить страницу прочитанной'
                : 'Отметить все прочитанными'}
            </button>
          ) : null}
          <button type="button" class="button secondary" onClick={onBack}>
            <Icon name="back" />К дому
          </button>
        </div>
      </section>
      {pagination()}
      {inbox.error ? (
        <div class="notice error" role="status">
          {inbox.error}
          <button type="button" class="text-button" onClick={inbox.refresh} disabled={inbox.busy}>
            Обновить
          </button>
        </div>
      ) : null}
      {!inbox.notifications && !inbox.error ? <p role="status">Загружаем уведомления…</p> : null}
      {inbox.notifications?.length === 0 ? (
        <section class="panel empty-state compact">
          <Icon name="bell" />
          <h2>Пока нет уведомлений</h2>
        </section>
      ) : null}
      {inbox.notifications &&
        Array.from(notificationsByDay(inbox.notifications), ([day, notifications]) => (
          <section class="notifications-group" key={day}>
            <h2>{day}</h2>
            <ul>
              {notifications.map((notice) => (
                <li
                  class={`panel notification-row${notice.read ? '' : ' unread'}`}
                  data-cloud-notification={notice.id}
                  key={notice.id}
                >
                  <div class="notification-meta">
                    <strong>
                      <Icon name="home" />
                      {notice.homeName}
                    </strong>
                    <time dateTime={notice.at}>
                      {new Date(notice.at).toLocaleTimeString('ru-RU', { timeStyle: 'short' })}
                    </time>
                    {!notice.read ? <span class="notification-new">Новое</span> : null}
                  </div>
                  <p>{notice.message}</p>
                  {notice.hasPhoto && <AlarmPhoto id={notice.id} />}
                  {!notice.read ? (
                    <button
                      type="button"
                      class="text-button"
                      disabled={inbox.busy}
                      onClick={() => void inbox.markRead(notice.id)}
                    >
                      Отметить прочитанным
                    </button>
                  ) : null}
                </li>
              ))}
            </ul>
          </section>
        ))}
      {(inbox.notifications?.length ?? 0) > 8 && pagination()}
    </>
  );
}
