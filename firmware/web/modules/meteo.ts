/**
 * @file meteo.ts
 * @brief Meteo cards for local, analog and RS-485 sensors, with OneWire discovery.
 */
import type * as T from './types.ts';
import { serviceError } from './errors.ts';
const modbusPort = 'rs485';
const fcplcnPreset = 'fcplcn';
const fcplcnScale = 0.1;
const fcplcnChannels = 32;
const isModbus = (item: T.Item): item is T.Item & { modbus: T.Modbus } =>
  item.sensorType === 'modbus_rtu';
const isNtc = (item: T.Item) => item.sensorType === 'ntc10k';
const isModbusNtc = (item: T.Item) => isModbus(item) && item.modbus?.sensorModel === 'ntc10k';
const isFcplcnPreset = (item: T.Item) =>
  isModbus(item) && item.modbus?.sensorModel === fcplcnPreset;
const defaultNtc = { beta: 3950, referenceMv: 1240 };
const integerIn = (value: unknown, min: number, max: number): value is number =>
  typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max;
const validScale = (value: unknown) =>
  typeof value === 'number' && Number.isFinite(value) && value > 0 && value <= 1000;

/** @brief Format the configured temperature sensor model. */
export function meteoSensorLabel(item: T.Item) {
  if (isNtc(item) || isModbusNtc(item)) return 'NTC-10K';
  return item.sensorType === 'onewire' ? 'DS18B20' : 'DHT22';
}

/** @brief Copy only the settings used by the selected sensor transport. */
export function meteoSettings(items: T.Item[]) {
  return items.map(({ id, name, portId, sensorType, address, modbus, ntc }) => ({
    id,
    name,
    portId,
    sensorType,
    address,
    ...(sensorType === 'modbus_rtu' &&
      modbus && {
        modbus: {
          address: modbus.address,
          channel: modbus.channel,
          function: modbus.function,
          temperatureRegister: modbus.temperatureRegister,
          temperatureScale: modbus.temperatureScale,
          humidityRegister: modbus.humidityRegister,
          humidityScale: modbus.humidityScale,
          ...(modbus.sensorModel !== undefined && { sensorModel: modbus.sensorModel }),
        },
      }),
    ...(sensorType === 'ntc10k' && {
      ntc: ntc ? { beta: ntc.beta, referenceMv: ntc.referenceMv } : { ...defaultNtc },
    }),
  }));
}

/** @brief Check address, registers, scale and model-specific channel constraints. */
export function validModbusMapping(mapping: T.Modbus | undefined) {
  return (
    mapping &&
    integerIn(mapping.address, 1, 247) &&
    integerIn(mapping.channel, 1, 247) &&
    mapping.function !== null &&
    [3, 4].includes(mapping.function) &&
    integerIn(mapping.temperatureRegister, 0, 65535) &&
    validScale(mapping.temperatureScale) &&
    (mapping.humidityRegister === null || integerIn(mapping.humidityRegister, 0, 65535)) &&
    validScale(mapping.humidityScale) &&
    (mapping.sensorModel === undefined ||
      (mapping.sensorModel === 'ntc10k' && mapping.humidityRegister === null) ||
      (mapping.sensorModel === fcplcnPreset &&
        mapping.channel <= fcplcnChannels &&
        mapping.function === 4 &&
        mapping.temperatureRegister === mapping.channel - 1 &&
        mapping.temperatureScale === fcplcnScale &&
        (mapping.humidityRegister === null || mapping.humidityRegister < fcplcnChannels) &&
        mapping.humidityScale === fcplcnScale))
  );
}

/** @brief Check sensor parameters for the selected local or bus connection. */
export function validMeteoItem(item: T.Item) {
  if (isModbus(item))
    return item.portId === modbusPort && item.address === '' && validModbusMapping(item.modbus);
  if (isNtc(item))
    return (
      typeof item.portId === 'string' &&
      item.address === '' &&
      (item.ntc === undefined ||
        (integerIn(item.ntc?.beta, 2000, 6000) && integerIn(item.ntc?.referenceMv, 500, 1650)))
    );
  return (
    typeof item.portId === 'string' &&
    ['dht22', 'onewire'].includes(item.sensorType) &&
    typeof item.address === 'string'
  );
}

/** @brief Manage local probes, Modbus mappings and OneWire discovery. */
export function createMeteoUI(context: T.UI) {
  const { controllers, state } = context;
  const fcplcnPresetLabel = `${context.productName} SERVER`;
  const createControllerVisual = context.createControllerVisual;
  const errorMessage = context.errorMessage;
  const hardwareElement = context.hardwareElement;
  const post = context.post;
  const renderControllerVisual = context.renderControllerVisual;

  const validMeteoAddress = (address: unknown): address is string =>
    typeof address === 'string' && /^28[0-9a-f]{14}$/.test(address);
  const analogPorts = (model: T.ItemModel) => model.snapshot?.ports.analogInputs || [];
  const modbusClient = (model: T.ItemModel) =>
    model.snapshot?.ports.rs485 === true && model.snapshot!.rs485Server?.enabled !== true;
  const meteoPorts = (model: T.ItemModel, item: T.Item) =>
    isNtc(item) ? analogPorts(model) : model.snapshot?.ports.sensors || [];

  /** @brief Find exclusive reservations while allowing shared OneWire buses. */
  function meteoPortBlockers(
    portId: string,
    item: Pick<T.Item, 'id' | 'sensorType'>,
    model: T.ItemModel,
    claims: T.Claim[],
  ) {
    return context
      .otherPortClaims(portId, model, item.id, claims)
      .filter(
        (claim) =>
          item.sensorType !== 'onewire' ||
          claim.controllerId !== model.id ||
          claim.sensorType !== 'onewire',
      );
  }

  /** @brief Find conflicting device addresses on the same OneWire port. */
  function meteoAddressOwners(
    portId: string,
    address: string,
    item: T.Item,
    model: T.ItemModel,
    claims: T.Claim[],
  ) {
    return context
      .otherPortClaims(portId, model, item.id, claims)
      .filter(
        (claim) =>
          claim.controllerId !== model.id ||
          claim.sensorType !== 'onewire' ||
          claim.address === address,
      );
  }

  /** @brief Select a free digital sensor port or a shared OneWire bus. */
  function newCpuBinding(model: T.ItemModel, claims: T.Claim[]) {
    const ports = model.snapshot?.ports.sensors || [];
    const free = ports.find((portId) => !claims.some((claim) => claim.portId === portId));
    if (free) return { portId: free, sensorType: 'dht22', address: '' };
    const shared = ports.find(
      (portId) =>
        !meteoPortBlockers(portId, { id: '', sensorType: 'onewire' }, model, claims).length,
    );
    return shared ? { portId: shared, sensorType: 'onewire', address: '' } : null;
  }

  /** @brief Find an unused channel at the selected Modbus address. */
  function newModbusBinding(model: T.ItemModel, id?: string) {
    const draft = model.draft.find((item) => item.id === id);
    const address = draft?.modbus?.address || 1;
    const channels = new Set(
      model.draft
        .filter((item) => item.id !== id && isModbus(item) && item.modbus.address === address)
        .map((item) => item.modbus?.channel),
    );
    let channel = 1;
    while (channels.has(channel)) ++channel;
    return {
      portId: modbusPort,
      sensorType: 'modbus_rtu',
      address: '',
      modbus: {
        address,
        channel,
        function: 4,
        temperatureRegister: null,
        temperatureScale: 0.1,
        humidityRegister: null,
        humidityScale: 0.1,
      },
    };
  }

  /** @brief Select an analog input and initial thermistor parameters. */
  function newNtcBinding(model: T.ItemModel, claims: T.Claim[]) {
    const portId = analogPorts(model).find((id) => !claims.some((claim) => claim.portId === id));
    return portId ? { portId, sensorType: 'ntc10k', address: '', ntc: { ...defaultNtc } } : null;
  }

  /** @brief Choose an available transport for a new sensor. */
  function newMeteoBinding(model: T.ItemModel, claims: T.Claim[]) {
    return (
      newCpuBinding(model, claims) ||
      newNtcBinding(model, claims) ||
      (modbusClient(model) ? newModbusBinding(model) : null)
    );
  }

  /** @brief Build register and preset controls for a bus sensor. */
  function createModbusFields(model: T.ItemModel, item: T.Item) {
    const config = hardwareElement('div', 'meteo-modbus-fields');
    config.dataset.meteoModbus = '';
    const type = hardwareElement('select');
    type.id = `meteo-${item.id}-modbus-sensor-model`;
    type.dataset.meteoModbusSensorModel = '';
    type.add(new Option('Универсальный Modbus RTU', ''));
    type.add(new Option('NTC-10K', 'ntc10k'));
    type.add(new Option(fcplcnPresetLabel, fcplcnPreset));
    const caption = hardwareElement('label', '', 'Тип датчика');
    caption.htmlFor = type.id;
    config.append(caption, type);
    type.addEventListener('change', () => {
      const draft = model.draft.find((entry) => entry.id === item.id);
      if (!draft?.modbus) return;
      const { modbus } = draft;
      if (type.value) modbus.sensorModel = type.value;
      else delete modbus.sensorModel;
      if (type.value === 'ntc10k') modbus.humidityRegister = null;
      if (type.value === fcplcnPreset) {
        const temperatureRegister = modbus.temperatureRegister;
        const validTemperature = integerIn(temperatureRegister, 0, fcplcnChannels - 1);
        const validHumidity = integerIn(modbus.humidityRegister, 0, fcplcnChannels - 1);
        const channel = validTemperature ? temperatureRegister + 1 : modbus.channel;
        modbus.channel = integerIn(channel, 1, fcplcnChannels) ? channel : null;
        modbus.temperatureRegister = modbus.channel === null ? null : modbus.channel - 1;
        modbus.temperatureScale = fcplcnScale;
        modbus.humidityRegister = validHumidity ? modbus.humidityRegister : null;
        modbus.humidityScale = fcplcnScale;
        modbus.function = 4;
      }
      context.dirty(model.dirtyKey);
      context.renderControllers();
    });
    const preset = hardwareElement('div');
    preset.dataset.meteoFcplcnPreset = '';
    for (const [field, label, empty] of [
      ['temperature', 'Канал температуры', 'Выберите канал'],
      ['humidity', 'Канал влажности', 'Без влажности'],
    ] as const) {
      const select = hardwareElement('select');
      select.id = `meteo-${item.id}-fcplcn-${field}`;
      select.dataset.meteoFcplcnChannel = field;
      select.required = field === 'temperature';
      select.add(new Option(empty, ''));
      for (let channel = 1; channel <= fcplcnChannels; ++channel)
        select.add(new Option(String(channel), String(channel)));
      const caption = hardwareElement('label', '', label);
      caption.htmlFor = select.id;
      select.addEventListener('change', () => {
        const draft = model.draft.find((entry) => entry.id === item.id);
        if (!draft?.modbus || !isFcplcnPreset(draft)) return;
        const channel = select.value === '' ? null : Number(select.value);
        draft.modbus[`${field}Register`] = channel === null ? null : channel - 1;
        if (field === 'temperature') draft.modbus.channel = channel;
        context.dirty(model.dirtyKey);
        context.renderControllers();
      });
      preset.append(caption, select);
    }
    preset.append(
      hardwareElement(
        'p',
        'hint',
        'Выберите номера каналов температуры и влажности, назначенные на передающем ПЛК в «Сеть → RS-485».',
      ),
    );
    const mapping = hardwareElement('details', 'meteo-modbus-mapping');
    mapping.dataset.meteoModbusMapping = '';
    const guide = hardwareElement('p', 'hint');
    guide.dataset.meteoModbusGuide = '';
    mapping.append(hardwareElement('summary', '', 'Регистры Modbus'), guide);
    for (const [field, label, min, max, step, required] of [
      ['address', 'Адрес модуля Modbus', 1, 247, '1', true],
      ['channel', 'Логический канал', 1, 247, '1', true],
      ['function', 'Функция чтения', 0, 0, null, true],
      ['temperatureRegister', 'Регистр температуры', 0, 65535, '1', true],
      ['temperatureScale', 'Коэффициент температуры', 0, 1000, 'any', true],
      ['humidityRegister', 'Регистр влажности (необязательно)', 0, 65535, '1', false],
      ['humidityScale', 'Коэффициент влажности', 0, 1000, 'any', true],
    ] as const) {
      const input = document.createElement(step === null ? 'select' : 'input');
      input.id = `meteo-${item.id}-modbus-${field}`;
      input.dataset.meteoModbusField = field;
      input.required = required;
      if (input instanceof HTMLSelectElement) {
        input.add(new Option('04 · Входные регистры', '4'));
        input.add(new Option('03 · Регистры хранения', '3'));
      } else {
        input.type = 'number';
        input.inputMode = step === 'any' ? 'decimal' : 'numeric';
        input.min = String(min);
        input.max = String(max);
        input.step = step || '1';
      }
      const caption = hardwareElement('label', '', label);
      caption.htmlFor = input.id;
      input.addEventListener(step === null ? 'change' : 'input', () => {
        const draft = model.draft.find((entry) => entry.id === item.id);
        if (!draft?.modbus) return;
        draft.modbus[field] = input.value === '' ? null : Number(input.value);
        context.dirty(model.dirtyKey);
        context.renderControllers();
      });
      (['address', 'channel'].includes(field) ? config : mapping).append(caption, input);
    }
    config.append(preset, mapping);
    return config;
  }

  /** @brief Build analog thermistor calibration inputs. */
  function createNtcFields(model: T.ItemModel, item: T.Item) {
    const config = hardwareElement('div', 'meteo-ntc-fields');
    config.dataset.meteoNtc = '';
    for (const [field, label, min, max] of [
      ['beta', 'Beta, K', 2000, 6000],
      ['referenceMv', 'Напряжение при 10 кОм, мВ', 500, 1650],
    ] as const) {
      const input = document.createElement('input');
      input.id = `meteo-${item.id}-ntc-${field}`;
      input.dataset.meteoNtcField = field;
      input.type = 'number';
      input.inputMode = 'numeric';
      input.required = true;
      input.min = String(min);
      input.max = String(max);
      input.step = '1';
      const caption = hardwareElement('label', '', label);
      caption.htmlFor = input.id;
      input.addEventListener('input', () => {
        const draft = model.draft.find((entry) => entry.id === item.id);
        if (!draft?.ntc) return;
        draft.ntc[field] = input.value === '' ? null : Number(input.value);
        context.dirty(model.dirtyKey);
        context.renderControllers();
      });
      config.append(caption, input);
    }
    config.append(
      hardwareElement(
        'p',
        'hint',
        'Для калибровки измерьте напряжение на входе с обычным резистором 10 кОм вместо датчика. Beta возьмите из паспорта NTC.',
      ),
    );
    return config;
  }

  /** @brief Create the transport selector and sensor-specific editors. */
  function createMeteoCard(model: T.ItemModel, item: T.Item) {
    const card = hardwareElement('article', 'socket-card meteo-card');
    card.dataset.meteoId = item.id;
    const visual = createControllerVisual({ interactive: false });
    visual.classList.add('controller-visual-meteo');
    visual.dataset.meteoVisual = item.id;
    const heading = hardwareElement('div', 'socket-card-header');
    const remove = hardwareElement('button', 'socket-remove', 'Удалить');
    remove.type = 'button';
    remove.dataset.meteoRemove = item.id;
    remove.addEventListener('click', () => {
      if (state.controllersBusy) return;
      model.draft = model.draft.filter((draft) => draft.id !== item.id);
      context.dirty(model.dirtyKey);
      context.renderControllers();
    });
    heading.append(hardwareElement('span', 'socket-number'), remove);
    card.append(visual, heading);
    const cpu = hardwareElement('div');
    cpu.dataset.meteoCpu = '';
    const addressField = hardwareElement('div', 'meteo-address-field');
    addressField.dataset.meteoAddressField = '';
    for (const [field, label, tag] of [
      ['source', 'Подключение', 'select'],
      ['name', 'Название', 'input'],
      ['sensorType', 'Тип датчика', 'select'],
      ['portId', 'Порт датчика', 'select'],
      ['address', 'Датчик DS18B20 · серийный номер', 'select'],
    ] as const) {
      const input = document.createElement(tag);
      input.id = `meteo-${item.id}-${field}`;
      input.dataset.meteoField = field;
      if (field === 'name' && input instanceof HTMLInputElement) {
        input.maxLength = 64;
        input.required = true;
        input.autocomplete = 'off';
      }
      if (field === 'source' && input instanceof HTMLSelectElement) {
        input.add(new Option('CPU · Порт датчика', 'cpu'));
        input.add(new Option('RS-485 · Modbus RTU', 'rs485'));
      }
      if (field === 'sensorType' && input instanceof HTMLSelectElement) {
        input.add(new Option('DHT22', 'dht22'));
        input.add(new Option('OneWire · DS18B20', 'onewire'));
      }
      const caption = hardwareElement('label', '', label);
      caption.htmlFor = input.id;
      if (field === 'portId') caption.dataset.meteoPortLabel = '';
      input.addEventListener(field === 'name' ? 'input' : 'change', () => {
        const draft = model.draft.find((entry) => entry.id === item.id);
        if (!draft) return;
        if (field === 'source') {
          if (input.value === 'rs485') {
            delete draft.ntc;
            Object.assign(draft, newModbusBinding(model, draft.id));
          } else {
            delete draft.modbus;
            const claims = context.controllerClaims();
            Object.assign(
              draft,
              newCpuBinding(model, claims) ||
                newNtcBinding(model, claims) || { portId: '', sensorType: 'dht22', address: '' },
            );
          }
          context.dirty(model.dirtyKey);
          context.renderControllers();
          if (draft.sensorType === 'onewire') requestMeteoScan(draft.portId, draft.id);
          return;
        }
        const changed = draft[field] !== input.value;
        draft[field] = input.value;
        if (changed && field === 'sensorType') {
          if (isNtc(draft)) draft.ntc = { ...defaultNtc };
          else delete draft.ntc;
          const ports = meteoPorts(model, draft);
          if (!ports.includes(draft.portId)) {
            const claims = context.controllerClaims();
            draft.portId =
              ports.find((portId) => !meteoPortBlockers(portId, draft, model, claims).length) || '';
          }
        }
        if (changed && ['sensorType', 'portId'].includes(field)) draft.address = '';
        context.dirty(model.dirtyKey);
        context.renderControllers();
        if (changed && ['sensorType', 'portId'].includes(field) && draft.sensorType === 'onewire')
          requestMeteoScan(draft.portId, draft.id);
      });
      (field === 'address' ? addressField : ['source', 'name'].includes(field) ? card : cpu).append(
        caption,
        input,
      );
    }
    const scan = hardwareElement('button', 'text-button meteo-scan', 'Найти датчики');
    scan.type = 'button';
    scan.dataset.meteoScan = item.id;
    scan.addEventListener('click', () => {
      const draft = model.draft.find((entry) => entry.id === item.id);
      if (draft) requestMeteoScan(draft.portId, draft.id);
    });
    const scanStatus = hardwareElement('p', 'hint meteo-scan-status');
    scanStatus.dataset.meteoScanStatus = '';
    scanStatus.setAttribute('role', 'status');
    addressField.append(scan, scanStatus);
    cpu.append(addressField, createNtcFields(model, item));
    card.append(cpu, createModbusFields(model, item));
    const readings = hardwareElement('div', 'meteo-readings');
    for (const [key, label] of [
      ['temperature', 'Температура'],
      ['humidity', 'Влажность'],
    ] as const) {
      const cell = hardwareElement('div', `meteo-reading meteo-${key}`);
      const reading = hardwareElement('strong', '', 'Нет данных');
      reading.dataset[key === 'temperature' ? 'meteoTemperature' : 'meteoHumidity'] = '';
      cell.append(hardwareElement('span', '', label), reading);
      readings.append(cell);
    }
    const status = hardwareElement('span', 'badge state-unknown', 'Нет данных');
    status.dataset.meteoStatus = '';
    const age = hardwareElement('p', 'hint');
    age.dataset.meteoAge = '';
    const error = hardwareElement('p', 'field-error');
    error.setAttribute('role', 'status');
    visual.append(readings, status, age);
    card.append(hardwareElement('p', 'socket-binding-state'), error);
    return card;
  }

  /** @brief Reconcile local port choices, calibration and discovered OneWire addresses. */
  function renderCpuFields(
    card: HTMLElement,
    model: T.ItemModel,
    item: T.Item,
    claims: T.Claim[],
    busy: boolean,
  ) {
    const sensorType = card.querySelector<HTMLSelectElement>('[data-meteo-field="sensorType"]')!;
    const ntc = isNtc(item);
    const ntcOption = sensorType.querySelector<HTMLOptionElement>('option[value="ntc10k"]')!;
    if ((ntc || analogPorts(model).length) && !ntcOption)
      sensorType.add(new Option('NTC-10K', 'ntc10k'));
    else if (!ntc && !analogPorts(model).length) ntcOption?.remove();
    sensorType.value = item.sensorType;
    card.querySelector<HTMLElement>('[data-meteo-port-label]')!.textContent = ntc
      ? 'Аналоговый вход'
      : 'Порт датчика';
    const ports = meteoPorts(model, item);
    const entries = ports.map((portId) => {
      const owners = context.otherPortClaims(portId, model, item.id, claims);
      const blocked = meteoPortBlockers(portId, item, model, claims);
      const labels = [...new Set(owners.map(context.ownerLabel))];
      return {
        id: portId,
        label: labels.length
          ? `${portId} · ${blocked.length ? '' : 'OneWire · '}${labels.join('; ')}`
          : portId,
        disabled: blocked.length > 0,
      };
    });
    if (item.portId && !ports.includes(item.portId))
      entries.push({ id: item.portId, label: `${item.portId} · недоступен`, disabled: true });
    context.groupedOptions(
      card.querySelector<HTMLSelectElement>('[data-meteo-field="portId"]')!,
      entries,
      item.portId,
      'Выберите порт',
    );
    const ntcFields = card.querySelector<HTMLFieldSetElement>('[data-meteo-ntc]')!;
    ntcFields.hidden = !ntc;
    for (const input of ntcFields.querySelectorAll('input')) {
      input.disabled = busy || !ntc;
      if (ntc) {
        const value = item.ntc?.[input.dataset.meteoNtcField as keyof typeof defaultNtc];
        if ((input.value === '' ? null : Number(input.value)) !== value)
          input.value = String(value ?? '');
      }
    }
    const onewire = item.sensorType === 'onewire';
    card.querySelector<HTMLElement>('[data-meteo-address-field]')!.hidden = !onewire;
    if (!onewire) return;
    const scan = state.meteoScans.get(item.portId);
    const queued = state.meteoScanQueue.has(item.portId);
    const knownDevices = [
      ...(scan?.devices || []),
      ...(model.snapshot?.items || [])
        .filter((entry) => entry.portId === item.portId)
        .flatMap((entry) => entry.devices || []),
    ];
    const discovered = new Set(
      knownDevices.map((device) => device.address).filter(validMeteoAddress),
    );
    const addresses = new Set([
      ...discovered,
      ...claims
        .filter((claim) => claim.portId === item.portId)
        .map((claim) => claim.address)
        .filter(validMeteoAddress),
    ]);
    if (item.address) addresses.add(item.address);
    const serials = Array.from(addresses)
      .sort()
      .map((address) => {
        const owners = meteoAddressOwners(item.portId, address, item, model, claims);
        const labels = [...new Set(owners.map(context.ownerLabel))];
        return {
          id: address,
          label: `${address}${labels.length ? ` · ${labels.join('; ')}` : discovered.has(address) ? '' : ' · сейчас не найден'}`,
          disabled: owners.length > 0,
        };
      });
    context.groupedOptions(
      card.querySelector<HTMLSelectElement>('[data-meteo-field="address"]')!,
      serials,
      item.address,
      'Выберите DS18B20',
    );
    const scanButton = card.querySelector<HTMLButtonElement>('[data-meteo-scan]')!;
    scanButton.disabled =
      state.controllersBusy ||
      !ports.includes(item.portId) ||
      meteoPortBlockers(item.portId, item, model, claims).length > 0 ||
      scan?.busy === true ||
      queued;
    scanButton.textContent =
      scan?.busy || queued ? 'Поиск…' : scan ? 'Повторить поиск' : 'Найти датчики';
    scanButton.setAttribute('aria-busy', String(scan?.busy === true || queued));
    const scanStatus = card.querySelector<HTMLElement>('[data-meteo-scan-status]')!;
    scanStatus.textContent = queued
      ? 'Поиск поставлен в очередь…'
      : scan?.busy
        ? 'Идёт поиск DS18B20 на выбранном порту…'
        : scan?.error
          ? scan.error
          : scan?.complete
            ? scan.devices.length
              ? `Найдено датчиков: ${scan.devices.length}. Выберите серийный номер.`
              : 'Датчики не найдены. Проверьте подключение и повторите поиск.'
            : 'Найдите подключённые датчики, затем выберите конкретный DS18B20.';
    scanStatus.classList.toggle('error-text', Boolean(scan?.error));
  }

  /** @brief Reflect the selected Modbus preset without replacing unfinished numeric input. */
  function renderModbusFields(
    card: HTMLElement,
    model: T.ItemModel,
    item: T.Item & { modbus: T.Modbus },
  ) {
    const type = card.querySelector<HTMLSelectElement>('[data-meteo-modbus-sensor-model]')!;
    const fcplcn = isFcplcnPreset(item);
    const supportsPreset = model.snapshot?.ports.rs485FcplcnPreset === true;
    const presetOption = type.querySelector<HTMLOptionElement>(`option[value="${fcplcnPreset}"]`)!;
    presetOption.hidden = !supportsPreset && !fcplcn;
    presetOption.disabled = !supportsPreset;
    type.hidden = !model.snapshot?.rs485Server && !isModbusNtc(item) && !supportsPreset && !fcplcn;
    type.disabled ||= type.hidden;
    (type.previousElementSibling as HTMLElement).hidden = type.hidden;
    type.value = item.modbus.sensorModel ?? '';
    const preset = card.querySelector<HTMLInputElement>('[data-meteo-fcplcn-preset]')!;
    preset.hidden = !fcplcn;
    for (const select of preset.querySelectorAll('select')) {
      const register =
        item.modbus[
          select.dataset.meteoFcplcnChannel === 'humidity'
            ? 'humidityRegister'
            : 'temperatureRegister'
        ];
      select.value = register === null ? '' : String(register + 1);
      select.disabled ||= preset.hidden;
    }
    card.querySelector<HTMLElement>('[data-meteo-modbus-mapping]')!.hidden = fcplcn;
    card.querySelector<HTMLElement>('[data-meteo-modbus-guide]')!.textContent = isModbusNtc(item)
      ? 'Укажите смещение регистра с нуля и коэффициент. Контроллер считывает готовую температуру в °C, которую передаёт модуль Modbus.'
      : 'Укажите смещения регистров с нуля по инструкции модуля. Температура читается как знаковое 16-битное число, влажность — как беззнаковое. Значение умножается на коэффициент.';
    for (const input of card.querySelectorAll<HTMLInputElement>('[data-meteo-modbus-field]')) {
      const field = input.dataset.meteoModbusField as keyof T.Modbus;
      const humidity = field.startsWith('humidity');
      const label = input.previousElementSibling as HTMLElement;
      input.hidden = (fcplcn && field === 'channel') || (humidity && isModbusNtc(item));
      input.disabled ||= input.hidden || (fcplcn && field !== 'address');
      label.hidden = input.hidden;
      if (field === 'address')
        label.textContent = fcplcn ? 'Адрес ПЛК на шине' : 'Адрес модуля Modbus';
      const value = item.modbus[field];
      // Keep in-progress decimal text intact when it already represents the draft value.
      if ((input.value === '' ? null : Number(input.value)) !== value)
        input.value = String(value ?? '');
    }
  }

  /** @brief Refresh a sensor card with readings for its saved binding. */
  function renderMeteoCard(card: HTMLElement, model: T.ItemModel, item: T.Item, claims: T.Claim[]) {
    const action = state.controllersAction;
    const busy = state.controllersBusy && ['save', 'reload'].includes(action?.kind || '');
    const rs485 = isModbus(item);
    const ntc = isNtc(item);
    const source = card.querySelector<HTMLSelectElement>('[data-meteo-field="source"]')!;
    source.value = rs485 ? 'rs485' : 'cpu';
    source.options[1].disabled = !rs485 && !modbusClient(model);
    card.querySelector<HTMLFieldSetElement>('[data-meteo-cpu]')!.hidden = rs485;
    card.querySelector<HTMLFieldSetElement>('[data-meteo-modbus]')!.hidden = !rs485;
    for (const input of card.querySelectorAll<HTMLInputElement>('input, select')) {
      input.disabled =
        busy ||
        Boolean(
          input.closest<HTMLFieldSetElement>(rs485 ? '[data-meteo-cpu]' : '[data-meteo-modbus]')!,
        );
    }
    if (rs485) renderModbusFields(card, model, item);
    else renderCpuFields(card, model, item, claims, busy);
    const saved = model.snapshot?.items.find((entry) => entry.id === item.id);
    const bound =
      saved &&
      (['portId', 'sensorType', 'address'] as const).every(
        (field) => saved[field] === item[field],
      ) &&
      (!rs485 ||
        (saved.modbus?.sensorModel === item.modbus.sensorModel &&
          (Object.keys(item.modbus) as (keyof T.Modbus)[]).every(
            (key) => saved.modbus?.[key] === item.modbus[key],
          ))) &&
      (!ntc ||
        (Object.keys(defaultNtc) as (keyof typeof defaultNtc)[]).every(
          (key) => (saved.ntc || defaultNtc)[key] === item.ntc?.[key],
        ));
    const age = bound && Number.isFinite(saved.ageMs) && saved.ageMs >= 0 ? saved.ageMs : null;
    const valid =
      model.fresh &&
      bound &&
      model.snapshot!.enabled &&
      saved.available === true &&
      (age === null || age <= 15000);
    const temperature =
      valid && Number.isFinite(saved.temperatureC)
        ? `${saved.temperatureC.toFixed(1)} °C`
        : 'Нет данных';
    const humidity =
      valid && Number.isFinite(saved.humidityPct)
        ? `${saved.humidityPct.toFixed(1)} %`
        : 'Нет данных';
    card.querySelector<HTMLElement>('[data-meteo-temperature]')!.textContent = temperature;
    card.querySelector<HTMLElement>('[data-meteo-humidity]')!.textContent = humidity;
    card
      .querySelector<HTMLElement>('[data-meteo-temperature]')!
      .classList.toggle('has-value', Boolean(valid && Number.isFinite(saved.temperatureC)));
    card
      .querySelector<HTMLElement>('[data-meteo-humidity]')!
      .classList.toggle('has-value', Boolean(valid && Number.isFinite(saved.humidityPct)));
    const hasHumidity = rs485 ? item.modbus.humidityRegister !== null : item.sensorType === 'dht22';
    card.querySelector<HTMLElement>('.meteo-humidity')!.hidden = !hasHumidity;
    const badge = card.querySelector<HTMLElement>('[data-meteo-status]')!;
    badge.textContent = !bound
      ? 'Привязка не сохранена'
      : !model.snapshot!.enabled
        ? 'Модуль выключен'
        : valid && Number.isFinite(saved.temperatureC)
          ? 'Данные получены'
          : 'Нет данных';
    badge.className = `badge ${valid && Number.isFinite(saved.temperatureC) ? 'state-on' : 'state-unknown'}`;
    card.querySelector<HTMLElement>('[data-meteo-age]')!.textContent =
      bound && age !== null
        ? `Последнее измерение: ${Math.floor(age / 1000)} с назад${age > 15000 ? ' · устарело' : ''}`
        : 'Время последнего измерения неизвестно';
    const visualState =
      !model.fresh || !bound
        ? 'unknown'
        : !model.snapshot!.enabled
          ? 'off'
          : valid && Number.isFinite(saved.temperatureC)
            ? 'on'
            : errorMessage(saved.error)
              ? 'error'
              : 'unknown';
    const fcplcn = isFcplcnPreset(item);
    const modbusNtc = isModbusNtc(item);
    renderControllerVisual(card.querySelector<HTMLElement>('[data-meteo-visual]')!, {
      icon: ntc || isModbusNtc(item) ? 'ntc10k' : hasHumidity ? 'dht22' : 'onewire',
      tone: 'sensor',
      state: visualState,
      pending: false,
      caption: rs485
        ? `RS-485 · ${fcplcn ? fcplcnPresetLabel : modbusNtc ? meteoSensorLabel(item) : 'Modbus RTU'}`
        : meteoSensorLabel(item),
      detail: '',
      number: `#${model.draft.findIndex((entry) => entry.id === item.id) + 1}`,
      label: `${item.name || 'Датчик'}: ${temperature}`,
    });
    card.querySelector<HTMLElement>('.socket-binding-state')!.textContent = rs485
      ? `${fcplcn ? fcplcnPresetLabel : modbusNtc ? 'NTC-10K · Modbus' : 'Modbus'} · адрес ${item.modbus.address ?? '—'} · канал ${item.modbus.channel ?? '—'}${model.snapshot?.rs485Server?.enabled ? ' · опрос приостановлен (SERVER)' : ''}`
      : item.sensorType === 'onewire'
        ? `DS18B20 · ${item.address || 'серийный номер не выбран'}`
        : ntc
          ? `NTC-10K · ${item.portId || 'аналоговый вход не выбран'}`
          : 'DHT22 · температура и влажность';
    const error = card.querySelector<HTMLElement>('.field-error')!;
    error.textContent = [model.errors.get(item.id), errorMessage(bound && saved.error)]
      .filter(Boolean)
      .join(' · ');
    error.hidden = !error.textContent;
  }

  /** @brief Queue discovery on a configured sensor port. */
  function requestMeteoScan(portId: string, itemId: string) {
    const model = controllers.find((entry): entry is T.ItemModel => !!entry.isMeteo)!;
    if (
      !context.controllersActive() ||
      !model.loaded ||
      !model.snapshot!.ports.sensors.includes(portId)
    )
      return;
    state.meteoScanQueue.set(portId, itemId);
    context.renderControllers();
    context.scheduleControllersPoll(0);
  }

  /** @brief Advance one queued or running OneWire scan inside the controller request queue. */
  async function pollMeteoScan(sessionVersion: number, generation: number) {
    if (state.controllersView !== 'meteo' || !context.controllersActive() || state.controllersBusy)
      return;
    const model = controllers.find((entry): entry is T.ItemModel => !!entry.isMeteo)!;
    const ports = new Set(
      model.draft.filter((item) => item.sensorType === 'onewire').map((item) => item.portId),
    );
    let portId = Array.from(state.meteoScanQueue.keys()).find((id) => ports.has(id));
    const refresh = Boolean(portId);
    if (!portId)
      portId = Array.from(state.meteoScans).find(([id, scan]) => ports.has(id) && scan.busy)?.[0];
    if (!portId) return;
    const previous = state.meteoScans.get(portId);
    const itemId = refresh ? state.meteoScanQueue.get(portId) : previous?.itemId;
    state.meteoScanQueue.delete(portId);
    state.meteoScans.set(portId, {
      ...previous,
      itemId,
      busy: true,
      error: '',
      devices: previous?.devices || [],
    });
    context.renderControllers();
    try {
      const response = await post('/controllers/meteo/scan', {
        portId,
        itemId,
        baseRevision: model.baseRevision,
        refresh,
      });
      if (
        !context.controllersActive() ||
        sessionVersion !== state.sessionVersion ||
        generation !== state.controllersGeneration
      )
        return;
      if (
        response.ok !== true ||
        response.portId !== portId ||
        typeof response.busy !== 'boolean' ||
        typeof response.complete !== 'boolean' ||
        !Array.isArray(response.devices)
      )
        throw new Error('Контроллер вернул неверный ответ поиска датчиков.');
      state.meteoScans.delete(portId);
      state.meteoScans.set(portId, {
        ...response,
        itemId,
        devices: response.devices.filter((device) => validMeteoAddress(device?.address)),
      });
    } catch (cause) {
      const error = serviceError(cause);
      if (state.authenticated && sessionVersion === state.sessionVersion)
        state.meteoScans.set(portId, {
          ...previous,
          itemId,
          busy: false,
          complete: false,
          devices: previous?.devices || [],
          error: error.message,
        });
    }
    if (state.authenticated && sessionVersion === state.sessionVersion) context.renderControllers();
  }

  /** @brief Reject incompatible ports, repeated addresses and bad register mappings. */
  function validateMeteoSettings(model: T.ItemModel, items: T.Item[], claims: T.Claim[]) {
    const channels = new Set();
    for (const item of items.filter(isModbus)) {
      if (model.snapshot!.ports.rs485 !== true) throw new Error('RS-485 недоступен на этой плате.');
      if (isFcplcnPreset(item) && model.snapshot!.ports.rs485FcplcnPreset !== true)
        throw new Error(`Обновите прошивку ПЛК для работы с ${fcplcnPresetLabel}.`);
      if (!validMeteoItem(item))
        throw new Error(
          isFcplcnPreset(item)
            ? `«${item.name}»: проверьте адрес ПЛК от 1 до 247 и выберите канал температуры от 1 до 32.`
            : `«${item.name}»: проверьте адрес, канал и регистры Modbus. Коэффициенты от 0 до 1000, без нуля.`,
        );
      const { address, channel } = item.modbus;
      const key = `${address}/${channel}`;
      if (channels.has(key))
        throw new Error(`Modbus: канал ${channel} по адресу ${address} уже добавлен.`);
      channels.add(key);
    }
    const cpu = items.filter((item) => !isModbus(item));
    for (const item of cpu) {
      if (!meteoPorts(model, item).includes(item.portId))
        throw new Error('Выберите доступный порт для каждого датчика.');
      if (isNtc(item)) {
        if (!validMeteoItem(item))
          throw new Error(
            `«${item.name}»: укажите Beta от 2000 до 6000 K и напряжение при 10 кОм от 500 до 1650 мВ.`,
          );
      } else if (!['dht22', 'onewire'].includes(item.sensorType))
        throw new Error('Выберите тип датчика.');
      if (item.sensorType === 'dht22' && item.address !== '')
        throw new Error('У DHT22 не должно быть серийного номера OneWire.');
      if (item.sensorType === 'onewire' && !validMeteoAddress(item.address))
        throw new Error('Найдите и выберите конкретный DS18B20 по серийному номеру.');
      claims.push({
        portId: item.portId,
        controllerId: model.id,
        ownerId: item.id,
        name: item.name,
        sensorType: item.sensorType,
        address: item.address,
      });
    }
    for (const item of cpu) {
      const blockers = meteoPortBlockers(item.portId, item, model, claims);
      if (blockers.length)
        throw new Error(
          `Порт ${item.portId} занят: ${blockers.map(context.ownerLabel).join('; ')}.`,
        );
      const duplicate =
        item.sensorType === 'onewire'
          ? meteoAddressOwners(item.portId, item.address, item, model, claims)
          : [];
      if (duplicate.length)
        throw new Error(
          `DS18B20 ${item.address} уже назначен: ${duplicate.map(context.ownerLabel).join('; ')}.`,
        );
    }
  }

  return {
    validMeteoAddress,
    meteoPortBlockers,
    meteoAddressOwners,
    newMeteoBinding,
    createMeteoCard,
    renderMeteoCard,
    requestMeteoScan,
    pollMeteoScan,
    validateMeteoSettings,
  };
}
