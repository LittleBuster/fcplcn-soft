/**
 * @file bootstrap.ts
 * @brief Service UI event wiring and initial session discovery.
 */
import type * as T from './types.ts';
import { serviceError } from './errors.ts';
import { defaultThermostatDwell } from './thermostats.ts';
/** @brief Coordinate form submissions, session transitions and page startup. */
export function createBootstrapUI(context: T.UI) {
  const { controllers, state } = context;
  const api = context.api;
  const byId = context.byId;
  const checked = context.checked;
  const currentSession = context.currentSession;
  const iconHeading = context.iconHeading;
  const notice = context.notice;
  const post = context.post;
  const text = context.text;
  const value = context.value;

  // Home's modal is asynchronous. Status polling, reauthentication and draft
  // replacement can continue while the user is deciding.
  let confirming = false;
  /** @brief Ask for confirmation and reject stale approvals after a form edit or session change. */
  async function confirmAction(
    button: HTMLButtonElement,
    message: string,
    accept: string,
    danger = false,
  ) {
    if (confirming || !state.authenticated) return false;
    const { sessionVersion, config, activeTab, networkView, controllersView } = state;
    const edits = [...state.formEdits];
    const form = button.form;
    const dialog = button.closest('dialog')!;
    confirming = true;
    try {
      const approved =
        typeof window.fcplcnConfirm === 'function'
          ? await window.fcplcnConfirm(message, accept, danger)
          : window.confirm(message);
      return (
        approved &&
        currentSession(sessionVersion) &&
        state.config === config &&
        state.activeTab === activeTab &&
        state.networkView === networkView &&
        state.controllersView === controllersView &&
        button.isConnected &&
        !button.disabled &&
        button.form === form &&
        (!dialog || (dialog.open && dialog.contains(button))) &&
        edits.length === state.formEdits.size &&
        edits.every(([key, version]) => state.formEdits.get(key) === version)
      );
    } finally {
      confirming = false;
    }
  }

  /** @brief Apply an acknowledged settings patch without retaining plaintext passwords. */
  function mergedConfig(config: T.Config, patch: object, revision: number) {
    const result = structuredClone(config);
    /** @brief Copy nested fields and reduce password changes to their configured flag. */
    function merge(target: Record<string, unknown>, changes: object) {
      for (const [key, val] of Object.entries(changes)) {
        if (key === 'password') {
          target.passwordSet = val.length > 0;
          continue;
        }
        if (val && typeof val === 'object' && !Array.isArray(val))
          merge((target[key] || (target[key] = {})) as Record<string, unknown>, val);
        else target[key] = val;
      }
    }
    merge(result as unknown as Record<string, unknown>, patch);
    result.revision = revision;
    return result;
  }

  /** @brief Disable submit actions and suppress errors delivered after their session ended. */
  async function withBusy(form: HTMLFormElement, operation: () => Promise<void>) {
    const sessionVersion = state.sessionVersion;
    const buttons = form.querySelectorAll('button');
    buttons.forEach((button) => {
      button.disabled = true;
    });
    try {
      await operation();
    } catch (cause) {
      const error = serviceError(cause);
      if (currentSession(sessionVersion)) notice(error.message, 'error');
    } finally {
      buttons.forEach((button) => {
        button.disabled = false;
      });
    }
  }

  /** @brief Save one form, retaining any edits entered after its request was sent. */
  async function saveConfig(tab: string, builder: () => object, form: HTMLFormElement) {
    const ethernetAvailable = state.hardwareStatus?.capabilities?.ethernet !== false;
    if (tab === 'ethernet' && (!state.hardwareStatus || !ethernetAvailable)) return;
    await withBusy(form, async () => {
      const sessionVersion = state.sessionVersion;
      const editVersion = state.formEdits.get(tab) || 0;
      const patch = builder();
      const proposed = mergedConfig(state.config!, patch, state.config!.revision);
      const wifiUsable =
        proposed.wifi.enabled && (proposed.wifi.ap.enabled || proposed.wifi.sta.enabled);
      if (ethernetAvailable && !proposed.ethernet.enabled && !wifiUsable)
        throw new Error('Оставьте включённым хотя бы один сетевой интерфейс.');
      const response = await post('/config', {
        baseRevision: state.config!.revision,
        expectedBootId: state.config!.expectedBootId,
        ...patch,
      });
      if (!currentSession(sessionVersion)) return;
      if (response.ok !== true || !Number.isSafeInteger(response.revision))
        throw new Error('Контроллер не подтвердил сохранение настроек.');
      const editedDuringSave = (state.formEdits.get(tab) || 0) !== editVersion;
      context.fillConfig(
        mergedConfig(state.config!, patch, response.revision),
        editedDuringSave ? [] : [tab],
      );
      const pendingEdits = editedDuringSave ? ' Новые правки в этой форме ещё не сохранены.' : '';
      if (tab === 'hub') {
        notice(
          `Настройки хаба сохранены. Подключение к хабу обновляется.${pendingEdits}`,
          'success',
        );
        context.pollStatus();
      } else if (response.networkRestart) {
        const networkDisabled = !wifiUsable && !(ethernetAvailable && proposed.ethernet.enabled);
        state.networkChangedAt = networkDisabled ? 0 : Date.now();
        const summary = networkDisabled
          ? 'Настройки сохранены. Сеть выключается, веб-интерфейс станет недоступен.'
          : 'Настройки сохранены. Сетевые интерфейсы перезапускаются. При потере связи подключитесь к новой сети или откройте новый IP-адрес контроллера.';
        notice(`${summary}${pendingEdits}`, 'warning', 'network');
      } else {
        notice(`Настройки сохранены.${pendingEdits}`, 'success');
        context.pollStatus();
      }
    });
  }

  /** @brief Request a controller restart and report the expected loss of connectivity. */
  async function requestReboot(message: string) {
    const sessionVersion = state.sessionVersion;
    await post('/reboot', { expectedBootId: state.config?.expectedBootId });
    if (currentSession(sessionVersion)) notice(message, 'warning', 'reboot');
  }

  /** @brief Submit the selected board profile with its current revision. */
  async function saveHardware() {
    if (!state.hardwareStatus || state.hardwareStatus.profileLocked) return;
    const sessionVersion = state.sessionVersion;
    const boardId = value('hardware-board-id');
    if (
      [...state.dirty].some((key) => key !== 'hardware') &&
      !(await confirmAction(
        byId<HTMLButtonElement>('hardware-save'),
        'Сохранить модель платы и перезагрузить ПЛК? Несохранённые изменения в других формах будут потеряны.',
        'Сохранить и перезагрузить',
      ))
    )
      return;
    if (
      state.hardwareSaving ||
      !state.hardwareStatus ||
      state.hardwareStatus.profileLocked ||
      value('hardware-board-id') !== boardId
    )
      return;
    state.hardwareSaving = true;
    context.updateHardwareControls();
    try {
      if (!state.profilesLoaded || !state.profiles.some((profile) => profile.boardId === boardId))
        throw new Error('Выберите доступную модель платы.');
      const patch = { hardware: { boardId } };
      const response = await post('/config', {
        baseRevision: state.config!.revision,
        expectedBootId: state.config!.expectedBootId,
        ...patch,
      });
      if (!currentSession(sessionVersion)) return;
      if (response.ok !== true || !Number.isSafeInteger(response.revision))
        throw new Error('Контроллер не подтвердил сохранение модели платы.');
      context.fillConfig(mergedConfig(state.config!, patch, response.revision), ['hardware']);
      state.hardwareStatus = {
        ...state.hardwareStatus,
        configuredBoardId: boardId,
        rebootRequired: Boolean(response.rebootRequired),
      };
      context.fillHardwarePending();
      try {
        await requestReboot(
          'Модель платы сохранена. Команда перезагрузки принята. Дождитесь запуска контроллера и войдите снова.',
        );
      } catch (cause) {
        const error = serviceError(cause);
        if (currentSession(sessionVersion)) {
          notice(
            `Модель платы сохранена, но не удалось отправить команду перезагрузки: ${error.message}`,
            'error',
            'hardware-reboot',
          );
          context.pollStatus();
        }
      }
    } catch (cause) {
      const error = serviceError(cause);
      if (currentSession(sessionVersion)) notice(error.message, 'error');
    } finally {
      if (currentSession(sessionVersion)) {
        state.hardwareSaving = false;
        context.updateHardwareControls();
      }
    }
  }

  /** @brief Set the clock form to the browser's current local time. */
  function fillBrowserTime() {
    const now = new Date();
    const local = new Date(now.getTime() - now.getTimezoneOffset() * 60000);
    context.setValue('manual-time', local.toISOString().slice(0, 19));
  }

  /** @brief Attach the service page handlers and resume the current PLC session. */
  function start() {
    byId<HTMLFormElement>('login-form').addEventListener('submit', async (event) => {
      event.preventDefault();
      const sessionVersion = ++state.sessionVersion;
      const button = (event.currentTarget as HTMLFormElement).querySelector('button')!;
      button.disabled = true;
      byId('login-error').hidden = true;
      try {
        await post(
          '/login',
          {
            username: value('login-username'),
            password: byId<HTMLInputElement>('login-password').value,
          },
          false,
        );
        if (sessionVersion !== state.sessionVersion) return;
        byId<HTMLInputElement>('login-password').value = '';
        const config = await api('/config', {}, false);
        if (sessionVersion === state.sessionVersion) context.showApp(config);
      } catch (cause) {
        const error = serviceError(cause);
        if (sessionVersion === state.sessionVersion) {
          text('login-error', error.message);
          byId('login-error').hidden = false;
        }
      } finally {
        button.disabled = false;
      }
    });

    byId<HTMLButtonElement>('logout').addEventListener('click', async (event) => {
      const sessionVersion = state.sessionVersion;
      if (
        state.dirty.size &&
        !(await confirmAction(
          event.currentTarget as HTMLButtonElement,
          'Выйти? Несохранённые изменения будут потеряны.',
          'Выйти',
        ))
      )
        return;
      try {
        await post('/logout', {});
        if (currentSession(sessionVersion)) context.showLogin('Вы вышли из контроллера.');
      } catch (cause) {
        const error = serviceError(cause);
        if (currentSession(sessionVersion)) notice(error.message, 'error');
      }
    });

    byId<HTMLButtonElement>('reload-config').addEventListener('click', async (event) => {
      const button = event.currentTarget as HTMLButtonElement;
      const sessionVersion = state.sessionVersion;
      if (state.activeTab === 'controllers') {
        context.reloadController(
          controllers.find((model) => model.id === state.controllersView) || controllers[0],
        );
        return;
      }
      if (state.activeTab === 'network' && state.networkView === 'rs485') {
        if (
          !state.dirty.has('rs485') ||
          (await confirmAction(
            button,
            'Загрузить сохранённые параметры RS-485? Несохранённые изменения будут потеряны.',
            'Загрузить',
          ))
        )
          await context.loadRs485Settings(true);
        return;
      }
      if (
        state.dirty.size &&
        !(await confirmAction(
          button,
          'Загрузить сохранённые настройки? Несохранённые изменения будут потеряны.',
          'Загрузить',
        ))
      )
        return;
      const editVersions = new Map(state.formEdits);
      try {
        const config = await api('/config');
        if (!currentSession(sessionVersion)) return;
        const tabs = ['wifi', 'ethernet', 'hub', 'system', 'hardware', 'display', 'users'];
        const unchanged = tabs.filter(
          (tab) => (state.formEdits.get(tab) || 0) === (editVersions.get(tab) || 0),
        );
        context.fillConfig(config, unchanged);
        if (state.activeTab === 'system') void context.loadDisplaySensors();
        notice(
          `Сохранённые настройки загружены.${unchanged.length < tabs.length ? ' Правки, введённые во время загрузки, оставлены в формах.' : ''}`,
          'success',
        );
      } catch (cause) {
        const error = serviceError(cause);
        if (currentSession(sessionVersion)) notice(error.message, 'error');
      }
    });

    for (const button of document.querySelectorAll<HTMLButtonElement>('[data-tab]')) {
      button.addEventListener('click', () => context.activateTab(button.dataset.tab!));
      button.addEventListener('keydown', (event) => {
        const tabs = Array.from(document.querySelectorAll<HTMLButtonElement>('[data-tab]'));
        let index = tabs.indexOf(button);
        if (event.key === 'ArrowRight') index = (index + 1) % tabs.length;
        else if (event.key === 'ArrowLeft') index = (index - 1 + tabs.length) % tabs.length;
        else if (event.key === 'Home') index = 0;
        else if (event.key === 'End') index = tabs.length - 1;
        else return;
        event.preventDefault();
        context.activateTab(tabs[index].dataset.tab!, true);
      });
    }

    for (const button of document.querySelectorAll<HTMLButtonElement>('[data-network-target]')) {
      button.addEventListener('click', () =>
        context.activateNetworkView(button.dataset.networkTarget!, true),
      );
    }

    for (const button of document.querySelectorAll<HTMLButtonElement>('[data-network-back]')) {
      button.addEventListener('click', () => context.activateNetworkView('list', true));
    }

    for (const form of document.querySelectorAll<HTMLFormElement>('[data-config]')) {
      form.addEventListener('input', () => {
        context.dirty(form.dataset.config!);
        context.updateControls();
      });
      form.addEventListener('change', () => {
        context.dirty(form.dataset.config!);
        context.updateControls();
      });
      form.addEventListener('submit', (event) => {
        event.preventDefault();
        const tab = form.dataset.config as
          'hardware' | 'wifi' | 'ethernet' | 'hub' | 'system' | 'display';
        if (tab === 'hardware') saveHardware();
        else
          saveConfig(
            tab,
            {
              wifi: context.buildWifi,
              ethernet: context.buildEthernet,
              hub: context.buildHub,
              system: context.buildSystem,
              display: context.buildDisplay,
            }[tab],
            form,
          );
      });
    }

    byId<HTMLInputElement>('user-change-password').addEventListener(
      'change',
      context.updateControls,
    );

    byId<HTMLSelectElement>('config-storage-target').addEventListener('change', (event) => {
      void context.loadConfigStorage((event.currentTarget as HTMLSelectElement).value);
    });
    byId<HTMLButtonElement>('config-storage-save').addEventListener('click', () => {
      void context.loadConfigStorage(byId<HTMLSelectElement>('config-storage-target').value, true);
    });

    byId<HTMLButtonElement>('config-backup-download').addEventListener(
      'click',
      context.downloadBackup,
    );

    byId<HTMLInputElement>('config-backup-file').addEventListener(
      'change',
      context.selectBackupFile,
    );

    byId<HTMLButtonElement>('config-backup-clear').addEventListener('click', () =>
      context.clearBackupSelection(),
    );

    byId<HTMLButtonElement>('config-backup-restore').addEventListener(
      'click',
      context.restoreBackup,
    );

    byId<HTMLFormElement>('user-form').addEventListener('input', () => context.dirty('users'));

    byId<HTMLFormElement>('user-form').addEventListener('change', () => context.dirty('users'));

    byId<HTMLButtonElement>('hardware-reload').addEventListener('click', context.loadBoardProfiles);

    for (const model of controllers) {
      byId(`${model.id}-open`).addEventListener('click', () => {
        context.selectControllerView(model.id);
        context.renderControllers();
        byId(`${model.id}-page-title`).focus();
        if (model.isButtons || model.isHeating) context.scheduleControllersPoll(0);
        if (model.isMeteo)
          for (const item of model.draft) {
            if (
              item.sensorType === 'onewire' &&
              !state.meteoScans.has(item.portId) &&
              !state.meteoScanQueue.has(item.portId)
            )
              context.requestMeteoScan(item.portId, item.id);
          }
      });
      byId<HTMLButtonElement>(`${model.id}-back`).addEventListener('click', () => {
        context.selectControllerView('');
        context.renderControllers();
        byId(`${model.id}-open`).focus();
      });
      for (const id of [`${model.id}-tile-enabled`, `${model.id}-enabled`] as const) {
        const button = byId<HTMLButtonElement>(id);
        button.addEventListener('click', () => context.setControllerEnabled(model, button));
      }
      byId<HTMLButtonElement>(`${model.id}-reload`).addEventListener('click', () =>
        context.reloadController(model),
      );
      if (model.isHeating) {
        context.bindHeating(model);
        byId<HTMLFormElement>('heating-form').addEventListener('submit', (event) => {
          event.preventDefault();
          context.saveController(model);
        });
        continue;
      }
      byId<HTMLButtonElement>(`${model.id}-add`).addEventListener('click', () => {
        if (!model.loaded || state.controllersBusy || model.draft.length >= 16) return;
        const claims = context.controllerClaims();
        const binding: Partial<T.Item> | null = model.isLeaks
          ? context.newLeakBinding(model, claims)
          : model.isButtons
            ? context.newButtonBinding(model, claims)
            : model.isSecurity
              ? {
                  inputId: model.snapshot!.ports.inputs.find(
                    (id) => !claims.some((claim) => claim.portId === id),
                  ),
                  sensorType: 'reed',
                  entryDelay: false,
                }
              : model.isIrrigation
                ? context.newIrrigationBinding(model, claims)
                : model.isTank
                  ? context.newTankBinding(model, claims)
                  : model.isMeteo
                    ? context.newMeteoBinding(model, claims)
                    : model.isPower
                      ? context.newPowerBinding(model, claims)
                      : {
                          relayId: model.snapshot!.ports.relays.find(
                            (id) => !claims.some((claim) => claim.portId === id),
                          ),
                          ...(model.isThermostat
                            ? {
                                meteoId: '',
                                inputId: '',
                                mode: 'heating',
                                setpointC: 22,
                                hysteresisC: 1,
                                minOnSeconds: defaultThermostatDwell,
                                minOffSeconds: defaultThermostatDwell,
                              }
                            : { inputId: '' }),
                        };
        if (
          !binding ||
          (model.isSecurity
            ? !binding.inputId
            : !model.isMeteo &&
              !model.isTank &&
              !model.isIrrigation &&
              !model.isButtons &&
              !model.isPower &&
              !binding.relayId)
        )
          return;
        const random = new Uint32Array(2);
        window.crypto.getRandomValues(random);
        const id = `${model.data}-${Array.from(random, (n) => n.toString(16).padStart(8, '0')).join('')}`;
        model.draft.push({
          id,
          name: `${model.singular} ${model.draft.length + 1}`,
          ...binding,
        } as T.Item);
        context.dirty(model.dirtyKey);
        context.renderControllers();
        const card = Array.from(
          byId(`${model.id}-items`).children as HTMLCollectionOf<HTMLElement>,
        ).find((element) => element.dataset[`${model.data}Id`] === id);
        card
          ?.querySelector<HTMLElement>(
            `[data-${model.data}-field="${model.isMeteo ? 'source' : 'name'}"]`,
          )!
          .focus();
        if (model.isMeteo && binding.sensorType === 'onewire')
          context.requestMeteoScan(binding.portId!, id);
      });
      byId(`${model.id}-form`).addEventListener('submit', (event) => {
        event.preventDefault();
        context.saveController(model);
      });
    }

    byId<HTMLButtonElement>('hardware-scan').addEventListener('click', () =>
      context.hardwareCommand('scan', async (sessionVersion) => {
        const response = await post('/hardware/scan', {});
        if (!state.authenticated || sessionVersion !== state.sessionVersion) return;
        if (response.ok !== true) throw new Error('Контроллер не подтвердил запуск сканирования.');
        context.hardwareActionNotice(
          'Сканирование поставлено в очередь. Результаты обновятся автоматически.',
        );
      }),
    );

    byId<HTMLFormElement>('user-form').addEventListener('submit', async (event) => {
      event.preventDefault();
      await withBusy(event.currentTarget as HTMLFormElement, async () => {
        const sessionVersion = state.sessionVersion;
        const username = value('user-username');
        if (!username) throw new Error('Логин не может быть пустым.');
        const payload: { username: string; currentPassword: string; newPassword?: string } = {
          username,
          currentPassword: byId<HTMLInputElement>('user-current-password').value,
        };
        if (checked('user-change-password')) {
          if (
            byId<HTMLInputElement>('user-new-password').value !==
            byId<HTMLInputElement>('user-confirm-password').value
          )
            throw new Error('Новые пароли не совпадают.');
          payload.newPassword = byId<HTMLInputElement>('user-new-password').value;
        } else if (username === state.config!.user.username)
          throw new Error('Измените логин или выберите смену пароля.');
        await post('/user', { ...payload, expectedBootId: state.config?.expectedBootId });
        if (!currentSession(sessionVersion)) return;
        context.showLogin('Учётные данные сохранены. Войдите с новым логином и паролем.', username);
      });
    });

    byId<HTMLButtonElement>('time-from-browser').addEventListener('click', fillBrowserTime);

    byId<HTMLFormElement>('manual-time-form').addEventListener('submit', async (event) => {
      event.preventDefault();
      await withBusy(event.currentTarget as HTMLFormElement, async () => {
        const sessionVersion = state.sessionVersion;
        const unixTime = Math.floor(
          new Date(byId<HTMLInputElement>('manual-time').value).getTime() / 1000,
        );
        if (!Number.isFinite(unixTime)) throw new Error('Укажите корректную дату и время.');
        await post('/time', {
          unixTime,
          timezone: state.config!.time.timezone,
          expectedBootId: state.config!.expectedBootId,
        });
        if (!currentSession(sessionVersion)) return;
        notice(
          'Время контроллера установлено. При включённом NTP оно будет уточнено сервером времени.',
          'success',
        );
        context.pollStatus();
      });
    });

    byId<HTMLButtonElement>('reboot').addEventListener('click', async (event) => {
      const button = event.currentTarget as HTMLButtonElement;
      const sessionVersion = state.sessionVersion;
      if (
        !(await confirmAction(
          button,
          'Перезагрузить ESP32? Соединение временно прервётся. Несохранённые изменения не будут применены.',
          'Перезагрузить',
        ))
      )
        return;
      button.disabled = true;
      try {
        await requestReboot(
          'Команда перезагрузки принята. Дождитесь запуска контроллера и войдите снова.',
        );
      } catch (cause) {
        const error = serviceError(cause);
        if (currentSession(sessionVersion)) notice(error.message, 'error');
      } finally {
        button.disabled = false;
      }
    });

    byId<HTMLButtonElement>('factory-reset').addEventListener('click', async (event) => {
      const button = event.currentTarget as HTMLButtonElement;
      const sessionVersion = state.sessionVersion;
      const expectedBootId = state.config?.expectedBootId;
      if (
        !(await confirmAction(
          button,
          'Сбросить ПЛК до заводских настроек? Настройки сети, MQTT, учётной записи и контроллеров будут удалены. ПЛК перезагрузится.',
          'Сбросить',
          true,
        ))
      )
        return;

      button.disabled = true;
      button.setAttribute('aria-busy', 'true');
      try {
        if (!currentSession(sessionVersion)) return;
        const response = await post('/config/factory-reset', { confirm: true, expectedBootId });
        if (!currentSession(sessionVersion)) return;
        if (response.ok !== true || response.rebootRequired !== true)
          throw new Error('ПЛК не подтвердил сброс и перезагрузку.');

        const embedded = document.documentElement.dataset.fcplcnHubEmbedded === 'true';
        context.showLogin(
          embedded
            ? 'Сброс принят. ПЛК перезагружается. Для повторной привязки удалите прежнюю запись ПЛК из хаба и добавьте его через «Новые устройства».'
            : 'Сброс принят. После перезагрузки подключитесь к ПЛК и войдите как admin с пустым паролем.',
          'admin',
        );
      } catch (cause) {
        const error = serviceError(cause);
        if (currentSession(sessionVersion)) notice(error.message, 'error');
      } finally {
        button.disabled = false;
        button.removeAttribute('aria-busy');
      }
    });

    window.addEventListener('beforeunload', (event) => {
      if (!state.authenticated || !state.dirty.size) return;
      event.preventDefault();
      event.returnValue = '';
    });

    document.addEventListener('visibilitychange', () => {
      context.updateHardwarePolling();
      context.updateControllersPolling();
      if (!document.hidden) context.pollStatus();
    });

    text(
      'browser-timezone',
      `Дата и время вводятся в часовом поясе браузера: ${Intl.DateTimeFormat().resolvedOptions().timeZone}.`,
    );

    fillBrowserTime();

    for (const heading of document.querySelectorAll<HTMLElement>('[data-card-icon]'))
      iconHeading(
        heading,
        heading.textContent,
        heading.dataset.cardIcon!,
        heading.tagName === 'H3',
      );

    context.initializeFirmwareUI();
    context.bindRs485Settings();
    context.updateControls();

    const initialSessionVersion = state.sessionVersion;

    // Keep the login form out of a restored editor until the PLC answers the session check.
    if (!window.location.hash) byId('login-view').hidden = false;

    api('/config', {}, false)
      .then((config) => {
        if (initialSessionVersion === state.sessionVersion) context.showApp(config);
      })
      .catch((error) => {
        if (initialSessionVersion === state.sessionVersion)
          context.showLogin(error.status === 401 ? '' : error.message);
      });
  }

  return {
    confirmAction,
    mergedConfig,
    withBusy,
    saveConfig,
    requestReboot,
    saveHardware,
    fillBrowserTime,
    start,
  };
}
