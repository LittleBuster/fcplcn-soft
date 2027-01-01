/**
 * @file capture.ts
 * @brief Retrieve ONVIF profiles and individual camera frames from the hub LAN.
 */
import { createHash, randomBytes } from 'node:crypto';
import { isIPv4 } from 'node:net';
import {
  cameraProfileId,
  MAX_CAMERA_PROFILE_NAME,
  MAX_CAMERA_PROFILES,
  type CameraProfile,
  type CameraProtocol,
  type CameraQuality,
  type CameraRtspAuthentication,
} from '../../shared/cameras.js';
import { readCameraHttp, type CameraCredentials } from './capture-http.js';
import {
  boundedJpeg,
  CameraCaptureError,
  captureRtsp,
  captureRtspHls,
  captureRtspRecording,
  MAX_CAMERA_NATIVE_JPEG_BYTES,
  type RecordingOutput,
} from './capture-rtsp.js';

export interface CameraSource extends CameraCredentials {
  host: string;
  onvifPort: number;
  channel: string;
  protocol?: CameraProtocol;
  rtspPath?: string;
  rtspPort?: number;
  rtspAuthentication?: CameraRtspAuthentication;
  photoQuality?: CameraQuality;
  maxPhotoBytes?: number;
}

interface XmlNode {
  name: string;
  attributes: Record<string, string>;
  text: string;
  children: XmlNode[];
}

const soapNamespaces = {
  s: 'http://www.w3.org/2003/05/soap-envelope',
  tds: 'http://www.onvif.org/ver10/device/wsdl',
  trt: 'http://www.onvif.org/ver10/media/wsdl',
  tt: 'http://www.onvif.org/ver10/schema',
  wsse: 'http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-wssecurity-secext-1.0.xsd',
  wsu: 'http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-wssecurity-utility-1.0.xsd',
} as const;
const usernameToken =
  'http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-username-token-profile-1.0';
const soapEnvelope = `<s:Envelope ${Object.entries(soapNamespaces)
  .map(([prefix, namespace]) => `xmlns:${prefix}="${namespace}"`)
  .join(' ')}>`;
const maxSoapBytes = 256 * 1024;

/** Reject names, global addresses, loopback and link-local ranges before any network call. */
export function isCameraLanHost(host: string): boolean {
  if (!isIPv4(host)) return false;
  const [first, second] = host.split('.').map(Number);
  return (
    first === 10 ||
    (first === 172 && second >= 16 && second <= 31) ||
    (first === 192 && second === 168)
  );
}

/** @brief Require a local camera host before creating a connection. */
function assertLanHost(host: string) {
  if (!isCameraLanHost(host)) throw new Error('Укажите локальный IPv4-адрес камеры.');
}

/** @brief Run a bounded request at the selected camera endpoint. */
function atCamera(uri: string, base: URL, host: string, protocols: readonly string[]): URL {
  const target = new URL(uri, base);
  if (
    target.hostname !== host ||
    !protocols.includes(target.protocol) ||
    target.username ||
    target.password ||
    target.hash ||
    target.href.length > 2048
  )
    throw new Error('Камера вернула адрес за пределами настроенного подключения.');
  return target;
}

/** @brief Combine request cancellation with the camera deadline. */
function boundedSignal(signal: AbortSignal | undefined, milliseconds: number): AbortSignal {
  const timeout = AbortSignal.timeout(milliseconds);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

/** @brief Escape text embedded in an ONVIF request. */
function escapeXml(value: string) {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;');
}

/** @brief Build the ONVIF security header for this camera. */
function securityHeader({ username, password }: CameraCredentials) {
  if (!username) return '';
  const nonce = randomBytes(16);
  const created = new Date().toISOString();
  const digest = createHash('sha1').update(nonce).update(created).update(password).digest('base64');
  return `<s:Header><wsse:Security s:mustUnderstand="true"><wsse:UsernameToken>
    <wsse:Username>${escapeXml(username)}</wsse:Username>
    <wsse:Password Type="${usernameToken}#PasswordDigest">${digest}</wsse:Password>
    <wsse:Nonce EncodingType="http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-soap-message-security-1.0#Base64Binary">${nonce.toString('base64')}</wsse:Nonce>
    <wsu:Created>${created}</wsu:Created>
  </wsse:UsernameToken></wsse:Security></s:Header>`;
}

/** @brief Read and validate a bounded camera SOAP response. */
async function readSoapReply(bytes: Buffer, operation: string): Promise<XmlNode> {
  const { SaxesParser } = await import('saxes');
  const parser = new SaxesParser();
  const roots: XmlNode[] = [];
  const stack: XmlNode[] = [];
  let elements = 0;
  parser.on('doctype', () => {
    throw new Error('Объявления DTD в ответе ONVIF запрещены.');
  });
  parser.on('opentag', ({ name, attributes }) => {
    if (++elements > 4096 || stack.length >= 32) throw new Error('Ответ ONVIF слишком сложный.');
    const node: XmlNode = { name: name.split(':').at(-1)!, attributes, text: '', children: [] };
    (stack.at(-1)?.children ?? roots).push(node);
    stack.push(node);
  });
  parser.on('closetag', () => stack.pop());
  const append = (value: string) => {
    const node = stack.at(-1);
    if (node) node.text += value;
  };
  parser.on('text', append);
  parser.on('cdata', append);
  parser.write(bytes.toString('utf8')).close();
  const body = child(roots[0], 'Body');
  const result = child(body, operation + 'Response');
  if (roots[0]?.name !== 'Envelope' || !result)
    throw new Error('Камера не поддерживает этот запрос ONVIF.');
  return result;
}

/** @brief Select a child element from the parsed ONVIF response. */
const child = (node: XmlNode | undefined, name: string) =>
  node?.children.find((element) => element.name === name);

/** @brief Send an ONVIF operation to the selected service. */
async function soap(
  url: URL,
  camera: CameraSource,
  prefix: 'tds' | 'trt',
  operation: string,
  content: string,
  signal: AbortSignal,
  limit = maxSoapBytes,
) {
  const tag = `${prefix}:${operation}`;
  const data = await readCameraHttp(url, camera, {
    method: 'POST',
    body: `${soapEnvelope}${securityHeader(camera)}<s:Body><${tag}>${content}</${tag}></s:Body></s:Envelope>`,
    action: `${soapNamespaces[prefix]}/${operation}`,
    limit,
    signal,
  });
  return readSoapReply(data, operation);
}

/** A read-only PRE_AUTH Media capability check for explicitly requested LAN searches. */
export async function probeOnvifCamera(
  host: string,
  port: number,
  signal: AbortSignal,
): Promise<boolean> {
  assertLanHost(host);
  const protocol = port === 443 ? 'https:' : 'http:';
  const endpoint = new URL(`${protocol}//${host}:${port}/onvif/device_service`);
  const reply = await soap(
    endpoint,
    { host, onvifPort: port, channel: '', username: '', password: '' },
    'tds',
    'GetCapabilities',
    '<tds:Category>Media</tds:Category>',
    signal,
    16 * 1024,
  );
  // The advertised XAddr is a capability indicator only, and is never contacted here.
  return Boolean(child(child(child(reply, 'Capabilities'), 'Media'), 'XAddr')?.text.trim());
}

/** @brief Resolve the camera’s advertised media service. */
async function mediaService(camera: CameraSource, signal: AbortSignal): Promise<URL> {
  const protocol = camera.onvifPort === 443 ? 'https:' : 'http:';
  const base = new URL(`${protocol}//${camera.host}:${camera.onvifPort}`);
  try {
    const reply = await soap(
      new URL('/onvif/device_service', base),
      camera,
      'tds',
      'GetCapabilities',
      '<tds:Category>Media</tds:Category>',
      boundedSignal(signal, 1800),
    );
    const uri = child(child(child(reply, 'Capabilities'), 'Media'), 'XAddr')?.text.trim();
    if (uri) return atCamera(uri, base, camera.host, ['http:', 'https:']);
  } catch {
    signal.throwIfAborted();
    // Some cameras expose the usual Media endpoint without advertising capabilities.
  }
  return new URL('/onvif/media_service', base);
}

/** @brief Enumerate the recording and playback profiles available on the camera. */
export async function listCameraChannels(
  camera: CameraSource,
  signal?: AbortSignal,
): Promise<CameraProfile[]> {
  assertLanHost(camera.host);
  const timeout = boundedSignal(signal, 6500);
  const endpoint = await mediaService(camera, timeout);
  const reply = await soap(endpoint, camera, 'trt', 'GetProfiles', '', timeout);
  const seen = new Set<string>();
  const profiles: CameraProfile[] = [];
  for (const profile of reply.children) {
    if (profile.name !== 'Profiles') continue;
    const id = profile.attributes.token;
    if (!cameraProfileId(id) || seen.has(id)) continue;
    seen.add(id);
    const name = child(profile, 'Name')
      ?.text.replace(/[\x00-\x1f\x7f]+/g, ' ')
      .trim();
    profiles.push({ id, name: (name || id.trim()).slice(0, MAX_CAMERA_PROFILE_NAME) });
    if (profiles.length === MAX_CAMERA_PROFILES) break;
  }
  if (!profiles.length) throw new Error('Камера не сообщила доступные профили ONVIF.');
  return profiles;
}

/** @brief Extract a media URI from the camera response. */
function replyUri(reply: XmlNode): string {
  const uri = child(child(reply, 'MediaUri'), 'Uri')?.text.trim();
  if (!uri) throw new Error('Камера не вернула адрес изображения ONVIF.');
  return uri;
}

/** @brief Construct the RTSP URL for the selected camera endpoint. */
function cameraRtspUrl(camera: CameraSource, uri: string): URL {
  const base = new URL(`rtsp://${camera.host}:${camera.rtspPort ?? 554}/`);
  return atCamera(uri, base, camera.host, ['rtsp:']);
}

/** @brief Resolve the camera token for the selected profile. */
function profileToken(camera: CameraSource): string {
  return `<trt:ProfileToken>${escapeXml(camera.channel)}</trt:ProfileToken>`;
}

/** @brief Request a stream URI for an ONVIF profile. */
async function mediaStream(camera: CameraSource, endpoint: URL, signal: AbortSignal): Promise<URL> {
  const reply = await soap(
    endpoint,
    camera,
    'trt',
    'GetStreamUri',
    '<trt:StreamSetup><tt:Stream>RTP-Unicast</tt:Stream><tt:Transport><tt:Protocol>RTSP</tt:Protocol></tt:Transport></trt:StreamSetup>' +
      profileToken(camera),
    signal,
  );
  return cameraRtspUrl(camera, replyUri(reply));
}

/** Use the chosen RTSP stream for full-size stills; alarm attachments prefer ONVIF snapshots. */
export async function captureCamera(camera: CameraSource, signal?: AbortSignal): Promise<Buffer> {
  assertLanHost(camera.host);
  const timeout = boundedSignal(signal, 9500);
  const { photoQuality = 'high', maxPhotoBytes } = camera;
  const photo = { quality: photoQuality, maxBytes: maxPhotoBytes };
  if (camera.protocol === 'rtsp') {
    const target = cameraRtspUrl(camera, camera.rtspPath ?? '/');
    return captureRtsp(target, camera, timeout, camera.rtspAuthentication, photo);
  }

  const endpoint = await mediaService(camera, timeout);
  async function captureSnapshot() {
    const shot = boundedSignal(timeout, 3800);
    const reply = await soap(endpoint, camera, 'trt', 'GetSnapshotUri', profileToken(camera), shot);
    const url = atCamera(replyUri(reply), endpoint, camera.host, ['http:', 'https:']);
    const image = await readCameraHttp(url, camera, {
      method: 'GET',
      limit: MAX_CAMERA_NATIVE_JPEG_BYTES,
      signal: shot,
    });
    return boundedJpeg(image, shot, photo);
  }
  async function captureStream(signal: AbortSignal) {
    const url = await mediaStream(camera, endpoint, boundedSignal(signal, 1800));
    return captureRtsp(url, camera, signal, camera.rtspAuthentication, photo);
  }

  if (maxPhotoBytes === undefined && photoQuality !== 'low') {
    // Some cameras return a small preview from GetSnapshotUri regardless of the selected profile.
    try {
      return await captureStream(boundedSignal(timeout, 5500));
    } catch {
      timeout.throwIfAborted();
      return captureSnapshot();
    }
  }
  try {
    return await captureSnapshot();
  } catch (snapshotError) {
    timeout.throwIfAborted();
    return captureStream(timeout).catch(() => {
      timeout.throwIfAborted();
      throw snapshotError;
    });
  }
}

/** @brief Resolve the configured RTSP or ONVIF stream. */
async function resolveRtspStream(camera: CameraSource, signal: AbortSignal): Promise<URL> {
  assertLanHost(camera.host);
  const setup = boundedSignal(signal, 6500);
  return camera.protocol === 'rtsp'
    ? cameraRtspUrl(camera, camera.rtspPath ?? '/')
    : mediaStream(camera, await mediaService(camera, setup), setup);
}

/** Resolve the configured recording profile with the same LAN and URI restrictions as live video. */
export async function startRecording(camera: CameraSource, output: RecordingOutput): Promise<void> {
  const url = await resolveRtspStream(camera, output.signal);
  return captureRtspRecording(url, camera, output, camera.rtspAuthentication);
}

/** Resolve the assigned camera channel and keep its live HLS producer running until it stops. */
export async function startHlsCapture(
  camera: CameraSource,
  directory: string,
  signal: AbortSignal,
): Promise<void> {
  const url = await resolveRtspStream(camera, signal).catch(() => {
    signal.throwIfAborted();
    throw new CameraCaptureError(
      camera.protocol === 'rtsp' ? 'rtsp-stream-setup' : 'onvif-stream-setup',
    );
  });
  await captureRtspHls(url, camera, directory, signal, camera.rtspAuthentication);
}
