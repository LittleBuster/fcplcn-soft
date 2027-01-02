/**
 * @file use-cloud-notifications.ts
 * @brief Inbox refresh and read state for cloud notifications.
 */
import { useEffect, useRef, useState } from 'preact/hooks';
import { api } from '../api';
import { failure } from '../lib/presentation';

export interface CloudNotification {
  id: string;
  homeId: string;
  homeName: string;
  at: string;
  message: string;
  hasPhoto?: boolean;
  read: boolean;
}

interface NotificationList {
  notifications: CloudNotification[];
  unread: number;
  nextBefore?: string;
}

interface InboxSession {
  userId: string;
  request: AbortController;
  reading: AbortController | null;
  marking: boolean;
  cursors: string[];
}

interface InboxState {
  userId: string;
  data: NotificationList | null;
  error: string;
  busy: boolean;
  page: number;
}

/** @brief Refresh the authenticated inbox when its event stream signals a change. */
export function useCloudNotifications(userId: string) {
  const [snapshot, setSnapshot] = useState<InboxState>();
  const active = useRef<InboxSession | null>(null);

  function update(session: InboxSession, patch: Partial<InboxState>) {
    if (active.current === session && !session.request.signal.aborted)
      setSnapshot((current) =>
        current?.userId === session.userId ? { ...current, ...patch } : current,
      );
  }

  async function read(session: InboxSession, cursors = session.cursors) {
    if (session.request.signal.aborted || session.reading) return;
    const request = new AbortController();
    session.reading = request;
    try {
      const load = (before?: string) =>
        api<NotificationList>(
          before ? '/notifications?before=' + encodeURIComponent(before) : '/notifications',
          undefined,
          'GET',
          request.signal,
        );
      let data = await load(cursors.at(-1));
      // Retention or a membership change can remove the boundary while the page is open.
      if (cursors.length && !data.notifications.length && !request.signal.aborted) {
        cursors = [];
        data = await load();
      }
      if (request.signal.aborted) return;
      session.cursors = cursors;
      update(session, { data, page: cursors.length + 1, error: '' });
    } catch (cause) {
      if (!request.signal.aborted) update(session, { error: failure(cause) });
    } finally {
      if (session.reading === request) session.reading = null;
    }
  }

  function refresh() {
    const session = active.current;
    if (session && !session.marking) void read(session);
  }

  useEffect(() => {
    if (!userId) {
      setSnapshot(undefined);
      return;
    }
    const session: InboxSession = {
      userId,
      request: new AbortController(),
      reading: null,
      marking: false,
      cursors: [],
    };
    active.current = session;
    setSnapshot({ userId, data: null, error: '', busy: false, page: 1 });
    refresh();
    const visible = () => {
      if (!document.hidden) refresh();
    };
    const timer = window.setInterval(visible, 12000);
    document.addEventListener('visibilitychange', visible);
    return () => {
      active.current = null;
      session.request.abort();
      session.reading?.abort();
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', visible);
    };
  }, [userId]);

  const state = userId && snapshot?.userId === userId ? snapshot : undefined;
  const unreadIds =
    state?.data?.notifications.filter((row) => !row.read).map((row) => row.id) ?? [];

  /** @brief Change pages without letting a concurrent refresh replace the selected boundary. */
  async function navigate(older: boolean) {
    const session = active.current;
    if (!session || session.userId !== userId || session.marking || state?.busy) return;
    const next = state?.data?.nextBefore;
    if (older && !next) return;
    session.reading?.abort();
    session.reading = null;
    update(session, { busy: true });
    await read(session, older && next ? [...session.cursors, next] : session.cursors.slice(0, -1));
    update(session, { busy: false });
  }

  async function markRead(id?: string) {
    const session = active.current;
    if (!userId || session?.userId !== userId || session.marking) return;
    session.marking = true;
    session.reading?.abort();
    session.reading = null;
    update(session, { busy: true, error: '' });
    try {
      const body = id ? { id } : { ids: unreadIds };
      await api('/notifications/read', body, 'PATCH', session.request.signal);
      await read(session);
    } catch (cause) {
      update(session, { error: failure(cause) });
    } finally {
      session.marking = false;
      update(session, { busy: false });
    }
  }

  return {
    unread: state?.data?.unread ?? 0,
    pageUnread: unreadIds.length,
    page: state?.page ?? 1,
    hasOlder: Boolean(state?.data?.nextBefore),
    navigate,
    notifications: state?.data?.notifications,
    error: state?.error ?? '',
    busy: state?.busy ?? false,
    markRead,
    refresh,
  };
}
