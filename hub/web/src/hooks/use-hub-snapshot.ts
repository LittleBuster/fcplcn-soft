/**
 * @file use-hub-snapshot.ts
 * @brief Последний снимок хаба и отменяемый опрос без параллельных запросов.
 */
import { useState, useRef, useEffect } from 'preact/hooks';
import type { HubSnapshot, SessionView } from '../../../shared/types.js';
import type { PultSettingsView } from '../../../shared/pult.js';
import { api, ApiError } from '../api';
import type { HubSession } from './use-hub-session';
import { portal } from '../portal';

const overviewTimeoutMs = 8000;
type Cancellation = 'cancelled' | 'timeout';
interface OverviewRequest {
  controller: AbortController;
  cancel: (reason: Cancellation) => void;
  reason?: Cancellation;
}

/** @brief Не позволяет старому опросу перезаписать новую сессию или принятые изменения сценариев. */
export function useHubSnapshot(auth: HubSession, onUnauthorized: () => void, paused = false) {
  const { session, sessionRef, sessionVersion, setSession } = auth;
  const [snapshot, setSnapshot] = useState<HubSnapshot | null>(null);
  const [loadError, setLoadError] = useState('');
  const [refreshing, setRefreshing] = useState(false);
  const [connectionFresh, setConnectionFresh] = useState(false);
  const activeRequest = useRef<OverviewRequest | null>(null);
  const sceneVersion = useRef(0);
  const pultSave = useRef<PultSettingsView | null>(null);

  /** @brief Освобождает очередь сразу: зависший fetch не задерживает новое чтение после пробуждения. */
  function cancelActive() {
    const request = activeRequest.current;
    if (!request) return;
    activeRequest.current = null;
    request.cancel('cancelled');
    setRefreshing(false);
  }

  /** @brief Применяет только ответ текущей сессии; намеренная отмена не становится сетевой ошибкой. */
  async function refresh(signal?: AbortSignal) {
    if (
      activeRequest.current ||
      !sessionRef.current?.authenticated ||
      sessionRef.current.maintenance ||
      paused ||
      document.hidden
    )
      return;
    if (navigator.onLine === false) {
      setConnectionFresh(false);
      setLoadError('Нет связи с хабом. Проверьте подключение к локальной сети.');
      return;
    }
    if (signal?.aborted) return;
    const version = sessionVersion.current;
    const sceneGeneration = sceneVersion.current;
    const saved = pultSave.current;
    const request: OverviewRequest = { controller: new AbortController(), cancel: () => {} };
    // The race also settles when a suspended browser/network stack ignores AbortSignal.
    const cancellation = new Promise<never>((_resolve, reject) => {
      request.cancel = (reason) => {
        if (request.reason) return;
        request.reason = reason;
        request.controller.abort();
        reject(new DOMException('Overview request cancelled', 'AbortError'));
      };
    });
    activeRequest.current = request;
    setRefreshing(true);
    const timer = window.setTimeout(() => request.cancel('timeout'), overviewTimeoutMs);
    /** @brief Прерывает только запрос, которому принадлежит сигнал отмены. */
    const externalAbort = () => {
      if (activeRequest.current === request) cancelActive();
      else request.cancel('cancelled');
    };
    signal?.addEventListener('abort', externalAbort, { once: true });
    try {
      const result = await Promise.race([
        api<HubSnapshot>('/overview', { signal: request.controller.signal }),
        cancellation,
      ]);
      // Облако может ещё показывать снимок до PUT. У нового хаба после
      // восстановления тоже бывает меньшая ревизия. Различаем их прямым
      // чтением настроек, только пока сводка не подтвердила нашу запись.
      const observed = result.pult;
      if (
        portal &&
        saved &&
        saved === pultSave.current &&
        observed &&
        observed.revision !== saved.revision &&
        result.cloud?.online
      ) {
        result.pult = await Promise.race([
          api<PultSettingsView>('/pult/settings', { signal: request.controller.signal }),
          cancellation,
        ]);
      }
      if (
        activeRequest.current !== request ||
        version !== sessionVersion.current ||
        signal?.aborted ||
        document.hidden
      )
        return;
      const keepPult =
        saved !== pultSave.current || Boolean(saved && portal && !result.cloud?.online);
      if (!keepPult && result.pult)
        pultSave.current = result.pult.revision === observed?.revision ? null : result.pult;
      setSnapshot((current) => ({
        ...result,
        scenes:
          sceneGeneration === sceneVersion.current
            ? result.scenes
            : current?.scenes || result.scenes,
        pult: keepPult || !result.pult ? (current?.pult ?? result.pult) : result.pult,
      }));
      setLoadError('');
      setConnectionFresh(true);
    } catch (error) {
      if (
        activeRequest.current !== request ||
        version !== sessionVersion.current ||
        signal?.aborted ||
        request.reason === 'cancelled'
      )
        return;
      setConnectionFresh(false);
      if (request.reason === 'timeout') {
        setLoadError('Хаб не ответил вовремя. Проверяем подключение…');
      } else if (error instanceof ApiError && error.status === 401) {
        sessionVersion.current++;
        setSnapshot(null);
        onUnauthorized();
        setSession((value) => (value ? { ...value, authenticated: false } : null));
      } else {
        setLoadError(error instanceof Error ? error.message : 'Не удалось обновить состояния');
        // Перенос мог начаться в другом окне или на другом компьютере.
        if (!portal && error instanceof ApiError && error.status === 503) {
          const current = await api<SessionView>('/session', {
            signal: request.controller.signal,
          }).catch(() => null);
          if (current?.maintenance && version === sessionVersion.current && !request.reason) {
            setSnapshot(null);
            setSession(current);
          }
        }
      }
    } finally {
      window.clearTimeout(timer);
      signal?.removeEventListener('abort', externalAbort);
      // A late completion cannot release or hide a newer request's progress.
      if (activeRequest.current === request) {
        activeRequest.current = null;
        setRefreshing(false);
      }
    }
  }

  useEffect(() => {
    if (!session?.authenticated || session.maintenance || paused) return;
    const abort = new AbortController();
    setConnectionFresh(false);
    void refresh(abort.signal);
    const timer = window.setInterval(() => {
      if (!document.hidden) void refresh(abort.signal);
    }, 2000);
    /** @brief После возвращения связи запрашивает актуальный снимок хаба. */
    const restore = () => {
      if (document.hidden) return;
      cancelActive();
      setConnectionFresh(false);
      void refresh(abort.signal);
    };
    /** @brief Приостанавливает чтение в скрытой вкладке и обновляет данные при возврате. */
    const visible = () => {
      if (document.hidden) {
        setConnectionFresh(false);
        cancelActive();
      } else restore();
    };
    /** @brief Отмечает снимок устаревшим при потере сетевого подключения браузера. */
    const offline = () => {
      setConnectionFresh(false);
      cancelActive();
      setLoadError('Нет связи с хабом. Проверьте подключение к локальной сети.');
    };
    document.addEventListener('visibilitychange', visible);
    window.addEventListener('online', restore);
    window.addEventListener('offline', offline);
    return () => {
      abort.abort();
      cancelActive();
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', visible);
      window.removeEventListener('online', restore);
      window.removeEventListener('offline', offline);
    };
  }, [session?.authenticated, session?.maintenance, paused]);

  /** @brief Старый опрос не заменяет уже подтверждённый выбор датчика. */
  function acceptPultSettings(value: PultSettingsView) {
    pultSave.current = value;
    // Обработчик PUT замкнул показанную при отправке сводку. Если во время
    // записи пришла другая правка, сохраняем её до следующего опроса.
    const displayed = snapshot?.pult?.revision;
    setSnapshot((current) =>
      current &&
      (current.pult?.revision === displayed || current.pult?.revision === value.revision - 1)
        ? { ...current, pult: value }
        : current,
    );
  }

  /** @brief Убирает отвязанный ПЛК из текущего снимка. */
  function acceptUnlinkedDevice(deviceId: string) {
    cancelActive();
    setSnapshot((current) =>
      current
        ? { ...current, devices: current.devices.filter((device) => device.id !== deviceId) }
        : current,
    );
    void refresh();
  }

  return {
    snapshot,
    setSnapshot,
    loadError,
    refreshing,
    connectionFresh,
    sceneVersion,
    refresh,
    acceptPultSettings,
    acceptUnlinkedDevice,
  };
}

export type HubSnapshotState = ReturnType<typeof useHubSnapshot>;
