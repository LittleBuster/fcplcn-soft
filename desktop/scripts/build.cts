/**
 * @file build.cts
 * @brief Packaging and ASAR verification for Home.
 */
'use strict';

const assert: typeof import('node:assert/strict') = require('node:assert/strict');
const fs: typeof import('node:fs/promises') = require('node:fs/promises');
const path: typeof import('node:path') = require('node:path');
const { build, Platform, Arch }: typeof import('electron-builder') = require('electron-builder');
const { extractFile, listPackage }: typeof import('@electron/asar') = require('@electron/asar');
const { assetName } = require('../updates/release.cts');
const { checkMacExecutable } = require('../updates/install.cts');
const renderIcon = require('./icon.cts');
const buildTiles = require('./tiles.cts');
const product = require('../../config/product.json');
const illustrations = require('../../cloud/shared/home-illustrations.json');
const metadata = require('../package.json');

const root = path.resolve(__dirname, '..');
const name = product.name + ' Home';
const icon = 'assets/icon.png';
const entryFiles = [
  'generated/main.cjs',
  'generated/preload.cjs',
  'generated/hls.js.LICENSE',
  'assets/icon.svg',
  icon,
];
const nsis = '1.2.1';

/** @brief Detect fixtures and previews excluded from release archives. */
function developmentFile(file: string) {
  return /(^|[\\/])(demo|tests?|fixtures?|preview)([.\\/]|$)|\.(test|spec)\./i.test(file);
}

/** @brief Inspect the packaged executable and compare ASAR entries with build outputs. */
async function verify({ appOutDir, packager, arch }: import('electron-builder').AfterPackContext) {
  const resources = packager.getResourcesDir(appOutDir);
  if (packager.platform === Platform.MAC) {
    const executable = path.join(resources, '..', 'MacOS', name);
    await checkMacExecutable(executable, Arch[arch]);
  }
  const bundle = path.join(resources, 'app.asar');
  assert.equal(
    JSON.parse(extractFile(bundle, 'package.json').toString('utf8')).version,
    metadata.version,
  );
  assert.ok(
    !listPackage(bundle, { isPack: false }).some(
      (file) => developmentFile(file) || /\.[cm]?tsx?$/.test(file),
    ),
    'Development files found in release',
  );
  assert.deepEqual(JSON.parse(extractFile(bundle, 'product.json').toString('utf8')), product);
  assert.deepEqual(
    JSON.parse(extractFile(bundle, 'home-illustrations.json').toString('utf8')),
    illustrations,
  );
  const renderer = (await fs.readdir(path.join(root, 'renderer'), { recursive: true })).filter(
    (file) => !developmentFile(file) && !file.endsWith('.mts') && !file.endsWith('.ts'),
  );
  const updates = (await fs.readdir(path.join(root, 'updates'))).filter(
    (file) =>
      /\.(sh|ps1)$/.test(file) &&
      !developmentFile(file) &&
      !file.endsWith('.mts') &&
      !file.endsWith('.ts'),
  );
  assert.ok(updates.includes('install.sh') && updates.includes('install.ps1'));
  assert.ok(renderer.includes(path.join('generated', 'app.mjs')));
  assert.ok(renderer.includes(path.join('generated', 'monitor.mjs')));
  assert.ok(renderer.includes('index.html'));
  for (const page of ['tiles', 'cameras', 'admin', 'panels', 'panels-plc']) {
    assert.ok(renderer.includes(path.join('generated', page + '.js')));
    assert.ok(renderer.includes(path.join('generated', page + '.css')));
  }
  for (const id of Object.keys(illustrations)) {
    const file = id === 'house' ? 'house.svg' : path.join('buildings', id + '.svg');
    assert.ok(renderer.includes(file), 'Missing home illustration: ' + file);
  }
  for (const file of [
    ...entryFiles,
    ...updates.map((name) => path.join('updates', name)),
    ...renderer.map((name) => path.join('renderer', name)),
  ]) {
    const source = path.join(root, file);
    if ((await fs.stat(source)).isFile()) {
      assert.ok(
        extractFile(bundle, file).equals(await fs.readFile(source)),
        'File differs: ' + file,
      );
    }
  }
}

// On native Windows the NSIS .cmd wrapper can change the quoting of build arguments.
// Use the verified compiler from the same toolset, as in FCPLCn Flasher.
/** @brief Prepare the native Windows packaging toolchain. */
async function nativeNsis() {
  if (process.platform !== 'win32' || process.env.ELECTRON_BUILDER_NSIS_DIR) return;
  const { getMakeNsisPath } = require('app-builder-lib/out/toolsets/windows');
  const compiler = (await getMakeNsisPath(nsis)).path;
  if (!compiler.endsWith('.cmd')) return;
  const bundle = path.dirname(compiler);
  const target = await fs.mkdtemp(path.join(root, 'dist', 'nsis-'));
  try {
    await fs.cp(path.join(bundle, 'windows'), target, { recursive: true });
    await fs.copyFile(path.join(bundle, 'elevate.exe'), path.join(target, 'elevate.exe'));
    await fs.access(path.join(target, 'Bin', 'makensis.exe'));
    process.env.ELECTRON_BUILDER_NSIS_DIR = target;
    return target;
  } catch (error) {
    await fs.rm(target, { recursive: true, force: true });
    throw error;
  }
}

/** @brief Build and verify the requested native Home package. */
async function main(target: string, ...flags: string[]) {
  const macArch = flags.length ? flags[0].replace(/^--/, '') : process.arch;
  if (
    flags.length > 1 ||
    (flags.length && target !== 'mac') ||
    (target === 'mac' && !['arm64', 'x64'].includes(macArch))
  ) {
    throw new Error('Choose mac [--arm64|--x64], win or linux');
  }
  const platforms = {
    mac: Platform.MAC.createTarget('dmg', Arch[macArch as 'arm64' | 'x64']),
    linux: Platform.LINUX.createTarget('AppImage', Arch.x64),
    win: Platform.WINDOWS.createTarget('portable', Arch.x64),
  };
  if (!Object.hasOwn(platforms, target)) throw new Error('Choose mac, win or linux');
  assert.equal(metadata.productName, name);
  assert.equal(metadata.name, product.id + '-home');
  await buildTiles();
  await fs.copyFile(
    path.join(root, 'node_modules/hls.js/LICENSE'),
    path.join(root, 'generated/hls.js.LICENSE'),
  );
  await renderIcon();
  await fs.mkdir(path.join(root, 'dist'), { recursive: true });
  const temp = target === 'win' ? await nativeNsis() : undefined;
  try {
    await build({
      projectDir: root,
      targets: platforms[target as keyof typeof platforms],
      publish: 'never',
      config: {
        appId: 'net.' + product.id + '.home',
        productName: name,
        directories: { output: 'dist' },
        toolsets: { appimage: '1.0.3', nsis },
        asar: true,
        npmRebuild: false,
        files: [
          ...entryFiles,
          'updates/*.{ps1,sh}',
          'renderer/**/*',
          '!renderer/*.{ts,mts}',
          '!renderer/generated/demo.mjs',
          { from: '../config', to: '.', filter: ['product.json'] },
          { from: '../cloud/shared', to: '.', filter: ['home-illustrations.json'] },
        ],
        afterPack: verify,
        ...(target === 'mac' && { dmg: require('../../tools/release/dmg/config.cts')(root, name) }),
        mac: {
          extendInfo: {
            NSLocalNetworkUsageDescription:
              name + ' ищет хабы в вашей локальной сети для прямого подключения.',
          },
          icon,
          category: 'public.app-category.utilities',
          identity: '-',
          notarize: false,
          hardenedRuntime: false,
          artifactName: assetName(metadata.version, 'darwin', macArch),
        },
        linux: {
          icon,
          category: 'Utility',
          syncDesktopName: true,
          artifactName: assetName(metadata.version, 'linux', 'x64'),
        },
        win: {
          icon,
          signExecutable: false,
          artifactName: assetName(metadata.version, 'win32', 'x64'),
        },
        portable: { requestExecutionLevel: 'user' },
      },
    });
  } finally {
    if (temp) await fs.rm(temp, { recursive: true, force: true, maxRetries: 3 });
  }
}

/** @brief Build and verify the requested native Home package. */
main(process.argv[2], ...process.argv.slice(3)).catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
