/**
 * @file validation.ts
 * @brief Shared scene identifier, text and validation errors.
 */
/** @brief A visible validation, concurrency or storage refusal for the local API. */
export class SceneError extends Error {
  readonly statusCode: number;
  /** @brief Expose the scene failure status to both scene callers and HTTP handlers. */
  constructor(
    message: string,
    readonly status = 409,
  ) {
    super(message);
    this.name = 'SceneError';
    this.statusCode = status;
  }
}

/** @brief Require a structured scene field. */
export function object(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** @brief Check a bounded scene string. */
export function text(value: unknown, maximum: number): value is string {
  return (
    typeof value === 'string' &&
    Buffer.byteLength(value) <= maximum &&
    !/[\x00-\x1f\x7f]/.test(value)
  );
}

/** @brief Validate a scene or target identifier. */
export function identifier(value: unknown, maximum = 64): value is string {
  return (
    text(value, maximum) &&
    /^[a-zA-Z0-9_-]+$/.test(value) &&
    !['__proto__', 'prototype', 'constructor'].includes(value)
  );
}

/** @brief Validate a scene configuration revision. */
export function revision(value: unknown): value is number {
  return Number.isInteger(value) && (value as number) >= 1 && (value as number) <= 0xffff_ffff;
}

/** @brief Reject unsupported scene keys. */
export function only(value: Record<string, unknown>, fields: string[]): boolean {
  return Object.keys(value).every((key) => fields.includes(key));
}

/** @brief Bound external diagnostic/label strings before retaining them in the run journal. */
export function readable(value: unknown, fallback: string, maximum = 512): string {
  if (typeof value !== 'string') return fallback;
  let result = '';
  for (const letter of value.replace(/[\x00-\x1f\x7f]/g, ' ')) {
    if (Buffer.byteLength(result + letter) > maximum) break;
    result += letter;
  }
  return result || fallback;
}
