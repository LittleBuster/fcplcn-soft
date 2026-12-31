/**
 * @file definition.ts
 * @brief Built-in modes and the constraints on persisted and edited scene definitions.
 */
import {
  sceneControllerKinds,
  sceneIds,
  type SceneDefinition,
  type SceneAction,
  type SceneControllerKind,
  type SceneSchedule,
} from '../../shared/types.js';
import {
  isSceneColor,
  isSceneIcon,
  projectSceneAppearance,
  type SceneAppearance,
} from '../../shared/scene-appearance.js';
import { heatingSceneItemId, houseSecurityAction } from '../../shared/scene-targets.js';
import { SceneError, object, text, identifier, revision, only } from './validation.js';

const MAX_ACTIONS = 64;
export const MAX_SCENES = 32;

/** @brief Construct built-in scene definitions. */
export function fixedDefinitions(demo: boolean): SceneDefinition[] {
  return [
    {
      id: 'home',
      name: 'Я дома',
      description: 'Параллельно снять охрану на всех PLC и выполнить назначенные действия.',
      revision: 1,
      builtin: true,
      schedule: null,
      actions: [],
    },
    {
      id: 'away',
      name: 'Ушел',
      description: 'Параллельно поставить все PLC на охрану и выполнить назначенные действия.',
      revision: 1,
      builtin: true,
      schedule: null,
      actions: [],
    },
    {
      id: 'prepare',
      name: 'Готовлюсь',
      description: 'Выполнить назначенные действия оборудования и охраны.',
      revision: 1,
      builtin: true,
      schedule: null,
      actions: demo
        ? [
            {
              id: 'demo-garage-light',
              deviceId: 'fcplcn-demo-garage',
              controller: 'lights',
              itemId: 'light-garage',
              value: true,
            },
            {
              id: 'demo-living-heat',
              deviceId: 'fcplcn-demo-living',
              controller: 'thermostats',
              itemId: 'thermo-floor',
              value: true,
            },
            {
              id: 'demo-utility-heat',
              deviceId: 'fcplcn-demo-utility',
              controller: 'thermostats',
              itemId: 'thermo-room',
              value: true,
            },
          ]
        : [],
    },
  ];
}
/** Exact historical text only; unrelated edits to protected builtin definitions remain invalid. */
const legacyBuiltinDescriptions: Record<string, string> = {
  home: 'Снять охрану на всех PLC, затем выполнить назначенные действия.',
  away: 'Поставить все PLC на охрану, затем выполнить назначенные действия.',
  prepare: 'Выполнить назначенные действия света, розеток, термостатов и охраны.',
};

/** @brief Accept independently configured colors and icons, with empty appearance as defaults. */
export function decodeAppearance(value: unknown): SceneAppearance | undefined {
  if (value === undefined || value === null) return;
  if (
    !object(value) ||
    !only(value, ['color', 'icon']) ||
    (Object.hasOwn(value, 'color') && !isSceneColor(value.color)) ||
    (Object.hasOwn(value, 'icon') && !isSceneIcon(value.icon))
  )
    throw new SceneError('Выберите цвет и значок сценария из каталога', 400);
  return projectSceneAppearance(value);
}

/** @brief Validate wall-clock scheduling data; execution/once-per-slot claims belong to the scheduler. */
export function decodeSchedule(value: unknown, previouslyPaused?: boolean): SceneSchedule | null {
  if (value === undefined || value === null) return null;
  if (
    !object(value) ||
    !only(value, ['enabled', 'paused', 'days', 'time', 'timeZone']) ||
    typeof value.enabled !== 'boolean' ||
    (value.paused !== undefined && typeof value.paused !== 'boolean') ||
    !Array.isArray(value.days) ||
    !value.days.length ||
    value.days.length > 7 ||
    value.days.some(
      (day: unknown) => !Number.isInteger(day) || (day as number) < 1 || (day as number) > 7,
    ) ||
    new Set(value.days).size !== value.days.length ||
    typeof value.time !== 'string' ||
    !/^([01]\d|2[0-3]):[0-5]\d$/.test(value.time) ||
    !text(value.timeZone, 64) ||
    !value.timeZone
  )
    throw new SceneError('Проверьте дни недели, время HH:mm и часовой пояс расписания', 400);
  try {
    new Intl.DateTimeFormat('en', { timeZone: value.timeZone }).format();
  } catch {
    throw new SceneError('Неизвестный часовой пояс расписания', 400);
  }
  const paused = value.paused ?? previouslyPaused;
  return {
    enabled: value.enabled,
    ...(value.enabled && paused !== undefined ? { paused } : {}),
    days: [...(value.days as number[])].sort((a, b) => a - b),
    time: value.time,
    timeZone: value.timeZone,
  };
}

/** @brief Validate one saved list without requiring discovery to have completed at startup. */
export function decodeActions(value: unknown, sceneId: string): SceneAction[] {
  if (!Array.isArray(value) || value.length > MAX_ACTIONS)
    throw new SceneError('В сценарии допускается не более 64 действий', 400);
  const ids = new Set<string>(),
    targets = new Set<string>();
  return value.map((row: unknown) => {
    if (
      !object(row) ||
      !only(row, ['id', 'deviceId', 'controller', 'itemId', 'value']) ||
      !identifier(row.id) ||
      typeof row.deviceId !== 'string' ||
      !/^fcplcn-[a-zA-Z0-9_-]{1,96}$/.test(row.deviceId) ||
      !identifier(row.itemId, 32) ||
      typeof row.value !== 'boolean' ||
      !sceneControllerKinds.includes(row.controller as SceneControllerKind)
    )
      throw new SceneError('Проверьте устройство, канал и состояние каждого действия', 400);
    const action = row as unknown as SceneAction;
    if (
      action.controller === 'security' &&
      (action.itemId !== 'alarm' || houseSecurityAction(sceneId))
    )
      throw new SceneError(
        'В режимах «Я дома» и «Ушел» охрана управляется общим действием; в остальных сценариях выберите канал alarm',
        400,
      );
    if (action.controller === 'leaks' && (sceneId === 'home' || sceneId === 'away'))
      throw new SceneError('В режимах «Я дома» и «Ушел» кранами управляет общее действие', 400);
    if (action.controller === 'heating' && action.itemId !== heatingSceneItemId)
      throw new SceneError('Выберите автоматику отопления PLC', 400);
    const target = `${action.deviceId}/${action.controller}/${action.itemId}`;
    if (ids.has(action.id) || targets.has(target))
      throw new SceneError('Один канал можно назначить в сценарий только один раз', 400);
    ids.add(action.id);
    targets.add(target);
    return {
      id: action.id,
      deviceId: action.deviceId,
      controller: action.controller,
      itemId: action.itemId,
      value: action.value,
    };
  });
}

/** @brief Extract editable scene presentation fields. */
export function sceneMetadata(
  name: unknown,
  description: unknown,
): { name: string; description: string } {
  if (!text(name, 96) || !name.trim() || !text(description, 512))
    throw new SceneError('Укажите название до 96 байт и описание до 512 байт', 400);
  return { name: name.trim(), description: description.trim() };
}

/** @brief Resolve a scene by identifier. */
export function findDefinition(
  definitions: readonly SceneDefinition[],
  id: string,
): SceneDefinition {
  if (!identifier(id)) throw new SceneError('Некорректный идентификатор сценария', 400);
  const definition = definitions.find((definition) => definition.id === id);
  if (!definition) throw new SceneError('Сценарий не найден', 404);
  return definition;
}

/** @brief Reject writes based on an outdated scene revision. */
export function checkRevision(current: SceneDefinition, base: number): void {
  if (!revision(base)) throw new SceneError('Нужна корректная версия сценария', 400);
  if (current.revision !== base)
    throw new SceneError('Сценарий изменился; загрузите сохранённую версию', 409);
  if (current.revision === 0xffff_ffff)
    throw new SceneError('Исчерпан счётчик версий сценария', 409);
}

/** @brief Read and validate the saved scene definition set. */
export function decodeDefinitions(rows: unknown[]): {
  definitions: SceneDefinition[];
  normalized: boolean;
} {
  let normalized = false;
  const definitions: SceneDefinition[] = rows.map((value: unknown) => {
    if (
      !object(value) ||
      !only(value, [
        'id',
        'name',
        'description',
        'revision',
        'actions',
        'builtin',
        'schedule',
        'appearance',
      ]) ||
      !identifier(value.id) ||
      !revision(value.revision) ||
      (value.builtin !== undefined && typeof value.builtin !== 'boolean')
    )
      throw new Error('Некорректное описание сценария');
    const expected = fixedDefinitions(false).find((definition) => definition.id === value.id);
    const legacy = Boolean(
      expected &&
      Object.hasOwn(legacyBuiltinDescriptions, expected.id) &&
      value.description === legacyBuiltinDescriptions[expected.id],
    );
    if (
      expected &&
      (value.name !== expected.name ||
        (value.description !== expected.description && !legacy) ||
        value.builtin === false)
    )
      throw new Error('Основной режим повреждён');
    if (!expected && (value.builtin === true || !String(value.id).startsWith('scene-')))
      throw new Error('Некорректный пользовательский сценарий');
    if (legacy) normalized = true;
    const appearance = decodeAppearance(value.appearance);
    return {
      id: value.id,
      ...sceneMetadata(value.name, expected ? expected.description : value.description),
      revision: value.revision,
      builtin: Boolean(expected),
      actions: decodeActions(value.actions, value.id),
      schedule: decodeSchedule(value.schedule),
      ...(appearance && { appearance }),
    };
  });
  if (
    new Set(definitions.map((definition) => definition.id)).size !== definitions.length ||
    sceneIds.some((id) => !definitions.some((definition) => definition.id === id))
  )
    throw new Error('Основные режимы отсутствуют или повторяются');
  return { definitions, normalized };
}
