/**
 * @file release.test.cts
 * @brief Tests for Flasher release versions, package stamping and artifact selection.
 */
'use strict';
export type {};

const assert: typeof import('node:assert/strict') = require('node:assert/strict');
const fs: typeof import('node:fs') = require('node:fs');
const { join }: typeof import('node:path') = require('node:path');
const { tmpdir }: typeof import('node:os') = require('node:os');
const { test }: typeof import('node:test') = require('node:test');
const {
  execFileSync,
  spawnSync,
}: typeof import('node:child_process') = require('node:child_process');
const {
  plan,
  stamp,
  fixedVersion,
  packageChanged,
  nativeAsset,
}: import('../scripts/release.cts').ReleaseCommands = require('../scripts/release.cts');

const sha = 'a'.repeat(40);
const ref = (version: string, id = 'b'.repeat(40)) => `${id}\trefs/tags/${version}\n`;

test('Flasher advances independently on main and resumes a reserved version on retry', () => {
  const refs = ref('home-v1.2.0') + ref('firmware-v1.0.1') + ref('flasher-v0.3.0-rc.1');
  assert.equal(plan('0.2.4', sha, refs).version, '0.2.4');
  const published = refs + ref('flasher-v0.2.4');
  assert.deepEqual(plan('0.2.4', sha, published), { version: '0.2.5', previous: '0.2.4' });
  const reserved = published + ref('flasher-v0.2.5') + ref('flasher-v0.2.5^{}', sha);
  assert.deepEqual(plan('0.2.4', sha, reserved), { version: '0.2.5', existing: true });
  assert.equal(plan('0.2.4', sha, published + ref('flasher-v0.2.10')).version, '0.2.11');
  assert.equal(plan('0.3.0', sha, published).version, '0.3.0');
  assert.throws(() => plan('00.2.4', sha, refs));
});

test('PRs and explicit release tags do not advance the version', () => {
  assert.equal(fixedVersion('refs/heads/main', '0.2.4'), null);
  assert.equal(fixedVersion('refs/heads/develop', '0.2.4'), '0.2.4');
  assert.equal(fixedVersion('refs/pull/42/merge', '0.2.4'), '0.2.4');
  assert.equal(fixedVersion('refs/tags/flasher-v0.2.4', '0.2.4'), '0.2.4');
  assert.equal(fixedVersion('refs/tags/flasher-v0.3.0-rc.1', '0.3.0-rc.1'), '0.3.0-rc.1');
  const lookup = () => ({ existing: true, version: '0.2.5' });
  assert.equal(fixedVersion('refs/tags/flasher-v0.2.5', '0.2.4', lookup), '0.2.5');
  assert.throws(() => fixedVersion('refs/tags/flasher-v0.2.3', '0.2.4', lookup));
  assert.throws(() =>
    fixedVersion('refs/tags/flasher-v0.2.5', '0.2.4', () => ({ version: '0.2.5' })),
  );
});

/** @brief Create temporary package metadata for version stamping tests. */
function workspace(t: import('node:test').TestContext) {
  const dir = fs.mkdtempSync(join(tmpdir(), 'flasher-release-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('Flasher publishes one standalone package per runner and rejects leftover archives', (t) => {
  const version = '0.2.6';
  for (const [platform, arch, file] of [
    ['darwin', 'arm64', 'FCPLCn-Flasher-0.2.6-mac-arm64.dmg'],
    ['darwin', 'x64', 'FCPLCn-Flasher-0.2.6-mac-x64.dmg'],
    ['linux', 'arm64', 'FCPLCn-Flasher-0.2.6-linux-arm64.AppImage'],
    ['linux', 'x64', 'FCPLCn-Flasher-0.2.6-linux-x86_64.AppImage'],
    ['win32', 'x64', 'FCPLCn-Flasher-Portable.exe'],
  ]) {
    const dir = workspace(t);
    const asset = () => nativeAsset(dir, version, platform, arch);
    fs.writeFileSync(join(dir, file), 'app');
    assert.equal(asset(), file);
    fs.writeFileSync(join(dir, 'old.zip'), 'archive');
    assert.throws(asset, /Unexpected release assets/);
  }
});

test('Flasher creates a draft once even when it is visible only after a retry', (t) => {
  if (
    process.platform === 'win32' ||
    spawnSync('bash', ['-c', 'command -v jq && command -v sha256sum']).status !== 0
  )
    return t.skip('Publication requires Bash, jq and sha256sum');
  const dir = workspace(t);
  fs.mkdirSync(join(dir, 'flasher'));
  fs.writeFileSync(join(dir, 'flasher/package.json'), '{"version":"0.2.4"}');
  fs.mkdirSync(join(dir, 'assets'));
  for (const suffix of [
    'mac-arm64.dmg',
    'mac-x64.dmg',
    'linux-arm64.AppImage',
    'linux-x86_64.AppImage',
  ])
    fs.writeFileSync(join(dir, 'assets', 'FCPLCn-Flasher-0.2.4-' + suffix), 'app');
  fs.writeFileSync(join(dir, 'assets', 'FCPLCn-Flasher-Portable.exe'), 'app');
  // Both Bash and the Node release CLI resolve these local stubs through PATH.
  fs.writeFileSync(
    join(dir, 'git'),
    `#!/bin/bash
case "$1" in
  rev-parse) echo ${sha} ;;
  ls-remote) echo '${ref('flasher-v0.2.4', sha).trim()}' ;;
  *) exit 1 ;;
esac
`,
    { mode: 0o755 },
  );
  fs.writeFileSync(
    join(dir, 'gh'),
    `#!/bin/bash
set -eu
case "$1 $2" in
  "release create") echo create >>events; touch created ;;
  "release edit") echo publish >>events ;;
  "api --paginate")
    if [[ "$4" == */assets?* ]]; then
      for asset in assets/*; do
        jq -n --arg name "$(basename "$asset")" --arg digest "sha256:$(sha256sum "$asset" | cut -d ' ' -f1)" --argjson size "$(wc -c <"$asset")" \\
          '{name:$name, state:"uploaded", digest:$digest, size:$size}'
      done | jq -s '[.]'
    elif [[ ! -e created ]]; then echo '[[]]'
    elif [[ ! -e delayed ]]; then
      touch delayed
      echo delayed >>events
      if [[ "$3" == --slurp ]]; then echo '[[]]'; fi
    elif [[ "$3" == --slurp ]]; then
      echo '[[{"id":123,"tag_name":"flasher-v0.2.4","draft":true}]]'
    else
      echo '{"id":123,"draft":true}'
    fi ;;
  *) exit 1 ;;
esac
`,
    { mode: 0o755 },
  );
  const options = {
    cwd: dir,
    env: { ...process.env, PATH: dir + ':' + process.env.PATH, GITHUB_REPOSITORY: 'owner/repo' },
  };
  execFileSync(
    'bash',
    [join(__dirname, '../scripts/publish-release.sh'), '0.2.4', 'flasher-v0.2.4', 'assets'],
    options,
  );
  assert.equal(fs.readFileSync(join(dir, 'events'), 'utf8'), 'create\ndelayed\npublish\n');
  // Explicit prerelease versions also pass through this CLI after their draft is created.
  const response = execFileSync(
    process.execPath,
    [join(__dirname, '../scripts/release.cts'), 'wait-for-draft', '0.2.4-rc.1'],
    options,
  );
  assert.equal(JSON.parse(response.toString()).draft, true);
});

test('each runner stamps both manifests consistently before npm ci', (t) => {
  const dir = workspace(t);
  const pkg = join(dir, 'package.json');
  const lock = join(dir, 'package-lock.json');
  const version = '0.2.4';
  fs.writeFileSync(pkg, JSON.stringify({ version, name: 'fcplcn-flasher' }));
  fs.writeFileSync(
    lock,
    JSON.stringify({ version, packages: { '': { version }, dep: { version } } }),
  );
  stamp('0.2.5', dir);
  stamp('0.2.5', dir);
  assert.deepEqual(JSON.parse(fs.readFileSync(pkg, 'utf8')), {
    version: '0.2.5',
    name: 'fcplcn-flasher',
  });
  assert.deepEqual(JSON.parse(fs.readFileSync(lock, 'utf8')), {
    version: '0.2.5',
    packages: { '': { version: '0.2.5' }, dep: { version } },
  });
  assert.throws(() => stamp('0.2.4', dir), /downgrade/);
  fs.writeFileSync(lock, JSON.stringify({ version, packages: { '': { version } } }));
  assert.throws(() => stamp('0.2.6', dir));
});

test('changes since the last tag include bundled firmware, excluding test and documentation edits', (t) => {
  const dir = workspace(t);
  const cwd = process.cwd();
  process.chdir(dir);
  try {
    const git = (...args: string[]) =>
      execFileSync('git', [
        '-c',
        'user.name=CI',
        '-c',
        'user.email=ci@example.org',
        '-c',
        'commit.gpgsign=false',
        '-c',
        'tag.gpgsign=false',
        ...args,
      ]);
    function commit(file: string) {
      fs.mkdirSync(join(file, '..'), { recursive: true });
      fs.writeFileSync(file, 'change\n');
      git('add', file);
      git('commit', '-m', file);
    }
    git('init', '--quiet');
    commit('flasher/package.json');
    git('tag', 'flasher-v0.2.4');
    commit('flasher/README.md');
    commit('flasher/tests/test.cts');
    assert.equal(packageChanged('0.2.4'), false);
    commit('firmware/main/test.cpp');
    commit('README.md');
    assert.equal(packageChanged('0.2.4'), true);
    git('tag', 'flasher-v0.2.5');
    commit('flasher/renderer/app.ts');
    assert.equal(packageChanged('0.2.5'), true);
    git('tag', 'flasher-v0.2.6');
    commit('tools/release/dmg/background.png');
    assert.equal(packageChanged('0.2.6'), true);
  } finally {
    process.chdir(cwd);
  }
});
