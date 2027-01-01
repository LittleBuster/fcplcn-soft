/**
 * @file camera-client.cts
 * @brief Cloud camera permissions and response validation.
 */
'use strict';
import type { WireObject } from './model.js';

/** Home camera adapter. Only the application's cloud client owns the session and origin. */
const shared = require('./generated/cameras.cjs');

const record = (obj: unknown) => obj && typeof obj === 'object' && !Array.isArray(obj);
const uuid = new RegExp('^' + shared.cameraIdPattern + '$');
const cameraId = (id: unknown) => typeof id === 'string' && uuid.test(id);
const valid = (condition: unknown) => {
  if (!condition) throw new Error('Invalid camera response');
};
const pick = (obj: WireObject, keys: string[]) =>
  Object.fromEntries(keys.filter((k) => Object.hasOwn(obj, k)).map((k) => [k, obj[k]]));

// Resolve paths with the same allowlist as the cloud. Never forward a caller-provided URL,
// arbitrary query, upload ticket or unrelated hub operation under the camera API.
/** @brief Match an allowed camera operation before forwarding the request. */
function cameraRoute(
  type: string,
  route: string,
  method: string,
  payload: WireObject,
  owner: boolean,
) {
  if (typeof route !== 'string' || route.length > 2048 || /[\s\\#\x00-\x1f\x7f]/.test(route))
    return;
  const [path, search, extra] = route.split('?');
  if (extra !== undefined || search === '') return;
  const query = new URLSearchParams(search);
  const stream = shared.cameraStreamRoute(method, path);
  const camera = shared.cameraRoute(method, path);
  if (type === 'hls') {
    if (stream?.kind === 'media' && !search)
      return { ...stream, media: shared.cameraMediaType(stream.filename), timeout: 35000 };
    return;
  }
  if (type === 'download') {
    if (camera?.kind === 'archive-download' && shared.cameraArchiveDownloadQuery(query))
      return { ...camera, media: 'video/mp2t', timeout: 60 * 60 * 1000 };
    return;
  }

  if (method === 'GET') {
    if (payload !== undefined) return;
  } else {
    if (!record(payload) || Buffer.byteLength(JSON.stringify(payload)) > 80 * 1024) return;
  }
  const routeInfo =
    camera || stream || (method === 'GET' && path === '/security/cameras' && { kind: 'bindings' });
  if (!routeInfo) return;
  const { kind } = routeInfo;
  if (search && kind !== 'archive' && kind !== 'snapshot') return;
  switch (kind) {
    case 'list':
    case 'bindings':
    case 'monitor':
    case 'status':
    case 'playback-profiles':
      break;
    case 'monitor-update':
      if (!shared.monitorPatch(payload)) return;
      break;
    case 'archive':
      if (!shared.cameraArchiveQuery(query)) return;
      break;
    case 'snapshot':
      if (!shared.cameraSnapshotQuery(query)) return;
      break;
    case 'stream':
      if (!shared.cameraPlaybackOptions(payload)) return;
      break;
    case 'stop':
      if (Object.keys(payload).length) return;
      break;
    case 'discover':
    case 'profiles':
    case 'create':
    case 'update':
    case 'remove':
    case 'archive-folders':
    case 'archive-folder-select':
      if (!owner) return;
      break;
    default:
      return;
  }
  return { ...routeInfo, timeout: 30000 };
}

const profiles = (list: WireObject[]) =>
  list.map((item: WireObject) => {
    valid(shared.cameraProfileId(item.id) && typeof item.name === 'string');
    return pick(item, ['id', 'name']);
  });

// Don't relay credentials or owner-only configuration to a viewing client, even if a stale
// hub response contains more fields than requested.
/** @brief Select camera fields visible to the requesting user. */
function view(data: WireObject, owner: boolean) {
  valid(cameraId(data.id) && typeof data.name === 'string' && Number.isSafeInteger(data.revision));
  const result = pick(data, ['id', 'name', 'revision']);
  if (data.recordingStatus)
    result.recordingStatus = pick(data.recordingStatus, ['state', 'error', 'lastRecordedAt']);
  if (owner && data.settings) {
    const source = data.settings;
    const settings = pick(source, [
      'host',
      'protocol',
      'onvifPort',
      'rtspPort',
      'rtspPath',
      'rtspAuthentication',
      'channel',
      'username',
      'hasPassword',
    ]);
    if (source.profiles) settings.profiles = profiles(source.profiles);
    if (source.recording)
      settings.recording = pick(source.recording, [
        'enabled',
        'channel',
        'retentionDays',
        'folder',
      ]);
    result.settings = settings;
  }
  return result;
}

/** @brief Project an API result for the active viewer. */
function cameraResult({ kind }: { kind: string }, data: WireObject, owner: boolean) {
  valid(record(data));
  switch (kind) {
    case 'list':
      return { cameras: data.cameras.map((item: WireObject) => view(item, owner)) };
    case 'create':
    case 'update':
      return view(data, owner);
    case 'archive-folder-select':
      valid(shared.cameraArchiveFolder(data.folder));
      return { folder: data.folder, ...(data.camera && { camera: view(data.camera, owner) }) };
    case 'archive-folders':
      return { folders: data.folders.filter(shared.cameraArchiveFolder) };
    case 'discover':
      return {
        ...pick(data, ['address', 'subnet']),
        cameras: data.cameras.map((item: WireObject) => pick(item, ['host', 'onvifPort', 'name'])),
      };
    case 'profiles':
    case 'playback-profiles':
      return { ...pick(data, ['channel', 'saved']), profiles: profiles(data.profiles) };
    case 'snapshot':
      valid(
        typeof data.jpeg === 'string' &&
          data.jpeg.startsWith('/9j/') &&
          data.jpeg.length <= 4 * Math.ceil(shared.MAX_CAMERA_JPEG_BYTES / 3) &&
          typeof data.capturedAt === 'string',
      );
      return pick(data, ['jpeg', 'capturedAt']);
    case 'archive':
      return {
        ...pick(data, ['from', 'to']),
        intervals: data.intervals.map((row: WireObject) => pick(row, ['startAt', 'endAt'])),
      };
    case 'monitor':
    case 'monitor-update':
      valid(typeof data.owner === 'string' && data.screens.length <= shared.MAX_MONITOR_SCREENS);
      return {
        owner: data.owner,
        screens: data.screens.map((item: WireObject) =>
          pick(item, ['screen', 'layout', 'cameras', 'name', 'revision']),
        ),
      };
    case 'stream':
      valid(cameraId(data.id));
      valid(data.archiveStartAt === undefined || shared.cameraArchiveTime(data.archiveStartAt));
      return pick(data, ['id', 'archiveStartAt']);
    case 'status':
      valid(typeof data.ready === 'boolean');
      return { ready: data.ready };
    case 'remove':
    case 'stop':
      valid(data.ok === true);
      return pick(data, ['ok', 'cleanupPending']);
    case 'bindings':
      return {
        devices: Object.fromEntries(
          Object.entries<WireObject>(data.devices).map(([id, device]) => [
            id,
            {
              bindings: Object.fromEntries(
                Object.entries(device.bindings).filter(([, value]) => cameraId(value)),
              ),
              cameras: device.cameras.map((item: WireObject) => pick(item, ['id', 'name'])),
            },
          ]),
        ),
      };
  }
  valid(false);
}

// Preserve only the content headers. Stream archive downloads with backpressure, even
// when a fragment is much bigger than RAM. Recheck access after revocation or sign-out.
/** @brief Check stream headers and keep the response tied to the session. */
async function cameraResponse(
  { kind, media, filename }: { kind: string; media: string; filename?: string },
  response: Response,
  check: () => unknown,
) {
  const download = kind === 'archive-download';
  const limit = download
    ? shared.MAX_CAMERA_ARCHIVE_DOWNLOAD_BYTES
    : shared.cameraMediaLimit(filename);
  const size = Number(response.headers.get('content-length'));
  valid(response.body && response.headers.get('content-type')?.split(';')[0] === media);
  valid(Number.isSafeInteger(size) && size > 0 && size <= limit);
  const headers: Record<string, string> = {
    'Content-Type': media,
    'Content-Length': String(size),
    'Cache-Control': 'no-store',
  };
  if (download) {
    const disposition = response.headers.get('content-disposition');
    const match = /^attachment; filename="([^"]+)"$/.exec(disposition ?? '');
    valid(match && shared.cameraArchiveDownloadFilename(match[1]));
    headers['Content-Disposition'] = disposition!;
  }
  let received = 0;
  const content = response.body!.pipeThrough(
    new TransformStream({
      transform(chunk, controller) {
        check();
        received += chunk.byteLength;
        valid(received <= size);
        controller.enqueue(chunk);
      },
      flush() {
        check();
        valid(received === size);
      },
    }),
  );
  const result = new Response(content, { headers });
  if (filename !== 'index.m3u8') return result;
  const playlist = await result.bytes();
  shared.cameraPlaylistSegments(playlist);
  return new Response(playlist, { headers });
}

/** @brief Map camera service failures to messages suitable for display. */
function cameraError(status: number) {
  switch (status) {
    case 400:
      return 'Проверьте параметры камеры или записи.';
    case 404:
      return 'Камера или запись не найдена.';
    case 409:
      return 'Настройки изменились. Откройте раздел камер заново.';
    case 410:
      return 'Сеанс просмотра завершён.';
    case 429:
      return 'Камера занята. Повторите попытку позже.';
    case 503:
      return 'Камеры недоступны. Проверьте подключение хаба и хранилище записей.';
    case 504:
      return 'Хаб не ответил вовремя.';
    default:
      return 'Не удалось выполнить запрос камеры.';
  }
}

module.exports = { cameraRoute, cameraResult, cameraResponse, cameraError };
