/**
 * @file water.ts
 * @brief Capture and execute one-time valve actions without resetting a leak alarm.
 */
import { rows } from '../../shared/controller-items.js';
import { leakStatus, validCloseSequence, validLeakRevision } from '../../shared/leaks.js';
import type { DeviceView, SceneActionResult } from '../../shared/types.js';
import type { EngineSnapshot, HubEngine } from '../../src/engine-types.js';
import {
  performServiceAction,
  sameConnection,
  type PlannedTarget,
  type TargetBlock,
} from './service-action.js';
import { readable } from './validation.js';

/** @brief Keep missing PLCs visible in the outcome even before any zones have been reported. */
export function missingWaterReport(snapshot: EngineSnapshot): string | null {
  const { unconfirmedLeakPlcs } = snapshot;
  if (unconfirmedLeakPlcs === null) return 'Список ПЛК защиты от протечек недоступен';
  if (!unconfirmedLeakPlcs?.length) return null;
  const [id] = unconfirmedLeakPlcs;
  const name = readable(snapshot.devices.find((device) => device.id === id)?.name, id, 128);
  return `${name}: нет свежего состояния защиты от протечек`;
}

/** An active or latched alarm in any known zone blocks every automatic opening. */
function openingBlock(snapshot: EngineSnapshot): TargetBlock | null {
  const missing = missingWaterReport(snapshot);
  let unavailable: TargetBlock | null = missing
    ? { status: 'unavailable', error: `Открытие воды заблокировано. ${missing}` }
    : null;
  for (const device of snapshot.devices) {
    const module = device.controllers.leaks;
    const zones = rows(module?.data.items);
    for (const zone of zones) {
      const status = leakStatus(zone, true, true);
      if (status.alarm || status.sensors.some((sensor) => sensor.latched === true))
        return {
          status: 'rejected',
          error: `Открытие воды заблокировано. ${readable(device.name, device.id, 128)} · ${readable(zone.name, String(zone.id), 128)}: протечка зафиксирована`,
        };
      if (
        module?.data.enabled === true &&
        (!device.online ||
          !module.fresh ||
          !status.dry ||
          zone.available !== true ||
          typeof zone.valveOpen !== 'boolean' ||
          zone.error)
      )
        unavailable ??= {
          status: 'unavailable',
          error: `Открытие воды заблокировано. ${readable(device.name, device.id, 128)} · ${readable(zone.name, String(zone.id), 128)}: нет подтверждения исправной защиты и сухих датчиков`,
        };
    }
  }
  return unavailable;
}

/** Only the whole-house "away" action closes every known valve regardless of its wiring. */
function requiresValveRevision(result: SceneActionResult) {
  return result.value || result.source === 'configured';
}

/** @brief Resolve the leak protection block for a water action. */
function targetBlock(
  snapshot: EngineSnapshot,
  device: DeviceView | undefined,
  target: PlannedTarget,
  houseBlock: TargetBlock | null,
): TargetBlock | undefined {
  const { result } = target;
  const module = device?.controllers.leaks;
  if (!module?.fresh || !sameConnection(snapshot, device, target))
    return { status: 'unavailable', error: 'Связь с ПЛК отсутствует или изменилась после запуска' };
  const zone = rows(module.data.items).find(({ id }) => id === result.itemId);
  if (!zone) return { status: 'unavailable', error: 'Зона защиты от протечек больше не найдена' };
  if (!device?.management?.supported)
    return { status: 'unavailable', error: 'ПЛК не поддерживает управление краном через хаб' };
  if (result.value && module.data.enabled !== true)
    return { status: 'skipped', error: 'Открытие пропущено. Защита от протечек выключена' };
  if (
    requiresValveRevision(result) &&
    (!validLeakRevision(target.revision) || module.data.revision !== target.revision)
  )
    return { status: 'rejected', error: 'Настройки зоны изменились или ревизия недоступна' };
  if (!result.value) return;
  const sequence = zone.closeSequence;
  if (sequence !== undefined && !validCloseSequence(sequence))
    return { status: 'unavailable', error: 'Счётчик перекрытий крана недоступен или исчерпан' };
  // Legacy PLCs only report relay state. Never reopen a valve observed closing during this run.
  if (
    !target.valve ||
    target.valve.closeSequence !== sequence ||
    (target.valve.wasOpen && zone.valveOpen === false)
  )
    return {
      status: 'unavailable',
      error: 'Кран перекрыт после запуска сценария. Открытие отменено',
    };
  return houseBlock ?? undefined;
}

/** @brief Capture the zone and its wiring at the start of the run. */
export function planWaterTarget(
  snapshot: EngineSnapshot,
  device: DeviceView | undefined,
  result: SceneActionResult,
  houseBlock = result.value ? openingBlock(snapshot) : null,
): PlannedTarget {
  const data = device?.controllers.leaks?.data;
  const zone = rows(data?.items).find(({ id }) => id === result.itemId);
  const target: PlannedTarget = {
    result,
    bootId: device?.bootId ?? null,
    connectionGeneration: device?.connectionGeneration,
    revision: data?.revision,
    valve: { wasOpen: zone?.valveOpen === true, closeSequence: zone?.closeSequence },
  };
  const blocked = targetBlock(snapshot, device, target, houseBlock);
  if (blocked) Object.assign(result, blocked);
  return target;
}

/** @brief Plan water actions using the required leak protection reports. */
export function planWater(snapshot: EngineSnapshot, open: boolean): PlannedTarget[] {
  const houseBlock = open ? openingBlock(snapshot) : null;
  return snapshot.devices.flatMap((device) => {
    const module = device.controllers.leaks;
    return rows(module?.data.items).map((zone) => {
      const itemId = String(zone.id);
      const result: SceneActionResult = {
        id: `water:${device.id}:${itemId}`,
        deviceId: device.id,
        deviceName: readable(device.name, device.id, 128),
        controller: 'leaks',
        itemId,
        itemName: readable(zone.name, itemId, 128),
        value: open,
        source: 'water',
        status: 'pending',
        error: null,
      };
      return planWaterTarget(snapshot, device, result, houseBlock);
    });
  });
}

/** Recheck the captured connection and the house interlock at actual dispatch. */
export function operateWater(
  engine: HubEngine,
  target: PlannedTarget,
  live: () => boolean,
  cancelled: WeakSet<SceneActionResult>,
) {
  const { result, revision } = target;
  const checkRevision = requiresValveRevision(result);
  const closeSequence = target.valve?.closeSequence;
  return performServiceAction(
    engine,
    target,
    live,
    '/controllers/leaks/valve',
    {
      id: result.itemId,
      open: result.value,
      ...(checkRevision && { baseRevision: revision, automatic: true }),
      ...(result.value && closeSequence !== undefined && { closeSequence }),
    },
    (snapshot, device) =>
      cancelled.has(result)
        ? { status: 'unavailable', error: 'Открытие отменено по команде ручного перекрытия воды' }
        : targetBlock(snapshot, device, target, result.value ? openingBlock(snapshot) : null),
    (data) => {
      const item = rows(data.items).find(({ id }) => id === result.itemId);
      return (
        item?.valveOpen === result.value &&
        (!checkRevision || data.revision === revision) &&
        (!result.value || (item.latched === false && item.closeSequence === closeSequence))
      );
    },
    'ПЛК не подтвердил состояние реле крана',
  );
}
