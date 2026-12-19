'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {
  releaseChannel,
  manifest: makeManifest,
  parts,
  compare,
  verifyUpload,
  run,
} = require('../../tools/release/github.cjs');
const { assetName, packageNames } = require('../updates/release.cjs');
const { product } = require('../updates/identity.cjs');
const metadata = require('../package.json');
const lock = require('../package-lock.json');

const root = path.resolve(__dirname, '..');
const { tag, plan, prepare, publish, waitForDraft } = releaseChannel(
  'home',
  metadata.version,
  product,
);

function stamp(version) {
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

function packages(version) {
  parts(version);
  return packageNames(version);
}

function manifest(directory, version) {
  return makeManifest(directory, packages(version));
}

function packageChanged(previous) {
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
      ':(exclude)desktop/scripts/release.cjs',
      ':(exclude)desktop/tests',
      ':(exclude,glob)desktop/**/*.md',
      'config/product.json',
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

function publishHome(version, directory) {
  const sha = process.env.GITHUB_SHA;
  const title = product + ' ' + version;
  const notes = [
    `${title} подключается к вашему облаку по HTTPS. Войдите с облачной учётной записью, чтобы управлять домом, просматривать камеры, события и уведомления. Администратору доступны редактор сценариев, настройки ПЛК и управление облаком.`,
    '',
    '- **macOS** — выберите `mac-arm64.app.zip` для Apple Silicon или `mac-x64.app.zip` для Intel. Распакуйте архив и перенесите приложение в «Программы».',
    '- **Linux x64** — разрешите выполнение AppImage и запустите файл.',
    '- **Windows x64** — запустите переносимый EXE из папки пользователя.',
    '',
    'Если у вас тестовая сборка 0.1.0, установите новую версию вручную. Начиная с 1.0.0 приложение проверяет обновления при запуске.',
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
    fs.appendFileSync(process.env.GITHUB_OUTPUT, `name=${name}\n`);
  } else if (action === 'publish')
    publishHome(version, directory).catch((error) => {
      console.error(error);
      process.exitCode = 1;
    });
  else throw new Error('Choose prepare, stamp, asset or publish');
}

module.exports = { plan, packages, manifest, verifyUpload, waitForDraft, packageChanged };
