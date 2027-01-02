/**
 * @file release.cts
 * @brief Plan, verify and publish matching application and full-flash images for every PLC profile.
 */
'use strict';

const assert: typeof import('node:assert/strict') = require('node:assert/strict');
const fs: typeof import('node:fs') = require('node:fs');
const { join }: typeof import('node:path') = require('node:path');
const {
  releaseChannel,
  parts,
  run,
}: import('../release/github.cts').GitHub = require('../release/github.cts');
const { inspectFirmwareImage } = require('../../hub/shared/node/firmware-image.ts');
const {
  inspectBinary,
}: import('../../flasher/src/binary-image.cts').BinaryImage = require('../../flasher/src/binary-image.cts');
const { name: product } = require('../../config/product.json');
const labels: Record<string, string> = require('../../config/firmware-profiles.json');
const profiles = Object.keys(labels);
assert.ok(
  profiles.length === 6 && profiles.includes('universal'),
  'Expected six firmware profiles',
);
for (const id of profiles) assert.match(id, /^[a-z0-9]+(-[a-z0-9]+)*$/);

const channel = releaseChannel('firmware', '1.0.0', product + ' firmware');
const mainPush = () =>
  process.env.GITHUB_EVENT_NAME === 'push' && process.env.GITHUB_REF === 'refs/heads/main';

/** @brief Compare firmware inputs with the previous release before planning a new image. */
function firmwareChanged(previous: string) {
  return Boolean(
    run(
      'git',
      'diff',
      '--name-only',
      channel.tag(previous),
      'HEAD',
      '--',
      'firmware',
      ':(exclude)firmware/tests',
      ':(exclude)firmware/simulator',
      ':(exclude,glob)firmware/**/*.md',
      'config/product.json',
      'config/firmware-profiles.json',
      'tools/firmware/build-base',
      'tools/firmware/idf',
    ),
  );
}

/** @brief Derive the application and full-image filenames for the selected board and version. */
function names(version: string, profile: string) {
  parts(version);
  assert.ok(profiles.includes(profile), 'Unknown profile');
  const prefix = `${product}-${version}-${profile}`;
  return [prefix + '-ota.bin', prefix + '-full.bin'];
}

/** @brief Prepare a board's verified firmware files for the aggregate release. */
function stage(version: string, profile: string, source: string, output: string) {
  const [otaName, fullName] = names(version, profile);
  const meta = JSON.parse(fs.readFileSync(join(source, 'firmware-profile.json'), 'utf8'));
  const setup = profile === 'universal';
  assert.equal(meta.schemaVersion, 1);
  assert.equal(meta.product, product);
  assert.equal(meta.target, 'esp32s3');
  assert.equal(meta.boardProfileMode, setup ? 'setup' : 'fixed');
  assert.equal(meta.bootBoardId, setup ? '' : profile, 'Wrong hardware profile');

  const app = fs.readFileSync(join(source, product + '.bin'));
  const full = fs.readFileSync(join(source, product + '-full.bin'));
  assert.equal(inspectFirmwareImage(app, product).version, version, 'Wrong firmware version');
  const flash: { app: { file: string; offset: string }; flash_files: Record<string, string> } =
    JSON.parse(fs.readFileSync(join(source, 'flasher_args.json'), 'utf8'));
  assert.equal(flash.app.file, product + '.bin');
  assert.equal(flash.flash_files[flash.app.offset], flash.app.file);
  assert.equal(flash.flash_files['0x0'], 'bootloader/bootloader.bin');
  for (const [address, file] of Object.entries(flash.flash_files)) {
    const bytes = fs.readFileSync(join(source, file));
    const offset = Number(address);
    assert.ok(
      bytes.length && full.subarray(offset, offset + bytes.length).equals(bytes),
      'USB image mismatch at ' + address,
    );
  }
  // The IDF segment list leaves gaps and trailing bytes unchecked. Require the exact
  // layout the USB writer accepts, including its bootloader and partition table.
  const image = inspectBinary(full, product);
  assert.equal(image.kind, 'full', 'Expected a full USB image');
  assert.ok(
    image.segments.some(
      ({ offset, data }) => Number(offset) === Number(flash.app.offset) && data.equals(app),
    ),
    'USB image application does not match the OTA image',
  );
  fs.mkdirSync(output, { recursive: true });
  fs.writeFileSync(join(output, otaName), app, { flag: 'wx' });
  fs.writeFileSync(join(output, fullName), full, { flag: 'wx' });
  console.log(otaName, fullName);
}

/** @brief Validate the complete asset set before publishing the versioned release. */
function publish(version: string, directory: string) {
  assert.ok(mainPush(), 'Firmware is published only on pushes to main');
  const title = `${product} · Прошивка ПЛК ${version}`;
  const notes = [
    'ESP32-S3 N16R8 · ESP-IDF 6.1',
    '',
    'Выберите свою плату или `universal` для выбора платы при первом запуске.',
    'Для обновления через веб используйте только `-ota.bin`. Для первой записи по USB выберите `-full.bin` и адрес `0x0`.',
    '',
    '| Профиль | Обновление по сети | Первая запись по USB |',
    '| --- | --- | --- |',
    ...profiles.map((id) => `| ${labels[id]} | \`${names(version, id).join('\` | \`')}\` |`),
    '',
    `[Инструкция](https://github.com/${process.env.GITHUB_REPOSITORY}/blob/${process.env.GITHUB_SHA}/firmware/README.md) · Контрольные суммы в SHA256SUMS`,
  ].join('\n');
  return channel.publish(
    version,
    directory,
    profiles.flatMap((id) => names(version, id)),
    title,
    notes,
  );
}

if (require.main === module) {
  const [, , action, ...args] = process.argv;
  if (action === 'prepare') {
    channel.prepare(firmwareChanged, mainPush());
    fs.appendFileSync(process.env.GITHUB_OUTPUT!, `profiles=${JSON.stringify(profiles)}\n`);
  } else if (action === 'stage') stage(args[0], args[1], args[2], args[3]);
  else if (action === 'publish')
    publish(args[0], args[1]).catch((error) => {
      console.error(error);
      process.exitCode = 1;
    });
  else throw new Error('Choose prepare, stage or publish');
}

module.exports = { profiles, names, stage, publish, plan: channel.plan };
