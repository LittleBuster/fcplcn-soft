/** @file Distinguish missing settings on first boot from failed filesystem lookups. */
import { lstatSync } from 'node:fs';

/** @brief Only ENOENT permits a store to initialize its defaults. */
export function storedFileInfo(path: string) {
  try {
    return lstatSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}
