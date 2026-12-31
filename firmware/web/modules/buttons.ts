/**
 * @file buttons.ts
 * @brief Physical button bindings to local devices, hub targets and RS-485 channels.
 */
import type * as T from './types.ts';
export const buttonTargetKinds: Record<string, string> = {
  sockets: 'Розетки',
  lights: 'Свет',
  thermostats: 'Термостаты',
  tanks: 'Баки',
  irrigation: 'Полив',
};
const localGroup = 'На этом контроллере';
const remoteGroup = 'На других контроллерах';
const rs485Actions: Record<string, string> = {
  on: 'Включить',
  off: 'Выключить',
  toggle: 'Переключить',
};
const rs485Fields = {
  rs485Address: { key: 'address', max: 247 },
  rs485Channel: { key: 'channel', max: 32 },
  rs485Action: { key: 'action' },
} as const;
const emptyRs485 = () => ({ address: null, channel: null, action: 'toggle' });

const targetReference = (deviceId = '', itemId = '') =>
  deviceId && itemId ? `${deviceId}/${itemId}` : itemId;

const validDeviceId = (value: unknown) =>
  typeof value === 'string' && (value === '' || /^fcplcn-[a-zA-Z0-9_-]{1,97}$/.test(value));
const validItemId = (value: unknown) =>
  typeof value === 'string' && /^[a-zA-Z0-9_-]{1,32}$/.test(value);
const validKind = (value: unknown) =>
  typeof value === 'string' && Object.hasOwn(buttonTargetKinds, value);
const inRange = (value: number | null, max: number) =>
  value !== null && Number.isInteger(value) && value >= 1 && value <= max;
const sameTarget = (left: T.Item, right: T.Item | undefined) => {
  if (!right) return false;
  if (left.rs485 || right.rs485)
    return (
      !!left.rs485 &&
      !!right.rs485 &&
      left.rs485.address === right.rs485.address &&
      left.rs485.channel === right.rs485.channel &&
      left.rs485.action === right.rs485.action
    );
  return (
    left.targetDeviceId === right.targetDeviceId &&
    left.targetKind === right.targetKind &&
    left.targetItemId === right.targetItemId
  );
};

/** @brief Keep only the input and the active target type for each physical button. */
export function buttonsSettings(items: T.Item[]) {
  return items.map(({ id, name, inputId, rs485, targetDeviceId, targetKind, targetItemId }) => ({
    id,
    name,
    inputId,
    ...(rs485
      ? { rs485: { address: rs485.address, channel: rs485.channel, action: rs485.action } }
      : { targetDeviceId, targetKind, targetItemId }),
  }));
}

/** @brief Check that a button uses one valid device or RS-485 destination. */
export function validButtonItem({
  inputId,
  rs485,
  targetDeviceId,
  targetKind,
  targetItemId,
}: T.Item) {
  if (typeof inputId !== 'string') return false;
  if (rs485 !== undefined)
    return (
      rs485 !== null &&
      typeof rs485 === 'object' &&
      !Array.isArray(rs485) &&
      Object.keys(rs485).length === 3 &&
      inRange(rs485.address, rs485Fields.rs485Address.max) &&
      inRange(rs485.channel, rs485Fields.rs485Channel.max) &&
      Object.hasOwn(rs485Actions, rs485.action) &&
      [targetDeviceId, targetKind, targetItemId].every((field) => field === undefined)
    );
  return validDeviceId(targetDeviceId) && validKind(targetKind) && validItemId(targetItemId);
}

/** @brief Keep only supported target rows from the local and hub catalogues. */
export function buttonCatalogue(targets: T.Target[] | undefined) {
  return (Array.isArray(targets) ? targets : []).filter(
    (target) =>
      target &&
      validDeviceId(target.deviceId) &&
      validKind(target.kind) &&
      validItemId(target.itemId) &&
      typeof target.name === 'string' &&
      typeof target.itemName === 'string',
  );
}

/** @brief Connect physical input assignments to local, remote and bus targets. */
export function createButtonsUI(context: T.UI) {
  const { state, hardwareElement, groupedOptions } = context;
  const findTarget = (item: T.Item, targets: T.Target[] = []) =>
    targets.find(
      (target) =>
        target.deviceId === item.targetDeviceId &&
        target.kind === item.targetKind &&
        target.itemId === item.targetItemId,
    );

  /** @brief Select the first free digital input for a new button. */
  function newButtonBinding(model: T.ItemModel, claims: T.Claim[]) {
    const inputId = model.snapshot?.ports.inputs.find(
      (id) => !claims.some((claim) => claim.portId === id),
    );
    return inputId ? { inputId, targetDeviceId: '', targetKind: '', targetItemId: '' } : null;
  }

  /** @brief Reject input conflicts and unsupported or missing button targets. */
  function validateButtonsSettings(model: T.ItemModel, items: T.Item[], claims: T.Claim[]) {
    for (const item of items) {
      if (!validButtonItem(item))
        throw new Error(
          item.rs485
            ? `Проверьте адрес, канал и действие RS-485 для кнопки «${item.name}».`
            : `Выберите контроллер и устройство для кнопки «${item.name}».`,
        );
      if (!model.snapshot!.ports.inputs.includes(item.inputId))
        throw new Error(`Выберите цифровой вход для кнопки «${item.name}».`);
      if (claims.some((claim) => claim.portId === item.inputId))
        throw new Error(`Вход ${item.inputId} уже занят.`);
      claims.push({
        portId: item.inputId,
        controllerId: model.id,
        ownerId: item.id,
        name: item.name,
      });
      const saved = model.snapshot!.items.find((entry) => entry.id === item.id);
      if (item.rs485 && model.snapshot!.ports.rs485Control !== true)
        throw new Error('Управление по RS-485 недоступно на этом ПЛК.');
      if (!item.rs485 && !sameTarget(item, saved) && !findTarget(item, model.buttonTargets))
        throw new Error(`Выберите доступное назначение для кнопки «${item.name}».`);
    }
  }

  /** @brief Create the device and bus fields for a physical input. */
  function createButtonCard(model: T.ItemModel, item: T.Item) {
    const card = hardwareElement('article', 'socket-card button-binding-card');
    card.dataset.buttonId = item.id;
    const visual = context.createControllerVisual();
    visual.dataset.buttonVisual = item.id;
    const heading = hardwareElement('div', 'socket-card-header');
    const remove = hardwareElement('button', 'socket-remove', 'Удалить');
    remove.type = 'button';
    remove.dataset.buttonRemove = item.id;
    remove.addEventListener('click', () => {
      if (state.controllersBusy) return;
      model.draft = model.draft.filter((draft) => draft.id !== item.id);
      context.dirty(model.dirtyKey);
      context.renderControllers();
    });
    heading.append(hardwareElement('span', 'socket-number'), remove);
    card.append(visual, heading);

    for (const [field, label] of [
      ['name', 'Название'],
      ['inputId', 'Цифровой вход этого PLC'],
      ['targetKind', 'Тип контроллера'],
      ['targetItemId', 'Устройство'],
      ['rs485Address', 'Адрес ПЛК на шине'],
      ['rs485Channel', 'Канал управления'],
      ['rs485Action', 'Действие'],
    ] as const) {
      const rs485Field =
        field === 'rs485Action' || field === 'rs485Channel' || field === 'rs485Address'
          ? rs485Fields[field]
          : undefined;
      const numeric = rs485Field && 'max' in rs485Field;
      const input = hardwareElement(field === 'name' || numeric ? 'input' : 'select');
      input.id = `button-${item.id}-${field}`;
      input.dataset.buttonField = field;
      if (field === 'name' && input instanceof HTMLInputElement) {
        input.maxLength = 64;
        input.required = true;
        input.autocomplete = 'off';
      }
      if (numeric)
        Object.assign(input, {
          type: 'number',
          inputMode: 'numeric',
          min: 1,
          max: rs485Field.max,
          step: 1,
        });
      if (field === 'rs485Action')
        input.replaceChildren(
          ...Object.entries(rs485Actions).map(([value, name]) => new Option(name, value)),
        );
      const caption = hardwareElement('label', '', label);
      caption.htmlFor = input.id;
      input.addEventListener(field === 'name' || numeric ? 'input' : 'change', () => {
        if (state.controllersBusy) return;
        const draft = model.draft.find((entry) => entry.id === item.id);
        if (!draft) return;
        if (rs485Field) {
          if (!draft.rs485) return;
          if (rs485Field.key === 'action') draft.rs485.action = input.value;
          else draft.rs485[rs485Field.key] = input.value === '' ? null : Number(input.value);
        } else if (field === 'targetKind' && input.value === 'rs485') {
          if (draft.rs485) return;
          delete draft.targetDeviceId;
          delete draft.targetKind;
          delete draft.targetItemId;
          draft.rs485 = emptyRs485();
        } else if (field === 'targetItemId') {
          if (targetReference(draft.targetDeviceId, draft.targetItemId) === input.value) return;
          const [id, remoteItemId] = input.value.split('/');
          draft.targetDeviceId = remoteItemId === undefined ? '' : id;
          draft.targetItemId = remoteItemId ?? id;
        } else if (field === 'name' || field === 'inputId' || field === 'targetKind') {
          if (draft[field] === input.value) return;
          draft[field] = input.value;
          if (field === 'targetKind') {
            delete draft.rs485;
            draft.targetDeviceId = '';
            draft.targetItemId = '';
          }
        }
        context.dirty(model.dirtyKey);
        context.renderControllers();
      });
      card.append(caption, input);
    }
    const error = hardwareElement('p', 'field-error');
    error.setAttribute('role', 'status');
    card.append(hardwareElement('p', 'socket-binding-state'), error);
    return card;
  }

  /** @brief Update target availability and the last confirmed button state. */
  function renderButtonCard(
    card: HTMLElement,
    model: T.ItemModel,
    item: T.Item,
    claims: T.Claim[],
  ) {
    const field = (id: string) =>
      card.querySelector<HTMLSelectElement>(`[data-button-field="${id}"]`)!;
    context.controllerOptions(
      field('inputId'),
      model.snapshot?.ports.inputs ?? [],
      item.inputId,
      model,
      item.id,
      claims,
      false,
      'Выберите вход',
    );
    const catalogue = model.buttonTargets || [];
    const target = item.rs485 ? null : findTarget(item, catalogue);
    const capable = model.snapshot?.ports.rs485Control === true;
    const clientMode = model.snapshot?.ports.rs485Client === true;
    const kinds: T.OptionEntry[] = Object.entries(buttonTargetKinds).map(([id, label]) => ({
      id,
      label,
    }));
    if (capable || item.rs485)
      kinds.push({
        id: 'rs485',
        label: clientMode ? 'RS-485' : 'RS-485 · требуется режим CLIENT',
        disabled: !clientMode && !item.rs485,
      });
    groupedOptions(
      field('targetKind'),
      kinds,
      item.rs485 ? 'rs485' : item.targetKind || '',
      'Выберите контроллер',
    );
    const selected = targetReference(item.targetDeviceId, item.targetItemId);
    const options: T.OptionEntry[] = catalogue
      .filter(({ kind }) => kind === item.targetKind)
      .map(({ deviceId, name, itemId, itemName, online }) => ({
        id: targetReference(deviceId, itemId),
        group: deviceId ? remoteGroup : localGroup,
        label: [
          itemName || itemId,
          deviceId && (name || deviceId),
          online === false && 'не на связи',
        ]
          .filter(Boolean)
          .join(' · '),
      }));
    if (selected && !target)
      options.push({
        id: selected,
        label: `${selected} · назначение недоступно`,
        group: item.targetDeviceId ? remoteGroup : localGroup,
        disabled: true,
      });
    options.sort(
      (left, right) => Number(left.group === remoteGroup) - Number(right.group === remoteGroup),
    );
    const placeholder = !item.targetKind
      ? 'Сначала выберите контроллер'
      : options.length
        ? 'Выберите устройство'
        : 'Устройств этого типа нет в списке';
    const targetSelect = field('targetItemId');
    groupedOptions(targetSelect, options, selected, placeholder);
    for (const input of card.querySelectorAll<HTMLInputElement>('input, select'))
      input.disabled = state.controllersBusy;
    targetSelect.hidden = (targetSelect.previousElementSibling as HTMLElement).hidden = Boolean(
      item.rs485,
    );
    targetSelect.disabled ||= Boolean(item.rs485) || !options.length;
    for (const [fieldName, { key }] of Object.entries(rs485Fields)) {
      const input = field(fieldName);
      input.hidden = (input.previousElementSibling as HTMLElement).hidden = !item.rs485;
      input.disabled ||= !item.rs485;
      const value = String(item.rs485?.[key] ?? '');
      if (input.value !== value) input.value = value;
    }

    const saved = model.snapshot?.items.find((entry) => entry.id === item.id);
    const bound = !!saved && sameTarget(item, saved) && item.inputId === saved.inputId;
    const pending = Boolean(bound && item.rs485 && saved.rs485Pending && model.fresh && clientMode);
    const targetName = options.find(({ id }) => id === selected)?.label;
    const error = card.querySelector<HTMLElement>('.field-error')!;
    error.textContent = context.errorMessage(bound && model.fresh && saved.error);
    error.hidden = !error.textContent;
    const [caption, visualState] = !bound
      ? ['Привязка не сохранена', 'unknown']
      : !model.fresh
        ? ['Нет свежих данных', 'unknown']
        : !model.snapshot!.enabled
          ? ['Модуль выключен', 'off']
          : item.rs485 && !clientMode
            ? ['RS-485 ожидает режим CLIENT', 'unknown']
            : !item.rs485 && (!target || target.online === false)
              ? ['Назначение недоступно', 'unknown']
              : error.textContent
                ? [item.rs485 ? 'Ошибка RS-485' : 'Ошибка кнопки', 'error']
                : pending
                  ? ['Команда RS-485 выполняется', 'unknown']
                  : saved.available === false
                    ? ['Нет данных входа', 'unknown']
                    : typeof saved.pressed === 'boolean'
                      ? saved.pressed
                        ? ['Нажата', 'on']
                        : ['Отпущена', 'off']
                      : ['Привязка сохранена', 'unknown'];
    context.renderControllerVisual(card.querySelector<HTMLButtonElement>('[data-button-visual]')!, {
      icon: 'push-button',
      state: visualState,
      pending,
      caption,
      detail: item.inputId,
      number: `#${model.draft.findIndex((entry) => entry.id === item.id) + 1}`,
      label: `${item.name || 'Кнопка'} · ${caption}`,
    });
    card.querySelector<HTMLElement>('.socket-binding-state')!.textContent = item.rs485
      ? `RS-485 · адрес ${item.rs485.address ?? '—'} · канал ${item.rs485.channel ?? '—'} · ${rs485Actions[item.rs485.action]}`
      : targetName
        ? `${buttonTargetKinds[item.targetKind || '']} · ${targetName}`
        : 'Назначение не выбрано';
  }

  return { createButtonCard, renderButtonCard, newButtonBinding, validateButtonsSettings };
}
