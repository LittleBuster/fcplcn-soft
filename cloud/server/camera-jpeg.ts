/**
 * @file camera-jpeg.ts
 * @brief Validate the encoded camera image before sending or persisting it in the cloud.
 */
/** @brief Decode a bounded camera snapshot and verify its JPEG envelope. */
export function decodeCameraJpeg(value: unknown, maximum: number): Buffer | undefined {
  if (typeof value !== 'string' || value.length > 4 * Math.ceil(maximum / 3)) return;
  const image = Buffer.from(value, 'base64');
  if (
    image.length < 4 ||
    image.length > maximum ||
    image.readUInt16BE(0) !== 0xffd8 ||
    image.readUInt16BE(image.length - 2) !== 0xffd9 ||
    image.toString('base64') !== value
  )
    return;
  return image;
}
