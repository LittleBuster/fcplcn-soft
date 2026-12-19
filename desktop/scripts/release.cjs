'use strict';

// Called only by the Home workflow. Use built-ins so preparation and publication
// need neither an npm install nor any Electron binaries.
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { hash } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { assetName } = require('../updates/release.cjs');
const { product } = require('../updates/identity.cjs');
const metadata = require('../package.json');
const lock = require('../package-lock.json');

const root = path.resolve(__dirname, '..');
const stable = /^[1-9]\d*\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const tag = (version) => 'home-v' + version;
const run = (cmd, ...args) => execFileSync(cmd, args, { encoding: 'utf8' }).trim();

function parts(version) {
  assert.match(version, stable);
  const numbers = version.split('.').map(Number);
  assert.ok(
    numbers.every((n) => n <= 65535),
    'Home version exceeds Windows limits',
  );
  return numbers;
}

function compare(a, b) {
  const x = parts(a),
    y = parts(b);
  return x[0] - y[0] || x[1] - y[1] || x[2] - y[2];
}

// Reserve a number as soon as the tag exists. Retrying a failed draft upload
// for the same commit must never advance the version or move a tag.
function plan(base, sha, refs) {
  parts(base);
  assert.match(sha, /^[a-f0-9]{40}$/);
  const commits = new Map();
  for (const line of refs.trim().split('\n')) {
    const match = /^([a-f0-9]{40})\s+refs\/tags\/home-v([\d.]+)(\^\{\})?$/.exec(line);
    if (!match || !stable.test(match[2])) continue;
    const [, id, version, peeled] = match;
    if (peeled || !commits.has(version)) commits.set(version, id);
  }
  const versions = [...commits.keys()].sort(compare);
  const same = versions.findLast((version) => commits.get(version) === sha);
  if (same) return { version: same, existing: true };
  const last = versions.at(-1);
  if (!last || compare(last, base) < 0) return { version: base, previous: last };
  const [major, minor, patch] = parts(last);
  const version = [major, minor, patch + 1].join('.');
  parts(version);
  return { version, previous: last };
}

function remotePlan() {
  const sha = process.env.GITHUB_SHA;
  assert.equal(sha, run('git', 'rev-parse', 'HEAD'));
  return plan(
    metadata.version,
    sha,
    run('git', 'ls-remote', '--tags', 'origin', 'refs/tags/home-v*'),
  );
}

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
  return [
    assetName(version, 'darwin', 'arm64'),
    assetName(version, 'linux', 'x64'),
    assetName(version, 'win32', 'x64'),
  ];
}

function manifest(directory, version) {
  const names = packages(version);
  assert.deepEqual(
    fs.readdirSync(directory).sort(),
    [...names].sort(),
    'Unexpected release assets',
  );
  const files = [];
  function add(name) {
    const file = path.join(directory, name);
    const stat = fs.lstatSync(file);
    assert.ok(stat.isFile() && stat.size > 0, 'Invalid release asset: ' + name);
    files.push({ name, file, size: stat.size, sha: hash('sha256', fs.readFileSync(file)) });
  }
  names.forEach(add);
  fs.writeFileSync(
    path.join(directory, 'SHA256SUMS'),
    files.map(({ name, sha }) => `${sha}  ${name}\n`).join(''),
    { flag: 'wx' },
  );
  add('SHA256SUMS');
  return files;
}

function verifyUpload(files, assets) {
  assert.equal(assets.length, files.length);
  for (const { name, size, sha } of files) {
    const asset = assets.find((entry) => entry.name === name);
    assert.ok(asset && asset.state === 'uploaded', 'Missing asset: ' + name);
    assert.equal(asset.size, size, 'Unexpected size: ' + name);
    assert.equal(asset.digest, 'sha256:' + sha, 'Unexpected digest: ' + name);
  }
}

function findRelease(version) {
  const raw = run(
    'gh',
    'api',
    '--paginate',
    'repos/{owner}/{repo}/releases?per_page=100',
    '--jq',
    `.[] | select(.tag_name == "${tag(version)}") | {id, draft, body}`,
  );
  return raw ? JSON.parse(raw) : null;
}

// GitHub can acknowledge creation before its list endpoint returns the new
// draft. Retry the read only. Never create a second release or move a tag.
async function waitForDraft(version, lookup = findRelease, wait = delay) {
  for (const ms of [0, 1000, 2000, 4000, 8000, 16000, 30000]) {
    if (ms) await wait(ms);
    const release = lookup(version);
    if (release) return release;
  }
  throw new Error(`GitHub did not list ${tag(version)} after creation. Retry publication.`);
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
      'cloud/shared/home-illustrations.json',
      'hub/web/src',
      'hub/shared',
      'hub/tsconfig.json',
    ),
  );
}

function prepare() {
  const onMain = process.env.GITHUB_REF === 'refs/heads/main';
  const next = onMain ? remotePlan() : { version: metadata.version };
  let skip = next.existing && findRelease(next.version)?.draft === false;
  // Do not publish a stale rerun as an upgrade over a newer release.
  if (next.previous) {
    const status = run(
      'gh',
      'api',
      `repos/{owner}/{repo}/compare/${tag(next.previous)}...${process.env.GITHUB_SHA}?per_page=1`,
      '--jq',
      '.status',
    );
    assert.equal(status, 'ahead', 'Home release must descend from the previous release');
    if (process.env.GITHUB_EVENT_NAME === 'push' && !packageChanged(next.previous)) {
      skip = findRelease(next.previous)?.draft === false;
    }
  }
  console.log(product, skip ? 'package already published' : `build ${next.version}`);
  fs.appendFileSync(process.env.GITHUB_OUTPUT, `version=${next.version}\nskip=${Boolean(skip)}\n`);
}

async function publish(version, directory) {
  assert.equal(process.env.GITHUB_REF, 'refs/heads/main');
  const ref = tag(version);
  const sha = process.env.GITHUB_SHA;
  const next = remotePlan();
  assert.equal(version, next.version, 'Release tags changed during packaging');
  let release = findRelease(version);
  const title = product + ' ' + version;
  const notes = [
    `${title} подключается к вашему облаку по HTTPS. Войдите с облачной учётной записью для доступа к пульту, климату, сценариям и событиям.`,
    '',
    '- **macOS с Apple Silicon** — распакуйте ZIP и перенесите приложение в «Программы».',
    '- **Linux x64** — разрешите выполнение AppImage и запустите файл.',
    '- **Windows x64** — запустите переносимый EXE из папки пользователя.',
    '',
    'Если у вас тестовая сборка 0.1.0, установите новую версию вручную. Начиная с 1.0.0 приложение проверяет обновления при запуске.',
    '',
    `[Инструкция](https://github.com/${process.env.GITHUB_REPOSITORY}/blob/${sha}/desktop/README.md) · Контрольные суммы в SHA256SUMS`,
  ].join('\n');
  const sameDraft = (body) => body?.replaceAll('\r\n', '\n').trimEnd() === notes;
  if (release) {
    assert.ok(next.existing, 'Release has no matching tag');
    if (!release.draft) return;
    assert.ok(sameDraft(release.body), 'Refusing to overwrite an unrelated draft');
  }
  const files = manifest(directory, version);
  if (!next.existing) run('git', 'push', 'origin', `${sha}:refs/tags/${ref}`);
  const checkTag = () => {
    const current = remotePlan();
    assert.ok(current.existing && current.version === version, 'Release tag moved');
  };
  checkTag();
  if (!release) {
    run(
      'gh',
      'release',
      'create',
      ref,
      '--verify-tag',
      '--target',
      sha,
      '--draft',
      '--latest=false',
      '--title',
      title,
      '--notes',
      notes,
    );
    release = await waitForDraft(version);
    assert.ok(release?.draft && sameDraft(release.body), 'Missing release draft');
  }
  run('gh', 'release', 'upload', ref, '--clobber', ...files.map(({ file }) => file));
  const assets = run(
    'gh',
    'api',
    `repos/{owner}/{repo}/releases/${release.id}/assets?per_page=100`,
  );
  verifyUpload(files, JSON.parse(assets));
  checkTag();
  console.log(run('gh', 'release', 'edit', ref, '--draft=false', '--latest=false', '--verify-tag'));
}

if (require.main === module) {
  assert.equal(metadata.productName, product);
  assert.equal(lock.version, metadata.version);
  assert.equal(lock.packages[''].version, metadata.version);
  const [, , action, version, directory] = process.argv;
  if (action === 'prepare') prepare();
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
    publish(version, directory).catch((error) => {
      console.error(error);
      process.exitCode = 1;
    });
  else throw new Error('Choose prepare, stamp, asset or publish');
}

module.exports = { plan, packages, manifest, verifyUpload, waitForDraft, packageChanged };
