/**
 * @file cameras.ts
 * @brief Browser HLS reads and the paired hub's ticket-scoped media upload.
 */
import type { IncomingMessage } from 'node:http';
import {
  CAMERA_STREAM_FAILURE,
  cameraMediaName,
  cameraMediaType,
  cameraPlaybackOptions,
  cameraRoute,
  cameraStreamRoute,
  validArchiveStart,
  cameraIdPattern,
} from '../../../hub/shared/cameras.js';
import type { HubOperations } from '../application/hub-operations.js';
import type { CloudCameraMedia } from '../camera-media.js';
import { CloudError, object } from '../errors.js';
import type { CloudPairing } from '../pairing.js';
import { body, reply, type HomeContext, type RequestContext } from './request.js';

const cameraUploadPath = new RegExp(`^/api/v1/camera-media/(${cameraIdPattern})/([^/]+)$`);

/** @brief Read a media payload within the permitted byte limit. */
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

/** @brief Accept a ticketed playlist or segment from the linked hub. */
export async function uploadCameraMedia(
  { method, path, request, response }: RequestContext,
  cameraMedia: CloudCameraMedia,
): Promise<boolean> {
  const route = cameraUploadPath.exec(path);
  if (!route) return false;
  const [, id, filename] = route;
  const failed = filename === CAMERA_STREAM_FAILURE;
  if (failed ? method !== 'POST' : method !== 'PUT' || !cameraMediaName(filename))
    throw new CloudError('Метод камеры не найден', 404);
  const auth = /^Bearer ([a-zA-Z0-9_-]{43})$/.exec(request.headers.authorization ?? '');
  if (!auth) throw new CloudError('Требуется разрешение на передачу видео', 401);
  if (failed) {
    if (request.headers['transfer-encoding'] || Number(request.headers['content-length'] ?? 0))
      throw new CloudError('Сигнал ошибки видеопотока должен быть пустым');
    cameraMedia.reportFailure(id, auth[1]);
    response.writeHead(204, { 'Cache-Control': 'no-store' }).end();
    return true;
  }
  const length = Number(request.headers['content-length']);
  await cameraMedia.upload(id, auth[1], filename, length, () =>
    mediaBody(request, filename, length),
  );
  response.writeHead(204, { 'Cache-Control': 'no-store' }).end();
  return true;
}

/** @brief Route camera requests in the selected home and viewer context. */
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
    if (response.destroyed) return true;
    const disconnected = new AbortController();
    let viewerId: string | undefined;
    let archiveStartAt: number | undefined;
    const cancel = () => {
      if (response.writableFinished) return;
      disconnected.abort();
      if (viewerId) cameraMedia.remove(viewerId);
    };
    response.once('close', cancel);
    try {
      const { id } = await cameraMedia.open(
        { homeId, hubId, userId: current.user.id },
        { cameraId: camera.id, ...playback },
        async (grant) => {
          // A second viewer may still need the upload after the first HTTP client leaves.
          const result = await operations.forward(
            current,
            membership,
            method,
            path,
            { ...grant, ...playback },
            undefined,
            hubId,
          );
          if (result.status >= 400)
            throw new CloudError(
              object(result.data) && typeof result.data.error === 'string'
                ? result.data.error
                : 'Хаб не подтвердил запуск видеопотока',
              result.status,
            );
          if (result.status !== 202 || !object(result.data) || result.data.id !== grant.id)
            throw new CloudError('Хаб не подтвердил запуск видеопотока', 502);
          if (result.data.archiveStartAt !== undefined) {
            if (!validArchiveStart(result.data.archiveStartAt, playback.archiveAt))
              throw new CloudError('Хаб вернул некорректное время видеозаписи', 502);
            archiveStartAt = result.data.archiveStartAt;
          }
        },
        disconnected.signal,
      );
      viewerId = id;
      await operations.confirmCameraViewer(current.user.id, homeId, hubId);
      if (response.destroyed) {
        cameraMedia.remove(id);
      } else {
        reply(response, 202, { id, archiveStartAt });
      }
      return true;
    } catch (error) {
      if (viewerId) cameraMedia.remove(viewerId);
      if (!response.destroyed) throw error;
      return true;
    } finally {
      response.off('close', cancel);
    }
  }

  if (!stream) return false;
  if (stream.kind === 'stop') {
    if (Object.keys(await body(request)).length)
      throw new CloudError('Запрос остановки видео не принимает параметров');
    const transportId = cameraMedia.stop(stream.id, homeId, current.user.id, hubId);
    if (transportId && hubId)
      await operations
        .forward(
          current,
          membership,
          method,
          `/camera-streams/${transportId}`,
          {},
          undefined,
          hubId,
        )
        .catch(() => {});
    reply(response, 200, { ok: true });
    return true;
  }
  if (stream.kind === 'status') {
    reply(response, 200, cameraMedia.status(stream.id, homeId, current.user.id, hubId));
    return true;
  }
  const { filename } = stream;
  const data = cameraMedia.view(stream.id, homeId, current.user.id, hubId, filename);
  if (!data) throw new CloudError('Видеосегмент ещё не доступен', 404);
  if (response.destroyed) return true;
  const release = cameraMedia.reserveSend(data.length);
  const timeout = setTimeout(() => response.destroy(), 30_000).unref();
  response.once('close', () => {
    clearTimeout(timeout);
    release();
  });
  response.writeHead(200, {
    'Cache-Control': 'no-store',
    'Content-Type': cameraMediaType(filename),
    'Content-Length': data.length,
  });
  response.end(data);
  return true;
}
