/**
 * @file editor-targets.ts
 * @brief Выбор PLC и канала для новой либо изменённой строки действия.
 */
import { sceneTargetChannels } from '../../../../shared/scene-targets.js';
import type { DeviceView, SceneAction } from '../../../../shared/types.js';

/** @brief Подбирает цели из текущего снимка, не изменяя устройства или черновик сценария. */
export function createEditorTargets(
  devices: DeviceView[],
  actionKinds: readonly SceneAction['controller'][],
) {
  /** @brief Определяет допустимые типы целей для выбранного действия. */
  const kindsFor = (device?: DeviceView) =>
    actionKinds.filter((kind) => sceneTargetChannels(device, kind).length);
  const selectable = devices.filter((device) => kindsFor(device).length);

  /** @brief Возвращает доступные каналы выбранного модуля. */
  function targets(deviceId: string, kind: SceneAction['controller']) {
    return sceneTargetChannels(
      devices.find((device) => device.id === deviceId),
      kind,
    );
  }

  /** @brief Подбирает существующее устройство и первый доступный канал для новой строки действия. */
  function defaultTarget(deviceId?: string, controller?: SceneAction['controller']) {
    const device = devices.find((entry) => entry.id === deviceId) || selectable[0];
    const kind = controller ?? kindsFor(device)[0] ?? 'lights';
    return {
      deviceId: device?.id || '',
      controller: kind,
      itemId: sceneTargetChannels(device, kind)[0]?.id ?? '',
      ...(kind === 'leaks' && { value: false }),
    };
  }

  return { selectable, kindsFor, targets, defaultTarget };
}
