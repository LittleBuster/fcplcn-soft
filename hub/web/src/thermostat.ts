/**
 * @file thermostat.ts
 * @brief Состояние регулирования и подтверждённое состояние выхода термостата.
 */
export const thermostatCaptions = {
  heating: 'Нагрев',
  cooling: 'Охлаждение',
  holding: 'Поддержание',
  waiting: 'Ожидаем датчик',
  off: 'Выключен',
  error: 'Ошибка термостата',
  unknown: 'Состояние неизвестно',
};
export type ThermostatState = keyof typeof thermostatCaptions;

/** @brief Подсветка нагрева требует свежего подтверждения выхода от PLC. */
export function thermostatState(
  item: Record<string, unknown>,
  fresh: boolean,
  moduleEnabled: boolean,
): ThermostatState {
  if (!fresh || typeof item.enabled !== 'boolean') return 'unknown';
  if (item.inhibited === true) return 'error';
  if (!moduleEnabled || !item.enabled) return 'off';
  if (
    typeof item.error === 'string' &&
    item.error &&
    (item.sensorAvailable === true || item.available === true || item.actual === null)
  )
    return 'error';
  if (item.available !== true || item.sensorAvailable === false || typeof item.actual !== 'boolean')
    return 'waiting';
  if (typeof item.state === 'boolean' && item.state !== item.actual) return 'error';
  if (!item.actual) return 'holding';
  return item.mode === 'cooling' ? 'cooling' : 'heating';
}
