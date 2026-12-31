/**
 * @file camera-media.ts
 * @brief Short-lived, home-scoped HLS relay. Neither credentials nor recordings are stored here.
 */
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import {
  CAMERA_STREAM_IDLE_MS,
  MAX_CAMERA_ARCHIVE_STREAMS,
  MAX_CAMERA_PLAYLIST_BYTES,
  cameraMediaLimit,
  cameraPlaylistSegments,
  type CameraSnapshotOptions,
} from '../../hub/shared/cameras.js';
import { CloudError } from './errors.js';

const maxStreams = 96;
const maxHomeLiveStreams = 24;
const maxHomeViewers = 96;
const maxViewers = 512;
const maxSegments = 10;
const maxBufferedBytes = 256 * 1024 * 1024;
const maxSendingBytes = 128 * 1024 * 1024;
// Every stream needs room for its published playlist and its replacement, even when video fills the buffer.
const playlistReserve = 2 * maxStreams * MAX_CAMERA_PLAYLIST_BYTES;
const staleArchiveMs = 15_000;
// Allow an established hub producer to detect a stalled playlist and reopen RTSP.
const liveReconnectGraceMs = 35_000;
const interruptedStream = 'Видеопоток камеры прервался';

interface ViewerScope {
  homeId: string;
  hubId: string;
  userId: string;
}

interface Playback extends CameraSnapshotOptions {
  cameraId: string;
  archiveAt?: number;
  allowHevc?: boolean;
}

interface UploadGrant {
  id: string;
  ticket: string;
}

interface Stream {
  id: string;
  homeId: string;
  startedBy: string;
  key?: string;
  viewers: Set<string>;
  start: Promise<void>;
  secretHash: Buffer;
  startDeadline: number;
  archive: boolean;
  ended: boolean;
  failed: boolean;
  uploading: boolean;
  playlist?: Buffer;
  publishedAt?: number;
  listed: string[];
  segments: Map<string, Buffer>;
  retiredSegments: Set<string>;
}

interface Viewer extends ViewerScope {
  stream: Stream;
  expires: number;
}

/** @brief Digest a media grant before comparing it with incoming requests. */
const hash = (secret: string) => createHash('sha256').update(secret).digest();

/** @brief Hold active HLS streams, viewer grants and bounded media buffers. */
export class CloudCameraMedia {
  private readonly streams = new Map<string, Stream>();
  private readonly shared = new Map<string, Stream>();
  private readonly viewers = new Map<string, Viewer>();
  private incomingBytes = 0;
  private sendingBytes = 0;

  /** @brief Set the shared byte budget for active camera streams. */
  constructor(private readonly bufferBytes = maxBufferedBytes) {}

  /** @brief Drop expired viewers and unused streams. */
  expire(): void {
    const now = performance.now();
    for (const [id, viewer] of this.viewers) {
      if (viewer.expires <= now) this.remove(id);
    }
    for (const stream of this.streams.values()) {
      const uploadDeadline =
        stream.publishedAt === undefined
          ? stream.startDeadline
          : stream.publishedAt + (stream.archive ? staleArchiveMs : liveReconnectGraceMs);
      if (!stream.ended && uploadDeadline <= now) this.removeStream(stream);
    }
  }

  /** @brief Release all active viewer sessions and buffered media. */
  clear(): void {
    this.streams.clear();
    this.shared.clear();
    this.viewers.clear();
  }

  /** @brief Attach an authorized viewer to a compatible media stream. */
  async open(
    scope: ViewerScope,
    playback: Playback,
    start: (grant: UploadGrant) => Promise<void>,
    signal?: AbortSignal,
  ): Promise<{ id: string }> {
    signal?.throwIfAborted();
    this.expire();
    if (
      this.viewers.size >= maxViewers ||
      [...this.viewers.values()].filter((viewer) => viewer.homeId === scope.homeId).length >=
        maxHomeViewers
    )
      throw new CloudError('Лимит одновременно открытых окон камер достигнут', 429);
    const archive = playback.archiveAt !== undefined;
    const key = archive
      ? undefined
      : JSON.stringify([
          scope.homeId,
          scope.hubId,
          playback.cameraId,
          playback.channel,
          playback.quality ?? 'high',
          playback.allowHevc === true,
        ]);
    const existing = key && this.shared.get(key);
    const reused = existing && !existing.failed ? existing : undefined;
    const stream = reused ?? this.createStream(scope, archive, key, start);
    // The first viewer retains the upload identifier for compatibility. Additional
    // viewers each receive a private identifier, irrespective of how many users join.
    const id = reused ? randomUUID() : stream.id;
    this.viewers.set(id, { ...scope, stream, expires: performance.now() + CAMERA_STREAM_IDLE_MS });
    stream.viewers.add(id);
    const cancel = () => this.remove(id);
    signal?.addEventListener('abort', cancel, { once: true });
    try {
      await stream.start;
      signal?.throwIfAborted();
      this.viewer(id, scope.homeId, scope.userId, scope.hubId);
      return { id };
    } catch (error) {
      this.remove(id);
      throw error;
    } finally {
      signal?.removeEventListener('abort', cancel);
    }
  }

  /** @brief Allocate a shared source and start hub capture. */
  private createStream(
    scope: ViewerScope,
    archive: boolean,
    key: string | undefined,
    start: (grant: UploadGrant) => Promise<void>,
  ): Stream {
    const homeStreams = [...this.streams.values()].filter(
      (row) => row.homeId === scope.homeId && row.archive === archive,
    );
    if (
      this.streams.size >= maxStreams ||
      homeStreams.length >= (archive ? MAX_CAMERA_ARCHIVE_STREAMS : maxHomeLiveStreams)
    )
      throw new CloudError('Лимит одновременно открытых видеопотоков достигнут', 429);
    const id = randomUUID();
    const ticket = randomBytes(32).toString('base64url');
    const stream: Stream = {
      id,
      homeId: scope.homeId,
      startedBy: scope.userId,
      key,
      viewers: new Set<string>(),
      start: Promise.resolve().then(() => {
        if (this.streams.get(id) !== stream)
          throw new CloudError('Сеанс просмотра камеры завершён', 410);
        return start({ id, ticket });
      }),
      secretHash: hash(ticket),
      startDeadline: performance.now() + CAMERA_STREAM_IDLE_MS,
      archive,
      ended: false,
      failed: false,
      uploading: false,
      listed: [],
      segments: new Map(),
      retiredSegments: new Set(),
    };
    this.streams.set(id, stream);
    if (key) this.shared.set(key, stream);
    return stream;
  }

  /** @brief Remove a viewer by its stream handle. */
  remove(id: string): Stream | undefined {
    const viewer = this.viewers.get(id);
    if (!viewer) return;
    this.viewers.delete(id);
    const { stream } = viewer;
    stream.viewers.delete(id);
    if (stream.viewers.size) return;
    this.removeStream(stream);
    return stream;
  }

  /** @brief Close a viewer after checking its home, user and hub. */
  stop(id: string, homeId: string, userId: string, hubId: string | null): string | undefined {
    this.viewer(id, homeId, userId, hubId);
    const closed = this.remove(id);
    // The hub authorizes direct cancellation against the creator of the upload.
    // If another family member closes the last view, the hub sees 410 on its next upload.
    if (closed?.startedBy === userId) return closed.id;
  }

  /** @brief Retire the source stream and its media buffers. */
  private removeStream(stream: Stream): void {
    this.streams.delete(stream.id);
    if (stream.key && this.shared.get(stream.key) === stream) this.shared.delete(stream.key);
    for (const id of stream.viewers) this.viewers.delete(id);
    stream.viewers.clear();
    stream.segments.clear();
    stream.retiredSegments.clear();
    stream.playlist = undefined;
  }

  /** @brief Read a permitted playlist or segment for one viewer. */
  view(id: string, homeId: string, userId: string, hubId: string | null, filename?: string) {
    const viewer = this.viewer(id, homeId, userId, hubId);
    const { stream } = viewer;
    if (stream.failed && stream.publishedAt !== undefined)
      throw new CloudError(interruptedStream, 503);
    if (filename === undefined || filename === 'index.m3u8') {
      viewer.expires = performance.now() + CAMERA_STREAM_IDLE_MS;
      return stream.playlist;
    }
    const segment = stream.segments.get(filename);
    if (segment) viewer.expires = performance.now() + CAMERA_STREAM_IDLE_MS;
    return segment;
  }

  /** @brief Report startup and playback readiness to a viewer. */
  status(id: string, homeId: string, userId: string, hubId: string | null) {
    const viewer = this.viewer(id, homeId, userId, hubId);
    const { stream } = viewer;
    if (stream.failed)
      throw new CloudError(
        stream.archive
          ? 'Не удалось воспроизвести выбранный фрагмент архива'
          : stream.publishedAt === undefined
            ? 'Камера не запустила видео. Проверьте подключение и канал'
            : interruptedStream,
        503,
      );
    viewer.expires = performance.now() + CAMERA_STREAM_IDLE_MS;
    return { ready: Boolean(stream.playlist) };
  }

  /** @brief Account for bytes held by an outgoing response. */
  reserveSend(length: number): () => void {
    if (this.sendingBytes + length > maxSendingBytes)
      throw new CloudError('Достигнут лимит одновременной передачи видео', 429);
    this.sendingBytes += length;
    return () => {
      this.sendingBytes -= length;
    };
  }

  /** @brief Mark a ticketed source upload as failed. */
  reportFailure(id: string, ticket: string): void {
    const stream = this.claimedStream(id, ticket);
    if (stream.archive && stream.playlist) return;
    stream.failed = true;
    stream.playlist = undefined;
    stream.listed = [];
    stream.segments.clear();
    stream.retiredSegments.clear();
  }

  /** @brief Check that a viewer handle belongs to the calling scope. */
  private viewer(id: string, homeId: string, userId: string, hubId: string | null): Viewer {
    this.expire();
    const viewer = this.viewers.get(id);
    if (!viewer || viewer.homeId !== homeId || viewer.userId !== userId || viewer.hubId !== hubId)
      throw new CloudError('Сеанс просмотра камеры завершён', 404);
    return viewer;
  }

  /** @brief Resolve a source stream by its upload ticket. */
  private claimedStream(id: string, ticket: string): Stream {
    this.expire();
    const stream = this.streams.get(id);
    if (!stream) throw new CloudError('Сеанс просмотра камеры завершён', 410);
    if (!timingSafeEqual(hash(ticket), stream.secretHash))
      throw new CloudError('Не удалось подтвердить доступ хаба к видеосеансу', 403);
    return stream;
  }

  /** @brief Validate a media upload before making it available. */
  async upload(
    id: string,
    ticket: string,
    filename: string,
    length: number,
    read: () => Promise<Buffer>,
  ): Promise<void> {
    const stream = this.claimedStream(id, ticket);
    if (stream.failed) throw new CloudError('Сеанс просмотра камеры завершён', 410);
    if (stream.uploading) throw new CloudError('Сегмент ещё принимается', 429);
    if (!Number.isSafeInteger(length) || length < 1 || length > cameraMediaLimit(filename))
      throw new CloudError('Недопустимый размер файла видеопотока', 413);
    this.reserveUpload(
      length,
      filename === 'index.m3u8' ? this.bufferBytes : this.bufferBytes - playlistReserve,
    );
    stream.uploading = true;
    try {
      const content = await read();
      this.expire();
      if (stream.failed || this.streams.get(id) !== stream)
        throw new CloudError('Сеанс просмотра камеры завершён', 410);
      if (content.length !== length)
        throw new CloudError('Недопустимый размер файла видеопотока', 413);
      if (filename === 'index.m3u8') {
        this.publishPlaylist(stream, content);
        return;
      }
      this.saveSegment(stream, filename, content);
    } finally {
      stream.uploading = false;
      this.incomingBytes -= length;
    }
  }

  /** @brief Reserve temporary input capacity before reading a payload. */
  private reserveUpload(length: number, budget: number): void {
    let needed = this.incomingBytes + length;
    for (const stream of this.streams.values()) {
      needed += stream.playlist?.length ?? 0;
      for (const segment of stream.segments.values()) needed += segment.length;
    }
    // Keep segments used by the current playlist or awaiting their first publication.
    // Expired playlist segments may still be useful to browsers holding an earlier manifest.
    for (const stream of this.streams.values()) {
      if (needed <= budget) break;
      for (const name of stream.retiredSegments) {
        needed -= stream.segments.get(name)?.length ?? 0;
        stream.segments.delete(name);
        stream.retiredSegments.delete(name);
        if (needed <= budget) break;
      }
    }
    if (needed > budget) throw new CloudError('Буфер видеопотоков заполнен', 429);
    this.incomingBytes += length;
  }

  /** @brief Publish a validated HLS playlist and retain referenced clips. */
  private publishPlaylist(stream: Stream, data: Buffer): void {
    let segments: string[];
    try {
      segments = cameraPlaylistSegments(data);
    } catch {
      throw new CloudError('Некорректный плейлист камеры', 422);
    }
    if (segments.some((filename) => !stream.segments.has(filename)))
      throw new CloudError('Видеосегменты ещё не доставлены', 409);
    for (const name of stream.listed)
      if (!segments.includes(name)) stream.retiredSegments.add(name);
    for (const name of segments) stream.retiredSegments.delete(name);
    stream.listed = segments;
    stream.playlist = data;
    stream.publishedAt = performance.now();
    stream.ended = stream.archive && data.toString('ascii').trimEnd().endsWith('\n#EXT-X-ENDLIST');
  }

  /** @brief Insert a bounded segment in the active stream buffer. */
  private saveSegment(stream: Stream, name: string, data: Buffer): void {
    if (data.length % 188 !== 0 || data[0] !== 0x47)
      throw new CloudError('Файл видеопотока должен содержать MPEG-TS', 422);
    const saved = stream.segments.get(name);
    if (saved) {
      if (!saved.equals(data))
        throw new CloudError('Видео изменилось в пределах одного сегмента', 409);
      return;
    }
    if (stream.segments.size >= maxSegments) {
      const evicted = [...stream.segments.keys()].find((key) => !stream.listed.includes(key));
      if (!evicted) throw new CloudError('Буфер видеопотока заполнен', 429);
      stream.segments.delete(evicted);
      stream.retiredSegments.delete(evicted);
    }
    stream.segments.set(name, data);
  }
}
