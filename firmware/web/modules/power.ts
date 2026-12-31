/**
 * @file power.ts
 * @brief Phase monitoring readings and revisioned electricity settings.
 */
import type * as T from './types.ts';
const lineStates: Record<string, { label: string; visual: string; badge: string }> = {
  online: { label: 'Электричество есть', visual: 'on', badge: 'state-on' },
  outage: { label: 'Отключение питания', visual: 'error', badge: 'state-error' },
  unknown: { label: 'Нет данных', visual: 'unknown', badge: 'state-unknown' },
  disabled: { label: 'Мониторинг выключен', visual: 'off', badge: 'state-off' },
};
const phaseLabels = {
  online: 'Под напряжением',
  outage: 'Нет питания',
  unknown: 'Нет данных',
  disabled: 'Выключена',
};

const validId = (id: string) => typeof id === 'string' && /^[a-zA-Z0-9_-]{1,32}$/.test(id);
const validInput = (id: string) => typeof id === 'string' && id.length > 0;
const validPhaseStates = (values: boolean[], count: number) =>
  Array.isArray(values) &&
  values.length === count &&
  values.every((value) => value === null || typeof value === 'boolean');

/** @brief Validate the inputs assigned to a single or three-phase power line. */
export function validPowerItem(item: T.Item) {
  return (
    item &&
    validId(item.id) &&
    typeof item.name === 'string' &&
    [1, 3].includes(item.phaseCount) &&
    Array.isArray(item.inputIds) &&
    item.inputIds.length === item.phaseCount &&
    item.inputIds.every(validInput) &&
    new Set(item.inputIds).size === item.phaseCount &&
    typeof item.notify === 'boolean'
  );
}

/** @brief Extract the phase assignments and notification preference for each line. */
export function powerSettings(items: T.Item[]) {
  return items.map(({ id, name, phaseCount, inputIds, notify }) => ({
    id,
    name,
    phaseCount,
    inputIds: [...inputIds],
    notify,
  }));
}

/** @brief Check phase readings and line status before rendering. */
export function validatePowerSnapshot(snapshot: T.Snapshot) {
  if (
    !snapshot ||
    !Number.isSafeInteger(snapshot.revision) ||
    snapshot.revision < 1 ||
    typeof snapshot.enabled !== 'boolean' ||
    typeof snapshot.supported !== 'boolean' ||
    !Array.isArray(snapshot.ports?.inputs) ||
    !snapshot.ports.inputs.every(validInput) ||
    !Array.isArray(snapshot.items) ||
    snapshot.items.length > 16 ||
    !snapshot.items.every(
      (item) =>
        validPowerItem(item) &&
        Object.hasOwn(lineStates, item.status) &&
        validPhaseStates(item.phasePresent, item.phaseCount) &&
        validPhaseStates(item.phaseAlarms, item.phaseCount),
    ) ||
    new Set(snapshot.items.map(({ id }) => id)).size !== snapshot.items.length
  )
    throw new Error('ПЛК вернул неверный формат настроек электричества.');
}

/** @brief Configure phase monitoring and display confirmed outages. */
export function createPowerUI(context: T.UI) {
  const { state, hardwareElement: element } = context;

  /** @brief Choose an unclaimed input for a new power line. */
  function newPowerBinding(model: T.ItemModel, claims: T.Claim[]) {
    const port = model.snapshot?.ports.inputs.find(
      (id) => !claims.some((claim) => claim.portId === id),
    );
    return port ? { phaseCount: 1, inputIds: [port], notify: false } : null;
  }

  /** @brief Check that phase inputs are available and unique. */
  function validatePowerSettings(model: T.ItemModel, items: T.Item[], claims: T.Claim[]) {
    const selected = new Set();
    for (const item of items) {
      if (!validPowerItem(item))
        throw new Error(`Выберите отдельный вход для каждой фазы линии «${item.name}».`);
      for (const input of item.inputIds) {
        if (!model.snapshot!.ports.inputs.includes(input))
          throw new Error(`Выберите доступный вход для линии «${item.name}».`);
        const owner = claims.find((claim) => claim.portId === input);
        if (owner) throw new Error(`Вход ${input} занят · ${context.ownerLabel(owner)}.`);
        if (selected.has(input)) throw new Error(`Вход ${input} уже назначен другой линии.`);
        selected.add(input);
      }
    }
  }

  /** @brief Build the phase count, input selectors and notification setting. */
  function createPowerCard(model: T.ItemModel, item: T.Item) {
    const card = element('article', 'socket-card power-card');
    card.dataset.powerId = item.id;
    const visual = context.createControllerVisual();
    visual.dataset.powerVisual = '';
    const readings = element('div', 'power-phases');
    readings.setAttribute('role', 'group');
    readings.setAttribute('aria-label', 'Состояние фаз');
    for (let phase = 1; phase <= 3; phase++) {
      const reading = element('div', 'power-phase');
      reading.dataset.powerPhase = String(phase);
      reading.append(element('strong', '', `L${phase}`), element('span', 'power-phase-label'));
      readings.append(reading);
    }
    visual.append(readings);
    const status = element('p', 'badge state-unknown power-status');
    status.setAttribute('role', 'status');
    const heading = element('div', 'socket-card-header');
    const remove = element('button', 'socket-remove', 'Удалить');
    remove.type = 'button';
    remove.dataset.powerRemove = item.id;
    remove.addEventListener('click', () => {
      if (state.controllersBusy) return;
      model.draft = model.draft.filter(({ id }) => id !== item.id);
      context.dirty(model.dirtyKey);
      context.renderControllers();
    });
    heading.append(element('span', 'socket-number'), remove);
    card.append(visual, status, heading);

    /** @brief Apply a change to the matching editable power line. */
    function edit(update: (draft: T.Item) => void) {
      if (state.controllersBusy) return;
      const draft = model.draft.find(({ id }) => id === item.id);
      if (!draft) return;
      update(draft);
      context.dirty(model.dirtyKey);
      context.renderControllers();
    }
    const name = element('input');
    name.id = `${item.id}-name`;
    name.dataset.powerField = 'name';
    name.required = true;
    name.maxLength = 64;
    name.autocomplete = 'off';
    name.addEventListener('input', () => edit((draft) => (draft.name = name.value)));
    const count = element('select');
    count.id = `${item.id}-phase-count`;
    count.dataset.powerField = 'phaseCount';
    count.append(new Option('Однофазная', '1'), new Option('Трёхфазная', '3'));
    count.addEventListener('change', () =>
      edit((draft) => {
        draft.phaseCount = Number(count.value);
        draft.inputIds = Array.from(
          { length: draft.phaseCount },
          (_, index) => draft.inputIds[index] || '',
        );
      }),
    );
    const label = (input: HTMLInputElement | HTMLSelectElement, message: string) => {
      const caption = element('label', '', message);
      caption.htmlFor = input.id;
      return caption;
    };
    card.append(label(name, 'Название линии'), name, label(count, 'Тип линии'), count);
    const fields = element('div', 'power-inputs');
    for (let phase = 1; phase <= 3; phase++) {
      const field = element('div');
      const select = element('select');
      select.id = `${item.id}-phase-${phase}`;
      select.dataset.powerInput = String(phase);
      select.required = true;
      select.addEventListener('change', () =>
        edit((draft) => (draft.inputIds[phase - 1] = select.value)),
      );
      field.append(label(select, `Вход L${phase}`), select);
      fields.append(field);
    }
    const notification = element('label', 'check');
    const notify = element('input');
    notify.id = `${item.id}-notify`;
    notify.type = 'checkbox';
    notify.dataset.powerField = 'notify';
    notify.setAttribute('aria-describedby', `${item.id}-notify-hint`);
    notify.addEventListener('change', () => edit((draft) => (draft.notify = notify.checked)));
    notification.append(notify, 'Уведомления в Telegram');
    const hint = element(
      'p',
      'hint',
      'Отключение подтверждается через 3 с непрерывного размыкания. При одновременном отключении всех фаз приходит одно сообщение.',
    );
    hint.id = `${item.id}-notify-hint`;
    card.append(fields, notification, hint);
    return card;
  }

  /** @brief Update the line status and individual phase indicators. */
  function renderPowerCard(card: HTMLElement, model: T.ItemModel, item: T.Item, claims: T.Claim[]) {
    const saved = model.fresh ? model.snapshot?.items.find(({ id }) => id === item.id) : null;
    const sameInputs =
      saved?.phaseCount === item.phaseCount &&
      item.inputIds.every((id, index) => id === saved.inputIds[index]);
    const liveStatus = sameInputs ? saved.status : 'unknown';
    const status = lineStates[liveStatus];
    const visual = card.querySelector<HTMLElement>('[data-power-visual]')!;
    context.renderControllerVisual(visual, {
      icon: item.phaseCount === 1 ? 'power-single' : 'power-three',
      state: status.visual,
      caption: item.phaseCount === 1 ? 'Однофазная линия' : 'Трёхфазная линия',
      label: item.name || 'Линия электропитания',
    });
    const readings = visual.querySelector<HTMLElement>('.power-phases')!;
    readings.dataset.phaseCount = String(item.phaseCount);
    const live = card.querySelector<HTMLElement>('.power-status')!;
    live.className = `badge power-status ${status.badge}`;
    live.dataset.state = liveStatus;
    if (live.textContent !== status.label) live.textContent = status.label;
    for (const reading of readings.children as HTMLCollectionOf<HTMLElement>) {
      const index = Number(reading.dataset.powerPhase) - 1;
      const present =
        item.inputIds[index] === saved?.inputIds[index] ? saved?.phasePresent[index] : null;
      const confirmed = present === false && saved?.phaseAlarms[index] === true;
      const phaseStatus =
        saved?.status === 'disabled'
          ? 'disabled'
          : present === true
            ? 'online'
            : present === false
              ? 'outage'
              : 'unknown';
      reading.hidden = index >= item.phaseCount;
      reading.dataset.state = phaseStatus;
      reading.dataset.confirmedLoss = String(confirmed);
      const text =
        phaseStatus === 'outage' && !confirmed
          ? 'Нет питания · проверка'
          : phaseLabels[phaseStatus];
      const caption = reading.querySelector<HTMLElement>('.power-phase-label')!;
      if (caption.textContent !== text) caption.textContent = text;
    }

    card.querySelector<HTMLSelectElement>('[data-power-field="phaseCount"]')!.value = String(
      item.phaseCount,
    );
    card.querySelector<HTMLInputElement>('[data-power-field="notify"]')!.checked = item.notify;
    for (const input of card.querySelectorAll<HTMLInputElement | HTMLSelectElement>(
      '[data-power-field]',
    ))
      input.disabled = state.controllersBusy;
    for (const select of card.querySelectorAll<HTMLSelectElement>('[data-power-input]')) {
      const index = Number(select.dataset.powerInput) - 1;
      const selected = item.inputIds[index] || '';
      select.parentElement!.hidden = index >= item.phaseCount;
      select.disabled = index >= item.phaseCount || state.controllersBusy;
      const options = (model.snapshot?.ports.inputs || []).map((id) => {
        const owners = context.otherPortClaims(id, model, item.id, claims);
        const taken = item.inputIds.some((input, phase) => input === id && phase !== index);
        const owner = owners.map(context.ownerLabel).join(', ');
        return {
          id,
          label: owner ? `${id} · ${owner}` : taken ? `${id} · другая фаза` : id,
          disabled: taken || owners.length > 0,
        };
      });
      if (selected && !options.some(({ id }) => id === selected))
        options.push({ id: selected, label: `${selected} · недоступен`, disabled: true });
      context.groupedOptions(select, options, selected, 'Выберите вход');
    }
  }

  return { createPowerCard, renderPowerCard, newPowerBinding, validatePowerSettings };
}
