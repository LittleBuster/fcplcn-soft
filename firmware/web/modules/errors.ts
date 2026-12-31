/**
 * @file errors.ts
 * @brief Error handling shared by service page requests.
 */
/** @brief Preserve the status code from an API error and normalize exceptions from browser APIs. */
export function serviceError(cause: unknown): Error & { status?: number } {
  return cause instanceof Error ? cause : new Error(String(cause));
}
