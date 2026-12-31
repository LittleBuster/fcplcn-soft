/**
 * @file remote-temperature.ts
 * @brief Local MQTT identity and freshness contract for remote Meteo sensors.
 */
export const REMOTE_TEMPERATURE_TOPIC = 'thermostat-temperature';
export const REMOTE_TEMPERATURE_VALID_MS = 3000;

/** A thermostat may use a Meteo item on another PLC with an unambiguous source ID. */
export function remoteMeteoReference(value: unknown): { deviceId: string; meteoId: string } | null {
  if (typeof value !== 'string') return null;
  const match = /^(fcplcn-[A-Za-z0-9_-]{1,97})\/([A-Za-z0-9_-]{1,32})$/.exec(value);
  return match?.[0] === value ? { deviceId: match[1], meteoId: match[2] } : null;
}
