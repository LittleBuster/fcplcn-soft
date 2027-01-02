/**
 * @file settings.ts
 * @brief Device, network and account forms, navigation and status.
 */
import type * as T from './types.ts';
import { serviceError } from './errors.ts';
/** @brief Manage device settings, network forms and live status polling. */
export function createSettingsUI(context: T.UI) {
  const { productName, state } = context;
  const api = context.api;
  const byId = context.byId;
  const checked = context.checked;
  const currentSession = context.currentSession;
  const errorMessage = context.errorMessage;
  const fieldError = context.fieldError;
  const notice = context.notice;
  const onOff = context.onOff;
  const post = context.post;
  const text = context.text;
  const value = context.value;

  const displayFields = [
    { key: 'roomSensorId', elementId: 'display-room-sensor' },
    { key: 'floorSensorId', elementId: 'display-floor-sensor' },
  ] as const;
  let displaySensors: T.Item[] | null = null;
  let displaySensorsLoading = false;
  const displayBoardId = () =>
    state.hardwareStatus?.displayUi === 'meteo-dashboard' ? state.hardwareStatus.boardId : '';
  const savedDisplay = () => state.config?.display?.[displayBoardId()] || {};
  const hasHumidity = (sensor: T.Item) =>
    sensor.sensorType === 'dht22' || sensor.modbus?.humidityRegister != null;

  let configStorage: T.ConfigStorage | null = null;
  let configStorageRequest: { saving: boolean; target?: string; session: number } | null = null;
  let configStorageSupported = true;
  const storageMedia = { sd: 'microSD', nvs: 'NVS' };

  /** @brief Render only acknowledged save policy and distinguish boot source from destination. */
  function renderConfigStorage() {
    const select = byId<HTMLSelectElement>('config-storage-target');
    const sdAvailable = configStorage?.sdAvailable === true;
    text('config-storage-source', configStorage && storageMedia[configStorage.source]);
    text(
      'config-storage-effective',
      configStorage?.effectiveTarget === 'sd' && !sdAvailable
        ? 'microSD недоступна'
        : configStorage && storageMedia[configStorage.effectiveTarget],
    );
    select.value = configStorageRequest?.target || configStorage?.target || 'auto';
    select.querySelector<HTMLOptionElement>('option[value="sd"]')!.disabled = !sdAvailable;
    select.disabled = !configStorage || configStorageRequest?.saving === true;
    byId<HTMLButtonElement>('config-storage-save').disabled =
      select.disabled || (configStorage?.effectiveTarget === 'sd' && !sdAvailable);
  }

  /** @brief Fetch or set save policy without applying stale replies from polling or a prior login. */
  async function loadConfigStorage(target?: string | undefined, saveCurrent = false) {
    const saving = target !== undefined;
    if (!state.authenticated || !configStorageSupported) return;
    if (!saving && configStorageRequest) return;
    const request = { session: state.sessionVersion, saving, target };
    configStorageRequest = request;
    const current = () => configStorageRequest === request && currentSession(request.session);
    const note = byId('config-storage-note');
    if (saving) {
      note.hidden = true;
      renderConfigStorage();
    }
    try {
      const result = saving
        ? await post('/config-storage', {
            target,
            ...(saveCurrent && { saveCurrent: true }),
            expectedBootId: state.config?.expectedBootId,
          })
        : await api('/config-storage');
      if (!current()) return;
      if (
        !['auto', 'sd', 'nvs'].includes(result?.target) ||
        !Object.hasOwn(storageMedia, result.effectiveTarget) ||
        !Object.hasOwn(storageMedia, result.source) ||
        typeof result.sdAvailable !== 'boolean'
      )
        throw new Error('Контроллер не вернул статус хранилища.');
      configStorage = result;
      byId('config-storage-panel').hidden = false;
      fieldError('config-storage-error', '', '');
      if (saveCurrent) {
        note.textContent =
          result.effectiveTarget === 'sd'
            ? 'Текущие настройки сохранены в /startup-config.json на microSD.'
            : 'Текущие настройки сохранены в NVS.';
        note.hidden = false;
      }
    } catch (cause) {
      const error = serviceError(cause);
      if (!current()) return;
      configStorageSupported = error.status !== 404;
      byId('config-storage-panel').hidden = !configStorageSupported;
      fieldError('config-storage-error', error.message, 'Хранилище');
    } finally {
      if (current()) {
        configStorageRequest = null;
        renderConfigStorage();
      }
    }
  }

  /** @brief Discard storage policy information from the previous session. */
  function resetConfigStorage() {
    configStorage = null;
    configStorageRequest = null;
    configStorageSupported = true;
    byId('config-storage-panel').hidden = true;
    byId('config-storage-note').hidden = true;
    fieldError('config-storage-error', '', '');
    renderConfigStorage();
  }

  /** @brief Track per-form edit versions and refresh unsaved-change markers. */
  function dirty(tab: string, isDirty = true) {
    if (isDirty) state.formEdits.set(tab, (state.formEdits.get(tab) || 0) + 1);
    if (isDirty) state.dirty.add(tab);
    else state.dirty.delete(tab);
    for (const element of document.querySelectorAll<HTMLFormElement>('[data-dirty]')) {
      const key = element.dataset.dirty;
      const isMarked =
        key === 'network'
          ? state.dirty.has('wifi') || state.dirty.has('ethernet') || state.dirty.has('rs485')
          : key === 'system'
            ? state.dirty.has('system') || state.dirty.has('hardware') || state.dirty.has('display')
            : key === 'controllers'
              ? state.dirty.has('controllers') ||
                state.dirty.has('lights') ||
                state.dirty.has('meteo') ||
                state.dirty.has('thermostats') ||
                state.dirty.has('heating') ||
                state.dirty.has('tanks') ||
                state.dirty.has('irrigation') ||
                state.dirty.has('buttons') ||
                state.dirty.has('leaks') ||
                state.dirty.has('power') ||
                state.dirty.has('security')
              : !!key && state.dirty.has(key);
      element.hidden = !isMarked;
    }
    document.querySelectorAll<HTMLElement>(`[data-save-state="${tab}"]`).forEach((el) => {
      el.textContent = isDirty ? 'Есть несохранённые изменения' : '';
    });
  }

  /** @brief Reconcile board selector availability with outstanding requests. */
  function updateHardwareControls() {
    const locked = state.hardwareStatus?.profileLocked === true;
    const editable = state.hardwareStatus && !locked;
    const available =
      state.profilesLoaded &&
      state.profiles.some((profile) => profile.boardId === value('hardware-board-id'));
    byId<HTMLSelectElement>('hardware-board-id').disabled =
      !editable || !state.profilesLoaded || state.profilesLoading || state.hardwareSaving;
    byId<HTMLButtonElement>('hardware-save').disabled =
      !editable || !available || state.profilesLoading || state.hardwareSaving;
    byId<HTMLButtonElement>('hardware-reload').disabled =
      state.profilesLoading || state.hardwareSaving;
    byId('hardware-change-hint').hidden = locked;
    byId('hardware-profile-locked').hidden = !locked;
    const error = byId('hardware-profiles-error');
    error.hidden = locked || !error.textContent;
    byId<HTMLButtonElement>('hardware-reload').hidden = error.hidden;
  }

  /** @brief Report an unavailable or invalid hardware profile list. */
  function hardwareProfilesError(message: string) {
    byId('hardware-profiles-error').textContent = message;
    updateHardwareControls();
  }

  /** @brief Populate selectable board profiles and keep the configured profile visible. */
  function fillHardwareOptions(preserveSelection = false) {
    const select = byId<HTMLSelectElement>('hardware-board-id');
    const hardware = state.hardwareStatus;
    const selected =
      preserveSelection && state.dirty.has('hardware')
        ? select.value
        : state.config?.hardware?.boardId;
    select.replaceChildren();
    if (hardware?.profileLocked) {
      select.add(new Option(hardware.boardName || hardware.boardId, hardware.boardId));
    } else if (state.profilesLoaded) {
      for (const profile of state.profiles)
        select.add(new Option(profile.boardName, profile.boardId));
      select.value = selected || '';
    } else {
      select.add(new Option(state.profilesLoading ? 'Загрузка моделей…' : 'Модели недоступны', ''));
    }
    updateHardwareControls();
  }

  /** @brief Show a pending board change until the PLC restarts. */
  function fillHardwarePending() {
    const hardware = state.hardwareStatus;
    const pending = !hardware?.profileLocked && hardware?.rebootRequired;
    const element = byId('hardware-reboot-notice');
    element.hidden = !pending;
    element.textContent = pending
      ? `Сохранён профиль ${hardware.configuredBoardId || state.config?.hardware?.boardId || '—'}. Для его применения требуется перезагрузка.`
      : '';
    byId<HTMLFormElement>('display-form').hidden = !displayBoardId();
  }

  /** @brief Toggle Ethernet fields according to board support and DHCP mode. */
  function updateEthernetControls() {
    const available = state.hardwareStatus && state.hardwareStatus.capabilities?.ethernet !== false;
    byId<HTMLButtonElement>('network-open-ethernet').disabled = !available;
    byId<HTMLInputElement>('ethernet-enabled').disabled = !available;
    byId<HTMLInputElement>('ethernet-dhcp').disabled = !available || !checked('ethernet-enabled');
    byId<HTMLFieldSetElement>('ethernet-static-fields').disabled =
      !available || !checked('ethernet-enabled') || checked('ethernet-dhcp');
  }

  /** @brief Keep both selections distinct without removing either current selection. */
  function updateDisplayControls() {
    for (const [index, field] of displayFields.entries()) {
      const select = byId<HTMLSelectElement>(field.elementId);
      const other = value(displayFields[1 - index].elementId);
      for (const option of select.options)
        option.disabled = option.value !== '' && option.value === other;
    }
  }

  /** @brief Derive options from saved Meteo bindings and keep unavailable saved IDs visible. */
  function fillDisplayOptions(display?: T.Display) {
    const sensors = displaySensors || [];
    for (const { key, elementId } of displayFields) {
      const select = byId<HTMLSelectElement>(elementId);
      const selected = display ? display[key] || '' : select.value;
      select.replaceChildren(new Option('Не выбран', ''));
      for (const sensor of sensors) {
        const label = sensor.name || sensor.id;
        const showsHumidity = key === 'roomSensorId' && hasHumidity(sensor);
        select.add(new Option(showsHumidity ? `${label} · Темп. и влажность` : label, sensor.id));
      }
      if (selected && !sensors.some((sensor) => sensor.id === selected)) {
        const label = displaySensors ? `Недоступен: ${selected}` : `Назначен: ${selected}`;
        select.add(new Option(label, selected));
      }
      select.value = selected;
    }
    updateDisplayControls();
  }

  /** @brief Refresh saved Meteo bindings without overwriting an unsaved slot assignment. */
  async function loadDisplaySensors() {
    const boardId = displayBoardId();
    if (!state.authenticated || !boardId || displaySensorsLoading) return;
    const sessionVersion = state.sessionVersion;
    const sameDisplay = () => currentSession(sessionVersion) && displayBoardId() === boardId;
    const note = byId('display-sensor-note');
    let message = '';
    displaySensorsLoading = true;
    note.textContent = 'Загрузка датчиков…';
    note.hidden = false;
    try {
      const meteo = await api('/controllers/meteo');
      if (!sameDisplay()) return;
      if (!Array.isArray(meteo?.items)) throw new Error('Список датчиков не получен.');
      displaySensors = meteo.items.filter((item) => item && typeof item.id === 'string' && item.id);
      if (!displaySensors.length) message = 'Добавьте датчики в разделе «Метео».';
      else if (meteo.enabled === false)
        message = 'Включите «Метео», чтобы экран получал показания.';
    } catch (cause) {
      const error = serviceError(cause);
      if (sameDisplay()) {
        displaySensors = null;
        message = `Не удалось загрузить датчики: ${error.message}`;
      }
    } finally {
      if (sameDisplay()) {
        displaySensorsLoading = false;
        fillDisplayOptions();
        note.textContent = message;
        note.hidden = !message;
      }
    }
  }

  /** @brief Build the independent screen settings patch and validate new selections. */
  function buildDisplay() {
    const boardId = displayBoardId();
    if (!boardId) throw new Error('У активного профиля нет настраиваемого экрана.');
    const saved = savedDisplay();
    const display: T.Display = {};
    for (const { key, elementId } of displayFields) {
      const id = value(elementId);
      if (id && saved[key] !== id && !displaySensors?.some((sensor) => sensor.id === id))
        throw new Error('Выберите датчик из доступных в списке.');
      display[key] = id;
    }
    if (display.roomSensorId && display.roomSensorId === display.floorSensorId)
      throw new Error('Выберите разные датчики для двух карточек.');
    return { display: { [boardId]: display } };
  }

  /** @brief Request board profiles for the active session. */
  async function loadBoardProfiles() {
    const sessionVersion = state.sessionVersion;
    state.profilesLoading = true;
    hardwareProfilesError('');
    fillHardwareOptions(true);
    try {
      const profiles = await api('/board-profiles');
      if (!state.authenticated || sessionVersion !== state.sessionVersion) return;
      if (
        !Array.isArray(profiles) ||
        !profiles.length ||
        !profiles.every(
          (profile) =>
            typeof profile.boardId === 'string' &&
            profile.boardId &&
            typeof profile.boardName === 'string' &&
            profile.boardName,
        )
      ) {
        throw new Error('Список моделей отсутствует или имеет неверный формат.');
      }
      state.profiles = profiles;
      state.profilesLoaded = true;
      fillHardwareOptions(true);
    } catch (cause) {
      const error = serviceError(cause);
      if (state.authenticated && sessionVersion === state.sessionVersion) {
        state.profilesLoaded = false;
        hardwareProfilesError(`Не удалось загрузить модели плат: ${error.message}`);
        fillHardwareOptions(true);
      }
    } finally {
      if (sessionVersion === state.sessionVersion) {
        state.profilesLoading = false;
        if (!state.profilesLoaded) fillHardwareOptions(true);
        else updateHardwareControls();
        context.renderBackupPreview();
      }
    }
  }

  /** @brief Refresh enabled states after a settings or connectivity change. */
  function updateControls() {
    byId<HTMLInputElement>('ap-enabled').disabled = !checked('wifi-enabled');
    byId<HTMLInputElement>('sta-enabled').disabled = !checked('wifi-enabled');
    byId<HTMLFieldSetElement>('ap-fields').disabled =
      !checked('wifi-enabled') || !checked('ap-enabled');
    byId<HTMLFieldSetElement>('sta-fields').disabled =
      !checked('wifi-enabled') || !checked('sta-enabled');
    byId<HTMLInputElement>('ap-password').disabled = checked('ap-open');
    byId<HTMLInputElement>('sta-password').disabled = checked('sta-open');
    updateEthernetControls();
    byId<HTMLFieldSetElement>('ntp-fields').disabled = !checked('time-ntp-enabled');
    byId<HTMLInputElement>('linux-password').disabled = checked('linux-clear-password');
    byId<HTMLFieldSetElement>('new-password-fields').disabled = !checked('user-change-password');
    updateHardwareControls();
    updateDisplayControls();
  }

  /** @brief Write a form value with a fallback for missing settings. */
  function setValue(id: string, v: unknown, fallback: string | number = '') {
    byId<HTMLInputElement>(id).value = String(v ?? fallback);
  }

  /** @brief Reflect a boolean setting in a checkbox. */
  function setChecked(id: string, v: unknown) {
    byId<HTMLInputElement>(id).checked = Boolean(v);
  }

  /** @brief Refresh only explicitly saved/reloaded forms, preserving drafts in every other form. */
  function fillConfig(
    config: T.Config,
    tabs = ['wifi', 'ethernet', 'hub', 'system', 'hardware', 'display', 'users'],
  ) {
    state.config = config;
    if (tabs.includes('wifi')) {
      const wifi = config.wifi || {};
      const ap = wifi.ap || {};
      const sta = wifi.sta || {};
      setChecked('wifi-enabled', wifi.enabled);
      setChecked('ap-enabled', ap.enabled);
      setValue('ap-ssid', ap.ssid);
      setValue('ap-channel', ap.channel, 1);
      setValue('ap-ip', ap.ip, '192.168.4.1');
      setValue('ap-netmask', ap.netmask, '255.255.255.0');
      setValue('ap-password', '');
      setChecked('ap-open', !ap.passwordSet);
      text(
        'ap-password-state',
        ap.passwordSet ? 'Пароль точки доступа задан.' : 'Точка доступа работает без пароля.',
      );
      setChecked('sta-enabled', sta.enabled);
      setValue('sta-ssid', sta.ssid);
      setValue('sta-password', '');
      setChecked('sta-open', !sta.passwordSet);
      text(
        'sta-password-state',
        sta.passwordSet ? 'Пароль подключения сохранён.' : 'Пароль подключения не задан.',
      );
      dirty('wifi', false);
    }
    if (tabs.includes('ethernet')) {
      const ethernet = config.ethernet || {};
      setChecked('ethernet-enabled', ethernet.enabled);
      setChecked('ethernet-dhcp', ethernet.dhcp);
      for (const field of ['ip', 'netmask', 'gateway', 'dns'] as const)
        setValue(`ethernet-${field}`, ethernet[field]);
      dirty('ethernet', false);
    }
    if (tabs.includes('hub')) {
      const linux = config.linux || {};
      setValue('linux-host', linux.host);
      setValue('linux-port', linux.port, 1883);
      setValue('linux-username', linux.username);
      setValue('linux-password', '');
      setChecked('linux-clear-password', false);
      text(
        'linux-password-state',
        linux.passwordSet ? 'Пароль MQTT сохранён.' : 'Пароль MQTT не задан.',
      );
      dirty('hub', false);
    }
    if (tabs.includes('system')) {
      const time = config.time || {};
      setValue('device-name', config.device?.name, productName);
      setValue('time-timezone', time.timezone, 'UTC-7');
      setChecked('time-ntp-enabled', time.ntpEnabled);
      setValue('time-ntp-server', time.ntpServer);
      dirty('system', false);
    }
    if (tabs.includes('users')) {
      setValue('user-username', config.user && config.user.username, 'admin');
      setValue('user-current-password', '');
      setValue('user-new-password', '');
      setValue('user-confirm-password', '');
      setChecked('user-change-password', false);
      dirty('users', false);
    }
    if (tabs.includes('hardware')) {
      fillHardwareOptions();
      dirty('hardware', false);
    }
    if (tabs.includes('display')) {
      fillDisplayOptions(savedDisplay());
      dirty('display', false);
    }
    text('footer-revision', `Конфигурация: ${config.revision ?? '—'}`);
    context.renderBackupPreview();
    updateControls();
  }

  /** @brief Convert elapsed seconds into a compact uptime label. */
  function formatUptime(seconds: number) {
    const n = Math.max(0, Math.floor(Number(seconds) || 0));
    const days = Math.floor(n / 86400);
    const hours = Math.floor((n % 86400) / 3600);
    const minutes = Math.floor((n % 3600) / 60);
    return `${days ? `${days} д ` : ''}${hours} ч ${minutes} мин`;
  }

  /** @brief Update the network status text and tone. */
  function networkBadge(id: string, label: string, kind: string) {
    const element = byId(id);
    element.textContent = label;
    element.className = `badge state-${kind}`;
  }

  /** @brief Check for an enabled access point with an assigned address. */
  function wifiAccessPointActive(ap: Partial<T.AccessPoint>) {
    return ap.enabled === true && Boolean(ap.ip) && ap.ip !== '0.0.0.0';
  }

  /** @brief Render connection summaries for the supported network interfaces. */
  function fillNetworkSummary(wifi: T.Wifi, ethernet: T.Ethernet, ethernetAvailable: boolean) {
    const ap = wifi.ap || {};
    const sta = wifi.sta || {};
    if (typeof wifi.enabled !== 'boolean') {
      networkBadge('network-wifi-status', 'Нет данных', 'unknown');
      text('network-wifi-summary', 'Точка доступа и подключение к роутеру');
      text('network-wifi-details', 'Состояние WiFi недоступно');
    } else {
      const error = wifi.enabled ? errorMessage(sta.error) : '';
      const apActive = wifiAccessPointActive(ap);
      networkBadge(
        'network-wifi-status',
        !wifi.enabled
          ? 'Выключен'
          : error
            ? 'Ошибка STA'
            : apActive || sta.connected
              ? 'Работает'
              : 'Нет подключения',
        !wifi.enabled ? 'off' : error ? 'error' : apActive || sta.connected ? 'on' : 'unknown',
      );
      const connections = [];
      if (wifi.enabled && ap.enabled) connections.push(`AP: ${ap.ssid || '—'}`);
      if (wifi.enabled && sta.enabled) connections.push(`STA: ${sta.ssid || '—'}`);
      text(
        'network-wifi-summary',
        connections.join(' · ') ||
          (wifi.enabled ? 'Нет активных подключений' : 'Радиомодуль выключен'),
      );
      const addresses = [];
      if (wifi.enabled && apActive) addresses.push(`AP ${ap.ip}`);
      if (wifi.enabled && sta.connected && sta.ip) addresses.push(`STA ${sta.ip}`);
      text(
        'network-wifi-details',
        error ||
          addresses.join(' · ') ||
          (wifi.enabled ? 'IP-адрес пока не получен' : 'Включается в настройках WiFi'),
      );
    }
    if (!ethernetAvailable) {
      networkBadge('network-ethernet-status', 'Недоступен', 'off');
      text('network-ethernet-summary', 'На этой плате нет Ethernet');
      byId('network-ethernet-details').textContent = '';
    } else if (typeof ethernet.enabled !== 'boolean') {
      networkBadge('network-ethernet-status', 'Нет данных', 'unknown');
      text('network-ethernet-summary', 'Проводное подключение W5500');
      text('network-ethernet-details', 'Состояние Ethernet недоступно');
    } else {
      const error = ethernet.enabled ? errorMessage(ethernet.error) : '';
      networkBadge(
        'network-ethernet-status',
        !ethernet.enabled
          ? 'Выключен'
          : error
            ? 'Ошибка'
            : ethernet.linkUp
              ? 'Подключён'
              : 'Нет соединения',
        !ethernet.enabled ? 'off' : error ? 'error' : ethernet.linkUp ? 'on' : 'unknown',
      );
      text(
        'network-ethernet-summary',
        !ethernet.enabled
          ? 'Проводной интерфейс выключен'
          : ethernet.dhcp
            ? 'Автоматический адрес · DHCP'
            : 'Статический IP-адрес',
      );
      text(
        'network-ethernet-details',
        error ||
          (!ethernet.enabled
            ? 'Включается в настройках Ethernet'
            : ethernet.linkUp
              ? ethernet.ip || 'IP-адрес пока не получен'
              : 'Кабель не подключён или нет Link'),
      );
    }
  }

  /** @brief Render the MQTT link from the controller's latest status response. */
  function renderHubConnection(linux?: T.Linux) {
    const host = typeof linux?.host === 'string' ? linux.host : undefined;
    let connection = 'unknown';
    let label = 'Статус недоступен';
    if (linux && host !== undefined) {
      if (!host) {
        connection = 'unconfigured';
        label = 'Хаб не настроен';
      } else if (typeof linux.connected === 'boolean') {
        connection = linux.connected ? 'connected' : 'offline';
        label = linux.connected ? 'MQTT подключён' : 'Нет связи по MQTT';
      }
    }

    const hostLabel = host?.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
    const address = hostLabel ? `${hostLabel}:${linux?.port || 1883}` : '';
    const status = byId('status-linux');
    const endpoint = byId('status-linux-address');
    byId('hub-connection-card').dataset.connectionState = connection;
    if (status.textContent !== label) status.textContent = label;
    if (endpoint.textContent !== address) endpoint.textContent = address;
    fieldError('status-linux-error', linux?.error, 'MQTT');
  }

  /** @brief Show access point and station state independently. */
  function renderWifiStatus(wifi: Partial<T.Wifi> = {}) {
    const ap: Partial<T.AccessPoint> = wifi.ap || {};
    const sta: Partial<T.Wifi['sta']> = wifi.sta || {};
    const known = typeof wifi.enabled === 'boolean';
    const apEnabled = wifi.enabled === true && ap.enabled === true;
    const staEnabled = wifi.enabled === true && sta.enabled === true;
    const apActive = apEnabled && wifiAccessPointActive(ap);
    const staActive = staEnabled && sta.connected === true;
    const apState = !known ? 'unknown' : !apEnabled ? 'off' : apActive ? 'on' : 'waiting';
    const staState = !known ? 'unknown' : !staEnabled ? 'off' : staActive ? 'on' : 'waiting';
    const card = byId('wifi-status-card');
    card.dataset.apState = apState;
    card.dataset.staState = staState;

    text('status-wifi-enabled', known ? onOff(wifi.enabled === true) : 'Нет данных');
    text(
      'status-ap-enabled',
      {
        unknown: 'Нет данных',
        off: 'Выключена',
        waiting: 'Ожидает запуска',
        on: 'Работает',
      }[apState],
    );
    text('status-ap-ssid', apEnabled ? ap.ssid : '—');
    text('status-ap-ip', apActive ? ap.ip : '—');
    text('status-ap-clients', apActive ? ap.clients : '—');
    text(
      'status-sta-connected',
      {
        unknown: 'Нет данных',
        off: 'Выключено',
        waiting: 'Нет подключения',
        on: 'Подключено',
      }[staState],
    );
    text('status-sta-ssid', staEnabled ? sta.ssid : '—');
    text('status-sta-ip', staActive && sta.ip !== '0.0.0.0' ? sta.ip : '—');
    text(
      'status-sta-rssi',
      staActive && typeof sta.rssi === 'number' && Number.isFinite(sta.rssi) && sta.rssi > -127
        ? `${sta.rssi} dBm`
        : '—',
    );
    fieldError('status-sta-error', staEnabled ? sta.error : '', 'Подключение STA');
  }

  /** @brief Refresh system observations while retaining unsaved configuration. */
  function fillStatus(status: T.Status) {
    const wifi = status.wifi || {};
    const ethernet = status.ethernet || {};
    const clock = status.time || {};
    const linux = status.linux || {};
    const device = status.device || {};
    const system = status.system || {};
    const hardware = status.hardware || {};
    const ethernetAvailable = hardware.capabilities?.ethernet !== false;
    fillNetworkSummary(wifi, ethernet, ethernetAvailable);
    renderWifiStatus(wifi);
    text('status-ethernet-enabled', onOff(ethernet.enabled));
    text(
      'status-ethernet-link',
      !ethernet.enabled ? 'Интерфейс выключен' : ethernet.linkUp ? 'Подключён' : 'Нет соединения',
    );
    text('status-ethernet-dhcp', ethernet.dhcp ? 'DHCP' : 'Статический адрес');
    for (const field of ['ip', 'netmask', 'gateway', 'dns'] as const)
      text(`status-ethernet-${field}`, ethernet.enabled && ethernet.linkUp ? ethernet[field] : '—');
    text('status-ethernet-mac', ethernet.mac);
    fieldError('status-ethernet-error', ethernet.error, 'Ethernet');
    text('status-board-name', hardware.boardName);
    text('status-board-id', hardware.boardId);
    if (
      !Number.isFinite(status.revision) ||
      !state.config ||
      status.revision >= state.config.revision
    ) {
      const previousDisplayBoard = displayBoardId();
      const previousHardware = state.hardwareStatus;
      state.hardwareStatus = hardware;
      updateEthernetControls();
      if (
        !previousHardware ||
        previousHardware.profileLocked !== hardware.profileLocked ||
        (hardware.profileLocked && previousHardware.boardId !== hardware.boardId)
      )
        fillHardwareOptions(true);
      fillHardwarePending();
      if (previousDisplayBoard !== displayBoardId()) {
        displaySensors = null;
        displaySensorsLoading = false;
        byId('display-sensor-note').hidden = true;
        fillDisplayOptions(savedDisplay());
        dirty('display', false);
        if (state.activeTab === 'system') void loadDisplaySensors();
      }
    }
    text('status-firmware', status.firmwareVersion);
    text('status-uptime', formatUptime(status.uptimeSec));
    text(
      'status-chip-temperature',
      Number.isFinite(system.chipTemperatureC)
        ? `${system.chipTemperatureC.toFixed(1)} °C`
        : 'Недоступна',
    );
    context.renderMemoryMetrics(system.memory);
    text(
      'status-time',
      clock.valid
        ? clock.localTime || `${new Date(clock.unixTime * 1000).toLocaleString('ru-RU')} (браузер)`
        : 'Время не установлено',
    );
    text('status-time-valid', clock.valid ? 'Установлено' : 'Неизвестно');
    text(
      'status-time-source',
      { manual: 'Установлено вручную', ntp: 'NTP', rtc: 'Внешний RTC', unset: 'Не установлен' }[
        clock.source
      ] || clock.source,
    );
    text('status-external-rtc', clock.externalRtcPresent ? 'Подключён' : 'Не используется');
    renderHubConnection(linux);
    text(
      'device-summary',
      [device.name, device.id, device.mac].filter(Boolean).join(' · ') || 'Локальное управление',
    );
  }

  /** @brief Fetch PLC status and schedule the next background update. */
  async function pollStatus() {
    if (!state.authenticated || document.hidden || state.polling) return;
    const sessionVersion = state.sessionVersion;
    state.polling = true;
    try {
      const status = await api('/status');
      if (!currentSession(sessionVersion)) return;
      fillStatus(status);
      if (state.activeTab === 'system') void loadConfigStorage();
      const wasOffline = byId('connection-badge').classList.contains('offline');
      text('connection-badge', 'На связи');
      byId('connection-badge').classList.remove('offline');
      if (wasOffline && state.noticeKey === 'connection')
        notice('Связь с контроллером восстановлена.', 'success', 'connection');
      if (state.networkChangedAt && Date.now() - state.networkChangedAt > 3000) {
        state.networkChangedAt = 0;
        if (state.noticeKey === 'network')
          notice('Сетевые настройки применены. Соединение с контроллером доступно.', 'success');
      }
    } catch (cause) {
      const error = serviceError(cause);
      if (currentSession(sessionVersion)) {
        context.renderMemoryMetrics();
        renderHubConnection();
        renderWifiStatus();
        text('connection-badge', 'Нет связи');
        byId('connection-badge').classList.add('offline');
        for (const name of ['wifi', 'ethernet'] as const) {
          if (name === 'ethernet' && state.hardwareStatus?.capabilities?.ethernet === false)
            continue;
          networkBadge(`network-${name}-status`, 'Нет данных', 'unknown');
          text(`network-${name}-details`, 'Нет связи с контроллером');
        }
        if (
          (!state.noticeKey || state.noticeKey === 'connection') &&
          !(state.activeTab === 'controllers' && state.controllersLoadError)
        )
          notice(error.message, 'warning', 'connection');
      }
    } finally {
      state.polling = false;
    }
  }

  /** @brief End the UI session, invalidate pending replies, and clear drafts and imported secrets. */
  function showLogin(message = '', username?: string) {
    state.authenticated = false;
    state.config = null;
    state.dirty.clear();
    state.formEdits.clear();
    state.sessionVersion++;
    context.resetRs485Settings();
    context.resetFirmwareUI();
    resetConfigStorage();
    context.clearBackupSelection();
    state.profiles = [];
    state.profilesLoaded = false;
    state.profilesLoading = false;
    state.hardwareSaving = false;
    state.hardwareStatus = null;
    displaySensors = null;
    displaySensorsLoading = false;
    fillHardwarePending();
    state.ioSnapshot = null;
    state.ioActionBusy = false;
    state.ioActionId = '';
    state.ioRelayErrors.clear();
    state.ioUncertainRelays.clear();
    context.hardwareActionNotice('');
    context.renderMemoryMetrics();
    byId('hardware-error').hidden = true;
    context.updateHardwarePolling();
    context.resetControllersSession();
    if (state.timer) window.clearInterval(state.timer);
    state.timer = null;
    byId('login-view').hidden = false;
    byId('app-view').hidden = true;
    byId('header-actions').hidden = true;
    byId('login-error').hidden = true;
    document.querySelectorAll<HTMLInputElement>('input[type="password"]').forEach((el) => {
      el.value = '';
    });
    if (username) setValue('login-username', username);
    text('footer-revision', '');
    notice(message);
  }

  /** @brief Enter the authenticated settings view. */
  function showApp(config: T.Config) {
    state.sessionVersion++;
    state.authenticated = true;
    context.resetRs485Settings();
    resetConfigStorage();
    state.profiles = [];
    state.profilesLoaded = false;
    state.hardwareStatus = null;
    byId('login-view').hidden = true;
    byId('app-view').hidden = false;
    byId('header-actions').hidden = false;
    byId('login-error').hidden = true;
    activateNetworkView('list');
    fillConfig(config);
    restorePage();
    renderHubConnection();
    renderWifiStatus();
    notice('');
    fillHardwarePending();
    loadBoardProfiles();
    pollStatus();
    if (state.timer) window.clearInterval(state.timer);
    state.timer = window.setInterval(pollStatus, 5000);
  }

  /** @brief Restore only known tabs and controllers before starting the first status poll. */
  function restorePage() {
    const fragment = window.location.hash.slice(1);
    const rule = /^irrigation\/([a-zA-Z0-9_-]{1,32})$/.exec(fragment);
    const target = rule ? 'irrigation' : fragment;
    const controller = context.controllers.find((model) => model.id === target);
    const tab = document.getElementById(`tab-${target}`)?.dataset.tab;
    state.initialIrrigationRule = rule?.[1] || '';
    state.controllersView = controller?.id || '';
    activateTab(controller ? 'controllers' : tab || 'network');
  }

  /** @brief Change the visible service panel and its polling state. */
  function activateTab(tabName: string, focus = false) {
    state.activeTab = tabName;
    context.syncPageLocation();
    for (const button of document.querySelectorAll<HTMLButtonElement>('[data-tab]')) {
      const active = button.dataset.tab === tabName;
      button.classList.toggle('active', active);
      button.setAttribute('aria-selected', String(active));
      button.tabIndex = active ? 0 : -1;
      if (active && focus) button.focus();
    }
    for (const panel of document.querySelectorAll<HTMLElement>('[data-panel]'))
      panel.hidden = panel.dataset.panel !== tabName;
    context.updateHardwarePolling();
    context.updateControllersPolling();
    if (tabName === 'network') context.loadRs485Settings();
    if (tabName === 'system') {
      context.loadFirmwareStatus();
      void loadConfigStorage();
      void loadDisplaySensors();
    }
  }

  /** @brief Switch between network configuration sections. */
  function activateNetworkView(view: string, focus = false) {
    if (view === 'ethernet' && byId<HTMLButtonElement>('network-open-ethernet').disabled) return;
    const previous = state.networkView;
    state.networkView = view;
    byId('network-list-view').hidden = view !== 'list';
    for (const page of document.querySelectorAll<HTMLElement>('[data-network-view]'))
      page.hidden = page.dataset.networkView !== view;
    if (view === 'rs485') context.loadRs485Settings();
    if (focus) byId(view === 'list' ? `network-open-${previous}` : `network-${view}-title`).focus();
  }

  /** @brief Check the network name against Wi-Fi length limits. */
  function validateSsid(ssid: string, required: boolean, label: string) {
    if (required && !ssid) throw new Error(`Укажите SSID: ${label}.`);
    if (new TextEncoder().encode(ssid).length > 32)
      throw new Error(`SSID «${label}» должен занимать не более 32 байт.`);
  }

  /** @brief Validate a new Wi-Fi password or retain the existing credential. */
  function validatePassword(
    password: string,
    isOpen: boolean,
    passwordSet: boolean,
    enabled: boolean,
    label: string,
  ) {
    if (!enabled || isOpen) return;
    if (!password && passwordSet) return;
    const bytes = new TextEncoder().encode(password).length;
    if (bytes < 8 || bytes > 63)
      throw new Error(`Пароль «${label}» должен содержать от 8 до 63 байт.`);
  }

  /** @brief Validate a dotted IPv4 address with optional empty-field support. */
  function ipv4(v: string, label: string, allowEmpty = false) {
    if (allowEmpty && !v) return;
    const parts = v.split('.');
    if (parts.length !== 4 || parts.some((part) => !/^\d{1,3}$/.test(part) || Number(part) > 255))
      throw new Error(`Некорректный IPv4-адрес: ${label}.`);
  }

  /** @brief Collect validated station and access point changes. */
  function buildWifi() {
    const enabled = checked('wifi-enabled');
    const ap: Omit<T.AccessPoint, 'passwordSet' | 'clients'> & { password?: string } = {
      enabled: checked('ap-enabled'),
      ssid: value('ap-ssid'),
      channel: Number(value('ap-channel')),
      ip: value('ap-ip'),
      netmask: value('ap-netmask'),
    };
    const sta: Pick<T.Wifi['sta'], 'enabled' | 'ssid'> & { password?: string } = {
      enabled: checked('sta-enabled'),
      ssid: value('sta-ssid'),
    };
    if (enabled && !ap.enabled && !sta.enabled)
      throw new Error('Для включённого WiFi выберите точку доступа AP или подключение STA.');
    validateSsid(ap.ssid, enabled && ap.enabled, 'точка доступа');
    validateSsid(sta.ssid, enabled && sta.enabled, 'роутер');
    validatePassword(
      byId<HTMLInputElement>('ap-password').value,
      checked('ap-open'),
      state.config!.wifi.ap.passwordSet,
      enabled && ap.enabled,
      'точка доступа',
    );
    validatePassword(
      byId<HTMLInputElement>('sta-password').value,
      checked('sta-open'),
      state.config!.wifi.sta.passwordSet,
      enabled && sta.enabled,
      'роутер',
    );
    if (enabled && ap.enabled) {
      if (!Number.isInteger(ap.channel) || ap.channel < 1 || ap.channel > 11)
        throw new Error('Канал точки доступа должен быть от 1 до 11.');
      ipv4(ap.ip, 'точка доступа');
      ipv4(ap.netmask, 'маска точки доступа');
    }
    if (checked('ap-open')) ap.password = '';
    else if (byId<HTMLInputElement>('ap-password').value)
      ap.password = byId<HTMLInputElement>('ap-password').value;
    if (checked('sta-open')) sta.password = '';
    else if (byId<HTMLInputElement>('sta-password').value)
      sta.password = byId<HTMLInputElement>('sta-password').value;
    return { wifi: { enabled, ap, sta } };
  }

  /** @brief Validate static addressing when DHCP is disabled. */
  function buildEthernet() {
    const ethernet = {
      enabled: checked('ethernet-enabled'),
      dhcp: checked('ethernet-dhcp'),
      ip: value('ethernet-ip'),
      netmask: value('ethernet-netmask'),
      gateway: value('ethernet-gateway'),
      dns: value('ethernet-dns'),
    };
    if (ethernet.enabled && !ethernet.dhcp) {
      ipv4(ethernet.ip, 'Ethernet');
      ipv4(ethernet.netmask, 'маска Ethernet');
      ipv4(ethernet.gateway, 'шлюз Ethernet', true);
      ipv4(ethernet.dns, 'DNS Ethernet', true);
    }
    return { ethernet };
  }

  /** @brief Collect MQTT endpoint changes and optional credential updates. */
  function buildHub() {
    const linux: Pick<T.Linux, 'host' | 'port' | 'username'> & { password?: string } = {
      host: value('linux-host'),
      port: Number(value('linux-port')),
      username: value('linux-username'),
    };
    if (!Number.isInteger(linux.port) || linux.port < 1 || linux.port > 65535)
      throw new Error('Порт MQTT должен быть от 1 до 65535.');
    if (checked('linux-clear-password')) linux.password = '';
    else if (byId<HTMLInputElement>('linux-password').value)
      linux.password = byId<HTMLInputElement>('linux-password').value;
    return { linux };
  }

  /** @brief Collect device identity and clock settings for submission. */
  function buildSystem() {
    const name = value('device-name');
    if (!name || new TextEncoder().encode(name).length > 64)
      throw new Error('Укажите название устройства: не более 64 байт UTF-8.');
    const time = {
      timezone: value('time-timezone'),
      ntpEnabled: checked('time-ntp-enabled'),
      ntpServer: value('time-ntp-server'),
    };
    if (!time.timezone) throw new Error('Укажите часовой пояс.');
    if (time.ntpEnabled && !time.ntpServer)
      throw new Error('Укажите NTP-сервер или отключите NTP.');
    return { device: { name }, time };
  }

  return {
    dirty,
    updateHardwareControls,
    hardwareProfilesError,
    fillHardwareOptions,
    fillHardwarePending,
    loadBoardProfiles,
    updateControls,
    setValue,
    setChecked,
    fillConfig,
    formatUptime,
    networkBadge,
    fillNetworkSummary,
    fillStatus,
    pollStatus,
    showLogin,
    showApp,
    activateTab,
    activateNetworkView,
    validateSsid,
    validatePassword,
    ipv4,
    buildWifi,
    buildEthernet,
    buildHub,
    buildSystem,
    buildDisplay,
    loadDisplaySensors,
    loadConfigStorage,
  };
}
