/**
 * @file binary-fixture.cts
 * @brief Construct ESP32-S3 images for the Flasher and firmware release tests.
 */
'use strict';

const assert: typeof import('node:assert/strict') = require('node:assert/strict');
const { createHash }: typeof import('node:crypto') = require('node:crypto');
const { readFileSync }: typeof import('node:fs') = require('node:fs');
const { join }: typeof import('node:path') = require('node:path');
const { name: product } = require('../../config/product.json');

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

const fixture = { image, partitionTable, fullImage };
export type BinaryFixture = typeof fixture;
module.exports = fixture;
