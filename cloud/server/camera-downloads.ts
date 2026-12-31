/**
 * @file camera-downloads.ts
 * @brief Relay a completed archive file from the paired hub to a browser in bounded chunks.
 */
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { once } from 'node:events';
import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  CAMERA_ARCHIVE_DOWNLOAD_CHUNK_BYTES,
  MAX_CAMERA_ARCHIVE_DOWNLOAD_BYTES,
  cameraArchiveDownloadFilename,
} from '../../hub/shared/cameras.js';
import { CloudError } from './errors.js';

const maxDownloads = 8;
const maxHomeDownloads = 2;
const chunkTimeoutMs = 100_000;

interface DownloadScope {
  homeId: string;
  hubId: string;
  userId: string;
}

interface DownloadFile {
  filename: string;
  size: number;
}

interface Download extends DownloadScope {
  id: string;
  hash: Buffer;
  response: ServerResponse;
  abort: AbortController;
  approval: ReturnType<typeof deferred<boolean>>;
  completion: ReturnType<typeof deferred<CloudError | undefined>>;
  authorize: () => Promise<void>;
  onClose: () => void;
  timeout?: ReturnType<typeof setTimeout>;
  busy: boolean;
  offset: number;
  file?: DownloadFile;
}

/** @brief Expose completion signals for one pending archive transfer. */
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
}

/** @brief Digest the private ticket used to authorize an upload. */
function secretHash(ticket: string) {
  return createHash('sha256').update(ticket).digest();
}

/** @brief Report an archive transfer that can no longer be served. */
const unavailable = () => new CloudError('Скачивание записи завершено', 410);

/** @brief Read a bounded numeric header from an incoming archive chunk. */
function integerHeader(value: string | string[] | undefined): number {
  return typeof value === 'string' && /^\d{1,10}$/.test(value) ? Number(value) : NaN;
}

/** @brief Bridge an authorized hub upload to the waiting viewer. */
export class CloudCameraDownloads {
  private readonly active = new Map<string, Download>();

  /** @brief Bind a pending download to the viewer response and grant. */
  start(scope: DownloadScope, response: ServerResponse, authorize: () => Promise<void>) {
    const home = [...this.active.values()].filter((item) => item.homeId === scope.homeId);
    if (
      this.active.size >= maxDownloads ||
      home.length >= maxHomeDownloads ||
      home.some((item) => item.hubId === scope.hubId && item.userId === scope.userId)
    )
      throw new CloudError('Дождитесь окончания текущей загрузки записи', 429);
    if (response.destroyed) throw unavailable();

    const id = randomUUID();
    const ticket = randomBytes(32).toString('base64url');
    const download: Download = {
      ...scope,
      id,
      hash: secretHash(ticket),
      response,
      abort: new AbortController(),
      approval: deferred(),
      completion: deferred(),
      authorize,
      onClose: () => this.finish(download, unavailable()),
      busy: false,
      offset: 0,
    };
    this.active.set(id, download);
    response.once('close', download.onClose);
    this.refresh(download);
    return {
      id,
      ticket,
      signal: download.abort.signal,
      approved: () => download.approval.resolve(true),
      done: download.completion.promise,
      close: () => this.finish(download, unavailable()),
    };
  }

  /** @brief Accept one ordered archive chunk using its upload ticket. */
  async receive(id: string, ticket: string, request: IncomingMessage): Promise<void> {
    const download = this.active.get(id);
    if (!download) throw unavailable();
    if (!timingSafeEqual(secretHash(ticket), download.hash))
      throw new CloudError('Не удалось подтвердить право хаба на передачу записи', 403);
    if (download.busy) throw new CloudError('Предыдущая часть записи ещё передаётся', 429);

    const headers = request.headers;
    const filename = headers['x-fcplcn-archive-name'];
    const size = integerHeader(headers['x-fcplcn-archive-size']);
    const offset = integerHeader(headers['x-fcplcn-archive-offset']);
    const length = integerHeader(headers['content-length']);
    if (
      headers['content-type'] !== 'video/mp2t' ||
      !cameraArchiveDownloadFilename(filename) ||
      !(size > 0 && size <= MAX_CAMERA_ARCHIVE_DOWNLOAD_BYTES) ||
      !(length > 0 && length <= CAMERA_ARCHIVE_DOWNLOAD_CHUNK_BYTES) ||
      offset !== download.offset ||
      offset + length > size ||
      (download.file && (download.file.filename !== filename || download.file.size !== size))
    ) {
      const error = new CloudError('Недопустимая часть файла записи', 422);
      this.finish(download, error);
      throw error;
    }

    download.busy = true;
    const signal = download.abort.signal;
    const stopReading = () => {
      if (!request.complete) request.destroy();
    };
    signal.addEventListener('abort', stopReading, { once: true });
    try {
      // The upload can arrive before the control reply. Do not send the file before authorization.
      if (!(await download.approval.promise) || signal.aborted) throw unavailable();
      this.refresh(download);
      const content = Buffer.allocUnsafe(length);
      let received = 0;
      for await (const chunk of request) {
        const bytes = chunk as Uint8Array;
        if (received + bytes.length > length)
          throw new CloudError('Часть файла записи слишком велика', 413);
        content.set(bytes, received);
        received += bytes.length;
      }
      if (received !== length)
        throw new CloudError('Часть файла записи получена не полностью', 422);
      await download.authorize();
      if (signal.aborted) throw unavailable();

      const { response } = download;
      if (!download.file) {
        download.file = { filename, size };
        response.writeHead(200, {
          'Cache-Control': 'no-store',
          'Content-Type': 'video/mp2t',
          'Content-Disposition': `attachment; filename="${filename}"`,
          'Content-Length': size,
        });
      }
      this.refresh(download);
      if (!response.write(content)) await once(response, 'drain', { signal });
      download.offset += length;
      if (download.offset === size) {
        response.end();
        this.finish(download);
      }
    } catch (reason) {
      const error =
        reason instanceof CloudError ? reason : new CloudError('Передача записи прервалась', 502);
      this.finish(download, error);
      throw error;
    } finally {
      signal.removeEventListener('abort', stopReading);
      download.busy = false;
    }
  }

  /** @brief Cancel pending camera archive transfers. */
  clear(): void {
    for (const download of this.active.values()) this.finish(download, unavailable());
  }

  /** @brief Refresh the transfer inactivity timeout. */
  private refresh(download: Download) {
    clearTimeout(download.timeout);
    download.timeout = setTimeout(
      () => this.finish(download, new CloudError('Хаб не передал файл записи вовремя', 504)),
      chunkTimeoutMs,
    ).unref();
  }

  /** @brief Close a transfer and release its pending download slot. */
  private finish(download: Download, error?: CloudError) {
    if (!this.active.delete(download.id)) return;
    clearTimeout(download.timeout);
    download.response.removeListener('close', download.onClose);
    download.abort.abort(error);
    download.approval.resolve(false);
    download.completion.resolve(error);
  }
}
