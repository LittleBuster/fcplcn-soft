/** @file Physical button bindings to named devices on this or another PLC. */
const groups = {
  sockets: 'Розетки',
  lights: 'Свет',
  thermostats: 'Термостаты',
  tanks: 'Баки',
  irrigation: 'Полив',
};
const localGroup = 'На этом контроллере';
const remoteGroup = 'На других контроллерах';

const targetReference = (deviceId, itemId) =>
  deviceId && itemId ? `${deviceId}/${itemId}` : itemId;

const validDeviceId = (value) =>
  typeof value === 'string' && (value === '' || /^fcplcn-[a-zA-Z0-9_-]{1,97}$/.test(value));
const validItemId = (value) => typeof value === 'string' && /^[a-zA-Z0-9_-]{1,32}$/.test(value);
const validKind = (value) => typeof value === 'string' && Object.hasOwn(groups, value);
const sameTarget = (left, right) =>
  right &&
  left.targetDeviceId === right.targetDeviceId &&
  left.targetKind === right.targetKind &&
  left.targetItemId === right.targetItemId;

export function buttonsSettings(items) {
  return items.map(({ id, name, inputId, targetDeviceId, targetKind, targetItemId }) => ({
    id,
    name,
    inputId,
    targetDeviceId,
    targetKind,
    targetItemId,
  }));
}

export function validButtonItem({ inputId, targetDeviceId, targetKind, targetItemId }) {
  return (
    typeof inputId === 'string' &&
    validDeviceId(targetDeviceId) &&
    validKind(targetKind) &&
    validItemId(targetItemId)
  );
}

/** @brief Keep only supported target rows from the local and hub catalogues. */
export function buttonCatalogue(targets) {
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

export function createButtonsUI(context) {
  const { state, hardwareElement, groupedOptions } = context;
  const findTarget = (item, targets) =>
    targets.find(
      (target) =>
        target.deviceId === item.targetDeviceId &&
        target.kind === item.targetKind &&
        target.itemId === item.targetItemId,
    );

  function newButtonBinding(model, claims) {
    const inputId = model.snapshot?.ports.inputs.find(
      (id) => !claims.some((claim) => claim.portId === id),
    );
    return inputId ? { inputId, targetDeviceId: '', targetKind: '', targetItemId: '' } : null;
  }

  function validateButtonsSettings(model, items, claims) {
    for (const item of items) {
      if (!validButtonItem(item))
        throw new Error(`Выберите контроллер и устройство для кнопки «${item.name}».`);
      if (!model.snapshot.ports.inputs.includes(item.inputId))
        throw new Error(`Выберите цифровой вход для кнопки «${item.name}».`);
      if (claims.some((claim) => claim.portId === item.inputId))
        throw new Error(`Вход ${item.inputId} уже занят.`);
      claims.push({
        portId: item.inputId,
        controllerId: model.id,
        ownerId: item.id,
        name: item.name,
      });
      const saved = model.snapshot.items.find((entry) => entry.id === item.id);
      if (!sameTarget(item, saved) && !findTarget(item, model.buttonTargets))
        throw new Error(`Выберите доступное назначение для кнопки «${item.name}».`);
    }
  }

  function createButtonCard(model, item) {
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
    ]) {
      const input = document.createElement(field === 'name' ? 'input' : 'select');
      input.id = `button-${item.id}-${field}`;
      input.dataset.buttonField = field;
      if (field === 'name') {
        input.maxLength = 64;
        input.required = true;
        input.autocomplete = 'off';
      }
      const caption = hardwareElement('label', '', label);
      caption.htmlFor = input.id;
      input.addEventListener(field === 'name' ? 'input' : 'change', () => {
        if (state.controllersBusy) return;
        const draft = model.draft.find((entry) => entry.id === item.id);
        if (!draft) return;
        if (field === 'targetItemId') {
          if (targetReference(draft.targetDeviceId, draft.targetItemId) === input.value) return;
          const [id, remoteItemId] = input.value.split('/');
          draft.targetDeviceId = remoteItemId === undefined ? '' : id;
          draft.targetItemId = remoteItemId ?? id;
        } else {
          if (draft[field] === input.value) return;
          draft[field] = input.value;
          if (field === 'targetKind') {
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

  function renderButtonCard(card, model, item, claims) {
    const field = (id) => card.querySelector(`[data-button-field="${id}"]`);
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
    const catalogue = model.buttonTargets;
    const target = findTarget(item, catalogue);
    groupedOptions(
      field('targetKind'),
      Object.entries(groups).map(([id, label]) => ({ id, label })),
      item.targetKind,
      'Выберите контроллер',
    );
    const selected = targetReference(item.targetDeviceId, item.targetItemId);
    const options = catalogue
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
    for (const input of card.querySelectorAll('input, select'))
      input.disabled = state.controllersBusy;
    targetSelect.disabled ||= !options.length;

    const saved = model.snapshot?.items.find((entry) => entry.id === item.id);
    const bound = sameTarget(item, saved) && item.inputId === saved.inputId;
    const targetName = options.find(({ id }) => id === selected)?.label;
    const error = card.querySelector('.field-error');
    error.textContent = context.errorMessage(bound && model.fresh && saved.error);
    error.hidden = !error.textContent;
    const [caption, visualState] = !bound
      ? ['Привязка не сохранена', 'unknown']
      : !model.fresh
        ? ['Нет свежих данных', 'unknown']
        : !model.snapshot.enabled
          ? ['Модуль выключен', 'off']
          : !target || target.online === false
            ? ['Назначение недоступно', 'unknown']
            : error.textContent
              ? ['Ошибка кнопки', 'error']
              : saved.available === false
                ? ['Нет данных входа', 'unknown']
                : typeof saved.pressed === 'boolean'
                  ? saved.pressed
                    ? ['Нажата', 'on']
                    : ['Отпущена', 'off']
                  : ['Привязка сохранена', 'unknown'];
    context.renderControllerVisual(card.querySelector('[data-button-visual]'), {
      icon: 'push-button',
      state: visualState,
      caption,
      detail: item.inputId,
      number: `#${model.draft.findIndex((entry) => entry.id === item.id) + 1}`,
      label: `${item.name || 'Кнопка'} · ${caption}`,
    });
    card.querySelector('.socket-binding-state').textContent = targetName
      ? `${groups[item.targetKind]} · ${targetName}`
      : 'Назначение не выбрано';
  }

  return { createButtonCard, renderButtonCard, newButtonBinding, validateButtonsSettings };
}
