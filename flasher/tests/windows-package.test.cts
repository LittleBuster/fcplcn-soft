/**
 * @file windows-package.test.cts
 * @brief Tests for Windows NSIS discovery and toolchain overrides.
 */
'use strict';
export type {};

const assert: typeof import('node:assert/strict') = require('node:assert/strict');
const fs: typeof import('node:fs/promises') = require('node:fs/promises');
const os: typeof import('node:os') = require('node:os');
const path: typeof import('node:path') = require('node:path');
const test: typeof import('node:test') = require('node:test');
const {
  nativeNsisDirectory,
}: import('../scripts/build-windows.cts').WindowsBuild = require('../scripts/build-windows.cts');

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
  assert.ok(directory);
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  assert.notEqual(directory, bundle);
  assert.equal(await fs.readFile(path.join(directory, 'Bin', 'makensis.exe'), 'utf8'), 'compiler');
  assert.equal(await fs.readFile(path.join(directory, 'elevate.exe'), 'utf8'), 'elevate');
  await assert.rejects(fs.access(path.join(bundle, 'windows', 'elevate.exe')), { code: 'ENOENT' });
});

test('cross packaging and explicit NSIS overrides keep their existing toolchain', async () => {
  const resolveToolset = () => {
    throw new Error('unexpected toolset resolution');
  };
  assert.equal(
    await nativeNsisDirectory({ platform: 'darwin', environment: {}, resolveToolset }),
    null,
  );
  assert.equal(
    await nativeNsisDirectory({
      platform: 'win32',
      environment: { ELECTRON_BUILDER_NSIS_DIR: 'C:\\custom-nsis' },
      resolveToolset,
    }),
    null,
  );
  assert.equal(
    await nativeNsisDirectory({
      platform: 'win32',
      environment: {},
      resolveToolset: async () => ({ path: 'C:\\nsis\\Bin\\makensis.exe' }),
    }),
    null,
  );
});
