'use strict';

const { spawnSync } = require('node:child_process');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { getMakeNsisPath } = require('app-builder-lib/out/toolsets/windows');
const { build } = require('../package.json');

async function nativeNsisDirectory({
  platform = process.platform,
  environment = process.env,
  resolveToolset = getMakeNsisPath,
} = {}) {
  if (platform !== 'win32' || environment.ELECTRON_BUILDER_NSIS_DIR?.trim()) return null;

  const { path: compiler } = await resolveToolset(build.toolsets.nsis);
  if (!compiler.toLowerCase().endsWith('.cmd')) return null;

  // electron-builder 26 passes quoted NSIS arguments through makensis.cmd on Windows.
  // The batch-file wrapper changes their quoting. Use the same verified bundle's
  // native compiler directly, without modifying the shared toolset cache (#10676).
  const bundle = path.dirname(compiler);
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'fcplcn-nsis-'));
  try {
    await fs.cp(path.join(bundle, 'windows'), directory, { recursive: true });
    await fs.copyFile(path.join(bundle, 'elevate.exe'), path.join(directory, 'elevate.exe'));
    await fs.access(path.join(directory, 'Bin', 'makensis.exe'));
    return directory;
  } catch (error) {
    await fs.rm(directory, { recursive: true, force: true, maxRetries: 3 });
    throw error;
  }
}

async function main() {
  const directory = await nativeNsisDirectory();
  try {
    const env = { ...process.env };
    if (directory) {
      env.ELECTRON_BUILDER_NSIS_DIR = directory;
      console.log('FCPLCn: using the native Windows NSIS compiler.');
    }
    const result = spawnSync(process.execPath, [
      require.resolve('electron-builder/out/cli/cli.js'),
      '--win', 'portable', '--x64', '--publish', 'never',
      '--config.npmRebuild=false', '--config.afterPack=./scripts/verify-windows-package.cjs',
      ...process.argv.slice(2),
    ], { env, stdio: 'inherit' });
    if (result.error) throw result.error;
    return result.status ?? 1;
  } finally {
    if (directory) await fs.rm(directory, { recursive: true, force: true, maxRetries: 3 });
  }
}

if (require.main === module) {
  main().then((code) => { process.exitCode = code; }, (error) => {
    console.error(error);
    process.exitCode = 1;
  });
}

module.exports = { nativeNsisDirectory };
