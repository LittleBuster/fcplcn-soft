/**
 * @file project.test.cts
 * @brief Tests for bundled firmware project extraction and user-local reuse.
 */
'use strict';
export type {};

const test: typeof import('node:test') = require('node:test');
const assert: typeof import('node:assert/strict') = require('node:assert/strict');
const fs: typeof import('node:fs/promises') = require('node:fs/promises');
const path: typeof import('node:path') = require('node:path');
const os: typeof import('node:os') = require('node:os');
const {
  checkProject,
  bundledProject,
}: typeof import('../src/project.cjs') = require('../.build/src/project.cjs');

test('packaged project is materialized in a writable versioned directory and reused', async (t) => {
  const base = process.platform === 'win32' ? process.env.RUNNER_TEMP || os.tmpdir() : os.tmpdir();
  const temporary = await fs.mkdtemp(path.join(base, 'fcplcn-source-'));
  t.after(() => fs.rm(temporary, { recursive: true, force: true }));
  const project = path.join(temporary, 'resources', 'project');
  for (const relative of [
    'config/product.json',
    'config/firmware-profiles.json',
    'firmware/CMakeLists.txt',
    'deploy/python/firmware.py',
    'tools/firmware/build-base',
    'install.sh',
    'source-id.txt',
  ]) {
    const file = path.join(project, relative);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, relative === 'source-id.txt' ? 'a'.repeat(64) : 'fixture', {
      mode: 0o755,
    });
  }
  const source = await bundledProject(path.dirname(project), path.join(temporary, 'workspace'));
  assert.equal(await checkProject(source), source);
  // Windows has no equivalent of the POSIX executable permission bit.
  if (process.platform !== 'win32')
    assert.ok((await fs.stat(path.join(source, 'install.sh'))).mode & 0o100);
  const localSettings = path.join(source, 'firmware', 'sdkconfig');
  await fs.writeFile(localSettings, 'local configuration');
  assert.equal(
    await bundledProject(path.dirname(project), path.join(temporary, 'workspace')),
    source,
  );
  assert.equal(await fs.readFile(localSettings, 'utf8'), 'local configuration');
});
