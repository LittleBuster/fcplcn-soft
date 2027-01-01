/**
 * @file http.ts
 * @brief Administrator-only routes. Deliberately absent from the cloud command registry.
 */
import { createReadStream } from 'node:fs';
import { rm, stat } from 'node:fs/promises';
import { pipeline } from 'node:stream/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Sessions } from '../auth.js';
import { archivePassword, BackupError } from './archive.js';
import type { HubBackups } from './service.js';

export interface BackupEndpoint {
  service: HubBackups;
  offline: <T>(work: () => Promise<T>) => Promise<T>;
}
/** @brief Read the requested backup header from the incoming request. */
function header(request: IncomingMessage, name: string) {
  const value = request.headers[name];
  if (typeof value === 'string')
    try {
      return decodeURIComponent(value);
    } catch {}
  throw new BackupError('Проверьте пароли хаба и архива.');
}
/** @brief Route authorized backup, preview and restore requests. */
export async function backupRoute(
  { service, offline }: BackupEndpoint,
  sessions: Sessions,
  request: IncomingMessage,
  response: ServerResponse,
  path: string,
  body: (request: IncomingMessage) => Promise<Record<string, unknown>>,
  reply: (response: ServerResponse, status: number, data: unknown) => void,
  writers: () => boolean,
) {
  if (request.method === 'GET' && !path) {
    reply(response, 200, await service.status());
    return;
  }
  if (
    request.method !== 'POST' ||
    ![
      '/export',
      '/preview',
      '/restore',
      '/cancel',
      '/rollback',
      '/continue',
      '/recordings',
    ].includes(path)
  ) {
    reply(response, 404, { error: 'Операция не найдена' });
    return;
  }
  if (service.busy || writers()) {
    reply(response, 409, { error: 'Дождитесь завершения текущей операции хаба.' });
    return;
  }
  service.busy = true;
  try {
    const preview = path === '/preview';
    if (preview && request.headers['content-type']?.split(';')[0] !== 'application/zip')
      throw new BackupError('Нужен файл ZIP.', 415);
    const input = preview ? {} : await body(request);
    if (writers() || !sessions.authenticated(request))
      throw new BackupError('Состояние хаба изменилось. Повторите операцию.', 409);
    const result = sessions.verifyAdmin(
      request,
      preview ? header(request, 'x-admin-password') : input.adminPassword,
    );
    if (result !== 200)
      throw new BackupError(
        result === 429
          ? 'Слишком много попыток. Повторите через минуту.'
          : 'Проверьте пароль администратора хаба.',
        result,
      );
    if (preview) {
      const size = Number(request.headers['content-length']);
      if (!Number.isSafeInteger(size) || size <= 0)
        throw new BackupError('Не указан размер ZIP.', 411);
      request.setTimeout(60_000, () => request.destroy());
      const info = await service.inspect(
        request,
        archivePassword(header(request, 'x-archive-password')),
        size,
      );
      reply(response, 200, info);
      return;
    }
    response.setHeader('Connection', 'close');
    if (path === '/export') {
      const password = archivePassword(input.password);
      const host = new URL('http://' + request.headers.host).hostname;
      // The usual backup can resume cameras and automation as soon as the snapshot is stable.
      const archive =
        input.transfer === true
          ? await offline(() => service.export(password, true, host))
          : await service.export(password, false, host, offline);
      try {
        response.writeHead(200, {
          'Content-Type': 'application/zip',
          'Cache-Control': 'no-store',
          'Content-Length': (await stat(archive.file)).size,
          'Content-Disposition': 'attachment; filename="' + archive.name + '"',
        });
        await pipeline(createReadStream(archive.file), response);
      } finally {
        await rm(archive.file, { force: true });
      }
      return;
    }
    if (path !== '/cancel' && input.confirm !== true)
      throw new BackupError('Подтвердите операцию.');
    if (path === '/restore') {
      service.checkPreview(input.id);
      await offline(() => service.restore(input.id, input.enableRecordings === true));
    } else {
      const action =
        path === '/rollback'
          ? 'rollback'
          : path === '/continue'
            ? 'continue'
            : path === '/recordings'
              ? 'recordings'
              : 'cancel';
      if (action === 'recordings' ? !service.recordingsPaused : !service.maintenance)
        throw new BackupError('Операция недоступна на текущем этапе.', 409);
      await offline(() => service.resume(action));
    }
    reply(response, 200, { ok: true });
  } catch (error) {
    if (response.headersSent) {
      response.destroy();
      return;
    }
    if (error instanceof BackupError) reply(response, error.status, { error: error.message });
    else if ((error as NodeJS.ErrnoException).code === 'ENOSPC')
      reply(response, 507, { error: 'Недостаточно места на диске хаба.' });
    else
      reply(response, 500, {
        error: service.recovery
          ? 'Восстановление прервано. Откройте раздел резервных копий для продолжения или отката.'
          : 'Не удалось выполнить операцию. Проверьте место на диске, базу данных и доступ к MQTT.',
      });
  } finally {
    service.busy = false;
  }
}
