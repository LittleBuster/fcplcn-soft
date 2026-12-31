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
}

interface InboxSession {
  userId: string;
  request: AbortController;
  reading: AbortController | null;
  marking: boolean;
}

interface InboxState {
  userId: string;
  data: NotificationList | null;
  error: string;
  busy: boolean;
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

  async function read(session: InboxSession) {
    if (session.request.signal.aborted || session.reading) return;
    const request = new AbortController();
    session.reading = request;
    try {
      const data = await api<NotificationList>('/notifications', undefined, 'GET', request.signal);
      if (!request.signal.aborted) update(session, { data, error: '' });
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
    };
    active.current = session;
    setSnapshot({ userId, data: null, error: '', busy: false });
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

  async function markRead(id?: string) {
    const session = active.current;
    if (!userId || session?.userId !== userId || session.marking) return;
    session.marking = true;
    session.reading?.abort();
    session.reading = null;
    update(session, { busy: true, error: '' });
    try {
      await api('/notifications/read', id ? { id } : {}, 'PATCH', session.request.signal);
      await read(session);
    } catch (cause) {
      update(session, { error: failure(cause) });
    } finally {
      session.marking = false;
      update(session, { busy: false });
    }
  }

  const state = userId && snapshot?.userId === userId ? snapshot : undefined;
  return {
    unread: state?.data?.unread ?? 0,
    notifications: state?.data?.notifications,
    error: state?.error ?? '',
    busy: state?.busy ?? false,
    markRead,
    refresh,
  };
}
