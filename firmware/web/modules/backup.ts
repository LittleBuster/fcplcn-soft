/**
 * @file backup.ts
 * @brief Portable configuration preview, download and restore.
 */
import type * as T from './types.ts';
import { serviceError } from './errors.ts';
import { validMeteoItem } from './meteo.ts';
import { validButtonItem } from './buttons.ts';
import { validHeatingSettings } from './heating.ts';
import { validLeakItem } from './leaks.ts';
import { validPowerItem } from './power.ts';
import { validRs485Server } from './rs485-settings.ts';
import { validSecuritySensorType } from './security.ts';
import { defaultThermostatDwell, validThermostatDwell } from './thermostats.ts';

/** @brief Bind the backup file picker, validation preview and restore controls. */
export function createBackupUI(context: T.UI) {
  const { backupSizeLimit, controllers, productName, state } = context;
  const api = context.api;
  const byId = context.byId;
  const post = context.post;
  const text = context.text;

  /** @brief Report a result or validation failure in the backup panel. */
  function backupMessage(id: string, message: string, kind = '') {
    const element = byId(id);
    element.textContent = message;
    element.hidden = !message;
    if (id === 'config-backup-notice') element.className = `notice ${kind}`.trim();
  }

  /** @brief Reconcile backup buttons with the active request and file selection. */
  function updateBackupControls() {
    const busy = Boolean(state.backupBusy);
    byId<HTMLButtonElement>('config-backup-download').disabled = busy;
    byId<HTMLInputElement>('config-backup-file').disabled = busy;
    byId<HTMLButtonElement>('config-backup-clear').disabled = busy;
    byId<HTMLButtonElement>('config-backup-restore').disabled = busy || !state.backupDocument;
    byId<HTMLButtonElement>('config-backup-download').setAttribute(
      'aria-busy',
      String(state.backupBusy === 'download'),
    );
    byId<HTMLButtonElement>('config-backup-restore').setAttribute(
      'aria-busy',
      String(state.backupBusy === 'restore'),
    );
  }

  /** @brief Summarize the validated file before applying it to this controller. */
  function renderBackupPreview() {
    const document = state.backupDocument;
    byId('config-backup-preview').hidden = !document;
    if (document) {
      text('config-backup-filename', state.backupFilename);
      text('config-backup-device', document.config.device.name);
      const profileForId = (id: string) =>
        state.profilesLoaded
          ? state.profiles.find((profile) => profile.boardId === id) ||
            state.profiles.find(
              (profile) => Array.isArray(profile.legacyIds) && profile.legacyIds.includes(id),
            )
          : undefined;
      const fileProfile = profileForId(document.boardId);
      text(
        'config-backup-profile',
        fileProfile ? `${fileProfile.boardName} · ${fileProfile.boardId}` : document.boardId,
      );
      const sockets = document.controllers.sockets;
      text(
        'config-backup-sockets',
        `${sockets.items.length} · модуль ${sockets.enabled ? 'включён' : 'выключен'}`,
      );
      const lights = document.version === 1 ? null : document.controllers.lights;
      text(
        'config-backup-lights',
        lights
          ? `${lights.items.length} · модуль ${lights.enabled ? 'включён' : 'выключен'}`
          : '0 · модуль выключен (файл версии 1)',
      );
      const meteo = document.version < 3 ? null : document.controllers.meteo;
      text(
        'config-backup-meteo',
        meteo
          ? `${meteo.items.length} · модуль ${meteo.enabled ? 'включён' : 'выключен'}`
          : `0 · модуль выключен (файл версии ${document.version})`,
      );
      const thermostats = document.version < 4 ? null : document.controllers.thermostats;
      text(
        'config-backup-thermostats',
        thermostats
          ? `${thermostats.items.length} · модуль ${thermostats.enabled ? 'включён' : 'выключен'}`
          : `0 · модуль выключен (файл версии ${document.version})`,
      );
      backupMessage(
        'config-backup-thermostat-legacy',
        document.version <= 6 && thermostats?.items.length
          ? `${document.version === 4 ? 'В файле версии 4 нет индивидуальных выключателей. Термостаты будут включены без входов кнопок. Общий выключатель модуля сохранится. ' : ''}Минимальное время работы и пауза термостатов будут установлены по ${defaultThermostatDwell} с. Прежние настройки времени из файла не применяются.`
          : '',
      );
      const heating = document.controllers.heating;
      text(
        'config-backup-heating',
        heating
          ? `Тёплый пол · ${heating.floorThermostatIds.length} / Воздух · ${heating.airThermostatIds.length} · модуль ${heating.enabled ? 'включён' : 'выключен'}`
          : 'Модуль выключен',
      );
      const irrigation = document.version >= 10 ? document.controllers.irrigation : null;
      text(
        'config-backup-irrigation',
        irrigation
          ? `${irrigation.items.length} · модуль ${irrigation.enabled ? 'включён' : 'выключен'}`
          : '0 · полив выключен (старая версия)',
      );
      const tanks = document.version >= 9 ? document.controllers.tanks : null;
      text(
        'config-backup-tanks',
        tanks
          ? `${tanks.items.length} · модуль ${tanks.enabled ? 'включён' : 'выключен'}`
          : '0 · баки выключены (старая версия)',
      );
      const buttons = document.version >= 12 ? document.controllers.buttons : null;
      text(
        'config-backup-buttons',
        buttons
          ? `${buttons.items.length} · модуль ${buttons.enabled ? 'включён' : 'выключен'}`
          : '0 · модуль выключен',
      );
      const leaks = document.version >= 13 ? document.controllers.leaks : null;
      text(
        'config-backup-leaks',
        leaks
          ? `${leaks.items.length} · модуль ${leaks.enabled ? 'включён' : 'выключен'}`
          : '0 · модуль выключен',
      );
      const power = document.controllers.power;
      text(
        'config-backup-power',
        power
          ? `${power.items.length} · модуль ${power.enabled ? 'включён' : 'выключен'}`
          : '0 · модуль выключен',
      );
      const security = document.version >= 8 ? document.controllers.security : null;
      text(
        'config-backup-security',
        security
          ? `${security.items.length} датчиков · ${security.keys.length} ключей · ${security.armed ? 'под охраной' : 'снята'}`
          : '0 · охрана выключена (старая версия)',
      );
      const currentProfile = state.config?.hardware?.boardId;
      const currentBoardId = profileForId(currentProfile || '')?.boardId || currentProfile;
      const fileBoardId = fileProfile?.boardId || document.boardId;
      backupMessage(
        'config-backup-profile-warning',
        state.profilesLoaded && currentBoardId && fileBoardId !== currentBoardId
          ? `Профиль файла отличается от профиля контроллера (${currentBoardId}). Контроллер отклонит загрузку; автоматической смены модели платы не будет.`
          : '',
      );
    }
    updateBackupControls();
  }

  /** @brief Forget the selected file and invalidate any read still in flight. */
  function clearBackupSelection(clearFile = true) {
    state.backupReadVersion++;
    state.backupDocument = null;
    state.backupFilename = '';
    state.backupBusy = '';
    if (clearFile) byId<HTMLInputElement>('config-backup-file').value = '';
    backupMessage('config-backup-error', '');
    backupMessage('config-backup-notice', '');
    for (const id of [
      'config-backup-irrigation',
      'config-backup-heating',
      'config-backup-filename',
      'config-backup-device',
      'config-backup-profile',
      'config-backup-sockets',
      'config-backup-lights',
      'config-backup-meteo',
      'config-backup-thermostats',
      'config-backup-security',
      'config-backup-tanks',
      'config-backup-buttons',
      'config-backup-leaks',
      'config-backup-power',
    ] as const)
      text(id, '');
    backupMessage('config-backup-profile-warning', '');
    backupMessage('config-backup-thermostat-legacy', '');
    renderBackupPreview();
  }

  /**
   * @brief Validate enough structure for a safe preview; the PLC validates the full restore.
   * @note The import document is not normalized or modified before sending it to the PLC.
   */
  function validateBackupDocument(document: T.Backup) {
    const object = (value: unknown) =>
      value !== null && typeof value === 'object' && !Array.isArray(value);
    if (
      !object(document) ||
      document.format !== 'fcplcn-config' ||
      !Number.isInteger(document.version) ||
      document.version < 1 ||
      document.version > 24 ||
      document.product !== productName
    ) {
      throw new Error(`Нужен файл конфигурации ${productName} формата fcplcn-config версии 1–24.`);
    }
    const config = document.config;
    if (
      typeof document.boardId !== 'string' ||
      !document.boardId ||
      !object(config) ||
      !(['device', 'hardware', 'wifi', 'ethernet', 'linux', 'time'] as const).every((key) =>
        object(config[key]),
      ) ||
      !object(config.wifi.ap) ||
      !object(config.wifi.sta) ||
      config.hardware.boardId !== document.boardId ||
      typeof config.device.name !== 'string' ||
      !config.device.name.trim() ||
      new TextEncoder().encode(config.device.name).length > 64
    ) {
      throw new Error(
        'В файле отсутствуют обязательные настройки устройства или аппаратного профиля.',
      );
    }
    const user = document.user;
    if (
      !object(user) ||
      typeof user.username !== 'string' ||
      !user.username ||
      user.algorithm !== 'PBKDF2-HMAC-SHA256' ||
      !Number.isSafeInteger(user.iterations) ||
      user.iterations < 1 ||
      typeof user.salt !== 'string' ||
      !/^[0-9a-f]+$/i.test(user.salt) ||
      typeof user.hash !== 'string' ||
      !/^[0-9a-f]+$/i.test(user.hash)
    ) {
      throw new Error(
        'В файле отсутствует веб-учётная запись или указан неподдерживаемый формат её защиты.',
      );
    }
    const controlChannels = document.controllers?.meteo?.rs485Server?.controls;
    const buttons = document.controllers?.buttons?.items;
    const hasRs485Control =
      controlChannels !== undefined ||
      (Array.isArray(buttons) && buttons.some((item) => item?.rs485 !== undefined));
    if (document.version < 17 && (document.version === 16) !== hasRs485Control)
      throw new Error('Проверьте настройки управления по RS-485 и версию файла конфигурации.');
    const heating = document.controllers?.heating;
    const power = document.controllers?.power;
    if (
      document.version === 20
        ? heating !== undefined &&
          ![17, 18, 19].some((backupVersion) => validHeatingSettings(heating, { backupVersion }))
        : document.version >= 17
          ? (document.version !== 24 || heating !== undefined) &&
            !validHeatingSettings(heating, { backupVersion: document.version })
          : heating !== undefined
    )
      throw new Error('В файле отсутствуют корректные настройки контроллера «Отопление».');
    if (
      document.version === 20 || (document.version >= 21 && power !== undefined)
        ? !object(power) ||
          Object.keys(power).length !== 2 ||
          typeof power.enabled !== 'boolean' ||
          !Array.isArray(power.items) ||
          power.items.length > 16 ||
          !power.items.every(
            (item) => object(item) && Object.keys(item).length === 5 && validPowerItem(item),
          ) ||
          new Set(power.items.map(({ id }) => id)).size !== power.items.length ||
          new Set(power.items.flatMap(({ inputIds }) => inputIds)).size !==
            power.items.reduce((count, item) => count + item.phaseCount, 0)
        : power !== undefined
    )
      throw new Error('В файле отсутствуют корректные настройки контроллера «Электричество».');
    for (const model of controllers) {
      if (
        model.isHeating ||
        model.isPower ||
        (model.id === 'lights' && document.version === 1) ||
        (model.isMeteo && document.version < 3) ||
        (model.isThermostat && document.version < 4) ||
        (model.isSecurity && document.version < 8) ||
        (model.isTank && document.version < 9) ||
        (model.isIrrigation && document.version < 10) ||
        (model.isButtons &&
          (document.version < 12 ||
            (document.version >= 13 && document.controllers?.buttons === undefined))) ||
        (model.isLeaks &&
          (document.version < 13 ||
            (document.version >= 14 && document.controllers?.leaks === undefined)))
      )
        continue;
      const module = document.controllers?.[model.id];
      if (
        !object(module) ||
        typeof module.enabled !== 'boolean' ||
        !Array.isArray(module.items) ||
        module.items.length > 16 ||
        (model.isThermostat &&
          document.version === 24 &&
          !module.items.some(
            (item) =>
              item &&
              (item.minOnSeconds !== defaultThermostatDwell ||
                item.minOffSeconds !== defaultThermostatDwell),
          )) ||
        (model.isMeteo &&
          (('rs485' in module && (document.version < 11 || !object(module.rs485))) ||
            (!('rs485' in module) &&
              (document.version === 11 ||
                module.items.some((item) => item?.sensorType === 'modbus_rtu'))) ||
            ('rs485Server' in module
              ? document.version < 15 ||
                (document.version < 16 && module.rs485Server?.controls !== undefined) ||
                !validRs485Server(module.rs485Server, module.items)
              : document.version === 15 &&
                !module.items.some((item) => item?.modbus?.sensorModel !== undefined)))) ||
        (model.isSecurity &&
          (!Array.isArray(module.keys) ||
            module.keys.length > 16 ||
            module.keys.some(
              (key) =>
                !object(key) ||
                typeof key.name !== 'string' ||
                !context.validIbuttonAddress(key.address),
            ) ||
            typeof module.armed !== 'boolean' ||
            typeof module.triggered !== 'boolean' ||
            !(['entryDelaySeconds', 'exitDelaySeconds'] as const).every(
              (key) => Number.isInteger(module[key]) && module[key] >= 0 && module[key] <= 300,
            ))) ||
        module.items.some(
          (item) =>
            !object(item) ||
            (model.isLeaks
              ? !validLeakItem(item)
              : model.isButtons
                ? typeof item.id !== 'string' ||
                  typeof item.name !== 'string' ||
                  (item.rs485 !== undefined && document.version < 16) ||
                  !validButtonItem(item)
                : model.isSecurity
                  ? !(['id', 'name', 'inputId', 'sensorType'] as const).every(
                      (key) => typeof item[key] === 'string',
                    ) ||
                    !validSecuritySensorType(item.sensorType) ||
                    typeof item.entryDelay !== 'boolean'
                  : model.isIrrigation
                    ? !context.irrigationParametersValid(item) ||
                      typeof item.enabled !== 'boolean' ||
                      typeof item.id !== 'string' ||
                      typeof item.name !== 'string'
                    : model.isTank
                      ? !(['id', 'name', 'pumpRelayId', 'valveRelayId'] as const).every(
                          (key) => typeof item[key] === 'string',
                        ) ||
                        !Array.isArray(item.levelInputs) ||
                        item.levelInputs.length < 1 ||
                        item.levelInputs.length > 3 ||
                        item.levelInputs.some((id) => typeof id !== 'string') ||
                        !Number.isInteger(item.fillLevel) ||
                        item.fillLevel < 1 ||
                        item.fillLevel > item.levelInputs.length ||
                        typeof item.enabled !== 'boolean'
                      : model.isMeteo
                        ? !(['id', 'name', 'portId', 'sensorType', 'address'] as const).every(
                            (key) => typeof item[key] === 'string',
                          ) ||
                          !validMeteoItem(item) ||
                          (item.sensorType === 'modbus_rtu' && document.version < 11) ||
                          (item.modbus?.sensorModel !== undefined && document.version < 15) ||
                          (item.sensorType === 'ntc10k' && document.version < 14) ||
                          (item.sensorType === 'dht22' && item.address !== '') ||
                          (item.sensorType === 'onewire' &&
                            !context.validMeteoAddress(item.address))
                        : model.isThermostat
                          ? !(['id', 'name', 'meteoId', 'relayId', 'mode'] as const).every(
                              (key) => typeof item[key] === 'string',
                            ) ||
                            !context.thermostatParametersValid(item) ||
                            (document.version === 6 || document.version === 24
                              ? !validThermostatDwell(item)
                              : 'minOnSeconds' in item || 'minOffSeconds' in item) ||
                            (document.version >= 5 &&
                              (typeof item.inputId !== 'string' ||
                                typeof item.enabled !== 'boolean'))
                          : !(['id', 'name', 'relayId', 'inputId'] as const).every(
                              (key) => typeof item[key] === 'string',
                            ) || typeof item.state !== 'boolean'),
        )
      ) {
        throw new Error(`В файле отсутствуют корректные настройки контроллера «${model.title}».`);
      }
    }
    if (
      heating &&
      [...heating.floorThermostatIds, ...heating.airThermostatIds].some(
        (id) =>
          !document.controllers.thermostats.items.some(
            (item) => item.id === id && item.mode === 'heating',
          ),
      )
    )
      throw new Error('В файле отопление ссылается на отсутствующий термостат в режиме нагрева.');
    return document;
  }

  /** @brief Download saved settings directly, without copying exported secrets into UI config state. */
  async function downloadBackup() {
    if (!state.authenticated || state.backupBusy) return;
    const sessionVersion = state.sessionVersion;
    state.backupBusy = 'download';
    updateBackupControls();
    backupMessage('config-backup-error', '');
    backupMessage('config-backup-notice', 'Подготовка сохранённой конфигурации…');
    try {
      const document = await api('/config/backup');
      if (!state.authenticated || sessionVersion !== state.sessionVersion) return;
      validateBackupDocument(document);
      const safeName =
        document.config.device.name
          .normalize('NFKC')
          .replace(/[^\p{L}\p{N}._-]+/gu, '-')
          .replace(/^[.-]+|[.-]+$/g, '') || productName;
      const blob = new Blob([`${JSON.stringify(document, null, 2)}\n`], {
        type: 'application/json',
      });
      const url = URL.createObjectURL(blob);
      const link = window.document.createElement('a');
      try {
        link.href = url;
        link.download = `${productName}-${safeName}-config.json`;
        window.document.body.append(link);
        link.click();
      } finally {
        link.remove();
        window.setTimeout(() => URL.revokeObjectURL(url), 1000);
      }
      backupMessage(
        'config-backup-notice',
        'Файл конфигурации подготовлен для сохранения.',
        'success',
      );
    } catch (cause) {
      const error = serviceError(cause);
      if (state.authenticated && sessionVersion === state.sessionVersion) {
        backupMessage('config-backup-notice', '');
        backupMessage('config-backup-error', error.message);
      }
    } finally {
      if (sessionVersion === state.sessionVersion) {
        state.backupBusy = '';
        updateBackupControls();
      }
    }
  }

  /** @brief Read a bounded JSON file; session/read tokens reject superseded file reads. */
  async function selectBackupFile() {
    if (!state.authenticated || state.backupBusy) return;
    const file = byId<HTMLInputElement>('config-backup-file').files?.[0];
    clearBackupSelection(false);
    if (!file) return;
    const sessionVersion = state.sessionVersion;
    const readVersion = state.backupReadVersion;
    state.backupBusy = 'read';
    updateBackupControls();
    try {
      if (file.size > backupSizeLimit)
        throw new Error(
          'Размер файла превышает 32 КБ. Выберите файл конфигурации меньшего размера.',
        );
      let document;
      try {
        document = JSON.parse(await file.text());
      } catch (_) {
        throw new Error('Не удалось прочитать JSON. Выберите корректный файл конфигурации.');
      }
      if (
        !state.authenticated ||
        sessionVersion !== state.sessionVersion ||
        readVersion !== state.backupReadVersion
      )
        return;
      state.backupDocument = validateBackupDocument(document);
      state.backupFilename = file.name;
      renderBackupPreview();
    } catch (cause) {
      const error = serviceError(cause);
      if (
        state.authenticated &&
        sessionVersion === state.sessionVersion &&
        readVersion === state.backupReadVersion
      )
        backupMessage('config-backup-error', error.message);
    } finally {
      if (sessionVersion === state.sessionVersion && readVersion === state.backupReadVersion) {
        state.backupBusy = '';
        updateBackupControls();
      }
    }
  }

  /** @brief Apply the selected backup with CAS; successful restore schedules its own PLC reboot. */
  async function restoreBackup() {
    if (!state.authenticated || state.backupBusy || !state.backupDocument) return;
    const document = state.backupDocument;
    const sessionVersion = state.sessionVersion;
    state.backupBusy = 'restore';
    updateBackupControls();
    backupMessage('config-backup-error', '');
    backupMessage(
      'config-backup-notice',
      'Конфигурация применяется. Дождитесь ответа контроллера…',
    );
    try {
      const response = await post('/config/restore', {
        expectedBootId: state.config!.expectedBootId,
        baseRevision: state.config!.revision,
        document,
      });
      if (!state.authenticated || sessionVersion !== state.sessionVersion) return;
      if (response.ok !== true || response.rebootRequired !== true)
        throw new Error('Контроллер не подтвердил применение конфигурации и перезагрузку.');
      const accountFromFile = response.accountFromFile !== false;
      const credentials = accountFromFile
        ? 'логином и паролем из файла'
        : 'текущим логином и паролем';
      context.showLogin(
        `Конфигурация применена. Контроллер перезагружается. Дождитесь запуска и войдите с ${credentials}. Если адрес или сеть изменились, подключитесь заново.`,
        accountFromFile ? document.user.username : state.config?.user?.username,
      );
    } catch (cause) {
      const error = serviceError(cause);
      if (state.authenticated && sessionVersion === state.sessionVersion) {
        backupMessage('config-backup-notice', '');
        backupMessage(
          'config-backup-error',
          error.status === 409
            ? `${error.message} Проверьте аппаратный профиль файла и актуальность настроек контроллера.`
            : error.message,
        );
      }
    } finally {
      if (sessionVersion === state.sessionVersion) {
        state.backupBusy = '';
        updateBackupControls();
      }
    }
  }

  return {
    backupMessage,
    updateBackupControls,
    renderBackupPreview,
    clearBackupSelection,
    validateBackupDocument,
    downloadBackup,
    selectBackupFile,
    restoreBackup,
  };
}
