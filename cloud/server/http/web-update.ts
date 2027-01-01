/**
 * @file web-update.ts
 * @brief Cloud installation updates require global administrator access, independent of home roles.
 */
import type { HostUpdates } from '../../../hub/shared/node/web-update.js';
import type { Authenticated, CloudAuth } from '../auth.js';
import { CloudError, only } from '../errors.js';
import { body, reply, type RequestContext } from './request.js';

const endpoint = '/api/v1/system/update';
const passwordRequired = 'Для обновления облака задайте пароль в разделе «Профиль и безопасность».';

/** @brief Handle cloud update checks, installation requests and status reads. */
export async function cloudUpdateRoutes(
  { method, path, request, response }: RequestContext,
  auth: CloudAuth,
  current: Authenticated,
  updates: HostUpdates,
): Promise<boolean> {
  const status = method === 'GET' && path === endpoint;
  const check = method === 'POST' && path === endpoint + '/check';
  const install = method === 'POST' && path === endpoint + '/install';
  if (!status && !check && !install) return false;
  if (!current.user.isAdmin) throw new CloudError('Действие доступно администратору облака', 403);
  if (status) {
    const view = updates.status();
    reply(
      response,
      200,
      (await auth.authorizeUpdate(current))
        ? view
        : { status: 'disabled', current: view.current, message: passwordRequired },
    );
    return true;
  }
  const value = await body(request, 4096);
  if (!only(value, install ? ['version', 'adminPassword', 'code'] : []))
    throw new CloudError('Некорректные поля обновления.');
  if (install) {
    await auth.authorizeUpdate(current, { password: value.adminPassword, code: value.code });
  } else if (!(await auth.authorizeUpdate(current))) {
    throw new CloudError(passwordRequired, 403);
  }
  reply(response, 202, await updates.request(install ? 'install' : 'check', value.version));
  return true;
}
