/**
 * @file release.cts
 * @brief Plan Flasher versions and verify release assets for GitHub Actions.
 */
'use strict';
export type {};

const assert: typeof import('node:assert/strict') = require('node:assert/strict');
const fs: typeof import('node:fs') = require('node:fs');
const path: typeof import('node:path') = require('node:path');
const {
  releaseChannel,
  compare,
  parts,
  run,
}: import('../../tools/release/github.cts').GitHub = require('../../tools/release/github.cts');
const { name } = require('../../config/product.json');
const {
  assetName,
}: import('../src/update-release.cjs').UpdateApi = require('../src/update-release.cts');
const sources: string[] = require('./project-sources.cts');

const root = path.resolve(__dirname, '..');
const base: string = require('../package.json').version;
const channel = releaseChannel('flasher', base, name + ' Flasher');

/** @brief Compare runtime and bundled firmware inputs with the latest release tag. */
function packageChanged(previous: string) {
  // Compare to the last release, so a failed run cannot hide a change on the next push.
  return Boolean(
    run(
      'git',
      'diff',
      '--name-only',
      channel.tag(previous),
      'HEAD',
      '--',
      'flasher',
      ':(exclude)flasher/tests',
      ':(exclude,glob)flasher/**/*.md',
      ':(exclude)flasher/scripts/release.cts',
      ':(exclude)flasher/scripts/publish-release.sh',
      'tools/release/dmg',
      ...sources,
    ),
  );
}

/** @brief Permit both stable releases and explicit prerelease tags. */
function validateVersion(version: string) {
  assert.match(version, /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/);
  parts(version.split('-')[0]);
}

/** @brief Require the manifest and lockfile to agree on a valid version. */
function checkVersion(
  version: string,
  lock: { version: string; packages: { '': { version: string } } },
) {
  validateVersion(version);
  assert.equal(lock.version, version);
  assert.equal(lock.packages[''].version, version);
}

/** @brief Resolve an explicit build version or defer stable main builds to release planning. */
function fixedVersion(ref: string, version: string, lookup = channel.remotePlan) {
  // Only stable main builds need a new number. PRs never reserve one.
  if (ref === 'refs/heads/main' && !version.includes('-')) return null;
  if (!ref.startsWith('refs/tags/') || ref === 'refs/tags/' + channel.tag(version)) return version;

  // An automatically created tag points to sources with the older base version.
  // Use it only if the remote still assigns this exact tag to the checked-out SHA.
  const reserved = lookup();
  assert.ok(reserved.existing && compare(reserved.version, version) > 0, 'Invalid Flasher tag');
  assert.equal(ref, 'refs/tags/' + channel.tag(reserved.version));
  return reserved.version;
}

/** @brief Apply the reserved release version to package metadata without permitting downgrades. */
function stamp(version: string, directory = root) {
  const read = (file: string) => JSON.parse(fs.readFileSync(path.join(directory, file), 'utf8'));
  const metadata = read('package.json');
  const lock = read('package-lock.json');
  checkVersion(metadata.version, lock);
  if (version === metadata.version) return;
  assert.ok(compare(version, metadata.version) > 0, 'Cannot downgrade Flasher');
  metadata.version = lock.version = lock.packages[''].version = version;
  for (const [file, data] of [
    ['package.json', metadata],
    ['package-lock.json', lock],
  ]) {
    fs.writeFileSync(path.join(directory, file), JSON.stringify(data, null, 2) + '\n');
  }
}

// Upload exactly the package the built-in updater expects for this runner.
/** @brief Verify that exactly the expected updater-compatible package is ready for upload. */
function nativeAsset(directory: string, version: string, platform: string, arch: string) {
  const expected = assetName(version, platform, arch);
  assert.ok(expected, 'Unsupported release platform or architecture');
  const actual = fs
    .readdirSync(directory)
    .filter((file) => /\.(dmg|zip|AppImage|exe)$/i.test(file));
  assert.deepEqual(actual, [expected], 'Unexpected release assets');
  const stat = fs.lstatSync(path.join(directory, expected));
  assert.ok(stat.isFile() && stat.size > 0, 'Invalid release asset: ' + expected);
  return expected;
}

if (require.main === module) {
  const [, , action, version] = process.argv;
  if (action === 'prepare') {
    checkVersion(base, require('../package-lock.json'));
    const fixed = fixedVersion(process.env.GITHUB_REF!, base);
    if (fixed) fs.appendFileSync(process.env.GITHUB_OUTPUT!, `version=${fixed}\nskip=false\n`);
    else channel.prepare(packageChanged);
  } else if (action === 'stamp') {
    stamp(version);
  } else if (action === 'asset') {
    assert.equal(version, base);
    const dockerArch = process.env.DOCKER_ARCH;
    const dist = dockerArch ? `dist/linux-${dockerArch}` : 'dist';
    const file = nativeAsset(path.join(root, dist), version, process.platform, process.arch);
    fs.appendFileSync(process.env.GITHUB_OUTPUT!, `path=${dist}/${file}\n`);
  } else if (action === 'verify-publish') {
    // A partial rerun may have kept a plan made before another merge was published.
    const expected = fixedVersion(process.env.GITHUB_REF!, base) ?? channel.remotePlan().version;
    assert.equal(version, expected, 'Flasher release tags changed during packaging');
    stamp(version);
  } else if (action === 'wait-for-draft') {
    validateVersion(version);
    channel.waitForDraft(version).then((draft) => console.log(JSON.stringify(draft)));
  } else throw new Error('Choose prepare, stamp, asset, verify-publish or wait-for-draft');
}

const commands = { plan: channel.plan, stamp, fixedVersion, packageChanged, nativeAsset };
export type ReleaseCommands = typeof commands;
module.exports = commands;
