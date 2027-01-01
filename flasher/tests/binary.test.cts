/**
 * @file binary.test.cts
 * @brief Regression tests for ESP image layout, identity and corruption checks.
 */
'use strict';
export type {};

const assert: typeof import('node:assert/strict') = require('node:assert/strict');
const { createHash }: typeof import('node:crypto') = require('node:crypto');
const { readFileSync }: typeof import('node:fs') = require('node:fs');
const {
  mkdir,
  mkdtemp,
  rm,
  truncate,
  writeFile,
}: typeof import('node:fs/promises') = require('node:fs/promises');
const { tmpdir }: typeof import('node:os') = require('node:os');
const { join }: typeof import('node:path') = require('node:path');
const test: typeof import('node:test') = require('node:test');
const { name: product } = require('../../config/product.json');
const { readBinary }: typeof import('../src/binary.cjs') = require('../.build/src/binary.cjs');

/** @brief Create a temporary image file and remove it after the test. */
async function fixture(t: import('node:test').TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'fcplcn-bin-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return async (data: Buffer, name = 'прошивка.bin') => {
    const file = join(dir, name);
    await writeFile(file, data);
    return file;
  };
}

/** @brief Assemble a synthetic ESP image with adjustable application metadata. */
function image({
  boot = false,
  name = product,
  version = '1.2.3',
  edit = () => {},
}: { boot?: boolean; name?: string; version?: string; edit?: (data: Buffer) => void } = {}) {
  const descriptor = Buffer.alloc(boot ? 80 : 256);
  if (boot) descriptor[0] = 0x50;
  else {
    descriptor.writeUInt32LE(0xabcd5432);
    descriptor.write(version, 16, 32);
    descriptor.write(name, 48, 32);
  }
  const entry = 0x40378000;
  const header = Buffer.alloc(24);
  header.set([0xe9, 2, 2, 0x4f]);
  header.writeUInt32LE(entry, 4);
  header.writeUInt16LE(9, 12);
  header[23] = 1;
  let checksum = 0xef;
  function segment(address: number, data: Buffer) {
    const record = Buffer.alloc(8);
    record.writeUInt32LE(address, 0);
    record.writeUInt32LE(data.length, 4);
    for (const byte of data) checksum ^= byte;
    return Buffer.concat([record, data]);
  }
  const contents = Buffer.concat([
    header,
    segment(boot ? 0x3fce2820 : 0x3c000020, descriptor),
    segment(entry, Buffer.from([1, 2, 3, 4])),
  ]);
  const trailer = Buffer.alloc(16 - (contents.length % 16));
  trailer[trailer.length - 1] = checksum;
  const data = Buffer.concat([contents, trailer]);
  edit(data);
  return Buffer.concat([data, createHash('sha256').update(data).digest()]);
}

// Generate the IDF records from the repository CSV so layout changes cannot silently drift.
/** @brief Build a test partition table matching the FCPLCn flash layout. */
function partitionTable() {
  const subtypes: Record<string, number> = {
    nvs: 2,
    ota: 0,
    phy: 1,
    ota_0: 0x10,
    ota_1: 0x11,
    spiffs: 0x82,
  };
  const csv = readFileSync(join(__dirname, '../../firmware/partitions.csv'), 'utf8');
  const table = Buffer.alloc(0xc00, 0xff);
  let offset = 0;
  for (const line of csv.trim().split(/\r?\n/)) {
    if (line.startsWith('#')) continue;
    const [label, type, subtype, start, size, flags] = line.split(',');
    assert.equal(flags, '');
    const record = Buffer.alloc(32);
    record.set([0xaa, 0x50, type === 'data' ? 1 : 0, subtypes[subtype]]);
    record.writeUInt32LE(Number(start), 4);
    record.writeUInt32LE(Number(size), 8);
    record.write(label, 12, 16);
    table.set(record, offset);
    offset += 32;
  }
  table.set([0xeb, 0xeb], offset);
  table.set(createHash('md5').update(table.subarray(0, offset)).digest(), offset + 16);
  return table;
}

/** @brief Assemble bootloader, partitions and application into a combined fixture. */
function fullImage(boot: Buffer, table: Buffer, app: Buffer) {
  const merged = Buffer.alloc(0x20000 + app.length, 0xff);
  merged.set(boot);
  merged.set(table, 0x8000);
  merged.set(app, 0x20000);
  return merged;
}

test('full and OTA images are identified by their bytes, preserving NVS and PHY data', async (t) => {
  const save = await fixture(t);
  const boot = image({ boot: true });
  const table = partitionTable();
  const app = image({ version: '0.1.0-base' });
  const merged = fullImage(boot, table, app);
  const application = [
    { offset: '0xf000', data: Buffer.alloc(0x2000, 0xff) },
    { offset: '0x20000', data: app },
  ];
  for (const [data, kind, name] of [
    [merged, 'full', product + '-full.bin'],
    [app, 'app', product + '.bin'],
    [app, 'app', product + '-1.0.0-kincony-b8-ota.bin'],
    [merged, 'full', 'прошивка-ota.BIN'],
    [app, 'app', 'прошивка-full.bin'],
  ] as const) {
    const result = await readBinary(await save(data, name));
    assert.equal(result.kind, kind);
    assert.equal(result.version, '0.1.0-base');
    assert.equal(result.name, name);
    assert.equal(result.size, data.length);
    assert.equal(result.sha256, createHash('sha256').update(data).digest('hex'));
    assert.deepEqual(
      result.segments,
      kind === 'app'
        ? application
        : [{ offset: '0x0', data: boot }, { offset: '0x8000', data: table }, ...application],
    );
  }
});

test('wrong product, descriptor, version and inconsistent ESP headers fail before flashing', async (t) => {
  const save = await fixture(t);
  assert.equal((await readBinary(await save(image()))).version, '1.2.3');
  for (const data of [
    image({ name: 'Other' }),
    image({ version: '0.0.0' }),
    image({ version: 'tooling-check' }),
    image({ version: '1.2.' + '3'.repeat(28) }),
    image({
      edit: (b) => {
        b[0] = 0;
      },
    }),
    image({
      edit: (b) => {
        b[1] = 17;
      },
    }),
    image({
      edit: (b) => {
        b[3] = 0x2f;
      },
    }),
    image({
      edit: (b) => {
        b[12] = 0;
      },
    }),
    image({
      edit: (b) => {
        b[23] = 0;
      },
    }),
    image({ edit: (b) => b.writeUInt32LE(0xffffffff, 28) }),
    image({ edit: (b) => b.writeUInt32LE(0, 4) }),
    image({
      edit: (b) => {
        b[32] = 0;
      },
    }),
    image({
      edit: (b) => {
        b[b.length - 1] ^= 1;
      },
    }),
    image().subarray(0, -1),
    Buffer.concat([image(), Buffer.from([0xff])]),
    image({ boot: true }),
  ])
    await assert.rejects(readBinary(await save(data)), /[А-Яа-я]/);
});

test('full images reject corrupted digests, shifted partitions, hidden payloads and incomplete files', async (t) => {
  const save = await fixture(t);
  const boot = image({ boot: true });
  const full = fullImage(boot, partitionTable(), image());
  for (const at of [
    12,
    boot.length - 1,
    boot.length,
    0x8004,
    0x80d0,
    0x8c00,
    0x9000,
    0xf000,
    0x11000,
    0x20000 + 12,
    full.length - 1,
  ]) {
    const data = Buffer.from(full);
    data[at] ^= 1;
    await assert.rejects(readBinary(await save(data)), /[А-Яа-я]/);
  }
  await assert.rejects(readBinary(await save(full.subarray(0, 0x20000))), /приложения/);
});

test('bounded reads reject wrong extensions, missing, empty, non-file and oversized inputs', async (t) => {
  const save = await fixture(t);
  const file = await save(Buffer.alloc(0));
  await assert.rejects(readBinary(file), /размером/);
  await assert.rejects(readBinary(file + '.bin'), /прочитать/);
  await assert.rejects(readBinary(await save(image(), 'firmware.elf')), /расширением/);
  const directory = file + '-dir.bin';
  await mkdir(directory);
  await assert.rejects(readBinary(directory), /[А-Яа-я]/);
  await truncate(file, 0x620001);
  await assert.rejects(readBinary(file), /размером/);
});
