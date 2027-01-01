/**
 * @file use-cloud-session.ts
 * @brief Жизненный цикл облачной сессии и очистка доступа после выхода или истечения cookie.
 */
import { useEffect, useRef, useState } from 'preact/hooks';
import type { CloudSession } from '../../../shared/api.js';
import type { CloudLifetime, SessionModel } from '../app/types';
import { api, sessionToken } from '../api';
import { failure } from '../lib/presentation';

interface Options {
  lifetime: CloudLifetime;
  onClear: (resetSelection?: boolean) => void;
  onError: (message: string) => void;
}

/** Не переносит данные прежнего пользователя через повторную авторизацию. */
export function useCloudSession({ lifetime, onClear, onError }: Options): SessionModel {
  const [session, setSession] = useState<CloudSession | null>(null);
  const current = useRef<CloudSession | null>(null);
  const refreshRequest = useRef<AbortController | null>(null);
  const loggingOut = useRef(false);

  function applySession(value: CloudSession) {
    current.current = value;
    sessionToken(value.csrfToken);
    setSession(value);
  }

  function cancelRefresh() {
    refreshRequest.current?.abort();
    refreshRequest.current = null;
  }

  async function refreshSession() {
    if (loggingOut.current) return;
    cancelRefresh();
    const request = new AbortController();
    refreshRequest.current = request;
    try {
      const value = await api<CloudSession>('/session', undefined, 'GET', request.signal);
      if (!lifetime.mounted.current || refreshRequest.current !== request) return;
      if (current.current?.authenticated && current.current.user?.id !== value.user?.id) {
        lifetime.generation.current++;
        onClear(true);
      }
      applySession(value);
    } catch (error) {
      if (!request.signal.aborted) throw error;
    } finally {
      if (refreshRequest.current === request) refreshRequest.current = null;
    }
  }

  useEffect(() => {
    lifetime.mounted.current = true;
    void refreshSession().catch((error) => onError(failure(error)));
    const expired = () => {
      if (loggingOut.current) return;
      lifetime.generation.current++;
      onClear();
      cancelRefresh();
      const previous = current.current;
      if (previous)
        applySession({ ...previous, authenticated: false, user: null, csrfToken: null });
      void refreshSession().catch(() => {});
    };
    window.addEventListener('fcplcn:session-ended', expired);
    return () => {
      lifetime.mounted.current = false;
      cancelRefresh();
      window.removeEventListener('fcplcn:session-ended', expired);
    };
  }, []);

  useEffect(() => {
    if (!session?.authenticated) return;
    const refreshVisible = () => {
      if (!document.hidden && !refreshRequest.current) void refreshSession().catch(() => {});
    };
    const timer = window.setInterval(refreshVisible, 8000);
    document.addEventListener('visibilitychange', refreshVisible);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', refreshVisible);
    };
  }, [session?.authenticated]);

  function acceptSession(value: CloudSession) {
    cancelRefresh();
    applySession(value);
    lifetime.generation.current++;
    onError('');
  }

  async function logout() {
    if (loggingOut.current) return;
    loggingOut.current = true;
    cancelRefresh();
    try {
      await api('/auth/logout', {});
    } finally {
      lifetime.generation.current++;
      onClear(true);
      const previous = current.current;
      if (previous)
        applySession({ ...previous, authenticated: false, user: null, csrfToken: null });
      loggingOut.current = false;
    }
  }

  return { session, refreshSession, acceptSession, logout };
}
