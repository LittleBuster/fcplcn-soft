/** @file Heating outputs, thermostat groups and revisioned controller settings. */
import { createThermostatVisual, renderThermostatReadings } from './thermostats.js';

const outputs = {
  boiler: { field: 'boilerRelayId', name: 'Котёл', caption: 'Запрос тепла' },
  pump: { field: 'pumpRelayId', name: 'Насос тёплого пола', caption: 'Циркуляция пола' },
};
const groups = { floor: 'floorThermostatIds', air: 'airThermostatIds' };
const maxThermostats = 16;
const minDelaySeconds = 1;
const maxDelaySeconds = 900;
const validId = (id) => typeof id === 'string' && /^[a-zA-Z0-9_-]{1,32}$/.test(id);
const validReading = (value) => value === null || Number.isFinite(value);
const validRelayState = (value) => value === null || typeof value === 'boolean';

const assignedThermostats = (settings) => [
  ...settings.floorThermostatIds,
  ...settings.airThermostatIds,
];

function heatingSettings(source) {
  return {
    boilerRelayId: source.boilerRelayId,
    pumpRelayId: source.pumpRelayId,
    floorThermostatIds: [...source.floorThermostatIds],
    airThermostatIds: [...source.airThermostatIds],
    valveOpenDelaySeconds: Number(source.valveOpenDelaySeconds),
  };
}

/** @brief Check the common settings shape used by status, backup preview and writes. */
export function validHeatingSettings(source) {
  if (
    !source ||
    typeof source.enabled !== 'boolean' ||
    typeof source.boilerRelayId !== 'string' ||
    typeof source.pumpRelayId !== 'string' ||
    (source.boilerRelayId && source.boilerRelayId === source.pumpRelayId) ||
    !Number.isInteger(source.valveOpenDelaySeconds) ||
    source.valveOpenDelaySeconds < minDelaySeconds ||
    source.valveOpenDelaySeconds > maxDelaySeconds ||
    !Object.values(groups).every((key) => Array.isArray(source[key]) && source[key].every(validId))
  )
    return false;
  const ids = assignedThermostats(source);
  return (
    ids.length <= maxThermostats &&
    ids.length === new Set(ids).size &&
    (!source.enabled ||
      (Boolean(source.boilerRelayId) &&
        ids.length > 0 &&
        (!source.floorThermostatIds.length || Boolean(source.pumpRelayId))))
  );
}

function validateHeatingSnapshot(snapshot) {
  if (
    !validHeatingSettings(snapshot) ||
    typeof snapshot.supported !== 'boolean' ||
    !Number.isSafeInteger(snapshot.revision) ||
    !validRelayState(snapshot.boilerActual) ||
    !validRelayState(snapshot.pumpActual) ||
    typeof snapshot.boilerDemand !== 'boolean' ||
    typeof snapshot.pumpDemand !== 'boolean' ||
    !Array.isArray(snapshot.thermostats) ||
    !snapshot.thermostats.every(
      (item) =>
        item &&
        validId(item.id) &&
        typeof item.name === 'string' &&
        ['heating', 'cooling'].includes(item.mode) &&
        validReading(item.temperatureC) &&
        validReading(item.setpointC) &&
        validRelayState(item.valveActual) &&
        typeof item.demand === 'boolean' &&
        typeof item.ready === 'boolean',
    )
  )
    throw new Error('ПЛК вернул неверный формат настроек отопления.');
}

export function createHeatingUI(context) {
  const { state, byId, hardwareElement: element } = context;
  const thermostatCatalog = (model) =>
    model.snapshot?.thermostats.filter((item) => item.mode === 'heating') || [];

  function acceptHeatingSnapshot(model, snapshot, replaceDraft) {
    validateHeatingSnapshot(snapshot);
    model.snapshot = snapshot;
    model.loaded = model.fresh = true;
    model.loadError = '';
    const config = heatingSettings(snapshot);
    const key = JSON.stringify(config);
    if (replaceDraft || !state.dirty.has(model.dirtyKey)) {
      model.draft = config;
      model.baseItems = key;
      model.baseRevision = snapshot.revision;
      model.conflict = false;
      context.dirty(model.dirtyKey, false);
    } else if (model.baseItems === key) {
      model.baseRevision = snapshot.revision;
      model.conflict = false;
    } else {
      model.conflict = true;
    }
  }

  function addHeatingClaims(model, add) {
    for (const [role, { field, name }] of Object.entries(outputs))
      for (const config of [model.snapshot, model.draft])
        add(config?.[field], model.id, role, name);
  }

  function validateBindings(model, config, claims) {
    const catalog = thermostatCatalog(model);
    const selected = assignedThermostats(config);
    if (config.enabled && (!config.boilerRelayId || !selected.length))
      throw new Error('Для включения отопления назначьте реле котла и хотя бы один термостат.');
    if (config.enabled && config.floorThermostatIds.length && !config.pumpRelayId)
      throw new Error('Для тёплого пола назначьте реле циркуляционного насоса.');
    if (config.boilerRelayId && config.boilerRelayId === config.pumpRelayId)
      throw new Error('Для котла и насоса нужны разные реле.');
    if (
      selected.length !== new Set(selected).size ||
      selected.some((id) => !catalog.some((item) => item.id === id))
    )
      throw new Error('Выберите разные сохранённые термостаты в режиме нагрева.');
    if (!validHeatingSettings(config))
      throw new Error(`Укажите целую задержку от ${minDelaySeconds} до ${maxDelaySeconds} с.`);
    for (const [role, { field, name }] of Object.entries(outputs)) {
      const id = config[field];
      if (!id) continue;
      const resource = state.controllerResources.find(
        (port) => port.kind === 'relay' && port.id === id,
      );
      const owners = context.otherPortClaims(id, model, role, claims);
      if (!resource) throw new Error(`Выберите доступное реле для «${name}».`);
      if (owners.length)
        throw new Error(`Реле ${id} занято: ${owners.map(context.ownerLabel).join(', ')}.`);
    }
  }

  function writeHeating(model, toggle = false) {
    if (!model.loaded || !model.fresh || (!toggle && model.conflict)) return;
    const enabled = toggle ? !model.snapshot.enabled : model.snapshot.enabled;
    const config = { ...heatingSettings(toggle ? model.snapshot : model.draft), enabled };
    const baseRevision = toggle ? model.snapshot.revision : model.baseRevision;
    context.controllerCommand(model, toggle ? 'enabled' : 'save', '', async (sessionVersion) => {
      // Stopping the module must remain possible when another controller invalidated a binding.
      if (!toggle || enabled) validateBindings(model, config, context.controllerClaims());
      const result = await context.post('/controllers/heating', { ...config, baseRevision });
      if (!context.currentSession(sessionVersion)) return;
      if (result.ok !== true) throw new Error('ПЛК не подтвердил сохранение настроек отопления.');
      acceptHeatingSnapshot(model, result, !toggle);
      await context.refreshControllerResources(sessionVersion);
      if (!context.currentSession(sessionVersion)) return;
      context.controllerNotice(
        model,
        toggle
          ? enabled
            ? 'Отопление включено.'
            : 'Отопление выключено.'
          : 'Настройки отопления сохранены.',
        'success',
      );
    });
  }

  function editHeating(model, field, value) {
    model.draft[field] = value;
    context.dirty(model.dirtyKey);
    context.renderControllers();
  }

  function bindHeating(model) {
    for (const [role, { field }] of Object.entries(outputs)) {
      byId(`heating-${role}-visual`).append(context.createControllerVisual());
      byId(`heating-${role}-relay`).addEventListener('change', (event) =>
        editHeating(model, field, event.target.value),
      );
    }
    byId('heating-valve-delay').addEventListener('input', (event) =>
      editHeating(model, 'valveOpenDelaySeconds', event.target.value),
    );
    for (const [group, field] of Object.entries(groups)) {
      byId(`heating-${group}-add`).addEventListener('click', () => {
        editHeating(model, field, [...model.draft[field], '']);
        byId(`heating-${group}-items`).lastElementChild?.querySelector('select').focus();
      });
    }
  }

  function createThermostatCard(model, group, index) {
    const field = groups[group];
    const list = byId(`heating-${group}-items`);
    const card = element('article', 'socket-card thermostat-card heating-thermostat');
    const visual = createThermostatVisual(context);
    const header = element('div', 'socket-card-header');
    const title = element('h4', 'socket-number');
    title.dataset.heatingThermostatName = '';
    const remove = element('button', 'socket-remove', 'Удалить');
    remove.type = 'button';
    remove.addEventListener('click', () => {
      editHeating(
        model,
        field,
        model.draft[field].filter((_, position) => position !== index),
      );
      const next = list.children[index] || list.lastElementChild;
      (next?.querySelector('select') || byId(`heating-${group}-add`)).focus();
    });
    header.append(title, remove);
    const select = element('select');
    select.id = `heating-${group}-thermostat-${index + 1}`;
    select.addEventListener('change', () => {
      const selected = [...model.draft[field]];
      selected[index] = select.value;
      editHeating(model, field, selected);
    });
    const label = element('label', '', 'Термостат');
    label.htmlFor = select.id;
    card.append(visual, header, label, select);
    return card;
  }

  function renderGroup(model, group, catalog, selected, editingDisabled) {
    const field = groups[group];
    const rows = model.loaded ? model.draft[field] : [];
    const list = byId(`heating-${group}-items`);
    while (list.children.length > rows.length) list.lastElementChild.remove();
    byId(`heating-${group}-empty`).hidden = !model.loaded || rows.length > 0;
    const free = catalog.filter((item) => !selected.includes(item.id)).length;
    byId(`heating-${group}-add`).disabled =
      editingDisabled ||
      rows.includes('') ||
      selected.length >= maxThermostats ||
      free <= selected.filter((id) => !id).length;

    for (const [index, id] of rows.entries()) {
      const card =
        list.children[index] || list.appendChild(createThermostatCard(model, group, index));
      const thermostat = catalog.find((item) => item.id === id);
      const saved = model.snapshot[field].includes(id);
      const live = model.fresh && saved ? thermostat : null;
      const title = thermostat?.name || id || 'Новый термостат';
      const heading = card.querySelector('[data-heating-thermostat-name]');
      if (heading.textContent !== title) heading.textContent = title;
      const select = card.querySelector('select');
      const options = catalog.map((item) => ({
        id: item.id,
        label: item.name,
        disabled: item.id !== id && selected.includes(item.id),
      }));
      if (id && !thermostat) options.push({ id, label: `${title} · недоступен`, disabled: true });
      context.groupedOptions(select, options, id, 'Выберите термостат');
      select.disabled = editingDisabled;
      const remove = card.querySelector('button');
      remove.disabled = editingDisabled;
      remove.setAttribute('aria-label', `Удалить термостат «${title}»`);
      const visual = card.querySelector('.thermostat-visual');
      const valve = live?.valveActual;
      const progress = !model.snapshot.enabled
        ? 'Отопление выключено'
        : live?.ready
          ? 'Контур готов'
          : live?.demand
            ? 'Ожидание открытия'
            : 'Нет запроса';
      const caption = !id
        ? 'Термостат не выбран'
        : !thermostat
          ? 'Термостат недоступен'
          : !saved
            ? 'Привязка не сохранена'
            : !live
              ? 'Нет данных'
              : valve === true
                ? 'Реле клапана включено'
                : valve === false
                  ? 'Реле клапана выключено'
                  : 'Нет данных о реле клапана';
      context.renderControllerVisual(visual, {
        icon: 'heating',
        tone: 'heating',
        state: valve === true ? 'on' : valve === false ? 'off' : 'unknown',
        label: title,
        caption,
        detail: live ? progress : '',
      });
      renderThermostatReadings(visual, live?.temperatureC, live?.setpointC);
      card.classList.toggle('socket-on', valve === true);
    }
  }

  function renderHeating(model, claims) {
    const relays = state.controllerResources
      .filter(({ kind }) => kind === 'relay')
      .map(({ id }) => id);
    const editingDisabled = !model.loaded || state.controllersBusy;
    for (const [role, { field, name, caption }] of Object.entries(outputs)) {
      const saved = model.snapshot?.[field] || '';
      const selected = model.loaded ? model.draft[field] : '';
      const actual = model.fresh && saved ? model.snapshot[`${role}Actual`] : null;
      const relayState = actual === true ? 'on' : actual === false ? 'off' : 'unknown';
      const detail = !saved
        ? 'Реле не назначено'
        : `${saved} · ${actual === true ? 'Реле включено' : actual === false ? 'Реле выключено' : 'Нет данных о реле'}`;
      const visual = byId(`heating-${role}-visual`).firstElementChild;
      context.renderControllerVisual(visual, {
        icon: role === 'boiler' ? 'heating-boiler' : 'heating-pump',
        state: relayState,
        caption,
        detail,
        label: `${name}. ${caption}. ${detail}.`,
      });
      const select = byId(`heating-${role}-relay`);
      context.controllerOptions(
        select,
        relays,
        selected,
        model,
        role,
        claims,
        true,
        'Не назначено',
      );
      select.disabled = editingDisabled;
      const status = byId(`heating-${role}-demand`);
      status.textContent = !model.loaded
        ? ''
        : selected !== saved
          ? 'Привязка изменится после сохранения.'
          : model.fresh && saved
            ? model.snapshot[`${role}Demand`]
              ? 'Автоматика запрашивает включение.'
              : 'Запроса на включение нет.'
            : '';
      status.hidden = !status.textContent;
    }
    const delay = byId('heating-valve-delay');
    const delayValue = model.loaded ? String(model.draft.valveOpenDelaySeconds) : '180';
    if (delay.value !== delayValue) delay.value = delayValue;
    delay.disabled = editingDisabled;
    const catalog = thermostatCatalog(model);
    const selected = model.loaded ? assignedThermostats(model.draft) : [];
    for (const group of Object.keys(groups))
      renderGroup(model, group, catalog, selected, editingDisabled);
  }

  return {
    validateHeatingSnapshot,
    acceptHeatingSnapshot,
    addHeatingClaims,
    bindHeating,
    renderHeating,
    writeHeating,
  };
}
