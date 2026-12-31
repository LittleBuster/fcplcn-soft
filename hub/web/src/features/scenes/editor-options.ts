/**
 * @file editor-options.ts
 * @brief Дни недели и допустимые типы действий редактора.
 */
import { rows } from '../../../../shared/controller-items.js';
import { houseSecurityAction } from '../../../../shared/scene-targets.js';
import { sceneControllerKinds, type DeviceView, type SceneId } from '../../../../shared/types.js';

export const weekdays = ['Пн', 'Вт', 'Ср', 'Чт', 'Пт', 'Сб', 'Вс'];
export const builtinIds = ['home', 'away', 'prepare'];
export const standardKinds = sceneControllerKinds.filter(
  (kind) => kind !== 'security' && kind !== 'leaks',
);

/** @brief Подсказывает, какие охранные модули готовы выполнить действие сценария. */
function securityHint(devices: DeviceView[], arm: boolean) {
  const guards = devices
    .map((device) => device.controllers.security?.data)
    .filter((data) => data !== undefined);
  if (!guards.length) return 'Подключите ПЛК с охраной.';
  const enabled = guards.filter((data) => data.enabled === true);
  if (!enabled.length) return 'Включите модуль охраны в настройках ПЛК.';
  if (
    !enabled.some((data) => rows(data.items).length) &&
    (arm || !enabled.some((data) => data.armed === true || data.triggered === true))
  )
    return 'Добавьте датчики в настройках охраны ПЛК.';
  return arm
    ? 'Каждый ПЛК с настроенной охраной применит свою задержку выхода.'
    : 'Хаб отправит команду на ПЛК с включённым модулем охраны.';
}

/** @brief Хаб сам выбирает ПЛК при запуске. Эти действия не входят в сохраняемый черновик. */
export function fixedSceneActions(id: SceneId, devices: DeviceView[]) {
  const security = houseSecurityAction(id);
  if (!security) return [];
  const actions: { kind: 'security' | 'leaks'; title: string; hint: string }[] = [
    {
      kind: security.controller,
      title: security.value ? 'Поставить на охрану' : 'Снять с охраны',
      hint: securityHint(devices, security.value),
    },
  ];
  if (devices.some((device) => rows(device.controllers.leaks?.data.items).length)) {
    actions.push({
      kind: 'leaks',
      title: security.value ? 'Закрыть краны' : 'Открыть краны',
      hint: security.value
        ? 'Перекрыть воду во всех настроенных зонах защиты от протечек.'
        : 'Только при включённой защите. Тревога в любой зоне или отсутствие свежих показаний исправных датчиков блокирует открытие воды.',
    });
  }
  return actions;
}
