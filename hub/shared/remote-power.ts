/**
 * @file remote-power.ts
 * @brief Identity and freshness contract for boiler protection power observations.
 */
export const REMOTE_BOILER_POWER_TOPIC = 'boiler-power';
export const REMOTE_BOILER_POWER_TTL_MS = 3000;

/** @brief Parse a PLC and line ID from a boiler protection reference. */
export function remotePowerReference(value: unknown): { deviceId: string; lineId: string } | null {
  if (typeof value !== 'string') return null;
  const match = /^(fcplcn-[A-Za-z0-9_-]{1,97})\/([A-Za-z0-9_-]{1,32})$/.exec(value);
  return match?.[0] === value ? { deviceId: match[1], lineId: match[2] } : null;
}
