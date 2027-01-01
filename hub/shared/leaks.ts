/**
 * @file leaks.ts
 * @brief PLC-owned water protection telemetry and display state.
 */
import { isRecord, rows } from './controller-items.js';

/** @brief Recognize a leak protection channel ID. */
const id = (value: unknown) => typeof value === 'string' && /^[a-zA-Z0-9_-]{1,32}$/.test(value);
/** @brief Check a sensor or zone display label. */
const name = (value: unknown) =>
  typeof value === 'string' &&
  value.trim().length > 0 &&
  value.length <= 64 &&
  !/[\x00-\x1f\x7f]/.test(value);
/** @brief Validate optional valve feedback. */
const feedback = (value: unknown) => value === null || typeof value === 'boolean';

/** @brief Check a leak configuration revision. */
export function validLeakRevision(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 0xffffffff;
}

/** @brief Check zone, sensor and valve telemetry before display. */
export function validLeakTelemetry(item: Record<string, unknown>): boolean {
  if (
    typeof item.relayId !== 'string' ||
    !/^rly-\d+\/\d+$/.test(item.relayId) ||
    typeof item.latched !== 'boolean' ||
    typeof item.available !== 'boolean' ||
    !feedback(item.valveOpen) ||
    (item.error !== null && (typeof item.error !== 'string' || item.error.length > 512)) ||
    !Array.isArray(item.sensors) ||
    item.sensors.length < 1 ||
    item.sensors.length > 16
  )
    return false;
  const ids = new Set<string>();
  const inputs = new Set<string>();
  for (const sensor of item.sensors) {
    if (
      !isRecord(sensor) ||
      !id(sensor.id) ||
      !name(sensor.name) ||
      typeof sensor.inputId !== 'string' ||
      !/^in-\d+\/\d+$/.test(sensor.inputId) ||
      (sensor.contact !== 'no' && sensor.contact !== 'nc') ||
      !feedback(sensor.wet) ||
      (sensor.latched !== undefined && typeof sensor.latched !== 'boolean') ||
      ids.has(String(sensor.id)) ||
      inputs.has(sensor.inputId)
    )
      return false;
    ids.add(String(sensor.id));
    inputs.add(sensor.inputId);
  }
  // An energized relay can still be reported during a failed safety write.
  return true;
}

/** @brief Summarize confirmed leak and valve state for the user. */
export function leakStatus(item: Record<string, unknown>, fresh: boolean, enabled: boolean) {
  const sensors = rows(item.sensors);
  const wet = fresh && sensors.some((sensor) => sensor.wet === true);
  const alarm = wet || (fresh && item.latched === true);
  const dry = fresh && sensors.length > 0 && sensors.every((sensor) => sensor.wet === false);
  const canOpen = enabled && dry && item.available === true && item.valveOpen === false;
  const caption = !fresh
    ? 'Нет свежих данных'
    : wet
      ? 'Обнаружена протечка'
      : alarm
        ? 'Тревога зафиксирована'
        : !enabled
          ? 'Защита выключена'
          : !dry || item.available !== true
            ? 'Проверьте датчики и кран'
            : 'Датчики сухие';
  return { sensors, wet, alarm, dry, canOpen, caption };
}
