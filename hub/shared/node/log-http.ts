/**
 * @file log-http.ts
 * @brief Read-only journal API. Mounted after authentication, outside the home/PLC proxy.
 */
import type { ServerResponse } from 'node:http';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { flushLogs, listLogs, log, logTail, readLog } from './service-log.js';

export const logsEndpoint = '/api/v1/system/logs';

/** Categorize failures without recording request parameters, credentials or URLs. */
export function trackServerErrors(response: ServerResponse, path: string) {
  if (!path.startsWith('/api/v1/') || path.startsWith(logsEndpoint)) return;
  const module = path.includes('/cameras')
    ? 'CAMERA'
    : path.includes('/backup')
      ? 'BACKUP'
      : path.includes('/telegram')
        ? 'TELEGRAM'
        : 'HTTP';
  response.once('finish', () => {
    if (response.statusCode >= 500)
      log.error(module, 'Не удалось обработать запрос. HTTP ' + response.statusCode);
  });
}

/** @brief Serve authorized technical log listings and selected log files. */
export async function serveLogs(
  response: ServerResponse,
  dataDir: string,
  path: string,
  query: URLSearchParams,
) {
  const directory = join(dataDir, 'logs');
  response.setHeader('Cache-Control', 'private, no-store');
  response.setHeader('Content-Type', 'application/json; charset=utf-8');
  function fail(status: number, error: string) {
    response.statusCode = status;
    response.end(JSON.stringify({ error }));
  }
  try {
    await flushLogs(directory);
    if (path === logsEndpoint && !query.size) {
      response.end(JSON.stringify({ files: await listLogs(directory) }));
      return;
    }
    const download = query.size === 1 && query.get('download') === '1';
    if (query.size && !download) return fail(400, 'Неизвестный параметр журнала');
    const date = path.slice(logsEndpoint.length + 1);
    const opened = await readLog(directory, date);
    if (!opened) return fail(404, 'Журнал за эту дату недоступен');
    const { file, size } = opened;
    try {
      response.setHeader('Content-Type', 'text/plain; charset=utf-8');
      if (!download) {
        response.end(await logTail(file, size, 128 * 1024));
        return;
      }
      response.setHeader('Content-Disposition', 'attachment; filename="' + date + '.log"');
      response.setHeader('Content-Length', size);
      if (!size) response.end();
      else
        await pipeline(
          file.createReadStream({ start: 0, end: size - 1, autoClose: false }),
          response,
        );
    } finally {
      await file.close();
    }
  } catch (error) {
    if (response.headersSent || response.destroyed) response.destroy();
    else {
      response.setHeader('Content-Type', 'application/json; charset=utf-8');
      response.removeHeader('Content-Disposition');
      response.removeHeader('Content-Length');
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT')
        fail(404, 'Журнал за эту дату недоступен');
      else fail(503, 'Не удалось прочитать журнал');
    }
  }
}
