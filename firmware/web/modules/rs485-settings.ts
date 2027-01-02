/**
 * @file rs485-settings.ts
 * @brief Bus-wide RS-485 settings, kept with the PLC's Meteo configuration.
 */
import type * as T from './types.ts';
import { serviceError } from './errors.ts';
import { meteoSettings } from './meteo.ts';
import { buttonTargetKinds as controlKinds } from './buttons.ts';
import { createRs485DiagnosticsUI } from './rs485-diagnostics.ts';
import {
  controllerMetrics,
  controllerSources,
  validControllerBinding,
} from './rs485-controller-sources.ts';

const defaults = { baudRate: 9600, parity: 'even', stopBits: 1 };
const parityNames: Record<string, string> = {
  even: 'чётная',
  odd: 'нечётная',
  none: 'без контроля',
};
const maxChannels = 32;
const metrics: Record<string, string> = { temperature: 'Температура', humidity: 'Влажность' };
const isLocal = (item: T.Item) => item && ['dht22', 'onewire', 'ntc10k'].includes(item.sensorType);
const busFields = ({ baudRate, parity, stopBits }: T.Bus) => ({ baudRate, parity, stopBits });
const inRange = (value: number | null, min: number, max: number) =>
  value !== null && Number.isInteger(value) && value >= min && value <= max;
const valid = ({ baudRate, parity, stopBits }: T.Bus) =>
  inRange(baudRate, 1200, 115200) &&
  Object.hasOwn(parityNames, parity) &&
  [1, 2].includes(stopBits);

/** @brief Validate a CPU, local sensor or controller register mapping. */
function validChannelSource(binding: T.ChannelMapping, items: T.Item[]) {
  if (binding.source === 'cpu') return !('meteoId' in binding) && binding.metric === 'temperature';
  if ('source' in binding) return validControllerBinding(binding);

  const item = items.find((item) => item?.id === binding.meteoId);
  return (
    !!item &&
    isLocal(item) &&
    (binding.metric === 'temperature' ||
      (binding.metric === 'humidity' && item.sensorType === 'dht22'))
  );
}

/** @brief Check uniqueness and supported targets of writable channels. */
function validControls(controls: T.ControlMapping[] | undefined) {
  if (controls === undefined) return true;
  if (!Array.isArray(controls) || controls.length > maxChannels) return false;
  const seen = new Set();
  for (const binding of controls) {
    if (
      !binding ||
      typeof binding !== 'object' ||
      Object.keys(binding).length !== 3 ||
      !inRange(binding.channel, 1, maxChannels) ||
      seen.has(binding.channel) ||
      !Object.hasOwn(controlKinds, binding.controller) ||
      typeof binding.itemId !== 'string' ||
      !/^[a-zA-Z0-9_-]{1,32}$/.test(binding.itemId)
    )
      return false;
    seen.add(binding.channel);
  }
  return true;
}

/** @brief Validate the slave address and both register direction maps. */
export function validRs485Server(server: T.Server | undefined, items: T.Item[]) {
  if (
    !server ||
    typeof server.enabled !== 'boolean' ||
    !inRange(server.address, 1, 247) ||
    !Array.isArray(server.channels) ||
    server.channels.length > maxChannels ||
    !validControls(server.controls)
  )
    return false;
  const seen = new Set();
  for (const binding of server.channels) {
    if (!binding || !inRange(binding.channel, 1, maxChannels) || seen.has(binding.channel))
      return false;
    if (!validChannelSource(binding, items)) return false;
    seen.add(binding.channel);
  }
  return true;
}

/** @brief Project the Meteo snapshot onto the shared RS-485 configuration. */
function settingsFromSnapshot(snapshot: T.Snapshot) {
  if (snapshot.ports.rs485 !== true) return null;
  const bus = snapshot.rs485 || defaults;
  const server = snapshot.rs485Server;
  if (!valid(bus) || (server !== undefined && !validRs485Server(server, snapshot.items)))
    throw new Error('Контроллер вернул неверные параметры RS-485.');
  return {
    expectedBootId: snapshot.expectedBootId,
    rs485: busFields(bus),
    ...(server && {
      rs485Server: {
        enabled: server.enabled,
        address: server.address,
        channels: server.channels
          .map(({ channel, source, meteoId, itemId, metric }) => ({
            channel,
            ...(source === 'cpu' ? { source } : source ? { source, itemId } : { meteoId }),
            metric,
          }))
          .sort((a, b) => a.channel - b.channel),
        ...(server.controls?.length && {
          controls: server.controls
            .map(({ channel, controller, itemId }) => ({ channel, controller, itemId }))
            .sort((a, b) => a.channel - b.channel),
        }),
      },
    }),
  };
}

/** @brief Manage serial line parameters, server mappings and diagnostics. */
export function createRs485SettingsUI(context: T.UI) {
  const { byId, state, controllers, api, post, currentSession } = context;
  const model = controllers.find((item) => item.isMeteo)!;
  const field = <E extends HTMLElement = HTMLElement>(id: string) => byId<E>(`rs485-${id}`);
  const diagnostics = createRs485DiagnosticsUI(context);
  let saved: ReturnType<typeof settingsFromSnapshot> = null;
  let baseline: ReturnType<typeof settingsFromSnapshot> = null;
  let sensors: T.Item[] = [];
  let cpuTemperatureSupported = false;
  let diagnosticsSupported = false;
  let controlsSupported = false;
  let controllerObjects: T.Snapshot['rs485Objects'] | null = null;
  let busy = '';
  let nextRowId = 0;

  /** @brief Return the current input register rows in display order. */
  function channelRows() {
    return [...(field('channels').children as HTMLCollectionOf<HTMLElement>)];
  }

  /** @brief Return the current writable control rows in display order. */
  function controlRows() {
    return [...(field('controls').children as HTMLCollectionOf<HTMLElement>)];
  }

  /** @brief Resolve the object catalogue for a register source. */
  function objectsFor(source = '') {
    const objects = controllerObjects?.[source];
    return Array.isArray(objects) ? objects : [];
  }

  /** @brief Populate a register's available sensor or controller objects. */
  function renderChannelOptions(
    row: HTMLElement,
    {
      source = '',
      itemId = '',
      meteoId = '',
      metric = '',
    }: Partial<Omit<T.ChannelMapping, 'channel'>>,
  ) {
    const sensor = row.querySelector<HTMLSelectElement>('[data-rs485-meteo-id]')!;
    const isController = Object.hasOwn(controllerSources, source);
    sensor.parentElement!.querySelector('label')!.textContent = isController ? 'Объект' : 'Датчик';
    sensor.required = !isController;
    if (source === 'cpu') {
      sensor.replaceChildren(new Option('Встроенный датчик', 'cpu'));
    } else if (isController) {
      const objects = objectsFor(source);
      sensor.replaceChildren(
        new Option('Общее состояние', ''),
        ...objects.map(({ id, name }) => new Option(name, id)),
      );
      if (itemId && !objects.some(({ id }) => id === itemId))
        sensor.add(new Option('Объект недоступен', itemId));
      sensor.value = itemId;
    } else {
      sensor.replaceChildren(
        new Option('Выберите датчик', ''),
        ...sensors.map((item) => new Option(item.name, item.id)),
      );
      if (meteoId && !sensors.some((item) => item.id === meteoId))
        sensor.add(new Option('Датчик недоступен', meteoId));
      sensor.value = meteoId;
    }
    setMetricOptions(row, metric, true);
    renderChannelVisual(row);
  }

  /** @brief Filter metric choices by the selected object and its capabilities. */
  function setMetricOptions(row: HTMLElement, metric: string, preserveUnavailable = false) {
    const id = row.querySelector<HTMLSelectElement>('[data-rs485-meteo-id]')!.value;
    const select = row.querySelector<HTMLSelectElement>('[data-rs485-metric]')!;
    const source = row.querySelector<HTMLSelectElement>('[data-rs485-source]')!.value;
    const definitions = controllerMetrics(source, id);
    if (Object.hasOwn(controllerSources, source)) {
      const levelCount = objectsFor(source).find((item) => item.id === id)?.levelCount;
      select.replaceChildren(
        ...Object.entries(definitions)
          .filter(
            ([, definition]) =>
              definition.type !== 'level' || levelCount == null || definition.index < levelCount,
          )
          .map(([value, { label }]) => new Option(label, value)),
      );
    } else {
      select.replaceChildren(new Option(metrics.temperature, 'temperature'));
      if (
        source === 'meteo' &&
        sensors.some((item) => item.id === id && item.sensorType === 'dht22')
      )
        select.add(new Option(metrics.humidity, 'humidity'));
    }
    if (metric && [...select.options].some((option) => option.value === metric)) {
      select.value = metric;
    } else if (metric && preserveUnavailable) {
      const label = definitions[metric]?.label || metrics[metric];
      const option = new Option(label ? `${label} · недоступно` : 'Показание недоступно', metric);
      option.disabled = true;
      select.add(option);
      select.value = metric;
    }
  }

  /** @brief Create one editable input register mapping. */
  function makeChannelRow(mapping: T.ChannelMapping) {
    const row = context.hardwareElement('article', 'socket-card rs485-channel');
    row.dataset.rs485Channel = '';
    const visual = context.createControllerVisual();
    const heading = context.hardwareElement('div', 'socket-card-header');
    const title = context.hardwareElement('span', 'socket-number');
    const remove = context.hardwareElement('button', 'socket-remove', 'Удалить канал');
    remove.type = 'button';
    remove.addEventListener('click', () => {
      const neighbor = row.nextElementSibling || row.previousElementSibling;
      row.remove();
      markDirty();
      (
        neighbor?.querySelector<HTMLElement>('[data-rs485-channel-number]') ||
        field<HTMLButtonElement>('add-channel')
      ).focus();
    });
    heading.append(title, remove);
    row.append(visual, heading);
    const number = context.hardwareElement('input');
    Object.assign(number, { type: 'number', min: 1, max: maxChannels, step: 1, required: true });
    number.value = String(mapping.channel);
    number.dataset.rs485ChannelNumber = '';
    const controller = context.hardwareElement('select');
    controller.dataset.rs485Source = '';
    controller.add(new Option('Метео', 'meteo'));
    if (cpuTemperatureSupported || mapping.source === 'cpu')
      controller.add(new Option('CPU', 'cpu'));
    for (const [source, { label }] of Object.entries(controllerSources)) {
      if (controllerObjects || mapping.source === source) controller.add(new Option(label, source));
    }
    controller.value = mapping.source || 'meteo';
    const sensor = context.hardwareElement('select');
    sensor.required = true;
    sensor.dataset.rs485MeteoId = '';
    const reading = context.hardwareElement('select');
    reading.dataset.rs485Metric = '';
    const rowId = nextRowId++;
    for (const [label, input, name] of [
      ['Канал', number, 'channel'],
      ['Контроллер', controller, 'controller'],
      ['Датчик', sensor, 'sensor'],
      ['Показание', reading, 'metric'],
    ] as const) {
      input.id = `rs485-${name}-${rowId}`;
      const caption = context.hardwareElement('label', '', label);
      caption.htmlFor = input.id;
      const group = context.hardwareElement('div');
      group.append(caption, input);
      row.append(group);
    }
    renderChannelOptions(row, mapping);
    controller.addEventListener('change', () =>
      renderChannelOptions(row, { source: controller.value }),
    );
    sensor.addEventListener('change', () => setMetricOptions(row, reading.value));
    row.addEventListener('input', () => renderChannelVisual(row));
    row.addEventListener('change', () => renderChannelVisual(row));
    return row;
  }

  /** @brief Read the source-specific mapping fields for one input register. */
  function channelDraft(row: HTMLElement): T.ChannelMapping {
    const source = row.querySelector<HTMLSelectElement>('[data-rs485-source]')!.value;
    const itemId = row.querySelector<HTMLSelectElement>('[data-rs485-meteo-id]')!.value;
    return {
      channel: Number(row.querySelector<HTMLInputElement>('[data-rs485-channel-number]')!.value),
      ...(source === 'cpu'
        ? { source }
        : source === 'meteo'
          ? { meteoId: itemId }
          : { source, itemId }),
      metric: row.querySelector<HTMLSelectElement>('[data-rs485-metric]')!.value,
    };
  }

  /** @brief Preview the current register address and mapping validity. */
  function renderChannelVisual(row: HTMLElement) {
    const mapping = channelDraft(row);
    const { channel } = mapping;
    const validChannel = inRange(channel, 1, maxChannels);
    const mapped =
      validChannelSource(mapping, sensors) &&
      (!mapping.itemId || objectsFor(mapping.source).some(({ id }) => id === mapping.itemId)) &&
      !row.querySelector<HTMLSelectElement>('[data-rs485-metric]')!.selectedOptions[0]?.disabled;
    row.querySelector<HTMLElement>('.socket-number')!.textContent = validChannel
      ? `Канал ${channel}`
      : 'Канал';
    context.renderControllerVisual(
      row.querySelector<HTMLButtonElement>('[data-controller-visual]')!,
      {
        icon: 'rs485',
        tone: 'sensor',
        state: validChannel && mapped ? 'on' : 'unknown',
        caption: validChannel ? `Регистр ${channel - 1}` : 'Укажите номер канала',
      },
    );
  }

  /** @brief Collect the writable channel and selected controller item. */
  function controlDraft(row: HTMLElement) {
    return {
      channel: Number(row.querySelector<HTMLInputElement>('[data-rs485-control-channel]')!.value),
      controller: row.querySelector<HTMLSelectElement>('[data-rs485-control-controller]')!.value,
      itemId: row.querySelector<HTMLSelectElement>('[data-rs485-control-item]')!.value,
    };
  }

  /** @brief Populate compatible command destinations for the selected controller. */
  function renderControlTarget(row: HTMLElement, mapping: Omit<T.ControlMapping, 'channel'>) {
    const target = row.querySelector<HTMLSelectElement>('[data-rs485-control-item]')!;
    const objects = objectsFor(mapping.controller);
    const entries: T.OptionEntry[] = objects.map(({ id, name }) => ({ id, label: name }));
    if (mapping.itemId && !objects.some(({ id }) => id === mapping.itemId))
      entries.push({ id: mapping.itemId, label: 'Устройство недоступно', disabled: true });
    context.groupedOptions(
      target,
      entries,
      mapping.itemId,
      mapping.controller ? 'Выберите устройство' : 'Выберите контроллер',
    );
    target.disabled = !entries.length;
  }

  /** @brief Show the selected target and writable register address. */
  function renderControlVisual(row: HTMLElement) {
    const { channel, controller, itemId } = controlDraft(row);
    const target = objectsFor(controller).find(({ id }) => id === itemId);
    row.querySelector<HTMLElement>('.socket-number')!.textContent = inRange(channel, 1, maxChannels)
      ? `Канал управления ${channel}`
      : 'Канал управления';
    context.renderControllerVisual(
      row.querySelector<HTMLButtonElement>('[data-controller-visual]')!,
      {
        icon: 'rs485',
        tone: 'sensor',
        state: target ? 'on' : 'unknown',
        caption: target ? `${controlKinds[controller]} · ${target.name}` : 'Устройство не выбрано',
      },
    );
  }

  /** @brief Create one editable command mapping. */
  function makeControlRow(mapping: T.ControlMapping) {
    const row = context.hardwareElement('article', 'socket-card rs485-channel');
    row.dataset.rs485Control = '';
    const visual = context.createControllerVisual();
    const heading = context.hardwareElement('div', 'socket-card-header');
    const title = context.hardwareElement('span', 'socket-number');
    const remove = context.hardwareElement('button', 'socket-remove', 'Удалить канал управления');
    remove.type = 'button';
    remove.addEventListener('click', () => {
      const neighbor = row.nextElementSibling || row.previousElementSibling;
      row.remove();
      markDirty();
      (
        neighbor?.querySelector<HTMLElement>('[data-rs485-control-channel]') ||
        field<HTMLButtonElement>('add-control')
      ).focus();
    });
    heading.append(title, remove);
    row.append(visual, heading);
    const number = context.hardwareElement('input');
    Object.assign(number, { type: 'number', min: 1, max: maxChannels, step: 1, required: true });
    number.value = String(mapping.channel);
    number.dataset.rs485ControlChannel = '';
    const controller = context.hardwareElement('select');
    controller.dataset.rs485ControlController = '';
    controller.replaceChildren(
      new Option('Выберите контроллер', ''),
      ...Object.entries(controlKinds).map(([id, label]) => new Option(label, id)),
    );
    controller.value = mapping.controller;
    const target = context.hardwareElement('select');
    target.dataset.rs485ControlItem = '';
    const rowId = nextRowId++;
    for (const [label, input, name] of [
      ['Канал', number, 'channel'],
      ['Контроллер', controller, 'controller'],
      ['Устройство', target, 'item'],
    ] as const) {
      input.id = `rs485-control-${name}-${rowId}`;
      const caption = context.hardwareElement('label', '', label);
      caption.htmlFor = input.id;
      const group = context.hardwareElement('div');
      group.append(caption, input);
      row.append(group);
    }
    renderControlTarget(row, mapping);
    renderControlVisual(row);
    controller.addEventListener('change', () => {
      renderControlTarget(row, { controller: controller.value, itemId: '' });
      renderControlVisual(row);
    });
    target.addEventListener('change', () => renderControlVisual(row));
    number.addEventListener('input', () => renderControlVisual(row));
    return row;
  }

  /** @brief Collect the server address and both channel lists. */
  function serverDraft() {
    const controls = controlRows()
      .map(controlDraft)
      .sort((a, b) => a.channel - b.channel);
    return {
      enabled: field<HTMLSelectElement>('mode').value === 'server',
      address: Number(field<HTMLInputElement>('address').value),
      channels: channelRows()
        .map(channelDraft)
        .sort((a, b) => a.channel - b.channel),
      ...(controls.length && { controls }),
    };
  }

  /** @brief Refresh serial line state and supported server controls. */
  function renderRs485Settings() {
    byId<HTMLButtonElement>('network-open-rs485').hidden = !saved;
    field<HTMLFieldSetElement>('fields').disabled = !saved || Boolean(busy);
    field<HTMLButtonElement>('save').disabled =
      !saved || Boolean(busy) || !state.dirty.has('rs485');
    field<HTMLButtonElement>('save').textContent =
      busy === 'save' ? 'Сохранение…' : 'Сохранить RS-485';
    field<HTMLButtonElement>('save').setAttribute('aria-busy', String(busy === 'save'));
    const hasServer = Boolean(baseline?.rs485Server);
    const serverMode = hasServer && field<HTMLSelectElement>('mode').value === 'server';
    field('role').hidden = !hasServer;
    field<HTMLFieldSetElement>('server').hidden = !serverMode;
    field<HTMLFieldSetElement>('server').disabled = !serverMode;
    field<HTMLFieldSetElement>('channels-section').hidden = !serverMode;
    field<HTMLFieldSetElement>('channels-section').disabled =
      !serverMode || !saved || Boolean(busy);
    field<HTMLFieldSetElement>('controls-section').hidden = !serverMode || !controlsSupported;
    field<HTMLFieldSetElement>('controls-section').disabled =
      !serverMode || !controlsSupported || !saved || Boolean(busy);
    field('no-sources').hidden = sensors.length > 0;
    const rows = channelRows();
    field('empty').hidden = rows.length > 0;
    field<HTMLButtonElement>('add-channel').disabled = rows.length >= maxChannels;
    const controls = controlRows();
    field('controls-empty').hidden = controls.length > 0;
    field<HTMLButtonElement>('add-control').disabled = controls.length >= maxChannels;
    if (saved) {
      const { baudRate, parity, stopBits } = saved.rs485;
      const mode = saved.rs485Server ? `${saved.rs485Server.enabled ? 'SERVER' : 'CLIENT'} · ` : '';
      byId('network-rs485-details').textContent =
        `${mode}${baudRate} бод · ${parityNames[parity]} · ${stopBits} ${stopBits === 1 ? 'стоп-бит' : 'стоп-бита'}`;
    }
  }

  /** @brief Report operation feedback in the RS-485 settings panel. */
  function rs485Message(message: string, kind = '') {
    const notice = field('notice');
    notice.textContent = message;
    notice.className = `notice ${kind}`.trim();
    notice.hidden = !message;
  }

  /** @brief Apply a validated bus configuration and establish the edit baseline. */
  function acceptSettings(snapshot: T.Snapshot, replaceDraft: boolean) {
    context.validateControllerSnapshot(snapshot, model);
    saved = settingsFromSnapshot(snapshot);
    sensors = snapshot.items.filter(isLocal);
    cpuTemperatureSupported = snapshot.ports.rs485CpuTemperature === true;
    diagnosticsSupported = snapshot.ports.rs485Diagnostics === true;
    controlsSupported = snapshot.ports.rs485Control === true;
    controllerObjects =
      snapshot.ports.rs485ControllerSources === true ? snapshot.rs485Objects || {} : null;
    if (saved && (replaceDraft || !state.dirty.has('rs485'))) {
      baseline = saved;
      field<HTMLInputElement>('baud-rate').value = String(saved.rs485.baudRate);
      field<HTMLSelectElement>('parity').value = saved.rs485.parity;
      field<HTMLSelectElement>('stop-bits').value = String(saved.rs485.stopBits);
      const server = saved.rs485Server;
      field<HTMLSelectElement>('mode').value = server?.enabled ? 'server' : 'client';
      field<HTMLInputElement>('address').value = String(server?.address ?? 1);
      field('channels').replaceChildren(...(server?.channels || []).map(makeChannelRow));
      field('controls').replaceChildren(...(server?.controls || []).map(makeControlRow));
      context.dirty('rs485', false);
    } else {
      for (const row of channelRows()) renderChannelOptions(row, channelDraft(row));
      for (const row of controlRows()) {
        renderControlTarget(row, controlDraft(row));
        renderControlVisual(row);
      }
    }
  }

  /** @brief Release the previous session's bus settings and diagnostics. */
  function resetRs485Settings() {
    saved = null;
    baseline = null;
    sensors = [];
    cpuTemperatureSupported = false;
    diagnosticsSupported = false;
    controlsSupported = false;
    diagnostics.reset();
    controllerObjects = null;
    field('channels').replaceChildren();
    field('controls').replaceChildren();
    busy = '';
    rs485Message('');
    renderRs485Settings();
  }

  /** @brief Request current line parameters and available channel targets. */
  async function loadRs485Settings(replaceDraft = false) {
    if (!state.authenticated || busy) return;
    const session = state.sessionVersion;
    busy = 'load';
    renderRs485Settings();
    try {
      const snapshot = await api('/controllers/meteo');
      if (!currentSession(session)) return;
      acceptSettings(snapshot, replaceDraft);
      if (replaceDraft) rs485Message('Сохранённые параметры RS-485 загружены.', 'success');
    } catch (cause) {
      const error = serviceError(cause);
      if (currentSession(session) && state.networkView === 'rs485')
        rs485Message(error.message, 'error');
    } finally {
      if (currentSession(session)) {
        busy = '';
        renderRs485Settings();
        diagnostics.sync(diagnosticsSupported);
      }
    }
  }

  /** @brief Validate and submit bus parameters with their saved revision. */
  async function saveRs485Settings(event: Event) {
    event.preventDefault();
    if (!state.authenticated || !saved || busy || !state.dirty.has('rs485')) return;
    const rs485 = {
      baudRate: Number(field<HTMLInputElement>('baud-rate').value),
      parity: field<HTMLSelectElement>('parity').value,
      stopBits: Number(field<HTMLSelectElement>('stop-bits').value),
    };
    if (!valid(rs485)) {
      rs485Message('Проверьте скорость, чётность и количество стоп-битов.', 'error');
      return;
    }
    const draft = baseline?.rs485Server ? serverDraft() : undefined;
    if (
      draft?.enabled &&
      draft.channels.some(({ source, meteoId }) => source === undefined && !meteoId)
    ) {
      rs485Message(
        'Выберите датчик для каждого добавленного канала. Локальные датчики настраиваются в «Метео».',
        'error',
      );
      return;
    }
    if (draft?.enabled && !validRs485Server(draft, sensors)) {
      rs485Message(
        validControls(draft.controls)
          ? 'Проверьте адрес, номера каналов и назначенные датчики.'
          : 'Проверьте номера каналов управления и назначьте устройство для каждого канала.',
        'error',
      );
      return;
    }
    const session = state.sessionVersion;
    busy = 'save';
    rs485Message('');
    renderRs485Settings();
    try {
      // The current saved channels and the bus share one optimistic revision.
      const snapshot = await api('/controllers/meteo');
      if (!currentSession(session)) return;
      context.validateControllerSnapshot(snapshot, model);
      const current = settingsFromSnapshot(snapshot);
      if (!current) throw new Error('RS-485 недоступен на этой плате.');
      if (JSON.stringify(current) !== JSON.stringify(baseline))
        throw new Error(
          'Настройки RS-485 изменились. Загрузите сохранённые параметры и повторите.',
        );
      const validServerDraft = !draft || validRs485Server(draft, snapshot.items);
      if (draft?.enabled && !validServerDraft)
        throw new Error('Выбранный датчик изменился. Загрузите сохранённые параметры и повторите.');
      // Leaving SERVER must work even with a partially edited channel or address.
      const keepSavedServer = draft?.enabled === false && !validServerDraft;
      const rs485Server = keepSavedServer ? { ...current.rs485Server, enabled: false } : draft;
      const serverChanged = JSON.stringify(rs485Server) !== JSON.stringify(current.rs485Server);
      const response = await post('/controllers/meteo', {
        expectedBootId: snapshot.expectedBootId,
        baseRevision: snapshot.revision,
        enabled: snapshot.enabled,
        items: meteoSettings(snapshot.items),
        rs485,
        ...(serverChanged && { rs485Server }),
      });
      if (!currentSession(session)) return;
      if (response.ok !== true || !response.rs485 || (rs485Server && !response.rs485Server))
        throw new Error('Контроллер не подтвердил сохранение параметров RS-485.');
      acceptSettings(response, true);
      context.acceptControllerSnapshot(model, response);
      rs485Message(
        keepSavedServer
          ? 'Режим CLIENT сохранён. Для SERVER оставлены ранее сохранённые настройки.'
          : 'Параметры RS-485 сохранены.',
        'success',
      );
    } catch (cause) {
      const error = serviceError(cause);
      if (currentSession(session)) rs485Message(error.message, 'error');
    } finally {
      if (currentSession(session)) {
        busy = '';
        renderRs485Settings();
        diagnostics.sync(diagnosticsSupported);
      }
    }
  }

  /** @brief Record a bus edit and update dependent controls. */
  function markDirty() {
    context.dirty('rs485');
    rs485Message('');
    renderRs485Settings();
  }

  /** @brief Attach bus editor controls and initialize diagnostics. */
  function bindRs485Settings() {
    diagnostics.bind();
    const form = field<HTMLFormElement>('form');
    form.addEventListener('submit', saveRs485Settings);
    form.addEventListener('input', markDirty);
    field<HTMLButtonElement>('add-channel').addEventListener('click', () => {
      const used = new Set(serverDraft().channels.map((item) => item.channel));
      const channel = Array.from({ length: maxChannels }, (_, i) => i + 1).find(
        (i) => !used.has(i),
      );
      if (channel === undefined || channelRows().length >= maxChannels) return;
      const row = makeChannelRow({ channel, meteoId: '', metric: 'temperature' });
      field('channels').append(row);
      markDirty();
      row.querySelector<HTMLSelectElement>('[data-rs485-meteo-id]')!.focus();
    });
    field<HTMLButtonElement>('add-control').addEventListener('click', () => {
      const used = new Set(controlRows().map((row) => controlDraft(row).channel));
      const channel = Array.from({ length: maxChannels }, (_, i) => i + 1).find(
        (i) => !used.has(i),
      );
      if (channel === undefined || controlRows().length >= maxChannels) return;
      const row = makeControlRow({ channel, controller: '', itemId: '' });
      field('controls').append(row);
      markDirty();
      row.querySelector<HTMLSelectElement>('[data-rs485-control-controller]')!.focus();
    });
  }

  return { resetRs485Settings, loadRs485Settings, bindRs485Settings };
}
