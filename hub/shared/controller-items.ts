/**
 * @file controller-items.ts
 * @brief Names and records shared by consumers of PLC controller telemetry.
 */
type Row = Record<string, unknown>;

/** @brief Recognize a telemetry object and exclude arrays. */
export const isRecord = (value: unknown): value is Row =>
  Boolean(value && typeof value === 'object' && !Array.isArray(value));
/** @brief Keep only record entries from a controller item list. */
export const rows = (value: unknown): Row[] => (Array.isArray(value) ? value.filter(isRecord) : []);
/** @brief Clean and bound a display label with a fallback. */
export const text = (value: unknown, fallback = '') =>
  typeof value === 'string'
    ? value
        .replace(/[\x00-\x1f\x7f]/g, ' ')
        .trim()
        .slice(0, 96) || fallback
    : fallback;
/** @brief Prefer the configured item name, then its device-local ID. */
export const itemName = (item: Row) => text(item.name, text(item.id, 'Без имени'));
/** @brief Recognize both local and Modbus NTC10K probes. */
export const isNtcSensor = (item: Row) =>
  item.sensorType === 'ntc10k' ||
  (item.sensorType === 'modbus_rtu' && item.sensorModel === 'ntc10k');

// A tripped sensor also sets triggered during the entry countdown. Only legacy
// reports without a recognized phase need that flag to identify an alarm.
/** @brief Interpret a reported alarm phase with support for legacy triggered flags. */
export function securityPhase({ phase, triggered }: Row) {
  if (
    phase === 'armed' ||
    phase === 'disarmed' ||
    phase === 'entry_delay' ||
    phase === 'exit_delay' ||
    phase === 'alarm'
  )
    return phase;
  return triggered === true ? 'alarm' : null;
}

const securitySensorLabels = {
  door: 'Геркон двери',
  window: 'Геркон окна',
  hatch: 'Геркон люка',
  motion: 'Датчик движения',
};

/** Present legacy reed sensors as doors and keep the configured reed variants distinct. */
export function securitySensorPresentation(sensorType: unknown) {
  const icon =
    sensorType === 'window' || sensorType === 'hatch' || sensorType === 'motion'
      ? sensorType
      : 'door';
  return { icon, label: securitySensorLabels[icon] } as const;
}
