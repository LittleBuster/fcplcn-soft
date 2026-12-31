/**
 * @file labels.ts
 * @brief Названия встроенных сценариев, статусов и пояснения результатов.
 */
import type {
  SceneActionResult,
  SceneControllerKind,
  SceneId,
  SceneRun,
} from '../../../../shared/types.js';
import { houseSecurityAction } from '../../../../shared/scene-targets.js';
import { titles } from '../../model';

export const scenes: { id: SceneId; name: string; caption: string }[] = [
  {
    id: 'home',
    name: 'Я дома',
    caption: 'Снять охрану и открыть краны при отсутствии тревоги',
  },
  { id: 'away', name: 'Ушел', caption: 'Поставить дом под охрану и перекрыть воду' },
  { id: 'prepare', name: 'Готовлюсь', caption: 'Подготовить свет и комфорт' },
];
const runLabels: Record<SceneRun['status'], string> = {
  running: 'Выполняется',
  completed: 'Все команды подтверждены',
  partial: 'Выполнено частично',
  failed: 'Команды не выполнены',
  empty: 'Нет действий для запуска',
  interrupted: 'Запуск прерван',
};

/** @brief Форматирует результат выполнения сценария. */
export function runLabel(run: SceneRun): string {
  if (run.status === 'empty' && houseSecurityAction(run.sceneId)) return 'Охрана не подтверждена';
  if (run.status === 'completed' && run.results.some(({ status }) => status === 'skipped'))
    return 'Выполнено с пропусками';
  return runLabels[run.status];
}
export const resultLabels: Record<SceneActionResult['status'], string> = {
  pending: 'Ожидаем PLC',
  applied: 'Подтверждено',
  rejected: 'Отклонено',
  unknown: 'Не подтверждено',
  unavailable: 'PLC недоступен',
  skipped: 'Не выполнялось',
};

/**
 * @brief Заменяет внутренние сообщения протокола понятной причиной отказа или отсутствия подтверждения.
 */
export function readableError(error: string | null): string {
  if (!error) return '';
  if (/[а-яё]/i.test(error)) return error;
  if (/offline|connect|unavailable|broker|stale|fresh|heartbeat|boot/i.test(error))
    return 'Нет свежей связи с PLC';
  if (/timeout|unknown/i.test(error)) return 'PLC не подтвердил выполнение';
  return 'Действие не выполнено. Проверьте состояние PLC.';
}

/** @brief Подбирает заголовок модуля для редактора сценариев. */
export function sceneControllerTitle(kind: SceneControllerKind): string {
  return kind === 'heating' ? 'Отопление' : titles[kind];
}

const stateLabels: Partial<Record<SceneControllerKind, [enable: string, disable: string]>> = {
  security: ['Поставить на охрану', 'Снять охрану'],
  tanks: ['Включить мониторинг', 'Выключить мониторинг'],
  irrigation: ['Включить правило', 'Выключить правило'],
  leaks: ['Открыть кран', 'Закрыть кран'],
  heating: ['Разрешить отопление', 'Приостановить отопление'],
};

/** @brief Формирует читаемое описание действия над выбранным оборудованием. */
export function sceneActionText(kind: SceneControllerKind, value: boolean): string {
  return (stateLabels[kind] ?? ['Включить', 'Выключить'])[value ? 0 : 1];
}

/** @brief Формирует подпись подтверждения с понятным названием операции. */
export function actionLabel({ controller, value, itemId, itemName }: SceneActionResult): string {
  const action = sceneActionText(controller, value);
  const target = itemName || itemId;
  if (controller === 'leaks') return `${action} · ${target}`;
  if (controller === 'heating' || controller === 'security') return action;
  return `${target} · ${action.toLowerCase()}`;
}
