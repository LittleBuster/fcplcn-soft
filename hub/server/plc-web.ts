/**
 * @file plc-web.ts
 * @brief Bounded direct HTTP requests to the local service web interface of a PLC.
 */
import { request } from 'node:http';
import { isIPv4 } from 'node:net';

type PlcPath = '/discovery' | '/login' | '/logout' | '/status' | '/config';

/** @brief Require a local IPv4 destination for PLC configuration. */
export function localIpv4(value: unknown): string | null {
  if (typeof value !== 'string' || !isIPv4(value)) return null;
  const [first, second, , host] = value.split('.').map(Number);
  if (host === 0 || host === 255) return null;
  return first === 10 ||
    (first === 172 && second >= 16 && second <= 31) ||
    (first === 192 && second === 168)
    ? value
    : null;
}

/** @brief Check that a returned PLC payload is a JSON object. */
export function jsonRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

interface PlcResponse {
  status: number;
  data: Record<string, unknown> | null;
  cookie: string | undefined;
}

/** @brief Issue a bounded request to the PLC service interface. */
export function plcRequest(
  ip: string,
  path: PlcPath,
  options: { cookie?: string; body?: Record<string, unknown> } = {},
): Promise<PlcResponse> {
  if (!localIpv4(ip)) return Promise.reject(new Error('PLC address is outside the LAN'));
  const discovery = path === '/discovery';
  const data = options.body === undefined ? undefined : JSON.stringify(options.body);
  const headers = {
    Accept: 'application/json',
    ...(options.cookie ? { Cookie: options.cookie } : {}),
    ...(data === undefined
      ? {}
      : {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(data),
        }),
  };
  return new Promise((resolve, reject) => {
    // Use a literal IP, a fixed path and no agent, proxy, or redirect handling.
    const call = request(
      {
        hostname: ip,
        port: 80,
        path: '/api/v1' + path,
        method: data === undefined ? 'GET' : 'POST',
        headers,
        agent: false,
        signal: AbortSignal.timeout(discovery ? 550 : 4000),
        maxHeaderSize: 4096,
      },
      (response) => {
        const status = response.statusCode ?? 0;
        const type = response.headers['content-type']?.split(';')[0].trim().toLowerCase();
        const cookie = response.headers['set-cookie']
          ?.map((value) => value.split(';')[0])
          .find((value) => /^fcplcn_session=[a-f0-9]{64}$/.test(value));
        if (type !== 'application/json') {
          resolve({ status, data: null, cookie });
          response.destroy();
          return;
        }
        const maximum = discovery ? 1024 : 64 * 1024;
        let received = 0;
        const chunks: Buffer[] = [];
        response.on('data', (chunk: Buffer) => {
          received += chunk.length;
          if (received > maximum)
            response.destroy(new Error('PLC HTTP response exceeds the limit'));
          else chunks.push(chunk);
        });
        response.on('error', reject);
        response.on('end', () => {
          try {
            resolve({
              status,
              data: jsonRecord(JSON.parse(Buffer.concat(chunks).toString('utf8'))),
              cookie,
            });
          } catch {
            resolve({ status, data: null, cookie });
          }
        });
      },
    );
    call.on('error', reject);
    call.end(data);
  });
}
