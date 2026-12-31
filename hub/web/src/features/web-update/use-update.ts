/**
 * @file use-update.ts
 * @brief Проверка службы обновления и ожидание того же задания после перезапуска.
 */
import { useEffect, useRef, useState } from 'preact/hooks';
import type { WebUpdate } from '../../../../shared/web-update.js';

const endpoint = '/system/update';
const reconnectTimeout = 20 * 60_000;
const updateTimeout = 60 * 60_000;
type Action = 'install' | 'check' | 'reconnect';
export type UpdateApi = (path: string, body: unknown, signal: AbortSignal) => Promise<WebUpdate>;
interface Job {
  version: string;
  id?: string;
  started: number;
}

/** @brief Сопоставляет установленную версию и завершившееся задание обновления. */
function released(next: WebUpdate, job: Job) {
  // Когда вкладка была скрыта, служба уже могла завершить проверку следующей версии.
  if (next.current !== job.version) return false;
  if (next.status === 'done') return !job.id || job.id === next.job;
  return next.status === 'current' || next.status === 'available';
}

/** @brief При потере связи повторяется только чтение статуса. Повторный запуск требует подтверждения. */
export function useUpdate(api: UpdateApi, onUpdated?: () => void) {
  const [update, setUpdate] = useState<WebUpdate>();
  const [sending, setSending] = useState<Action>();
  const [waiting, setWaiting] = useState(false);
  const [reconnecting, setReconnecting] = useState(false);
  const [interrupted, setInterrupted] = useState('');
  const [error, setError] = useState('');
  const request = useRef<
    (action: Action, version?: string, password?: string, code?: string) => void
  >(() => {});

  useEffect(() => {
    let active: AbortController | undefined;
    let timer: number;
    let job: Job | undefined;
    let disconnectedAt = 0;
    let suspended = false;

    /** @brief Отмечает перерыв связи во время перезапуска службы. */
    function disconnected() {
      disconnectedAt ||= Date.now();
      setReconnecting(true);
    }

    /** @brief Применяет подтверждённый статус и распознаёт завершение установки. */
    function accept(next: WebUpdate) {
      if (job && released(next, job)) {
        if (!onUpdated) return window.location.reload();
        job = undefined;
        onUpdated();
      }
      if (next.status === 'updating' && next.job && next.version) {
        if (!job) job = { version: next.version, started: Date.now() };
        if ((job.id && job.id !== next.job) || job.version !== next.version) {
          setError('Запущено другое обновление. Проверьте его состояние.');
          job = undefined;
        } else job.id = next.job;
      } else if (job) {
        if (next.status !== 'error') {
          // Новая панель может открыться раньше, чем проверены все службы.
          disconnected();
          return;
        }
        job = undefined;
      }
      disconnectedAt = 0;
      setReconnecting(false);
      setUpdate(next);
      setWaiting(Boolean(job));
    }

    /** @brief Запрашивает статус установки или выполняет явно выбранное действие. */
    async function read(action?: Action, version?: string, adminPassword?: string, code?: string) {
      if (!action && (active || suspended || document.hidden)) return;
      if (action) {
        setError('');
        setSending(action);
      }
      window.clearTimeout(timer);
      active?.abort();
      const controller = new AbortController();
      active = controller;
      const timeout = window.setTimeout(() => controller.abort(), 12_000);
      const post = action === 'install' || action === 'check';
      let delay = 30_000;
      if (action === 'install' && version) {
        job = { version, started: Date.now() };
        setWaiting(true);
      }
      if (action === 'reconnect' && job) {
        job.started = Date.now();
        suspended = false;
        disconnectedAt = 0;
        setInterrupted('');
        setWaiting(true);
      }
      try {
        const body =
          action === 'install' ? { version, adminPassword, code } : post ? {} : undefined;
        const next = await api(post ? endpoint + '/' + action : endpoint, body, controller.signal);
        if (controller !== active) return;
        if (!next?.status) throw new Error('Не удалось получить состояние обновления.');
        accept(next);
        if (next.status === 'checking') delay = 2000;
      } catch (reason) {
        if (controller !== active) return;
        const status =
          reason instanceof Error && 'status' in reason && typeof reason.status === 'number'
            ? reason.status
            : 0;
        if (job && (!status || status >= 500)) disconnected();
        else {
          job = undefined;
          setWaiting(false);
          if (action || status === 401)
            setError(
              reason instanceof Error && status
                ? reason.message
                : 'Не удалось проверить обновление. Проверьте подключение к сети.',
            );
        }
      } finally {
        window.clearTimeout(timeout);
        if (controller === active) {
          active = undefined;
          setSending(undefined);
          if (
            job &&
            ((disconnectedAt && Date.now() - disconnectedAt >= reconnectTimeout) ||
              Date.now() - job.started >= updateTimeout)
          ) {
            suspended = true;
            setWaiting(false);
            setInterrupted(
              'Обновление пока не подтверждено. Проверьте журнал установщика и подключитесь снова.',
            );
          } else timer = window.setTimeout(() => void read(), job ? 2000 : delay);
        }
      }
    }

    /** @brief Возобновляет опрос при возвращении на страницу. */
    const resume = () => void read();
    request.current = read;
    resume();
    document.addEventListener('visibilitychange', resume);
    window.addEventListener('online', resume);
    return () => {
      active?.abort();
      active = undefined;
      window.clearTimeout(timer);
      document.removeEventListener('visibilitychange', resume);
      window.removeEventListener('online', resume);
      request.current = () => {};
    };
  }, [api, onUpdated]);

  return { update, sending, waiting, reconnecting, interrupted, error, setError, request };
}
