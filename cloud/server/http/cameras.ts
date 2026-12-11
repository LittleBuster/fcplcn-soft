/** @file Browser HLS reads and the paired hub's ticket-scoped media upload. */
import type { IncomingMessage } from 'node:http';
import {
  cameraMediaName,
  cameraMediaType,
  cameraPlaybackOptions,
  cameraRoute,
  cameraStreamRoute,
  cameraIdPattern,
} from '../../../hub/shared/cameras.js';
import type { HubOperations } from '../application/hub-operations.js';
import type { CloudCameraMedia } from '../camera-media.js';
import { CloudError, object } from '../errors.js';
import type { CloudPairing } from '../pairing.js';
import { body, reply, type HomeContext, type RequestContext } from './request.js';

const cameraUploadPath = new RegExp(`^/api/v1/camera-media/(${cameraIdPattern})/([^/]+)$`);

async function mediaBody(
  request: IncomingMessage,
  filename: string,
  length: number,
): Promise<Buffer> {
  if (request.headers['content-type'] !== cameraMediaType(filename))
    throw new CloudError('Недопустимый формат видео', 415);
  const content = Buffer.allocUnsafe(length);
  let received = 0;
  const timeout = setTimeout(() => request.destroy(), 6000).unref();
  try {
    for await (const chunk of request) {
      const bytes = chunk as Uint8Array;
      if (received + bytes.length > length)
        throw new CloudError('Файл видеопотока слишком велик', 413);
      content.set(bytes, received);
      received += bytes.length;
    }
    if (received !== length) throw new CloudError('Файл видеопотока получен не полностью');
    return content;
  } finally {
    clearTimeout(timeout);
  }
}

export async function uploadCameraMedia(
  { method, path, request, response }: RequestContext,
  cameraMedia: CloudCameraMedia,
): Promise<boolean> {
  const route = cameraUploadPath.exec(path);
  if (!route) return false;
  const [, id, filename] = route;
  if (method !== 'PUT' || !cameraMediaName(filename))
    throw new CloudError('Метод камеры не найден', 404);
  const auth = /^Bearer ([a-zA-Z0-9_-]{43})$/.exec(request.headers.authorization ?? '');
  if (!auth) throw new CloudError('Требуется разрешение на передачу видео', 401);
  const length = Number(request.headers['content-length']);
  await cameraMedia.upload(id, auth[1], filename, length, () =>
    mediaBody(request, filename, length),
  );
  response.writeHead(204, { 'Cache-Control': 'no-store' }).end();
  return true;
}

export async function homeCameraRoutes(
  { method, suffix, request, response, current, membership, homeId }: HomeContext,
  cameraMedia: CloudCameraMedia,
  pairing: CloudPairing,
  operations: HubOperations,
): Promise<boolean> {
  if (!suffix.startsWith('/hub/')) return false;
  const path = suffix.slice(4);
  const camera = cameraRoute(method, path);
  const stream = cameraStreamRoute(method, path);
  if (camera?.kind !== 'stream' && !stream) return false;
  const hubId = await pairing.active(homeId);
  if (camera?.kind === 'stream') {
    const playback = await body(request);
    if (!cameraPlaybackOptions(playback))
      throw new CloudError('Некорректные параметры просмотра камеры');
    if (!hubId) throw new CloudError('Хаб этого дома не подключён', 503);
    const grant = cameraMedia.create(homeId, hubId, current.user.id);
    try {
      const result = await operations.forward(current, membership, method, path, {
        ...grant,
        ...(playback.quality !== undefined && { quality: playback.quality }),
        ...(playback.allowHevc === true && { allowHevc: true }),
      });
      if (result.status !== 202 || !object(result.data) || result.data.id !== grant.id) {
        cameraMedia.remove(grant.id);
        if (result.status >= 400) {
          reply(response, result.status, result.data);
          return true;
        }
        throw new CloudError('Хаб не подтвердил запуск видеопотока', 502);
      }
      reply(response, 202, { id: grant.id });
      return true;
    } catch (error) {
      cameraMedia.remove(grant.id);
      throw error;
    }
  }

  if (!stream) return false;
  if (stream.kind === 'stop') {
    if (Object.keys(await body(request)).length)
      throw new CloudError('Запрос остановки видео не принимает параметров');
    cameraMedia.view(stream.id, homeId, current.user.id, hubId);
    cameraMedia.remove(stream.id);
    await operations.forward(current, membership, method, path, {}).catch(() => {});
    reply(response, 200, { ok: true });
    return true;
  }
  const filename = stream.kind === 'media' ? stream.filename : undefined;
  const data = cameraMedia.view(stream.id, homeId, current.user.id, hubId, filename);
  if (!filename) {
    reply(response, 200, { ready: Boolean(data) });
  } else {
    if (!data) throw new CloudError('Видеосегмент ещё не доступен', 404);
    response.writeHead(200, {
      'Cache-Control': 'no-store',
      'Content-Type': cameraMediaType(filename),
      'Content-Length': data.length,
    });
    response.end(data);
  }
  return true;
}
