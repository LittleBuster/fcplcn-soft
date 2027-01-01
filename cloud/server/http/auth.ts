/**
 * @file auth.ts
 * @brief Session, account and second-factor endpoints.
 */
import type { Product } from '../../../hub/shared/types.js';
import type { Authenticated, CloudAuth } from '../auth.js';
import { CloudError, only } from '../errors.js';
import { body, reply, type RequestContext } from './request.js';

/** @brief Build the browser session view with setup and notification state. */
export async function sessionView(
  auth: CloudAuth,
  product: Product,
  session: Authenticated | null,
) {
  const { setupRequired, notificationSinceUs } = await auth.sessionInfo();
  return {
    authenticated: Boolean(session),
    setupRequired,
    ...(session?.user.notificationsEnabled && { notificationSinceUs }),
    product,
    user: session?.user || null,
    csrfToken: session?.csrfToken || null,
  };
}

/** @brief Handle login and setup requests before a session exists. */
export async function publicAuthRoutes(
  { method, path, request, response, address }: RequestContext,
  auth: CloudAuth,
  product: Product,
  session: Authenticated | null,
): Promise<boolean> {
  if (path === '/api/v1/session' && method === 'GET') {
    reply(response, 200, await sessionView(auth, product, session));
    return true;
  }
  if (path === '/api/v1/auth/setup' && method === 'POST') {
    const value = await body(request);
    if (!only(value, ['setupKey', 'email', 'username', 'name', 'password']))
      throw new CloudError('Некорректные поля настройки');
    const user = await auth.setup(value, address);
    reply(response, 201, await sessionView(auth, product, await auth.issue(user, response)));
    return true;
  }
  if (path === '/api/v1/auth/login' && method === 'POST') {
    const value = await body(request);
    if (
      !only(value, ['email', 'username', 'password', 'totp']) ||
      ('email' in value && 'username' in value)
    )
      throw new CloudError('Некорректные поля входа');
    const user = await auth.login(value, address);
    reply(response, 200, await sessionView(auth, product, await auth.issue(user, response)));
    return true;
  }
  return false;
}

/** @brief Handle account, password and second-factor operations for a signed-in user. */
export async function privateAuthRoutes(
  { method, path, request, response }: RequestContext,
  auth: CloudAuth,
  product: Product,
  current: Authenticated,
): Promise<boolean> {
  if (
    method === 'POST' &&
    (path.startsWith('/api/v1/auth/totp/') ||
      path === '/api/v1/auth/password' ||
      path === '/api/v1/auth/account')
  )
    auth.limiter.take('account-security:' + current.user.id, 12);
  if (path === '/api/v1/auth/logout' && method === 'POST') {
    await body(request);
    await auth.logout(current, response);
    reply(response, 200, { ok: true });
    return true;
  }
  if (path === '/api/v1/auth/totp/setup' && method === 'POST') {
    const value = await body(request);
    reply(response, 200, await auth.setupTOTP(current, value.password));
    return true;
  }
  if (path === '/api/v1/auth/totp/confirm' && method === 'POST') {
    const value = await body(request);
    reply(response, 200, {
      ok: true,
      recoveryCodes: await auth.confirmTOTP(current, value.code),
    });
    return true;
  }
  if (path === '/api/v1/auth/totp/disable' && method === 'POST') {
    const value = await body(request);
    await auth.disableTOTP(current, value.password, value.code);
    reply(response, 200, { ok: true });
    return true;
  }
  if (path === '/api/v1/auth/password' && method === 'POST') {
    const value = await body(request);
    const user = await auth.changePassword(
      current,
      value.currentPassword,
      value.password,
      value.code,
    );
    reply(response, 200, await sessionView(auth, product, await auth.issue(user, response)));
    return true;
  }
  if (path === '/api/v1/auth/account' && method === 'POST') {
    const user = await auth.changeAccount(current, await body(request));
    reply(response, 200, await sessionView(auth, product, await auth.issue(user, response)));
    return true;
  }
  return false;
}
