/**
 * @file errors.ts
 * @brief Bounded public failures; internal/database/provider exceptions stay out of responses.
 */
/** @brief Associate a public cloud failure with its HTTP response code. */
export class CloudError extends Error {
  /** @brief Use HTTP 400 for public errors unless the caller supplies another status. */
  constructor(
    message: string,
    readonly statusCode = 400,
  ) {
    super(message);
    this.name = 'CloudError';
  }
}
/** @brief Require a JSON object at the request boundary. */
export const object = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
/** @brief Reject fields outside the operation’s accepted keys. */
export const only = (value: Record<string, unknown>, keys: string[]) =>
  Object.keys(value).every((key) => keys.includes(key));
/** @brief Validate the requested resource identifier. */
export const uuid = (value: unknown): value is string =>
  typeof value === 'string' &&
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
/** @brief Normalize a user-facing label within the allowed length. */
export function label(value: unknown, maximum = 96): value is string {
  return (
    typeof value === 'string' &&
    Boolean(value.trim()) &&
    Buffer.byteLength(value) <= maximum &&
    !/[\x00-\x1f\x7f]/.test(value)
  );
}
/** @brief Normalize an email address before using it for an account or invitation. */
export function email(value: unknown): string {
  if (typeof value !== 'string' || value.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value))
    throw new CloudError('Укажите корректный email');
  return value.trim().toLowerCase();
}
