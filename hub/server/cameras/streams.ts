/** @file Bounded, temporary HLS sessions shared by the LAN player and the cloud uplink. */
import { randomUUID } from 'node:crypto';
import { constants, mkdtempSync } from 'node:fs';
import { lstat, open, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { setTimeout as delay } from 'node:timers/promises';
import {
  CAMERA_STREAM_IDLE_MS,
  cameraMediaLimit,
  cameraMediaName,
  cameraPlaybackOptions,
  cameraPlaylistSegments,
  cameraQuality,
  cameraSegmentName,
  cameraStreamGrant,
  type CameraMediaUpload,
} from '../../shared/cameras.js';
import type { DispatchOptions } from '../control.js';
import { cameraSource, CameraError, type StoredCamera } from './config.js';
import type { CameraSource } from './capture.js';

const MAX_ACTIVE_STREAMS = 2;
const MAX_FAILED_STREAMS = 16;
const PLAYLIST = 'index.m3u8';
const STARTUP_MS = 30_000;
const STALL_MS = 15_000;
const UPLOAD_TIMEOUT_MS = 6_000;
type Capture = (camera: CameraSource, directory: string, signal: AbortSignal) => Promise<void>;

interface RemoteStream {
  id: string;
  userId: string;
  ticket: string;
  upload: CameraMediaUpload;
}

interface Stream {
  id: string;
  cameraId: string;
  host: string;
  directory: string;
  lastAccess: number;
  ready: boolean;
  abort: AbortController;
  remote?: RemoteStream;
  done?: Promise<void>;
}

/** Only open bounded regular media files in the private directory of this session. */
async function mediaFile(stream: Stream, filename: string): Promise<Buffer | null> {
  if (!cameraMediaName(filename)) throw new CameraError('Файл видеопотока не найден', 404);
  let file;
  try {
    file = await open(
      join(stream.directory, filename),
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size === 0 || stat.size > cameraMediaLimit(filename))
      throw new CameraError('Камера вернула недопустимый размер видео', 424);
    const buffer = Buffer.allocUnsafe(stat.size);
    let offset = 0;
    while (offset < buffer.length) {
      const { bytesRead } = await file.read(buffer, offset, buffer.length - offset, offset);
      if (!bytesRead) return null;
      offset += bytesRead;
    }
    return buffer;
  } finally {
    await file.close();
  }
}

async function segmentExists(directory: string, filename: string): Promise<boolean> {
  try {
    const stat = await lstat(join(directory, filename));
    if (!stat.isFile() || stat.size > cameraMediaLimit(filename))
      throw new CameraError('Камера вернула недопустимый размер видео', 424);
    return stat.size > 0;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

function remoteStream(body: Record<string, unknown>, options: DispatchOptions): RemoteStream {
  const { actor, cameraUpload: upload } = options;
  if (!actor || !upload) throw new CameraError('Облачная передача видео недоступна', 503);
  if (!cameraStreamGrant(body)) throw new CameraError('Некорректный запрос облачного видеопотока');
  return { id: body.id, userId: actor.userId, ticket: body.ticket, upload };
}

function responseStatus(error: unknown): number | undefined {
  const details = error as { statusCode?: number; status?: number } | null;
  return details?.statusCode ?? details?.status;
}

export class CameraStreams {
  private readonly active = new Map<string, Stream>();
  private readonly failed = new Set<string>();

  constructor(private readonly capture?: Capture) {}

  start(
    camera: StoredCamera,
    body: Record<string, unknown>,
    options: DispatchOptions,
  ): { id: string } {
    const remote = options.actor ? remoteStream(body, options) : undefined;
    if (!remote && !cameraPlaybackOptions(body))
      throw new CameraError('Некорректные параметры просмотра камеры');
    const id = remote?.id ?? randomUUID();
    const existing = this.active.get(id);
    if (existing) {
      if (
        remote &&
        existing.remote?.userId === remote.userId &&
        existing.remote.ticket === remote.ticket &&
        existing.cameraId === camera.id &&
        !existing.abort.signal.aborted
      )
        return { id };
      throw new CameraError('Идентификатор видеопотока уже используется', 409);
    }
    if (!this.capture) throw new CameraError('Прямое видео на этом хабе недоступно', 503);
    if (
      this.active.size >= MAX_ACTIVE_STREAMS ||
      [...this.active.values()].some((stream) => stream.host === camera.host)
    )
      throw new CameraError('Камера занята. Закройте другой видеопоток', 429);

    let directory: string;
    try {
      directory = mkdtempSync(join(tmpdir(), 'fcplcn-hls-'));
    } catch {
      throw new CameraError('Не удалось создать временное хранилище видео', 503);
    }
    const stream: Stream = {
      id,
      cameraId: camera.id,
      host: camera.host,
      directory,
      lastAccess: performance.now(),
      ready: false,
      abort: new AbortController(),
      remote,
    };
    this.failed.delete(id);
    this.active.set(id, stream);
    stream.done = this.run(
      stream,
      {
        ...cameraSource(camera),
        allowHevc: body.allowHevc === true,
        videoQuality: cameraQuality(body.quality) ? body.quality : 'high',
      },
      this.capture,
    );
    return { id };
  }

  status(id: string): { ready: boolean } {
    const stream = this.local(id);
    stream.lastAccess = performance.now();
    return { ready: stream.ready };
  }

  async media(id: string, filename: string): Promise<Buffer> {
    const stream = this.local(id);
    const content = await mediaFile(stream, filename);
    if (stream.abort.signal.aborted) throw new CameraError('Видеопоток завершён', 410);
    if (!content) throw new CameraError('Файл видеопотока пока недоступен', 404);
    if (filename === PLAYLIST) cameraPlaylistSegments(content);
    stream.lastAccess = performance.now();
    return content;
  }

  async stop(id: string, options: DispatchOptions): Promise<void> {
    const stream = this.active.get(id);
    // Unknown sessions have already stopped. Never stop a session owned by another user.
    if (!stream || stream.remote?.userId !== options.actor?.userId) return;
    stream.abort.abort();
    await stream.done;
  }

  cancel(cameraId?: string): void {
    for (const stream of this.active.values())
      if (!cameraId || stream.cameraId === cameraId) stream.abort.abort();
  }

  private local(id: string): Stream {
    const stream = this.active.get(id);
    if (this.failed.has(id))
      throw new CameraError('Камера не запустила видео. Проверьте подключение и канал', 503);
    if (!stream || stream.remote) throw new CameraError('Видеопоток не найден', 404);
    if (stream.abort.signal.aborted) throw new CameraError('Видеопоток завершён', 410);
    return stream;
  }

  private async run(stream: Stream, source: CameraSource, capture: Capture): Promise<void> {
    const signal = stream.abort.signal;
    let failed = false;
    const captureTask = async () => {
      try {
        await capture(source, stream.directory, signal);
        if (!signal.aborted) failed = true;
      } catch {
        if (!signal.aborted) failed = true;
      } finally {
        stream.abort.abort();
      }
    };
    const monitorTask = async () => {
      try {
        await this.monitor(stream);
      } catch {
        if (!signal.aborted) failed = true;
      } finally {
        stream.abort.abort();
      }
    };
    await Promise.all([captureTask(), monitorTask()]);
    try {
      await rm(stream.directory, { recursive: true, force: true });
    } catch {
      // The next session uses a different private directory regardless of cleanup.
    }
    this.active.delete(stream.id);
    if (failed && !stream.remote) {
      this.failed.add(stream.id);
      if (this.failed.size > MAX_FAILED_STREAMS)
        this.failed.delete(this.failed.values().next().value!);
    }
  }

  /** Files are updated atomically by FFmpeg. Publish complete segments before their playlist. */
  private async monitor(stream: Stream): Promise<void> {
    const { abort, remote } = stream;
    const { signal } = abort;
    let lastChanged = performance.now();
    let lastSeen: Buffer | null = null;
    let lastPublished: Buffer | null = null;
    let segments: string[] = [];
    let sent = new Set<string>();
    let uploadFailures = 0;
    while (!signal.aborted) {
      const currentTime = performance.now();
      if (!remote && currentTime - stream.lastAccess >= CAMERA_STREAM_IDLE_MS) return;
      if (currentTime - lastChanged >= (stream.ready ? STALL_MS : STARTUP_MS))
        throw new Error('Видеопоток не обновляется');
      for (const filename of await readdir(stream.directory))
        if (filename.endsWith('.tmp') && cameraSegmentName(filename.slice(0, -4)))
          await segmentExists(stream.directory, filename);
      const playlist = await mediaFile(stream, PLAYLIST);
      if (playlist && !lastSeen?.equals(playlist)) {
        const listed = cameraPlaylistSegments(playlist);
        const found = await Promise.all(
          listed.map((filename) => segmentExists(stream.directory, filename)),
        );
        if (found.some((exists) => !exists)) {
          await delay(500, undefined, { signal, ref: false });
          continue;
        }
        segments = listed;
        lastChanged = currentTime;
        lastSeen = playlist;
        stream.ready = true;
      }
      if (remote && playlist && !lastPublished?.equals(playlist)) {
        sent = new Set(segments.filter((filename) => sent.has(filename)));
        try {
          let complete = true;
          for (const filename of segments) {
            if (sent.has(filename)) continue;
            const content = await mediaFile(stream, filename);
            if (!content) {
              complete = false;
              break;
            }
            await this.upload(stream, remote, filename, content);
            sent.add(filename);
          }
          if (complete) {
            await this.upload(stream, remote, PLAYLIST, playlist);
            lastPublished = playlist;
          }
          uploadFailures = 0;
        } catch (error) {
          const status = responseStatus(error);
          if (
            status !== undefined &&
            status >= 400 &&
            status < 500 &&
            ![408, 425, 429].includes(status)
          )
            return;
          if (++uploadFailures >= 3) throw error;
        }
      }
      await delay(500, undefined, { signal, ref: false });
    }
  }

  private upload(
    stream: Stream,
    remote: RemoteStream,
    filename: string,
    content: Buffer,
  ): Promise<void> {
    const signal = AbortSignal.any([stream.abort.signal, AbortSignal.timeout(UPLOAD_TIMEOUT_MS)]);
    signal.throwIfAborted();
    return remote.upload(stream.id, remote.ticket, filename, content, signal);
  }
}
