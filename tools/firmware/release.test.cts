/**
 * @file release.test.cts
 * @brief Test the firmware packager against temporary release files and board profiles.
 */
'use strict';

const { test }: typeof import('node:test') = require('node:test');
const assert: typeof import('node:assert/strict') = require('node:assert/strict');
const fs: typeof import('node:fs') = require('node:fs');
const { tmpdir }: typeof import('node:os') = require('node:os');
const { join }: typeof import('node:path') = require('node:path');
const { profiles, names, stage, plan, publish } = require('./release.cts');
const { manifest } = require('../release/github.cts');
const { name: product } = require('../../config/product.json');

test('firmware numbering is independent, numeric and stable on retry', () => {
  const sha = 'a'.repeat(40);
  const ref = (tag: string, id = 'b'.repeat(40)) => id + '\trefs/tags/' + tag + '\n';
  const others = ref('home-v3.0.0') + ref('flasher-v2.0.0') + ref('firmware-v2.0.0-rc');
  assert.equal(plan('1.0.0', sha, others).version, '1.0.0');
  const tags = others + ref('firmware-v1.0.10') + ref('firmware-v1.0.9');
  assert.deepEqual(plan('1.0.0', sha, tags), { version: '1.0.11', previous: '1.0.10' });
  assert.deepEqual(plan('1.0.0', sha, tags + ref('firmware-v1.0.10^{}', sha)), {
    version: '1.0.10',
    existing: true,
  });
});

test('PRs, develop and manual builds cannot publish', (t) => {
  for (const [event, ref] of [
    ['pull_request', 'pull/1/merge'],
    ['push', 'heads/develop'],
    ['workflow_dispatch', 'heads/main'],
  ]) {
    t.mock.property(process, 'env', {
      ...process.env,
      GITHUB_EVENT_NAME: event,
      GITHUB_REF: 'refs/' + ref,
    });
    try {
      assert.throws(() => publish('1.0.0', '.'), /only on pushes to main/);
    } finally {
      t.mock.restoreAll();
    }
  }
});

/** @brief Construct an isolated release directory for testing the firmware packager. */
function bundle(t: import('node:test').TestContext) {
  const dir = fs.mkdtempSync(join(tmpdir(), 'plc-release-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const app = Buffer.alloc(304);
  app[0] = 0xe9;
  app[1] = 1;
  app[12] = 9;
  app.writeUInt32LE(256, 28);
  app.writeUInt32LE(0xabcd5432, 32);
  app.write('1.0.0', 48);
  app.write(product, 80);
  app[303] = app.subarray(32, 288).reduce((sum, byte) => sum ^ byte, 0xef);
  const boot = Buffer.alloc(512, 0xff);
  const bin = product + '.bin';
  fs.mkdirSync(join(dir, 'bootloader'));
  fs.writeFileSync(join(dir, 'bootloader/bootloader.bin'), boot);
  fs.writeFileSync(join(dir, bin), app);
  fs.writeFileSync(join(dir, product + '-full.bin'), Buffer.concat([boot, app]));
  fs.writeFileSync(
    join(dir, 'flasher_args.json'),
    JSON.stringify({
      flash_files: { '0x0': 'bootloader/bootloader.bin', '0x200': bin },
      app: { file: bin, offset: '0x200' },
    }),
  );
  /** @brief Select the expected test artifact for the requested board. */
  function select(profile: string) {
    fs.writeFileSync(
      join(dir, 'firmware-profile.json'),
      JSON.stringify({
        schemaVersion: 1,
        product,
        target: 'esp32s3',
        boardProfileMode: profile === 'universal' ? 'setup' : 'fixed',
        bootBoardId: profile === 'universal' ? '' : profile,
      }),
    );
  }
  return { dir, output: join(dir, 'out'), select };
}

test('all six profile pairs are mandatory and covered by the release checksums', (t) => {
  const { dir, output, select } = bundle(t);
  const expected = profiles.flatMap((id: string) => names('1.0.0', id));
  assert.equal(new Set(expected).size, 12);
  for (const profile of profiles) {
    select(profile);
    stage('1.0.0', profile, dir, output);
    if (profile === profiles[0]) assert.throws(() => manifest(output, expected), /Unexpected/);
  }
  assert.equal(manifest(output, expected).length, 13);
});

test('a wrong board, stale version or damaged USB image stops the build', (t) => {
  const { dir, output, select } = bundle(t);
  select('kincony-b8');
  assert.throws(() => stage('1.0.0', 'kincony-b16', dir, output), /profile/);
  assert.throws(() => stage('1.0.1', 'kincony-b8', dir, output), /version/);
  fs.truncateSync(join(dir, product + '-full.bin'), 512);
  assert.throws(() => stage('1.0.0', 'kincony-b8', dir, output), /USB/);
  assert.equal(fs.existsSync(output), false);
});
