/**
 * @file release.cts
 * @brief Home versioning, package verification and publication.
 */
'use strict';

const assert: typeof import('node:assert/strict') = require('node:assert/strict');
const fs: typeof import('node:fs') = require('node:fs');
const path: typeof import('node:path') = require('node:path');
const {
  releaseChannel,
  manifest: makeManifest,
  parts,
  compare,
  verifyUpload,
  run,
} = require('../../tools/release/github.cts');
const { assetName, packageNames } = require('../updates/release.cts');
const { product } = require('../updates/identity.cts');
const metadata = require('../package.json');
const lock = require('../package-lock.json');

const root = path.resolve(__dirname, '..');
const { tag, plan, prepare, publish, waitForDraft } = releaseChannel(
  'home',
  metadata.version,
  product,
);

/** @brief Set the release version in package metadata and the lock file. */
function stamp(version: string) {
  parts(version);
  assert.ok(compare(version, metadata.version) >= 0);
  metadata.version = lock.version = lock.packages[''].version = version;
  for (const [file, value] of [
    ['package.json', metadata],
    ['package-lock.json', lock],
  ]) {
    fs.writeFileSync(path.join(root, file), JSON.stringify(value, null, 2) + '\n');
  }
}

/** @brief List the native installer filenames for a release. */
function packages(version: string) {
  parts(version);
  return packageNames(version);
}

/** @brief Calculate checksums for all expected Home packages. */
function manifest(directory: string, version: string) {
  return makeManifest(directory, packages(version));
}

/** @brief Check paths affecting Home since the last published release. */
function packageChanged(previous: string) {
  // Compare to the last release, not just HEAD^, so a failed run or a batch
  // of commits cannot hide an application change.
  return Boolean(
    run(
      'git',
      'diff',
      '--name-only',
      tag(previous),
      'HEAD',
      '--',
      'desktop',
      ':(exclude)desktop/scripts/release.cts',
      ':(exclude)desktop/tests',
      ':(exclude,glob)desktop/**/*.md',
      'config/product.json',
      'tools/release/dmg',
      'cloud/web/src',
      'cloud/shared',
      'cloud/tsconfig.json',
      'firmware/web',
      'hub/web/plc-embedded',
      'hub/web/src',
      'hub/shared',
      'hub/tsconfig.json',
    ),
  );
}

/** @brief Verify the release assets and publish them to GitHub. */
function publishHome(version: string, directory: string) {
  const sha = process.env.GITHUB_SHA;
  const title = product + ' ' + version;
  const notes = [
    `${title} подключается к вашему облаку по HTTPS. Войдите с облачной учётной записью, чтобы управлять домом, просматривать камеры, события и уведомления. Администратору доступны редактор сценариев, настройки ПЛК и управление облаком.`,
    '',
    '- **macOS** — выберите `mac-arm64.dmg` для Apple Silicon или `mac-x64.dmg` для Intel. Откройте образ и перетащите приложение в «Программы».',
    '- **Linux x64** — разрешите выполнение AppImage и запустите файл.',
    '- **Windows x64** — запустите переносимый EXE из папки пользователя.',
    '',
    'Если у вас тестовая сборка 0.1.0 или версия для macOS из ZIP, установите новую версию вручную. Следующие обновления можно будет устанавливать из приложения.',
    '',
    `[Инструкция](https://github.com/${process.env.GITHUB_REPOSITORY}/blob/${sha}/desktop/README.md) · Контрольные суммы в SHA256SUMS`,
  ].join('\n');
  return publish(version, directory, packages(version), title, notes);
}

if (require.main === module) {
  assert.equal(metadata.productName, product);
  assert.equal(lock.version, metadata.version);
  assert.equal(lock.packages[''].version, metadata.version);
  const [, , action, version, directory] = process.argv;
  if (action === 'prepare') prepare(packageChanged);
  else if (action === 'stamp') stamp(version);
  else if (action === 'asset') {
    assert.equal(version, metadata.version);
    const name = assetName(version, process.platform, process.arch);
    assert.ok(
      name && fs.statSync(path.join(root, 'dist', name)).size > 0,
      'Missing native package',
    );
    assert.ok(process.env.GITHUB_OUTPUT);
    fs.appendFileSync(process.env.GITHUB_OUTPUT, `name=${name}\n`);
  } else if (action === 'publish')
    publishHome(version, directory).catch((error: unknown) => {
      console.error(error);
      process.exitCode = 1;
    });
  else throw new Error('Choose prepare, stamp, asset or publish');
}

module.exports = { plan, packages, manifest, verifyUpload, waitForDraft, packageChanged };
