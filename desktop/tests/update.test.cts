/**
 * @file update.test.cts
 * @brief Home update lifecycle tests.
 */
'use strict';
import type { WireObject } from '../model.js';

const assert: typeof import('node:assert/strict') = require('node:assert/strict');
const { createHash }: typeof import('node:crypto') = require('node:crypto');
const fs: typeof import('node:fs/promises') = require('node:fs/promises');
const os: typeof import('node:os') = require('node:os');
const path: typeof import('node:path') = require('node:path');
const test: typeof import('node:test') = require('node:test');
const { createHomeUpdater } = require('../updates/index.cts');
const { assetName } = require('../updates/release.cts');

const name = assetName('1.0.1', process.platform, process.arch);
const native = { skip: !name && 'No native Home release for this CPU.' };
const version = '1.0.1';
const release = 'https://github.com/LittleBuster/fcplcn-soft/releases';
const digest = (data: string | Buffer) => createHash('sha256').update(data).digest('hex');
const bytes = Buffer.from('application');
const checksum = Buffer.from(digest(bytes) + '  ' + name + '\n');

/** @brief Simulate update discovery and native installation callbacks. */
async function simulation(t: import('node:test').TestContext) {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'fcplcn-home-test-'));
  t.after(() => fs.rm(temp, { recursive: true, force: true, maxRetries: 3 }));
  const requests: string[] = [];
  const progress: string[] = [];
  const app = {
    isPackaged: true,
    quitCount: 0,
    getVersion: () => '1.0.0',
    getPath: (key: string) => {
      assert.equal(key, 'temp');
      return temp;
    },
    quit() {
      this.quitCount++;
    },
  };
  const assets = [
    [name, bytes],
    ['SHA256SUMS', checksum],
  ].map(([filename, data]) => ({
    name: filename,
    size: data.length,
    digest: 'sha256:' + digest(data),
    state: 'uploaded',
    browser_download_url: release + '/download/home-v1.0.1/' + filename,
  }));
  const fetchImpl = async (url: string) => {
    requests.push(url);
    if (url.startsWith('https://api.github.com/'))
      return Response.json([
        {
          tag_name: 'home-v1.0.1',
          draft: false,
          prerelease: false,
          html_url: release + '/tag/home-v1.0.1',
          assets,
        },
      ]);
    if (url === assets[0].browser_download_url) return new Response(bytes);
    if (url === assets[1].browser_download_url) return new Response(checksum);
    throw new Error('Unexpected URL');
  };
  const create = (overrides?: WireObject) =>
    createHomeUpdater({
      app,
      fetchImpl,
      environment: {},
      onProgress: (event: WireObject) => progress.push(event.phase),
      prepare: () => {
        throw new Error('Unexpected installation');
      },
      ...overrides,
    });
  return { temp, requests, progress, app, create, fetchImpl };
}

test('development mode does not contact GitHub or allow installation', async (t) => {
  const { create, app, requests } = await simulation(t);
  app.isPackaged = false;
  const updater = create();
  assert.deepEqual(await updater.check(), {
    currentVersion: '1.0.0',
    supported: false,
    available: false,
  });
  assert.equal((await updater.start()).ok, false);
  assert.deepEqual(requests, []);
});

test(
  'one shared check, explicit consent to offered version and successful handoff',
  native,
  async (t) => {
    const { create, app, requests, progress } = await simulation(t);
    let launched = false;
    const updater = create({
      prepare: async (input: WireObject) => {
        assert.equal(input.version, version);
        assert.deepEqual(await fs.readFile(input.file), bytes);
        return {
          async launch() {
            launched = true;
          },
          async cleanup() {
            assert.fail('Installer owns the workspace');
          },
        };
      },
    });
    assert.equal((await updater.start()).ok, false);
    const responses = await Promise.all([updater.check(), updater.check()]);
    assert.deepEqual(responses[0], responses[1]);
    assert.deepEqual(responses[0], {
      currentVersion: '1.0.0',
      supported: true,
      available: true,
      version,
      size: bytes.length,
      releaseUrl: release + '/tag/home-v1.0.1',
    });
    assert.equal((await updater.start('2.0.0')).ok, false);
    assert.equal(requests.length, 1);
    assert.equal(launched, false);
    const operation = updater.start(version);
    assert.equal(updater.busy, true);
    assert.equal((await updater.start(version)).ok, false);
    assert.equal((await updater.check()).available, false);
    assert.deepEqual(await operation, { ok: true });
    assert.equal(launched, true);
    assert.equal(updater.quitting, true);
    assert.equal(app.quitCount, 1);
    assert.deepEqual([...new Set(progress)], ['download', 'verify', 'install']);
  },
);

test(
  'network failure invalidates a stale offer and cancellation removes all partial files',
  native,
  async (t) => {
    const { create, app, temp, fetchImpl } = await simulation(t);
    let offline = false;
    const updater = create({
      fetchImpl: async (url: string) => {
        if (offline) throw new Error('offline');
        return fetchImpl(url);
      },
    });
    assert.equal((await updater.check()).available, true);
    offline = true;
    assert.match((await updater.check()).error, /offline/);
    assert.equal((await updater.start()).ok, false);
    offline = false;
    assert.equal((await updater.check()).available, true);
    const attempt = updater.start(version);
    await updater.cancel();
    assert.equal((await attempt).cancelled, true);
    assert.equal(updater.busy, false);
    assert.equal(app.quitCount, 0);
    assert.deepEqual(await fs.readdir(temp), []);
  },
);

test(
  'on a helper launch error staging and downloads are cleaned up without quitting',
  native,
  async (t) => {
    const { create, app, temp } = await simulation(t);
    let cleaned = false;
    const updater = create({
      prepare: async () => ({
        async launch() {
          throw new Error('Fixture launch failure');
        },
        async cleanup() {
          cleaned = true;
        },
      }),
    });
    await updater.check();
    assert.deepEqual(await updater.start(version), { ok: false, error: 'Fixture launch failure' });
    assert.equal(cleaned, true);
    assert.equal(app.quitCount, 0);
    assert.deepEqual(await fs.readdir(temp), []);
  },
);

test('startup confirmation is issued once, only for the expected version in a private helper directory', async (t) => {
  const { create, app, temp, requests } = await simulation(t);
  const workspace = await fs.mkdtemp(path.join(temp, 'fcplcn-home-update-'));
  const ready = path.join(workspace, 'relaunch-ready');
  const env = () => ({
    FCPLCN_HOME_UPDATE_RELAUNCH_READY: ready,
    FCPLCN_HOME_UPDATE_VERSION: app.getVersion(),
  });
  await create({ environment: env() }).ready();
  await assert.rejects(fs.stat(ready), { code: 'ENOENT' });
  await fs.writeFile(path.join(workspace, 'helper-ready'), '');
  await create({ environment: { ...env(), FCPLCN_HOME_UPDATE_VERSION: '2.0.0' } }).ready();
  await assert.rejects(fs.stat(ready), { code: 'ENOENT' });
  assert.equal(app.quitCount, 1);
  const environment = env();
  const updater = create({ environment });
  assert.deepEqual(environment, {});
  await Promise.all([updater.ready(), updater.ready()]);
  assert.equal(await fs.readFile(ready, 'utf8'), app.getVersion() + '\n');
  const rollback = create({ environment: { FCPLCN_HOME_UPDATE_ERROR: 'rollback' } });
  const result = await rollback.check();
  assert.equal(result.installError, 'rollback');
  assert.equal(result.available, false);
  assert.deepEqual(requests, []);
  assert.equal((await rollback.check()).installError, undefined);
});
