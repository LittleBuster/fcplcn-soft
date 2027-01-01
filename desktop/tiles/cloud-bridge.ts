/**
 * @file cloud-bridge.ts
 * @brief Account request adapter for shared cloud panels.
 */
/** Each bundled page closes over one signed-in user and one selected home. */
declare const panelSession: {
  api: {
    portal(
      id: string,
      homeId: string | undefined,
      scope: string,
      route: string,
      method: string,
      body?: unknown,
    ): Promise<unknown>;
    cancelPortal(id: string): Promise<void>;
  };
  signal: AbortSignal;
  user: { id: string; isAdmin: boolean };
  home?: { id: string; role: string; canConfigure: boolean; securityControl: boolean };
  expired(): void;
  status(connected: boolean): void;
};
export const session = panelSession;

/** @brief Carry a hub or cloud request failure to a shared settings panel. */
export class APIError extends Error {
  /** @brief Keep the response status alongside the message shown by the panel. */
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

/** @brief Forward a scoped account request through the desktop bridge. */
export async function request<T>(
  scope: 'hub' | 'cloud',
  route: string,
  method: string,
  body?: unknown,
  signal?: AbortSignal | null,
  homeId = session.home?.id,
): Promise<T> {
  const id = crypto.randomUUID();
  const combined = signal ? AbortSignal.any([signal, session.signal]) : session.signal;
  const cancel = () => void session.api.cancelPortal(id).catch(() => {});
  combined.throwIfAborted();
  combined.addEventListener('abort', cancel, { once: true });
  const overview = scope === 'hub' && route === '/overview';
  try {
    const data = await session.api.portal(id, homeId, scope, route, method, body);
    combined.throwIfAborted();
    if (overview)
      session.status((data as { cloud?: { online?: boolean } })?.cloud?.online === true);
    return data as T;
  } catch (reason) {
    combined.throwIfAborted();
    const error = reason as { status?: number; code?: string; message?: string };
    if (error?.code === 'SESSION_EXPIRED') session.expired();
    if (overview) session.status(false);
    throw new APIError(
      error?.message || 'Не удалось получить ответ от облака.',
      error?.status ?? 0,
    );
  } finally {
    combined.removeEventListener('abort', cancel);
  }
}

/** @brief Route component requests through the active Home session. */
export function api<T>(
  path: string,
  body?: unknown,
  method = body === undefined ? 'GET' : 'POST',
  signal?: AbortSignal,
) {
  return request<T>('cloud', path, method, body, signal);
}
