/**
 * @file camera-bridge.ts
 * @brief Home IPC adapter for camera requests.
 */
/** Adapter for the shared hub camera page. A scope is captured per mount by scripts/tiles.cts. */
import type { MonitorContext } from './cameras-model';

declare const cameraSession: {
  monitor?: MonitorContext;
  home: { id: string; canConfigure: boolean };
  security?: {
    initialDeviceId?: string;
    toggle(id: string, expected: boolean): void;
  };
  api: {
    monitorContext(): Promise<MonitorContext>;
    moveMonitor(displayId: number): Promise<void>;
    openMonitor(target: { homeId: string; cameraId?: string }): Promise<void>;
    camera(
      id: string,
      home: string,
      route: string,
      method: string,
      body?: unknown,
    ): Promise<unknown>;
    cancelCamera(id: string): Promise<void>;
    saveRecording(home: string, route: string): Promise<string>;
  };
  expired(): void;
  status(connected: boolean): void;
  notify(message: string, failed?: boolean): void;
};
export const viewer = cameraSession;

/** @brief Open a separate monitor for this home. */
export async function openMonitor() {
  try {
    await cameraSession.api.openMonitor({ homeId });
  } catch (reason) {
    cameraSession.notify(failure(reason).message, true);
  }
}

export const portal = true;
export const homeId = cameraSession.home?.id || '';
export const security = cameraSession.security;
export const canConfigure = cameraSession.home?.canConfigure === true;
export const apiBase = 'fcplcn-camera://' + homeId;

/** @brief Represent an IPC failure in the form expected by the camera controls. */
export class ApiError extends Error {
  /** @brief Preserve the camera response status for playback error handling. */
  constructor(
    message: string,
    public readonly status: number,
  ) {
    super(message);
  }
}

export const jsonBody = (data: unknown) => ({ body: JSON.stringify(data) });

/** @brief Convert an IPC failure into a camera request error. */
function failure(error: unknown) {
  const reason = error as { code?: string; message?: string; status?: number };
  if (reason?.code === 'SESSION_EXPIRED') cameraSession.expired();
  return new ApiError(
    reason?.message || 'Не удалось получить ответ от камеры.',
    reason?.status ?? 0,
  );
}

/** @brief Route component requests through the active Home session. */
export async function api<T>(route: string, options: RequestInit = {}): Promise<T> {
  return requestCamera<T>(homeId, route, options);
}

/** @brief Submit an authorized camera operation and support cancellation. */
export async function requestCamera<T>(
  homeId: string,
  route: string,
  options: RequestInit = {},
): Promise<T> {
  const { signal, method = 'GET', body } = options;
  const id = crypto.randomUUID();
  const cancel = () => void cameraSession.api.cancelCamera(id).catch(() => {});
  signal?.throwIfAborted();
  signal?.addEventListener('abort', cancel, { once: true });
  try {
    const data = await cameraSession.api.camera(
      id,
      homeId,
      route,
      method,
      typeof body === 'string' ? JSON.parse(body) : undefined,
    );
    signal?.throwIfAborted();
    if (method === 'GET' && route === '/cameras') cameraSession.status(true);
    return data as T;
  } catch (error) {
    signal?.throwIfAborted();
    if (method === 'GET' && route === '/cameras') cameraSession.status(false);
    throw failure(error);
  } finally {
    signal?.removeEventListener('abort', cancel);
  }
}

// The hub link resolves the current playback position in its own click handler.
/** @brief Delegate an archive download to the native process. */
export async function download(event: Event) {
  if (!(event.target instanceof Element)) return;
  const link = event.target.closest<HTMLAnchorElement>('a[data-camera-download]');
  if (!link) return;
  event.preventDefault();
  if (link.ariaBusy === 'true') return;
  const url = new URL(link.href);
  if (url.protocol !== 'fcplcn-camera:' || url.host !== homeId) return;
  const label = link.textContent;
  link.ariaBusy = 'true';
  link.textContent = 'Скачиваем…';
  try {
    const filename = await cameraSession.api.saveRecording(homeId, url.pathname + url.search);
    link.textContent = 'Сохранено в загрузках';
    if (!link.isConnected) cameraSession.notify('Фрагмент сохранён в загрузках · ' + filename);
  } catch (error) {
    const message = failure(error).message;
    link.textContent = 'Не удалось скачать';
    link.title = message;
    if (!link.isConnected) cameraSession.notify(message, true);
  } finally {
    window.setTimeout(() => {
      link.textContent = label;
      link.removeAttribute('title');
      link.removeAttribute('aria-busy');
    }, 3500);
  }
}
