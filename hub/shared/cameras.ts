/**
 * @file cameras.ts
 * @brief Camera settings, individual images and live viewer routes shared by hub and cloud.
 */

// Leave space for the Base64 JSON envelope inside the 2 MiB MQTT packet limit.
export const MAX_CAMERA_JPEG_BYTES = 1520 * 1024;
export const MAX_ALARM_CAMERA_JPEG_BYTES = 720 * 1024;
export const MAX_RTSP_CHANNEL = 64;
export const MAX_CAMERA_PROFILES = 64;
export const MAX_CAMERA_PROFILE_NAME = 100;
export const CAMERA_STREAM_IDLE_MS = 30_000;
export const CAMERA_STREAM_FAILURE = 'failure';
export const MAX_CAMERA_PLAYLIST_BYTES = 8 * 1024;
export const MAX_CAMERA_SEGMENT_BYTES = 8 * 1024 * 1024;

export type CameraProtocol = 'onvif' | 'rtsp';
export type CameraRtspAuthentication = 'userinfo' | 'query';
export type CameraQuality = 'low' | 'medium' | 'high';

export const DEFAULT_CAMERA_ARCHIVE_FOLDER = 'Архив';
export const MAX_CAMERA_ARCHIVE_FOLDER_DEPTH = 6;
export const DEFAULT_CAMERA_RETENTION_DAYS = 7;
export const MAX_CAMERA_RETENTION_DAYS = 365;
export const CAMERA_RECORDING_SEGMENT_SECONDS = 5 * 60;
// Copying the source stream can only cut at a keyframe.
export const MAX_CAMERA_RECORDING_SEGMENT_SECONDS = CAMERA_RECORDING_SEGMENT_SECONDS + 120;
export const MAX_CAMERA_ARCHIVE_PLAYBACK_SECONDS = 10 * 60;
export const MAX_CAMERA_ARCHIVE_DOWNLOAD_BYTES =
  512 * 1024 * 1024 * (CAMERA_RECORDING_SEGMENT_SECONDS / 60);
export const CAMERA_ARCHIVE_DOWNLOAD_CHUNK_BYTES = 1024 * 1024;

export interface CameraRecordingSettings {
  enabled: boolean;
  channel: string;
  retentionDays: number;
  folder: string;
}

export interface CameraRecordingStatus {
  state: 'disabled' | 'starting' | 'recording' | 'error';
  lastRecordedAt?: number;
  error?: string;
}

export interface CameraArchiveInterval {
  startAt: number;
  endAt: number;
}

export interface CameraArchive {
  from: number;
  to: number;
  /** One interval per completed fragment, ordered by start time and clipped to the query. */
  intervals: CameraArchiveInterval[];
}

export const cameraIdPattern = '[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}';
const reservedCameraFolder = new RegExp(`^${cameraIdPattern}$`, 'i');

/** Relative to the recordings volume. UUIDs below the first level belong to cameras. */
export function cameraArchiveFolder(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const parts = value.split('/');
  return (
    parts.length <= MAX_CAMERA_ARCHIVE_FOLDER_DEPTH &&
    parts.every(
      (part, index) =>
        part === part.trim() &&
        /^[\p{L}\p{N}][\p{L}\p{N}\p{M} _-]{0,63}$/u.test(part) &&
        (index === 0 || !reservedCameraFolder.test(part)),
    )
  );
}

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
  profiles?: CameraProfile[];
  recording?: CameraRecordingSettings;
}

export type CameraSettings = Omit<CameraInput, 'name' | 'password'> & { hasPassword: boolean };

/** @brief Validate a requested snapshot quality. */
export function cameraQuality(value: unknown): value is CameraQuality {
  return value === 'low' || value === 'medium' || value === 'high';
}

export interface CameraView {
  id: string;
  name: string;
  revision: number;
  settings?: CameraSettings;
  recordingStatus?: CameraRecordingStatus;
}

export interface CameraProfile {
  id: string;
  name: string;
}

export interface CameraProfileDiscovery {
  profiles: CameraProfile[];
  saved?: true;
}

export interface CameraPlaybackProfiles {
  channel: string;
  profiles: CameraProfile[];
}

/** @brief Validate a stream profile identifier. */
export function cameraProfileId(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length <= 256 &&
    value.trim().length > 0 &&
    !/[\x00-\x1f\x7f]/.test(value) &&
    new TextEncoder().encode(value).length <= 256
  );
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
  /** The complete catalog is only available to users who can edit camera assignments. */
  cameras: Pick<CameraView, 'id' | 'name'>[];
}

export interface CameraSecurityDeviceBindings {
  devices: Record<string, CameraSecurityBindings>;
}

export interface CameraSecurityBindingPatch {
  zoneId: string;
  cameraId: string | null;
}

export const MAX_MONITOR_SCREENS = 8;
export const MAX_MONITOR_NAME = 32;
export const monitorLayouts = {
  '1': { label: '1 камера', slots: 1 },
  '4': { label: '4 камеры', slots: 4 },
  '9': { label: '9 камер', slots: 9 },
  focus: { label: '1 крупная + 5 малых', slots: 6 },
};
// Archive viewers cannot share a live encoder. Bound each home to one full 3×3 archive grid.
export const MAX_CAMERA_ARCHIVE_STREAMS = monitorLayouts['9'].slots;

export type MonitorSettings = {
  layout: keyof typeof monitorLayouts;
  cameras: string[];
  name?: string;
};
export type MonitorScreen = MonitorSettings & { screen: number; revision: number };
export type MonitorView = { owner: string; screens: MonitorScreen[] };

/** @brief Accept a supported camera grid layout. */
export function monitorLayout(value: unknown): value is MonitorSettings['layout'] {
  return typeof value === 'string' && Object.hasOwn(monitorLayouts, value);
}

/** Hidden tiles are retained when a viewer temporarily switches to a smaller grid. */
export function monitorPatch(
  value: Record<string, unknown>,
): value is MonitorSettings & { screen: number; baseRevision: number } {
  const { screen, layout, cameras, baseRevision, name } = value;
  return (
    Object.keys(value).length === (name === undefined ? 4 : 5) &&
    (name === undefined ||
      (typeof name === 'string' &&
        name.length <= MAX_MONITOR_NAME &&
        name === name.trim() &&
        !/[\x00-\x1f\x7f-\x9f\u2028-\u202e\u2066-\u2069]/.test(name))) &&
    typeof screen === 'number' &&
    Number.isInteger(screen) &&
    screen >= 1 &&
    screen <= MAX_MONITOR_SCREENS &&
    typeof baseRevision === 'number' &&
    Number.isSafeInteger(baseRevision) &&
    baseRevision >= 0 &&
    monitorLayout(layout) &&
    Array.isArray(cameras) &&
    cameras.length <= monitorLayouts['9'].slots &&
    cameras.every(
      (id, i) =>
        id === '' || (typeof id === 'string' && streamId.test(id) && cameras.indexOf(id) === i),
    )
  );
}

const cameraItemRoute = new RegExp(
  `^/cameras/(${cameraIdPattern})(/snapshot|/stream|/profiles|/archive|/archive-download)?$`,
);
const liveCameraRoute = new RegExp(`^/camera-streams/(${cameraIdPattern})(?:/([^/]+))?$`);
const securityBindingRoute = /^\/devices\/(fcplcn-[a-zA-Z0-9_-]{1,96})\/security\/cameras$/;
const streamId = new RegExp(`^${cameraIdPattern}$`);
const segmentName = /^segment-\d{8}\.ts$/;

export type CameraSnapshotOptions = {
  quality?: CameraQuality;
  channel?: string;
};

type CameraPlaybackOptions = CameraSnapshotOptions & {
  allowHevc?: boolean;
  archiveAt?: number;
};

/** @brief Check a nonnegative millisecond timestamp within the archive range. */
export function cameraArchiveTime(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isSafeInteger(value) &&
    value >= 0 &&
    value < 253402300800000
  );
}

/** @brief Allow playback to start at most one segment before the requested instant. */
export function validArchiveStart(value: unknown, requested?: number): value is number {
  return (
    cameraArchiveTime(value) &&
    cameraArchiveTime(requested) &&
    value <= requested &&
    requested - value <= MAX_CAMERA_RECORDING_SEGMENT_SECONDS * 1000
  );
}

/** @brief Validate archive playback parameters. */
export function cameraArchiveOptions(
  value: Record<string, unknown>,
): value is { from: number; to: number } {
  const { from, to } = value;
  return (
    Object.keys(value).length === 2 &&
    cameraArchiveTime(from) &&
    cameraArchiveTime(to) &&
    to > from &&
    to - from <= 26 * 3_600_000
  );
}

/** @brief Decode archive parameters from the query string. */
export function cameraArchiveQuery(query: URLSearchParams): { from: number; to: number } | null {
  const from = query.get('from');
  const to = query.get('to');
  if (query.size !== 2 || !/^\d{1,15}$/.test(from ?? '') || !/^\d{1,15}$/.test(to ?? ''))
    return null;
  const value = { from: Number(from), to: Number(to) };
  return cameraArchiveOptions(value) ? value : null;
}

/** @brief Read the timestamp of a requested archive download. */
export function cameraArchiveDownloadQuery(query: URLSearchParams): { at: number } | null {
  const raw = query.get('at');
  if (query.size !== 1 || !/^\d{1,15}$/.test(raw ?? '')) return null;
  const at = Number(raw);
  return cameraArchiveTime(at) ? { at } : null;
}

/** @brief Verify the shape of an archive upload grant. */
export function cameraArchiveDownloadGrant(
  value?: Record<string, unknown>,
): value is { id: string; ticket: string; at: number } {
  if (!value || Object.keys(value).length !== 3) return false;
  const { id, ticket, at } = value;
  return (
    typeof id === 'string' &&
    id.length === 36 &&
    streamId.test(id) &&
    typeof ticket === 'string' &&
    ticket.length === 43 &&
    /^[a-zA-Z0-9_-]{43}$/.test(ticket) &&
    cameraArchiveTime(at)
  );
}

/** @brief Construct the suggested download name for a recording. */
export function cameraArchiveDownloadFilename(value: unknown): value is string {
  return (
    typeof value === 'string' && /^FCPLCn-[a-zA-Z0-9_-]{1,100}\.ts$/.exec(value)?.[0] === value
  );
}

export type CameraArchiveDownloadUpload = (
  id: string,
  ticket: string,
  chunk: { filename: string; size: number; offset: number; content: Uint8Array },
  signal: AbortSignal,
) => Promise<void>;

/** @brief Check snapshot channel and quality options. */
export function cameraSnapshotOptions(
  value: Record<string, unknown>,
): value is CameraSnapshotOptions {
  return (
    Object.keys(value).every((key) => key === 'quality' || key === 'channel') &&
    (value.quality === undefined || cameraQuality(value.quality)) &&
    (value.channel === undefined || cameraProfileId(value.channel))
  );
}

/** @brief Parse snapshot options from the query string. */
export function cameraSnapshotQuery(query: URLSearchParams): CameraSnapshotOptions | null {
  const options = Object.fromEntries(query);
  return query.size === Object.keys(options).length && cameraSnapshotOptions(options)
    ? options
    : null;
}

/** @brief Validate the issued camera stream grant. */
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

/** A profile override applies to live playback. Archive playback uses the recorded stream. */
export function cameraPlaybackOptions(
  value: Record<string, unknown>,
): value is CameraPlaybackOptions {
  const { allowHevc, archiveAt, channel, ...snapshot } = value;
  return (
    (allowHevc === undefined || typeof allowHevc === 'boolean') &&
    (archiveAt === undefined || cameraArchiveTime(archiveAt)) &&
    (channel === undefined || (archiveAt === undefined && cameraProfileId(channel))) &&
    cameraSnapshotOptions(snapshot)
  );
}

export type CameraMediaUpload = (
  id: string,
  ticket: string,
  filename: string,
  content: Uint8Array,
  signal: AbortSignal,
) => Promise<void>;

/** @brief Recognize a numbered HLS segment filename. */
export function cameraSegmentName(value: string): boolean {
  return value.length === 19 && segmentName.test(value);
}

/** @brief Allow only the playlist or a valid segment name. */
export function cameraMediaName(value: string): boolean {
  return value === 'index.m3u8' || cameraSegmentName(value);
}

/** @brief Select the MIME type for an HLS resource. */
export function cameraMediaType(filename: string): string {
  return filename === 'index.m3u8' ? 'application/vnd.apple.mpegurl' : 'video/mp2t';
}

/** @brief Return the upload byte limit for this media kind. */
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

/** @brief Parse the stream operation and its scope from the route. */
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

/** @brief Identify the security camera binding requested by a route. */
export function cameraSecurityRoute(method: string, path: string) {
  if (method === 'GET' && path === '/security/cameras') return { kind: 'list' } as const;
  const match = securityBindingRoute.exec(path);
  if (!match || match[0] !== path) return null;
  if (method === 'GET') return { kind: 'get', deviceId: match[1] } as const;
  if (method === 'PUT') return { kind: 'update', deviceId: match[1] } as const;
  return null;
}

/** Match only the routes whose handlers never accept a browser-supplied snapshot URL. */
export function cameraRoute(method: string, path: string) {
  if (path === '/cameras/monitor') {
    if (method === 'GET') return { kind: 'monitor' } as const;
    if (method === 'PUT') return { kind: 'monitor-update' } as const;
  }
  if (path === '/cameras') {
    if (method === 'GET') return { kind: 'list' } as const;
    if (method === 'POST') return { kind: 'create' } as const;
  }
  if (method === 'POST' && path === '/cameras/profiles') return { kind: 'profiles' } as const;
  if (method === 'POST' && path === '/cameras/discover') return { kind: 'discover' } as const;
  if (method === 'GET' && path === '/cameras/archive-folders')
    return { kind: 'archive-folders' } as const;
  if (method === 'POST' && path === '/cameras/archive-folders')
    return { kind: 'archive-folder-select' } as const;
  const item = cameraItemRoute.exec(path);
  if (!item || item[0] !== path) return null;
  const id = item[1];
  if (item[2] === '/snapshot') return method === 'GET' ? ({ kind: 'snapshot', id } as const) : null;
  if (item[2] === '/profiles')
    return method === 'GET' ? ({ kind: 'playback-profiles', id } as const) : null;
  if (item[2] === '/archive') return method === 'GET' ? ({ kind: 'archive', id } as const) : null;
  if (item[2] === '/archive-download')
    return method === 'GET' ? ({ kind: 'archive-download', id } as const) : null;
  if (item[2] === '/stream') return method === 'POST' ? ({ kind: 'stream', id } as const) : null;
  if (method === 'PUT') return { kind: 'update', id } as const;
  if (method === 'DELETE') return { kind: 'remove', id } as const;
  return null;
}
