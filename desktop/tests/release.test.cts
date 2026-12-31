/**
 * @file release.test.cts
 * @brief Release versioning and asset integrity tests.
 */
'use strict';

const { test }: typeof import('node:test') = require('node:test');
const assert: typeof import('node:assert/strict') = require('node:assert/strict');
const fs: typeof import('node:fs') = require('node:fs');
const { tmpdir }: typeof import('node:os') = require('node:os');
const { join }: typeof import('node:path') = require('node:path');
const { plan, packages, manifest, verifyUpload, waitForDraft } = require('../scripts/release.cts');

test('a newly created draft may take several reads to appear in GitHub releases', async () => {
  const draft = { id: 5, draft: true };
  const waits: number[] = [];
  let reads = 0;
  const found = await waitForDraft(
    '1.0.0',
    (version: string) => {
      assert.equal(version, '1.0.0');
      return ++reads === 3 ? draft : null;
    },
    async (ms: number) => waits.push(ms),
  );
  assert.equal(found, draft);
  assert.deepEqual(waits, [1000, 2000]);
  await assert.rejects(
    waitForDraft(
      '1.0.0',
      () => null,
      async () => {},
    ),
    /Retry publication/,
  );
});

const old = 'a'.repeat(40);
const current = 'b'.repeat(40);
const ref = (tag: string, id = old) => `${id}\trefs/tags/${tag}\n`;

test('Home has an independent numeric series that can be promoted via package.json', () => {
  const others = ref('flasher-v2.5.0') + ref('v4.0.0') + ref('home-v3.0.0-beta.1');
  assert.equal(plan('1.0.0', current, others).version, '1.0.0');
  const tags = others + ref('home-v1.0.10') + ref('home-v1.0.9');
  assert.deepEqual(plan('1.0.0', current, tags), { version: '1.0.11', previous: '1.0.10' });
  assert.equal(plan('1.1.0', current, tags).version, '1.1.0');
  assert.throws(() => plan('1.0.0', current, ref('home-v1.0.65535')));
  assert.throws(() => plan('1.1.0-rc', current, ''));
});

test('retry resumes the same tag, including annotated tags and older releases', () => {
  const tags = ref('home-v1.1.0') + ref('home-v1.0.9', current);
  const retry = { version: '1.0.9', existing: true };
  assert.deepEqual(plan('1.0.0', current, tags), retry);
  const annotated = ref('home-v1.0.9') + ref('home-v1.0.9^{}', current);
  assert.deepEqual(plan('1.0.0', current, annotated), retry);
});

/** @brief Create test artifacts for every supported platform. */
function releaseFiles(t: import('node:test').TestContext) {
  const directory = fs.mkdtempSync(join(tmpdir(), 'home-release-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  for (const name of packages('1.0.1')) fs.writeFileSync(join(directory, name), name);
  return directory;
}

test('the release manifest covers each platform and mismatched GitHub assets abort publication', (t) => {
  const directory = releaseFiles(t);
  const files: { name: string; size: number; sha: string }[] = manifest(directory, '1.0.1');
  assert.deepEqual(
    files.map((file) => file.name),
    [
      'FCPLCn-Home-1.0.1-mac-arm64.dmg',
      'FCPLCn-Home-1.0.1-mac-x64.dmg',
      'FCPLCn-Home-1.0.1-linux-x86_64.AppImage',
      'FCPLCn-Home-Portable.exe',
      'SHA256SUMS',
    ],
  );
  assert.equal(
    fs.readFileSync(join(directory, 'SHA256SUMS'), 'utf8'),
    files
      .slice(0, -1)
      .map(({ name, sha }) => `${sha}  ${name}\n`)
      .join(''),
  );
  const assets = files.map(({ name, size, sha }) => ({
    name,
    size,
    digest: 'sha256:' + sha,
    state: 'uploaded',
  }));
  verifyUpload(files, assets);
  assert.throws(() => verifyUpload(files, assets.slice(0, -1)));
  assets[1].digest = assets[0].digest;
  assert.throws(() => verifyUpload(files, assets), /digest/);
});

test('missing packages, zero length packages and foreign files cannot be released', (t) => {
  const directory = releaseFiles(t);
  const file = join(directory, 'FCPLCn-Home-1.0.1-mac-x64.dmg');
  fs.writeFileSync(file, '');
  assert.throws(() => manifest(directory, '1.0.1'));
  fs.unlinkSync(file);
  assert.throws(() => manifest(directory, '1.0.1'));
  fs.writeFileSync(file, 'valid package');
  fs.writeFileSync(join(directory, 'FCPLCn-Home-1.0.1-mac-x64.app.zip'), 'legacy package');
  assert.throws(() => manifest(directory, '1.0.1'));
});
