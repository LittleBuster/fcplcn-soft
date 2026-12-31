/**
 * @file streams.ts
 * @brief Bounded, temporary HLS sessions shared by the LAN player and the cloud uplink.
 */
import { log } from '../../shared/node/service-log.js';
import { createHash, randomUUID } from 'node:crypto';
import { constants, mkdtempSync } from 'node:fs';
import { lstat, open, readdir, rm, rmdir, statfs, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { setTimeout as delay } from 'node:timers/promises';
import {
  CAMERA_STREAM_FAILURE,
  CAMERA_STREAM_IDLE_MS,
  MAX_CAMERA_ARCHIVE_STREAMS,
  cameraMediaLimit,
  cameraMediaName,
  cameraPlaybackOptions,
  cameraPlaylistSegments,
  cameraSegmentName,
  cameraStreamGrant,
  type CameraMediaUpload,
} from '../../shared/cameras.js';
import type { DispatchOptions } from '../control.js';
import { cameraSource, CameraError, type StoredCamera } from './config.js';
import type { CameraSource } from './capture.js';
import { CameraCaptureError } from './capture-rtsp.js';

// Bound viewers separately from camera/FFmpeg processes that the viewers share.
const MAX_LAN_LIVE_VIEWS = 36;
const MAX_CLOUD_LIVE_PUBLISHERS = 32;
const MAX_LIVE_CAPTURES = 32;
const MAX_FAILED_STREAMS = 64;
const PLAYLIST = 'index.m3u8';
const POLL_MS = 500;
const STARTUP_MS = 30_000;
const STALL_MS = 15_000;
const STALE_HLS_MS = 10 * 60_000;
const UPLOAD_TIMEOUT_MS = 6_000;
const LIVE_RETRY_DELAYS_MS = [0, 500, 1000, 2000, 4000, 8000] as const;
type Capture = (camera: CameraSource, directory: string, signal: AbortSignal) => Promise<void>;
type LiveCapture = (camera: StoredCamera, ...playback: Parameters<Capture>) => Promise<void>;
interface ArchivePlayback {
  archiveStartAt: number;
  play(directory: string, signal: AbortSignal): Promise<void>;
}

interface RemoteStream {
  id: string;
  userId: string;
  ticket: string;
  requestOptions: string;
  upload: CameraMediaUpload;
}

interface LiveAttempt {
  abort: AbortController;
  refreshedAt: number;
}

interface CaptureRun {
  key: string;
  cameraId: string;
  directory: string;
  archiveAt?: number;
  archiveStartAt?: number;
  endedAt?: number;
  abort: AbortController;
  viewers: Set<Stream>;
  liveAttempt?: LiveAttempt;
  playlist?: { data: Buffer; segments: string[] };
  done?: Promise<void>;
}

interface Stream {
  id: string;
  capture: CaptureRun;
  lastAccess: number;
  abort: AbortController;
  remote?: RemoteStream;
  done?: Promise<void>;
}

/** Only open bounded regular media files in the private directory of this session. */
async function mediaFile(capture: CaptureRun, filename: string): Promise<Buffer | null> {
  if (!cameraMediaName(filename)) throw new CameraError('Файл видеопотока не найден', 404);
  let file;
  try {
    file = await open(
      join(capture.directory, filename),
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

/** @brief Check whether a requested media segment is available. */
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

/** @brief Identify a stream bound to a cloud upload grant. */
function remoteStream(body: Record<string, unknown>, options: DispatchOptions): RemoteStream {
  const { actor, cameraUpload: upload } = options;
  if (!actor || !upload) throw new CameraError('Облачная передача видео недоступна', 503);
  if (!cameraStreamGrant(body)) throw new CameraError('Некорректный запрос облачного видеопотока');
  // Keep grant retries idempotent even for clients that still send encoder options.
  const requestOptions = JSON.stringify([body.quality ?? 'high', body.allowHevc === true]);
  return { id: body.id, userId: actor.userId, ticket: body.ticket, requestOptions, upload };
}

/** @brief Extract the response status from a stream failure. */
function responseStatus(error: unknown): number | undefined {
  const details = error as { statusCode?: number; status?: number } | null;
  return details?.statusCode ?? details?.status;
}

/** Reclaim interrupted FFmpeg sessions belonging to this hub, not other OS temp files. */
export async function pruneHls(root: string, prefix: string, active: (path: string) => boolean) {
  const cutoff = Date.now() - STALE_HLS_MS;
  for (const entry of await readdir(root, { withFileTypes: true })) {
    if (
      !entry.isDirectory() ||
      !entry.name.startsWith(prefix) ||
      !/^[a-zA-Z0-9]{6}$/.test(entry.name.slice(prefix.length))
    )
      continue;
    const path = join(root, entry.name);
    if (active(path)) continue;
    try {
      const info = await lstat(path);
      if (
        !info.isDirectory() ||
        info.mtimeMs > cutoff ||
        info.mode & 0o077 ||
        (process.getuid && info.uid !== process.getuid())
      )
        continue;
      const files = await readdir(path, { withFileTypes: true });
      if (files.some((file) => !file.isFile() || !cameraMediaName(file.name.replace(/\.tmp$/, ''))))
        continue;
      for (const file of files) await unlink(join(path, file.name));
      await rmdir(path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT')
        log.warn('CAMERA', 'Не удалось удалить остатки видеопотока');
    }
  }
}

/** @brief Share camera capture while maintaining individual playback sessions. */
export class CameraStreams {
  private readonly active = new Map<string, Stream>();
  private readonly captures = new Set<CaptureRun>();
  private readonly failed = new Map<string, string>();
  private readonly prefix: string;
  private readonly sweep?: ReturnType<typeof setInterval>;
  private cleanup?: Promise<void>;
  private closed = false;

  /** @brief Isolate temporary HLS streams by hub data directory and schedule cleanup. */
  constructor(
    private readonly capture?: LiveCapture,
    dataDir?: string,
  ) {
    this.prefix = dataDir
      ? 'fcplcn-hls-' + createHash('sha256').update(dataDir).digest('hex').slice(0, 16) + '-'
      : 'fcplcn-hls-';
    if (dataDir) {
      const prune = () => {
        this.cleanup ??= pruneHls(tmpdir(), this.prefix, (path) =>
          [...this.captures].some((run) => run.directory === path),
        )
          .catch(() => log.warn('CAMERA', 'Временная папка видеопотоков недоступна'))
          .finally(() => {
            this.cleanup = undefined;
          });
      };
      prune();
      this.sweep = setInterval(prune, STALE_HLS_MS).unref();
    }
  }

  /** @brief Attach a viewer to a compatible camera capture. */
  start(
    camera: StoredCamera,
    body: Record<string, unknown>,
    options: DispatchOptions,
    playback?: ArchivePlayback,
  ): { id: string; archiveStartAt?: number } {
    if (this.closed) throw new CameraError('Видеослужба хаба остановлена', 503);
    const remote = options.actor ? remoteStream(body, options) : undefined;
    if (!remote && !cameraPlaybackOptions(body))
      throw new CameraError('Некорректные параметры просмотра камеры');
    const archiveAt = typeof body.archiveAt === 'number' ? body.archiveAt : undefined;
    const live = archiveAt === undefined;
    const channel = typeof body.channel === 'string' ? body.channel : camera.channel;
    // All players receive the same original channel, regardless of decoder hints.
    const key = JSON.stringify([camera.id, camera.revision, channel, archiveAt]);
    const id = remote?.id ?? randomUUID();
    const existing = this.active.get(id);
    if (existing) {
      if (
        remote &&
        existing.remote?.userId === remote.userId &&
        existing.remote.ticket === remote.ticket &&
        existing.remote.requestOptions === remote.requestOptions &&
        existing.capture.key === key &&
        !existing.capture.abort.signal.aborted
      )
        return live ? { id } : { id, archiveStartAt: existing.capture.archiveStartAt };
      throw new CameraError('Идентификатор видеопотока уже используется', 409);
    }
    const livePlayback = this.capture;
    const capture: Capture | undefined = live
      ? livePlayback && ((...args) => livePlayback(camera, ...args))
      : playback && ((_source, directory, signal) => playback.play(directory, signal));
    if (!capture)
      throw new CameraError(
        live ? 'Прямое видео на этом хабе недоступно' : 'Архив на этом хабе недоступен',
        503,
      );
    if (live) {
      const sameRole = [...this.active.values()].filter(
        (stream) =>
          stream.capture.archiveAt === undefined && Boolean(stream.remote) === Boolean(remote),
      );
      if (sameRole.length >= (remote ? MAX_CLOUD_LIVE_PUBLISHERS : MAX_LAN_LIVE_VIEWS))
        throw new CameraError('Достигнут предел сеансов просмотра камер', 429);
    }

    // Archive playback keeps its own timing. Live viewers may join one validated capture.
    const captures = [...this.captures].filter((run) => (run.archiveAt === undefined) === live);
    let run = live
      ? captures.find((run) => run.key === key && !run.abort.signal.aborted)
      : undefined;
    let source: CameraSource | undefined;
    if (!run) {
      if (captures.length >= (live ? MAX_LIVE_CAPTURES : MAX_CAMERA_ARCHIVE_STREAMS))
        throw new CameraError('Достигнут предел одновременно открытых видеопотоков', 429);
      source = cameraSource(camera, channel);
      let directory: string;
      try {
        directory = mkdtempSync(join(tmpdir(), this.prefix));
      } catch {
        throw new CameraError('Не удалось создать временное хранилище видео', 503);
      }
      run = {
        key,
        cameraId: camera.id,
        directory,
        archiveAt,
        archiveStartAt: playback?.archiveStartAt,
        abort: new AbortController(),
        viewers: new Set(),
      };
      this.captures.add(run);
    }
    const stream: Stream = {
      id,
      capture: run,
      lastAccess: performance.now(),
      abort: new AbortController(),
      remote,
    };
    this.failed.delete(id);
    this.active.set(id, stream);
    run.viewers.add(stream);
    if (source) run.done = this.runCapture(run, source, capture);
    if (remote) stream.done = this.runPublisher(stream, remote);
    return live ? { id } : { id, archiveStartAt: run.archiveStartAt };
  }

  /** @brief Report whether playback media is ready. */
  status(id: string): { ready: boolean } {
    const stream = this.local(id);
    stream.lastAccess = performance.now();
    return { ready: stream.capture.playlist !== undefined };
  }

  /** @brief Read the requested local playlist or segment. */
  async media(id: string, filename: string): Promise<Buffer> {
    const stream = this.local(id);
    const content = await mediaFile(stream.capture, filename);
    if (stream.abort.signal.aborted || stream.capture.abort.signal.aborted)
      throw new CameraError('Видеопоток завершён', 410);
    if (!content) throw new CameraError('Файл видеопотока пока недоступен', 404);
    if (filename === PLAYLIST) cameraPlaylistSegments(content);
    stream.lastAccess = performance.now();
    return content;
  }

  /** @brief End an authorized playback session. */
  async stop(id: string, options: DispatchOptions): Promise<void> {
    const stream = this.active.get(id);
    // Unknown sessions have already stopped. Never stop a session owned by another user.
    if (!stream || stream.remote?.userId !== options.actor?.userId) return;
    this.release(stream);
    await Promise.all([stream.done, stream.capture.viewers.size ? undefined : stream.capture.done]);
  }

  /** @brief Cancel a camera’s active playback sessions. */
  async cancel(cameraId?: string): Promise<void> {
    const captures = [...this.captures].filter((run) => !cameraId || run.cameraId === cameraId);
    const streams = captures.flatMap((run) => [...run.viewers]);
    for (const stream of streams) this.release(stream);
    await Promise.allSettled([
      ...captures.map(({ done }) => done),
      ...streams.map(({ done }) => done),
    ]);
  }

  /** @brief Stop all capture workers and publishers. */
  async close(): Promise<void> {
    this.closed = true;
    clearInterval(this.sweep);
    await Promise.all([this.cancel(), this.cleanup]);
  }

  /** @brief Resolve a stream available for local playback. */
  private local(id: string): Stream {
    const stream = this.active.get(id);
    const failure = this.failed.get(id);
    if (failure) throw new CameraError(failure, 503);
    if (!stream || stream.remote) throw new CameraError('Видеопоток не найден', 404);
    if (stream.abort.signal.aborted || stream.capture.abort.signal.aborted)
      throw new CameraError('Видеопоток завершён', 410);
    return stream;
  }

  /** @brief Release a viewer and retire unused capture resources. */
  private release(stream: Stream): void {
    if (this.active.get(stream.id) !== stream) return;
    this.active.delete(stream.id);
    stream.abort.abort();
    const run = stream.capture;
    run.viewers.delete(stream);
    if (!run.viewers.size) run.abort.abort();
  }

  /** @brief Run the capture pipeline for a shared stream. */
  private async runCapture(run: CaptureRun, source: CameraSource, capture: Capture): Promise<void> {
    const signal = run.abort.signal;
    let failed = false;
    const captureTask = async () => {
      if (run.archiveAt === undefined) {
        if (await this.runLive(run, source, capture)) failed = true;
        run.abort.abort();
        return;
      }
      try {
        await capture(source, run.directory, signal);
        if (!signal.aborted) {
          run.endedAt = performance.now();
        }
        return;
      } catch {
        if (!signal.aborted) failed = true;
      }
      run.abort.abort();
    };
    const monitorTask = async () => {
      try {
        await this.monitor(run);
      } catch {
        if (!signal.aborted) failed = true;
      } finally {
        run.abort.abort();
      }
    };
    await Promise.all([captureTask(), monitorTask()]);
    const viewers = [...run.viewers];
    for (const stream of viewers) this.release(stream);
    await Promise.allSettled([
      ...viewers.map(({ done }) => done),
      ...(failed ? viewers.map((stream) => this.reportFailure(stream)) : []),
    ]);
    try {
      await rm(run.directory, { recursive: true, force: true });
    } catch {
      // The next session uses a different private directory regardless of cleanup.
    } finally {
      this.captures.delete(run);
    }
  }

  /** Replace the RTSP/FFmpeg producer without deleting the live playlist or its viewers. */
  private async runLive(run: CaptureRun, source: CameraSource, capture: Capture): Promise<boolean> {
    const { signal } = run.abort;
    let retry = 0;
    let lastSegment = '';
    while (!signal.aborted) {
      const attempt: LiveAttempt = { abort: new AbortController(), refreshedAt: performance.now() };
      run.liveAttempt = attempt;
      let reason = 'capture-ended';
      try {
        const captureSignal = AbortSignal.any([signal, attempt.abort.signal]);
        await capture(source, run.directory, captureSignal);
      } catch (error) {
        reason = error instanceof CameraCaptureError ? error.diagnostic : 'capture-error';
      } finally {
        run.liveAttempt = undefined;
      }
      if (signal.aborted) return false;
      if (attempt.abort.signal.aborted) reason = 'playlist-stalled';
      const latestSegment = run.playlist?.segments.at(-1) ?? '';
      if (latestSegment > lastSegment) {
        lastSegment = latestSegment;
        retry = 0;
      }
      const wait = LIVE_RETRY_DELAYS_MS[retry++];
      if (wait === undefined) {
        log.warn('CAMERA', 'поток камеры ' + run.cameraId.slice(-8) + ' завершён (' + reason + ')');
        return true;
      }
      log.warn('CAMERA', 'Переподключение камеры ' + run.cameraId.slice(-8) + ' (' + reason + ')');
      if (wait) await delay(wait, undefined, { signal, ref: false }).catch(() => {});
    }
    return false;
  }

  /** @brief Notify the remote viewer that publication failed. */
  private async reportFailure(stream: Stream): Promise<void> {
    if (stream.remote) {
      const { ticket, upload } = stream.remote;
      try {
        await upload(
          stream.id,
          ticket,
          CAMERA_STREAM_FAILURE,
          Buffer.alloc(0),
          AbortSignal.timeout(2000),
        );
      } catch {
        // The relay can already have discarded this publisher or lost the uplink.
      }
    } else {
      this.failed.set(
        stream.id,
        stream.capture.archiveAt === undefined
          ? 'Камера не запустила видео. Проверьте подключение и канал'
          : 'Не удалось воспроизвести выбранный фрагмент архива',
      );
      if (this.failed.size > MAX_FAILED_STREAMS)
        this.failed.delete(this.failed.keys().next().value!);
    }
  }

  /** Files are updated atomically by FFmpeg. Only expose complete playlists to publishers. */
  private async monitor(run: CaptureRun): Promise<void> {
    const { signal } = run.abort;
    let lastChanged = performance.now();
    let nextSpaceCheck = 0;
    while (!signal.aborted) {
      const currentTime = performance.now();
      for (const stream of run.viewers)
        if (!stream.remote && currentTime - stream.lastAccess >= CAMERA_STREAM_IDLE_MS)
          this.release(stream);
      if (signal.aborted) return;
      if (run.endedAt !== undefined && currentTime - run.endedAt >= CAMERA_STREAM_IDLE_MS) return;
      if (
        run.archiveAt !== undefined &&
        run.endedAt === undefined &&
        currentTime - lastChanged >= (run.playlist ? STALL_MS : STARTUP_MS)
      )
        throw new Error('Видеопоток не обновляется');
      if (currentTime >= nextSpaceCheck) {
        const { bavail, bsize } = await statfs(run.directory);
        if (bavail * bsize < 128 * 1024 * 1024)
          throw new CameraError('Недостаточно места для видеопотока', 507);
        nextSpaceCheck = currentTime + 4000;
      }
      const files = await readdir(run.directory);
      // FFmpeg normally keeps four live segments, five retired and a few work files.
      // Stop an encoder whose segment deletion silently stopped working.
      if (files.length > 32) throw new CameraError('Переполнение папки видеопотока', 507);
      for (const filename of files)
        if (filename.endsWith('.tmp') && cameraSegmentName(filename.slice(0, -4)))
          await segmentExists(run.directory, filename);
      const data = await mediaFile(run, PLAYLIST);
      if (data && !run.playlist?.data.equals(data)) {
        const segments = cameraPlaylistSegments(data);
        const found = await Promise.all(
          segments.map((filename) => segmentExists(run.directory, filename)),
        );
        if (found.every(Boolean)) {
          const previousSegment = run.playlist?.segments.at(-1) ?? '';
          run.playlist = { data, segments };
          lastChanged = currentTime;
          if (run.liveAttempt && segments.at(-1)! > previousSegment)
            run.liveAttempt.refreshedAt = performance.now();
        }
      }
      if (run.endedAt !== undefined && !run.playlist && run.endedAt <= currentTime)
        throw new CameraError('Фрагмент архива не содержит видео', 503);
      const attempt = run.liveAttempt;
      if (
        attempt &&
        performance.now() - attempt.refreshedAt >= (run.playlist ? STALL_MS : STARTUP_MS)
      )
        attempt.abort.abort();
      await delay(POLL_MS, undefined, { signal, ref: false });
    }
  }

  /** @brief Forward media from a local capture to the remote grant. */
  private async runPublisher(stream: Stream, remote: RemoteStream): Promise<void> {
    const { signal } = stream.abort;
    let failed = false;
    try {
      await this.publish(stream, remote);
    } catch {
      failed = !signal.aborted;
    } finally {
      this.release(stream);
    }
    if (failed) await this.reportFailure(stream);
  }

  /** Publish each relay independently, so a slow or disconnected relay never blocks LAN playback. */
  private async publish(stream: Stream, remote: RemoteStream): Promise<void> {
    const { capture, abort } = stream;
    const { signal } = abort;
    let lastPublished: CaptureRun['playlist'];
    let sent = new Set<string>();
    let uploadFailures = 0;
    while (!signal.aborted) {
      const playlist = capture.playlist;
      if (playlist && playlist !== lastPublished) {
        sent = new Set(playlist.segments.filter((filename) => sent.has(filename)));
        try {
          for (const filename of playlist.segments) {
            if (sent.has(filename)) continue;
            const content = await mediaFile(capture, filename);
            if (!content) break;
            await this.upload(stream, remote, filename, content);
            sent.add(filename);
          }
          if (sent.size === playlist.segments.length) {
            await this.upload(stream, remote, PLAYLIST, playlist.data);
            lastPublished = playlist;
          }
          uploadFailures = 0;
        } catch (error) {
          const status = responseStatus(error);
          if (status !== undefined && [401, 403, 404, 410].includes(status)) return;
          if (
            status !== undefined &&
            status >= 400 &&
            status < 500 &&
            ![408, 425, 429].includes(status)
          )
            throw error;
          if (++uploadFailures >= 3) throw error;
        }
      }
      await delay(POLL_MS, undefined, { signal, ref: false });
    }
  }

  /** @brief Upload one playlist or segment under the current grant. */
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
