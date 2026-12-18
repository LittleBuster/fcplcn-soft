'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { nativeNsisDirectory } = require('../scripts/build-windows.cjs');

test('Windows packaging uses the verified bundle compiler without its batch wrapper', async (t) => {
  const bundle = await fs.mkdtemp(path.join(os.tmpdir(), 'fcplcn-nsis-test-'));
  t.after(() => fs.rm(bundle, { recursive: true, force: true }));
  await fs.mkdir(path.join(bundle, 'windows', 'Bin'), { recursive: true });
  await fs.writeFile(path.join(bundle, 'windows', 'Bin', 'makensis.exe'), 'compiler');
  await fs.writeFile(path.join(bundle, 'elevate.exe'), 'elevate');

  const directory = await nativeNsisDirectory({
    platform: 'win32',
    environment: {},
    resolveToolset: async (version) => {
      assert.equal(version, '1.2.1');
      return { path: path.join(bundle, 'makensis.cmd') };
    },
  });
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  assert.notEqual(directory, bundle);
  assert.equal(await fs.readFile(path.join(directory, 'Bin', 'makensis.exe'), 'utf8'), 'compiler');
  assert.equal(await fs.readFile(path.join(directory, 'elevate.exe'), 'utf8'), 'elevate');
  await assert.rejects(fs.access(path.join(bundle, 'windows', 'elevate.exe')), { code: 'ENOENT' });
});

test('cross packaging and explicit NSIS overrides keep their existing toolchain', async () => {
  const resolveToolset = () => { throw new Error('unexpected toolset resolution'); };
  assert.equal(await nativeNsisDirectory({ platform: 'darwin', environment: {}, resolveToolset }), null);
  assert.equal(await nativeNsisDirectory({
    platform: 'win32',
    environment: { ELECTRON_BUILDER_NSIS_DIR: 'C:\\custom-nsis' },
    resolveToolset,
  }), null);
  assert.equal(await nativeNsisDirectory({
    platform: 'win32',
    environment: {},
    resolveToolset: async () => ({ path: 'C:\\nsis\\Bin\\makensis.exe' }),
  }), null);
});
