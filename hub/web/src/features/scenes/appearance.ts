/**
 * @file appearance.ts
 * @brief Цвета и SVG-значки сценариев для редактора и всех карточек.
 */
import type {
  SceneAppearance,
  SceneColor,
  SceneIcon,
} from '../../../../shared/scene-appearance.js';
import type { SceneDefinition, SceneSchedule } from '../../../../shared/types.js';

export const sceneColorLabels: Record<SceneColor, string> = {
  blue: 'Голубой',
  green: 'Зелёный',
  amber: 'Янтарный',
  violet: 'Фиолетовый',
  rose: 'Розовый',
  cyan: 'Бирюзовый',
  slate: 'Серый',
  red: 'Красный',
};

export const sceneIconLabels: Record<SceneIcon, string> = {
  activity: 'Сценарий',
  home: 'Дом',
  away: 'Уход из дома',
  car: 'Автомобиль',
  shield: 'Охрана',
  light: 'Освещение',
  socket: 'Розетка',
  heating: 'Отопление',
  droplet: 'Вода',
  irrigation: 'Полив',
  clock: 'Расписание',
  moon: 'Луна',
  sunrise: 'Рассвет',
  bed: 'Кровать',
  movie: 'Кино',
  music: 'Музыка',
  coffee: 'Кофе',
  vacuum: 'Робот-пылесос',
  suitcase: 'Чемодан',
  party: 'Праздник',
  pets: 'Питомцы',
};

const builtinAppearance = new Map<string, Required<SceneAppearance>>([
  ['home', { color: 'green', icon: 'home' }],
  ['away', { color: 'red', icon: 'away' }],
  ['prepare', { color: 'amber', icon: 'car' }],
]);

/** @brief Подбирает оформление сценария с учётом сохранённых параметров. */
export function resolveSceneAppearance({
  id,
  appearance,
  schedule,
}: Pick<SceneDefinition, 'id' | 'appearance'> & {
  schedule?: Pick<SceneSchedule, 'enabled'> | null;
}): Required<SceneAppearance> {
  const builtin = builtinAppearance.get(id);
  return {
    color: appearance?.color ?? builtin?.color ?? 'blue',
    icon: appearance?.icon ?? builtin?.icon ?? (schedule?.enabled ? 'clock' : 'activity'),
  };
}
