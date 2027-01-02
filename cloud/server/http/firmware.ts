/**
 * @file firmware.ts
 * @brief Scoped firmware uploads, installations and hub artifact downloads.
 */
import { pipeline } from 'node:stream/promises';
import type { HubOperations } from '../application/hub-operations.js';
import type { CloudArtifacts } from '../artifacts.js';
import { CloudError, only } from '../errors.js';
import type { CloudPairing } from '../pairing.js';
import type { CloudHomes } from '../users.js';
import { body, reply, type HomeContext, type RequestContext } from './request.js';

/** @brief Serve an authorized firmware artifact to the linked hub. */
export async function firmwareDownload(
  { method, path, request, response }: RequestContext,
  pairing: CloudPairing,
  artifacts?: CloudArtifacts,
): Promise<boolean> {
  const download = /^\/api\/v1\/hub\/firmware\/([a-f0-9-]{36})$/.exec(path);
  if (download && method === 'GET') {
    if (!artifacts) throw new CloudError('Служба прошивок недоступна', 503);
    const authorization = request.headers.authorization,
      hubId = request.headers['x-fcplcn-hub'];
    if (
      typeof authorization !== 'string' ||
      !authorization.startsWith('Bearer ') ||
      typeof hubId !== 'string'
    )
      throw new CloudError('Загрузка не разрешена', 403);
    if (!(await pairing.authorized(hubId))) throw new CloudError('Подключение хаба отозвано', 403);
    const file = artifacts.download(download[1], authorization.slice(7), hubId);
    response.writeHead(200, {
      'Content-Type': 'application/octet-stream',
      'Content-Length': file.size,
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    });
    await pipeline(file.stream, response);
    return true;
  }
  return false;
}

/** @brief Handle firmware uploads, installation requests and job status for a home. */
export async function homeFirmwareRoutes(
  { method, suffix, current, homeId, membership, request, response }: HomeContext,
  homes: CloudHomes,
  operations: HubOperations,
  artifacts?: CloudArtifacts,
): Promise<boolean> {
  if (suffix === '/firmware' && method === 'POST') {
    await homes.membership(current.user.id, homeId, true);
    if (!artifacts) throw new CloudError('Служба прошивок недоступна', 503);
    reply(response, 201, await artifacts.upload(request, homeId));
    return true;
  }
  const install = /^\/firmware\/([a-f0-9-]{36})\/install$/.exec(suffix);
  if (install && method === 'POST') {
    if (!membership.canConfigure)
      throw new CloudError('Действие доступно администратору облака', 403);
    if (!artifacts) throw new CloudError('Служба прошивок недоступна', 503);
    const value = await body(request);
    if (
      !only(value, ['deviceId', 'expectedBootId', 'expectedConnectionGeneration']) ||
      typeof value.deviceId !== 'string' ||
      !/^fcplcn-[a-zA-Z0-9_-]{1,96}$/.test(value.deviceId)
    )
      throw new CloudError('Выберите PLC');
    const { expectedBootId, expectedConnectionGeneration } = value;
    if (
      (expectedBootId !== undefined &&
        (typeof expectedBootId !== 'string' || !/^[a-zA-Z0-9_-]{1,96}$/.test(expectedBootId))) ||
      (expectedConnectionGeneration !== undefined &&
        (!expectedBootId ||
          typeof expectedConnectionGeneration !== 'number' ||
          !Number.isSafeInteger(expectedConnectionGeneration) ||
          expectedConnectionGeneration < 0))
    )
      throw new CloudError('Проверьте выбранное подключение ПЛК');
    const result = await operations.installFirmware(
      current,
      homeId,
      artifacts,
      install[1],
      value.deviceId,
      expectedBootId ? { expectedBootId, expectedConnectionGeneration } : undefined,
    );
    reply(response, result.status, result.data);
    return true;
  }
  const job = /^\/firmware\/jobs\/([a-zA-Z0-9_-]{1,80})$/.exec(suffix);
  if (job && method === 'GET') {
    const result = await operations.firmwareStatus(current, homeId, job[1]);
    reply(response, result.status, result.data);
    return true;
  }
  return false;
}
