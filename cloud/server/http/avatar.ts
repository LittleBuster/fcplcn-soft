/**
 * @file avatar.ts
 * @brief Authenticated avatar reads and replacements. Never accept filenames or remote URLs.
 */
import type { Authenticated } from '../auth.js';
import { decodeCameraJpeg } from '../camera-jpeg.js';
import { CloudError, only } from '../errors.js';
import type { CloudHomes } from '../users.js';
import { body, reply, type RequestContext } from './request.js';

const maxBytes = 48 * 1024;
const edge = 256;

/** Check the frame and scans of a client-generated JPEG without allocating decoded pixels. */
function isThumbnail(jpeg: Buffer) {
  const end = jpeg.length - 2; // The outer SOI and EOI are already verified.
  let frame = false;
  let scan = false;
  let quantization = false;
  let huffman = false;
  let offset = 2;
  while (offset < end) {
    if (jpeg[offset++] !== 0xff) return false;
    while (jpeg[offset] === 0xff) offset++;
    const marker = jpeg[offset++];
    if (offset + 2 > end) return false;
    const length = jpeg.readUInt16BE(offset);
    if (length < 2 || offset + length > end) return false;
    if (marker === 0xc0 || marker === 0xc1 || marker === 0xc2) {
      if (
        frame ||
        length < 11 ||
        length !== 8 + 3 * jpeg[offset + 7] ||
        jpeg[offset + 2] !== 8 ||
        jpeg.readUInt16BE(offset + 3) !== edge ||
        jpeg.readUInt16BE(offset + 5) !== edge
      )
        return false;
      frame = true;
    } else if (marker === 0xdb) quantization = length >= 67;
    else if (marker === 0xc4) huffman = length >= 20;
    else if (marker === 0xda) {
      if (!frame || !quantization || !huffman || length < 8 || length !== 6 + 2 * jpeg[offset + 2])
        return false;
      offset += length;
      const start = offset;
      // Skip stuffed bytes and restart markers until the next segment or the final EOI.
      while (offset < end) {
        if (jpeg[offset] !== 0xff) offset++;
        else if (jpeg[offset + 1] === 0 || (jpeg[offset + 1] & 0xf8) === 0xd0) offset += 2;
        else break;
      }
      if (offset === start) return false;
      scan = true;
      continue;
    } else if (marker !== 0xdd && marker !== 0xfe && (marker & 0xf0) !== 0xe0) return false;
    offset += length;
  }
  return scan && offset === end;
}

/** @brief Read or change the current account’s profile thumbnail. */
export async function avatarRoutes(
  { method, path, request, response }: RequestContext,
  homes: CloudHomes,
  { user }: Authenticated,
): Promise<boolean> {
  if (method !== 'GET' && method !== 'POST') return false;
  const target = /^\/api\/v1\/admin\/users\/([^/]+)\/avatar$/.exec(path)?.[1];
  if (!target && path !== '/api/v1/auth/avatar') return false;
  if (target && !user.isAdmin) throw new CloudError('Действие доступно администратору облака', 403);
  let image: Buffer | null | undefined;
  if (method === 'POST') {
    homes.auth.limiter.take('avatar:' + user.id, 60);
    const value = await body(request, 4 * Math.ceil(maxBytes / 3) + 128);
    if (!only(value, ['avatar'])) throw new CloudError('Некорректные поля аватара');
    if (value.avatar === null) image = null;
    else {
      image = decodeCameraJpeg(value.avatar, maxBytes);
      if (!image || !isThumbnail(image))
        throw new CloudError('Выберите изображение JPEG размером 256 × 256 до 48 КБ.');
    }
  }
  reply(response, 200, await homes.userAvatar(user.id, target, image));
  return true;
}
