/**
 * @file capture-http.ts
 * @brief Bounded, direct HTTP requests to a camera with Basic or Digest authentication.
 */
import { createHash, randomBytes } from 'node:crypto';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';

export interface CameraCredentials {
  username: string;
  password: string;
}

interface CameraRequest {
  method: 'GET' | 'POST';
  body?: string;
  action?: string;
  limit: number;
  signal: AbortSignal;
}

interface Reply {
  status: number;
  challenge?: string;
  body: Buffer;
}

const digestAlgorithms = {
  md5: 'md5',
  'sha-256': 'sha256',
  'sha-512-256': 'sha512-256',
} as const;

/** @brief Quote a camera authentication header value. */
const quote = (value: string) => `"${value.replace(/["\\]/g, '\\$&')}"`;

/** Recalculate Digest auth for the exact method, path and optional SOAP body. */
function authorization(
  challenge: string,
  { username, password }: CameraCredentials,
  url: URL,
  { method, body }: CameraRequest,
): string | undefined {
  const digest = /(?:^|,)\s*Digest\s+/i.exec(challenge);
  if (!digest)
    return /(?:^|,)\s*Basic\b/i.test(challenge)
      ? 'Basic ' + Buffer.from(`${username}:${password}`).toString('base64')
      : undefined;

  const fields = new Map<string, string>();
  const values = challenge.slice(digest.index + digest[0].length);
  const entries = /\s*([a-z\d_-]+)\s*=\s*(?:"((?:[^"\\]|\\.)*)"|([^,\s]+))\s*(?:,|$)/giy;
  for (const [, key, quoted, literal] of values.matchAll(entries))
    fields.set(key.toLowerCase(), quoted?.replace(/\\(.)/g, '$1') ?? literal);
  const realm = fields.get('realm');
  const nonce = fields.get('nonce');
  const algorithm = fields.get('algorithm') ?? 'MD5';
  const algorithmName = algorithm.toLowerCase();
  const sess = algorithmName.endsWith('-sess');
  const base = (sess ? algorithmName.slice(0, -5) : algorithmName) as keyof typeof digestAlgorithms;
  if (realm === undefined || !nonce || !Object.hasOwn(digestAlgorithms, base)) return;
  const hash = (value: string) => createHash(digestAlgorithms[base]).update(value).digest('hex');
  const offered = fields
    .get('qop')
    ?.toLowerCase()
    .split(/\s*,\s*/);
  const qop = offered?.includes('auth') ? 'auth' : offered?.includes('auth-int') ? 'auth-int' : '';
  if (offered && !qop) return;
  const uri = url.pathname + url.search;
  const cnonce = randomBytes(16).toString('hex');
  const nc = '00000001';
  let a1 = hash(`${username}:${realm}:${password}`);
  if (sess) a1 = hash(`${a1}:${nonce}:${cnonce}`);
  const a2 = hash(`${method}:${uri}${qop === 'auth-int' ? ':' + hash(body ?? '') : ''}`);
  const response = hash(`${a1}:${nonce}:${qop ? `${nc}:${cnonce}:${qop}:` : ''}${a2}`);
  const userhash = fields.get('userhash')?.toLowerCase() === 'true';
  const opaque = fields.get('opaque');
  return (
    'Digest ' +
    [
      `username=${quote(userhash ? hash(`${username}:${realm}`) : username)}`,
      `realm=${quote(realm)}`,
      `nonce=${quote(nonce)}`,
      `uri=${quote(uri)}`,
      `response=${quote(response)}`,
      `algorithm=${algorithm}`,
      ...(opaque === undefined ? [] : [`opaque=${quote(opaque)}`]),
      ...(qop ? [`qop=${qop}`, `nc=${nc}`] : []),
      ...(qop || sess ? [`cnonce=${quote(cnonce)}`] : []),
      ...(userhash ? ['userhash=true'] : []),
    ].join(', ')
  );
}

/** @brief Execute a single bounded HTTP exchange with the device. */
function requestOnce(url: URL, options: CameraRequest, auth?: string): Promise<Reply> {
  const request = url.protocol === 'https:' ? httpsRequest : httpRequest;
  return new Promise((resolve, reject) => {
    const client = request(
      url,
      {
        method: options.method,
        signal: options.signal,
        // Do not share connections or use a global agent with environment proxies.
        agent: false,
        headers: {
          ...(auth && { Authorization: auth }),
          ...(options.body &&
            options.action && {
              'Content-Type': `application/soap+xml; charset=utf-8; action="${options.action}"`,
              'Content-Length': Buffer.byteLength(options.body),
            }),
        },
      },
      (response) => {
        const status = response.statusCode ?? 0;
        const challenge = response.headers['www-authenticate'];
        if (status !== 200) {
          response.destroy();
          resolve({ status, challenge, body: Buffer.alloc(0) });
          return;
        }
        const chunks: Buffer[] = [];
        let length = 0;
        response.on('data', (part: Buffer) => {
          length += part.length;
          if (length > options.limit) {
            reject(new Error('Камера превысила допустимый размер ответа.'));
            response.destroy();
          } else chunks.push(part);
        });
        response.on('error', reject);
        response.on('end', () => resolve({ status, body: Buffer.concat(chunks, length) }));
      },
    );
    client.on('error', reject);
    client.end(options.body);
  });
}

/** @brief Read an HTTP camera resource using the configured authentication mode. */
export async function readCameraHttp(
  url: URL,
  credentials: CameraCredentials,
  options: CameraRequest,
): Promise<Buffer> {
  let reply = await requestOnce(url, options);
  if (reply.status === 401 && reply.challenge && credentials.username) {
    const auth = authorization(reply.challenge, credentials, url, options);
    if (auth) reply = await requestOnce(url, options, auth);
  }
  if (reply.status === 401 || reply.status === 403)
    throw new Error('Камера отклонила логин или пароль.');
  if (reply.status >= 300 && reply.status < 400)
    throw new Error('Камера запросила перенаправление. Проверьте адрес камеры.');
  if (reply.status !== 200) throw new Error('Камера не вернула ожидаемый ответ.');
  return reply.body;
}
