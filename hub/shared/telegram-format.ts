/**
 * @file telegram-format.ts
 * @brief Render bounded Telegram HTML using only built-in tags and escaped text.
 */
import { telegramSettingLabels } from './telegram-controller-status.js';
import { sceneIds, type SceneDefinition } from './types.js';

const shortcutLabels = { home: '🏠 Я дома', away: '🚪 Ушел', prepare: '🚗 Готовлюсь' };

/** A restored revision can carry different operations or a different weekly schedule. */
export function telegramSceneTarget(scene: SceneDefinition) {
  const { id, revision, actions, schedule } = scene;
  const operations = actions.map(({ deviceId, controller, itemId, value }) => [
    deviceId,
    controller,
    itemId,
    value,
  ]);
  // Keep the existing keyboard labels for manual scenes, including inactive schedule drafts.
  const content = JSON.stringify(
    schedule?.enabled
      ? [operations, schedule.days, schedule.time, schedule.timeZone, schedule.paused === true]
      : operations,
  );
  return { id, revision, content };
}

export type TelegramSceneTarget = ReturnType<typeof telegramSceneTarget>;

/** Compare the full selection, independently of the short tag displayed on the keyboard. */
export function matchesTelegramScene(
  definitions: readonly SceneDefinition[],
  target: TelegramSceneTarget,
) {
  const scene = definitions.find(({ id }) => id === target.id);
  return (
    scene !== undefined &&
    scene.revision === target.revision &&
    telegramSceneTarget(scene).content === target.content
  );
}

/** Telegram returns only the displayed text, even for taps queued before a keyboard refresh. */
export function telegramSceneShortcuts(definitions: readonly SceneDefinition[]) {
  return sceneIds.flatMap((id) => {
    const scene = definitions.find((entry) => entry.id === id);
    if (!scene || !Number.isInteger(scene.revision) || scene.revision < 1) return [];
    return [{ ...telegramSceneTarget(scene), label: `${shortcutLabels[id]} · ${scene.revision}` }];
  });
}

const headingLines = new Set([
  'Устройства:',
  'Контроллеры:',
  '🔌 Розетки',
  '💡 Свет',
  '🌤 Метео',
  '🌡 Термостаты',
  '🛡 Охрана',
  '🛢 Баки',
  '💧 Полив',
  '💧 Защита от протечек',
  ...Object.values(telegramSettingLabels),
]);
const codeFields = new Set(['Порт', 'ROM', 'Ваш Chat ID']);
const emphasisFields = new Set([
  'Состояние',
  'Температура',
  'Влажность',
  'Мониторинг',
  'Уровень',
  'Режим',
  'Уставка',
  'Гистерезис',
  'Дни полива',
  'Время старта',
  'Длительность',
  'Источник воды',
  'Вода по нижнему датчику',
  'Насос',
  'Кран',
  'Реле крана',
  'Сирена',
  'Зоны на связи',
  'Сработавшие зоны',
  'Причина тревоги',
  'Реле',
  'Датчик',
]);
/** @brief Escape user-provided text for Telegram HTML. */
const htmlEscape = (text: string): string =>
  text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');

/** @brief Render a single formatted message line. */
function formatLine(line: string, heading: boolean): string {
  if (heading || headingLines.has(line) || line.startsWith('⚙️ ')) {
    return `<b>${htmlEscape(line)}</b>`;
  }
  if (line.startsWith('⚠️ ') || line.startsWith('🚨 ')) {
    return `<blockquote>${htmlEscape(line)}</blockquote>`;
  }
  if (line.startsWith('Страница ')) return `<i>${htmlEscape(line)}</i>`;
  const separator = line.indexOf(': ');
  if (separator < 0) return htmlEscape(line);
  const label = line.slice(0, separator);
  const detail = htmlEscape(line.slice(separator + 2));
  if (codeFields.has(label) && detail) return `<b>${label}:</b> <code>${detail}</code>`;
  if (emphasisFields.has(label)) return `<b>${label}:</b> ${detail}`;
  return htmlEscape(line);
}

/** Limit visible text before inserting markup so a tag or HTML entity cannot be cut in half. */
export function formatTelegramMessage(
  lines: readonly string[],
  notice = '',
  headings?: ReadonlySet<number>,
): string {
  const message: string[] = [];
  let remaining = 4000;
  const append = (line: string, format: (line: string) => string) => {
    const budget = remaining - (message.length ? 1 : 0);
    if (budget <= 0) return;
    const visible =
      line.length <= budget
        ? line
        : line.slice(0, budget - 1).replace(/[\uD800-\uDBFF]$/u, '') + '…';
    message.push(format(visible));
    remaining = line.length <= budget ? budget - visible.length : 0;
  };
  if (notice) append(notice, (line) => `<blockquote>${htmlEscape(line)}</blockquote>`);
  lines.forEach((line, index) =>
    append(line, (value) => formatLine(value, index === 0 || headings?.has(index) === true)),
  );
  return message.join('\n');
}
