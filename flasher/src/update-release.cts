/**
 * @file update-release.cts
 * @brief GitHub release selection, native package download and checksum verification.
 */
'use strict';

const { createHash }: typeof import('node:crypto') = require('node:crypto');
const { createWriteStream }: typeof import('node:fs') = require('node:fs');
const fs: typeof import('node:fs/promises') = require('node:fs/promises');
const path: typeof import('node:path') = require('node:path');
const {
  Readable,
  Transform,
  addAbortSignal,
}: typeof import('node:stream') = require('node:stream');
const { pipeline }: typeof import('node:stream/promises') = require('node:stream/promises');

import type { DownloadProgress } from './contracts.cjs';
import type { ReadableStream as NodeReadableStream } from 'node:stream/web';
import type { Readable as NodeReadable } from 'node:stream';
import type { EventEmitter } from 'node:events';

type Asset = { name: string; size: number; digest: string; url: string };
type Release = {
  tag_name: string;
  html_url: string;
  assets: Array<Asset & { state: string; browser_download_url: string }>;
};
export type Update = {
  version: string;
  tag: string;
  releaseUrl: string;
  asset: Asset;
  checksums: Asset;
};
export type RequestOptions = {
  signal?: AbortSignal;
  redirect?: 'manual' | 'error';
  headers?: Record<string, string>;
};
type Fetch = (url: string, options: RequestOptions) => Promise<Response>;
type NetworkRequest = EventEmitter & { end(): void; abort(): void };
type Network = { request(options: Electron.ClientRequestConstructorOptions): NetworkRequest };
type Incoming = NodeReadable & { statusCode: number; headers: Record<string, string | string[]> };

const repository = 'LittleBuster/fcplcn-soft';
const github = `https://github.com/${repository}/releases`;
const releasesApi = `https://api.github.com/repos/${repository}/releases`;
const stableVersion = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const digestPattern = /^sha256:([a-f0-9]{64})$/;
const assetHosts = new Set([
  'release-assets.githubusercontent.com',
  'objects.githubusercontent.com',
  'github-releases.githubusercontent.com',
]);
const manifestName = 'SHA256SUMS';
const manifestLimit = 64 * 1024;
const assetLimit = 2 * 1024 * 1024 * 1024;
const metadataLimit = 16 * 1024 * 1024;
const pageSize = 100;
const userAgent = 'FCPLCn-Flasher';

/** @brief Parse a stable three-component version into exact numeric parts. */
function versionParts(version: string) {
  if (typeof version !== 'string' || version.length > 64 || !stableVersion.test(version))
    return null;
  return version.split('.').map(BigInt);
}

/** @brief Compare version numbers in major, minor and patch order. */
function compareVersions(first: bigint[], second: bigint[]) {
  for (let index = 0; index < 3; index++) {
    if (first[index] !== second[index]) return first[index] > second[index] ? 1 : -1;
  }
  return 0;
}

/** @brief Derive the native artifact filename shared by publishing and updates. */
function assetName(version: string, platform: string, arch: string) {
  if (platform === 'darwin' && ['arm64', 'x64'].includes(arch)) {
    return `FCPLCn-Flasher-${version}-mac-${arch}.dmg`;
  }
  if (platform === 'linux' && ['arm64', 'x64'].includes(arch)) {
    return `FCPLCn-Flasher-${version}-linux-${arch === 'x64' ? 'x86_64' : arch}.AppImage`;
  }
  if (platform === 'win32' && arch === 'x64') return 'FCPLCn-Flasher-Portable.exe';
  return null;
}

/** @brief Require the release asset URL to match the repository, tag and filename. */
function expectedUrl(value: unknown, expected: string) {
  if (typeof value !== 'string' || value !== expected) {
    throw new Error('Некорректная ссылка выпуска FCPLCn Flasher.');
  }
  return value;
}

/** @brief Check the published size, digest and canonical asset location. */
function checkAsset(asset: Asset, tag: string, name: string, limit: number) {
  if (
    !asset ||
    asset.name !== name ||
    !Number.isSafeInteger(asset.size) ||
    asset.size <= 0 ||
    asset.size > limit ||
    typeof asset.digest !== 'string' ||
    !digestPattern.test(asset.digest)
  ) {
    throw new Error(`Некорректные данные файла выпуска ${name}.`);
  }
  return {
    name,
    size: asset.size,
    digest: asset.digest,
    url: expectedUrl(asset.url, `${github}/download/${tag}/${name}`),
  };
}

/** @brief Select exactly one uploaded asset with the expected name. */
function releaseAsset(release: Release, name: string, limit: number) {
  if (!Array.isArray(release.assets))
    throw new Error('В выпуске FCPLCn Flasher нет списка файлов.');
  const matches = release.assets.filter(
    (asset) => typeof asset?.name === 'string' && asset.name.toLowerCase() === name.toLowerCase(),
  );
  if (matches.length !== 1 || matches[0].name !== name || matches[0].state !== 'uploaded') {
    throw new Error(`В выпуске FCPLCn Flasher отсутствует однозначный файл ${name}.`);
  }
  const asset = matches[0];
  return checkAsset({ ...asset, url: asset.browser_download_url }, release.tag_name, name, limit);
}

/** @brief Combine cancellation with a per-request timeout. */
function timedSignal(signal: AbortSignal | undefined, milliseconds: number) {
  const timeout = AbortSignal.timeout(milliseconds);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

/** @brief Read a response within the permitted metadata size limit. */
async function readBytes(response: Response, limit: number, signal: AbortSignal) {
  if (!response.body) throw new Error('Сервер вернул пустой ответ.');
  const stream = addAbortSignal(
    signal,
    Readable.fromWeb(response.body as NodeReadableStream<Uint8Array>),
  );
  const buffers = [];
  let size = 0;
  for await (const chunk of stream) {
    size += chunk.length;
    if (size > limit) throw new Error('Размер ответа сервера превышает допустимый.');
    buffers.push(chunk);
  }
  signal.throwIfAborted();
  return Buffer.concat(buffers, size);
}

/** @brief Search release pages for the newest supported stable Flasher release. */
async function findUpdate({
  currentVersion,
  platform = process.platform,
  arch = process.arch,
  signal,
  fetchImpl = fetch,
}: {
  currentVersion: string;
  platform?: string;
  arch?: string;
  signal?: AbortSignal;
  fetchImpl?: Fetch;
}): Promise<Update | null> {
  const current = versionParts(currentVersion);
  if (!current) throw new Error('Некорректная текущая версия FCPLCn Flasher.');
  if (!assetName(currentVersion, platform, arch)) return null;

  signal = timedSignal(signal, 30_000);
  let newest: Release | undefined;
  let highest = current;
  const seen = new Set();
  for (let page = 1; ; page++) {
    signal.throwIfAborted();
    const response = await fetchImpl(`${releasesApi}?per_page=${pageSize}&page=${page}`, {
      signal,
      redirect: 'error',
      headers: {
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
        'User-Agent': userAgent,
      },
    });
    if (response.status !== 200 || response.redirected) {
      await response.body?.cancel();
      throw new Error(
        `Не удалось получить список выпусков FCPLCn Flasher (HTTP ${response.status}).`,
      );
    }
    const releases = JSON.parse(
      new TextDecoder('utf-8', { fatal: true }).decode(
        await readBytes(response, metadataLimit, signal),
      ),
    );
    if (!Array.isArray(releases) || releases.length > pageSize)
      throw new Error('Некорректный список выпусков FCPLCn Flasher.');

    for (const release of releases) {
      if (
        release?.draft !== false ||
        release.prerelease !== false ||
        typeof release.tag_name !== 'string' ||
        !release.tag_name.startsWith('flasher-v')
      )
        continue;
      const version = release.tag_name.slice('flasher-v'.length);
      const parts = versionParts(version);
      if (!parts || compareVersions(parts, current) <= 0) continue;
      if (seen.has(release.tag_name))
        throw new Error('В списке выпусков FCPLCn Flasher повторяется версия.');
      seen.add(release.tag_name);
      if (compareVersions(parts, highest) > 0) {
        newest = release;
        highest = parts;
      }
    }
    if (releases.length < pageSize) break;
  }
  if (!newest) return null;
  const tag = newest.tag_name;
  const version = tag.slice('flasher-v'.length);
  return {
    version,
    tag,
    releaseUrl: expectedUrl(newest.html_url, `${github}/tag/${tag}`),
    asset: releaseAsset(newest, assetName(version, platform, arch)!, assetLimit),
    checksums: releaseAsset(newest, manifestName, manifestLimit),
  };
}

/** @brief Validate the selected release again before downloading any bytes. */
function checkUpdate(update: Update) {
  if (!update || !versionParts(update.version) || update.tag !== `flasher-v${update.version}`) {
    throw new Error('Некорректная версия обновления FCPLCn Flasher.');
  }
  expectedUrl(update.releaseUrl, `${github}/tag/${update.tag}`);
  const names = [
    assetName(update.version, 'darwin', 'arm64'),
    assetName(update.version, 'darwin', 'x64'),
    assetName(update.version, 'linux', 'arm64'),
    assetName(update.version, 'linux', 'x64'),
    assetName(update.version, 'win32', 'x64'),
  ];
  if (!names.includes(update.asset?.name)) throw new Error('Некорректное имя файла обновления.');
  return {
    asset: checkAsset(update.asset, update.tag, update.asset.name, assetLimit),
    checksums: checkAsset(update.checksums, update.tag, manifestName, manifestLimit),
  };
}

/** @brief Follow only explicitly allowed HTTPS redirect destinations. */
async function fetchAsset(url: string, signal: AbortSignal, fetchImpl: Fetch) {
  for (let redirects = 0; redirects < 5; redirects++) {
    signal.throwIfAborted();
    const response = await fetchImpl(url, {
      signal,
      redirect: 'manual',
      headers: {
        Accept: 'application/octet-stream',
        'Accept-Encoding': 'identity',
        'User-Agent': userAgent,
      },
    });
    if (response.redirected) {
      await response.body?.cancel();
      throw new Error('Неконтролируемое перенаправление при загрузке обновления.');
    }
    if (response.status === 200) return response;
    if (![301, 302, 303, 307, 308].includes(response.status)) {
      await response.body?.cancel();
      throw new Error(`Не удалось загрузить файл обновления (HTTP ${response.status}).`);
    }
    const location = response.headers.get('location');
    await response.body?.cancel();
    if (!location) throw new Error('Сервер не указал адрес загрузки обновления.');
    const next = new URL(location, url);
    if (
      next.protocol !== 'https:' ||
      next.username ||
      next.password ||
      next.port ||
      !assetHosts.has(next.hostname)
    ) {
      throw new Error('Сервер перенаправил загрузку обновления на недоверенный адрес.');
    }
    url = next.href;
  }
  throw new Error('Слишком много перенаправлений при загрузке обновления.');
}

/** @brief Compare downloaded content against its expected SHA-256 digest. */
function verifyDigest(bytes: Buffer, asset: Asset) {
  if (
    bytes.length !== asset.size ||
    `sha256:${createHash('sha256').update(bytes).digest('hex')}` !== asset.digest
  ) {
    throw new Error(`Размер или SHA-256 файла ${asset.name} не совпадает с данными выпуска.`);
  }
}

/** @brief Extract the unique checksum entry for the selected package. */
function manifestDigest(bytes: Buffer, name: string) {
  const lines = new TextDecoder('utf-8', { fatal: true })
    .decode(bytes)
    .replace(/\r?\n$/, '')
    .split(/\r?\n/);
  const entries = new Map<string, string>();
  for (const line of lines) {
    const match = /^([a-fA-F0-9]{64}) [ *]([A-Za-z0-9._-]+)$/.exec(line);
    if (!match || entries.has(match[2])) throw new Error('Некорректный файл SHA256SUMS выпуска.');
    entries.set(match[2], `sha256:${match[1].toLowerCase()}`);
  }
  return entries.get(name);
}

/** @brief Stream and verify the package, removing partial downloads on failure. */
async function downloadUpdate(
  update: Update,
  {
    directory,
    onProgress = () => {},
    signal,
    fetchImpl = fetch,
  }: {
    directory: string;
    onProgress?: (progress: DownloadProgress) => void;
    signal?: AbortSignal;
    fetchImpl?: Fetch;
  },
) {
  const { asset, checksums } = checkUpdate(update);
  const manifestSignal = timedSignal(signal, 30_000);
  const manifest = await readBytes(
    await fetchAsset(checksums.url, manifestSignal, fetchImpl),
    checksums.size,
    manifestSignal,
  );
  verifyDigest(manifest, checksums);
  if (manifestDigest(manifest, asset.name) !== asset.digest) {
    throw new Error('Контрольная сумма файла обновления не совпадает с SHA256SUMS.');
  }

  signal?.throwIfAborted();
  await fs.mkdir(directory, { recursive: true, mode: 0o700 });
  const temporary = await fs.mkdtemp(path.join(directory, '.fcplcn-update-'));
  const destination = path.join(temporary, asset.name);
  const stalled = new AbortController();
  const transferSignal = AbortSignal.any([stalled.signal, timedSignal(signal, 30 * 60_000)]);
  let response;
  let timer: NodeJS.Timeout | undefined;
  const touch = () => {
    clearTimeout(timer);
    timer = setTimeout(() => stalled.abort(new Error('Загрузка обновления не отвечает.')), 60_000);
    timer.unref();
  };

  try {
    touch();
    response = await fetchAsset(asset.url, transferSignal, fetchImpl);
    if (!response.body) throw new Error('Сервер вернул пустой файл обновления.');
    let received = 0;
    const digest = createHash('sha256');
    onProgress({ phase: 'download', received, total: asset.size });
    const meter = new Transform({
      transform(chunk, _encoding, callback) {
        try {
          touch();
          received += chunk.length;
          if (received > asset.size)
            throw new Error('Загруженный файл больше указанного в выпуске.');
          digest.update(chunk);
          onProgress({ phase: 'download', received, total: asset.size });
          callback(null, chunk);
        } catch (error) {
          callback(error instanceof Error ? error : new Error(String(error)));
        }
      },
    });
    await pipeline(
      Readable.fromWeb(response.body as NodeReadableStream<Uint8Array>),
      meter,
      createWriteStream(destination, { flags: 'wx', mode: 0o600 }),
      { signal: transferSignal },
    );
    transferSignal.throwIfAborted();
    clearTimeout(timer);
    onProgress({ phase: 'verify', received, total: asset.size });
    if (received !== asset.size || `sha256:${digest.digest('hex')}` !== asset.digest) {
      throw new Error('Размер или SHA-256 загруженного обновления не совпадает с данными выпуска.');
    }
    transferSignal.throwIfAborted();
    return destination;
  } catch (error) {
    if (response?.body && !response.body.locked) await response.body.cancel().catch(() => {});
    await fs.rm(temporary, { recursive: true, force: true, maxRetries: 3 });
    throw transferSignal.aborted ? transferSignal.reason : error;
  } finally {
    clearTimeout(timer);
  }
}

/** @brief Convert Electron response header arrays to Fetch headers. */
function responseHeaders(values: Record<string, string | string[]>) {
  const headers = new Headers();
  for (const [name, value] of Object.entries(values)) {
    for (const item of Array.isArray(value) ? value : [value]) headers.append(name, item);
  }
  return headers;
}

// Chromium honors system proxy configuration. Unlike net.fetch, net.request
// exposes the redirect target before canceling, so fetchAsset can validate it.
/** @brief Adapt Electron network requests while retaining control of redirects. */
function createElectronFetch(net: Network) {
  return (url: string, { signal, redirect = 'error', headers = {} }: RequestOptions = {}) =>
    new Promise<Response>((resolve, reject) => {
      signal?.throwIfAborted();
      const request = net.request({
        url,
        method: 'GET',
        headers,
        redirect: 'manual',
        credentials: 'omit',
        useSessionCookies: false,
        bypassCustomProtocolHandlers: true,
        cache: 'no-store',
        referrerPolicy: 'no-referrer',
      });
      let message: Incoming | undefined;
      const cleanup = () => signal?.removeEventListener('abort', abort);
      const fail = (error: unknown) => {
        cleanup();
        reject(error);
      };
      const abort = () => {
        const error = signal?.reason;
        fail(error);
        message?.destroy(error);
        request.abort();
      };
      request.on('login', (_info, callback) => callback());
      request.on('error', (error) => {
        fail(error);
        message?.destroy(error);
      });
      request.once('abort', cleanup);
      request.once('redirect', (status, _method, location, values) => {
        if (redirect !== 'manual') {
          fail(new Error('Неожиданное перенаправление сервера обновлений.'));
          return;
        }
        try {
          const headers = responseHeaders(values);
          headers.set('location', location);
          const response = new Response(null, { status, headers });
          cleanup();
          resolve(response);
        } catch (error) {
          fail(error);
        }
        // Intentionally do not invoke followRedirect. The next request is made
        // only after fetchAsset has checked the destination against the allowlist.
      });
      request.once('response', (incoming: Incoming) => {
        message = incoming;
        incoming.once('end', cleanup);
        incoming.on('error', fail);
        incoming.once('aborted', () =>
          incoming.destroy(new Error('Загрузка обновления отменена.')),
        );
        incoming.once('close', () => {
          cleanup();
          if (!incoming.readableEnded) request.abort();
        });
        try {
          const status = incoming.statusCode;
          const body = [204, 205, 304].includes(status)
            ? null
            : Readable.toWeb(incoming, {
                strategy: { highWaterMark: 1024 * 1024, size: (chunk) => chunk.length },
              });
          if (!body) incoming.resume();
          const response = new Response(body as ReadableStream<Uint8Array<ArrayBuffer>> | null, {
            status,
            headers: responseHeaders(incoming.headers),
          });
          resolve(response);
        } catch (error) {
          fail(error);
          request.abort();
        }
      });
      signal?.addEventListener('abort', abort, { once: true });
      if (signal?.aborted) abort();
      else request.end();
    });
}

const updater = { assetName, findUpdate, downloadUpdate, createElectronFetch };
export type UpdateApi = typeof updater;
module.exports = updater;
