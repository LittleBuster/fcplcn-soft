/** @file Selectable channels and access rules for scene actions on the hub and in the portal. */
import { rows } from './controller-items.js';
import type { DeviceView, SceneAction, SceneControllerKind } from './types.js';

export const heatingSceneItemId = 'automation';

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
