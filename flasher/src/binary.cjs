'use strict';

const { createHash } = require('node:crypto');
const { constants } = require('node:fs');
const { open } = require('node:fs/promises');
const path = require('node:path');

const project = process.resourcesPath && !process.defaultApp
  ? path.join(process.resourcesPath, 'project')
  : path.resolve(__dirname, '../..');
const { name: product } = require(path.join(project, 'config/product.json'));

const partitionOffset = 0x8000;
const partitionSize = 0xc00;
const otaDataSize = 0x2000;
const appOffset = 0x20000;
const appCapacity = 0x600000;
// ESP-IDF 6.1 partition-table.bin from firmware/partitions.csv, including its
// checksum record and erased padding. Only this layout permits the writes below.
const partitionHash = 'c7ade61a37bfa84419c1f2db6c3b64a49d7c71c3026f08d6f7f4d821fe98de99';
const digest = (data) => createHash('sha256').update(data).digest();

async function readFile(filePath) {
  if (typeof filePath !== 'string' || path.extname(filePath).toLowerCase() !== '.bin')
    throw new Error('Выберите файл прошивки с расширением .bin.');
  // Keep the read bounded even if the file grows between stat and read.
  const file = await open(filePath, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || !stat.size || stat.size > appOffset + appCapacity)
      throw new Error('Выберите непустой файл .bin размером не более 6 МиБ и 128 КиБ.');
    const data = Buffer.alloc(stat.size + 1);
    let offset = 0;
    while (offset < data.length) {
      const { bytesRead } = await file.read(data, offset, data.length - offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    if (offset !== stat.size) throw new Error('Файл изменился во время чтения. Выберите его заново.');
    return data.subarray(0, offset);
  } finally {
    await file.close();
  }
}

// Both the second-stage bootloader and the application use the ESP image format.
// The bootloader is followed by FF padding, so derive its exact size from the segments.
function imageSize(image, bootloader) {
  const label = bootloader ? 'загрузчика' : 'приложения';
  const invalid = () => new Error(`Повреждён заголовок или сегменты ${label} для ESP32-S3.`);
  if (
    image.length < 32 || image[0] !== 0xe9 || image.readUInt16LE(12) !== 9 ||
    image[1] < 1 || image[1] > 16 || image[23] !== 1 ||
    image.readUInt32LE(28) < (bootloader ? 80 : 256)
  ) throw invalid();
  if (image[2] !== 2 || image[3] !== 0x4f)
    throw new Error('Нужен образ для ESP32-S3 с заголовком Flash DIO, 16 МБ, 80 МГц.');

  const entry = image.readUInt32LE(4);
  let executable = false;
  let offset = 24;
  let checksum = 0xef;
  for (let i = 0; i < image[1]; i++) {
    if (offset + 8 > image.length) throw invalid();
    const address = image.readUInt32LE(offset);
    const length = image.readUInt32LE(offset + 4);
    offset += 8;
    if (length % 4 || length > image.length - offset || address + length > 0x100000000)
      throw invalid();
    const iram = address >= 0x40370000 && address + length <= 0x403e0000;
    const irom = !bootloader && address >= 0x42000000 && address + length <= 0x44000000;
    if ((iram || irom) && entry >= address && entry < address + length) executable = true;
    const end = offset + length;
    while (offset < end) checksum ^= image[offset++];
  }
  // ESP-IDF stores the XOR in the last byte of a 16-byte block, then SHA-256.
  const end = offset + 16 - (offset % 16);
  if (!executable || end + 32 > image.length) throw invalid();
  if (image[end - 1] !== checksum || !digest(image.subarray(0, end)).equals(image.subarray(end, end + 32)))
    throw new Error(`Не совпала контрольная сумма ${label}. Загрузите прошивку заново.`);
  return end + 32;
}

function applicationVersion(app) {
  if (app.length > appCapacity)
    throw new Error('Размер приложения превышает объём раздела OTA 6 МиБ.');
  if (imageSize(app, false) !== app.length)
    throw new Error('После приложения обнаружены лишние данные.');
  if (app.readUInt32LE(32) !== 0xabcd5432 || !app.subarray(80, 112).equals(field(product)))
    throw new Error(`Выберите прошивку ${product} для ESP32-S3.`);
  const version = app.subarray(48, 80).toString('utf8').split('\0')[0];
  if (
    version.length >= 32 || version === '0.0.0' ||
    !/^\d+\.\d+\.\d+(?:-base)?$/.test(version) || !app.subarray(48, 80).equals(field(version))
  ) throw new Error(`Некорректная версия прошивки ${product}.`);
  return version;
}

function field(value) {
  const data = Buffer.alloc(32);
  data.write(value);
  return data;
}

async function readBinary(filePath) {
  const file = await readFile(filePath).catch((error) => {
    if (!error.code) throw error;
    throw new Error('Не удалось прочитать файл прошивки. Проверьте путь и права доступа.', { cause: error });
  });
  const full = file.length > 32 && file[32] === 0x50; // esp_bootloader_desc_t.magic_byte
  const segments = [];
  if (full) {
    const bootSize = imageSize(file.subarray(0, partitionOffset), true);
    const table = file.subarray(partitionOffset, partitionOffset + partitionSize);
    if (digest(table).toString('hex') !== partitionHash)
      throw new Error(`Таблица разделов не соответствует разметке ${product} для Flash 16 МБ.`);
    const erased = (byte) => byte === 0xff;
    if (!file.subarray(bootSize, partitionOffset).every(erased) ||
        !file.subarray(partitionOffset + partitionSize, appOffset).every(erased))
      throw new Error('В промежутках полного образа обнаружены посторонние данные.');
    segments.push(
      { offset: '0x0', data: file.subarray(0, bootSize) },
      { offset: '0x8000', data: table },
    );
  }
  const app = full ? file.subarray(appOffset) : file;
  const version = applicationVersion(app);
  // Select OTA_0 on the next boot. Never write the merged image across NVS or PHY data.
  segments.push(
    { offset: '0xf000', data: Buffer.alloc(otaDataSize, 0xff) },
    { offset: '0x20000', data: app },
  );
  return {
    name: path.basename(filePath),
    size: file.length,
    kind: full ? 'full' : 'app',
    version,
    sha256: digest(file).toString('hex'),
    segments,
  };
}

module.exports = { readBinary };
