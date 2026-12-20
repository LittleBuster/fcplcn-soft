'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { build, Platform, Arch } = require('electron-builder');
const { extractFile, listPackage } = require('@electron/asar');
const { assetName } = require('../updates/release.cjs');
const { checkMacExecutable } = require('../updates/install.cjs');
const renderIcon = require('./icon.cjs');
const buildTiles = require('./tiles.cjs');
const product = require('../../config/product.json');
const illustrations = require('../../cloud/shared/home-illustrations.json');
const metadata = require('../package.json');

const root = path.resolve(__dirname, '..');
const name = product.name + ' Home';
const icon = 'assets/icon.png';
const entryFiles = [
  'main.cjs',
  'shell.cjs',
  'reports.cjs',
  'windows.cjs',
  'notification-client.cjs',
  'local-hub.cjs',
  'preload.cjs',
  'cloud.cjs',
  'portal-client.cjs',
  'generated/cloud.cjs',
  'login.cjs',
  'camera-client.cjs',
  'camera-media.cjs',
  'generated/cameras.cjs',
  'generated/hls.js.LICENSE',
  'assets/icon.svg',
  icon,
];
const nsis = '1.2.1';

function developmentFile(file) {
  return /(^|[\\/])(demo|tests?|fixtures?|preview)([.\\/]|$)|\.(test|spec)\./i.test(file);
}

async function verify({ appOutDir, packager, arch }) {
  const resources = packager.getResourcesDir(appOutDir);
  if (packager.platform === Platform.MAC) {
    const executable = path.join(resources, '..', 'MacOS', name);
    await checkMacExecutable(executable, Arch[arch]);
  }
  const bundle = path.join(resources, 'app.asar');
  assert.equal(JSON.parse(extractFile(bundle, 'package.json')).version, metadata.version);
  assert.ok(!listPackage(bundle).some(developmentFile), 'Development files found in release');
  assert.deepEqual(JSON.parse(extractFile(bundle, 'product.json')), product);
  assert.deepEqual(JSON.parse(extractFile(bundle, 'home-illustrations.json')), illustrations);
  const renderer = (await fs.readdir(path.join(root, 'renderer'), { recursive: true })).filter(
    (file) => !developmentFile(file),
  );
  const updates = (await fs.readdir(path.join(root, 'updates'))).filter(
    (file) => /\.(cjs|sh|ps1)$/.test(file) && !developmentFile(file),
  );
  assert.ok(
    updates.some((file) => file.endsWith('.cjs')),
    'Missing update service',
  );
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

async function main(target, ...flags) {
  const macArch = flags.length ? flags[0].replace(/^--/, '') : process.arch;
  if (
    flags.length > 1 ||
    (flags.length && target !== 'mac') ||
    (target === 'mac' && !['arm64', 'x64'].includes(macArch))
  ) {
    throw new Error('Choose mac [--arm64|--x64], win or linux');
  }
  const platforms = {
    mac: Platform.MAC.createTarget('zip', Arch[macArch]),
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
      targets: platforms[target],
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
          'updates/*.{cjs,ps1,sh}',
          'renderer/**/*',
          '!renderer/demo.js',
          { from: '../config', to: '.', filter: ['product.json'] },
          { from: '../cloud/shared', to: '.', filter: ['home-illustrations.json'] },
        ],
        afterPack: verify,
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

main(...process.argv.slice(2)).catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
