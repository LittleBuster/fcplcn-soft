/**
 * @file deferred.ts
 * @brief Explicit promise gates for controlling asynchronous test ordering.
 */
/** @brief Return a promise with its resolver so tests can coordinate asynchronous steps. */
export function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((accept) => {
    resolve = accept;
  });
  return { promise, resolve };
}
