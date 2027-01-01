/**
 * @file recorder.ts
 * @brief Per-camera recording workers and time-based playback over the hub's media relay.
 */
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import {
  CAMERA_ARCHIVE_DOWNLOAD_CHUNK_BYTES,
  MAX_CAMERA_ARCHIVE_STREAMS,
  MAX_CAMERA_ARCHIVE_PLAYBACK_SECONDS,
  MAX_CAMERA_RECORDING_SEGMENT_SECONDS,
  type CameraArchive,
  type CameraArchiveDownloadUpload,
  type CameraRecordingStatus,
} from '../../shared/cameras.js';
import { startRecording, type CameraSource, type startHlsCapture } from './capture.js';
import {
  archiveSeek,
  playRecordedVideo,
  playRecordingLive,
  startDemoRecording,
} from './capture-rtsp.js';
import { cameraSource, CameraError, type StoredCamera } from './config.js';
import { CameraArchiveStorage, type ArchiveClip } from './recorder-store.js';

const retryMs = 5000;
const cleanupMs = 60_000;
const spaceCheckMs = 4000;
const maxPlaybackMs = MAX_CAMERA_ARCHIVE_PLAYBACK_SECONDS * 1000;
const maxPlaybackClips = 150; // Includes short synthetic demo fragments.
const liveBufferBytes = 4 * 1024 * 1024;
const maxDownloads = 2;

type ArchiveFile = Awaited<ReturnType<CameraArchiveStorage['acquire']>>;
type RecordingDownload = ArchiveFile & { filename: string; signal: AbortSignal };

interface RecordingWorker {
  signature: string;
  abort: AbortController;
  status: CameraRecordingStatus;
  running?: Promise<void>;
  live?: RecorderPacketFeed;
}

/** Slow viewers lose their subscription before they can delay disk recording. */
class RecorderPacketFeed {
  private readonly subscribers = new Set<PassThrough>();
  private closed = false;

  /** @brief Subscribe a consumer to the current recorder stream. */
  subscribe(): PassThrough {
    if (this.closed) throw new CameraError('Видеопоток записи завершён', 503);
    const stream = new PassThrough({ highWaterMark: liveBufferBytes });
    stream.on('error', () => {});
    stream.once('close', () => this.subscribers.delete(stream));
    this.subscribers.add(stream);
    return stream;
  }

  /** @brief Distribute the next packet to subscribers. */
  packet(data: Buffer): void {
    for (const stream of this.subscribers) {
      if (!stream.write(data)) {
        this.subscribers.delete(stream);
        stream.destroy(new Error('Просмотр отстал от потока камеры'));
      }
    }
  }

  /** @brief Close the current stream and detach consumers. */
  close(): void {
    this.closed = true;
    for (const stream of this.subscribers) stream.destroy(new Error('Видеопоток записи завершён'));
    this.subscribers.clear();
  }
}

/** @brief Resolve recorder options for the configured camera. */
function options(camera: StoredCamera): CameraSource {
  return cameraSource({ ...camera, channel: camera.recording!.channel });
}

/** @brief Find the recorded fragment covering a playback time. */
function fragmentAt(clips: ArchiveClip[], at: number): ArchiveClip {
  const clip = clips.findLast(({ startAt, endAt }) => startAt <= at && at < endAt);
  if (!clip) throw new CameraError('В выбранное время записи нет', 404);
  return clip;
}

/** @brief Coordinate recording workers and archive access. */
export class CameraRecorder {
  private readonly storage?: CameraArchiveStorage;
  private readonly workers = new Map<string, RecordingWorker>();
  private readonly downloads = new Map<
    AbortController,
    { cameraId: string; done: Promise<void> }
  >();
  private readonly removals = new Map<string, Promise<void>>();
  private readonly searches = new Map<AbortController, string>();
  private cameras = new Map<string, StoredCamera>();
  private cleanup?: Promise<void>;
  private readonly timer?: ReturnType<typeof setInterval>;
  private closed = false;

  /** @brief Enable archive maintenance only when a recordings directory is configured. */
  constructor(
    directory?: string,
    private readonly demo = false,
    requireMarker = false,
  ) {
    if (directory) {
      this.storage = new CameraArchiveStorage(directory, undefined, requireMarker);
      this.timer = setInterval(() => {
        void this.maintain().catch(() => {});
      }, cleanupMs).unref();
    }
  }

  /** @brief Align active recording workers with configured cameras. */
  reconcile(cameras: readonly StoredCamera[]): void {
    if (this.closed) return;
    this.cameras = new Map(cameras.map((camera) => [camera.id, camera]));
    for (const camera of cameras) {
      if (!this.removals.has(camera.id)) this.reconcileCamera(camera);
    }
    for (const [id, worker] of this.workers) {
      if (!this.cameras.has(id)) this.retireWorker(id, worker);
    }
    if (this.storage) void this.maintain().catch(() => {});
  }

  /** @brief Stop workers and release recorder resources. */
  async close(): Promise<void> {
    this.closed = true;
    for (const search of this.searches.keys()) search.abort();
    clearInterval(this.timer);
    const workers = [...this.workers.values()];
    const downloads = [...this.downloads.entries()];
    for (const worker of workers) worker.abort.abort();
    for (const [abort] of downloads) abort.abort();
    await Promise.allSettled([
      this.cleanup,
      ...workers.map((worker) => worker.running),
      ...downloads.map(([, { done }]) => done),
      ...this.removals.values(),
    ]);
    this.workers.clear();
  }

  /** @brief Summarize recording activity for a camera. */
  status(camera: StoredCamera): CameraRecordingStatus {
    if (!camera.recording?.enabled) return { state: 'disabled' };
    return (
      this.workers.get(camera.id)?.status ?? {
        state: 'error',
        error: 'Хранилище записей недоступно',
      }
    );
  }

  /** @brief Resolve the currently configured archive storage. */
  get archiveStorage(): CameraArchiveStorage {
    if (this.closed || !this.storage) throw new CameraError('Хранилище записей недоступно', 503);
    return this.storage;
  }

  /** @brief Retire a camera and clean its archive. */
  async removeCamera(cameraId: string): Promise<void> {
    if (this.closed) throw new CameraError('Хранилище записей недоступно', 503);
    const pending = this.removals.get(cameraId);
    if (pending) return pending;

    const remove = Promise.resolve().then(async () => {
      for (const [search, id] of this.searches) if (id === cameraId) search.abort();
      const worker = this.workers.get(cameraId);
      if (worker) this.retireWorker(cameraId, worker);
      const downloads = [...this.downloads.entries()].filter(
        ([, download]) => download.cameraId === cameraId,
      );
      for (const [abort] of downloads) abort.abort();
      await Promise.allSettled([
        this.cleanup,
        worker?.running,
        ...downloads.map(([, { done }]) => done),
      ]);
      await this.storage?.removeCamera(cameraId);
    });
    this.removals.set(cameraId, remove);
    try {
      await remove;
    } finally {
      this.removals.delete(cameraId);
    }
  }

  /** @brief Return available recording intervals. */
  async archive(camera: StoredCamera, from: number, to: number): Promise<CameraArchive> {
    const clips = (await this.storage?.clips(camera.id, from, to)) ?? [];
    const intervals = clips.map(({ startAt, endAt }) => ({
      startAt: Math.max(from, startAt),
      endAt: Math.min(to, endAt),
    }));
    return { from, to, intervals };
  }

  /** Keep a completed source file open and out of retention until the transfer finishes. */
  async openDownload(camera: StoredCamera, at: number): Promise<RecordingDownload> {
    const storage = this.storage;
    if (!storage || this.closed) throw new CameraError('Хранилище записей недоступно', 503);
    if (this.removals.has(camera.id)) throw new CameraError('Архив камеры удаляется', 409);
    if (this.downloads.size >= maxDownloads)
      throw new CameraError('Слишком много одновременных загрузок из архива', 429);

    const abort = new AbortController();
    let finish!: () => void;
    const done = new Promise<void>((resolve) => {
      finish = resolve;
    });
    this.downloads.set(abort, { cameraId: camera.id, done });
    const release = () => {
      this.downloads.delete(abort);
      finish();
    };
    let file: ArchiveFile | undefined;
    try {
      const clip = fragmentAt(await storage.clips(camera.id, at, at + 1), at);
      abort.signal.throwIfAborted();
      file = await storage.acquire(clip);
      abort.signal.throwIfAborted();
      const time = new Date(clip.startAt)
        .toISOString()
        .slice(0, 19)
        .replace('T', '_')
        .replaceAll(':', '-');
      const { handle, size, close } = file;
      return {
        handle,
        size,
        filename: `FCPLCn-${camera.id.slice(0, 8)}-${time}Z.ts`,
        signal: abort.signal,
        close: () => close().finally(release),
      };
    } catch (error) {
      try {
        await file?.close();
      } finally {
        release();
      }
      throw error;
    }
  }

  /** @brief Begin an authorized recording download. */
  async startDownload(
    camera: StoredCamera,
    grant: { id: string; ticket: string; at: number },
    upload: CameraArchiveDownloadUpload,
    requestSignal?: AbortSignal,
  ): Promise<void> {
    const file = await this.openDownload(camera, grant.at);
    if (requestSignal?.aborted) {
      await file.close();
      throw new CameraError('Запрос к архиву отменён', 408);
    }
    const transfer = async () => {
      try {
        const { filename, size, handle, signal } = file;
        const buffer = Buffer.allocUnsafe(Math.min(size, CAMERA_ARCHIVE_DOWNLOAD_CHUNK_BYTES));
        for (let offset = 0; offset < size;) {
          signal.throwIfAborted();
          const length = Math.min(buffer.length, size - offset);
          let received = 0;
          while (received < length) {
            const { bytesRead } = await handle.read(
              buffer,
              received,
              length - received,
              offset + received,
            );
            if (!bytesRead) throw new CameraError('Фрагмент архива оборвался', 503);
            received += bytesRead;
          }
          await upload(
            grant.id,
            grant.ticket,
            {
              filename,
              size,
              offset,
              content: buffer.subarray(0, length),
            },
            signal,
          );
          offset += length;
        }
      } finally {
        await file.close();
      }
    };
    // HTTPS delivers the file independently of the serialized MQTT control channel.
    void transfer().catch(() => {});
  }

  /** Resolve the exact source start before the hub acknowledges an archive stream. */
  async preparePlayback(camera: StoredCamera, at: number, request?: AbortSignal) {
    const storage = this.archiveStorage;
    if (this.searches.size >= MAX_CAMERA_ARCHIVE_STREAMS)
      throw new CameraError('Слишком много одновременных запросов к архиву', 429);
    const search = new AbortController();
    this.searches.set(search, camera.id);
    const signal = AbortSignal.any([
      search.signal,
      AbortSignal.timeout(8000),
      ...(request ? [request] : []),
    ]);
    try {
      const clips = await this.playbackClips(camera.id, at);
      const first = clips[0];
      const file = await storage.acquire(first);
      try {
        const { offsetMs, byteOffset } = await archiveSeek(
          file.handle.fd,
          first.endAt - first.startAt,
          at - first.startAt,
          signal,
        );
        signal.throwIfAborted();
        if (byteOffset >= file.size) throw new Error('Invalid video position');
        const archiveStartAt = first.startAt + offsetMs;
        return {
          archiveStartAt,
          play: (directory: string, abort: AbortSignal) =>
            this.play(clips, archiveStartAt, byteOffset, directory, abort),
        };
      } catch {
        throw new CameraError('Не удалось определить начало видеозаписи', 503);
      } finally {
        await file.close();
      }
    } finally {
      this.searches.delete(search);
    }
  }

  /** Reuse one RTSP connection when the chosen viewing and recording profiles coincide. */
  async stream(
    camera: StoredCamera,
    source: CameraSource,
    directory: string,
    signal: AbortSignal,
    fallback: typeof startHlsCapture,
  ): Promise<void> {
    const worker = this.workers.get(camera.id);
    if (camera.recording?.enabled && camera.recording.channel === source.channel && worker) {
      for (
        let attempt = 0;
        attempt < 30 && !worker.live && worker.status.state === 'starting';
        attempt++
      ) {
        if (worker.abort.signal.aborted) break;
        await delay(100, undefined, { signal, ref: false });
      }
      const live = worker.live;
      if (live && !worker.abort.signal.aborted) {
        return playRecordingLive(() => live.subscribe(), directory, signal);
      }
    }
    return fallback(source, directory, signal);
  }

  /** @brief Start playback from a selected archive offset. */
  private async play(
    clips: ArchiveClip[],
    archiveStartAt: number,
    byteOffset: number,
    directory: string,
    signal: AbortSignal,
  ): Promise<void> {
    const storage = this.storage;
    if (!storage) throw new CameraError('Хранилище записей недоступно', 503);
    const files: Awaited<ReturnType<CameraArchiveStorage['acquire']>>[] = [];
    try {
      for (const clip of clips) {
        signal.throwIfAborted();
        files.push(await storage.acquire(clip));
      }
      await playRecordedVideo(
        files.map(({ handle }, index) => ({
          fd: handle.fd,
          seconds: (clips[index].endAt - (index ? clips[index].startAt : archiveStartAt)) / 1000,
        })),
        byteOffset,
        directory,
        signal,
      );
    } finally {
      await Promise.allSettled(files.map((file) => file.close()));
    }
  }

  /** @brief Select and hold the clips required by playback. */
  private async playbackClips(id: string, at: number): Promise<ArchiveClip[]> {
    const clips = (await this.storage?.clips(id, at, at + maxPlaybackMs)) ?? [];
    const first = fragmentAt(clips, at);
    const selected = [first];
    for (const clip of clips) {
      if (clip.session !== first.session || clip.startAt <= first.startAt) continue;
      if (Math.abs(clip.startAt - selected.at(-1)!.endAt) > 250) break;
      selected.push(clip);
      if (selected.length >= maxPlaybackClips) break;
    }
    return selected;
  }

  /** @brief Bring one camera worker in line with its settings. */
  private reconcileCamera(camera: StoredCamera): void {
    const storage = this.storage;
    const previous = this.workers.get(camera.id);
    if (!storage || !camera.recording?.enabled) {
      if (previous) this.retireWorker(camera.id, previous);
      return;
    }
    const signature = JSON.stringify([options(camera), camera.recording.folder]);
    if (previous?.signature === signature && !previous.abort.signal.aborted) return;
    previous?.abort.abort();
    const worker: RecordingWorker = {
      signature,
      abort: new AbortController(),
      status: { state: 'starting' },
    };
    this.workers.set(camera.id, worker);
    worker.running = (async () => {
      await previous?.running;
      await this.run(storage, camera, worker);
    })().catch(() => {});
  }

  /** @brief Stop a superseded camera worker. */
  private retireWorker(id: string, worker: RecordingWorker): void {
    if (worker.abort.signal.aborted) return;
    worker.abort.abort();
    // Keep retiring producers visible to a new setting and to shutdown until they settle.
    void worker.running?.finally(() => {
      if (this.workers.get(id) === worker) this.workers.delete(id);
    });
  }

  /** @brief Drive the recording loop while its worker is active. */
  private async run(storage: CameraArchiveStorage, camera: StoredCamera, worker: RecordingWorker) {
    const { signal } = worker.abort;
    while (!signal.aborted) {
      try {
        const path = await storage.createCameraDirectory(this.cameras.get(camera.id) ?? camera);
        await this.checkSpace(storage);
        signal.throwIfAborted();
        await this.record(storage, camera, path, worker);
      } catch (error) {
        if (signal.aborted) break;
        const diskFull = (error as NodeJS.ErrnoException).code === 'ENOSPC';
        worker.status = {
          ...worker.status,
          state: 'error',
          error: diskFull
            ? 'Место для записей закончилось'
            : error instanceof CameraError
              ? error.message
              : 'Запись прервалась. Повторяю подключение',
        };
      }
      await delay(retryMs, undefined, { signal, ref: false }).catch(() => {});
    }
  }

  /** @brief Write the next recording segment. */
  private async record(
    storage: CameraArchiveStorage,
    camera: StoredCamera,
    path: string,
    worker: RecordingWorker,
  ) {
    const session = randomUUID().replaceAll('-', '');
    const directory = await storage.beginWriting(path, session);
    const live = new RecorderPacketFeed();
    worker.live = live;
    const diskAbort = new AbortController();
    const signal = AbortSignal.any([worker.abort.signal, diskAbort.signal]);
    let checking = false;
    const timer = setInterval(() => {
      if (checking || signal.aborted) return;
      checking = true;
      void this.checkSpace(storage)
        .catch((error: unknown) => diskAbort.abort(error))
        .finally(() => {
          checking = false;
        });
    }, spaceCheckMs).unref();
    let anchor: number | undefined;
    worker.status = { state: 'starting', lastRecordedAt: worker.status.lastRecordedAt };
    try {
      const output = {
        directory,
        signal,
        packet: (data: Buffer) => live.packet(data),
        active: () => {
          if (!signal.aborted && worker.status.state !== 'recording') {
            worker.status = { state: 'recording', lastRecordedAt: worker.status.lastRecordedAt };
          }
        },
        segment: async (name: string, startSeconds: number, endSeconds: number) => {
          if (diskAbort.signal.aborted) return;
          const duration = endSeconds - startSeconds;
          // A malformed duration leaves a closed .ts file out of reach of archive rotation.
          // End this worker attempt so finishWriting clears the entire scratch directory.
          if (
            !Number.isFinite(duration) ||
            duration <= 0 ||
            duration > MAX_CAMERA_RECORDING_SEGMENT_SECONDS
          )
            throw new CameraError('Некорректная длительность фрагмента записи', 424);
          anchor ??= Date.now() - Math.round(endSeconds * 1000);
          const startAt = anchor + Math.round(startSeconds * 1000);
          const endAt = anchor + Math.round(endSeconds * 1000);
          await storage.publish(join(directory, name), path, { startAt, endAt, session });
          worker.status = { state: 'recording', lastRecordedAt: endAt };
        },
      };
      if (this.demo) await startDemoRecording(output);
      else await startRecording(options(camera), output);
    } finally {
      clearInterval(timer);
      worker.live = undefined;
      live.close();
      await storage.finishWriting(directory).catch(() => {});
    }
  }

  /** @brief Check available recording space before capture. */
  private async checkSpace(storage: CameraArchiveStorage) {
    if (await storage.reserveAvailable()) return;
    await this.maintain(false);
    if (!(await storage.reserveAvailable()))
      throw new CameraError('В папке архива недостаточно свободного места', 507);
  }

  /** @brief Apply retention and clean unfinished recordings. */
  private maintain(expired = true): Promise<void> {
    if (!this.storage || this.closed) return Promise.resolve();
    if (this.removals.size) return this.cleanup ?? Promise.resolve();
    this.cleanup ??= this.storage.prune(this.cameras, expired).finally(() => {
      this.cleanup = undefined;
    });
    return this.cleanup;
  }
}
