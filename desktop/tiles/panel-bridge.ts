/**
 * @file panel-bridge.ts
 * @brief Scoped request adapter for the PLC editor.
 */
/** The portal has no cookie or CSRF token in the renderer. Main verifies each operation. */
import { request, session, APIError } from './cloud-bridge';
import { api as camera } from './camera-bridge';

export { APIError as ApiError };
export { apiBase, download, homeId, jsonBody } from './camera-bridge';
export const portal = true;
export const canConfigure = session.user.isAdmin && session.home?.canConfigure === true;
export const canControl = !!session.home && session.home.role !== 'viewer';
export const canManageSecurity =
  canControl && (canConfigure || session.home?.securityControl === true);
export const portalRole = canConfigure ? 'owner' : canControl ? 'operator' : 'viewer';
export const cloudUserId = () => session.user.id;

/** @brief Route component requests through the active Home session. */
export async function api<T>(route: string, options: RequestInit = {}): Promise<T> {
  if (/^\/(?:cameras|camera-streams|security\/cameras)(?:[/?]|$)/.test(route)) {
    const signal = options.signal
      ? AbortSignal.any([session.signal, options.signal])
      : session.signal;
    return camera<T>(route, { ...options, signal });
  }
  const { signal, method = 'GET', body } = options;
  return request<T>(
    'hub',
    route,
    method,
    typeof body === 'string' ? JSON.parse(body) : undefined,
    signal,
  );
}
