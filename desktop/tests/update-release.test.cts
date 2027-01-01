/**
 * @file update-release.test.cts
 * @brief Release discovery, checksum and download tests.
 */
'use strict';
import type { WireObject } from '../model.js';

const assert: typeof import('node:assert/strict') = require('node:assert/strict');
const { createHash }: typeof import('node:crypto') = require('node:crypto');
const { EventEmitter }: typeof import('node:events') = require('node:events');
const fs: typeof import('node:fs/promises') = require('node:fs/promises');
const os: typeof import('node:os') = require('node:os');
const path: typeof import('node:path') = require('node:path');
const test: typeof import('node:test') = require('node:test');
const { Readable }: typeof import('node:stream') = require('node:stream');
const { findUpdate, downloadUpdate, createElectronFetch } = require('../updates/release.cts');

const github = 'https://github.com/LittleBuster/fcplcn-soft/releases';
const api = 'https://api.github.com/repos/LittleBuster/fcplcn-soft/releases';
const digest = (data: string | Buffer) =>
  `sha256:${createHash('sha256').update(data).digest('hex')}`;

/** @brief Create release metadata for a synthetic Home version. */
function release(version: string, overrides = {}) {
  const tag = `home-v${version}`;
  const names = [
    `FCPLCn-Home-${version}-mac-arm64.dmg`,
    `FCPLCn-Home-${version}-mac-x64.dmg`,
    `FCPLCn-Home-${version}-linux-x86_64.AppImage`,
    'FCPLCn-Home-Portable.exe',
    'SHA256SUMS',
  ];
  return {
    tag_name: tag,
    draft: false,
    prerelease: false,
    html_url: `${github}/tag/${tag}`,
    assets: names.map((name) => ({
      name,
      state: 'uploaded',
      size: 5,
      digest: digest('bytes'),
      browser_download_url: `${github}/download/${tag}/${name}`,
    })),
    ...overrides,
  };
}

/** @brief Wrap test release metadata in an HTTP response. */
function jsonResponse(releases: unknown) {
  return Response.json(releases);
}

test('finds the numerically newest stable home release across API pages', async () => {
  const requests: string[] = [];
  const firstPage: unknown[] = [
    release('99.0.0', { tag_name: 'flasher-v99.0.0' }),
    release('77.0.0', { tag_name: 'cloud-v77.0.0' }),
    release('50.0.0', { draft: true }),
    release('49.0.0', { prerelease: true }),
    release('48.0.0-beta'),
    release('1.2.9'),
    release('1.2.2'),
    release('00.9.9'),
    null,
  ];
  while (firstPage.length < 100) firstPage.push({ tag_name: 'unrelated' });
  const fetchImpl = async (
    url: string,
    options: import('../updates/release.cts').RequestOptions,
  ) => {
    requests.push(url);
    assert.equal(options.redirect, 'error');
    return jsonResponse(url.endsWith('page=1') ? firstPage : [release('1.2.10'), release('0.1.0')]);
  };
  const update = await findUpdate({
    currentVersion: '1.2.2',
    platform: 'linux',
    arch: 'x64',
    fetchImpl,
  });
  assert.equal(update.version, '1.2.10');
  assert.equal(update.tag, 'home-v1.2.10');
  assert.equal(update.asset.name, 'FCPLCn-Home-1.2.10-linux-x86_64.AppImage');
  assert.equal(update.checksums.name, 'SHA256SUMS');
  assert.deepEqual(requests, [`${api}?per_page=100&page=1`, `${api}?per_page=100&page=2`]);
});

test('uses the correct update asset for every supported platform and architecture', async () => {
  const fetchImpl = async () => jsonResponse([release('1.0.0')]);
  for (const [platform, arch, expected] of [
    ['darwin', 'arm64', 'FCPLCn-Home-1.0.0-mac-arm64.dmg'],
    ['darwin', 'x64', 'FCPLCn-Home-1.0.0-mac-x64.dmg'],
    ['linux', 'x64', 'FCPLCn-Home-1.0.0-linux-x86_64.AppImage'],
    ['win32', 'x64', 'FCPLCn-Home-Portable.exe'],
  ]) {
    const update = await findUpdate({ currentVersion: '0.9.9', platform, arch, fetchImpl });
    assert.equal(update.asset.name, expected);
  }
  assert.equal(
    await findUpdate({ currentVersion: '1.0.0', platform: 'linux', arch: 'x64', fetchImpl }),
    null,
  );
  assert.equal(
    await findUpdate({ currentVersion: '0.9.9', platform: 'linux', arch: 'arm64', fetchImpl }),
    null,
  );
  assert.equal(
    await findUpdate({ currentVersion: '0.9.9', platform: 'darwin', arch: 'ia32', fetchImpl }),
    null,
  );
  assert.equal(
    await findUpdate({
      currentVersion: '0.1.0',
      platform: 'linux',
      arch: 'x64',
      fetchImpl: async () => jsonResponse([release('0.9.9')]),
    }),
    null,
  );
  assert.equal(
    await findUpdate({ currentVersion: '1.0.1', platform: 'darwin', arch: 'arm64', fetchImpl }),
    null,
  );
  assert.equal(
    await findUpdate({ currentVersion: '0.9.9', platform: 'win32', arch: 'arm64', fetchImpl }),
    null,
  );
});

test('rejects invalid URLs, missing, duplicate or unverified assets in the newest release', async () => {
  const find = (record: WireObject) =>
    findUpdate({
      currentVersion: '0.1.0',
      platform: 'win32',
      arch: 'x64',
      fetchImpl: async () => jsonResponse([record, release('1.0.0')]),
    });
  await assert.rejects(
    find(release('2.0.0', { html_url: 'https://example.com/release' })),
    /Некорректная ссылка/,
  );
  for (const mutate of [
    (record: WireObject) => {
      record.assets = record.assets.filter(
        (asset: WireObject) => asset.name !== 'FCPLCn-Home-Portable.exe',
      );
    },
    (record: WireObject) => {
      record.assets.push({
        ...record.assets.find((asset: WireObject) => asset.name === 'SHA256SUMS'),
      });
    },
    (record: WireObject) => {
      record.assets.find((asset: WireObject) => asset.name === 'SHA256SUMS').state = 'starter';
    },
    (record: WireObject) => {
      record.assets.find((asset: WireObject) => asset.name === 'SHA256SUMS').digest = null;
    },
    (record: WireObject) => {
      record.assets.find((asset: WireObject) => asset.name === 'SHA256SUMS').size = 0;
    },
    (record: WireObject) => {
      record.assets.find((asset: WireObject) => asset.name === 'SHA256SUMS').browser_download_url =
        'http://github.com/LittleBuster/fcplcn-soft/releases/download/home-v2.0.0/SHA256SUMS';
    },
  ]) {
    const record = release('2.0.0');
    mutate(record);
    await assert.rejects(find(record), /выпуск|В выпуске/);
  }
});

/** @brief Prepare an isolated download and its expected checksums. */
async function downloadFixture(
  t: import('node:test').TestContext,
  {
    manifestText,
    manifestMetadata,
    assetMetadata,
    platform = 'win32',
  }: {
    manifestText?: string;
    manifestMetadata?: WireObject;
    assetMetadata?: WireObject;
    platform?: string;
  } = {},
) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'fcplcn-home-update-test-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const payload = Buffer.from('FCPLCn binary contents');
  const record = release('1.3.0');
  const name = platform === 'darwin' ? 'FCPLCn-Home-1.3.0-mac-x64.dmg' : 'FCPLCn-Home-Portable.exe';
  const asset = record.assets.find((entry) => entry.name === name);
  assert.ok(asset);
  Object.assign(asset, { size: payload.length, digest: digest(payload), ...assetMetadata });
  const manifest = Buffer.from(manifestText ?? `${asset.digest.slice(7)}  ${asset.name}\n`);
  Object.assign(
    record.assets.find((entry) => entry.name === 'SHA256SUMS')!,
    {
      size: manifest.length,
      digest: digest(manifest),
      ...manifestMetadata,
    },
  );
  const update = await findUpdate({
    currentVersion: '1.2.2',
    platform,
    arch: 'x64',
    fetchImpl: async () => jsonResponse([record]),
  });
  return { directory, payload, manifest, update };
}

test('Intel Mac downloads only its own DMG and checks its SHA-256', async (t) => {
  const { directory, payload, manifest, update } = await downloadFixture(t, { platform: 'darwin' });
  const file = await downloadUpdate(update, {
    directory,
    fetchImpl: async (url: string) => {
      if (url === update.checksums.url) return new Response(manifest);
      assert.equal(url, `${github}/download/home-v1.3.0/FCPLCn-Home-1.3.0-mac-x64.dmg`);
      return new Response(payload);
    },
  });
  assert.deepEqual(await fs.readFile(file), payload);
});

test('verifies checksums and streams an asset through allowed HTTPS redirects', async (t) => {
  const { directory, payload, manifest, update } = await downloadFixture(t);
  const progress: WireObject[] = [];
  const calls: string[] = [];
  const cdn = 'https://release-assets.githubusercontent.com/download?token=fixture';
  const fetchImpl = async (
    url: string,
    options: import('../updates/release.cts').RequestOptions,
  ) => {
    calls.push(url);
    assert.equal(options.redirect, 'manual');
    if (url === update.checksums.url) return new Response(manifest);
    if (url === update.asset.url) return Response.redirect(cdn, 302);
    assert.equal(url, cdn);
    return new Response(
      new ReadableStream({
        start(controller) {
          controller.enqueue(payload.subarray(0, 5));
          controller.enqueue(payload.subarray(5));
          controller.close();
        },
      }),
    );
  };
  const filename = await downloadUpdate(update, {
    directory,
    onProgress: (event: WireObject) => progress.push(event),
    fetchImpl,
  });
  assert.equal(path.basename(filename), update.asset.name);
  assert.equal(path.dirname(path.dirname(filename)), directory);
  assert.deepEqual(await fs.readFile(filename), payload);
  assert.deepEqual(progress[0], { phase: 'download', received: 0, total: payload.length });
  assert.deepEqual(progress.at(-1), {
    phase: 'verify',
    received: payload.length,
    total: payload.length,
  });
  assert.ok(progress.some(({ received }) => received > 0 && received < payload.length));
  assert.deepEqual(calls, [update.checksums.url, update.asset.url, cdn]);
});

test('rejects tampered checksum manifests, missing or duplicate entries before downloading an asset', async (t) => {
  const correct = digest('FCPLCn binary contents').slice(7);
  for (const settings of [
    { manifestMetadata: { digest: digest('other manifest') } },
    { manifestText: `${digest('wrong').slice(7)}  FCPLCn-Home-Portable.exe\n` },
    { manifestText: `${correct}  other.exe\n` },
    {
      manifestText: `${correct}  FCPLCn-Home-Portable.exe\n${correct}  FCPLCn-Home-Portable.exe\n`,
    },
  ]) {
    const { directory, manifest, update } = await downloadFixture(t, settings);
    const requests: string[] = [];
    await assert.rejects(
      downloadUpdate(update, {
        directory,
        fetchImpl: async (url: string) => {
          requests.push(url);
          return new Response(manifest);
        },
      }),
      /SHA256SUMS|SHA-256/,
    );
    assert.deepEqual(requests, [update.checksums.url]);
    assert.deepEqual(await fs.readdir(directory), []);
  }
});

test('removes partial files for wrong binary digest, truncated, oversized and cancelled transfers', async (t) => {
  for (const mode of ['digest', 'truncated', 'oversized', 'cancelled']) {
    const { directory, payload, manifest, update } = await downloadFixture(t);
    const controller = new AbortController();
    const fetchImpl = async (url: string) => {
      if (url === update.checksums.url) return new Response(manifest);
      if (mode === 'digest') return new Response(Buffer.alloc(payload.length, 0x41));
      if (mode === 'truncated') return new Response(payload.subarray(0, -1));
      if (mode === 'oversized') return new Response(Buffer.concat([payload, Buffer.from('x')]));
      return new Response(
        new ReadableStream({
          start(stream) {
            stream.enqueue(payload.subarray(0, 2));
          },
        }),
      );
    };
    await assert.rejects(
      downloadUpdate(update, {
        directory,
        signal: controller.signal,
        fetchImpl,
        onProgress: ({ received }: { received: number }) => {
          if (mode === 'cancelled' && received) controller.abort();
        },
      }),
    );
    assert.deepEqual(await fs.readdir(directory), [], mode);
  }
});

test('rejects untrusted redirect destinations and altered download metadata', async (t) => {
  const { directory, manifest, update } = await downloadFixture(t);
  const calls: string[] = [];
  const fetchImpl = async (url: string) => {
    calls.push(url);
    if (url === update.checksums.url) return new Response(manifest);
    return Response.redirect(
      'https://release-assets.githubusercontent.com.example.org/download',
      302,
    );
  };
  await assert.rejects(downloadUpdate(update, { directory, fetchImpl }), /недоверенный адрес/);
  assert.deepEqual(calls, [update.checksums.url, update.asset.url]);
  assert.deepEqual(await fs.readdir(directory), []);
  await assert.rejects(
    downloadUpdate(
      { ...update, asset: { ...update.asset, url: 'https://example.com/file.exe' } },
      { directory, fetchImpl },
    ),
    /Некорректная ссылка/,
  );
  assert.deepEqual(calls, [update.checksums.url, update.asset.url]);
});

test('Electron request adapter survives the writable close event and preserves manual redirects without credentials', async () => {
  const requests: WireObject[] = [];
  const target = 'https://release-assets.githubusercontent.com/download';
  const fetchImpl = createElectronFetch({
    request(options: WireObject) {
      requests.push(options);
      const request = new EventEmitter() as import('node:events').EventEmitter & {
        end(): void;
        abort(): void;
        followRedirect?(): void;
      };
      request.end = () => {
        request.emit('finish');
        // Electron 45 closes the outgoing Writable before the HTTP response.
        request.emit('close');
        queueMicrotask(() => {
          if (options.url === target) {
            const message = Readable.from([
              Buffer.from('payload'),
            ]) as import('node:stream').Readable & {
              statusCode: number;
              headers: Record<string, string[]>;
            };
            message.statusCode = 200;
            message.headers = { 'content-type': ['application/octet-stream'] };
            request.emit('response', message);
          } else {
            request.emit('redirect', 302, 'GET', target, {});
            request.emit('error', new Error('Redirect was cancelled'));
          }
        });
      };
      request.abort = () => request.emit('abort');
      request.followRedirect = () => {
        throw new Error('Must never follow automatically');
      };
      return request;
    },
  });
  const redirect = await fetchImpl('https://github.com/download', { redirect: 'manual' });
  assert.equal(redirect.status, 302);
  assert.equal(redirect.headers.get('location'), target);
  const response = await fetchImpl(target, { redirect: 'manual' });
  assert.equal(await response.text(), 'payload');
  await assert.rejects(
    fetchImpl('https://github.com/download', { redirect: 'error' }),
    /перенаправление/,
  );
  for (const request of requests) {
    assert.equal(request.redirect, 'manual');
    assert.equal(request.credentials, 'omit');
    assert.equal(request.useSessionCookies, false);
  }
});

test('Electron request adapter aborts a pending network response after writable close', async () => {
  const controller = new AbortController();
  let aborted = false;
  const fetchImpl = createElectronFetch({
    request() {
      const request = new EventEmitter() as import('node:events').EventEmitter & {
        end(): void;
        abort(): void;
        followRedirect?(): void;
      };
      request.end = () => request.emit('close');
      request.abort = () => {
        aborted = true;
        request.emit('abort');
      };
      return request;
    },
  });
  const pending = fetchImpl('https://github.com/download', { signal: controller.signal });
  controller.abort();
  await assert.rejects(pending, { name: 'AbortError' });
  assert.equal(aborted, true);
});
