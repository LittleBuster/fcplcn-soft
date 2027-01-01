/**
 * @file water.ts
 * @brief Capture and execute one-time valve actions without resetting a leak alarm.
 */
import { rows } from '../../shared/controller-items.js';
import { leakStatus, validLeakRevision } from '../../shared/leaks.js';
import type { DeviceView, SceneActionResult } from '../../shared/types.js';
import type { EngineSnapshot, HubEngine } from '../../src/engine-types.js';
import {
  performServiceAction,
  sameConnection,
  type PlannedTarget,
  type TargetBlock,
} from './service-action.js';
import { readable } from './validation.js';

/** An active or latched alarm in any known zone blocks every automatic opening. */
function openingBlock(snapshot: EngineSnapshot): TargetBlock | undefined {
  let unavailable: TargetBlock | undefined;
  const { unconfirmedLeakPlcs } = snapshot;
  if (unconfirmedLeakPlcs === null) {
    unavailable = {
      status: 'unavailable',
      error: 'Открытие воды заблокировано. Список ПЛК защиты от протечек недоступен',
    };
  } else if (unconfirmedLeakPlcs?.length) {
    const [id] = unconfirmedLeakPlcs;
    const name = readable(snapshot.devices.find((device) => device.id === id)?.name, id, 128);
    unavailable = {
      status: 'unavailable',
      error: `Открытие воды заблокировано. ${name}: нет свежего состояния защиты от протечек`,
    };
  }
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

/** @brief Resolve the leak protection block for a water action. */
function targetBlock(
  snapshot: EngineSnapshot,
  device: DeviceView | undefined,
  target: PlannedTarget,
  houseBlock?: TargetBlock,
): TargetBlock | undefined {
  const { result } = target;
  const module = device?.controllers.leaks;
  if (!module?.fresh || !sameConnection(snapshot, device, target))
    return { status: 'unavailable', error: 'Связь с ПЛК отсутствует или изменилась после запуска' };
  if (!rows(module.data.items).some(({ id }) => id === result.itemId))
    return { status: 'unavailable', error: 'Зона защиты от протечек больше не найдена' };
  if (!device?.management?.supported)
    return { status: 'unavailable', error: 'ПЛК не поддерживает управление краном через хаб' };
  if (!result.value) return;
  if (module.data.enabled !== true)
    return { status: 'skipped', error: 'Открытие пропущено. Защита от протечек выключена' };
  if (!validLeakRevision(target.revision) || module.data.revision !== target.revision)
    return { status: 'rejected', error: 'Настройки зоны изменились или ревизия недоступна' };
  return houseBlock;
}

/** @brief Validate the selected water target and its current protection state. */
export function checkWaterTarget(
  snapshot: EngineSnapshot,
  device: DeviceView | undefined,
  target: PlannedTarget,
) {
  return targetBlock(
    snapshot,
    device,
    target,
    target.result.value ? openingBlock(snapshot) : undefined,
  );
}

/** @brief Plan water actions using the required leak protection reports. */
export function planWater(snapshot: EngineSnapshot, open: boolean): PlannedTarget[] {
  const houseBlock = open ? openingBlock(snapshot) : undefined;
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
      const target: PlannedTarget = {
        result,
        bootId: device.bootId,
        connectionGeneration: device.connectionGeneration,
        revision: module?.data.revision,
      };
      const blocked = targetBlock(snapshot, device, target, houseBlock);
      if (blocked) Object.assign(result, blocked);
      return target;
    });
  });
}

/** Recheck the captured connection and the house interlock at actual dispatch. */
export function operateWater(engine: HubEngine, target: PlannedTarget, live: () => boolean) {
  const { result, revision } = target;
  return performServiceAction(
    engine,
    target,
    live,
    '/controllers/leaks/valve',
    {
      id: result.itemId,
      open: result.value,
      ...(result.value && { baseRevision: revision, automatic: true }),
    },
    (snapshot, device) => checkWaterTarget(snapshot, device, target),
    (data) => {
      const item = rows(data.items).find(({ id }) => id === result.itemId);
      return (
        item?.valveOpen === result.value &&
        (!result.value || (data.revision === revision && item.latched === false))
      );
    },
    'ПЛК не подтвердил состояние реле крана',
  );
}
