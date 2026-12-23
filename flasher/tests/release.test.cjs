'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const { join } = require('node:path');
const { tmpdir } = require('node:os');
const { test } = require('node:test');
const { execFileSync } = require('node:child_process');
const { plan, stamp, fixedVersion, packageChanged } = require('../scripts/release.cjs');

const sha = 'a'.repeat(40);
const ref = (version, id = 'b'.repeat(40)) => `${id}\trefs/tags/${version}\n`;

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

function workspace(t) {
  const dir = fs.mkdtempSync(join(tmpdir(), 'flasher-release-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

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
  assert.deepEqual(JSON.parse(fs.readFileSync(pkg)), { version: '0.2.5', name: 'fcplcn-flasher' });
  assert.deepEqual(JSON.parse(fs.readFileSync(lock)), {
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
    const git = (...args) =>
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
    function commit(file) {
      fs.mkdirSync(join(file, '..'), { recursive: true });
      fs.writeFileSync(file, 'change\n');
      git('add', file);
      git('commit', '-m', file);
    }
    git('init', '--quiet');
    commit('flasher/package.json');
    git('tag', 'flasher-v0.2.4');
    commit('flasher/README.md');
    commit('flasher/tests/test.cjs');
    assert.equal(packageChanged('0.2.4'), false);
    commit('firmware/main/test.cpp');
    commit('README.md');
    assert.equal(packageChanged('0.2.4'), true);
    git('tag', 'flasher-v0.2.5');
    commit('flasher/renderer/app.js');
    assert.equal(packageChanged('0.2.5'), true);
  } finally {
    process.chdir(cwd);
  }
});
