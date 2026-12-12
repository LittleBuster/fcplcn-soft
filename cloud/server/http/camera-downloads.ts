/** @file Authenticated archive download and paired-hub upload endpoints. */
import {
  cameraArchiveDownloadQuery,
  cameraIdPattern,
  cameraRoute,
} from '../../../hub/shared/cameras.js';
import type { HubOperations } from '../application/hub-operations.js';
import type { CloudCameraDownloads } from '../camera-downloads.js';
import { CloudError, object } from '../errors.js';
import type { CloudPairing } from '../pairing.js';
import { reply, type HomeContext, type RequestContext } from './request.js';

const uploadPath = new RegExp(`^/api/v1/camera-downloads/(${cameraIdPattern})$`);

export async function uploadCameraArchive(
  { method, path, request, response }: RequestContext,
  downloads: CloudCameraDownloads,
): Promise<boolean> {
  const route = uploadPath.exec(path);
  if (!route || route[0] !== path) return false;
  if (method !== 'PUT') throw new CloudError('Метод скачивания записи не найден', 404);
  const auth = /^Bearer ([a-zA-Z0-9_-]{43})$/.exec(request.headers.authorization ?? '');
  if (!auth) throw new CloudError('Требуется разрешение на передачу записи', 401);
  await downloads.receive(route[1], auth[1], request);
  response.writeHead(204, { 'Cache-Control': 'no-store' }).end();
  return true;
}

export async function homeCameraArchiveDownload(
  { method, suffix, response, current, membership, homeId }: HomeContext,
  query: URLSearchParams,
  downloads: CloudCameraDownloads,
  pairing: CloudPairing,
  operations: HubOperations,
): Promise<boolean> {
  if (!suffix.startsWith('/hub/')) return false;
  const path = suffix.slice(4);
  if (cameraRoute(method, path)?.kind !== 'archive-download') return false;
  const anchor = cameraArchiveDownloadQuery(query);
  if (!anchor) throw new CloudError('Укажите время архивной записи');
  const hubId = await pairing.active(homeId);
  if (!hubId) throw new CloudError('Хаб этого дома не подключён', 503);
  const download = downloads.start({ homeId, hubId, userId: current.user.id }, response);
  try {
    const result = await operations.forward(
      current,
      membership,
      method,
      path,
      { ...anchor, id: download.id, ticket: download.ticket },
      download.signal,
    );
    if (result.status >= 400) {
      reply(response, result.status, result.data);
      return true;
    }
    if (result.status !== 202 || !object(result.data) || result.data.id !== download.id)
      throw new CloudError('Хаб не подтвердил передачу записи', 502);
    if ((await pairing.active(homeId)) !== hubId)
      throw new CloudError('Подключение хаба изменилось во время скачивания', 409);

    download.approved();
    const error = await download.done;
    if (error) throw error;
    return true;
  } catch (error) {
    if (!response.destroyed) throw error;
    return true;
  } finally {
    download.close();
  }
}
