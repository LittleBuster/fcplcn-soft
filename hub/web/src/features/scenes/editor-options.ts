/** @file Дни недели и допустимые типы действий редактора. */

import { sceneControllerKinds } from '../../../../shared/types.js';

export const weekdays = ['Пн', 'Вт', 'Ср', 'Чт', 'Пт', 'Сб', 'Вс'];
export const builtinIds = ['home', 'away', 'prepare'];
export const standardKinds = sceneControllerKinds.filter(
  (kind) => kind !== 'security' && kind !== 'leaks',
);
