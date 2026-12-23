'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { releaseChannel, compare, parts, run } = require('../../tools/release/github.cjs');
const { name } = require('../../config/product.json');
const sources = require('./project-sources.cjs');

const root = path.resolve(__dirname, '..');
const base = require('../package.json').version;
const channel = releaseChannel('flasher', base, name + ' Flasher');

function packageChanged(previous) {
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
      ':(exclude)flasher/scripts/release.cjs',
      ':(exclude)flasher/scripts/publish-release.sh',
      ...sources,
    ),
  );
}

function checkVersion(version, lock) {
  assert.match(version, /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/);
  parts(version.split('-')[0]);
  assert.equal(lock.version, version);
  assert.equal(lock.packages[''].version, version);
}

function fixedVersion(ref, version, lookup = channel.remotePlan) {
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

function stamp(version, directory = root) {
  const read = (file) => JSON.parse(fs.readFileSync(path.join(directory, file), 'utf8'));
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

if (require.main === module) {
  const [, , action, version] = process.argv;
  if (action === 'prepare') {
    checkVersion(base, require('../package-lock.json'));
    const fixed = fixedVersion(process.env.GITHUB_REF, base);
    if (fixed) fs.appendFileSync(process.env.GITHUB_OUTPUT, `version=${fixed}\nskip=false\n`);
    else channel.prepare(packageChanged);
  } else if (action === 'stamp') {
    stamp(version);
  } else if (action === 'verify-publish') {
    // A partial rerun may have kept a plan made before another merge was published.
    const expected = fixedVersion(process.env.GITHUB_REF, base) ?? channel.remotePlan().version;
    assert.equal(version, expected, 'Flasher release tags changed during packaging');
    stamp(version);
  } else throw new Error('Choose prepare, stamp or verify-publish');
}

module.exports = { plan: channel.plan, stamp, fixedVersion, packageChanged };
