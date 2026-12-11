/** @file Capture camera images and HLS over an RTSP connection pinned to the camera. */
import { spawn } from 'node:child_process';
import { createConnection, createServer, type Socket } from 'node:net';
import { join } from 'node:path';
import { Transform, type TransformCallback } from 'node:stream';
import {
  MAX_CAMERA_JPEG_BYTES,
  type CameraQuality,
  type CameraRtspAuthentication,
} from '../../shared/cameras.js';
import type { CameraCredentials } from './capture-http.js';

const maxHeaderBytes = 16 * 1024;
const maxSdpBytes = 256 * 1024;
const maxDecodedPixels = 20_000_000;
export const MAX_CAMERA_NATIVE_JPEG_BYTES = 8 * 1024 * 1024;
const ffmpegArguments = [
  '-nostdin',
  '-hide_banner',
  '-loglevel',
  'error',
  '-max_alloc',
  String(64 * 1024 * 1024),
  '-max_pixels',
  String(maxDecodedPixels),
  '-threads',
  '1',
];
const rtspInputArguments = [
  '-protocol_whitelist',
  'pipe,tcp',
  '-f',
  'concat',
  '-safe',
  '0',
  '-i',
  'pipe:0',
];

const photoPresets = {
  low: { width: 640, height: 360, quantizer: 10 },
  medium: { width: 1280, height: 720, quantizer: 5 },
  high: { width: Infinity, height: Infinity, quantizer: 2 },
} satisfies Record<CameraQuality, { width: number; height: number; quantizer: number }>;
const videoPresets = {
  low: { width: 640, height: 360, fps: 10, quantizer: 28, bitrate: '550k' },
  medium: { width: 1280, height: 720, fps: 15, quantizer: 23, bitrate: '2500k' },
  high: { width: 1920, height: 1080, fps: 20, quantizer: 19, bitrate: '8M' },
} satisfies Record<
  CameraQuality,
  { width: number; height: number; fps: number; quantizer: number; bitrate: string }
>;

function scaleFilter(width: number, height: number) {
  return `scale=w=min(${width}\\,iw):h=min(${height}\\,ih):force_original_aspect_ratio=decrease:force_divisible_by=2`;
}

export interface PhotoCaptureOptions {
  quality?: CameraQuality;
  maxBytes?: number;
}

interface VideoFormat {
  codec_name?: string;
  pix_fmt?: string;
  width?: number;
  height?: number;
}

/** Repackage ordinary browser video up to UHD. Leave incompatible color formats to the encoder. */
function canCopyVideo(format: VideoFormat | undefined, allowHevc: boolean): boolean {
  if (!format) return false;
  const { width, height, codec_name: codec, pix_fmt: pixels } = format;
  if (!width || !height || width > 4096 || height > 4096 || width * height > 4096 * 2304)
    return false;
  const eightBit420 = pixels === 'yuv420p' || pixels === 'yuvj420p';
  return eightBit420 && (codec === 'h264' || (allowHevc && codec === 'hevc'));
}

/** Strip the possibility of FFmpeg opening another connection from a server-controlled Location. */
export class RtspReplyGuard extends Transform {
  private pending = Buffer.alloc(0);
  private bodyBytes = 0;

  override _transform(chunk: Buffer, _encoding: BufferEncoding, callback: TransformCallback) {
    let data = this.pending.length ? Buffer.concat([this.pending, chunk]) : chunk;
    try {
      while (data.length) {
        if (this.bodyBytes) {
          const bytes = Math.min(this.bodyBytes, data.length);
          this.push(data.subarray(0, bytes));
          this.bodyBytes -= bytes;
          data = data.subarray(bytes);
          continue;
        }

        if (data[0] === 0x24) {
          if (data.length < 4) break;
          // Interleaved RTP/RTCP packets use a four-byte header with a 16-bit payload length.
          this.bodyBytes = 4 + data.readUInt16BE(2);
          continue;
        }

        const headerEnd = data.indexOf('\r\n\r\n');
        if (headerEnd > maxHeaderBytes || (headerEnd === -1 && data.length > maxHeaderBytes))
          throw new Error('Слишком длинный ответ RTSP.');
        if (headerEnd === -1) break;
        const header = data.subarray(0, headerEnd).toString('latin1');
        this.bodyBytes = headerEnd + 4 + contentLength(header);
      }
      this.pending = data.length ? Buffer.from(data) : Buffer.alloc(0);
      callback();
    } catch (error) {
      callback(error as Error);
    }
  }
}

function contentLength(header: string): number {
  const [statusLine, ...headers] = header.split('\r\n');
  const status = /^RTSP\/1\.0 ([1-5]\d{2})(?: [\x20-\x7e]*)?$/.exec(statusLine);
  // Neither redirects nor server-initiated requests are forwarded to FFmpeg.
  if (!status || status[1][0] === '3' || statusLine.length > 2048)
    throw new Error('Камера вернула недопустимый ответ RTSP.');
  let length: number | undefined;
  for (const line of headers) {
    // Keep framing identical to FFmpeg by rejecting folded lines and ambiguous header syntax.
    const field = /^([a-z\d_-]+):([^\x00-\x08\x0a-\x1f\x7f]*)$/i.exec(line);
    if (!field || line.length > 2048) throw new Error('Камера вернула недопустимый ответ RTSP.');
    if (field[1].toLowerCase() !== 'content-length') continue;
    const value = /^[ \t]*(\d+)[ \t]*$/.exec(field[2]);
    if (length !== undefined || !value) throw new Error('Камера вернула недопустимый ответ RTSP.');
    length = Number(value[1]);
    if (length > maxSdpBytes) throw new Error('Ответ RTSP слишком большой.');
  }
  return length ?? 0;
}

async function openRtspRelay(target: URL) {
  let decoder: Socket | undefined;
  let camera: Socket | undefined;
  const closeSockets = () => {
    decoder?.destroy();
    camera?.destroy();
  };
  const listener = createServer((client) => {
    if (decoder) {
      client.destroy();
      return;
    }
    decoder = client;
    listener.close();
    camera = createConnection({
      host: target.hostname,
      port: target.port ? Number(target.port) : 554,
      family: 4,
    });
    const guard = new RtspReplyGuard();
    client.on('close', closeSockets);
    client.on('error', closeSockets);
    camera.on('error', closeSockets);
    guard.on('error', closeSockets);
    client.pipe(camera);
    camera.pipe(guard).pipe(client);
  });
  await new Promise<void>((resolve, reject) => {
    listener.once('error', reject);
    listener.listen(0, '127.0.0.1', resolve);
  });
  const address = listener.address();
  if (!address || typeof address === 'string') {
    listener.close();
    throw new Error('Не удалось запустить захват RTSP.');
  }
  return {
    port: address.port,
    close() {
      if (listener.listening) listener.close();
      closeSockets();
    },
  };
}

class JpegSizeError extends Error {}

function encodeJpeg(
  inputArguments: string[],
  signal: AbortSignal,
  input: Buffer,
  quantizer: number,
  maxBytes: number,
  filter?: string,
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const child = spawn(
      'ffmpeg',
      [
        ...ffmpegArguments,
        ...inputArguments,
        '-map',
        '0:v:0',
        '-frames:v',
        '1',
        '-filter_threads',
        '1',
        ...(filter ? ['-vf', filter] : []),
        '-c:v',
        'mjpeg',
        '-pix_fmt',
        'yuvj420p',
        '-q:v',
        String(quantizer),
        '-threads',
        '1',
        '-f',
        'image2pipe',
        'pipe:1',
      ],
      { signal, killSignal: 'SIGKILL', stdio: ['pipe', 'pipe', 'ignore'] },
    );
    const chunks: Buffer[] = [];
    let bytes = 0;
    child.stdout.on('data', (part: Buffer) => {
      bytes += part.length;
      if (bytes <= maxBytes) chunks.push(part);
      else child.kill('SIGKILL');
    });
    child.on('error', (error: NodeJS.ErrnoException) =>
      reject(
        new Error(
          error.code === 'ENOENT'
            ? 'Для этого снимка на хабе требуется FFmpeg.'
            : 'Не удалось получить кадр через FFmpeg.',
        ),
      ),
    );
    child.on('close', (code) => {
      if (bytes > maxBytes) reject(new JpegSizeError('Снимок камеры превышает допустимый размер.'));
      else if (code !== 0)
        reject(
          new Error('Не удалось получить кадр через FFmpeg. Проверьте адрес и параметры камеры.'),
        );
      else resolve(Buffer.concat(chunks, bytes));
    });
    child.stdin.on('error', () => {
      // FFmpeg can close its input early on cancellation or when a frame is already decoded.
    });
    child.stdin.end(input);
  });
}

function jpegDimensions(image: Buffer) {
  const end = image.length - 2;
  if (end < 2 || image.readUInt16BE(0) !== 0xffd8 || image.readUInt16BE(end) !== 0xffd9)
    return null;
  let offset = 2;
  while (offset + 3 < end && image[offset] === 0xff) {
    const marker = image[++offset];
    if (marker === 0xff) continue;
    if (marker === 0xda || marker === 0xd9 || marker === 0) break;
    const length = image.readUInt16BE(++offset);
    if (length < 2 || offset + length > end) break;
    // SOF markers contain the JPEG dimensions. Exclude DHT, JPG, and DAC markers.
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      if (length < 8) break;
      const height = image.readUInt16BE(offset + 3);
      const width = image.readUInt16BE(offset + 5);
      if (width > 0 && height > 0 && width * height <= maxDecodedPixels) return { width, height };
      break;
    }
    offset += length;
  }
  return null;
}

export async function boundedJpeg(
  image: Buffer,
  signal: AbortSignal,
  { quality = 'high', maxBytes = MAX_CAMERA_JPEG_BYTES }: PhotoCaptureOptions = {},
): Promise<Buffer> {
  const size = jpegDimensions(image);
  if (!size) throw new Error('Камера не вернула корректный JPEG.');
  const { width, height, quantizer } = photoPresets[quality];
  const resize = size.width > width || size.height > height;
  if (!resize && image.length <= maxBytes) return image;
  const filter = resize ? scaleFilter(width, height) : undefined;
  const initialQuantizer = resize ? quantizer : Math.max(3, quantizer);
  // Fit the byte budget by adjusting JPEG compression while preserving the chosen dimensions.
  for (const q of [initialQuantizer, 6, 10, 16, 25].filter(
    (value, index) => index === 0 || value > initialQuantizer,
  )) {
    signal.throwIfAborted();
    try {
      const reduced = await encodeJpeg(
        ['-f', 'mjpeg', '-i', 'pipe:0'],
        signal,
        image,
        q,
        maxBytes,
        filter,
      );
      if (!jpegDimensions(reduced)) throw new Error('Не удалось подготовить JPEG камеры.');
      return reduced;
    } catch (error) {
      if (!(error instanceof JpegSizeError)) throw error;
    }
  }
  throw new JpegSizeError('Снимок камеры превышает допустимый размер.');
}

export async function captureRtsp(
  target: URL,
  credentials: CameraCredentials,
  signal: AbortSignal,
  authentication: CameraRtspAuthentication = 'userinfo',
  options: PhotoCaptureOptions = {},
): Promise<Buffer> {
  const quality = options.quality ?? 'high';
  const { width, height, quantizer } = photoPresets[quality];
  const frame = await withRtspInput(target, credentials, signal, authentication, (manifest) =>
    encodeJpeg(
      rtspInputArguments,
      signal,
      manifest,
      quantizer,
      MAX_CAMERA_NATIVE_JPEG_BYTES,
      quality === 'high' ? undefined : scaleFilter(width, height),
    ),
  );
  return boundedJpeg(frame, signal, options);
}

async function withRtspInput<T>(
  target: URL,
  credentials: CameraCredentials,
  signal: AbortSignal,
  authentication: CameraRtspAuthentication,
  useInput: (manifest: Buffer) => Promise<T>,
): Promise<T> {
  signal.throwIfAborted();
  const relay = await openRtspRelay(target);
  try {
    signal.throwIfAborted();
    const input = new URL(target);
    input.hostname = '127.0.0.1';
    input.port = String(relay.port);
    if (authentication === 'query') {
      input.searchParams.set('username', credentials.username);
      input.searchParams.set('password', credentials.password);
    } else {
      input.username = encodeURIComponent(credentials.username);
      input.password = encodeURIComponent(credentials.password);
    }
    // A one-item concat manifest keeps the authenticated URI on stdin, out of the process list.
    const manifest = [
      'ffconcat version 1.0',
      `file '${input.toString().replaceAll("'", "'\\''")}'`,
      'option protocol_whitelist tcp',
      'option rtsp_transport tcp',
      'option allowed_media_types video',
      'option timeout 4000000',
      'option analyzeduration 1500000',
      '',
    ].join('\n');
    return await useInput(Buffer.from(manifest));
  } finally {
    relay.close();
  }
}

/** Inspect one video track without exposing a camera URL in argv or process output. */
function probeRtspVideo(manifest: Buffer, signal: AbortSignal): Promise<VideoFormat | undefined> {
  return new Promise((resolve) => {
    const child = spawn(
      'ffprobe',
      [
        '-v',
        'error',
        '-max_alloc',
        String(64 * 1024 * 1024),
        ...rtspInputArguments,
        '-select_streams',
        'v:0',
        '-show_entries',
        'stream=codec_name,pix_fmt,width,height',
        '-of',
        'json',
      ],
      { signal, killSignal: 'SIGKILL', stdio: ['pipe', 'pipe', 'ignore'] },
    );
    const chunks: Buffer[] = [];
    let length = 0;
    child.stdout.on('data', (part: Buffer) => {
      length += part.length;
      if (length <= 4096) chunks.push(part);
      else child.kill('SIGKILL');
    });
    child.once('error', () => resolve(undefined));
    child.once('close', (code) => {
      if (code !== 0 || length > 4096) return resolve(undefined);
      try {
        const output = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
          streams?: VideoFormat[];
        };
        resolve(output.streams?.[0]);
      } catch {
        resolve(undefined);
      }
    });
    child.stdin.on('error', () => {});
    child.stdin.end(manifest);
  });
}

/** Create a bounded, rolling HLS window and keep the process alive until cancelled or disconnected. */
export async function captureRtspHls(
  target: URL,
  credentials: CameraCredentials,
  directory: string,
  signal: AbortSignal,
  authentication: CameraRtspAuthentication = 'userinfo',
  allowHevc = false,
  quality: CameraQuality = 'high',
): Promise<void> {
  let copyVideo = false;
  if (quality === 'high') {
    const probeSignal = AbortSignal.any([signal, AbortSignal.timeout(6000)]);
    const format = await withRtspInput(
      target,
      credentials,
      probeSignal,
      authentication,
      (manifest) => probeRtspVideo(manifest, probeSignal),
    ).catch(() => undefined);
    signal.throwIfAborted();
    copyVideo = canCopyVideo(format, allowHevc);
  }
  return withRtspInput(target, credentials, signal, authentication, (manifest) =>
    ffmpegHls(rtspInputArguments, directory, signal, quality, manifest, copyVideo),
  );
}

/** Drive the same HLS encoder with a synthetic picture for a hub demo. */
export function startDemoHlsCapture(
  directory: string,
  signal: AbortSignal,
  quality: CameraQuality = 'high',
): Promise<void> {
  return ffmpegHls(
    ['-re', '-f', 'lavfi', '-i', 'smptebars=size=640x360:rate=15'],
    directory,
    signal,
    quality,
  );
}

function ffmpegHls(
  inputArguments: string[],
  directory: string,
  signal: AbortSignal,
  quality: CameraQuality,
  input?: Buffer,
  copyVideo = false,
): Promise<void> {
  const { width, height, fps, quantizer, bitrate } = videoPresets[quality];
  const videoArguments = copyVideo
    ? ['-c:v', 'copy']
    : [
        '-filter_threads',
        '1',
        '-vf',
        `fps=min(source_fps\\,${fps}),${scaleFilter(width, height)}`,
        '-c:v',
        'libx264',
        '-preset',
        'veryfast',
        '-tune',
        'zerolatency',
        '-pix_fmt',
        'yuv420p',
        '-threads',
        '2',
        '-force_key_frames',
        'expr:gte(t,n_forced*1)',
        '-sc_threshold',
        '0',
        '-crf',
        String(quantizer),
        '-maxrate',
        bitrate,
        '-bufsize',
        bitrate,
      ];
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    const child = spawn(
      'ffmpeg',
      [
        ...ffmpegArguments,
        ...inputArguments,
        '-map',
        '0:v:0',
        '-an',
        ...videoArguments,
        '-f',
        'hls',
        '-hls_time',
        '1',
        '-hls_list_size',
        '4',
        '-hls_delete_threshold',
        '1',
        '-hls_flags',
        'delete_segments+temp_file+independent_segments+omit_endlist',
        '-hls_segment_filename',
        join(directory, 'segment-%08d.ts'),
        join(directory, 'index.m3u8'),
      ],
      { stdio: ['pipe', 'ignore', 'ignore'] },
    );
    let missingFfmpeg = false;
    child.once('error', (error: NodeJS.ErrnoException) => {
      missingFfmpeg = error.code === 'ENOENT';
    });
    const stop = () => child.kill('SIGKILL');
    signal.addEventListener('abort', stop, { once: true });
    if (signal.aborted) stop();
    child.once('close', (code) => {
      signal.removeEventListener('abort', stop);
      if (signal.aborted) reject(signal.reason);
      else if (missingFfmpeg) reject(new Error('Для видео на хабе требуется FFmpeg.'));
      else if (code !== 0) reject(new Error('Не удалось запустить трансляцию камеры.'));
      else resolve();
    });
    child.stdin.on('error', () => {
      // The decoder may close stdin when capture fails or is cancelled.
    });
    child.stdin.end(input);
  });
}
