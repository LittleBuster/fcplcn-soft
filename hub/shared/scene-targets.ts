/**
 * @file scene-targets.ts
 * @brief Selectable channels and access rules for scene actions on the hub and in the portal.
 */
import { isRecord, rows } from './controller-items.js';
import type { DeviceView, SceneAction, SceneActionResult, SceneControllerKind } from './types.js';

export const heatingSceneItemId = 'automation';

/** @brief Older clients submit an empty body. New ones can pin the displayed scene revision. */
export function validSceneRunBody(body: unknown): body is { baseRevision?: number } {
  if (!isRecord(body)) return false;
  const keys = Object.keys(body);
  if (!keys.length) return true;
  const { baseRevision } = body;
  return (
    keys.length === 1 &&
    keys[0] === 'baseRevision' &&
    typeof baseRevision === 'number' &&
    Number.isInteger(baseRevision) &&
    baseRevision >= 1 &&
    baseRevision <= 0xffff_ffff
  );
}

/** One built-in action per mode, resolved against the current PLC inventory at launch. */
export function houseSecurityAction(sceneId: string) {
  if (sceneId !== 'home' && sceneId !== 'away') return null;
  return { controller: 'security', itemId: 'alarm', value: sceneId === 'away' } as const;
}

/** A house mode always includes security, even when there is no PLC to receive the command. */
export function missingHouseSecurity(sceneId: string, results: readonly SceneActionResult[]) {
  const action = houseSecurityAction(sceneId);
  if (!action) return null;
  const guards = results.filter((result) => result.controller === 'security');
  if (guards.some((guard) => guard.status !== 'skipped')) return null;
  const reason = !guards.length
    ? 'Хаб не видит ПЛК с охраной.'
    : 'Проверьте, включён ли модуль охраны и настроены ли датчики на ПЛК.';
  return (
    (action.value
      ? 'Постановка на охрану не подтверждена. '
      : 'Снятие с охраны не подтверждено. ') + reason
  );
}

/** @brief Enumerate available channels for one scene action and controller kind. */
export function sceneTargetChannels(device: DeviceView | undefined, kind: SceneControllerKind) {
  if (kind === 'heating') {
    const heating = device?.monitoring?.heating;
    return heating?.sceneControl && heating.boilerAssigned
      ? [{ id: heatingSceneItemId, name: 'Автоматика отопления' }]
      : [];
  }
  const module = device?.controllers[kind];
  if (kind === 'security') return module ? [{ id: 'alarm', name: 'Охрана PLC' }] : [];
  return rows(module?.data.items).flatMap(({ id, name }) =>
    typeof id === 'string' && typeof name === 'string' ? [{ id, name }] : [],
  );
}

/** Match the cloud access for sensitive actions configured by the owner. */
export function sceneRequiresOwner(actions: readonly SceneAction[]): boolean {
  return actions.some(
    ({ controller, value }) => controller === 'heating' || (controller === 'leaks' && value),
  );
}
