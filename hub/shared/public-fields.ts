/**
 * @file public-fields.ts
 * @brief Copy explicitly selected scalar values across a public snapshot boundary.
 */
import { isRecord } from './controller-items.js';

/** @brief Accept only supported primitive field values. */
function scalar(value: unknown): boolean {
  return (
    value === null ||
    typeof value === 'string' ||
    typeof value === 'boolean' ||
    (typeof value === 'number' && Number.isFinite(value))
  );
}

/** @brief Copy explicitly selected fields from a record. */
export function publicFields<T extends object, K extends keyof T>(
  value: T,
  keys: readonly K[],
): Pick<T, K> {
  const selected = {} as Pick<T, K>;
  if (!isRecord(value)) return selected;
  for (const key of keys) {
    if (Object.hasOwn(value, key) && scalar(value[key])) selected[key] = value[key];
  }
  return selected;
}

/** @brief Project allowed fields across a list of records. */
export function publicRows<T, R>(value: readonly T[], project: (row: T) => R): R[] {
  if (!Array.isArray(value)) return [];
  const values: readonly T[] = value;
  return values.filter((row) => isRecord(row)).map(project);
}

/** @brief Retain allowed primitive values from a collection. */
export function publicValues<T>(value: readonly T[]): T[] {
  return Array.isArray(value) ? value.filter(scalar) : [];
}
