/**
 * @file verify-windows-package.cts
 * @brief Inspect the packed Windows application for runtime assets and native serial bindings.
 */
'use strict';
export type {};

const assert: typeof import('node:assert/strict') = require('node:assert/strict');
const fs: typeof import('node:fs/promises') = require('node:fs/promises');
const path: typeof import('node:path') = require('node:path');
const asar: typeof import('@electron/asar') = require('@electron/asar');

module.exports = async ({ appOutDir }: { appOutDir: string }) => {
  const archive = path.join(appOutDir, 'resources', 'app.asar');
  const files = asar
    .listPackage(archive, { isPack: false })
    .map((file) => file.replace(/\\/g, '/').replace(/^\//, ''));
  assert.deepEqual(
    [...new Set(files.map((file) => file.split('/')[0]))].sort(),
    ['.build', 'node_modules', 'package.json', 'renderer', 'src'],
    'Unexpected files in Windows application archive',
  );
  for (const script of [
    '.build/src/main.cjs',
    '.build/src/preload.cjs',
    '.build/renderer/app.js',
    '.build/renderer/terminal.js',
  ]) {
    assert.ok(files.includes(script), 'Missing compiled file: ' + script);
  }
  const nativeModules = files.filter((file) => file.endsWith('.node'));
  const serialBindings = nativeModules.filter((file) =>
    file.includes('/@serialport/bindings-cpp/'),
  );
  assert.deepEqual(
    serialBindings,
    ['node_modules/@serialport/bindings-cpp/prebuilds/win32-x64/@serialport+bindings-cpp.node'],
    'Windows package must use only the x64 serialport prebuild',
  );

  for (const file of nativeModules) {
    const binary = await fs.readFile(path.join(archive + '.unpacked', file));
    assert.ok(
      binary.length >= 64 && binary.toString('ascii', 0, 2) === 'MZ',
      `${file}: invalid PE image`,
    );
    const header = binary.readUInt32LE(60);
    assert.ok(
      header + 6 <= binary.length && binary.toString('ascii', header, header + 4) === 'PE\0\0',
      `${file}: invalid PE header`,
    );
    assert.equal(binary.readUInt16LE(header + 4), 0x8664, `${file}: expected x86-64 native module`);
  }
  console.log(`Verified ${nativeModules.length} Windows x64 native module(s)`);
};
