/**
 * @file tanks.ts
 * @brief Local water monitoring, automatic outputs and cylindrical tank display.
 */
import type * as T from './types.ts';
/** @brief Configure level sensors and display confirmed water levels. */
export function createTanksUI(context: T.UI) {
  const { state } = context;
  const element = context.hardwareElement;
  let visualSequence = 0;
  const relayLabels = {
    pumpRelayId: 'Реле насоса откачки',
    valveRelayId: 'Реле крана наполнения',
  };
  const labelFor = (index: number, count: number) =>
    count === 1
      ? 'Датчик уровня'
      : index === 0
        ? 'Нижний уровень'
        : index === count - 1
          ? 'Верхний уровень'
          : 'Средний уровень';
  const settingsEqual = (
    model: T.ItemModel,
    item: T.Item,
    saved: T.Reading | undefined,
  ): saved is T.Reading =>
    !!saved &&
    JSON.stringify(context.controllerSettings([item], model)) ===
      JSON.stringify(context.controllerSettings([saved], model));

  /** @brief Default two ordered local digital contacts; outputs can be assigned after monitoring. */
  function newTankBinding(model: T.ItemModel, claims: T.Claim[]) {
    const inputs = (model.snapshot?.ports.inputs || []).filter(
      (id) => !claims.some((claim) => claim.portId === id),
    );
    if (!inputs.length) return null;
    return {
      pumpRelayId: '',
      valveRelayId: '',
      levelInputs: [inputs[0], inputs[1] || ''],
      fillLevel: 2,
    };
  }

  // Home supplies its shared diagram. The standalone service UI keeps its lightweight SVG.
  /** @brief Update the water level in the standalone cylindrical tank illustration. */
  function renderTankArt(art: HTMLElement, pct: number | null, _contacts?: (boolean | null)[]) {
    if (!art.firstChild) {
      const clip = `${art.id}-clip`;
      // Trusted, fixed SVG geometry. API names and percentages are never inserted as HTML.
      art.innerHTML = `<svg viewBox="0 0 200 220" aria-hidden="true" focusable="false"><defs><clipPath id="${clip}"><path d="M40 35C40 9 160 9 160 35V185C160 211 40 211 40 185Z"/></clipPath></defs><path class="tank-shell" d="M40 35C40 9 160 9 160 35V185C160 211 40 211 40 185Z"/><g clip-path="url(#${clip})" class="tank-water"><rect data-tank-water x="40" y="185" width="120" height="20"/><ellipse data-tank-surface cx="100" cy="185" rx="60" ry="20"/></g><path class="tank-outline" d="M40 35V185C40 211 160 211 160 185V35M40 35C40 61 160 61 160 35C160 9 40 9 40 35Z"/><path class="tank-reflection" d="M53 65V175"/></svg>`;
    }
    const water = art.querySelector<SVGElement>('.tank-water')!;
    water.style.opacity = pct === null || pct === 0 ? '0' : '1';
    const y = 185 - (pct || 0) * 1.5;
    art.querySelector<SVGElement>('[data-tank-water]')!.setAttribute('y', String(y));
    art.querySelector<SVGElement>('[data-tank-water]')!.setAttribute('height', String(205 - y));
    art.querySelector<SVGElement>('[data-tank-surface]')!.setAttribute('cy', String(y));
  }

  /** @brief Build output selectors and ordered level contacts for one tank. */
  function createTankCard(model: T.ItemModel, item: T.Item) {
    const card = element('article', 'socket-card tank-card');
    card.dataset.tankId = item.id;
    const visual = element('button', 'controller-visual tank-visual');
    visual.type = 'button';
    visual.dataset.tone = 'sensor';
    visual.dataset.tankEnabled = item.id;
    visual.addEventListener('click', () => setTankEnabled(model, item.id));
    const art = element('span', 'tank-art');
    art.id = `tank-art-${++visualSequence}`;
    const percentage = element('strong', 'tank-percentage', '—');
    percentage.dataset.tankPercentage = '';
    const caption = element('span', 'tank-caption', 'Мониторинг выключен');
    caption.dataset.tankStatus = '';
    visual.append(art, percentage, caption);
    const heading = element('div', 'socket-card-header');
    const remove = element('button', 'socket-remove', 'Удалить');
    remove.type = 'button';
    remove.dataset.tankRemove = item.id;
    remove.addEventListener('click', () => {
      if (state.controllersBusy) return;
      model.draft = model.draft.filter((entry) => entry.id !== item.id);
      context.dirty(model.dirtyKey);
      context.renderControllers();
    });
    heading.append(element('span', 'socket-number'), remove);
    card.append(visual, heading);
    for (const [field, label, tag] of [
      ['name', 'Название', 'input'],
      ['pumpRelayId', relayLabels.pumpRelayId, 'select'],
      ['valveRelayId', relayLabels.valveRelayId, 'select'],
      ['levelCount', 'Число датчиков уровня', 'select'],
    ] as const) {
      const input = document.createElement(tag);
      input.id = `tank-${item.id}-${field}`;
      input.dataset.tankField = field;
      if (field === 'name' && input instanceof HTMLInputElement) {
        input.maxLength = 64;
        input.required = true;
        input.autocomplete = 'off';
      }
      if (field === 'levelCount' && input instanceof HTMLSelectElement)
        for (let count = 1; count <= 3; count++)
          input.add(new Option(String(count), String(count)));
      const labelElement = element('label', '', label);
      labelElement.htmlFor = input.id;
      input.addEventListener(tag === 'input' ? 'input' : 'change', () => {
        const draft = model.draft.find((entry) => entry.id === item.id);
        if (!draft) return;
        if (field === 'levelCount') {
          const count = Number(input.value);
          draft.levelInputs = Array.from(
            { length: count },
            (_, index) => draft.levelInputs[index] || '',
          );
          draft.fillLevel = Math.min(draft.fillLevel, count);
        } else draft[field] = input.value;
        context.dirty(model.dirtyKey);
        context.renderControllers();
      });
      card.append(labelElement, input);
    }
    const levels = element('div', 'tank-level-fields');
    levels.dataset.tankLevels = '';
    const fill = document.createElement('select');
    fill.dataset.tankField = 'fillLevel';
    fill.id = `tank-${item.id}-fillLevel`;
    fill.addEventListener('change', () => {
      const draft = model.draft.find((entry) => entry.id === item.id);
      if (!draft) return;
      draft.fillLevel = Number(fill.value);
      context.dirty(model.dirtyKey);
      context.renderControllers();
    });
    const fillLabel = element('label', '', 'Закрывать кран при достижении уровня');
    fillLabel.htmlFor = fill.id;
    const hint = element(
      'p',
      'hint',
      'Датчики замыкаются в воде. Насос откачки работает, пока нижний датчик в воде. Кран открыт ниже выбранного уровня и закрыт на нём. Проценты — дискретная оценка по числу датчиков.',
    );
    const outputs = element('p', 'tank-outputs');
    outputs.dataset.tankOutputs = '';
    const error = element('p', 'field-error');
    error.dataset.tankError = '';
    error.setAttribute('role', 'status');
    card.append(levels, fillLabel, fill, hint, outputs, error);
    return card;
  }

  /**
   * @brief Give each draft field its own port reservation within this tank.
   * @note Other tanks and controllers retain their saved and draft reservations.
   */
  function tankPortClaims(model: T.ItemModel, item: T.Item, claims: T.Claim[]) {
    const ports = claims.filter(
      (claim) => claim.controllerId !== model.id || claim.ownerId !== item.id,
    );
    const reserve = (field: string, portId: string, name: string) => {
      if (portId)
        ports.push({ portId, controllerId: model.id, ownerId: `${item.id}/${field}`, name });
    };
    for (const field of ['pumpRelayId', 'valveRelayId'] as const)
      reserve(field, item[field], relayLabels[field]);
    item.levelInputs.forEach((portId, index) =>
      reserve(String(index), portId, labelFor(index, item.levelInputs.length)),
    );
    return ports;
  }

  /** @brief Display confirmed level contacts, estimated fill and actuator state. */
  function renderTankCard(card: HTMLElement, model: T.ItemModel, item: T.Item, claims: T.Claim[]) {
    const saved = model.snapshot?.items.find((entry) => entry.id === item.id);
    const bound = settingsEqual(model, item, saved);
    const fresh = model.fresh && bound && !model.uncertain.has(item.id);
    const active = fresh && model.snapshot!.enabled && saved.enabled;
    const known = active && saved.available === true && Number.isFinite(saved.levelPct);
    const visual = card.querySelector<HTMLButtonElement>('[data-tank-enabled]')!;
    visual.disabled = !fresh || state.controllersBusy || !context.controllersActive();
    visual.setAttribute('aria-pressed', fresh ? String(saved.enabled) : 'mixed');
    visual.setAttribute(
      'aria-label',
      `${fresh && saved.enabled ? 'Выключить' : 'Включить'} мониторинг бака ${item.name}`,
    );
    visual.dataset.state = !fresh
      ? 'unknown'
      : saved.error && active
        ? 'error'
        : active
          ? 'on'
          : 'off';
    const pct = known ? Math.max(0, Math.min(100, saved.levelPct)) : null;
    card.querySelector<HTMLElement>('[data-tank-percentage]')!.textContent =
      pct === null ? '—' : `${pct} %`;
    card.querySelector<HTMLElement>('[data-tank-status]')!.textContent = !fresh
      ? 'Сохраните настройки или дождитесь связи'
      : !model.snapshot!.enabled
        ? 'Модуль выключен'
        : !saved.enabled
          ? 'Мониторинг выключен'
          : !known
            ? 'Нет достоверного уровня'
            : pct === 0
              ? 'Воды нет · насос выключен'
              : pct === 100
                ? 'Бак заполнен'
                : 'Уровень воды';
    const contacts = item.levelInputs.map((_, index) =>
      active && typeof saved.levelsWet?.[index] === 'boolean' ? saved.levelsWet[index] : null,
    );
    context.renderTankArt(visual.querySelector<HTMLElement>('.tank-art')!, pct, contacts);
    const ports = tankPortClaims(model, item, claims);
    for (const field of ['pumpRelayId', 'valveRelayId'] as const) {
      const select = card.querySelector<HTMLSelectElement>(`[data-tank-field="${field}"]`)!;
      context.controllerOptions(
        select,
        model.snapshot!.ports.relays,
        item[field],
        model,
        `${item.id}/${field}`,
        ports,
        true,
        'Не используется',
      );
    }
    card.querySelector<HTMLSelectElement>('[data-tank-field="levelCount"]')!.value = String(
      item.levelInputs.length,
    );
    const levels = card.querySelector<HTMLElement>('[data-tank-levels]')!;
    if (levels.children.length !== item.levelInputs.length) {
      levels.replaceChildren();
      item.levelInputs.forEach((_, index) => {
        const wrapper = element('div', 'tank-level-field');
        const label = element('label', '', labelFor(index, item.levelInputs.length));
        const select = document.createElement('select');
        select.id = `tank-${item.id}-level-${index}`;
        select.dataset.tankLevelIndex = String(index);
        label.htmlFor = select.id;
        select.addEventListener('change', () => {
          const draft = model.draft.find((entry) => entry.id === item.id);
          if (!draft) return;
          draft.levelInputs[index] = select.value;
          context.dirty(model.dirtyKey);
          context.renderControllers();
        });
        const state = element('span', 'hint');
        state.dataset.tankLevelState = String(index);
        wrapper.append(label, select, state);
        levels.append(wrapper);
      });
    }
    item.levelInputs.forEach((inputId, index) => {
      const select = levels.querySelector<HTMLSelectElement>(`[data-tank-level-index="${index}"]`)!;
      context.controllerOptions(
        select,
        model.snapshot!.ports.inputs,
        inputId,
        model,
        `${item.id}/${index}`,
        ports,
        false,
        'Выберите вход',
      );
      const wet = contacts[index];
      const stateLabel = levels.querySelector<HTMLElement>(`[data-tank-level-state="${index}"]`)!;
      stateLabel.dataset.wet = String(wet);
      stateLabel.textContent =
        typeof wet === 'boolean'
          ? wet
            ? 'В воде · контакт замкнут'
            : 'Сухо · контакт разомкнут'
          : 'Нет данных';
    });
    const fill = card.querySelector<HTMLSelectElement>('[data-tank-field="fillLevel"]')!;
    if (fill.options.length !== item.levelInputs.length) {
      fill.replaceChildren();
      item.levelInputs.forEach((_, index) =>
        fill.add(new Option(labelFor(index, item.levelInputs.length), String(index + 1))),
      );
    }
    fill.value = String(item.fillLevel);
    for (const input of card.querySelectorAll<HTMLInputElement>('input,select'))
      input.disabled = state.controllersBusy;
    const output = (id: string, value?: boolean) =>
      !id
        ? 'не назначен'
        : fresh && typeof value === 'boolean'
          ? value
            ? 'включён'
            : 'выключен'
          : 'нет подтверждения';
    card.querySelector<HTMLElement>('[data-tank-outputs]')!.textContent =
      `Насос откачки: ${output(item.pumpRelayId, saved?.pumpActual)}. Кран наполнения: ${output(item.valveRelayId, saved?.valveActual)}.`;
    const error = card.querySelector<HTMLElement>('[data-tank-error]')!;
    error.textContent =
      model.errors.get(item.id) || (fresh ? context.errorMessage(saved.error) : '');
    error.hidden = !error.textContent;
  }

  /** @brief Check level order, output assignments and conflicting port claims. */
  function validateTankSettings(model: T.ItemModel, items: T.Item[], claims: T.Claim[]) {
    const all = [...claims];
    for (const item of items) {
      if (
        !Array.isArray(item.levelInputs) ||
        item.levelInputs.length < 1 ||
        item.levelInputs.length > 3 ||
        !Number.isInteger(item.fillLevel) ||
        item.fillLevel < 1 ||
        item.fillLevel > item.levelInputs.length
      )
        throw new Error('Выберите от одного до трёх датчиков и уровень закрытия крана.');
      if (item.levelInputs.some((id) => !model.snapshot!.ports.inputs.includes(id)))
        throw new Error('Выберите цифровой вход для каждого уровня.');
      const ports = [item.pumpRelayId, item.valveRelayId].filter(Boolean);
      if (ports.some((id) => !model.snapshot!.ports.relays.includes(id)))
        throw new Error('Выберите доступные реле насоса и крана.');
      const ids = [...ports, ...item.levelInputs];
      if (new Set(ids).size !== ids.length)
        throw new Error('Каждому реле и уровню нужен отдельный порт.');
      for (const id of ids) {
        if (all.some((claim) => claim.portId === id))
          throw new Error(`Порт ${id} уже занят. Сначала освободите его у владельца.`);
        all.push({ portId: id, controllerId: model.id, ownerId: item.id, name: item.name });
      }
    }
  }

  /** @brief Toggle monitoring for the current saved tank. */
  function setTankEnabled(model: T.ItemModel, id: string) {
    const saved = model.snapshot?.items.find((item) => item.id === id);
    const draft = model.draft.find((item) => item.id === id);
    if (
      !model.fresh ||
      !saved ||
      !draft ||
      !settingsEqual(model, draft, saved) ||
      model.uncertain.has(id)
    )
      return;
    const target = !saved.enabled;
    const baseRevision = model.snapshot!.revision;
    context.controllerCommand(model, 'item-enabled', id, async (sessionVersion) => {
      const response = await context.post('/controllers/tanks/enabled', {
        expectedBootId: model.snapshot!.expectedBootId,
        id,
        value: target,
        ...(model.snapshot!.commandRevisionVersion === 1 && { baseRevision }),
      });
      if (!state.authenticated || state.sessionVersion !== sessionVersion) return;
      if (response.ok !== true) throw new Error('PLC не подтвердил режим мониторинга бака.');
      context.acceptControllerSnapshot(model, response);
      context.controllerNotice(
        model,
        `Мониторинг бака ${target ? 'включён' : 'выключен'}.`,
        'success',
      );
    });
  }
  return {
    newTankBinding,
    createTankCard,
    renderTankArt,
    renderTankCard,
    validateTankSettings,
    setTankEnabled,
  };
}
