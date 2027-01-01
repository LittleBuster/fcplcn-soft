/**
 * @file thermostats.ts
 * @brief Thermostat settings, minimum-cycle protection and live regulation display.
 */
import type * as T from './types.ts';
import { meteoSensorLabel } from './meteo.ts';

export const defaultThermostatDwell = 60;
const maxDwell = 86400;

/** @brief Check both relay dwell times in an API response, draft projection or portable backup. */
export function validThermostatDwell(item: T.Item) {
  return [item.minOnSeconds, item.minOffSeconds].every(
    (value) =>
      typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= maxDwell,
  );
}

/** @brief Build a reusable temperature and setpoint display. */
export function createThermostatVisual(context: T.UI, options?: T.VisualOptions) {
  const { hardwareElement: element } = context;
  const visual = context.createControllerVisual(options);
  visual.classList.add('thermostat-visual');
  const readings = element(
    'span',
    'meteo-readings controller-visual-readings thermostat-visual-readings',
  );
  for (const [field, label] of [
    ['thermostatTemperature', 'Температура'],
    ['thermostatTarget', 'Уставка'],
  ] as const) {
    const cell = element('span', 'meteo-reading');
    const reading = element('strong');
    reading.dataset[field] = '';
    cell.append(element('span', '', label), reading);
    readings.append(cell);
  }
  visual.append(readings);
  return visual;
}

/** @brief Refresh measured and target temperatures independently. */
export function renderThermostatReadings(
  visual: HTMLElement,
  temperature: number | null | undefined,
  setpoint: number | null | undefined,
) {
  for (const [field, value, unknown] of [
    ['temperature', temperature, 'Нет данных'],
    ['target', setpoint, 'Не задана'],
  ] as const) {
    const reading = visual.querySelector<HTMLElement>(`[data-thermostat-${field}]`)!;
    const known = value != null && Number.isFinite(value);
    const digits = field === 'target' && Number.isInteger(value) ? 0 : 1;
    reading.textContent = known ? `${value.toFixed(digits)} °C` : unknown;
    reading.classList.toggle('has-value', known);
  }
}

/** @brief Bind temperature sources, regulation settings and valve controls. */
export function createThermostatsUI(context: T.UI) {
  const { controllers, state } = context;
  const errorMessage = context.errorMessage;
  const hardwareElement = context.hardwareElement;
  const renderControllerVisual = context.renderControllerVisual;

  const isRemoteMeteo = (id: string) =>
    typeof id === 'string' && /^fcplcn-[A-Za-z0-9_-]{1,97}\/[A-Za-z0-9_-]{1,32}$/.test(id);

  /** @brief Resolve hub-provided temperature sources for the current controller. */
  function remoteSources(model: T.ItemModel) {
    return (model.remoteMeteo || []).filter(
      (source) =>
        isRemoteMeteo(source?.id) &&
        typeof source.name === 'string' &&
        typeof source.deviceName === 'string',
    );
  }

  /** @brief Normalize a numeric entry and reject blank input. */
  function thermostatNumber(value: unknown) {
    return typeof value === 'number'
      ? value
      : typeof value === 'string' && value.trim()
        ? Number(value)
        : NaN;
  }

  /** @brief Check mode, setpoint limits and hysteresis. */
  function thermostatParametersValid(item: T.Item) {
    return (
      ['heating', 'cooling'].includes(item.mode) &&
      typeof item.setpointC === 'number' &&
      Number.isFinite(item.setpointC) &&
      item.setpointC >= -55 &&
      item.setpointC <= 125 &&
      typeof item.hysteresisC === 'number' &&
      Number.isInteger(item.hysteresisC) &&
      item.hysteresisC >= 1 &&
      item.hysteresisC <= 20
    );
  }

  /** @brief Explain the selected regulation thresholds in degrees Celsius. */
  function thermostatThresholds(item: T.Item) {
    const parameters = {
      ...item,
      setpointC: thermostatNumber(item.setpointC),
      hysteresisC: thermostatNumber(item.hysteresisC),
    };
    if (!thermostatParametersValid(parameters))
      return 'Укажите уставку от −55 до 125 °C и выберите гистерезис от 1 до 20 °C.';
    const { setpointC: target, hysteresisC: gap } = parameters;
    return item.mode === 'heating'
      ? `Включение при T ≤ ${target - gap} °C, выключение при T ≥ ${target} °C.`
      : `Включение при T ≥ ${target + gap} °C, выключение при T ≤ ${target} °C.`;
  }

  /** @brief A pending rename alone leaves the live regulation status applicable. */
  function thermostatRowSaved(
    model: T.ItemModel,
    item: T.Item,
    saved: T.Reading | undefined,
    ignoreName = false,
  ) {
    if (!saved) return false;
    const draft = context.controllerSettings([item], model)[0];
    return (Object.keys(draft) as (keyof T.Item)[]).every(
      (key) => (ignoreName && key === 'name') || draft[key] === saved[key],
    );
  }

  /** @brief Build source, output and temperature controls for one thermostat. */
  function createThermostatCard(model: T.ItemModel, item: T.Item) {
    const card = hardwareElement('article', 'socket-card thermostat-card');
    card.dataset.thermostatId = item.id;
    const heading = hardwareElement('div', 'socket-card-header');
    const remove = hardwareElement('button', 'socket-remove', 'Удалить');
    remove.type = 'button';
    remove.dataset.thermostatRemove = item.id;
    remove.addEventListener('click', () => {
      if (state.controllersBusy) return;
      model.draft = model.draft.filter((draft) => draft.id !== item.id);
      context.dirty(model.dirtyKey);
      context.renderControllers();
    });
    const toggle = createThermostatVisual(context, {
      interactive: true,
      onActivate: () => context.setThermostatEnabled(model, item.id),
    });
    toggle.dataset.thermostatEnabled = item.id;
    const controls = hardwareElement('div', 'thermostat-header-controls');
    controls.append(remove);
    heading.append(hardwareElement('span', 'socket-number'), controls);
    card.append(toggle, heading);
    const enabledHint = hardwareElement('p', 'hint thermostat-enabled-hint');
    enabledHint.id = `thermostat-${item.id}-enabled-hint`;
    enabledHint.dataset.thermostatEnabledHint = '';
    toggle.setAttribute('aria-describedby', enabledHint.id);
    card.append(enabledHint);
    const parametersRow = hardwareElement('div', 'thermostat-parameters-row');
    const dwellRow = hardwareElement('div', 'thermostat-parameters-row');
    for (const [field, label, tag] of [
      ['name', 'Название', 'input'],
      ['meteoId', 'Источник температуры «Метео»', 'select'],
      ['relayId', 'Релейный выход', 'select'],
      ['inputId', 'Вход кнопки включения (необязательно)', 'select'],
      ['mode', 'Режим', 'select'],
      ['setpointC', 'Уставка, °C', 'input'],
      ['hysteresisC', 'Гистерезис', 'select'],
      ['minOnSeconds', 'Мин. время работы, с', 'input'],
      ['minOffSeconds', 'Мин. пауза, с', 'input'],
    ] as const) {
      const input = document.createElement(tag);
      input.id = `thermostat-${item.id}-${field}`;
      input.dataset.thermostatField = field;
      input.required = field !== 'inputId';
      if (field === 'name' && input instanceof HTMLInputElement) {
        input.maxLength = 64;
        input.autocomplete = 'off';
      }
      if (field === 'mode' && input instanceof HTMLSelectElement) {
        input.add(new Option('Нагрев', 'heating'));
        input.add(new Option('Охлаждение', 'cooling'));
      }
      const dwell = field === 'minOnSeconds' || field === 'minOffSeconds';
      if ((field === 'setpointC' || dwell) && input instanceof HTMLInputElement) {
        input.type = 'number';
        input.min = dwell ? '0' : '-55';
        input.max = dwell ? String(maxDwell) : '125';
        input.step = '1';
        input.inputMode = 'numeric';
      }
      if (field === 'hysteresisC' && input instanceof HTMLSelectElement)
        for (let degrees = 1; degrees <= 20; degrees++)
          input.add(new Option(`${degrees} °C`, String(degrees)));
      const caption = hardwareElement('label', '', label);
      caption.htmlFor = input.id;
      input.addEventListener(tag === 'input' ? 'input' : 'change', () => {
        const draft = model.draft.find((entry) => entry.id === item.id);
        if (!draft) return;
        draft[field] = input.value;
        context.dirty(model.dirtyKey);
        context.renderControllers();
      });
      if (field === 'setpointC' || field === 'hysteresisC' || dwell) {
        const parameter = hardwareElement('div', 'thermostat-parameter-field');
        parameter.append(caption, input);
        (dwell ? dwellRow : parametersRow).append(parameter);
      } else {
        card.append(caption, input);
      }
      if (field === 'meteoId') {
        const hint = hardwareElement('p', 'hint');
        hint.dataset.thermostatSourceHint = '';
        card.append(hint);
      }
      if (field === 'inputId') {
        const inputStatus = hardwareElement('p', 'hint thermostat-input-status');
        inputStatus.dataset.thermostatInputStatus = '';
        card.append(inputStatus);
      }
    }
    const thresholds = hardwareElement('p', 'notice thermostat-thresholds');
    thresholds.dataset.thermostatThresholds = '';
    const status = hardwareElement('span', 'badge state-unknown', 'Нет данных');
    status.dataset.thermostatStatus = '';
    const output = hardwareElement('p', 'socket-binding-state');
    output.dataset.thermostatOutput = '';
    const error = hardwareElement('p', 'field-error');
    error.setAttribute('role', 'status');
    const dwellHint = hardwareElement('p', 'hint');
    dwellHint.dataset.thermostatDwellHint = '';
    card.append(parametersRow, thresholds, dwellRow, dwellHint, status, output, error);
    return card;
  }

  /**
   * @brief Render settings separately from confirmed thermostat demand and enabled state.
   * @note A running thermostat must report its own sample. An idle one can display
   * the fresh reading of its selected sensor without changing the state of the output.
   */
  function renderThermostatCard(
    card: HTMLElement,
    model: T.ItemModel,
    item: T.Item,
    claims: T.Claim[],
  ) {
    const meteo = controllers.find((entry) => entry.isMeteo);
    const local = meteo?.snapshot?.items || [];
    const remote = remoteSources(model);
    const sourceOptions = [
      ...local.map((source) => ({
        id: source.id,
        label:
          source.sensorType === 'modbus_rtu'
            ? `${source.name} · RS-485 · адрес ${source.modbus?.address} · канал ${source.modbus?.channel}`
            : `${source.name} · ${source.portId} · ${meteoSensorLabel(source)}${source.address ? ` ${source.address}` : ''}`,
        group: 'На этом контроллере',
        disabled: false,
      })),
      ...remote.map((source) => ({
        id: source.id,
        label: `${source.name} · ${source.deviceName}`,
        group: 'На других контроллерах',
        disabled: false,
      })),
    ];
    const remoteSelected = isRemoteMeteo(item.meteoId);
    const source = (remoteSelected ? remote : local).find(({ id }) => id === item.meteoId);
    if (item.meteoId && !source)
      sourceOptions.push({
        id: item.meteoId,
        label: `${item.meteoId} · источник не найден`,
        group: remoteSelected ? 'На других контроллерах' : 'На этом контроллере',
        disabled: true,
      });
    context.groupedOptions(
      card.querySelector<HTMLSelectElement>('[data-thermostat-field="meteoId"]')!,
      sourceOptions,
      item.meteoId,
      'Выберите датчик «Метео»',
    );
    card.querySelector<HTMLElement>('[data-thermostat-source-hint]')!.textContent = remoteSelected
      ? `${source ? 'Датчик другого PLC.' : 'Датчик другого PLC сейчас недоступен.'} Без свежих показаний термостат выключает реле.`
      : item.meteoId && !source
        ? 'Источник удалён или недоступен. Привязка сохранена; выберите существующий датчик для восстановления автоматики.'
        : !sourceOptions.length
          ? 'Добавьте датчик во вкладке «Метео» или подключите контроллер с датчиком к общему хабу.'
          : 'Один источник температуры можно выбрать для нескольких термостатов.';
    context.controllerOptions(
      card.querySelector<HTMLSelectElement>('[data-thermostat-field="relayId"]')!,
      model.snapshot?.ports.relays || [],
      item.relayId,
      model,
      item.id,
      claims,
    );
    context.controllerOptions(
      card.querySelector<HTMLSelectElement>('[data-thermostat-field="inputId"]')!,
      model.snapshot?.ports.inputs || [],
      item.inputId,
      model,
      item.id,
      claims,
      true,
    );
    const supportsDwell = item.minOnSeconds !== undefined;
    const dwellHint = card.querySelector<HTMLElement>('[data-thermostat-dwell-hint]')!;
    const hint = supportsDwell
      ? 'От 0 до 86 400 с. Укажите 0 в любом поле, чтобы отключить эту задержку.'
      : 'Для настройки времени работы и паузы обновите прошивку ПЛК.';
    if (dwellHint.textContent !== hint) dwellHint.textContent = hint;
    for (const field of [
      'mode',
      'setpointC',
      'hysteresisC',
      'minOnSeconds',
      'minOffSeconds',
    ] as const) {
      const input = card.querySelector<HTMLInputElement>(`[data-thermostat-field="${field}"]`)!;
      const value = String(item[field] ?? defaultThermostatDwell);
      if (input.value !== value) input.value = value;
    }
    const action = state.controllersAction;
    for (const input of card.querySelectorAll<HTMLInputElement>('input, select'))
      input.disabled =
        (state.controllersBusy && ['save', 'reload'].includes(action?.kind ?? '')) ||
        (!supportsDwell &&
          (input.dataset.thermostatField === 'minOnSeconds' ||
            input.dataset.thermostatField === 'minOffSeconds'));
    const saved = model.snapshot?.items.find((entry) => entry.id === item.id);
    const bound = saved && thermostatRowSaved(model, item, saved, true);
    const rowSaved = bound && saved.name === item.name;
    const flagKnown =
      model.fresh && saved && typeof saved.enabled === 'boolean' && !model.uncertain.has(item.id);
    const pending =
      action?.controllerId === model.id && action.kind === 'item-enabled' && action.id === item.id;
    const toggle = card.querySelector<HTMLButtonElement>('[data-thermostat-enabled]')!;
    card.querySelector<HTMLElement>('[data-thermostat-enabled-hint]')!.textContent = !rowSaved
      ? 'Сохраните настройки'
      : pending
        ? 'Сохраняется…'
        : !flagKnown
          ? 'Нет подтверждённого состояния'
          : `${saved.enabled ? 'Включён' : 'Выключен'}${saved.inhibited ? ' · выход заблокирован после ошибки' : saved.enabled && !model.snapshot!.enabled ? ' · общий модуль выключен' : ''}`;
    const inputBound = saved && saved.inputId === item.inputId;
    const inputError = errorMessage(inputBound && saved.inputError);
    const inputWarning = Boolean(
      item.inputId && inputBound && model.fresh && (saved.inputAvailable === false || inputError),
    );
    const inputStatus = card.querySelector<HTMLInputElement>('[data-thermostat-input-status]')!;
    inputStatus.className = `${inputWarning ? 'notice warning' : 'hint'} thermostat-input-status`;
    inputStatus.textContent = !item.inputId
      ? 'Кнопка не назначена'
      : !inputBound
        ? 'Привязка кнопки применится после сохранения'
        : `${item.inputId} · ${model.fresh && saved.inputAvailable === true && typeof saved.inputLevel === 'boolean' ? (saved.inputLevel ? 'HIGH' : 'LOW') : 'Нет данных'}${inputError ? ` · ${inputError}` : ''}`;
    const relayKnown =
      model.fresh && saved && saved.relayId === item.relayId && typeof saved.actual === 'boolean';
    const sensorKnown =
      model.fresh &&
      saved &&
      saved.meteoId === item.meteoId &&
      saved.sensorAvailable === true &&
      Number.isFinite(saved.temperatureC);
    const idle = model.fresh && (saved?.enabled === false || model.snapshot?.enabled === false);
    const sourceKnown =
      !!source &&
      (!saved || saved.meteoId !== item.meteoId || idle) &&
      (remoteSelected
        ? model.fresh && Number.isFinite(source?.temperatureC)
        : meteo?.fresh &&
          meteo.snapshot?.enabled === true &&
          source?.available === true &&
          (source.ageMs == null ||
            (Number.isFinite(source.ageMs) && source.ageMs >= 0 && source.ageMs <= 15000)) &&
          Number.isFinite(source.temperatureC));
    const temperature = sensorKnown ? saved.temperatureC : sourceKnown ? source.temperatureC : null;
    renderThermostatReadings(toggle, temperature, thermostatNumber(item.setpointC));
    card.querySelector<HTMLElement>('[data-thermostat-thresholds]')!.textContent =
      `${bound ? '' : 'После сохранения: '}${thermostatThresholds(item)} Между порогами сохраняется предыдущее состояние.`;
    const status = card.querySelector<HTMLElement>('[data-thermostat-status]')!;
    let label = 'Нет данных',
      kind = 'unknown';
    if (!bound) label = 'Настройки не сохранены';
    else if (!model.fresh) label = 'Нет данных';
    else if (saved.inhibited === true) {
      label = 'Выход заблокирован после ошибки';
      kind = 'error';
    } else if (!saved.enabled) {
      label = 'Выключен';
      kind = 'off';
    } else if (!model.snapshot!.enabled) label = 'Модуль выключен';
    else if (saved.sensorAvailable !== true)
      label = `Датчик недоступен · ${relayKnown && !saved.actual ? 'выход выключен' : 'нет подтверждения отключения'}`;
    else if (!relayKnown) label = 'Нет данных о выходе';
    else if (
      saved.available !== true ||
      (typeof saved.state === 'boolean' && saved.state !== saved.actual)
    ) {
      label = 'Ошибка управления выходом';
      kind = 'error';
    } else if (saved.actual) {
      label = item.mode === 'heating' ? 'Нагрев' : 'Охлаждение';
      kind = 'on';
    } else {
      label = 'Ожидание';
      kind = 'off';
    }
    if (bound && model.fresh && saved?.holdRemainingSeconds > 0)
      label += ` · до ${saved.holdReason === 'minimum_on' ? 'выключения' : 'включения'} ${saved.holdRemainingSeconds} с`;
    if (bound && saved?.usingCachedTemperature) label += ' · последнее свежее измерение';
    status.textContent = label;
    status.className = `badge thermostat-status state-${kind}`;
    const visualMode = bound ? saved.mode : item.mode;
    renderControllerVisual(toggle, {
      icon: visualMode,
      tone: visualMode,
      state:
        visualMode === 'heating' && kind === 'off' && flagKnown && saved.enabled ? 'standby' : kind,
      pending,
      disabled: !rowSaved || !flagKnown || state.controllersBusy || !context.controllersActive(),
      pressed: flagKnown ? saved.enabled : 'mixed',
      label: pending
        ? `${item.name}: сохранение включения термостата`
        : `${saved?.enabled ? 'Выключить' : 'Включить'} термостат ${item.name}`,
      caption: label,
      detail: !rowSaved
        ? 'Сохраните настройки для управления'
        : !flagKnown
          ? 'Нет подтверждённого состояния'
          : pending
            ? 'Ожидается подтверждение контроллера'
            : `${saved.enabled ? 'Автоматика включена' : 'Автоматика выключена'} · нажмите для переключения`,
      number: `#${model.draft.findIndex((entry) => entry.id === item.id) + 1}`,
    });
    card.classList.toggle(
      'socket-on',
      Boolean(
        bound &&
        relayKnown &&
        saved.actual &&
        saved.enabled &&
        !saved.inhibited &&
        model.snapshot!.enabled,
      ),
    );
    card.querySelector<HTMLElement>('[data-thermostat-output]')!.textContent =
      `Реле ${item.relayId || 'не выбрано'}: ${relayKnown ? (saved.actual ? 'включено' : 'выключено') : 'нет данных'}${saved && !bound ? ' · по сохранённым настройкам' : ''}`;
    const error = card.querySelector<HTMLElement>('.field-error')!;
    const activeError =
      saved &&
      (saved.inhibited ||
        (model.snapshot!.enabled && saved.enabled) ||
        (relayKnown && saved.actual));
    error.textContent = [model.errors.get(item.id), errorMessage(activeError && saved.error)]
      .filter(Boolean)
      .join(' · ');
    error.hidden = !error.textContent;
  }

  /** @brief Check sensor availability, relay ownership and regulation parameters. */
  function validateThermostatSettings(model: T.ItemModel, items: T.Item[], claims: T.Claim[]) {
    const local = controllers.find((entry) => entry.isMeteo)?.snapshot?.items || [];
    const sources = new Set([...local, ...remoteSources(model)].map(({ id }) => id));
    for (const item of items) {
      if (!thermostatParametersValid(item))
        throw new Error('Проверьте режим, уставку −55…125 °C и гистерезис 1…20 °C.');
      if (item.minOnSeconds !== undefined && !validThermostatDwell(item))
        throw new Error(
          'Укажите минимальное время работы и паузу в целых секундах от 0 до 86 400.',
        );
      if (!model.snapshot!.ports.relays.includes(item.relayId))
        throw new Error('Выберите доступное реле для каждого термостата.');
      if (item.inputId && !model.snapshot!.ports.inputs.includes(item.inputId))
        throw new Error('Выберите доступный вход кнопки или «Без входа».');
      const previous = model.snapshot!.items.find((entry) => entry.id === item.id);
      // Editing another field must not round a fractional setting from an older configuration.
      if (item.setpointC !== previous?.setpointC && !Number.isInteger(item.setpointC))
        throw new Error(`Укажите уставку «${item.name}» в целых градусах от −55 до 125 °C.`);
      if (!item.meteoId || (!sources.has(item.meteoId) && previous?.meteoId !== item.meteoId))
        throw new Error('Выберите сохранённый источник температуры из «Метео».');
      for (const portId of [item.relayId, item.inputId].filter(Boolean))
        claims.push({ portId, controllerId: model.id, ownerId: item.id, name: item.name });
    }
    for (const item of items) {
      for (const portId of [item.relayId, item.inputId].filter(Boolean)) {
        const others = context.otherPortClaims(portId, model, item.id, claims);
        if (others.length)
          throw new Error(
            `Порт ${portId} занят: ${others.map(context.ownerLabel).join('; ')}. Сначала сохраните освобождение порта у его владельца.`,
          );
      }
    }
  }

  return {
    thermostatNumber,
    thermostatParametersValid,
    thermostatThresholds,
    thermostatRowSaved,
    createThermostatCard,
    renderThermostatCard,
    validateThermostatSettings,
  };
}
