/**
 * @file heating.ts
 * @brief Apply Heating permission without writing assigned relays or protection settings.
 */
import type { DeviceView } from '../../shared/types.js';
import type { EngineSnapshot, HubEngine } from '../../src/engine-types.js';
import {
  performServiceAction,
  sameConnection,
  type PlannedTarget,
  type TargetBlock,
} from './service-action.js';
import { revision } from './validation.js';

/** @brief Verify that a heating scene target is available on the PLC. */
export function checkHeatingTarget(
  snapshot: EngineSnapshot,
  device: DeviceView | undefined,
  target: PlannedTarget,
): TargetBlock | undefined {
  const heating = device?.monitoring?.heating;
  if (!heating?.fresh || !sameConnection(snapshot, device, target))
    return {
      status: 'unavailable',
      error: 'Нет свежих данных отопления или связь с ПЛК изменилась',
    };
  if (!heating.sceneControl || !heating.boilerAssigned || !device?.management?.supported)
    return {
      status: 'unavailable',
      error: 'Отопление не настроено или ПЛК ещё не поддерживает управление из сценария',
    };
  if (!revision(target.revision) || heating.revision !== target.revision)
    return { status: 'rejected', error: 'Настройки отопления изменились после запуска сценария' };
}

/** @brief Send the requested high-level heating state to the PLC. */
export function operateHeating(engine: HubEngine, target: PlannedTarget, live: () => boolean) {
  const { result, revision: baseRevision } = target;
  let pumpAssigned = false;
  return performServiceAction(
    engine,
    target,
    live,
    '/controllers/heating/enabled',
    { value: result.value, baseRevision },
    (snapshot, device) => {
      pumpAssigned = device?.monitoring?.heating?.pumpAssigned === true;
      return checkHeatingTarget(snapshot, device, target);
    },
    (data) =>
      revision(baseRevision) &&
      revision(data.revision) &&
      (data.revision === baseRevision || data.revision === baseRevision + 1) &&
      data.enabled === result.value &&
      (result.value ||
        (data.boilerActual === false &&
          (data.pumpActual === false || (!pumpAssigned && data.pumpRelayId === '')))),
    'ПЛК не подтвердил состояние автоматики отопления',
  );
}
