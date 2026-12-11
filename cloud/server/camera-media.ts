/** @file Short-lived, home-scoped HLS relay. Neither credentials nor recordings are stored here. */
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import {
  CAMERA_STREAM_IDLE_MS,
  MAX_CAMERA_PLAYLIST_BYTES,
  cameraMediaLimit,
  cameraPlaylistSegments,
} from '../../hub/shared/cameras.js';
import { CloudError } from './errors.js';

const maxStreams = 16;
const maxHomeStreams = 2;
const maxSegments = 10;
const maxBufferedBytes = 128 * 1024 * 1024;
// Every stream needs room for its published playlist and its replacement, even when video fills the buffer.
const maxBufferedSegmentBytes = maxBufferedBytes - 2 * maxStreams * MAX_CAMERA_PLAYLIST_BYTES;
const staleMediaMs = 15_000;

interface Stream {
  id: string;
  homeId: string;
  hubId: string;
  userId: string;
  secretHash: Buffer;
  expires: number;
  startDeadline: number;
  uploading: boolean;
  playlist?: Buffer;
  publishedAt?: number;
  listed: string[];
  segments: Map<string, Buffer>;
  retiredSegments: Set<string>;
}

const hash = (secret: string) => createHash('sha256').update(secret).digest();

export class CloudCameraMedia {
  private readonly streams = new Map<string, Stream>();
  private incomingBytes = 0;

  expire(): void {
    const now = performance.now();
    for (const [id, stream] of this.streams) {
      const uploadDeadline =
        stream.publishedAt === undefined ? stream.startDeadline : stream.publishedAt + staleMediaMs;
      if (stream.expires <= now || uploadDeadline <= now) this.streams.delete(id);
    }
  }

  clear(): void {
    this.streams.clear();
  }

  create(homeId: string, hubId: string, userId: string): { id: string; ticket: string } {
    this.expire();
    if (
      this.streams.size >= maxStreams ||
      [...this.streams.values()].filter((row) => row.homeId === homeId).length >= maxHomeStreams
    )
      throw new CloudError('Лимит одновременно открытых видеопотоков достигнут', 429);
    const id = randomUUID();
    const ticket = randomBytes(32).toString('base64url');
    const expires = performance.now() + CAMERA_STREAM_IDLE_MS;
    this.streams.set(id, {
      id,
      homeId,
      hubId,
      userId,
      secretHash: hash(ticket),
      expires,
      startDeadline: expires,
      uploading: false,
      listed: [],
      segments: new Map(),
      retiredSegments: new Set(),
    });
    return { id, ticket };
  }

  remove(id: string): void {
    this.streams.delete(id);
  }

  view(id: string, homeId: string, userId: string, hubId: string | null, filename?: string) {
    this.expire();
    const stream = this.streams.get(id);
    if (!stream || stream.homeId !== homeId || stream.userId !== userId || stream.hubId !== hubId)
      throw new CloudError('Сеанс просмотра камеры завершён', 404);
    if (filename === undefined || filename === 'index.m3u8') {
      stream.expires = performance.now() + CAMERA_STREAM_IDLE_MS;
      return stream.playlist;
    }
    return stream.segments.get(filename);
  }

  async upload(
    id: string,
    ticket: string,
    filename: string,
    length: number,
    read: () => Promise<Buffer>,
  ): Promise<void> {
    this.expire();
    const stream = this.streams.get(id);
    if (!stream) throw new CloudError('Сеанс просмотра камеры завершён', 410);
    if (!timingSafeEqual(hash(ticket), stream.secretHash))
      throw new CloudError('Не удалось подтвердить доступ хаба к видеосеансу', 403);
    if (stream.uploading) throw new CloudError('Сегмент ещё принимается', 429);
    if (!Number.isSafeInteger(length) || length < 1 || length > cameraMediaLimit(filename))
      throw new CloudError('Недопустимый размер файла видеопотока', 413);
    this.reserveUpload(
      length,
      filename === 'index.m3u8' ? maxBufferedBytes : maxBufferedSegmentBytes,
    );
    stream.uploading = true;
    try {
      const content = await read();
      this.expire();
      if (this.streams.get(id) !== stream)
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
  }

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
