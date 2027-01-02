/**
 * @file hardware.ts
 * @brief Hardware status, relay operations and isolated polling.
 */
import type * as T from './types.ts';
import { serviceError } from './errors.ts';
/** @brief Poll hardware diagnostics and reconcile confirmed PLC output changes. */
export function createHardwareUI(context: T.UI) {
  const { controllers, state } = context;
  const api = context.api;
  const byId = context.byId;
  const errorMessage = context.errorMessage;
  const fieldError = context.fieldError;
  const gpioLabel = context.gpioLabel;
  const hardwareElement = context.hardwareElement;
  const i2cAddress = context.i2cAddress;
  const iconHeading = context.iconHeading;
  const post = context.post;
  const text = context.text;
  const analogNumber = new Intl.NumberFormat('ru-RU', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
  const storageNumber = new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 2 });
  const storageUnits = ['Б', 'КиБ', 'МиБ', 'ГиБ', 'ТиБ'];
  const byteCount = (value: unknown): value is number =>
    typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
  const sdCardStates: Record<string, string[]> = {
    absent: ['Карта не вставлена', 'state-off'],
    checking: ['Проверка карты…', 'state-unknown'],
    mounting: ['Монтирование…', 'state-unknown'],
    mounted: ['Смонтирована', 'state-on'],
    error: ['Ошибка карты', 'state-error'],
  };

  /** @brief Format storage capacity for the hardware panel. */
  function bytes(value: number) {
    let unit = 0;
    while (value >= 1024 && unit < storageUnits.length - 1) {
      value /= 1024;
      unit++;
    }
    return `${storageNumber.format(value)} ${storageUnits[unit]}`;
  }

  /** @brief Render only measured heap values, including an exhausted heap reporting zero. */
  function renderMemoryMetrics(memory?: T.Memory) {
    for (const kind of ['internal', 'psram'] as const) {
      const region = memory?.[kind];
      for (const [suffix, value] of [
        ['free', region?.freeBytes],
        ['minimum', region?.minimumFreeBytes],
        ['largest', region?.largestFreeBlockBytes],
      ] as const)
        text(
          `hardware-memory-${kind}-${suffix}`,
          byteCount(value)
            ? bytes(value)
            : region === null && suffix === 'free'
              ? 'Недоступна'
              : '—',
        );
    }
  }

  /** @brief Report physical flash and current app partition capacity separately. */
  function renderFlashMetrics(flash?: T.Flash | null) {
    const { totalBytes, imageBytes, appPartitionBytes, appPartitionLabel } = flash || {};
    const validSize = (value: unknown): value is number => byteCount(value) && value > 0;
    const knownTotal = validSize(totalBytes);
    const knownImage = validSize(imageBytes) && (!knownTotal || imageBytes <= totalBytes);
    const knownPartition =
      validSize(appPartitionBytes) && (!knownTotal || appPartitionBytes <= totalBytes);
    const knownUsage = knownImage && knownPartition && imageBytes <= appPartitionBytes;
    const partition = typeof appPartitionLabel === 'string' ? appPartitionLabel.trim() : '';
    const unavailable = 'Нет данных';
    text('hardware-flash-total', knownTotal ? bytes(totalBytes) : unavailable);
    text('hardware-flash-image', knownImage ? bytes(imageBytes) : unavailable);
    text(
      'hardware-flash-partition',
      knownPartition
        ? [bytes(appPartitionBytes), partition].filter(Boolean).join(' · ')
        : unavailable,
    );
    text('hardware-flash-free', knownUsage ? bytes(appPartitionBytes - imageBytes) : unavailable);
    const progress = byId<HTMLProgressElement>('hardware-flash-progress');
    byId('hardware-flash-usage').hidden = !knownUsage;
    if (knownUsage) {
      const percent = storageNumber.format((100 * imageBytes) / appPartitionBytes);
      text('hardware-flash-used', `Занято ${percent} %`);
      progress.max = appPartitionBytes;
      progress.value = imageBytes;
      progress.setAttribute(
        'aria-valuetext',
        `${bytes(imageBytes)} из ${bytes(appPartitionBytes)}`,
      );
    } else {
      progress.removeAttribute('max');
      progress.removeAttribute('value');
      progress.removeAttribute('aria-valuetext');
    }
  }

  /** @brief Report the outcome of an explicit hardware command. */
  function hardwareActionNotice(message: string, kind = '') {
    const element = byId('hardware-action-notice');
    element.textContent = message;
    element.className = `notice ${kind}`.trim();
    element.hidden = !message;
  }

  /** @brief Determine whether to refresh the live hardware panel. */
  function hardwareActive() {
    return state.authenticated && state.activeTab === 'hardware' && !document.hidden;
  }

  /** @brief Reconcile relay or input rows with confirmed electrical states. */
  function renderChannels(containerId: string, channels: T.Channel[], isRelay: boolean) {
    const container = byId(containerId);
    const existing = new Map(
      Array.from(container.children as HTMLCollectionOf<HTMLElement>)
        .filter((child) => child.dataset.channelId)
        .map((child) => [child.dataset.channelId, child]),
    );
    const retained = new Set();
    for (const channel of channels) {
      if (!channel || typeof channel.id !== 'string') continue;
      retained.add(channel.id);
      let card = existing.get(channel.id);
      if (!card) {
        card = hardwareElement('article', 'channel-card');
        card.dataset.channelId = channel.id;
        const heading = hardwareElement('div', 'channel-heading');
        heading.append(
          hardwareElement('h3', 'channel-name', channel.id),
          hardwareElement('span', 'badge channel-state'),
        );
        card.append(heading, hardwareElement('p', 'channel-binding'));
        if (isRelay) {
          card.classList.add('relay-card');
          const button = hardwareElement('button', 'relay-toggle');
          button.type = 'button';
          button.dataset.relayId = channel.id;
          const track = hardwareElement('span', 'relay-switch-track');
          track.setAttribute('aria-hidden', 'true');
          const thumb = hardwareElement('span', 'relay-switch-thumb');
          thumb.append(
            hardwareElement('span', 'relay-switch-grip'),
            hardwareElement('span', 'relay-switch-progress'),
            hardwareElement('span', 'relay-switch-unknown', '?'),
          );
          track.append(thumb);
          const legend = hardwareElement('span', 'relay-switch-legend');
          legend.setAttribute('aria-hidden', 'true');
          legend.append(
            hardwareElement('span', '', '0 / OFF'),
            hardwareElement('span', '', 'I / ON'),
          );
          button.append(track, legend);
          button.addEventListener('click', () => setRelay(channel.id));
          card.append(button);
        }
        const error = hardwareElement('p', 'field-error');
        error.setAttribute('role', 'status');
        card.append(error);
        container.append(card);
      }
      iconHeading(
        card.querySelector<HTMLElement>('.channel-name')!,
        channel.id,
        isRelay ? 'relay' : 'input',
        true,
      );
      const known = state.ioFresh && channel.valid === true && typeof channel.value === 'boolean';
      const uncertain = isRelay && state.ioUncertainRelays.has(channel.id);
      const valid = known && !uncertain;
      const badge = card.querySelector<HTMLElement>('.channel-state')!;
      const actualError = errorMessage(channel.error);
      const actionError = isRelay ? state.ioRelayErrors.get(channel.id) : '';
      badge.textContent = valid
        ? isRelay
          ? channel.value
            ? 'Включено'
            : 'Выключено'
          : channel.value
            ? 'HIGH'
            : 'LOW'
        : 'Нет данных';
      badge.className = `badge channel-state ${valid ? (channel.value ? 'state-on' : 'state-off') : actualError ? 'state-error' : 'state-unknown'}`;
      const portPin =
        Number.isInteger(channel.pin) && channel.pin >= 0 && channel.pin < 16
          ? channel.expander === 'PCF8575'
            ? `P${channel.pin}`
            : `GP${channel.pin < 8 ? 'A' : 'B'}${channel.pin % 8}`
          : '';
      const binding = [
        channel.expander,
        Number.isInteger(channel.address) ? i2cAddress(channel.address) : '',
        portPin,
      ].filter((part) => part !== undefined && part !== null && part !== '');
      const ownerController = state.controllerResources.find(
        (resource) => resource.id === channel.id,
      )?.ownerController;
      const thermostatOwned = isRelay && ownerController === 'thermostats';
      if (thermostatOwned) binding.push('Управляет термостат');
      card.querySelector<HTMLElement>('.channel-binding')!.textContent =
        binding.join(' · ') || 'Привязка не указана';
      const error = card.querySelector<HTMLElement>('.field-error')!;
      error.textContent = [actionError, actualError].filter(Boolean).join(' · ');
      error.hidden = !error.textContent;
      if (isRelay) {
        const button = card.querySelector('button')!;
        const pending = state.ioActionBusy && state.ioActionId === channel.id;
        const label = valid ? (channel.value ? 'Выключить' : 'Включить') : 'Недоступно';
        button.dataset.state = valid ? (channel.value ? 'on' : 'off') : 'unknown';
        button.setAttribute('aria-pressed', valid ? String(channel.value) : 'mixed');
        button.setAttribute('aria-busy', String(pending));
        button.setAttribute(
          'aria-label',
          pending
            ? `${channel.id}: отправка команды. Подтверждённое состояние: ${known ? (channel.value ? 'включено' : 'выключено') : 'неизвестно'}.`
            : uncertain
              ? `${channel.id}: команда не подтверждена. Последнее подтверждённое состояние: ${known ? (channel.value ? 'включено' : 'выключено') : 'неизвестно'}.`
              : valid
                ? `${label} реле ${channel.id}`
                : `Реле ${channel.id}: состояние неизвестно`,
        );
        if (thermostatOwned)
          button.setAttribute(
            'aria-label',
            `Реле ${channel.id}: управляет термостат, ручное переключение недоступно`,
          );
        button.disabled = thermostatOwned || !valid || state.ioActionBusy || !hardwareActive();
        card.classList.toggle('relay-on', valid && channel.value);
        card.classList.toggle('relay-unknown', !valid);
        card.classList.toggle('relay-pending', pending);
        card.classList.toggle('relay-error', Boolean(actualError || actionError));
      }
    }
    for (const child of Array.from(container.children as HTMLCollectionOf<HTMLElement>)) {
      if (!retained.has(child.dataset.channelId)) child.remove();
    }
    if (!retained.size)
      container.append(
        hardwareElement('p', 'muted', isRelay ? 'Нет данных о реле.' : 'Нет данных о входах.'),
      );
  }

  /** @brief List bus pins, discovered addresses and scan errors. */
  function renderI2c(buses: T.I2c[]) {
    const container = byId('hardware-i2c');
    container.replaceChildren();
    for (const bus of buses) {
      if (!bus) continue;
      const card = hardwareElement('div', 'hardware-bus');
      card.dataset.busId = bus.id;
      const heading = hardwareElement('div', 'channel-heading');
      const known = state.ioFresh && typeof bus.ready === 'boolean';
      const label = !known
        ? 'Нет данных'
        : bus.scanning
          ? 'Сканирование…'
          : bus.ready
            ? 'Готова'
            : 'Недоступна';
      heading.append(
        hardwareElement('h3', 'channel-name', bus.id || 'Шина I²C'),
        hardwareElement(
          'span',
          `badge ${!known ? 'state-unknown' : bus.ready ? 'state-on' : 'state-error'}`,
          label,
        ),
      );
      iconHeading(heading.querySelector('h3')!, bus.id || 'Шина I²C', 'bus', true);
      card.append(
        heading,
        hardwareElement(
          'p',
          'hint',
          `SDA: ${gpioLabel(bus.sdaGpio)} · SCL: ${gpioLabel(bus.sclGpio)}`,
        ),
      );
      const addresses = hardwareElement('div', 'address-list');
      if (state.ioFresh && bus.ready && Array.isArray(bus.addresses) && bus.addresses.length) {
        for (const address of bus.addresses)
          addresses.append(hardwareElement('span', 'address-chip', i2cAddress(address)));
      } else {
        addresses.append(
          hardwareElement(
            'span',
            'muted',
            !known
              ? 'Нет данных об адресах'
              : bus.scanning
                ? 'Поиск устройств…'
                : !bus.ready
                  ? 'Шина недоступна'
                  : !Number.isFinite(bus.updatedAtMs)
                    ? 'Сканирование ещё не выполнено'
                    : 'Устройства не найдены',
          ),
        );
      }
      card.append(addresses);
      if (errorMessage(bus.error)) card.append(hardwareElement('p', 'field-error', bus.error));
      container.append(card);
    }
    if (!container.children.length)
      container.append(hardwareElement('p', 'muted', 'Нет данных о шинах.'));
  }

  /** @brief Show the selected memory technology, verified health and current journal allocation. */
  function renderStateMemory(storage: Partial<T.Storage>) {
    const type = typeof storage.type === 'string' ? storage.type.toUpperCase() : '';
    byId('hardware-fram-title').closest('section')!.hidden = type === 'NONE';
    if (type === 'NONE') return;
    const memoryType = ['FRAM', 'EEPROM'].includes(type) ? type : '';
    iconHeading(
      byId('hardware-fram-title'),
      memoryType ? `Память ${memoryType}` : 'Постоянная память',
      'chip',
    );
    const known = state.ioFresh && typeof storage.available === 'boolean';
    const available = known && storage.available;
    const valid = available && storage.valid === true;
    const badge = byId('hardware-fram-status');
    badge.textContent = !known
      ? 'Нет данных'
      : !available
        ? 'Нет связи'
        : valid
          ? 'Исправна'
          : 'Ошибка данных';
    badge.className = `badge ${!known ? 'state-unknown' : valid ? 'state-on' : 'state-error'}`;
    text('hardware-fram-model', storage.model);
    text(
      'hardware-fram-binding',
      [
        storage.busId || storage.bus || storage.i2cBus,
        storage.address !== undefined && Number.isInteger(storage.address)
          ? i2cAddress(storage.address)
          : '',
      ]
        .filter(Boolean)
        .join(' · '),
    );
    const capacity = storage.capacityBytes;
    const used = storage.usedBytes;
    const memoryKnown =
      available && byteCount(capacity) && capacity > 0 && byteCount(used) && used <= capacity;
    const progress = byId<HTMLProgressElement>('hardware-fram-progress');
    progress.hidden = !memoryKnown;
    if (memoryKnown) {
      const description = `${bytes(used)} из ${bytes(capacity)} · ${storageNumber.format((100 * used) / capacity)} %`;
      text('hardware-fram-used', description);
      text('hardware-fram-free', `Свободно: ${bytes(capacity - used)}`);
      progress.max = capacity;
      progress.value = used;
      progress.setAttribute('aria-valuetext', description);
    } else {
      text('hardware-fram-used', 'Нет данных');
      text('hardware-fram-free', 'Свободно: нет данных');
      progress.removeAttribute('value');
      progress.removeAttribute('aria-valuetext');
    }
    text(
      'hardware-fram-payload',
      valid && byteCount(storage.payloadBytes) ? bytes(storage.payloadBytes) : '—',
    );
    fieldError('hardware-fram-error', known ? storage.error : '', memoryType || 'Память');
  }

  /** @brief Match fresh ADC samples to board terminals and retain cards between polls. */
  function renderAnalogInputs(container: HTMLElement, adc?: T.Adc, readings?: T.Analog[]) {
    let panel = container.querySelector<HTMLElement>('[data-analog-panel]');
    if (!adc?.model) {
      panel?.remove();
      return;
    }
    if (!panel) {
      panel = hardwareElement('div', 'hardware-bus');
      panel.dataset.analogPanel = '';
      panel.append(
        hardwareElement('h3', 'channel-name'),
        hardwareElement('p', 'hint'),
        hardwareElement('div', 'channel-grid analog-input-grid'),
      );
      container.prepend(panel);
    }
    panel.querySelector('h3')!.textContent = `Аналоговые входы ${adc.model}`;
    panel.querySelector<HTMLElement>('.hint')!.textContent = [adc.i2cBus, i2cAddress(adc.address)]
      .filter(Boolean)
      .join(' · ');
    const grid = panel.querySelector<HTMLInputElement>('.analog-input-grid')!;
    const existing = new Map(
      Array.from(grid.children as HTMLCollectionOf<HTMLElement>, (child) => [
        Number(child.dataset.analogChannel),
        child,
      ]),
    );
    const samples = new Map();
    for (const reading of Array.isArray(readings) ? readings : [])
      if (typeof reading?.id === 'string') samples.set(reading.id, reading);
    for (const input of Array.isArray(adc.inputs) ? adc.inputs : []) {
      if (!Number.isInteger(input?.channel) || input.channel < 1) continue;
      const { id, channel, min, max } = input;
      const unit = input.unit === 'mA' ? 'мА' : 'В';
      let card = existing.get(channel);
      if (!card) {
        card = hardwareElement('article', 'channel-card');
        card.dataset.analogChannel = String(channel);
        const binding = hardwareElement('p', 'channel-binding');
        binding.append(
          hardwareElement('span', 'analog-input-id'),
          hardwareElement('span', 'analog-input-range'),
        );
        card.append(
          hardwareElement('h4', 'channel-name'),
          hardwareElement('p', 'analog-input-value'),
          binding,
        );
        grid.append(card);
      }
      existing.delete(channel);
      card.querySelector('h4')!.textContent = `A${channel}`;
      const reading = samples.get(id);
      const valid =
        state.ioFresh &&
        reading?.valid === true &&
        reading.fresh === true &&
        Number.isFinite(reading.value);
      const value = card.querySelector<HTMLInputElement>('.analog-input-value')!;
      value.textContent = valid ? `${analogNumber.format(reading.value)} ${unit}` : 'Нет данных';
      value.classList.toggle('muted', !valid);
      const range = Number.isFinite(min) && Number.isFinite(max) ? `${min}–${max} ${unit}` : '';
      card.querySelector<HTMLInputElement>('.analog-input-id')!.textContent = id || '';
      card.querySelector<HTMLInputElement>('.analog-input-range')!.textContent = range;
    }
    for (const card of existing.values()) card.remove();
  }

  /** @brief Update the card state and show capacity only for valid mounted media. */
  function renderMicroSd(
    container: HTMLElement,
    panel: HTMLElement | null,
    wiring?: T.Card,
    reading?: T.CardUsage,
  ) {
    if (!wiring) {
      panel?.remove();
      return;
    }
    if (!panel) {
      panel = hardwareElement('article', 'hardware-bus');
      panel.dataset.sdPanel = '';
      const heading = hardwareElement('div', 'channel-heading');
      const title = hardwareElement('h3', 'channel-name');
      iconHeading(title, 'microSD', 'chip', true);
      const badge = hardwareElement('span', 'badge sd-card-state');
      badge.setAttribute('role', 'status');
      heading.append(title, badge);
      const capacity = hardwareElement('dl', 'status-list');
      for (const [label, className] of [
        ['Общий объём', 'sd-card-total'],
        ['Свободно', 'sd-card-free'],
      ] as const) {
        const row = hardwareElement('div');
        row.append(hardwareElement('dt', '', label), hardwareElement('dd', className));
        capacity.append(row);
      }
      panel.append(
        heading,
        hardwareElement('p', 'hint'),
        capacity,
        hardwareElement('p', 'field-error'),
      );
      container.append(panel);
    }
    const binding =
      wiring.interface === 'sdmmc'
        ? [
            'SDMMC 1 бит',
            `CLK ${gpioLabel(wiring.clockGpio)}`,
            `CMD ${gpioLabel(wiring.commandGpio)}`,
            `D0 ${gpioLabel(wiring.dataGpio)}`,
          ]
        : [
            `SPI${wiring.spiBus}`,
            `CS ${gpioLabel(wiring.csGpio)}`,
            Number.isInteger(wiring.detectGpio) ? `CD ${gpioLabel(wiring.detectGpio)}` : '',
          ];
    panel.querySelector<HTMLElement>('.hint')!.textContent = binding.filter(Boolean).join(' · ');
    const cardState =
      state.ioFresh && reading && Object.hasOwn(sdCardStates, reading.state) ? reading.state : '';
    const [label, tone] = sdCardStates[cardState] || ['Нет данных', 'state-unknown'];
    const badge = panel.querySelector<HTMLElement>('.sd-card-state')!;
    if (badge.textContent !== label) badge.textContent = label;
    badge.className = `badge sd-card-state ${tone}`;

    const total = reading?.totalBytes;
    const free = reading?.freeBytes;
    const capacityKnown = cardState === 'mounted' && byteCount(total) && total > 0;
    panel.querySelector<HTMLElement>('.sd-card-total')!.textContent = capacityKnown
      ? bytes(total)
      : '—';
    panel.querySelector<HTMLElement>('.sd-card-free')!.textContent =
      capacityKnown && byteCount(free) && free <= total ? bytes(free) : '—';
    const error = panel.querySelector<HTMLElement>('.field-error')!;
    error.textContent = cardState === 'error' ? errorMessage(reading?.error) : '';
    error.hidden = !error.textContent;
  }

  /** @brief Combine configured board peripherals with fresh runtime diagnostics. */
  function renderPeripherals(
    peripherals: T.Peripherals | undefined,
    storage: Partial<T.Storage>,
    snapshot: Partial<T.Hardware>,
  ) {
    const container = byId('hardware-peripherals');
    const sdPanel = container.querySelector<HTMLElement>('[data-sd-panel]');
    for (const card of Array.from(container.children as HTMLCollectionOf<HTMLElement>))
      if (card !== sdPanel && !card.hasAttribute('data-analog-panel')) card.remove();
    /** @brief Insert a peripheral description before the persistent storage panel. */
    function add(label: string, details: string[]) {
      const card = hardwareElement('div', 'hardware-bus');
      card.append(
        hardwareElement('h3', 'channel-name', label),
        hardwareElement('p', 'hint', details.filter(Boolean).join(' · ')),
      );
      container.insertBefore(card, sdPanel);
    }
    const i2c = (device: T.Peripheral) => [
      device.busId || device.i2cBus,
      i2cAddress(device.address),
    ];
    const readiness = (ready?: boolean) =>
      !state.ioFresh || typeof ready !== 'boolean' ? 'Нет данных' : ready ? 'Готов' : 'Недоступен';
    const axes = (value: T.Axes) =>
      value && [value.x, value.y, value.z].every(Number.isFinite)
        ? [value.x, value.y, value.z].map((axis) => analogNumber.format(axis)).join(' / ')
        : '';
    const { adc, eeprom, oled, lcd, touch, ioHelper, imu, can, sdCard } = peripherals || {};
    renderAnalogInputs(container, adc, snapshot.analogInputs);
    const stateEeprom =
      storage.address === eeprom?.address && (storage.busId || storage.i2cBus) === eeprom?.i2cBus;
    if (eeprom?.model && !stateEeprom)
      add(`EEPROM ${eeprom.model}`, [...i2c(eeprom), `${eeprom.capacityBytes} Б`]);
    if (oled?.model) add(`Дисплей ${oled.model}`, [...i2c(oled), `${oled.width} × ${oled.height}`]);
    if (lcd?.model)
      add(`Дисплей ${lcd.model}`, [`${lcd.width} × ${lcd.height}`, readiness(snapshot.lcdReady)]);
    if (touch?.model)
      add(`Тачскрин ${touch.model}`, [...i2c(touch), readiness(snapshot.touchReady)]);
    if (ioHelper?.model) {
      const live = state.ioFresh ? snapshot.ioHelper : null;
      const voltage = live?.batteryVolts;
      add(ioHelper.model, [
        ...i2c(ioHelper),
        readiness(live?.ready),
        live && Number.isInteger(live.recoveries) ? `Восстановлений ${live.recoveries}` : '',
        live?.lcdResetObserved ? 'Обнаружен сброс экрана' : '',
        typeof voltage === 'number' && Number.isFinite(voltage)
          ? `Батарея ${analogNumber.format(voltage)} В`
          : 'Батарея · нет данных',
      ]);
    }
    if (imu?.model) {
      const measurement = state.ioFresh && snapshot.imu?.valid ? snapshot.imu : null;
      add(imu.model, [
        ...i2c(imu),
        measurement ? `XYZ ${axes(measurement.accelerationG)} g` : 'Нет измерений',
        measurement ? `XYZ ${axes(measurement.angularRateDps)} °/с` : '',
      ]);
    }
    if (can?.model) {
      const live = state.ioFresh && snapshot.can?.running ? snapshot.can : null;
      add(`CAN ${can.model}`, [
        `TX ${gpioLabel(can.txGpio)}`,
        `RX ${gpioLabel(can.rxGpio)}`,
        live ? `${live.bitrate / 1000} кбит/с` : 'Нет данных',
        live?.listenOnly ? 'Только приём' : '',
      ]);
    }
    renderMicroSd(container, sdPanel, sdCard, snapshot.sdCard);
    byId('hardware-peripherals-card').hidden = !container.children.length;
  }

  /** @brief Refresh the hardware dashboard from the last accepted snapshot. */
  function renderHardware() {
    const snapshot: Partial<T.Hardware> = state.ioSnapshot || {};
    renderFlashMetrics(state.ioFresh ? snapshot.flash : null);
    const relays = Array.isArray(snapshot.relays) ? snapshot.relays : [];
    const inputs = Array.isArray(snapshot.inputs) ? snapshot.inputs : [];
    renderChannels('hardware-relays', relays, true);
    renderChannels('hardware-inputs', inputs, false);
    const capabilities = state.hardwareStatus?.capabilities;
    byId('hardware-relays').closest('section')!.hidden = capabilities?.relays === 0;
    byId('hardware-inputs').closest('section')!.hidden = capabilities?.inputs === 0;
    text('hardware-relay-count', relays.length ? `${relays.length} каналов` : '');
    text('hardware-input-count', inputs.length ? `${inputs.length} каналов` : '');
    renderI2c(Array.isArray(snapshot.i2c) ? snapshot.i2c : []);
    byId<HTMLButtonElement>('hardware-scan').disabled = state.ioActionBusy || !hardwareActive();
    byId<HTMLButtonElement>('hardware-scan').textContent =
      state.ioActionBusy && state.ioActionId === 'scan' ? 'Запуск…' : 'Сканировать шины';

    const rtc: Partial<T.Hardware['rtc']> = snapshot.rtc || {};
    text('hardware-rtc-model', rtc.model);
    text(
      'hardware-rtc-binding',
      [
        rtc.busId,
        rtc.address !== undefined && Number.isInteger(rtc.address) ? i2cAddress(rtc.address) : '',
      ]
        .filter(Boolean)
        .join(' · '),
    );
    const rtcKnown = state.ioFresh && typeof rtc.present === 'boolean';
    const rtcValid = rtcKnown && rtc.present && rtc.valid === true && Number.isFinite(rtc.unixTime);
    const rtcState = byId('hardware-rtc-status');
    rtcState.textContent = !rtcKnown
      ? 'Нет данных'
      : !rtc.present
        ? 'Не обнаружены'
        : rtcValid
          ? 'Время установлено'
          : 'Время недостоверно';
    rtcState.className = `badge ${!rtcKnown ? 'state-unknown' : rtcValid ? 'state-on' : 'state-error'}`;
    text(
      'hardware-rtc-time',
      rtcValid
        ? rtc.localTime || `${new Date(rtc.unixTime! * 1000).toLocaleString('ru-RU')} (браузер)`
        : 'Нет данных',
    );
    fieldError('hardware-rtc-error', rtc.error, 'RTC');
    const storage: Partial<T.Storage> = snapshot.stateStorage || {};
    renderStateMemory(storage);
    renderPeripherals(snapshot.peripherals || state.hardwareStatus?.peripherals, storage, snapshot);

    const sensors = byId('hardware-sensors');
    sensors.replaceChildren();
    for (const sensor of Array.isArray(snapshot.sensors) ? snapshot.sensors : []) {
      if (!sensor) continue;
      const chip = hardwareElement('div', 'pin-chip');
      chip.append(
        hardwareElement('strong', '', sensor.id || 'Датчик'),
        hardwareElement('span', '', gpioLabel(sensor.gpio)),
      );
      const configured = controllers
        .find((model) => model.isMeteo)
        ?.snapshot?.items.find((item) => item.portId === sensor.id);
      iconHeading(
        chip.querySelector('strong')!,
        sensor.id || 'Датчик',
        configured ? (configured.sensorType === 'onewire' ? 'onewire' : 'dht22') : 'probe',
        true,
      );
      if (errorMessage(sensor.error))
        chip.append(hardwareElement('p', 'field-error', sensor.error));
      sensors.append(chip);
    }
    if (!sensors.children.length)
      sensors.append(hardwareElement('p', 'muted', 'Нет данных о выводах датчиков.'));

    const leds = byId('hardware-leds');
    leds.replaceChildren();
    for (const led of Array.isArray(snapshot.leds) ? snapshot.leds : []) {
      if (!led) continue;
      const card = hardwareElement('div', 'hardware-bus');
      const heading = hardwareElement('div', 'channel-heading');
      const valid = state.ioFresh && led.valid === true && typeof led.value === 'boolean';
      heading.append(
        hardwareElement('h3', 'channel-name', led.id || 'LED'),
        hardwareElement(
          'span',
          `badge ${valid ? (led.value ? 'state-on' : 'state-off') : 'state-unknown'}`,
          valid ? (led.value ? 'Включён' : 'Выключен') : 'Нет данных',
        ),
      );
      iconHeading(heading.querySelector('h3')!, led.id || 'LED', 'led', true);
      card.append(heading, hardwareElement('p', 'hint', gpioLabel(led.gpio)));
      if (errorMessage(led.error)) card.append(hardwareElement('p', 'field-error', led.error));
      leds.append(card);
    }
    if (!leds.children.length)
      leds.append(hardwareElement('p', 'muted', 'Нет данных о светодиодах.'));

    const pinMap = byId('hardware-pin-map');
    pinMap.replaceChildren();
    const directions: Record<string, string> = {
      input: 'Вход',
      output: 'Выход',
      'open-drain': 'Открытый сток',
      bus: 'Шина',
      'power-sense': 'Контроль питания',
      i2c: 'I²C',
      spi: 'SPI',
      uart: 'UART',
      usb: 'USB',
      free: 'Свободный',
    };
    for (const pin of Array.isArray(snapshot.pinMap) ? snapshot.pinMap : []) {
      if (!pin) continue;
      const row = document.createElement('tr');
      row.append(
        hardwareElement('td', '', pin.name || '—'),
        hardwareElement('td', '', gpioLabel(pin.gpio)),
        hardwareElement('td', '', directions[pin.direction] || pin.direction || '—'),
      );
      pinMap.append(row);
    }
    if (!pinMap.children.length) {
      const cell = hardwareElement('td', 'muted', 'Нет данных о выводах.');
      cell.colSpan = 3;
      const row = document.createElement('tr');
      row.append(cell);
      pinMap.append(row);
    }
  }

  /** @brief Schedule a hardware refresh for the current view. */
  function scheduleHardwarePoll(delay = 1000) {
    if (state.ioTimer) window.clearTimeout(state.ioTimer);
    state.ioTimer = null;
    if (hardwareActive() && !state.ioActionBusy)
      state.ioTimer = window.setTimeout(pollHardware, delay);
  }

  /** @brief Sample only the visible hardware page; obsolete generations cannot refresh it. */
  async function pollHardware() {
    if (!hardwareActive() || state.ioPending || state.ioActionBusy) return;
    const generation = state.ioGeneration;
    const sessionVersion = state.sessionVersion;
    const request = (async () => {
      try {
        const snapshot = await api('/hardware');
        if (
          !hardwareActive() ||
          generation !== state.ioGeneration ||
          sessionVersion !== state.sessionVersion
        )
          return;
        state.ioSnapshot = snapshot;
        state.ioFresh = true;
        state.ioUncertainRelays.clear();
        const driverError = errorMessage(snapshot.error);
        byId('hardware-error').textContent = driverError;
        byId('hardware-error').hidden = !driverError;
        text(
          'hardware-live-status',
          snapshot.initialized === false
            ? 'Оборудование не готово'
            : `Обновлено ${new Date().toLocaleTimeString('ru-RU')}`,
        );
        byId('hardware-live-status').className =
          `badge ${driverError || snapshot.initialized === false ? 'state-unknown' : 'state-on'}`;
        renderHardware();
      } catch (cause) {
        const error = serviceError(cause);
        if (
          !hardwareActive() ||
          generation !== state.ioGeneration ||
          sessionVersion !== state.sessionVersion
        )
          return;
        state.ioFresh = false;
        byId('hardware-error').textContent = error.message;
        byId('hardware-error').hidden = false;
        text('hardware-live-status', 'Нет связи');
        byId('hardware-live-status').className = 'badge state-error';
        renderHardware();
      }
    })();
    state.ioPending = request;
    try {
      await request;
    } finally {
      if (state.ioPending === request) state.ioPending = null;
      scheduleHardwarePoll();
    }
  }

  /** @brief Start or suspend hardware polling as the visible tab changes. */
  function updateHardwarePolling() {
    state.ioGeneration++;
    if (state.ioTimer) window.clearTimeout(state.ioTimer);
    state.ioTimer = null;
    state.ioFresh = false;
    if (hardwareActive()) {
      text('hardware-live-status', 'Обновление…');
      byId('hardware-live-status').className = 'badge';
      renderHardware();
      if (!state.ioPending && !state.ioActionBusy) pollHardware();
    }
  }

  /**
   * @brief Serialize an explicit hardware command after the outstanding read.
   * @note A failed acknowledgement makes the affected output unknown until a fresh read succeeds.
   */
  async function hardwareCommand(id: string, operation: (sessionVersion: number) => Promise<void>) {
    if (!hardwareActive() || state.ioActionBusy) return;
    const sessionVersion = state.sessionVersion;
    state.ioActionBusy = true;
    state.ioActionId = id;
    if (state.ioTimer) window.clearTimeout(state.ioTimer);
    state.ioTimer = null;
    renderHardware();
    try {
      if (state.ioPending) await state.ioPending;
      if (!hardwareActive() || sessionVersion !== state.sessionVersion) return;
      await operation(sessionVersion);
    } catch (cause) {
      const error = serviceError(cause);
      if (state.authenticated && sessionVersion === state.sessionVersion) {
        if (id !== 'scan') {
          state.ioRelayErrors.set(id, `Команда не подтверждена: ${error.message}`);
          state.ioUncertainRelays.add(id);
        }
        hardwareActionNotice(error.message, 'error');
      }
    } finally {
      if (sessionVersion === state.sessionVersion) {
        state.ioActionBusy = false;
        state.ioActionId = '';
        renderHardware();
        scheduleHardwarePoll(0);
      }
    }
  }

  /** @brief Request a relay state and handle missing confirmation. */
  function setRelay(id: string) {
    const relay = state.ioSnapshot?.relays?.find((channel) => channel.id === id);
    if (
      !state.ioFresh ||
      !relay ||
      relay.valid !== true ||
      typeof relay.value !== 'boolean' ||
      state.ioUncertainRelays.has(id)
    )
      return;
    const target = !relay.value;
    const { expectedBootId, relayConfig } = state.ioSnapshot!;
    hardwareCommand(id, async (sessionVersion) => {
      if (expectedBootId !== state.ioSnapshot?.expectedBootId)
        throw new Error('ПЛК перезапущен. Проверьте назначение реле перед повтором.');
      if (relayConfig !== state.ioSnapshot?.relayConfig)
        throw new Error('Настройки изменились. Проверьте назначение реле перед повтором.');
      const response = await post('/hardware/relay', {
        id,
        value: target,
        expectedBootId,
        relayConfig,
      });
      if (!state.authenticated || sessionVersion !== state.sessionVersion) return;
      if (response.ok !== true || !response.hardware)
        throw new Error('Контроллер не подтвердил изменение выхода.');
      state.ioSnapshot = response.hardware;
      state.ioFresh = hardwareActive();
      state.ioRelayErrors.delete(id);
      state.ioUncertainRelays.delete(id);
      hardwareActionNotice(
        `Команда для ${id} подтверждена: ${target ? 'включить' : 'выключить'}.`,
        'success',
      );
    });
  }

  return {
    hardwareActionNotice,
    hardwareActive,
    renderChannels,
    renderI2c,
    renderHardware,
    renderMemoryMetrics,
    scheduleHardwarePoll,
    pollHardware,
    updateHardwarePolling,
    hardwareCommand,
    setRelay,
  };
}
