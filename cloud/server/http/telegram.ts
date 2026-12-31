/**
 * @file telegram.ts
 * @brief Owner settings and authenticated one-way migration from a paired hub.
 */
import { TelegramAPIError } from '../../../hub/server/telegram/client.js';
import { TelegramStoreError } from '../../../hub/server/telegram/store.js';
import type { CloudAuth } from '../auth.js';
import { cloudAccessLock, type CloudDatabase, type SQL } from '../db.js';
import { CloudError, only } from '../errors.js';
import { importTelegramDeliveries } from '../storage/telegram-alerts.js';
import type { CloudTelegram } from '../telegram/index.js';
import { authenticatePairedHub } from '../storage/paired-hub-auth.js';
import type { CloudHomes } from '../users.js';
import { body, reply, type HomeContext, type RequestContext } from './request.js';

export type CloudTelegramAPI = Pick<
  CloudTelegram,
  'snapshot' | 'update' | 'test' | 'start' | 'stop' | 'importLegacy'
>;

/** @brief Handle transfer of existing hub bot settings to the cloud. */
export async function telegramImportRoutes(
  { method, path, request, response, address }: RequestContext,
  auth: CloudAuth,
  db: CloudDatabase,
  telegram: CloudTelegramAPI,
): Promise<boolean> {
  if (
    method !== 'POST' ||
    !['/api/v1/hubs/telegram/import', '/api/v1/hubs/telegram/import-deliveries'].includes(path)
  )
    return false;
  auth.limiter.take('telegram-import:' + address, 160);
  const input = await body(request);
  const authorize = (sql: SQL) => authenticatePairedHub(sql, input, request.headers.authorization);
  if (path.endsWith('/import-deliveries')) {
    if (!only(input, ['hubId', 'installationId', 'tokenHash', 'deliveries']))
      throw new CloudError('Некорректный пакет уведомлений Telegram');
    await db.transaction(async (sql) => {
      await sql.query('SELECT pg_advisory_xact_lock_shared($1)', [cloudAccessLock]);
      const source = await authorize(sql);
      await importTelegramDeliveries(sql, source, {
        tokenHash: input.tokenHash,
        deliveries: input.deliveries,
      });
    });
    reply(response, 200, { ok: true });
  } else {
    if (!only(input, ['hubId', 'installationId', 'state']))
      throw new CloudError('Некорректный пакет переноса Telegram');
    try {
      const status = await telegram.importLegacy(input.state, authorize);
      reply(response, 200, { ok: true, status });
    } catch (error) {
      if (error instanceof TelegramStoreError)
        throw new CloudError(error.message, error.statusCode);
      throw error;
    }
  }
  return true;
}

/** @brief Route home-scoped bot configuration and connection tests. */
export async function homeTelegramRoutes(
  { homeId, current, method, suffix, request, response }: HomeContext,
  homes: CloudHomes,
  telegram: CloudTelegramAPI,
): Promise<boolean> {
  if (
    !(suffix === '/telegram' && (method === 'GET' || method === 'POST')) &&
    !(suffix === '/telegram/test' && method === 'POST')
  )
    return false;
  await homes.membership(current.user.id, homeId, true);
  try {
    if (method === 'GET') reply(response, 200, await telegram.snapshot(homeId));
    else {
      const input = await body(request);
      // Recheck access after receiving the body, which can arrive slowly.
      await homes.membership(current.user.id, homeId, true);
      if (suffix === '/telegram/test') {
        if (Object.keys(input).length)
          throw new CloudError('Проверка использует сохранённый токен бота');
        reply(response, 200, await telegram.test(homeId));
      } else reply(response, 200, await telegram.update(homeId, input));
    }
  } catch (error) {
    if (error instanceof TelegramStoreError) throw new CloudError(error.message, error.statusCode);
    if (error instanceof TelegramAPIError) throw new CloudError(error.message, error.statusCode);
    throw error;
  }
  return true;
}
