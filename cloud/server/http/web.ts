/**
 * @file web.ts
 * @brief Static cloud, hub and PLC pages, including same-origin embedded access.
 */
import type { ServerResponse } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, resolve, sep } from 'node:path';
import type { Authenticated } from '../auth.js';
import { CloudError } from '../errors.js';
import type { CloudHomes } from '../users.js';
import { requireSession, type RequestContext } from './request.js';
import { cloudHomeRole } from '../application/hub-operations.js';

const types: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
};
/** @brief Prepare the HTML shell for the selected application. */
function html(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('"', '&quot;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;');
}
/** @brief Serve an allowed static resource with its content type. */
async function serve(response: ServerResponse, directory: string, path: string, head = false) {
  const file = resolve(directory, '.' + path);
  if (
    !file.startsWith(resolve(directory) + sep) ||
    !types[extname(file)] ||
    path.includes('\0') ||
    path.includes('\\')
  )
    throw new CloudError('Файл не найден', 404);
  let content: Buffer;
  try {
    content = await readFile(file);
  } catch {
    throw new CloudError('Файл не найден', 404);
  }
  response.writeHead(200, {
    'Content-Type': types[extname(file)],
    'Cache-Control': path.startsWith('/assets/')
      ? 'public, max-age=31536000, immutable'
      : 'no-cache',
  });
  response.end(head ? undefined : content);
}

/** @brief Resolve cloud, embedded hub and PLC web assets. */
export async function serveCloudWeb(
  { method, path, response }: RequestContext,
  homes: CloudHomes,
  session: Authenticated | null,
  options: { webDir: string; portalDir: string; plcDir: string },
): Promise<void> {
  const portal = /^\/portal\/([a-f0-9-]{36})\/?$/.exec(path);
  if (portal && method === 'GET') {
    const current = requireSession(session),
      membership = await homes.membership(current.user.id, portal[1]);
    let source = await readFile(resolve(options.portalDir, 'index.html'), 'utf8');
    const role = cloudHomeRole(membership);
    const metas = `<meta name="fcplcn-hub-api-base" content="/api/v1/homes/${portal[1]}/hub"><meta name="fcplcn-cloud-portal" content="true"><meta name="fcplcn-home-id" content="${portal[1]}"><meta name="fcplcn-cloud-role" content="${role}"><meta name="fcplcn-security-control" content="${membership.securityControl}"><meta name="fcplcn-csrf-token" content="${html(current.csrfToken)}">`;
    source = source
      .replaceAll('__FCPLCN_HUB_API_BASE__', `/api/v1/homes/${portal[1]}/hub`)
      .replaceAll('__FCPLCN_HOME_ID__', portal[1])
      .replaceAll('__FCPLCN_CLOUD_ROLE__', role)
      .replaceAll('__FCPLCN_SECURITY_CONTROL__', String(membership.securityControl))
      .replaceAll('__FCPLCN_CSRF_TOKEN__', html(current.csrfToken));
    if (!source.includes('name="fcplcn-hub-api-base"'))
      source = source.replace('</head>', metas + '</head>');
    response.setHeader('X-Frame-Options', 'SAMEORIGIN');
    response.setHeader(
      'Content-Security-Policy',
      "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; media-src 'self' blob:; connect-src 'self'; object-src 'none'; frame-ancestors 'self'; base-uri 'none'; form-action 'self'",
    );
    response.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
    });
    response.end(source);
    return;
  }
  const plc = /^\/plc\/([a-f0-9-]{36})\/(fcplcn-[a-zA-Z0-9_-]{1,96})\/?$/.exec(path);
  if (plc && method === 'GET') {
    const current = requireSession(session);
    await homes.membership(current.user.id, plc[1], true);
    let source = await readFile(resolve(options.plcDir, 'index.html'), 'utf8');
    source = source.replaceAll(
      '__FCPLCN_API_BASE__',
      `/api/v1/homes/${plc[1]}/hub/devices/${plc[2]}/service`,
    );
    source = source.replaceAll('__FCPLCN_CSRF_TOKEN__', html(current.csrfToken));
    if (!source.includes('name="fcplcn-csrf-token"'))
      source = source.replace(
        '</head>',
        `<meta name="fcplcn-csrf-token" content="${html(current.csrfToken)}"></head>`,
      );
    response.setHeader('X-Frame-Options', 'SAMEORIGIN');
    response.setHeader(
      'Content-Security-Policy',
      "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; object-src 'none'; frame-ancestors 'self'; base-uri 'none'; form-action 'self'",
    );
    response.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
    });
    response.end(source);
    return;
  }
  if (!['GET', 'HEAD'].includes(method)) throw new CloudError('Метод не поддерживается', 405);
  if (path.startsWith('/portal-assets/')) {
    await serve(response, options.portalDir, '/assets/' + path.slice(15), method === 'HEAD');
    return;
  }
  if (path.startsWith('/hub-assets/')) {
    await serve(response, options.portalDir, path.slice(11), method === 'HEAD');
    return;
  }
  if (path.startsWith('/plc-assets/')) {
    await serve(response, options.plcDir, path.slice(11), method === 'HEAD');
    return;
  }
  await serve(
    response,
    options.webDir,
    path === '/' || /^\/invite\/[A-Za-z0-9_-]+$/.test(path) ? '/index.html' : path,
    method === 'HEAD',
  );
}
