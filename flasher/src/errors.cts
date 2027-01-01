/**
 * @file errors.cts
 * @brief Accessors for Node errors and values originating in a separate VM context.
 */

/** @brief Return a displayable message for an exception or an arbitrary thrown value. */
export function errorMessage(error: unknown): string {
  return error && typeof error === 'object' && 'message' in error
    ? String(error.message)
    : String(error);
}

/** @brief Read a native error code without assuming the value is an Error instance. */
export function errorCode(error: unknown): unknown {
  return error && typeof error === 'object' && 'code' in error ? error.code : undefined;
}

/** @brief Match the firmware CLI diagnostic and tell the renderer to discard a stale choice. */
export const portChangedMessage = 'USB-порт изменился. Выберите плату заново.';

/** @brief Stop the writer until the operator explicitly selects a connected device. */
export class PortSelectionError extends Error {}
