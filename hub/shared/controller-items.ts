/** @file Names and records shared by consumers of PLC controller telemetry. */
type Row = Record<string, unknown>;

export const isRecord = (value: unknown): value is Row =>
  Boolean(value && typeof value === 'object' && !Array.isArray(value));
export const rows = (value: unknown): Row[] => (Array.isArray(value) ? value.filter(isRecord) : []);
export const text = (value: unknown, fallback = '') =>
  typeof value === 'string'
    ? value
        .replace(/[\x00-\x1f\x7f]/g, ' ')
        .trim()
        .slice(0, 96) || fallback
    : fallback;
export const itemName = (item: Row) => text(item.name, text(item.id, 'Без имени'));
