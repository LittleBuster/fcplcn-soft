/**
 * @file heating.ts
 * @brief Heating outputs, thermostat groups and revisioned controller settings.
 */
import type * as T from './types.ts';
import {
  bindBoilerProtection,
  boilerProtectionSettings,
  boilerProtectionSettingsError,
  defaults as protectionDefaults,
  renderBoilerProtection,
  usesBoilerProtectionSettings,
  validBoilerProtectionStatus,
} from './heating-protection.ts';
import { createThermostatVisual, renderThermostatReadings } from './thermostats.ts';

const outputs = {
  boiler: { field: 'boilerRelayId', name: 'Котёл', caption: 'Запрос тепла' },
  pump: { field: 'pumpRelayId', name: 'Насос тёплого пола', caption: 'Циркуляция пола' },
} as const;
const relayBindings = {
  ...outputs,
  restart: { field: 'restartRelayId', name: 'Перезапуск котла' },
} as const;
const probes = {
  boiler: {
    supply: { field: 'supplyMeteoId', temperature: 'supplyTemperatureC' },
    return: { field: 'returnMeteoId', temperature: 'returnTemperatureC' },
  },
  pump: {
    supply: { field: 'pumpSupplyMeteoId', temperature: 'pumpSupplyTemperatureC' },
    return: { field: 'pumpReturnMeteoId', temperature: 'pumpReturnTemperatureC' },
  },
} as const;
type ProbeGroup = (typeof probes)[keyof typeof probes];
type Probe = ProbeGroup[keyof ProbeGroup];
const probeBindings = Object.values(probes).flatMap((group) => Object.values<Probe>(group));
const boilerBindingFields = ['supplyMeteoId', 'returnMeteoId', 'restartRelayId'] as const;
const pumpSettings = ['pumpSupplyMeteoId', 'pumpReturnMeteoId'] as const;
const pumpDelays = {
  pumpOnDelaySeconds: 'heating-pump-on-delay',
  pumpOffDelaySeconds: 'heating-pump-off-delay',
} as const;
const pumpDelayFields = Object.keys(pumpDelays);
const pumpDelayMessages: Record<string, string> = {
  'waiting-on': 'Ожидает включения после открытия контура.',
  'waiting-off': 'Работает до конца задержки отключения.',
};
const optionalSettings = [...boilerBindingFields, ...pumpSettings];
const backupFields = [
  'enabled',
  'boilerRelayId',
  'pumpRelayId',
  'floorThermostatIds',
  'floorProbes',
  'airThermostatIds',
  'valveOpenDelaySeconds',
  ...optionalSettings,
  ...pumpDelayFields,
  'boilerProtection',
];
const groups = { floor: 'floorThermostatIds', air: 'airThermostatIds' } as const;
const maxThermostats = 16;
const minDelaySeconds = 1;
const maxDelaySeconds = 900;
const validId = (id: unknown) => typeof id === 'string' && /^[a-zA-Z0-9_-]{1,32}$/.test(id);
const validReading = (value: unknown) => value === null || Number.isFinite(value);
const validRelayState = (value: unknown) => value === null || typeof value === 'boolean';
const validDelay = (value: number | null | undefined | '', minimum = minDelaySeconds) =>
  typeof value === 'number' &&
  Number.isInteger(value) &&
  value >= minimum &&
  value <= maxDelaySeconds;
const supportsPumpDelays = (source: T.HeatingDraft | null) =>
  Boolean(source && pumpDelayFields.every((field) => Object.hasOwn(source, field)));

/** @brief Check that every floor probe belongs to one selected thermostat. */
function validFloorProbes(bindings: T.Heating['floorProbes'], floorIds: string[]) {
  if (!Array.isArray(bindings) || bindings.length > maxThermostats) return false;
  const assigned = new Set();
  for (const binding of bindings) {
    if (
      !binding ||
      typeof binding !== 'object' ||
      Object.keys(binding).length !== 2 ||
      !validId(binding.thermostatId) ||
      !validId(binding.meteoId) ||
      !floorIds.includes(binding.thermostatId) ||
      assigned.has(binding.thermostatId)
    )
      return false;
    assigned.add(binding.thermostatId);
  }
  return true;
}

/** @brief Check optional pump timings and the inherited startup delay. */
function validPumpDelays(source: T.Heating) {
  if (!pumpDelayFields.some((field) => Object.hasOwn(source, field))) return true;
  return (
    supportsPumpDelays(source) &&
    (source.pumpOnDelaySeconds === null || validDelay(source.pumpOnDelaySeconds)) &&
    validDelay(source.pumpOffDelaySeconds, 0)
  );
}

const isHeatingProbe = (item: T.Item) =>
  item.sensorType === 'onewire' ||
  item.sensorType === 'ntc10k' ||
  (item.sensorType === 'modbus_rtu' && item.modbus?.sensorModel === 'ntc10k');

const assignedThermostats = (settings: T.HeatingDraft) => [
  ...settings.floorThermostatIds,
  ...settings.airThermostatIds,
];

/** @brief Normalize the heating draft into a revision-comparable settings payload. */
function heatingSettings(source: T.HeatingDraft): T.Heating {
  return {
    boilerRelayId: source.boilerRelayId,
    pumpRelayId: source.pumpRelayId,
    floorThermostatIds: [...source.floorThermostatIds],
    ...(Array.isArray(source.floorProbes) && {
      floorProbes: source.floorThermostatIds.flatMap((id) =>
        source.floorProbes!.filter(({ thermostatId }) => thermostatId === id),
      ),
    }),
    airThermostatIds: [...source.airThermostatIds],
    valveOpenDelaySeconds: Number(source.valveOpenDelaySeconds),
    ...(supportsPumpDelays(source) && {
      pumpOnDelaySeconds:
        source.pumpOnDelaySeconds === '' || source.pumpOnDelaySeconds === null
          ? null
          : Number(source.pumpOnDelaySeconds),
      pumpOffDelaySeconds:
        source.pumpOffDelaySeconds === '' ? NaN : Number(source.pumpOffDelaySeconds),
    }),
    ...Object.fromEntries(
      optionalSettings
        .filter((field) => Object.hasOwn(source, field))
        .map((field) => [field, source[field]]),
    ),
    ...(source.boilerProtection && {
      boilerProtection: boilerProtectionSettings(source.boilerProtection),
    }),
  };
}

/** @brief Check the common settings shape used by status, backup preview and writes. */
export function validHeatingSettings(
  source: T.Heating,
  { backupVersion }: { backupVersion?: number } = {},
) {
  if (
    !source ||
    (backupVersion && Object.keys(source).some((field) => !backupFields.includes(field))) ||
    (backupVersion && backupVersion < 23 && Object.hasOwn(source, 'floorProbes')) ||
    (backupVersion === 23 && !source.floorProbes?.length) ||
    (backupVersion === 24 && Object.hasOwn(source, 'floorProbes') && !source.floorProbes?.length) ||
    (backupVersion &&
      backupVersion < 22 &&
      pumpDelayFields.some((field) => Object.hasOwn(source, field))) ||
    (backupVersion === 22 && !supportsPumpDelays(source)) ||
    (backupVersion &&
      backupVersion >= 22 &&
      source.pumpOnDelaySeconds === null &&
      source.pumpOffDelaySeconds === 0) ||
    !validPumpDelays(source) ||
    (backupVersion === 17 && optionalSettings.some((field) => Object.hasOwn(source, field))) ||
    (backupVersion === 18 &&
      (!boilerBindingFields.some((field) => Boolean(source[field])) ||
        pumpSettings.some((field) => Object.hasOwn(source, field)))) ||
    ((backupVersion === 17 || backupVersion === 18) && Object.hasOwn(source, 'boilerProtection')) ||
    (backupVersion &&
      backupVersion < 21 &&
      source.boilerProtection &&
      Object.hasOwn(source.boilerProtection, 'powerLineId')) ||
    (backupVersion === 19 &&
      (!source.boilerProtection ||
        (!usesBoilerProtectionSettings(source.boilerProtection) &&
          !pumpSettings.some((field) => Boolean(source[field]))) ||
        optionalSettings.some((field) => !Object.hasOwn(source, field)))) ||
    (backupVersion === 21 &&
      (!source.boilerProtection?.powerLineId ||
        optionalSettings.some((field) => !Object.hasOwn(source, field)))) ||
    boilerProtectionSettingsError(source) ||
    typeof source.enabled !== 'boolean' ||
    typeof source.boilerRelayId !== 'string' ||
    typeof source.pumpRelayId !== 'string' ||
    (source.boilerRelayId && source.boilerRelayId === source.pumpRelayId) ||
    (Object.hasOwn(source, 'restartRelayId') &&
      (typeof source.restartRelayId !== 'string' ||
        (source.restartRelayId &&
          [source.boilerRelayId, source.pumpRelayId].includes(source.restartRelayId)))) ||
    probeBindings.some(
      ({ field }) =>
        Object.hasOwn(source, field) && source[field] !== '' && !validId(source[field]),
    ) ||
    !validDelay(source.valveOpenDelaySeconds) ||
    !Object.values(groups).every((key) => Array.isArray(source[key]) && source[key].every(validId))
  )
    return false;
  if (
    Object.hasOwn(source, 'floorProbes') &&
    !validFloorProbes(source.floorProbes, source.floorThermostatIds)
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

/** @brief Check actuator states, temperatures and groups in a PLC reply. */
function validateHeatingSnapshot(snapshot: T.Snapshot) {
  if (
    !validHeatingSettings(snapshot) ||
    !validBoilerProtectionStatus(snapshot) ||
    typeof snapshot.supported !== 'boolean' ||
    !Number.isSafeInteger(snapshot.revision) ||
    !validRelayState(snapshot.boilerActual) ||
    !validRelayState(snapshot.pumpActual) ||
    probeBindings.some(
      ({ temperature }) =>
        Object.hasOwn(snapshot, temperature) && !validReading(snapshot[temperature]),
    ) ||
    typeof snapshot.boilerDemand !== 'boolean' ||
    typeof snapshot.pumpDemand !== 'boolean' ||
    (Object.hasOwn(snapshot, 'pumpDelayState') &&
      snapshot.pumpDelayState !== null &&
      !Object.hasOwn(pumpDelayMessages, snapshot.pumpDelayState)) ||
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

/** @brief Connect the boiler, pump and thermostat groups to the controller editor. */
export function createHeatingUI(context: T.UI) {
  const { state, byId, controllers, hardwareElement: element } = context;
  const thermostatCatalog = (model: T.HeatingModel) =>
    model.snapshot?.thermostats.filter((item) => item.mode === 'heating') || [];
  const meteoCatalog = () =>
    controllers.find((model) => model.isMeteo)?.snapshot?.items.filter(isHeatingProbe) || [];
  const powerLines = () => controllers.find((model) => model.isPower)?.snapshot?.items || [];
  const probeSelect = (output: string, role: string) =>
    byId<HTMLSelectElement>(
      output === 'boiler' ? `heating-${role}-meteo` : `heating-pump-${role}-meteo`,
    );

  /** @brief Retain local edits and identify concurrent heating configuration changes. */
  function acceptHeatingSnapshot(
    model: T.HeatingModel,
    snapshot: T.Snapshot,
    replaceDraft: boolean,
  ) {
    validateHeatingSnapshot(snapshot);
    model.snapshot = snapshot;
    model.loaded = model.fresh = true;
    const config = heatingSettings(snapshot);
    const key = JSON.stringify(config);
    if (replaceDraft || !state.dirty.has(model.dirtyKey)) {
      model.draft = config;
      model.baseItems = key;
      model.baseBootId = snapshot.expectedBootId;
      model.baseRevision = snapshot.revision;
      model.conflict = false;
      context.dirty(model.dirtyKey, false);
    } else if (model.baseItems === key && model.baseBootId === snapshot.expectedBootId) {
      model.baseRevision = snapshot.revision;
      model.conflict = false;
    } else {
      model.conflict = true;
    }
  }

  /** @brief Reserve relay assignments from both the saved and editable configurations. */
  function addHeatingClaims(
    model: T.HeatingModel,
    add: (port: string | undefined, controller: string, owner: string, name: string) => void,
  ) {
    for (const [role, { field, name }] of Object.entries(relayBindings))
      for (const config of [model.snapshot, model.draft] as const)
        add(config?.[field], model.id, role, name);
  }

  /** @brief Reveal the unassigned control in Home before reporting a validation failure. */
  function missingBinding(controlId: string, message: string) {
    // Home splits this form into tabs. Reveal the field that needs attention.
    byId(controlId).dispatchEvent(new Event('fcplcn:show-field', { bubbles: true }));
    throw new Error(message);
  }

  /** @brief Check selected heating devices and relay reservations before saving. */
  function validateBindings(model: T.HeatingModel, config: T.Heating, claims: T.Claim[]) {
    const catalog = thermostatCatalog(model);
    const selected = assignedThermostats(config);
    if (config.enabled && !config.boilerRelayId) {
      const available = state.controllerResources.some(
        (port) =>
          port.kind === 'relay' &&
          !context.otherPortClaims(port.id, model, 'boiler', claims).length,
      );
      missingBinding(
        'heating-boiler-relay',
        available
          ? 'В разделе «Котёл» выберите реле запроса тепла и сохраните настройки.'
          : 'Нет свободного реле для котла. Освободите отдельный выход и назначьте его в разделе «Котёл».',
      );
    }
    if (config.enabled && !selected.length)
      missingBinding(
        'heating-air-add',
        catalog.length
          ? 'Добавьте термостат в «Воздух» или «Тёплый пол» и сохраните настройки.'
          : 'Сначала создайте и сохраните термостат в режиме нагрева в модуле «Термостат».',
      );
    if (config.enabled && config.floorThermostatIds.length && !config.pumpRelayId)
      missingBinding(
        'heating-pump-relay',
        'Для тёплого пола назначьте реле циркуляционного насоса.',
      );
    if (config.boilerRelayId && config.boilerRelayId === config.pumpRelayId)
      throw new Error('Для котла и насоса нужны разные реле.');
    if (
      config.restartRelayId &&
      [config.boilerRelayId, config.pumpRelayId].includes(config.restartRelayId)
    )
      throw new Error('Для перезапуска котла назначьте отдельное реле.');
    if (
      selected.length !== new Set(selected).size ||
      selected.some((id) => !catalog.some((item) => item.id === id))
    )
      throw new Error('Выберите разные сохранённые термостаты в режиме нагрева.');
    const meteo = meteoCatalog();
    if (
      probeBindings.some(
        ({ field }) =>
          config[field] &&
          config[field] !== model.snapshot![field] &&
          !meteo.some(({ id }) => id === config[field]),
      ) ||
      config.floorProbes?.some(
        ({ thermostatId, meteoId }) =>
          !model.snapshot!.floorProbes?.some(
            (saved) => saved.thermostatId === thermostatId && saved.meteoId === meteoId,
          ) && !meteo.some(({ id }) => id === meteoId),
      )
    )
      throw new Error('Выберите DS18B20 или NTC-10K из «Метео» этого контроллера.');
    const protectionError = boilerProtectionSettingsError(config);
    if (protectionError) throw new Error(protectionError);
    if (!validPumpDelays(config))
      throw new Error(
        'Проверьте задержки насоса. Включение от 1 до 900 с, отключение от 0 до 900 с.',
      );
    const lineId = config.boilerProtection?.powerLineId;
    if (
      lineId &&
      lineId !== model.snapshot!.boilerProtection?.powerLineId &&
      ![...powerLines(), ...(model.remotePowerLines || [])].some(({ id }) => id === lineId)
    )
      throw new Error('Выберите доступную линию питания из списка.');
    if (
      (config.boilerProtection?.targetC ?? 0) > 0 &&
      !meteo.some(({ id }) => id === config.supplyMeteoId)
    )
      throw new Error('Для защиты котла выберите датчик подачи в списке местных датчиков.');
    if (!validHeatingSettings(config))
      throw new Error(`Укажите целую задержку от ${minDelaySeconds} до ${maxDelaySeconds} с.`);
    for (const [role, { field, name }] of Object.entries(relayBindings)) {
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

  /** @brief Clear every binding supported by this PLC, including optional settings inherited on omission. */
  function resetHeatingSettings(source: T.Heating): T.Heating {
    return {
      boilerRelayId: '',
      pumpRelayId: '',
      valveOpenDelaySeconds: 180,
      floorThermostatIds: [],
      airThermostatIds: [],
      ...(source.floorProbes && { floorProbes: [] }),
      ...(supportsPumpDelays(source) && { pumpOnDelaySeconds: null, pumpOffDelaySeconds: 0 }),
      ...Object.fromEntries(
        optionalSettings
          .filter((field) => Object.hasOwn(source, field))
          .map((field) => [field, '']),
      ),
      ...(source.boilerProtection && {
        boilerProtection: {
          ...protectionDefaults,
          ...(Object.hasOwn(source.boilerProtection, 'powerLineId') && { powerLineId: '' }),
        },
      }),
    };
  }

  /** @brief Keep edits made while disabled, but clear all bindings on confirmed module shutdown. */
  function writeHeating(model: T.HeatingModel, toggle = false) {
    if (!model.snapshot || !model.loaded || !model.fresh || (!toggle && model.conflict)) return;
    const enabled = toggle ? !model.snapshot!.enabled : model.snapshot!.enabled;
    const reset = toggle && !enabled;
    const settings = reset
      ? resetHeatingSettings(model.snapshot)
      : heatingSettings(toggle ? model.snapshot : model.draft);
    const config = { ...settings, enabled };
    const baseRevision = toggle ? model.snapshot!.revision : model.baseRevision;
    const expectedBootId = toggle ? model.snapshot.expectedBootId : model.baseBootId;
    context.controllerCommand(model, toggle ? 'enabled' : 'save', '', async (sessionVersion) => {
      // Stopping the module must remain possible when another controller invalidated a binding.
      if (toggle && enabled && state.dirty.has(model.dirtyKey))
        throw new Error('Сохраните изменения в отоплении перед включением модуля.');
      if (!reset) validateBindings(model, config, context.controllerClaims());
      const result = await context.post('/controllers/heating', {
        ...config,
        baseRevision,
        expectedBootId,
      });
      if (!context.currentSession(sessionVersion)) return;
      if (result.ok !== true || result.enabled !== enabled)
        throw new Error('ПЛК не подтвердил сохранение настроек отопления.');
      acceptHeatingSnapshot(model, result, !toggle || reset);
      await context.refreshControllerResources(sessionVersion);
      if (!context.currentSession(sessionVersion)) return;
      context.controllerNotice(
        model,
        toggle
          ? enabled
            ? 'Отопление включено.'
            : 'Отопление выключено. Настройки сброшены.'
          : 'Настройки отопления сохранены.',
        'success',
      );
    });
  }

  /** @brief Apply a draft change and drop probes for removed floor thermostats. */
  function editHeating<K extends keyof T.HeatingDraft>(
    model: T.HeatingModel,
    field: K,
    value: T.HeatingDraft[K],
  ) {
    model.draft[field] = value;
    if (field === groups.floor && model.draft.floorProbes)
      model.draft.floorProbes = model.draft.floorProbes.filter(({ thermostatId }) =>
        model.draft.floorThermostatIds.includes(thermostatId),
      );
    context.dirty(model.dirtyKey);
    context.renderControllers();
  }

  /** @brief Attach heating controls and create live supply and return readings. */
  function bindHeating(model: T.HeatingModel) {
    for (const [output, bindings] of Object.entries(probes)) {
      const visual = context.createControllerVisual();
      byId(`heating-${output}-visual`).append(visual);
      for (const [role, { field }] of Object.entries<Probe>(bindings)) {
        const reading = element('span', `heating-temperature heating-temperature-${role}`);
        const value = element('strong');
        value.dataset.heatingTemperature = role;
        reading.append(element('span', '', role === 'supply' ? 'Подача' : 'Обратка'), value);
        reading.hidden = true;
        visual.append(reading);
        probeSelect(output, role).addEventListener('change', (event) =>
          editHeating(
            model,
            field,
            (event.currentTarget as HTMLInputElement | HTMLSelectElement).value,
          ),
        );
      }
    }
    for (const [role, { field }] of Object.entries(relayBindings))
      byId(`heating-${role}-relay`).addEventListener('change', (event) =>
        editHeating(
          model,
          field,
          (event.currentTarget as HTMLInputElement | HTMLSelectElement).value,
        ),
      );
    byId<HTMLInputElement>('heating-valve-delay').addEventListener('input', (event) =>
      editHeating(
        model,
        'valveOpenDelaySeconds',
        (event.currentTarget as HTMLInputElement | HTMLSelectElement).value,
      ),
    );
    for (const [field, id] of Object.entries(pumpDelays) as [keyof typeof pumpDelays, string][])
      byId(id).addEventListener('input', (event) =>
        editHeating(
          model,
          field,
          (event.currentTarget as HTMLInputElement | HTMLSelectElement).value,
        ),
      );
    bindBoilerProtection(model, byId, editHeating);
    for (const [group, field] of Object.entries(groups)) {
      byId<HTMLButtonElement>(`heating-${group}-add`).addEventListener('click', () => {
        editHeating(model, field, [...model.draft[field], '']);
        byId(`heating-${group}-items`).lastElementChild?.querySelector('select')?.focus();
      });
    }
  }

  /** @brief Build a removable thermostat assignment for a heating group. */
  function createThermostatCard(model: T.HeatingModel, group: keyof typeof groups, index: number) {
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
      const next = (list.children[index] as HTMLElement) || list.lastElementChild;
      (next?.querySelector('select') || byId<HTMLButtonElement>(`heating-${group}-add`)).focus();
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
    if (group === 'floor') {
      const wrapper = element('div', 'heating-floor-probe');
      const probe = element('select');
      probe.id = `heating-floor-probe-${index + 1}`;
      const probeLabel = element('label', '', 'Датчик температуры пола');
      probeLabel.htmlFor = probe.id;
      probe.addEventListener('change', () => {
        const thermostatId = model.draft[field][index];
        if (!thermostatId || !model.draft.floorProbes) return;
        const next = model.draft.floorProbes.filter(
          (binding) => binding.thermostatId !== thermostatId,
        );
        if (probe.value) next.push({ thermostatId, meteoId: probe.value });
        editHeating(model, 'floorProbes', next);
      });
      wrapper.append(probeLabel, probe);
      card.append(wrapper);
    }
    return card;
  }

  /** @brief Populate the optional floor probe selector for one thermostat. */
  function renderFloorProbe(
    card: HTMLElement,
    model: T.HeatingModel,
    thermostatId: string,
    meteo: T.Reading[],
    editingDisabled: boolean,
  ) {
    const wrapper = card.querySelector<HTMLSelectElement>('.heating-floor-probe')!;
    const selection = model.draft.floorProbes;
    wrapper.hidden = !selection;
    if (!selection) return;
    const probe = wrapper.querySelector('select')!;
    const selected =
      selection.find((binding) => binding.thermostatId === thermostatId)?.meteoId || '';
    const options: T.OptionEntry[] = meteo.map(({ id, name }) => ({ id, label: name || id }));
    if (selected && !options.some(({ id }) => id === selected))
      options.push({ id: selected, label: `${selected} · недоступен`, disabled: true });
    context.groupedOptions(probe, options, selected, 'Без отдельного датчика');
    probe.disabled = editingDisabled || !thermostatId;
  }

  /** @brief Reconcile thermostat assignments and available choices for one group. */
  function renderGroup(
    model: T.HeatingModel,
    group: keyof typeof groups,
    catalog: T.Reading[],
    selected: string[],
    editingDisabled: boolean,
  ) {
    const field = groups[group];
    const rows = model.loaded ? model.draft[field] : [];
    const thermostats = controllers.find((entry) => entry.isThermostat);
    const list = byId(`heating-${group}-items`);
    const meteo = group === 'floor' ? meteoCatalog() : [];
    while (list.children.length > rows.length) list.lastElementChild!.remove();
    byId(`heating-${group}-empty`).hidden = !model.loaded || rows.length > 0;
    const free = catalog.filter((item) => !selected.includes(item.id)).length;
    byId<HTMLButtonElement>(`heating-${group}-add`).disabled =
      editingDisabled ||
      rows.includes('') ||
      selected.length >= maxThermostats ||
      free <= selected.filter((id) => !id).length;

    for (const [index, id] of rows.entries()) {
      const card =
        (list.children[index] as HTMLElement) ||
        list.appendChild(createThermostatCard(model, group, index));
      const thermostat = catalog.find((item) => item.id === id);
      const saved = model.snapshot![field].includes(id);
      const live = model.fresh && saved ? thermostat : null;
      const title = thermostat?.name || id || 'Новый термостат';
      const heading = card.querySelector<HTMLElement>('[data-heating-thermostat-name]')!;
      if (heading.textContent !== title) heading.textContent = title;
      const select = card.querySelector('select')!;
      const options = catalog.map((item) => ({
        id: item.id,
        label: item.name,
        disabled: item.id !== id && selected.includes(item.id),
      }));
      if (id && !thermostat) options.push({ id, label: `${title} · недоступен`, disabled: true });
      context.groupedOptions(select, options, id, 'Выберите термостат');
      select.disabled = editingDisabled;
      if (group === 'floor') renderFloorProbe(card, model, id, meteo, editingDisabled);
      const remove = card.querySelector<HTMLButtonElement>('.socket-remove')!;
      remove.disabled = editingDisabled;
      remove.setAttribute('aria-label', `Удалить термостат «${title}»`);
      const visual = card.querySelector<HTMLElement>('.thermostat-visual')!;
      const valve = live?.valveActual;
      // The heating catalogue reports the valve position, not the thermostat's permission.
      const regulator = thermostats?.snapshot?.items.find((item) => item.id === id);
      const monitoring =
        thermostats?.fresh &&
        thermostats.snapshot?.enabled &&
        !thermostats.uncertain.has(id) &&
        regulator?.enabled &&
        !regulator.inhibited &&
        regulator.sensorAvailable &&
        regulator.available &&
        regulator.actual === false &&
        !regulator.state;
      const progress = !model.snapshot!.enabled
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
        state:
          valve === true ? 'on' : valve === false ? (monitoring ? 'standby' : 'off') : 'unknown',
        label: title,
        caption,
        detail: live ? progress : '',
      });
      renderThermostatReadings(visual, live?.temperatureC, live?.setpointC);
      card.classList.toggle('socket-on', valve === true);
    }
  }

  /** @brief Show the assigned and confirmed supply and return temperatures. */
  function renderProbes(
    model: T.HeatingModel,
    output: keyof typeof probes,
    visual: HTMLElement,
    meteo: T.Reading[],
    editingDisabled: boolean,
  ) {
    const snapshot: Partial<T.Snapshot> = model.snapshot || {};
    const bindings = probes[output];
    const options: T.OptionEntry[] = meteo.map(({ id, name }) => ({ id, label: name || id }));
    visual.classList.toggle(
      'heating-visual-with-probes',
      Object.values<Probe>(bindings).some(({ field }) => Object.hasOwn(snapshot, field)),
    );
    for (const [role, { field, temperature }] of Object.entries<Probe>(bindings)) {
      const supported = Object.hasOwn(snapshot, field);
      const value = visual.querySelector<HTMLElement>(`[data-heating-temperature="${role}"]`)!;
      const selected = model.loaded ? model.draft[field] || '' : '';
      const available = selected === snapshot[field] && meteo.some(({ id }) => id === selected);
      const actual = model.fresh && available ? snapshot[temperature] : null;
      const known = typeof actual === 'number' && Number.isFinite(actual);
      const text = known ? `${actual.toFixed(1)} °C` : '—';
      if (value.textContent !== text) value.textContent = text;
      value.classList.toggle('has-value', known);
      value.parentElement!.hidden = !supported;

      const select = probeSelect(output, role);
      select.parentElement!.hidden = !supported;
      const choices =
        selected && !meteo.some(({ id }) => id === selected)
          ? [...options, { id: selected, label: `${selected} · недоступен`, disabled: true }]
          : options;
      context.groupedOptions(select, choices, selected, 'Не назначен');
      select.disabled = editingDisabled || !supported;
    }
  }

  /** @brief Populate the optional boiler restart output. */
  function renderRestartRelay(
    model: T.HeatingModel,
    relays: string[],
    claims: T.Claim[],
    editingDisabled: boolean,
  ) {
    const snapshot: Partial<T.Snapshot> = model.snapshot || {};
    const restartSupported = Object.hasOwn(snapshot, 'restartRelayId');
    const restart = byId<HTMLSelectElement>('heating-restart-relay');
    restart.parentElement!.hidden = !restartSupported;
    byId('heating-restart-hint').textContent = snapshot.boilerProtection
      ? 'При включении реле контактор отключает питание котла.'
      : 'Назначенное реле резервируется для будущей функции перезапуска котла.';
    context.controllerOptions(
      restart,
      relays,
      model.loaded ? model.draft.restartRelayId || '' : '',
      model,
      'restart',
      claims,
      true,
      'Не назначено',
    );
    restart.disabled = editingDisabled || !restartSupported;
  }

  /** @brief Refresh heating outputs, protection settings and thermostat groups. */
  function renderHeating(model: T.HeatingModel, claims: T.Claim[]) {
    const relays = state.controllerResources
      .filter(({ kind }) => kind === 'relay')
      .map(({ id }) => id);
    const editingDisabled = !model.loaded || state.controllersBusy;
    const meteo = meteoCatalog();
    for (const [role, { field, name, caption }] of Object.entries(outputs) as [
      keyof typeof outputs,
      (typeof outputs)[keyof typeof outputs],
    ][]) {
      const saved = model.snapshot?.[field] || '';
      const selected = model.loaded ? model.draft[field] : '';
      const actual = model.fresh && saved ? model.snapshot![`${role}Actual`] : null;
      const relayState = actual === true ? 'on' : actual === false ? 'off' : 'unknown';
      const detail = !saved
        ? 'Реле не назначено'
        : `${saved} · ${actual === true ? 'Реле включено' : actual === false ? 'Реле выключено' : 'Нет данных о реле'}`;
      const visual = byId(`heating-${role}-visual`).firstElementChild as HTMLElement;
      context.renderControllerVisual(visual, {
        icon: role === 'boiler' ? 'heating-boiler' : 'heating-pump',
        state: relayState,
        caption,
        detail,
        label: `${name}. ${caption}. ${detail}.`,
      });
      renderProbes(model, role, visual, meteo, editingDisabled);
      const select = byId<HTMLSelectElement>(`heating-${role}-relay`);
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
      const delayState = role === 'pump' ? model.snapshot?.pumpDelayState : null;
      status.textContent = !model.loaded
        ? ''
        : selected !== saved
          ? 'Привязка изменится после сохранения.'
          : model.fresh && saved
            ? (pumpDelayMessages[delayState || ''] ??
              (model.snapshot![`${role}Demand`]
                ? 'Автоматика запрашивает включение.'
                : 'Запроса на включение нет.'))
            : '';
      status.hidden = !status.textContent;
    }
    renderRestartRelay(model, relays, claims, editingDisabled);
    renderBoilerProtection(model, context, editingDisabled, powerLines());
    renderPumpDelays(model, editingDisabled);
    const delay = byId<HTMLInputElement>('heating-valve-delay');
    const delayValue = model.loaded ? String(model.draft.valveOpenDelaySeconds) : '180';
    if (delay.value !== delayValue) delay.value = delayValue;
    delay.disabled = editingDisabled;
    const catalog = thermostatCatalog(model);
    const selected = model.loaded ? assignedThermostats(model.draft) : [];
    for (const group of Object.keys(groups) as (keyof typeof groups)[])
      renderGroup(model, group, catalog, selected, editingDisabled);
  }

  /** @brief Show editable pump delays and the inherited valve timing. */
  function renderPumpDelays(model: T.HeatingModel, editingDisabled: boolean) {
    const pumpDelaySupported = supportsPumpDelays(model.snapshot);
    const pumpDelayDraft = supportsPumpDelays(model.draft);
    byId('heating-pump-delays').hidden = !pumpDelaySupported;
    for (const [field, id] of Object.entries(pumpDelays) as [keyof typeof pumpDelays, string][]) {
      const input = byId<HTMLInputElement>(id);
      const value = String(model.draft[field] ?? '');
      if (input.value !== value) input.value = value;
      input.disabled = editingDisabled || !pumpDelaySupported || !pumpDelayDraft;
    }
    const inheritedDelay = Number(model.draft.valveOpenDelaySeconds);
    byId<HTMLInputElement>(pumpDelays.pumpOnDelaySeconds).placeholder = String(
      validDelay(inheritedDelay) ? inheritedDelay : (model.snapshot?.valveOpenDelaySeconds ?? 180),
    );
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
