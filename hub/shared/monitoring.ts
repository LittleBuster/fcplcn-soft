/**
 * @file monitoring.ts
 * @brief Read-only Power and Heating status for the LAN and cloud panels.
 */
import { isRecord } from './controller-items.js';

type ObservedState = boolean | null;

const temperatureFields = [
  'supplyTemperatureC',
  'returnTemperatureC',
  'pumpSupplyTemperatureC',
  'pumpReturnTemperatureC',
] as const;
type HeatingProbeReadings = Partial<Record<(typeof temperatureFields)[number], number | null>>;

export interface FloorTemperatureView {
  id: string;
  name: string;
  temperatureC: number | null;
}

export interface HeatingMonitorState extends HeatingProbeReadings {
  enabled: boolean;
  boilerAssigned: boolean;
  pumpAssigned: boolean;
  boilerActual: ObservedState;
  pumpActual: ObservedState;
  sceneControl?: true;
  revision?: number;
  /** Omitted by PLC firmware that does not publish per-zone floor observations. */
  floorTemperatures?: FloorTemperatureView[];
}

export interface PowerLineView {
  id: string;
  name: string;
  phasePresent: ObservedState[];
}

export interface DeviceMonitoringView {
  heating?: HeatingMonitorState & { fresh: boolean };
  power?: { fresh: boolean; enabled: boolean; items: PowerLineView[] };
}

/** @brief Check a reported state including unavailable observations. */
function isObservedState(value: unknown): value is ObservedState {
  return value === null || typeof value === 'boolean';
}

/** @brief Extract a validated temperature probe reading. */
function probeReading(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/** @brief Check the fields used for one monitoring display row. */
function validDisplayRow(id: unknown, name: unknown): id is string {
  return (
    typeof id === 'string' &&
    id.length >= 1 &&
    id.length <= 32 &&
    !/[^a-zA-Z0-9_-]/.test(id) &&
    typeof name === 'string' &&
    name.length <= 128 &&
    !/[\x00-\x1f\x7f]/.test(name)
  );
}

/** @brief Collect reported floor probe temperatures. */
function floorTemperatures(value: unknown, fresh: boolean): FloorTemperatureView[] | undefined {
  if (!Array.isArray(value)) return;
  const result: FloorTemperatureView[] = [];
  const ids = new Set<string>();
  for (const row of value.slice(0, 16)) {
    if (!isRecord(row)) continue;
    const { id, name, temperatureC } = row;
    if (typeof name !== 'string' || !validDisplayRow(id, name) || ids.has(id)) continue;
    ids.add(id);
    result.push({ id, name, temperatureC: fresh ? probeReading(temperatureC) : null });
  }
  return result;
}

/** Project actual feedback without publishing physical relay assignments or protection settings. */
export function heatingMonitorState(value: unknown, fresh = true): HeatingMonitorState | undefined {
  if (!isRecord(value)) return;
  const { enabled, boilerAssigned, pumpAssigned, boilerActual, pumpActual } = value;
  if (
    typeof enabled !== 'boolean' ||
    typeof boilerAssigned !== 'boolean' ||
    typeof pumpAssigned !== 'boolean' ||
    !isObservedState(boilerActual) ||
    !isObservedState(pumpActual)
  )
    return;
  const temperatures: HeatingProbeReadings = {};
  for (const key of temperatureFields) {
    if (Object.hasOwn(value, key)) temperatures[key] = fresh ? probeReading(value[key]) : null;
  }
  const floors = floorTemperatures(value.floorTemperatures, fresh);
  const revision = value.revision;
  return {
    enabled,
    boilerAssigned,
    pumpAssigned,
    boilerActual: fresh && boilerAssigned ? boilerActual : null,
    pumpActual: fresh && pumpAssigned ? pumpActual : null,
    ...temperatures,
    ...(floors && { floorTemperatures: floors }),
    ...(value.sceneControl === true &&
      typeof revision === 'number' &&
      Number.isInteger(revision) &&
      revision >= 1 &&
      revision <= 0xffff_ffff && { sceneControl: true, revision }),
  };
}

/** Copy only display fields and clear observations whenever their connection or source is stale. */
export function projectPublicMonitoring(
  value: unknown,
  online: boolean,
): DeviceMonitoringView | undefined {
  if (!isRecord(value)) return;
  const result: DeviceMonitoringView = {};
  if (isRecord(value.heating) && typeof value.heating.fresh === 'boolean') {
    const fresh = online && value.heating.fresh;
    const heating = heatingMonitorState(value.heating, fresh);
    if (heating) result.heating = { ...heating, fresh };
  }
  const power = value.power;
  if (
    isRecord(power) &&
    typeof power.fresh === 'boolean' &&
    typeof power.enabled === 'boolean' &&
    Array.isArray(power.items)
  ) {
    const fresh = online && power.fresh;
    const items: PowerLineView[] = [];
    const ids = new Set<string>();
    for (const item of power.items.slice(0, 16)) {
      if (!isRecord(item)) continue;
      const { id, name, phasePresent } = item;
      if (
        typeof name !== 'string' ||
        !validDisplayRow(id, name) ||
        ids.has(id) ||
        !Array.isArray(phasePresent) ||
        (phasePresent.length !== 1 && phasePresent.length !== 3) ||
        !phasePresent.every(isObservedState)
      )
        continue;
      ids.add(id);
      items.push({
        id,
        name,
        phasePresent: phasePresent.map((phase) => (fresh && power.enabled ? phase : null)),
      });
    }
    result.power = { fresh, enabled: power.enabled, items };
  }
  return result.power || result.heating ? result : undefined;
}
