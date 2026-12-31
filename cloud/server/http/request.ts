/**
 * @file request.ts
 * @brief HTTP request context, bounded JSON parsing and JSON responses.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Authenticated } from '../auth.js';
import { CloudError, object } from '../errors.js';
import type { HomeView } from '../../shared/api.js';

export interface RequestContext {
  request: IncomingMessage;
  response: ServerResponse;
  method: string;
  path: string;
  address: string;
}

export interface HomeContext extends RequestContext {
  current: Authenticated;
  membership: HomeView;
  homeId: string;
  suffix: string;
}

/** @brief Send a JSON response with the selected status. */
export const reply = (response: ServerResponse, status: number, data: unknown) => {
  response.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  response.end(JSON.stringify(data));
};
/** @brief Read a size-limited JSON request body. */
export async function body(
  request: IncomingMessage,
  maximum = 80 * 1024,
): Promise<Record<string, unknown>> {
  if (request.headers['content-type']?.split(';')[0] !== 'application/json')
    throw new CloudError('Нужен запрос application/json', 415);
  const chunks: Buffer[] = [];
  let size = 0;
  const deadline = setTimeout(
    () => request.destroy(new CloudError('Время передачи JSON истекло', 408)),
    10000,
  ).unref();
  try {
    for await (const chunk of request) {
      const bytes = Buffer.from(chunk as Uint8Array);
      size += bytes.length;
      if (size > maximum) throw new CloudError('Запрос слишком большой', 413);
      chunks.push(bytes);
    }
  } finally {
    clearTimeout(deadline);
  }
  let value: unknown;
  try {
    value = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new CloudError('Некорректный JSON');
  }
  if (!object(value)) throw new CloudError('Ожидается объект JSON');
  return value;
}
/** @brief Require a valid account session before dispatch. */
export const requireSession = (session: Authenticated | null) => {
  if (!session) throw new CloudError('Войдите в FCPLCn', 401);
  return session;
};
