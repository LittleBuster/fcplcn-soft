'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const { join } = require('node:path');
const { releaseChannel, parts, run } = require('../release/github.cjs');
const { inspectFirmwareImage } = require('../../hub/shared/node/firmware-image.ts');
const { name: product } = require('../../config/product.json');
const labels = require('../../config/firmware-profiles.json');
const profiles = Object.keys(labels);
assert.ok(
  profiles.length === 6 && profiles.includes('universal'),
  'Expected six firmware profiles',
);
for (const id of profiles) assert.match(id, /^[a-z0-9]+(-[a-z0-9]+)*$/);

const channel = releaseChannel('firmware', '1.0.0', product + ' firmware');
const mainPush = () =>
  process.env.GITHUB_EVENT_NAME === 'push' && process.env.GITHUB_REF === 'refs/heads/main';

function firmwareChanged(previous) {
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

function names(version, profile) {
  parts(version);
  assert.ok(profiles.includes(profile), 'Unknown profile');
  const prefix = `${product}-${version}-${profile}`;
  return [prefix + '-ota.bin', prefix + '-full.bin'];
}

function stage(version, profile, source, output) {
  const [otaName, fullName] = names(version, profile);
  const meta = JSON.parse(fs.readFileSync(join(source, 'firmware-profile.json')));
  const setup = profile === 'universal';
  assert.equal(meta.schemaVersion, 1);
  assert.equal(meta.product, product);
  assert.equal(meta.target, 'esp32s3');
  assert.equal(meta.boardProfileMode, setup ? 'setup' : 'fixed');
  assert.equal(meta.bootBoardId, setup ? '' : profile, 'Wrong hardware profile');

  const app = fs.readFileSync(join(source, product + '.bin'));
  const full = fs.readFileSync(join(source, product + '-full.bin'));
  assert.equal(inspectFirmwareImage(app, product).version, version, 'Wrong firmware version');
  const flash = JSON.parse(fs.readFileSync(join(source, 'flasher_args.json')));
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
  fs.mkdirSync(output, { recursive: true });
  fs.writeFileSync(join(output, otaName), app, { flag: 'wx' });
  fs.writeFileSync(join(output, fullName), full, { flag: 'wx' });
  console.log(otaName, fullName);
}

function publish(version, directory) {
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
    fs.appendFileSync(process.env.GITHUB_OUTPUT, `profiles=${JSON.stringify(profiles)}\n`);
  } else if (action === 'stage') stage(...args);
  else if (action === 'publish')
    publish(...args).catch((error) => {
      console.error(error);
      process.exitCode = 1;
    });
  else throw new Error('Choose prepare, stage or publish');
}

module.exports = { profiles, names, stage, publish, plan: channel.plan };
