/**
 * @file binary.cts
 * @brief Validation and segmentation of FCPLCn ESP32-S3 application and full flash images.
 */
'use strict';

import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import type { BinaryInfo, FirmwareImage } from './contracts.cjs';
import path from 'node:path';

const project =
  process.resourcesPath && !process.defaultApp
    ? path.join(process.resourcesPath, 'project')
    : path.resolve(__dirname, '../../..');
const { name: product } = require(path.join(project, 'config/product.json'));

const {
  inspectBinary,
  maxSize,
}: import('./binary-image.cjs').BinaryImage = require('./binary-image.cjs');

/** @brief Read only a regular file within the supported flash size limit. */
async function readFile(filePath: string) {
  if (typeof filePath !== 'string' || path.extname(filePath).toLowerCase() !== '.bin')
    throw new Error('Выберите файл прошивки с расширением .bin.');
  // Keep the read bounded even if the file grows between stat and read.
  const file = await open(filePath, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || !stat.size || stat.size > maxSize)
      throw new Error('Выберите непустой файл .bin размером не более 6 МиБ и 128 КиБ.');
    const data = Buffer.alloc(stat.size + 1);
    let offset = 0;
    while (offset < data.length) {
      const { bytesRead } = await file.read(data, offset, data.length - offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    if (offset !== stat.size)
      throw new Error('Файл изменился во время чтения. Выберите его заново.');
    return data.subarray(0, offset);
  } finally {
    await file.close();
  }
}

/** @brief Recognize the image layout and expose only segments that are safe to write. */
async function readBinary(filePath: string): Promise<BinaryInfo & FirmwareImage> {
  const file = await readFile(filePath).catch((error) => {
    if (!error.code) throw error;
    throw new Error('Не удалось прочитать файл прошивки. Проверьте путь и права доступа.', {
      cause: error,
    });
  });
  return {
    name: path.basename(filePath),
    size: file.length,
    sha256: createHash('sha256').update(file).digest('hex'),
    ...inspectBinary(file, product),
  };
}

export { readBinary };
