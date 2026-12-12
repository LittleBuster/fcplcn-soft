/** @file Capture camera images and HLS over an RTSP connection pinned to the camera. */
import { spawn } from 'node:child_process';
import { readdir, readFile, rm } from 'node:fs/promises';
import { createConnection, createServer, type Socket } from 'node:net';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { createInterface } from 'node:readline';
import { Readable, Transform, type TransformCallback, type Writable } from 'node:stream';
import {
  CAMERA_RECORDING_SEGMENT_SECONDS,
  MAX_CAMERA_ARCHIVE_PLAYBACK_SECONDS,
  MAX_CAMERA_JPEG_BYTES,
  cameraPlaylistSegments,
  cameraSegmentName,
  type CameraQuality,
  type CameraRtspAuthentication,
} from '../../shared/cameras.js';
import type { CameraCredentials } from './capture-http.js';

const maxHeaderBytes = 16 * 1024;
const maxSdpBytes = 256 * 1024;
const maxDecodedPixels = 20_000_000;
export const MAX_CAMERA_NATIVE_JPEG_BYTES = 8 * 1024 * 1024;
const hlsPlaylistSize = 4;
const hlsLiveRetiredSegments = hlsPlaylistSize + 1;

type RtspFailure = 'rtsp-eof' | 'rtsp-socket-error' | 'rtsp-reply-rejected';
type CaptureFailure =
  | RtspFailure
  | 'onvif-stream-setup'
  | 'rtsp-stream-setup'
  | 'rtsp-timeout'
  | 'rtsp-authentication'
  | 'ffmpeg-unavailable'
  | 'ffmpeg-output-error'
  | 'ffmpeg-exit';

/** Fixed diagnostic codes are safe to log without including URLs or camera replies. */
export class CameraCaptureError extends Error {
  constructor(readonly diagnostic: CaptureFailure) {
    super('Не удалось продолжить трансляцию камеры.');
  }
}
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
  let failure: RtspFailure | undefined;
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
    camera.on('end', () => {
      failure ??= 'rtsp-eof';
    });
    camera.on('error', () => {
      failure ??= 'rtsp-socket-error';
      closeSockets();
    });
    guard.on('error', () => {
      failure ??= 'rtsp-reply-rejected';
      closeSockets();
    });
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
    failure: () => failure,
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
  useInput: (manifest: Buffer, rtspFailure: () => RtspFailure | undefined) => Promise<T>,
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
    return await useInput(Buffer.from(manifest), relay.failure);
  } finally {
    relay.close();
  }
}

/** Inspect one video track without exposing a camera URL in argv or process output. */
function probeVideo(
  inputArguments: string[],
  signal: AbortSignal,
  input?: Buffer | Readable,
  descriptors: number[] = [],
): Promise<VideoFormat | undefined> {
  return new Promise((resolve) => {
    const child = spawn(
      'ffprobe',
      [
        '-v',
        'error',
        '-max_alloc',
        String(64 * 1024 * 1024),
        ...inputArguments,
        '-select_streams',
        'v:0',
        '-show_entries',
        'stream=codec_name,pix_fmt,width,height',
        '-of',
        'json',
      ],
      { signal, killSignal: 'SIGKILL', stdio: ['pipe', 'pipe', 'ignore', ...descriptors] },
    );
    const chunks: Buffer[] = [];
    let length = 0;
    child.stdout!.on('data', (part: Buffer) => {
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
    feedDecoder(input, child.stdin!, () => child.kill('SIGKILL'));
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
      (manifest) => probeVideo(rtspInputArguments, probeSignal, manifest),
    ).catch(() => undefined);
    signal.throwIfAborted();
    copyVideo = canCopyVideo(format, allowHevc);
  }
  return withRtspInput(target, credentials, signal, authentication, (manifest, rtspFailure) =>
    ffmpegHls(
      rtspInputArguments,
      directory,
      signal,
      quality,
      manifest,
      copyVideo,
      undefined,
      rtspFailure,
    ),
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

export const DEMO_RECORDING_SEGMENT_SECONDS = 4;

export interface RecordingOutput {
  directory: string;
  signal: AbortSignal;
  segment: (name: string, startSeconds: number, endSeconds: number) => Promise<void>;
  active: () => void;
  packet: (data: Buffer) => void;
}

/** Record the negotiated RTSP video track without decoding or lowering its resolution. */
export function captureRtspRecording(
  target: URL,
  credentials: CameraCredentials,
  output: RecordingOutput,
  authentication: CameraRtspAuthentication = 'userinfo',
): Promise<void> {
  return withRtspInput(target, credentials, output.signal, authentication, (manifest) =>
    recordSegments(
      rtspInputArguments,
      ['-c:v', 'copy'],
      CAMERA_RECORDING_SEGMENT_SECONDS,
      output,
      manifest,
    ),
  );
}

/** Exercise recording and archive viewing without contacting a physical camera. */
export function startDemoRecording(output: RecordingOutput): Promise<void> {
  return recordSegments(
    ['-re', '-f', 'lavfi', '-i', 'smptebars=size=640x360:rate=15'],
    ['-c:v', 'libx264', '-threads', '1', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-g', '15'],
    DEMO_RECORDING_SEGMENT_SECONDS,
    output,
  );
}

async function recordSegments(
  inputArguments: string[],
  videoArguments: string[],
  seconds: number,
  { directory, signal, segment, active, packet }: RecordingOutput,
  input?: Buffer,
): Promise<void> {
  signal.throwIfAborted();
  const child = spawn(
    'ffmpeg',
    [
      ...ffmpegArguments,
      '-progress',
      'pipe:2',
      ...inputArguments,
      '-map',
      '0:v:0',
      '-an',
      ...videoArguments,
      '-f',
      'segment',
      '-segment_time',
      String(seconds),
      '-segment_format',
      'mpegts',
      '-reset_timestamps',
      '1',
      '-segment_list_type',
      'csv',
      '-segment_list',
      'pipe:1',
      join(directory, 'clip-%08d.ts'),
      '-map',
      '0:v:0',
      '-an',
      ...videoArguments,
      '-f',
      'mpegts',
      'pipe:3',
    ],
    { stdio: ['pipe', 'pipe', 'pipe', 'pipe'] },
  );
  const stopped = new Promise<number | null>((resolve) => {
    child.once('error', () => resolve(null));
    child.once('close', resolve);
  });
  let forceStop: ReturnType<typeof setTimeout> | undefined;
  const stop = () => {
    child.kill('SIGINT');
    forceStop ??= setTimeout(() => child.kill('SIGKILL'), 3000).unref();
  };
  let deadline = performance.now() + seconds * 2500 + 5000;
  const watchdog = setInterval(() => {
    if (performance.now() >= deadline) child.kill('SIGKILL');
  }, 2500).unref();
  signal.addEventListener('abort', stop, { once: true });
  if (signal.aborted) stop();
  child.stdin!.on('error', () => {});
  child.stdin!.end(input);
  // Keep the side output flowing even while nobody watches. Viewers never block the archive writer.
  child.stdio[3]!.on('error', () => child.kill('SIGKILL'));
  child.stdio[3]!.on('data', packet);
  // FFmpeg diagnostics can contain a camera URI. Consume but never expose them.
  const updates = createInterface({ input: child.stderr!, crlfDelay: Infinity });
  updates.on('line', (line) => {
    if (/^frame=[1-9]\d*$/.test(line)) active();
  });
  const list = createInterface({ input: child.stdout!, crlfDelay: Infinity });
  try {
    for await (const line of list) {
      const result = /^(clip-\d{8}\.ts),(-?\d+(?:\.\d+)?),(-?\d+(?:\.\d+)?)$/.exec(line);
      if (!result) throw new Error('Не удалось прочитать границы фрагмента записи.');
      await segment(result[1], Number(result[2]), Number(result[3]));
      deadline = performance.now() + seconds * 2500 + 5000;
    }
    await stopped;
    signal.throwIfAborted();
    throw new Error('Поток записи прервался.');
  } finally {
    clearInterval(watchdog);
    clearTimeout(forceStop);
    signal.removeEventListener('abort', stop);
    list.close();
    updates.close();
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await stopped;
  }
}

/** Use the recorder's MPEG-TS side output rather than opening a second camera session. */
export async function playRecordingLive(
  subscribe: () => Readable,
  directory: string,
  signal: AbortSignal,
  quality: CameraQuality = 'high',
  allowHevc = false,
): Promise<void> {
  const inputArguments = [
    '-protocol_whitelist',
    'pipe',
    '-analyzeduration',
    '2000000',
    '-f',
    'mpegts',
    '-i',
    'pipe:0',
  ];
  let copy = false;
  if (quality === 'high') {
    const sample = subscribe();
    try {
      const format = await probeVideo(
        inputArguments,
        AbortSignal.any([signal, AbortSignal.timeout(6000)]),
        sample,
      );
      signal.throwIfAborted();
      copy = canCopyVideo(format, allowHevc);
    } finally {
      sample.destroy();
    }
  }
  const input = subscribe();
  try {
    await ffmpegHls(inputArguments, directory, signal, quality, input, copy);
  } finally {
    input.destroy();
  }
}

/** Archive descriptors pin open files even while retention removes their directory entries. */
export async function playRecordedVideo(
  input: readonly { fd: number; seconds: number }[],
  skipSeconds: number,
  directory: string,
  signal: AbortSignal,
  quality: CameraQuality = 'high',
  allowHevc = false,
): Promise<void> {
  const descriptors = input.map(({ fd }) => fd);
  const manifest = Buffer.from(
    [
      'ffconcat version 1.0',
      ...input.flatMap(({ seconds }, index) => [
        `file 'file:/dev/fd/${index + 3}'`,
        `duration ${seconds.toFixed(3)}`,
      ]),
      '',
    ].join('\n'),
  );
  const concatArguments = [
    '-protocol_whitelist',
    'pipe,file',
    '-f',
    'concat',
    '-safe',
    '0',
    '-i',
    'pipe:0',
  ];
  let copy = false;
  if (quality === 'high') {
    const format = await probeVideo(
      concatArguments,
      AbortSignal.any([signal, AbortSignal.timeout(6000)]),
      manifest,
      descriptors,
    );
    signal.throwIfAborted();
    copy = canCopyVideo(format, allowHevc);
  }
  const seek = skipSeconds > 0 ? ['-ss', skipSeconds.toFixed(3)] : [];
  return ffmpegHls(
    ['-re', ...seek, ...concatArguments],
    directory,
    signal,
    quality,
    manifest,
    copy,
    descriptors,
  );
}

function feedDecoder(input: Buffer | Readable | undefined, stdin: Writable, stop: () => void) {
  stdin.on('error', () => {});
  if (input instanceof Readable) {
    input.once('error', stop);
    input.pipe(stdin);
    stdin.once('close', () => {
      input.unpipe(stdin);
      input.off('error', stop);
    });
  } else {
    stdin.end(input);
  }
}

/** FFmpeg cannot retire everything written by an earlier process after reopening the playlist. */
async function prepareLiveHls(directory: string): Promise<boolean> {
  const playlist = await readFile(join(directory, 'index.m3u8')).catch(
    (error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
    },
  );
  const segments = playlist ? cameraPlaylistSegments(playlist) : [];
  const numberOf = (filename: string) => Number(filename.slice(8, -3));
  const first = segments.length ? numberOf(segments[0]) - hlsLiveRetiredSegments : Infinity;
  const last = segments.length ? numberOf(segments.at(-1)!) : -1;
  const stale = (await readdir(directory)).filter((filename) => {
    if (filename === 'index.m3u8.tmp') return true;
    if (filename.endsWith('.tmp')) return cameraSegmentName(filename.slice(0, -4));
    if (!cameraSegmentName(filename)) return false;
    const number = numberOf(filename);
    return number < first || number > last;
  });
  await Promise.all(stale.map((filename) => rm(join(directory, filename), { force: true })));
  return playlist !== undefined;
}

async function ffmpegHls(
  inputArguments: string[],
  directory: string,
  signal: AbortSignal,
  quality: CameraQuality,
  input?: Buffer | Readable,
  copyVideo = false,
  archiveDescriptors?: number[],
  rtspFailure?: () => RtspFailure | undefined,
): Promise<void> {
  const resumeLive = !archiveDescriptors && (await prepareLiveHls(directory));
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
        ...(archiveDescriptors ? ['-t', String(MAX_CAMERA_ARCHIVE_PLAYBACK_SECONDS)] : []),
        '-f',
        'hls',
        '-hls_time',
        '1',
        '-hls_list_size',
        String(hlsPlaylistSize),
        '-hls_delete_threshold',
        // A live browser can still be requesting a segment from the previous playlist.
        archiveDescriptors ? '1' : String(hlsLiveRetiredSegments),
        '-hls_flags',
        'delete_segments+temp_file+independent_segments' +
          (archiveDescriptors ? '' : '+omit_endlist') +
          (resumeLive ? '+append_list' : ''),
        '-hls_segment_filename',
        join(directory, 'segment-%08d.ts'),
        join(directory, 'index.m3u8'),
      ],
      {
        stdio: [
          'pipe',
          'ignore',
          archiveDescriptors ? 'ignore' : 'pipe',
          ...(archiveDescriptors ?? []),
        ],
      },
    );
    let missingFfmpeg = false;
    let diagnostic: CaptureFailure | undefined;
    let tail = '';
    child.stderr?.on('data', (chunk: Buffer) => {
      const text = tail + chunk.toString('utf8');
      tail = text.slice(-96);
      if (/\b(?:connection|operation) timed out\b|\bi\/o timeout\b/i.test(text))
        diagnostic = 'rtsp-timeout';
      else if (/\b(?:401 Unauthorized|403 Forbidden)\b/i.test(text))
        diagnostic ??= 'rtsp-authentication';
      else if (
        /\b(?:no space left on device|error writing trailer|error opening output)\b/i.test(text)
      )
        diagnostic ??= 'ffmpeg-output-error';
    });
    child.once('error', (error: NodeJS.ErrnoException) => {
      missingFfmpeg = error.code === 'ENOENT';
    });
    const stop = () => child.kill('SIGKILL');
    signal.addEventListener('abort', stop, { once: true });
    if (signal.aborted) stop();
    child.once('close', (code) => {
      signal.removeEventListener('abort', stop);
      if (signal.aborted) reject(signal.reason);
      else if (!archiveDescriptors && (code !== 0 || rtspFailure))
        reject(
          new CameraCaptureError(
            missingFfmpeg ? 'ffmpeg-unavailable' : (diagnostic ?? rtspFailure?.() ?? 'ffmpeg-exit'),
          ),
        );
      else if (missingFfmpeg) reject(new Error('Для видео на хабе требуется FFmpeg.'));
      else if (code !== 0) reject(new Error('Не удалось запустить трансляцию камеры.'));
      else resolve();
    });
    feedDecoder(input, child.stdin!, stop);
  });
}
