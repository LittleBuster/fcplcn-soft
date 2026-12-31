/**
 * @file tile-layout.ts
 * @brief Stable pult channel IDs, independent of filters, page size and current PLC availability.
 */
import { isRecord } from './controller-items.js';

export interface TileLayout {
  order: string[];
  revision: number;
}

export const maxTileRevision = 2147483647;
const tileId =
  /^fcplcn-[\w-]{1,96}\/(lights|sockets|thermostats|meteo|irrigation|security|tanks|leaks|power|heating)\/[\w-]{1,32}$/;

/** @brief Validate the order and revision of a personal dashboard layout. */
export function isTileLayout(value: unknown): value is TileLayout {
  return (
    isRecord(value) &&
    Object.keys(value).length === 2 &&
    typeof value.revision === 'number' &&
    Number.isInteger(value.revision) &&
    value.revision >= 0 &&
    value.revision <= maxTileRevision &&
    Array.isArray(value.order) &&
    value.order.length <= 2048 &&
    value.order.every((id) => typeof id === 'string' && tileId.test(id)) &&
    new Set(value.order).size === value.order.length
  );
}
