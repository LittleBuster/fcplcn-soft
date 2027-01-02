/**
 * @file controllers.ts
 * @brief Controller resource claims, configuration and confirmed runtime state.
 */
import type * as T from './types.ts';
import { serviceError } from './errors.ts';
import { meteoSettings, validMeteoItem } from './meteo.ts';
import { buttonCatalogue, buttonsSettings, validButtonItem } from './buttons.ts';
import { createHeatingUI } from './heating.ts';
import { remotePowerCatalogue } from './heating-protection.ts';
import { leakSensorOwner, leakSettings, validLeakItem } from './leaks.ts';
import { createPowerUI, powerSettings, validatePowerSnapshot } from './power.ts';
import { validSecuritySensorType } from './security.ts';
import { validThermostatDwell, defaultThermostatDwell } from './thermostats.ts';

/** @brief Coordinate controller drafts, revision checks and hardware reservations. */
export function createControllersUI(context: T.UI) {
  const { controllers, state } = context;
  const heating = createHeatingUI(context);
  const power = createPowerUI(context);
  let noticeTimer: number | null = null;
  let noticeVersion = 0;
  const api = context.api;
  const byId = context.byId;
  const controllerIcon = context.controllerIcon;
  const createControllerVisual = context.createControllerVisual;
  const errorMessage = context.errorMessage;
  const hardwareElement = context.hardwareElement;
  const iconHeading = context.iconHeading;
  const post = context.post;
  const renderControllerVisual = context.renderControllerVisual;

  /** @brief Check whether the visible session should poll controller state. */
  function controllersActive() {
    return state.authenticated && state.activeTab === 'controllers' && !document.hidden;
  }

  /** @brief Change the selected module, discarding any pending focus from a rule link. */
  function selectControllerView(id: string) {
    state.controllersView = id;
    state.initialIrrigationRule = '';
    context.syncPageLocation();
  }

  /** @brief Keep one current controller notification; successful confirmations expire. */
  function controllerNotice(model: T.Model, message: string, kind = '') {
    const version = ++noticeVersion;
    if (noticeTimer !== null) window.clearTimeout(noticeTimer);
    noticeTimer = null;
    for (const entry of controllers) {
      entry.notice = '';
      entry.noticeKind = '';
    }
    model.notice = message;
    model.noticeKind = kind;
    if (message && kind === 'success') {
      const sessionVersion = state.sessionVersion;
      noticeTimer = window.setTimeout(() => {
        if (version !== noticeVersion) return;
        noticeTimer = null;
        if (!state.authenticated || sessionVersion !== state.sessionVersion) return;
        model.notice = '';
        model.noticeKind = '';
        renderControllers();
      }, 4000);
    }
  }

  /** @brief Build a settings-only DTO; runtime readings and thermostat enabled flags stay out. */
  function projectSettings(items: T.Item[], model: T.Model) {
    if (model?.isPower) return powerSettings(items);
    if (model?.isLeaks) return leakSettings(items);
    if (model?.isButtons) return buttonsSettings(items);
    if (model?.isSecurity)
      return items.map(({ id, name, inputId, sensorType, entryDelay }) => ({
        id,
        name,
        inputId,
        sensorType,
        entryDelay,
      }));
    if (model?.isMeteo) return meteoSettings(items);
    if (model?.isIrrigation)
      return items.map(({ id, name, relayId, tankId = '', days, startTime, durationMinutes }) => ({
        id,
        name,
        relayId,
        tankId,
        days: [...days],
        startTime,
        durationMinutes: Number(durationMinutes),
      }));
    if (model?.isTank)
      return items.map(({ id, name, pumpRelayId, valveRelayId, levelInputs, fillLevel }) => ({
        id,
        name,
        pumpRelayId: pumpRelayId || '',
        valveRelayId: valveRelayId || '',
        levelInputs: [...levelInputs],
        fillLevel: Number(fillLevel),
      }));
    if (model?.isThermostat)
      return items.map((item) => ({
        id: item.id,
        name: item.name,
        meteoId: item.meteoId,
        relayId: item.relayId,
        inputId: item.inputId || '',
        mode: item.mode,
        setpointC: context.thermostatNumber(item.setpointC),
        hysteresisC: context.thermostatNumber(item.hysteresisC),
        ...(item.minOnSeconds !== undefined && {
          minOnSeconds: context.thermostatNumber(item.minOnSeconds),
          minOffSeconds: context.thermostatNumber(item.minOffSeconds),
        }),
      }));
    return items.map((item) => ({
      id: item.id,
      name: item.name,
      relayId: item.relayId,
      inputId: item.inputId || '',
    }));
  }

  // Only the fields of the current controller are meaningful on each draft.
  /** @brief Project editor rows onto the settings fields of the current module. */
  function controllerSettings(items: T.Item[], model: T.Model) {
    return projectSettings(items, model) as T.Item[];
  }

  /** @brief Normalize settings for comparisons independent of item ordering. */
  function controllerItemsKey(items: T.Item[], model: T.Model) {
    if (model?.isSecurity)
      return JSON.stringify({
        common: context.securityCommonSettings(model.snapshot),
        items: controllerSettings(items, model),
      });
    return JSON.stringify(
      controllerSettings(items, model).sort((a, b) => a.id.localeCompare(b.id)),
    );
  }

  /** @brief Check the module-specific payload before exposing it to the editor. */
  function validateControllerSnapshot(snapshot: T.Snapshot, model: T.Model) {
    if (model.isHeating) return heating.validateHeatingSnapshot(snapshot);
    if (model.isPower) return validatePowerSnapshot(snapshot);
    if (model.isSecurity) {
      if (
        !snapshot ||
        !Number.isSafeInteger(snapshot.revision) ||
        typeof snapshot.enabled !== 'boolean' ||
        typeof snapshot.armed !== 'boolean' ||
        typeof snapshot.triggered !== 'boolean' ||
        !Array.isArray(snapshot.keys) ||
        snapshot.keys.length > 16 ||
        !snapshot.keys.every(
          (key) =>
            key &&
            typeof key.id === 'string' &&
            typeof key.name === 'string' &&
            context.validIbuttonAddress(key.address),
        ) ||
        typeof snapshot.sirenRelayId !== 'string' ||
        typeof snapshot.readerPortId !== 'string' ||
        !(['entryDelaySeconds', 'exitDelaySeconds'] as const).every(
          (key) => Number.isInteger(snapshot[key]) && snapshot[key] >= 0 && snapshot[key] <= 300,
        ) ||
        !Array.isArray(snapshot.items) ||
        snapshot.items.length > 16 ||
        !snapshot.items.every(
          (item) =>
            item &&
            /^[a-zA-Z0-9_-]{1,32}$/.test(item.id) &&
            typeof item.name === 'string' &&
            typeof item.inputId === 'string' &&
            validSecuritySensorType(item.sensorType) &&
            typeof item.entryDelay === 'boolean',
        ) ||
        !Array.isArray(snapshot.ports?.inputs) ||
        !Array.isArray(snapshot.ports?.sensors) ||
        !Array.isArray(snapshot.ports?.relays)
      )
        throw new Error('Контроллер вернул неверный формат охраны.');
      return;
    }
    if (
      !snapshot ||
      !Number.isSafeInteger(snapshot.revision) ||
      typeof snapshot.enabled !== 'boolean' ||
      !Array.isArray(snapshot.items) ||
      snapshot.items.length > 16 ||
      !snapshot.items.every(
        (item) =>
          item &&
          /^[a-zA-Z0-9_-]{1,32}$/.test(item.id) &&
          typeof item.name === 'string' &&
          (model.isLeaks
            ? validLeakItem(item)
            : model.isButtons
              ? validButtonItem(item)
              : model.isMeteo
                ? validMeteoItem(item)
                : model.isIrrigation
                  ? context.irrigationParametersValid(item) && typeof item.enabled === 'boolean'
                  : model.isTank
                    ? typeof item.pumpRelayId === 'string' &&
                      typeof item.valveRelayId === 'string' &&
                      Array.isArray(item.levelInputs) &&
                      item.levelInputs.length >= 1 &&
                      item.levelInputs.length <= 3 &&
                      item.levelInputs.every((id) => typeof id === 'string') &&
                      Number.isInteger(item.fillLevel) &&
                      typeof item.enabled === 'boolean'
                    : model.isThermostat
                      ? typeof item.meteoId === 'string' &&
                        typeof item.relayId === 'string' &&
                        typeof item.inputId === 'string' &&
                        typeof item.enabled === 'boolean' &&
                        ['heating', 'cooling'].includes(item.mode) &&
                        Number.isFinite(item.setpointC) &&
                        Number.isFinite(item.hysteresisC) &&
                        ((item.minOnSeconds === undefined && item.minOffSeconds === undefined) ||
                          validThermostatDwell(item))
                      : typeof item.relayId === 'string' && typeof item.inputId === 'string'),
      ) ||
      new Set(snapshot.items.map((item) => item.id)).size !== snapshot.items.length ||
      (model.isButtons
        ? !Array.isArray(snapshot.ports?.inputs)
        : model.isMeteo
          ? !Array.isArray(snapshot.ports?.sensors) ||
            (snapshot.ports.analogInputs !== undefined &&
              (!Array.isArray(snapshot.ports.analogInputs) ||
                !snapshot.ports.analogInputs.every((id) => typeof id === 'string')))
          : !Array.isArray(snapshot.ports?.relays) ||
            (!model.isIrrigation && !Array.isArray(snapshot.ports?.inputs)))
    ) {
      throw new Error('Контроллер вернул неверный формат настроек.');
    }
  }

  /**
   * @brief Accept confirmed state without overwriting unsaved settings.
   * @note An unchanged saved baseline may advance CAS revision; changed bindings mark a conflict.
   */
  function acceptControllerSnapshot(model: T.Model, snapshot: T.Snapshot, replaceDraft = false) {
    if (model.isHeating) return heating.acceptHeatingSnapshot(model, snapshot, replaceDraft);
    validateControllerSnapshot(snapshot, model);
    model.snapshot = snapshot;
    model.loaded = true;
    model.fresh = true;
    // Keep failed commands in the action notice. Cards now show the PLC's latest diagnostics.
    model.errors.clear();
    model.uncertain.clear();
    if (model.isButtons && Array.isArray(snapshot.targets))
      model.buttonTargets = buttonCatalogue(snapshot.targets);
    const itemsKey = controllerItemsKey(snapshot.items, model);
    if (replaceDraft || !state.dirty.has(model.dirtyKey)) {
      model.draft = controllerSettings(snapshot.items, model);
      if (model.isSecurity) {
        const previousPort = model.common?.readerPortId;
        model.common = context.securityCommonSettings(snapshot);
        if (previousPort !== model.common.readerPortId) model.scan = null;
      }
      model.baseBootId = snapshot.expectedBootId;
      model.baseRevision = snapshot.revision;
      model.baseItems = itemsKey;
      model.conflict = false;
      context.dirty(model.dirtyKey, false);
    } else if (itemsKey === model.baseItems && model.baseBootId === snapshot.expectedBootId) {
      model.baseRevision = snapshot.revision;
    } else {
      model.conflict = true;
    }
  }

  /** @brief Reconcile a complete PLC reply with local drafts and port ownership. */
  function acceptControllersSnapshot(snapshot: T.Controllers, replaceIds: string[] = []) {
    const optional = (model: T.Model) =>
      model.isIrrigation || model.isButtons || model.isLeaks || model.isHeating || model.isPower;
    const supported = controllers.filter(
      (model) =>
        !optional(model) ||
        (model.isHeating || model.isPower
          ? snapshot?.[model.id]?.supported === true
          : snapshot?.[model.id] !== undefined),
    );
    for (const model of controllers.filter(optional)) {
      const missing = !supported.includes(model);
      document.querySelector<HTMLButtonElement>(`[data-controller-id="${model.id}"]`)!.hidden =
        missing;
      if (missing) {
        model.loaded = model.fresh = false;
        model.snapshot = null;
        if (model.isIrrigation) model.remoteTanks = [];
        if (model.isButtons) model.buttonTargets = [];
        if (model.isHeating) model.remotePowerLines = [];
        if (state.controllersView === model.id) selectControllerView('');
      }
    }
    for (const model of supported) validateControllerSnapshot(snapshot?.[model.id], model);
    if (!Array.isArray(snapshot.resources)) throw new Error('Контроллер не вернул каталог портов.');
    state.controllerResources = snapshot.resources.filter(
      (resource) =>
        resource &&
        typeof resource.id === 'string' &&
        ['relay', 'input', 'sensor', 'analog-input'].includes(resource.kind),
    );
    for (const model of supported)
      acceptControllerSnapshot(model, snapshot[model.id], replaceIds.includes(model.id));
    state.controllersLoadError = '';
    if (state.controllersView === 'meteo' && controllersActive()) {
      const meteo = controllers.find((model): model is T.ItemModel => !!model.isMeteo)!;
      for (const item of meteo.draft) {
        if (
          item.sensorType === 'onewire' &&
          !state.meteoScans.has(item.portId) &&
          !state.meteoScanQueue.has(item.portId)
        )
          state.meteoScanQueue.set(item.portId, item.id);
      }
    }
    renderControllers();
    if (state.initialIrrigationRule) {
      if (state.controllersView === 'irrigation') {
        const rule = byId<HTMLInputElement>('irrigation-' + state.initialIrrigationRule + '-name');
        (rule || byId('irrigation-page-title')).focus();
      }
      state.initialIrrigationRule = '';
    }
  }

  /**
   * @brief Combine saved and draft port claims across all controller modules.
   * @note Saved ports remain reserved until their owner successfully saves a release.
   * Ownership is the pair controller ID + item ID, rather than the item ID alone.
   */
  function controllerClaims() {
    const claims = new Map<string, T.Claim>();
    const add = (
      portId: string | undefined,
      controllerId: string,
      ownerId: string,
      name: string,
      sensorType = '',
      address = '',
    ) => {
      if (!portId || !controllerId || !ownerId) return;
      const key = JSON.stringify([portId, controllerId, ownerId, sensorType, address]);
      claims.set(key, {
        portId,
        controllerId,
        ownerId,
        name: name || ownerId,
        sensorType,
        address,
      });
    };
    for (const resource of state.controllerResources) {
      const owner = controllers.find((model) => model.id === resource.ownerController);
      if (owner?.isHeating && owner.snapshot) continue;
      const known = owner?.snapshot?.items?.some(
        (item) =>
          item.id === resource.ownerId &&
          [
            item.relayId,
            item.inputId,
            item.portId,
            ...(owner.isLeaks ? item.sensors.map(({ inputId }) => inputId) : []),
            ...(owner.isPower ? item.inputIds : []),
          ].includes(resource.id),
      );
      if (!known) add(resource.id, resource.ownerController, resource.ownerId, resource.ownerName);
    }
    for (const model of controllers) {
      if (model.isHeating) {
        heating.addHeatingClaims(model, add);
        continue;
      }
      if (model.isSecurity)
        for (const source of [model.snapshot, model.common] as const) {
          add(source?.sirenRelayId, model.id, 'siren', 'Сирена');
          add(source?.readerPortId, model.id, 'reader', 'Считыватель iButton');
        }
      for (const item of [...(model.snapshot?.items || []), ...model.draft] as const) {
        for (const port of [
          item.pumpRelayId,
          item.valveRelayId,
          ...(item.levelInputs || []),
          ...(item.inputIds || []),
        ] as const)
          add(port, model.id, item.id, item.name);
        add(item.relayId, model.id, item.id, item.name);
        add(item.inputId, model.id, item.id, item.name);
        if (item.sensorType !== 'modbus_rtu')
          add(item.portId, model.id, item.id, item.name, item.sensorType, item.address);
        if (model.isLeaks)
          for (const sensor of item.sensors)
            add(sensor.inputId, model.id, leakSensorOwner(item.id, sensor.id), sensor.name);
      }
    }
    return Array.from(claims.values());
  }

  /** @brief Find reservations held by other owners of the selected port. */
  function otherPortClaims(
    portId: string,
    model: T.Model,
    itemId: string,
    claims = controllerClaims(),
  ) {
    return claims.filter(
      (claim) =>
        claim.portId === portId && (claim.controllerId !== model.id || claim.ownerId !== itemId),
    );
  }

  /** @brief Format a conflicting binding for display beside its port. */
  function ownerLabel(claim: T.Claim) {
    const title =
      controllers.find((model) => model.id === claim.controllerId)?.title || claim.controllerId;
    return `${title}: ${claim.name}`;
  }

  /** @brief Rebuild port choices while keeping unavailable saved assignments visible. */
  function controllerOptions(
    select: HTMLSelectElement,
    ids: string[],
    selected: string,
    model: T.Model,
    itemId: string,
    claims: T.Claim[],
    optional = false,
    placeholder = '',
  ) {
    const ports = ids.filter((id) => typeof id === 'string');
    const options = ports.map((id) => {
      const owners = otherPortClaims(id, model, itemId, claims);
      return {
        id,
        label: owners.length ? `${id} · ${owners.map(ownerLabel).join('; ')}` : id,
        disabled: owners.length > 0,
      };
    });
    const first = placeholder || (optional ? 'Без входа' : 'Выберите реле');
    const signature = JSON.stringify([options, selected, first]);
    if (select.dataset.options !== signature) {
      select.replaceChildren(new Option(first, ''));
      for (const entry of options) {
        const option = new Option(entry.label, entry.id);
        option.disabled = entry.disabled;
        select.add(option);
      }
      if (selected && !ports.includes(selected)) {
        const missing = new Option(`${selected} · недоступен`, selected);
        missing.disabled = true;
        select.add(missing);
      }
      select.dataset.options = signature;
    }
    if (select.value !== selected) select.value = selected;
  }

  /** @brief Build a settings card for one controller item. */
  function createControllerCard(model: T.ItemModel, item: T.Item) {
    const card = hardwareElement('article', 'socket-card');
    card.dataset[`${model.data}Id`] = item.id;
    const visual = createControllerVisual({
      interactive: true,
      onActivate: () => setControllerState(model, item.id),
    });
    visual.dataset[`${model.data}Toggle`] = item.id;
    card.append(visual);
    const heading = hardwareElement('div', 'socket-card-header');
    const remove = hardwareElement('button', 'socket-remove', 'Удалить');
    remove.type = 'button';
    remove.dataset[`${model.data}Remove`] = item.id;
    remove.addEventListener('click', () => {
      if (state.controllersBusy) return;
      model.draft = model.draft.filter((draft) => draft.id !== item.id);
      context.dirty(model.dirtyKey);
      renderControllers();
    });
    heading.append(hardwareElement('span', 'socket-number'), remove);
    card.append(heading);
    for (const [field, label, tag] of [
      ['name', 'Название', 'input'],
      ['relayId', 'Релейный выход', 'select'],
      ['inputId', 'Вход кнопки (необязательно)', 'select'],
    ] as const) {
      const input = document.createElement(tag);
      input.id = `${model.data}-${item.id}-${field}`;
      input.dataset[`${model.data}Field`] = field;
      if (field === 'name') {
        input.dataset[`${model.data}Name`] = '';
        if (input instanceof HTMLInputElement) input.maxLength = 64;
        input.required = true;
        input.autocomplete = 'off';
      } else if (field === 'relayId') input.dataset[`${model.data}Relay`] = '';
      else input.dataset[`${model.data}Input`] = '';
      const caption = hardwareElement('label', '', label);
      caption.htmlFor = input.id;
      input.addEventListener(field === 'name' ? 'input' : 'change', () => {
        const draft = model.draft.find((entry) => entry.id === item.id);
        if (!draft) return;
        draft[field] = input.value;
        context.dirty(model.dirtyKey);
        renderControllers();
      });
      card.append(caption, input);
    }
    const live = hardwareElement('div', 'socket-live');
    live.append(hardwareElement('span', 'badge socket-state'));
    const error = hardwareElement('p', 'field-error');
    error.setAttribute('role', 'status');
    card.append(
      live,
      hardwareElement('p', 'socket-input-state'),
      hardwareElement('p', 'socket-binding-state'),
      error,
    );
    return card;
  }

  /** @brief Reconcile one module's controls, item cards and pending action. */
  function renderController(model: T.Model, claims: T.Claim[]) {
    const snapshot = model.snapshot;
    const enabled = snapshot?.enabled === true;
    const action = state.controllersAction;
    const ownAction = action?.controllerId === model.id;
    const assignedPorts = model.isHeating
      ? [snapshot?.boilerRelayId, snapshot?.pumpRelayId, snapshot?.restartRelayId]
      : (snapshot?.items || []).flatMap((item) => [
          item.relayId,
          item.inputId,
          item.portId,
          item.pumpRelayId,
          item.valveRelayId,
          ...(item.levelInputs || []),
          ...(model.isPower ? item.inputIds : []),
          ...(model.isLeaks ? item.sensors.map(({ inputId }) => inputId) : []),
        ]);
    const resourceConflict = assignedPorts.some(
      (id) =>
        id && state.controllerResources.some((resource) => resource.id === id && resource.conflict),
    );
    const conflictMessage =
      errorMessage(snapshot?.error) ||
      (resourceConflict
        ? 'Есть конфликт назначений портов. У каждого реле и входа должен быть один владелец. Исправьте привязки и сохраните настройки; автоматика конфликтующих привязок приостановлена.'
        : '');
    const moduleLabel = model.loaded
      ? enabled
        ? 'Модуль включён'
        : 'Модуль выключен'
      : 'Загрузка…';
    for (const id of [`${model.id}-tile-enabled`, `${model.id}-enabled`] as const) {
      const button = byId<HTMLButtonElement>(id);
      button.setAttribute('aria-pressed', model.loaded ? String(enabled) : 'mixed');
      button.setAttribute('aria-busy', String(ownAction && action.kind === 'enabled'));
      button.setAttribute(
        'aria-label',
        `${enabled ? 'Выключить' : 'Включить'} модуль ${model.title}`,
      );
      button.disabled =
        !model.loaded || !model.fresh || state.controllersBusy || !controllersActive();
    }
    const tileBadge = byId(`${model.id}-tile-status`);
    tileBadge.textContent = !model.loaded
      ? 'Загрузка…'
      : !model.fresh
        ? 'Нет связи'
        : conflictMessage
          ? (model.isHeating || model.isPower) && !resourceConflict
            ? 'Ошибка'
            : 'Конфликт портов'
          : enabled
            ? 'Включён'
            : 'Выключен';
    tileBadge.className = `badge ${!model.fresh ? 'state-unknown' : conflictMessage ? 'state-error' : enabled ? 'state-on' : 'state-off'}`;
    tileBadge.title = conflictMessage;
    const tile = document.querySelector<HTMLButtonElement>(`[data-controller-id="${model.id}"]`)!;
    tile.classList.toggle('module-on', model.loaded && enabled);
    tile.classList.toggle(
      'module-off',
      model.loaded && model.fresh && !enabled && !conflictMessage,
    );
    byId(`${model.id}-module-status`).textContent = moduleLabel;
    byId(`${model.id}-view`).hidden = state.controllersView !== model.id;
    byId(`${model.id}-conflict`).hidden = !model.conflict;
    if (!model.isHeating) byId(`${model.id}-count`).textContent = `${model.draft.length} из 16`;
    byId(`${model.id}-revision`).textContent = model.loaded
      ? `Конфигурация «${model.title}»: ${snapshot!.revision}`
      : '';
    const visible = !state.controllersView || state.controllersView === model.id;
    const noticeElement = byId(`${model.id}-notice`);
    noticeElement.textContent = model.notice;
    noticeElement.className = `notice ${model.noticeKind}`.trim();
    noticeElement.hidden = !model.notice || !visible;
    const warning = byId(`${model.id}-resource-warning`);
    warning.textContent = conflictMessage;
    warning.hidden = !warning.textContent;
    byId<HTMLButtonElement>(`${model.id}-save`).disabled =
      !model.loaded ||
      state.controllersBusy ||
      !state.dirty.has(model.dirtyKey) ||
      (Boolean(model.isHeating || model.isPower) && (!model.fresh || model.conflict));
    const saving = ownAction && action.kind === 'save';
    byId<HTMLButtonElement>(`${model.id}-save`).setAttribute('aria-busy', String(saving));
    byId<HTMLButtonElement>(`${model.id}-reload`).disabled = state.controllersBusy;
    byId<HTMLButtonElement>(`${model.id}-save`).textContent = saving
      ? 'Сохранение…'
      : 'Сохранить настройки';
    document.querySelector<HTMLElement>(`[data-save-state="${model.dirtyKey}"]`)!.textContent =
      saving
        ? 'Сохраняем настройки…'
        : state.dirty.has(model.dirtyKey)
          ? 'Есть несохранённые изменения'
          : model.loaded
            ? 'Все изменения сохранены'
            : '';
    if (model.isHeating) {
      heating.renderHeating(model, claims);
      return;
    }
    const relays = snapshot?.ports?.relays || [];
    const inputs = snapshot?.ports.inputs || [];
    const freeBinding = model.isLeaks
      ? context.newLeakBinding(model, claims)
      : model.isButtons
        ? context.newButtonBinding(model, claims)
        : model.isSecurity
          ? inputs.find((id) => !claims.some((claim) => claim.portId === id))
          : model.isIrrigation
            ? context.newIrrigationBinding(model, claims)
            : model.isTank
              ? context.newTankBinding(model, claims)
              : model.isMeteo
                ? context.newMeteoBinding(model, claims)
                : model.isPower
                  ? power.newPowerBinding(model, claims)
                  : relays.find((id) => !claims.some((claim) => claim.portId === id));
    byId<HTMLButtonElement>(`${model.id}-add`).disabled =
      !model.loaded || state.controllersBusy || model.draft.length >= 16 || !freeBinding;
    byId(`${model.id}-empty`).hidden = model.draft.length > 0;
    const emptyIcon = controllerIcon(model);
    iconHeading(
      byId(`${model.id}-empty`).querySelector('h3')!,
      model.loaded ? model.empty : 'Загрузка настроек…',
      emptyIcon.name,
    );
    if (model.isSecurity) context.renderSecurity(model, claims);
    const container = byId(`${model.id}-items`);
    const existing = new Map(
      Array.from(container.children as HTMLCollectionOf<HTMLElement>).map((card) => [
        card.dataset[`${model.data}Id`],
        card,
      ]),
    );
    const retained = new Set();
    for (const [index, item] of model.draft.entries()) {
      let card = existing.get(item.id);
      if (!card) {
        card = model.isSecurity
          ? context.createSecurityCard(model, item)
          : model.isMeteo
            ? context.createMeteoCard(model, item)
            : model.isThermostat
              ? context.createThermostatCard(model, item)
              : model.isTank
                ? context.createTankCard(model, item)
                : model.isIrrigation
                  ? context.createIrrigationCard(model, item)
                  : model.isButtons
                    ? context.createButtonCard(model, item)
                    : model.isLeaks
                      ? context.createLeakCard(model, item)
                      : model.isPower
                        ? power.createPowerCard(model, item)
                        : createControllerCard(model, item);
        container.append(card);
      }
      retained.add(item.id);
      const icon = controllerIcon(model, item);
      iconHeading(
        card.querySelector<HTMLElement>('.socket-number')!,
        `${model.singular} ${index + 1}`,
        icon.name,
        false,
        icon.tone,
      );
      const remove = card.querySelector<HTMLButtonElement>(`[data-${model.data}-remove]`)!;
      remove.setAttribute('aria-label', `Удалить ${model.object} ${item.name || index + 1}`);
      remove.disabled = state.controllersBusy;
      const name = card.querySelector<HTMLInputElement>(`[data-${model.data}-field="name"]`)!;
      if (name.value !== item.name) name.value = item.name;
      if (model.isPower) {
        power.renderPowerCard(card, model, item, claims);
        continue;
      }
      if (model.isSecurity) {
        context.renderSecurityCard(card, model, item, claims);
        continue;
      }
      if (model.isMeteo) {
        context.renderMeteoCard(card, model, item, claims);
        continue;
      }
      if (model.isIrrigation) {
        context.renderIrrigationCard(card, model, item, claims);
        continue;
      }
      if (model.isButtons) {
        context.renderButtonCard(card, model, item, claims);
        continue;
      }
      if (model.isLeaks) {
        context.renderLeakCard(card, model, item, claims);
        continue;
      }
      if (model.isTank) {
        context.renderTankCard(card, model, item, claims);
        continue;
      }
      if (model.isThermostat) {
        context.renderThermostatCard(card, model, item, claims);
        continue;
      }
      controllerOptions(
        card.querySelector<HTMLSelectElement>(`[data-${model.data}-field="relayId"]`)!,
        relays,
        item.relayId,
        model,
        item.id,
        claims,
      );
      controllerOptions(
        card.querySelector<HTMLSelectElement>(`[data-${model.data}-field="inputId"]`)!,
        inputs,
        item.inputId,
        model,
        item.id,
        claims,
        true,
      );
      for (const input of card.querySelectorAll<HTMLInputElement>('input, select'))
        input.disabled = state.controllersBusy && ['save', 'reload'].includes(action?.kind || '');
      const saved = snapshot?.items.find((entry) => entry.id === item.id);
      const bound = saved && saved.relayId === item.relayId && saved.inputId === item.inputId;
      const known =
        model.fresh &&
        bound &&
        saved.available === true &&
        typeof saved.actual === 'boolean' &&
        !model.uncertain.has(item.id);
      const pending = ownAction && action.kind === 'state' && action.id === item.id;
      const toggle = card.querySelector<HTMLButtonElement>(`[data-${model.data}-toggle]`)!;
      card.classList.toggle('socket-on', known && saved.actual);
      const badge = card.querySelector<HTMLElement>('.socket-state')!;
      badge.textContent = !bound
        ? 'Привязка не сохранена'
        : known
          ? saved.actual
            ? 'Включено'
            : 'Выключено'
          : 'Нет данных';
      if (model.id === 'sockets' && known)
        badge.textContent = saved.actual ? 'Включена' : 'Выключена';
      badge.className = `badge socket-state ${!known ? 'state-unknown' : saved.actual ? 'state-on' : 'state-off'}`;
      renderControllerVisual(toggle, {
        icon: icon.name,
        tone: model.id === 'lights' ? 'light' : 'power',
        state: known
          ? saved.actual
            ? 'on'
            : 'off'
          : model.errors.has(item.id)
            ? 'error'
            : 'unknown',
        pending,
        disabled: !known || !enabled || state.controllersBusy || !controllersActive(),
        pressed: known ? saved.actual : 'mixed',
        label: pending
          ? `${item.name}: отправка команды`
          : known
            ? `${saved.actual ? 'Выключить' : 'Включить'} ${model.object} ${item.name}`
            : `${item.name}: состояние недоступно`,
        caption: badge.textContent,
        detail: !bound
          ? 'Сначала сохраните назначение портов'
          : pending
            ? 'Ожидаем подтверждения контроллера'
            : !enabled
              ? 'Модуль выключен'
              : known
                ? 'Нажмите, чтобы переключить'
                : 'Управление доступно после обновления данных',
        number: `#${index + 1}`,
      });
      card.querySelector<HTMLInputElement>('.socket-input-state')!.textContent = !item.inputId
        ? 'Переключение от входа не используется'
        : !bound
          ? 'Новый вход применится после сохранения'
          : `${item.inputId} · ${model.fresh && typeof saved.inputLevel === 'boolean' ? (saved.inputLevel ? 'HIGH' : 'LOW') : 'Нет данных'}`;
      card.querySelector<HTMLElement>('.socket-binding-state')!.textContent =
        bound && typeof saved.state === 'boolean'
          ? `Сохранённое состояние: ${saved.state ? 'включено' : 'выключено'}`
          : `Сохраните настройки для управления`;
      const error = card.querySelector<HTMLElement>('.field-error')!;
      error.textContent = [model.errors.get(item.id), errorMessage(bound && saved.error)]
        .filter(Boolean)
        .join(' · ');
      error.hidden = !error.textContent;
    }
    for (const card of Array.from(container.children as HTMLCollectionOf<HTMLElement>))
      if (!retained.has(card.dataset[`${model.data}Id`])) card.remove();
  }

  /** @brief Update controller panels from a shared view of port reservations. */
  function renderControllers() {
    // One aggregate request covers every module. Avoid announcing the same failure on each poll.
    const error = byId('controllers-error');
    if (error.textContent !== state.controllersLoadError) {
      error.textContent = state.controllersLoadError;
      error.hidden = !state.controllersLoadError;
    }
    // A previous /status warning or recovery toast is superseded by this panel's alert.
    if (
      state.controllersLoadError &&
      state.activeTab === 'controllers' &&
      state.noticeKey === 'connection'
    )
      context.notice('');
    byId('controllers-list-view').hidden = Boolean(state.controllersView);
    const claims = controllerClaims();
    for (const model of controllers) renderController(model, claims);
  }

  /** @brief Schedule the next poll for the active controller view. */
  function scheduleControllersPoll(delay = 1000) {
    if (state.controllersTimer) window.clearTimeout(state.controllersTimer);
    state.controllersTimer = null;
    if (controllersActive() && !state.controllersBusy)
      state.controllersTimer = window.setTimeout(pollControllers, delay);
  }

  /** @brief Refresh the destinations offered through the hub for a module. */
  async function refreshRemoteCatalogue(sessionVersion: number, generation: number) {
    const view = state.controllersView;
    if (!['irrigation', 'thermostats', 'buttons', 'heating'].includes(view)) return;
    const model = controllers.find((entry) => entry.id === view);
    if (!model?.loaded) return;
    if (model.isHeating && !Object.hasOwn(model.snapshot?.boilerProtection || {}, 'powerLineId'))
      return;
    // Remote catalogues are only needed in the open editor.
    const reply = await api(`/controllers/${view}`, {}, false).catch(() => null);
    if (
      controllersActive() &&
      state.controllersView === view &&
      sessionVersion === state.sessionVersion &&
      generation === state.controllersGeneration
    ) {
      if (view === 'thermostats')
        model.remoteMeteo = Array.isArray(reply?.remoteMeteo) ? reply.remoteMeteo : [];
      else if (view === 'buttons') model.buttonTargets = buttonCatalogue(reply?.targets);
      else if (view === 'heating')
        model.remotePowerLines = remotePowerCatalogue(reply?.remotePowerLines);
      else if (reply) model.remoteTanks = Array.isArray(reply.remoteTanks) ? reply.remoteTanks : [];
      renderControllers();
    }
  }

  /** @brief Mark runtime readings stale while preserving editable settings. */
  function markControllersUnavailable(error: Error) {
    for (const model of controllers) model.fresh = false;
    state.controllersLoadError = error.message;
  }

  /** @brief Fetch current snapshots and ignore results from obsolete views. */
  async function pollControllers() {
    if (!controllersActive() || state.controllersPending || state.controllersBusy) return;
    const generation = state.controllersGeneration;
    const sessionVersion = state.sessionVersion;
    const request = (async () => {
      try {
        const snapshot = await api('/controllers');
        if (
          controllersActive() &&
          generation === state.controllersGeneration &&
          sessionVersion === state.sessionVersion
        ) {
          acceptControllersSnapshot(snapshot);
          if (!state.controllersBusy) await refreshRemoteCatalogue(sessionVersion, generation);
          if (!state.controllersBusy) await context.pollMeteoScan(sessionVersion, generation);
        }
      } catch (cause) {
        const error = serviceError(cause);
        if (
          !controllersActive() ||
          generation !== state.controllersGeneration ||
          sessionVersion !== state.sessionVersion
        )
          return;
        markControllersUnavailable(error);
        renderControllers();
      }
    })();
    state.controllersPending = request;
    try {
      await request;
    } finally {
      if (state.controllersPending === request) state.controllersPending = null;
      scheduleControllersPoll();
    }
  }

  /** @brief Align controller polling with tab visibility and session state. */
  function updateControllersPolling() {
    state.controllersGeneration++;
    if (state.controllersTimer) window.clearTimeout(state.controllersTimer);
    state.controllersTimer = null;
    for (const model of controllers) model.fresh = false;
    if (controllersActive()) {
      renderControllers();
      if (!state.controllersPending && !state.controllersBusy) pollControllers();
    }
  }

  /**
   * @brief Serialize module writes and scans after the shared aggregate poll.
   * @note Values are confirmed by the server; failures preserve drafts and mark uncertain actions.
   */
  async function controllerCommand(
    model: T.Model,
    kind: string,
    id: string,
    operation: (sessionVersion: number) => Promise<void>,
  ) {
    if (!controllersActive() || state.controllersBusy) return;
    controllerNotice(model, '');
    const bootId = model.snapshot?.expectedBootId;
    const revision = model.snapshot?.revision;
    const sessionVersion = state.sessionVersion;
    state.controllersBusy = true;
    state.controllersAction = { controllerId: model.id, kind, id };
    if (state.controllersTimer) window.clearTimeout(state.controllersTimer);
    state.controllersTimer = null;
    renderControllers();
    try {
      if (state.controllersPending) await state.controllersPending;
      if (!controllersActive() || sessionVersion !== state.sessionVersion) return;
      if (
        kind !== 'reload' &&
        (bootId !== model.snapshot?.expectedBootId ||
          (kind === 'save' && bootId !== model.baseBootId))
      )
        throw new Error('ПЛК перезапущен. Загрузите актуальные настройки перед повтором.');
      // The pending read may have failed or replaced a binding before this command ran.
      // Check locally too, since older PLCs do not accept command revisions.
      if (
        ['state', 'item-enabled', 'armed', 'enabled'].includes(kind) &&
        (!model.fresh || revision !== model.snapshot?.revision)
      )
        throw new Error('Состояние изменилось или недоступно. Проверьте данные перед повтором.');
      await operation(sessionVersion);
    } catch (cause) {
      const error = serviceError(cause);
      if (state.authenticated && sessionVersion === state.sessionVersion) {
        // Manual refresh uses the same aggregate read. Keep failed writes as separate notices.
        if (kind === 'reload') {
          markControllersUnavailable(error);
          return;
        }
        if (kind === 'state' || kind === 'item-enabled') {
          model.errors.set(id, error.message);
          model.uncertain.add(id);
        }
        const conflict = error.status === 409 && !(model.isLeaks && kind === 'state');
        if (conflict) model.conflict = true;
        controllerNotice(
          model,
          conflict
            ? `${error.message} Ваши правки сохранены на странице; проверьте назначения портов и загрузите актуальные настройки при необходимости.`
            : error.message,
          'error',
        );
      }
    } finally {
      if (sessionVersion === state.sessionVersion) {
        state.controllersBusy = false;
        state.controllersAction = null;
        renderControllers();
        scheduleControllersPoll(0);
      }
    }
  }

  /** @brief Request a per-thermostat change using its current saved identity. */
  function setThermostatEnabled(model: T.ItemModel, id: string) {
    const saved = model.snapshot?.items.find((item) => item.id === id);
    const draft = model.draft.find((item) => item.id === id);
    if (
      !model.fresh ||
      !saved ||
      !draft ||
      typeof saved.enabled !== 'boolean' ||
      !context.thermostatRowSaved(model, draft, saved) ||
      model.uncertain.has(id)
    )
      return;
    const target = !saved.enabled;
    const baseRevision = model.snapshot!.revision;
    const settingsKey = JSON.stringify(controllerSettings([saved], model));
    controllerCommand(model, 'item-enabled', id, async (sessionVersion) => {
      const current = model.snapshot?.items.find((item) => item.id === id);
      if (
        !model.fresh ||
        !current ||
        !context.thermostatRowSaved(model, draft, current) ||
        JSON.stringify(controllerSettings([current], model)) !== settingsKey
      )
        throw new Error(
          'Настройки термостата изменились. Сохраните или обновите параметры перед переключением.',
        );
      const response = await post('/controllers/thermostats/enabled', {
        expectedBootId: model.snapshot!.expectedBootId,
        id,
        value: target,
        ...(model.snapshot!.commandRevisionVersion === 1 && { baseRevision }),
      });
      if (!state.authenticated || sessionVersion !== state.sessionVersion) return;
      if (response.ok !== true)
        throw new Error('Контроллер не подтвердил сохранение включения термостата.');
      acceptControllerSnapshot(model, response);
      controllerNotice(
        model,
        `Термостат «${current.name}» ${target ? 'включён' : 'выключен'}.${target && !response.enabled ? ' Общий модуль выключен: выход остаётся выключенным.' : ''}`,
        'success',
      );
    });
  }

  /** @brief Send a state change and reconcile the acknowledged item. */
  function setControllerState(model: T.ItemModel, id: string) {
    const saved = model.snapshot?.items.find((item) => item.id === id);
    const draft = model.draft.find((item) => item.id === id);
    if (
      !model.fresh ||
      !model.snapshot!.enabled ||
      !saved ||
      !draft ||
      saved.relayId !== draft.relayId ||
      saved.inputId !== draft.inputId ||
      saved.available !== true ||
      typeof saved.actual !== 'boolean' ||
      model.uncertain.has(id)
    )
      return;
    const target = !saved.actual;
    const relayId = saved.relayId;
    const inputId = saved.inputId;
    const baseRevision = model.snapshot!.revision;
    controllerCommand(model, 'state', id, async (sessionVersion) => {
      const current = model.snapshot?.items.find((item) => item.id === id);
      if (
        !model.fresh ||
        !model.snapshot!.enabled ||
        !current ||
        current.available !== true ||
        typeof current.actual !== 'boolean'
      )
        throw new Error('Обновите состояние перед отправкой команды.');
      if (
        model.snapshot!.revision !== baseRevision ||
        current.relayId !== relayId ||
        current.inputId !== inputId
      )
        throw new Error('Привязка изменилась. Проверьте актуальные настройки перед управлением.');
      const response = await post(`/controllers/${model.id}/state`, {
        expectedBootId: model.snapshot!.expectedBootId,
        id,
        value: target,
        ...(model.snapshot!.commandRevisionVersion === 1 && { baseRevision }),
      });
      if (!state.authenticated || sessionVersion !== state.sessionVersion) return;
      if (response.ok !== true) throw new Error('Контроллер не подтвердил изменение состояния.');
      acceptControllerSnapshot(model, response);
      controllerNotice(model, `Состояние «${draft.name}» сохранено.`, 'success');
    });
  }

  /** @brief Reload port ownership after an assignment changes. */
  async function refreshControllerResources(sessionVersion: number, replaceIds: string[] = []) {
    const generation = state.controllersGeneration;
    const snapshot = await api('/controllers');
    if (state.authenticated && sessionVersion === state.sessionVersion) {
      acceptControllersSnapshot(snapshot, replaceIds);
      await refreshRemoteCatalogue(sessionVersion, generation);
    }
  }

  /** @brief Reset only the confirmed module, using the revision visible before the prompt. */
  async function setControllerEnabled(model: T.Model, button: HTMLButtonElement) {
    const snapshot = model.snapshot;
    if (!model.loaded || !snapshot) return;
    const target = !snapshot.enabled;
    // Disabling security also disarms the PLC. Keep the selection across the prompt and poll.
    const expectedConnectionGeneration = model.isSecurity
      ? snapshot.expectedConnectionGeneration
      : undefined;
    if (!target) {
      const warning = model.isSecurity
        ? 'Охрана будет снята, тревога остановлена. Все зоны и ключи iButton будут удалены.'
        : model.isLeaks
          ? 'Защита от протечек и реле кранов отключатся.'
          : 'Связанные с этим модулем устройства и сценарии могут перестать работать.';
      const approved = await context.confirmAction(
        button,
        `Выключить модуль «${model.title}»? Все его настройки и несохранённые изменения будут удалены, порты освободятся. ${warning}`,
        'Выключить и сбросить',
        true,
      );
      if (!approved) return;
      if (
        model.snapshot?.revision !== snapshot.revision ||
        model.snapshot.expectedBootId !== snapshot.expectedBootId ||
        !model.snapshot.enabled
      ) {
        controllerNotice(model, 'Настройки изменились. Проверьте их перед выключением.', 'error');
        return;
      }
    }
    if (model.isHeating) return heating.writeHeating(model, true);
    controllerCommand(model, 'enabled', '', async (sessionVersion) => {
      if (
        model.isSecurity &&
        model.snapshot?.expectedConnectionGeneration !== expectedConnectionGeneration
      )
        throw new Error('Связь с ПЛК изменилась. Обновите состояние охраны.');
      const response = await post(`/controllers/${model.id}`, {
        ...(model.isSecurity ? context.securityCommonSettings(target ? snapshot : null) : {}),
        expectedBootId: snapshot.expectedBootId,
        expectedConnectionGeneration,
        baseRevision: snapshot.revision,
        enabled: target,
        items: target ? controllerSettings(snapshot.items, model) : [],
      });
      if (!state.authenticated || sessionVersion !== state.sessionVersion) return;
      if (response.ok !== true || response.enabled !== target)
        throw new Error('Контроллер не подтвердил настройку модуля.');
      acceptControllerSnapshot(model, response, !target);
      if (!target && model.isMeteo) {
        state.meteoScans.clear();
        state.meteoScanQueue.clear();
      }
      await refreshControllerResources(sessionVersion);
      if (!context.currentSession(sessionVersion)) return;
      controllerNotice(
        model,
        target
          ? `Модуль «${model.title}» включён.`
          : `Модуль «${model.title}» выключен. Настройки сброшены.`,
        'success',
      );
    });
  }

  /** @brief Replace the editor draft with the current saved settings. */
  async function reloadController(model: T.Model) {
    if (
      state.dirty.has(model.dirtyKey) &&
      !(await context.confirmAction(
        byId<HTMLButtonElement>(`${model.id}-reload`),
        `Загрузить сохранённые настройки «${model.title}»? Несохранённые изменения этой формы будут потеряны.`,
        'Загрузить',
      ))
    )
      return;
    controllerCommand(model, 'reload', '', async (sessionVersion) => {
      await refreshControllerResources(sessionVersion, [model.id]);
      controllerNotice(model, `Сохранённые настройки «${model.title}» загружены.`, 'success');
    });
  }

  /** @brief Validate a draft against port owners and submit its base revision. */
  function saveController(model: T.Model) {
    if (model.isHeating) return heating.writeHeating(model);
    controllerCommand(model, 'save', '', async (sessionVersion) => {
      const items = controllerSettings(model.draft, model).map((item) => ({
        ...item,
        name: item.name.trim(),
      }));
      if (items.length > 16) throw new Error('Можно настроить не более 16 элементов в модуле.');
      if (items.some((item) => !item.name || new TextEncoder().encode(item.name).length > 64))
        throw new Error('Укажите название каждого элемента: не более 64 байт.');
      const claims = controllerClaims().filter((claim) => claim.controllerId !== model.id);
      if (model.isSecurity) {
        context.validateSecuritySettings(model, items, claims);
      } else if (model.isMeteo) {
        context.validateMeteoSettings(model, items, claims);
      } else if (model.isIrrigation) {
        context.validateIrrigationSettings(model, items, claims);
      } else if (model.isButtons) {
        context.validateButtonsSettings(model, items, claims);
      } else if (model.isLeaks) {
        context.validateLeaksSettings(model, items, claims);
      } else if (model.isPower) {
        power.validatePowerSettings(model, items, claims);
      } else if (model.isTank) {
        context.validateTankSettings(model, items, claims);
      } else if (model.isThermostat) {
        context.validateThermostatSettings(model, items, claims);
      } else {
        for (const item of items)
          for (const portId of [item.relayId, item.inputId].filter(Boolean))
            claims.push({ portId, controllerId: model.id, ownerId: item.id, name: item.name });
        for (const item of items) {
          if (!model.snapshot!.ports.relays.includes(item.relayId))
            throw new Error('Выберите доступное реле для каждого элемента.');
          if (item.inputId && !model.snapshot!.ports.inputs.includes(item.inputId))
            throw new Error('Выберите доступный вход или вариант «Без входа».');
          for (const id of [item.relayId, item.inputId].filter(Boolean)) {
            const others = otherPortClaims(id, model, item.id, claims);
            if (others.length)
              throw new Error(
                `Порт ${id} занят: ${others.map(ownerLabel).join('; ')}. Сначала сохраните освобождение порта у его владельца.`,
              );
          }
        }
      }
      const response = await post(`/controllers/${model.id}`, {
        ...(model.isSecurity ? context.securityCommonSettings(model.common) : {}),
        expectedBootId: model.baseBootId,
        baseRevision: model.baseRevision,
        enabled: model.snapshot!.enabled,
        items,
      });
      if (!state.authenticated || sessionVersion !== state.sessionVersion) return;
      if (response.ok !== true) throw new Error('Контроллер не подтвердил сохранение настроек.');
      acceptControllerSnapshot(model, response, true);
      if (
        model.isThermostat &&
        items.some((item) => {
          const saved = response.items.find((row: T.Reading) => row.id === item.id);
          return (
            item.minOnSeconds !== undefined &&
            (item.minOnSeconds !== (saved?.minOnSeconds ?? defaultThermostatDwell) ||
              item.minOffSeconds !== (saved?.minOffSeconds ?? defaultThermostatDwell))
          );
        })
      )
        throw new Error('ПЛК не подтвердил интервалы переключения. Проверьте версию прошивки.');
      await refreshControllerResources(sessionVersion);
      controllerNotice(model, `Настройки «${model.title}» сохранены.`, 'success');
    });
  }

  /** @brief Discard controller drafts and transient operations at logout. */
  function resetControllersSession() {
    ++noticeVersion;
    if (noticeTimer !== null) window.clearTimeout(noticeTimer);
    noticeTimer = null;
    state.controllersView = '';
    state.controllersLoadError = '';
    state.controllerResources = [];
    state.controllersBusy = false;
    state.controllersAction = null;
    state.meteoScans.clear();
    state.meteoScanQueue.clear();
    for (const model of controllers) {
      Object.assign(model, {
        snapshot: null,
        draft: [],
        baseRevision: null,
        baseBootId: undefined,
        baseItems: '',
        loaded: false,
        fresh: false,
        conflict: false,
        notice: '',
        noticeKind: '',
        ...(model.isSecurity ? { common: null, scan: null } : {}),
        ...(model.isIrrigation ? { remoteTanks: [] } : {}),
        ...(model.isButtons ? { buttonTargets: [] } : {}),
        ...(model.isThermostat ? { remoteMeteo: [] } : {}),
        ...(model.isHeating ? { remotePowerLines: [] } : {}),
      });
      model.errors.clear();
      model.uncertain.clear();
      context.dirty(model.dirtyKey, false);
    }
    renderControllers();
    updateControllersPolling();
  }

  return {
    bindHeating: heating.bindHeating,
    newPowerBinding: power.newPowerBinding,
    controllersActive,
    selectControllerView,
    controllerNotice,
    controllerSettings,
    controllerItemsKey,
    validateControllerSnapshot,
    acceptControllerSnapshot,
    acceptControllersSnapshot,
    controllerClaims,
    otherPortClaims,
    ownerLabel,
    controllerOptions,
    createControllerCard,
    renderController,
    renderControllers,
    scheduleControllersPoll,
    pollControllers,
    updateControllersPolling,
    controllerCommand,
    setThermostatEnabled,
    setControllerState,
    refreshControllerResources,
    setControllerEnabled,
    reloadController,
    saveController,
    resetControllersSession,
  };
}
