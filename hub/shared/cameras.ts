/** @file Camera settings, individual images and live viewer routes shared by hub and cloud. */

// Leave space for the Base64 JSON envelope inside the 2 MiB MQTT packet limit.
export const MAX_CAMERA_JPEG_BYTES = 1520 * 1024;
export const MAX_ALARM_CAMERA_JPEG_BYTES = 720 * 1024;
export const MAX_RTSP_CHANNEL = 64;
export const CAMERA_STREAM_IDLE_MS = 30_000;
export const MAX_CAMERA_PLAYLIST_BYTES = 8 * 1024;
export const MAX_CAMERA_SEGMENT_BYTES = 8 * 1024 * 1024;

export type CameraProtocol = 'onvif' | 'rtsp';
export type CameraRtspAuthentication = 'userinfo' | 'query';
export type CameraQuality = 'low' | 'medium' | 'high';

export interface CameraInput {
  name: string;
  host: string;
  protocol: CameraProtocol;
  onvifPort: number;
  rtspPort: number;
  rtspPath: string;
  rtspAuthentication?: CameraRtspAuthentication;
  channel: string;
  username: string;
  password?: string;
}

export type CameraSettings = Omit<CameraInput, 'name' | 'password'> & { hasPassword: boolean };

export function cameraQuality(value: unknown): value is CameraQuality {
  return value === 'low' || value === 'medium' || value === 'high';
}

export interface CameraView {
  id: string;
  name: string;
  revision: number;
  settings?: CameraSettings;
}

export interface CameraProfile {
  id: string;
  name: string;
}

export interface CameraDiscoveryCandidate {
  host: string;
  onvifPort: number;
  name: string;
}

export interface CameraDiscoveryResult {
  address: string | null;
  subnet: string | null;
  cameras: CameraDiscoveryCandidate[];
}

export interface CameraSnapshot {
  jpeg: string;
  capturedAt: string;
}

export interface CameraSecurityBindings {
  bindings: Record<string, string>;
  cameras: Pick<CameraView, 'id' | 'name'>[];
}

export interface CameraSecurityBindingPatch {
  zoneId: string;
  cameraId: string | null;
}

export const cameraIdPattern = '[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}';

const cameraItemRoute = new RegExp(`^/cameras/(${cameraIdPattern})(/snapshot|/stream)?$`);
const liveCameraRoute = new RegExp(`^/camera-streams/(${cameraIdPattern})(?:/([^/]+))?$`);
const securityBindingRoute = /^\/devices\/(fcplcn-[a-zA-Z0-9_-]{1,96})\/security\/cameras$/;
const streamId = new RegExp(`^${cameraIdPattern}$`);
const segmentName = /^segment-\d{8}\.ts$/;

type CameraSnapshotOptions = {
  quality?: CameraQuality;
};

type CameraPlaybackOptions = CameraSnapshotOptions & {
  allowHevc?: boolean;
};

export function cameraSnapshotOptions(
  value: Record<string, unknown>,
): value is CameraSnapshotOptions {
  return (
    Object.keys(value).every((key) => key === 'quality') &&
    (value.quality === undefined || cameraQuality(value.quality))
  );
}

export function cameraSnapshotQuery(query: URLSearchParams): CameraSnapshotOptions | null {
  if (query.size === 0) return {};
  const quality = query.get('quality');
  return query.size === 1 && cameraQuality(quality) ? { quality } : null;
}

export function cameraStreamGrant(
  value?: Record<string, unknown>,
): value is CameraPlaybackOptions & { id: string; ticket: string } {
  if (!value) return false;
  const { id, ticket, ...playback } = value;
  return (
    typeof id === 'string' &&
    id.length === 36 &&
    streamId.test(id) &&
    typeof ticket === 'string' &&
    ticket.length === 43 &&
    /^[a-zA-Z0-9_-]{43}$/.test(ticket) &&
    cameraPlaybackOptions(playback)
  );
}

/** Video quality and browser capability apply only to this viewing session. */
export function cameraPlaybackOptions(
  value: Record<string, unknown>,
): value is CameraPlaybackOptions {
  const { allowHevc, ...snapshot } = value;
  return (
    (allowHevc === undefined || typeof allowHevc === 'boolean') && cameraSnapshotOptions(snapshot)
  );
}

export type CameraMediaUpload = (
  id: string,
  ticket: string,
  filename: string,
  content: Uint8Array,
  signal: AbortSignal,
) => Promise<void>;

export function cameraSegmentName(value: string): boolean {
  return value.length === 19 && segmentName.test(value);
}

export function cameraMediaName(value: string): boolean {
  return value === 'index.m3u8' || cameraSegmentName(value);
}

export function cameraMediaType(filename: string): string {
  return filename === 'index.m3u8' ? 'application/vnd.apple.mpegurl' : 'video/mp2t';
}

export function cameraMediaLimit(filename: string): number {
  return filename === 'index.m3u8' ? MAX_CAMERA_PLAYLIST_BYTES : MAX_CAMERA_SEGMENT_BYTES;
}

/** Match only relative TS URIs and the fixed tags emitted by our FFmpeg HLS encoder. */
export function cameraPlaylistSegments(bytes: Uint8Array): string[] {
  const invalid = () => new Error('Некорректный плейлист камеры');
  if (!bytes.length || bytes.length > MAX_CAMERA_PLAYLIST_BYTES) throw invalid();
  const text = new TextDecoder().decode(bytes);
  if (!/^[\x20-\x7e\r\n]+$/.test(text)) throw invalid();
  const lines = text.trimEnd().split(/\r?\n/);
  if (lines.shift() !== '#EXTM3U' || lines.length > 32) throw invalid();
  const segments: string[] = [];
  let expectsSegment = false;
  for (const line of lines) {
    if (expectsSegment) {
      if (!cameraSegmentName(line) || segments.includes(line) || segments.length >= 8)
        throw invalid();
      segments.push(line);
      expectsSegment = false;
    } else if (/^#EXTINF:\d{1,3}(?:\.\d{1,6})?,$/.test(line)) {
      expectsSegment = true;
    } else if (
      !/^#EXT-X-(?:VERSION:\d{1,2}|TARGETDURATION:\d{1,3}|MEDIA-SEQUENCE:\d{1,16}|INDEPENDENT-SEGMENTS|DISCONTINUITY|ENDLIST)$/.test(
        line,
      )
    ) {
      throw invalid();
    }
  }
  if (expectsSegment || !segments.length) throw invalid();
  return segments;
}

export function cameraStreamRoute(method: string, path: string) {
  const match = liveCameraRoute.exec(path);
  if (!match || match[0] !== path) return null;
  const [, id, filename] = match;
  if (!filename && method === 'DELETE') return { kind: 'stop', id } as const;
  if (method !== 'GET' || !filename) return null;
  if (filename === 'status') return { kind: 'status', id } as const;
  if (cameraMediaName(filename)) return { kind: 'media', id, filename } as const;
  return null;
}

export function cameraSecurityRoute(method: string, path: string) {
  const match = securityBindingRoute.exec(path);
  if (!match || match[0] !== path) return null;
  if (method === 'GET') return { kind: 'get', deviceId: match[1] } as const;
  if (method === 'PUT') return { kind: 'update', deviceId: match[1] } as const;
  return null;
}

/** Match only the routes whose handlers never accept a browser-supplied snapshot URL. */
export function cameraRoute(method: string, path: string) {
  if (path === '/cameras') {
    if (method === 'GET') return { kind: 'list' } as const;
    if (method === 'POST') return { kind: 'create' } as const;
  }
  if (method === 'POST' && path === '/cameras/profiles') return { kind: 'profiles' } as const;
  if (method === 'POST' && path === '/cameras/discover') return { kind: 'discover' } as const;
  const item = cameraItemRoute.exec(path);
  if (!item || item[0] !== path) return null;
  const id = item[1];
  if (item[2] === '/snapshot') return method === 'GET' ? ({ kind: 'snapshot', id } as const) : null;
  if (item[2] === '/stream') return method === 'POST' ? ({ kind: 'stream', id } as const) : null;
  if (method === 'PUT') return { kind: 'update', id } as const;
  if (method === 'DELETE') return { kind: 'remove', id } as const;
  return null;
}
