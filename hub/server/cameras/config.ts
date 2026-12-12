/** @file Validate hub-local camera settings and project explicit public fields. */
import {
  cameraArchiveFolder,
  cameraIdPattern,
  cameraProfileId,
  MAX_CAMERA_PROFILE_NAME,
  MAX_CAMERA_PROFILES,
  MAX_CAMERA_RETENTION_DAYS,
  MAX_RTSP_CHANNEL,
  type CameraInput,
  type CameraProfile,
  type CameraProtocol,
  type CameraRecordingSettings,
  type CameraRtspAuthentication,
  type CameraView,
} from '../../shared/cameras.js';
import { isRecord } from '../../shared/controller-items.js';
import { isCameraLanHost, type CameraSource } from './capture.js';

export const MAX_CAMERAS = 32;

export class CameraError extends Error {
  constructor(
    message: string,
    readonly statusCode: number = 400,
  ) {
    super(message);
  }
}

export type CameraConfig = Omit<CameraInput, 'password' | 'rtspAuthentication'> & {
  password: string;
  rtspAuthentication: CameraRtspAuthentication;
};
export type StoredCamera = CameraConfig & { id: string; revision: number };

const configKeys = [
  'name',
  'host',
  'protocol',
  'onvifPort',
  'rtspPort',
  'rtspPath',
  'rtspAuthentication',
  'channel',
  'username',
  'password',
  'profiles',
  'recording',
];
const cameraIdExpression = new RegExp(`^${cameraIdPattern}$`);
const rtspChannelPlaceholder = /\{channel(0)?\}/;

export function cameraId(value: unknown): value is string {
  return typeof value === 'string' && value.length === 36 && cameraIdExpression.test(value);
}

export function cameraRevision(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1;
}

const text = (value: unknown, maximum: number): value is string =>
  typeof value === 'string' &&
  Buffer.byteLength(value) <= maximum &&
  !/[\x00-\x1f\x7f]/.test(value);

const port = (value: unknown): value is number =>
  typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 65535;

function cameraChannelNumber(value: string): boolean {
  return /^[1-9]\d*$/.test(value) && Number(value) <= MAX_RTSP_CHANNEL;
}

export function cameraHasSelectableChannel(camera: CameraConfig): boolean {
  return camera.protocol === 'onvif' || rtspChannelPlaceholder.test(camera.rtspPath);
}

export function sameCameraConnection(a: CameraConfig, b: CameraConfig): boolean {
  return (
    a.host === b.host &&
    a.protocol === b.protocol &&
    a.onvifPort === b.onvifPort &&
    a.rtspPort === b.rtspPort &&
    a.rtspPath === b.rtspPath &&
    a.rtspAuthentication === b.rtspAuthentication &&
    a.username === b.username &&
    a.password === b.password
  );
}

export function readCameraProfiles(value: unknown, protocol: CameraProtocol): CameraProfile[] {
  const invalid = () => new CameraError('Некорректный список профилей ONVIF');
  if (
    protocol !== 'onvif' ||
    !Array.isArray(value) ||
    value.length === 0 ||
    value.length > MAX_CAMERA_PROFILES
  )
    throw invalid();
  const ids = new Set<string>();
  return value.map((profile: unknown) => {
    if (!isRecord(profile) || Object.keys(profile).length !== 2) throw invalid();
    const { id, name } = profile;
    if (
      !cameraProfileId(id) ||
      ids.has(id) ||
      typeof name !== 'string' ||
      !name.trim() ||
      name.length > MAX_CAMERA_PROFILE_NAME ||
      /[\x00-\x1f\x7f]/.test(name)
    )
      throw invalid();
    ids.add(id);
    return { id, name };
  });
}

export function readCameraRecording(
  value: unknown,
  protocol: CameraProtocol,
  probe = false,
): CameraRecordingSettings | undefined {
  if (value === undefined) return;
  if (!isRecord(value) || Object.keys(value).length !== 4)
    throw new CameraError('Некорректные настройки записи камеры');
  const { enabled, channel, retentionDays, folder } = value;
  if (
    typeof enabled !== 'boolean' ||
    !text(channel, 256) ||
    (!probe &&
      enabled &&
      (!channel.trim() || (protocol === 'rtsp' && !cameraChannelNumber(channel)))) ||
    typeof retentionDays !== 'number' ||
    !Number.isInteger(retentionDays) ||
    retentionDays < 1 ||
    retentionDays > MAX_CAMERA_RETENTION_DAYS ||
    !cameraArchiveFolder(folder)
  )
    throw new CameraError('Проверьте поток, папку и срок хранения записи');
  return { enabled, channel, retentionDays, folder };
}

function validRtspPath(value: string): boolean {
  const parts = value.split(/\{channel0?\}/);
  if (
    parts.length > 2 ||
    !value.startsWith('/') ||
    value.startsWith('//') ||
    /[\s\\#{}]/.test(parts.join(''))
  )
    return false;
  try {
    return !/[\x00-\x20\x7f\\]/.test(decodeURIComponent(parts.join('')));
  } catch {
    return false;
  }
}

function hasRtspCredentials(path: string): boolean {
  const query = path.indexOf('?');
  if (query === -1) return false;
  const parameters = new URLSearchParams(path.slice(query + 1).replaceAll(';', '&'));
  return [...parameters.keys()].some((key) => /^(?:username|password)$/i.test(key.trim()));
}

/** Reuse a password only for the same camera address, transport and account. */
export function readCameraConfig(
  input: Record<string, unknown>,
  current?: StoredCamera,
  probe = false,
): CameraConfig {
  if (Object.keys(input).some((key) => !configKeys.includes(key)))
    throw new CameraError('Неизвестный параметр камеры');
  const {
    host,
    protocol,
    name,
    onvifPort,
    rtspPort,
    rtspPath,
    rtspAuthentication,
    username,
    channel,
    password,
  } = input;
  if (!text(name, 96) || (!probe && !name.trim())) throw new CameraError('Укажите название камеры');
  if (typeof host !== 'string' || !isCameraLanHost(host))
    throw new CameraError(
      'Введите локальный IPv4-адрес камеры (10.x.x.x, 172.16–31.x.x или 192.168.x.x)',
    );
  if ((protocol !== 'onvif' && protocol !== 'rtsp') || !port(onvifPort) || !port(rtspPort))
    throw new CameraError('Выберите способ подключения и укажите порты от 1 до 65535');
  if (
    rtspAuthentication !== undefined &&
    rtspAuthentication !== 'userinfo' &&
    rtspAuthentication !== 'query'
  )
    throw new CameraError('Выберите формат авторизации RTSP');
  const authentication = rtspAuthentication ?? current?.rtspAuthentication ?? 'userinfo';
  if (!text(rtspPath, 512) || (rtspPath !== '' && !validRtspPath(rtspPath)))
    throw new CameraError('Укажите путь RTSP, начинающийся с «/»');
  if (hasRtspCredentials(rtspPath))
    throw new CameraError('Введите логин и пароль камеры в отдельных полях');
  if (protocol === 'rtsp' && !rtspPath)
    throw new CameraError('Укажите путь RTSP, например /Streaming/Channels/{channel}01');
  if (
    !text(channel, 256) ||
    (!probe && (!channel.trim() || (protocol === 'rtsp' && !cameraChannelNumber(channel))))
  )
    throw new CameraError('Выберите канал камеры');
  if (
    !text(username, 128) ||
    (username.includes(':') && (protocol !== 'rtsp' || authentication !== 'query')) ||
    (password !== undefined && !text(password, 256))
  )
    throw new CameraError('Проверьте логин и пароль камеры');
  if (
    password === undefined &&
    current?.password &&
    (host !== current.host ||
      protocol !== current.protocol ||
      onvifPort !== current.onvifPort ||
      rtspPort !== current.rtspPort ||
      username !== current.username)
  )
    throw new CameraError('Укажите пароль для новых параметров подключения');
  const secret = password ?? current?.password ?? '';
  if (secret && !username) throw new CameraError('Укажите логин камеры');
  const recording = readCameraRecording(
    input.recording === undefined ? current?.recording : input.recording,
    protocol,
    probe,
  );
  const config: CameraConfig = {
    host,
    protocol,
    name: name.trim(),
    onvifPort,
    rtspPort,
    rtspPath,
    rtspAuthentication: authentication,
    username,
    channel,
    password: secret,
    ...(recording && { recording }),
  };
  if (!probe) {
    if (input.profiles !== undefined)
      config.profiles = readCameraProfiles(input.profiles, protocol);
    else if (current?.profiles && sameCameraConnection(config, current))
      config.profiles = current.profiles;
  }
  return config;
}

export function readStoredCamera(value: unknown): StoredCamera {
  if (!isRecord(value)) throw new Error('Invalid stored camera');
  // Quality in older files was camera-wide. Read the camera without those defaults.
  const {
    id,
    revision,
    photoQuality: _photoQuality,
    videoQuality: _videoQuality,
    profiles: _profiles,
    ...input
  } = value;
  if (!cameraId(id) || !cameraRevision(revision) || typeof input.password !== 'string')
    throw new Error('Invalid stored camera');
  return { id, revision, ...readCameraConfig(input) };
}

export function cameraView(camera: StoredCamera, includeSettings: boolean): CameraView {
  const {
    id,
    name,
    revision,
    host,
    protocol,
    onvifPort,
    rtspPort,
    rtspPath,
    rtspAuthentication,
    channel,
    username,
  } = camera;
  return {
    id,
    name,
    revision,
    ...(includeSettings && {
      settings: {
        host,
        protocol,
        onvifPort,
        rtspPort,
        rtspPath,
        rtspAuthentication,
        channel,
        username,
        hasPassword: Boolean(camera.password),
        ...(camera.profiles && { profiles: camera.profiles }),
        ...(camera.recording && { recording: camera.recording }),
      },
    }),
  };
}

/** Interpolate only a validated numeric channel into the administrator's RTSP path. */
export function cameraSource(camera: CameraConfig, channel = camera.channel): CameraSource {
  const { host, protocol, onvifPort, rtspPort, rtspPath, rtspAuthentication, username, password } =
    camera;
  if (
    channel !== camera.channel &&
    protocol === 'rtsp' &&
    (!cameraHasSelectableChannel(camera) || !cameraChannelNumber(channel))
  )
    throw new CameraError('Выберите доступный канал камеры');
  return {
    host,
    protocol,
    onvifPort,
    rtspPort,
    rtspPath:
      protocol === 'rtsp'
        ? rtspPath.replace(rtspChannelPlaceholder, (_, zeroBased) =>
            zeroBased ? String(Number(channel) - 1) : channel,
          )
        : undefined,
    rtspAuthentication,
    channel,
    username,
    password,
  };
}
