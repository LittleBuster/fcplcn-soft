/**
 * @file security.ts
 * @brief Autonomous alarm configuration, authorized iButton keys and zone visuals.
 */
import type * as T from './types.ts';
import { serviceError } from './errors.ts';
const securitySensorTypes = new Map([
  ['reed', { label: 'Дверь · геркон', icon: 'door' }],
  ['window', { label: 'Окно · геркон', icon: 'window' }],
  ['hatch', { label: 'Люк · геркон', icon: 'hatch' }],
  ['motion', { label: 'Движение · замыкание при сработке', icon: 'motion' }],
]);

/** @brief Check that a sensor has a supported alarm icon and label. */
export function validSecuritySensorType(type: string) {
  return securitySensorTypes.has(type);
}

/** @brief Resolve the zone icon for its type and state. */
export function securitySensorIcon(type: string) {
  return securitySensorTypes.get(type)?.icon || 'door';
}

/** @brief Configure alarm inputs, arming delays and authorized keys. */
export function createSecurityUI(context: T.UI) {
  const { state, controllers } = context;
  const byId = context.byId;
  const element = context.hardwareElement;
  const model = () => controllers.find((entry) => entry.isSecurity)!;
  const commonFields = {
    sirenRelayId: 'security-siren',
    readerPortId: 'security-reader',
    exitDelaySeconds: 'security-exit-delay',
    entryDelaySeconds: 'security-entry-delay',
  };
  let scanToken = 0;
  /** @brief Copy only saved common settings, excluding armed/alarm runtime flags. */
  function securityCommonSettings(source?: T.Security | null) {
    return {
      sirenRelayId: source?.sirenRelayId || '',
      readerPortId: source?.readerPortId || '',
      exitDelaySeconds: Number(source?.exitDelaySeconds ?? 30),
      entryDelaySeconds: Number(source?.entryDelaySeconds ?? 15),
      keys: (source?.keys || []).map(({ id, name, address }) => ({ id, name, address })),
    };
  }
  /** @brief Check the complete wire-order DS1990A ROM including its Dallas CRC byte. */
  function validIbuttonAddress(address: string) {
    if (typeof address !== 'string' || !/^01[0-9a-f]{14}$/i.test(address)) return false;
    let crc = 0;
    for (let index = 0; index < 16; index += 2) {
      let part = parseInt(address.slice(index, index + 2), 16);
      for (let bit = 0; bit < 8; bit++) {
        const mixed = (crc ^ part) & 1;
        crc >>= 1;
        if (mixed) crc ^= 0x8c;
        part >>= 1;
      }
    }
    return crc === 0;
  }
  /** @brief Accept keys only from a completed, successful search, including on older PLCs. */
  function enrollmentAddresses(scan?: T.KeyScan | null) {
    return scan?.complete && !scan.busy && !scan.error
      ? scan.addresses.filter(validIbuttonAddress).map((address) => address.toLowerCase())
      : [];
  }
  /** @brief Mark the alarm draft dirty and refresh the controller view. */
  function changed() {
    context.dirty('security');
    context.renderControllers();
  }
  for (const [field, id] of Object.entries(commonFields) as [keyof typeof commonFields, string][])
    byId(id).addEventListener('change', () => {
      const entry = model();
      if (!entry.common) return;
      const value = byId<HTMLInputElement | HTMLSelectElement>(id).value;
      if (field === 'entryDelaySeconds' || field === 'exitDelaySeconds')
        entry.common[field] = Number(value);
      else entry.common[field] = value;
      if (field === 'readerPortId') {
        entry.scan = null;
        ++scanToken;
      }
      changed();
    });
  /** @brief Discover a contact key asynchronously without modifying the configured reader binding. */
  async function scanKey() {
    const entry = model(),
      portId = entry.common?.readerPortId;
    if (!portId || entry.snapshot?.armed || state.controllersBusy) return;
    const token = ++scanToken,
      sessionVersion = state.sessionVersion;
    entry.scan = { busy: true, complete: false, addresses: [], error: '' };
    context.renderControllers();
    try {
      let refresh = true;
      do {
        if (
          token !== scanToken ||
          sessionVersion !== state.sessionVersion ||
          !state.authenticated ||
          entry.common?.readerPortId !== portId
        )
          return;
        const response = await context.post('/controllers/security/scan', { portId, refresh });
        if (token !== scanToken || sessionVersion !== state.sessionVersion || !state.authenticated)
          return;
        if (
          typeof response.busy !== 'boolean' ||
          typeof response.complete !== 'boolean' ||
          !Array.isArray(response.addresses) ||
          response.addresses.length > 16 ||
          response.addresses.some((address) => !validIbuttonAddress(address))
        )
          throw new Error('Считыватель вернул неверные данные поиска iButton.');
        entry.scan = response;
        context.renderControllers();
        if (!response.busy) break;
        refresh = false;
        await new Promise((resolve) => window.setTimeout(resolve, 250));
      } while (true);
    } catch (cause) {
      const error = serviceError(cause);
      if (token === scanToken && sessionVersion === state.sessionVersion) {
        entry.scan = { busy: false, complete: true, addresses: [], error: error.message };
        context.renderControllers();
      }
    }
  }
  byId<HTMLButtonElement>('security-key-scan').addEventListener('click', scanKey);
  byId<HTMLSelectElement>('security-key-address').addEventListener('change', () =>
    context.renderControllers(),
  );
  byId<HTMLInputElement>('security-key-name').addEventListener('input', () =>
    context.renderControllers(),
  );
  byId<HTMLButtonElement>('security-key-add').addEventListener('click', () => {
    const entry = model(),
      address = byId<HTMLSelectElement>('security-key-address').value.toLowerCase(),
      name = byId<HTMLInputElement>('security-key-name').value.trim();
    if (
      !entry.common ||
      !enrollmentAddresses(entry.scan).includes(address) ||
      !name ||
      entry.common.keys.length >= 16 ||
      entry.common.keys.some((key) => key.address.toLowerCase() === address) ||
      entry.snapshot?.armed
    )
      return;
    entry.common.keys.push({ id: `key-${address}`, name, address });
    byId<HTMLInputElement>('security-key-name').value = '';
    changed();
  });
  /** @brief Check assigned contacts, delays and authorized reader keys. */
  function validateSecuritySettings(entry: T.ItemModel, items: T.Item[], claims: T.Claim[]) {
    const common = securityCommonSettings(entry.common);
    if (
      !(['exitDelaySeconds', 'entryDelaySeconds'] as const).every(
        (key) => Number.isInteger(common[key]) && common[key] >= 0 && common[key] <= 300,
      )
    )
      throw new Error('Задержки входа и выхода должны быть целыми от 0 до 300 секунд.');
    if (
      (common.sirenRelayId && !entry.snapshot!.ports.relays.includes(common.sirenRelayId)) ||
      (common.readerPortId && !entry.snapshot!.ports.sensors.includes(common.readerPortId))
    )
      throw new Error('Выберите доступные сирену и считыватель.');
    const uses = [
      { id: common.sirenRelayId, owner: 'siren' },
      { id: common.readerPortId, owner: 'reader' },
      ...items.map((item) => ({ id: item.inputId, owner: item.id })),
    ].filter((use) => use.id);
    if (
      new Set(uses.map((use) => use.id)).size !== uses.length ||
      uses.some((use) => claims.some((claim) => claim.portId === use.id))
    )
      throw new Error('Порт уже используется другим контроллером или датчиком.');
    if (
      items.some(
        (item) =>
          !entry.snapshot!.ports.inputs.includes(item.inputId) ||
          !validSecuritySensorType(item.sensorType) ||
          typeof item.entryDelay !== 'boolean',
      )
    )
      throw new Error('Проверьте входы и типы датчиков охраны.');
    if (
      common.keys.length > 16 ||
      common.keys.some(
        (key) =>
          !key.name.trim() ||
          new TextEncoder().encode(key.name).length > 64 ||
          !validIbuttonAddress(key.address),
      ) ||
      new Set(common.keys.map((key) => key.address.toLowerCase())).size !== common.keys.length
    )
      throw new Error('Проверьте имена и уникальные серийные номера ключей iButton.');
  }
  /** @brief Send an explicit armed target and wait for PLC confirmation before changing the visual. */
  function setSecurityArmed() {
    const entry = model(),
      saved = entry.snapshot;
    if (
      !entry.fresh ||
      !saved ||
      entry.uncertain.has('armed') ||
      (!saved.armed && state.dirty.has('security'))
    )
      return;
    const target = !saved.armed;
    context.controllerCommand(entry, 'armed', 'armed', async (sessionVersion) => {
      try {
        if (saved.expectedConnectionGeneration !== entry.snapshot?.expectedConnectionGeneration)
          throw new Error('Связь с ПЛК изменилась. Обновите состояние охраны.');
        const response = await context.post('/controllers/security/armed', {
          value: target,
          ...(saved.commandRevisionVersion === 1 && { baseRevision: saved.revision }),
          expectedBootId: saved.expectedBootId,
          expectedConnectionGeneration: saved.expectedConnectionGeneration,
        });
        if (!state.authenticated || sessionVersion !== state.sessionVersion) return;
        if (response.ok !== true) throw new Error('PLC не подтвердил изменение охраны.');
        context.acceptControllerSnapshot(entry, response);
        context.controllerNotice(entry, target ? 'Охрана поставлена.' : 'Охрана снята.', 'success');
      } catch (cause) {
        const error = serviceError(cause);
        entry.uncertain.add('armed');
        throw error;
      }
    });
  }
  /** @brief Distinguish reader contact and release from the outcome of the last key command. */
  function renderReader(entry: T.ItemModel) {
    const saved = entry.fresh ? entry.snapshot : null;
    const reader = saved?.reader;
    const readerError =
      reader?.available || saved?.readerPortId ? context.errorMessage(reader?.error) : '';
    const enrolling = saved && (entry.scan?.busy || saved.enrollmentRemainingSeconds > 0);
    let status = 'Считыватель: нет данных';
    if (readerError) status = `Считыватель: ${readerError}`;
    else if (enrolling) status = 'Добавление ключа · управление охраной ключом приостановлено';
    else if (reader?.available) {
      if (reader.waitingForRelease)
        status = reader.present
          ? 'Уберите ключ. Для следующей команды дождитесь готовности и приложите его снова.'
          : 'Считыватель проверяет снятие ключа…';
      else if (reader.present)
        status = reader.waitingForRelease === false ? 'Считывается ключ…' : 'Ключ приложен';
      else status = 'Считыватель готов';
    } else if (saved && !saved.readerPortId) status = 'Считыватель: порт не настроен';
    if (saved?.hubSync?.version === 1)
      status += saved.hubSync.connected
        ? saved.hubSync.busy
          ? ' · хаб занят'
          : ' · таблетка управляет охраной всего дома'
        : ' · автономно: таблетка управляет только этим PLC';
    const line = byId('security-reader-status');
    line.className = readerError ? 'field-error' : 'hint';
    line.textContent = status;
    const error = byId('security-key-error');
    const reason = context.errorMessage(saved?.lastKeyError);
    const message = reason ? `Последняя попытка с ключом: ${reason}` : '';
    if (error.textContent !== message) error.textContent = message;
    error.hidden = !message;
  }
  /** @brief Render common controls and one confirmed alarm-level action before the sensor cards. */
  function renderSecurity(entry: T.ItemModel, claims: T.Claim[]) {
    const common = entry.common || securityCommonSettings(),
      saved = entry.snapshot,
      armed = saved?.armed === true;
    let visual = byId('security-arm-visual').firstElementChild as HTMLElement | null;
    if (!visual) {
      visual = context.createControllerVisual({ interactive: true, onActivate: setSecurityArmed });
      visual.dataset.securityArmed = '';
      byId('security-arm-visual').append(visual);
    }
    const known =
      entry.fresh && saved && typeof saved.armed === 'boolean' && !entry.uncertain.has('armed');
    const labels: Record<string, string> = {
      disarmed: 'Охрана снята',
      exit_delay: 'Время на выход',
      armed: 'Под охраной',
      entry_delay: 'Время на снятие',
      alarm: 'Тревога',
    };
    const tile = byId('security-tile-status');
    tile.textContent = !entry.fresh
      ? 'Нет связи'
      : !saved?.enabled
        ? 'Модуль выключен'
        : labels[saved.phase] || 'Нет данных';
    tile.className = `badge ${!entry.fresh ? 'state-unknown' : saved?.phase === 'alarm' || saved?.inhibited ? 'state-error' : saved?.phase === 'entry_delay' ? 'security-entry-badge' : saved?.armed ? 'state-on' : 'state-off'}`;
    const tileAlarm = Boolean(entry.fresh && saved?.phase === 'alarm'),
      tileCard = document.querySelector<HTMLButtonElement>('[data-controller-id="security"]')!;
    tileCard.classList.toggle('security-alarm', tileAlarm);
    tileCard
      .querySelector<SVGElement>('.tile-icon use')!
      .setAttribute('href', tileAlarm ? '#icon-security-alarm' : '#icon-security');
    const phase = known ? saved.phase : 'unknown';
    const pending =
      state.controllersAction?.controllerId === 'security' &&
      state.controllersAction?.kind === 'armed';
    context.renderControllerVisual(visual, {
      icon: phase === 'alarm' ? 'security-alarm' : 'security',
      tone: 'security',
      state: !known
        ? 'unknown'
        : saved.phase === 'alarm' || saved.inhibited
          ? 'error'
          : armed
            ? 'on'
            : 'off',
      pressed: known ? armed : 'mixed',
      pending,
      disabled:
        !known ||
        state.controllersBusy ||
        !context.controllersActive() ||
        (!armed && (!saved.readyToArm || state.dirty.has('security'))),
      label: known
        ? armed
          ? phase === 'alarm'
            ? 'Тревога. Нажмите, чтобы снять охрану'
            : 'Снять охрану'
          : 'Поставить на охрану'
        : 'Состояние охраны неизвестно',
      caption: labels[phase] || 'Нет данных',
      detail: pending
        ? 'Ожидаем подтверждения PLC'
        : !known
          ? 'Обновите состояние'
          : saved.remainingSeconds > 0
            ? `Осталось ${saved.remainingSeconds} с`
            : !armed && state.dirty.has('security')
              ? 'Сначала сохраните настройки'
              : !armed && saved.armBlockReason
                ? saved.armBlockReason
                : armed
                  ? 'Нажмите щит, чтобы снять охрану'
                  : 'Нажмите щит, чтобы поставить на охрану',
    });
    visual.dataset.phase = phase;
    const error = byId('security-arm-error');
    error.textContent = context.errorMessage(saved?.error);
    error.hidden = !error.textContent;
    context.controllerOptions(
      byId<HTMLSelectElement>('security-siren'),
      saved?.ports.relays || [],
      common.sirenRelayId,
      entry,
      'siren',
      claims,
      true,
    );
    context.controllerOptions(
      byId<HTMLSelectElement>('security-reader'),
      saved?.ports.sensors || [],
      common.readerPortId,
      entry,
      'reader',
      claims,
      true,
    );
    for (const [field, id] of Object.entries(commonFields) as [
      keyof typeof commonFields,
      string,
    ][]) {
      const control = byId<HTMLInputElement | HTMLSelectElement>(id);
      if (control.value !== String(common[field])) control.value = String(common[field]);
      control.disabled = armed || state.controllersBusy;
    }
    byId<HTMLButtonElement>('security-save').disabled ||= armed;
    byId<HTMLButtonElement>('security-add').disabled ||= armed;
    renderReader(entry);
    const scan = entry.scan,
      select = byId<HTMLSelectElement>('security-key-address'),
      chosen = select.value;
    const addresses = enrollmentAddresses(scan);
    if (select.dataset.addresses !== JSON.stringify(addresses)) {
      select.replaceChildren(
        new Option(addresses.length ? 'Выберите найденный ключ' : 'Сначала найдите ключ', ''),
      );
      for (const address of addresses) {
        select.add(new Option(address.toUpperCase(), address));
      }
      select.dataset.addresses = JSON.stringify(addresses);
      if (addresses.includes(chosen)) select.value = chosen;
    }
    for (const option of select.options)
      if (option.value)
        option.disabled = common.keys.some((key) => key.address.toLowerCase() === option.value);
    select.disabled = armed || state.controllersBusy || !addresses.length;
    byId<HTMLInputElement>('security-key-name').disabled = armed || state.controllersBusy;
    byId<HTMLButtonElement>('security-key-scan').disabled =
      armed || state.controllersBusy || !common.readerPortId || scan?.busy === true;
    byId<HTMLButtonElement>('security-key-scan').textContent = scan?.busy ? 'Поиск…' : 'Найти ключ';
    byId<HTMLButtonElement>('security-key-add').disabled =
      armed ||
      state.controllersBusy ||
      common.keys.length >= 16 ||
      !byId<HTMLInputElement>('security-key-name').value.trim() ||
      !addresses.includes(select.value) ||
      common.keys.some((key) => key.address.toLowerCase() === select.value);
    byId('security-key-scan-status').textContent = scan?.busy
      ? 'Идёт поиск iButton…'
      : scan?.error || scan?.complete
        ? scan?.error || addresses.length
          ? scan?.error || `Найдено ключей: ${addresses.length}`
          : 'Ключ не найден. Приложите его и повторите поиск.'
        : 'Поиск доступен при снятой охране.';
    if (entry.fresh && saved && saved.enrollmentRemainingSeconds > 0)
      byId('security-key-scan-status').textContent +=
        ` Режим добавления: ещё ${saved.enrollmentRemainingSeconds} с. Постановка ключом временно приостановлена.`;
    const keys = byId('security-keys-list');
    keys.replaceChildren();
    if (!common.keys.length)
      keys.append(element('p', 'muted', 'Разрешённые ключи ещё не добавлены.'));
    for (const key of common.keys) {
      const row = element('div', 'security-key-row'),
        copy = element('div');
      copy.append(element('strong', '', key.name), element('code', '', key.address.toUpperCase()));
      const remove = element('button', 'socket-remove', 'Удалить');
      remove.type = 'button';
      remove.dataset.securityKeyRemove = key.id;
      remove.disabled = armed || state.controllersBusy;
      remove.addEventListener('click', () => {
        if (!entry.common) return;
        entry.common.keys = entry.common.keys.filter((item) => item.id !== key.id);
        changed();
      });
      row.append(copy, remove);
      keys.append(row);
    }
  }
  /** @brief Build the type, input and entry delay controls for one alarm sensor. */
  function createSecurityCard(entry: T.ItemModel, item: T.Item) {
    const card = element('article', 'socket-card security-zone-card');
    card.dataset.securityId = item.id;
    const visual = context.createControllerVisual();
    visual.dataset.securityVisual = '';
    const heading = element('div', 'socket-card-header'),
      remove = element('button', 'socket-remove', 'Удалить');
    remove.type = 'button';
    remove.dataset.securityRemove = item.id;
    remove.addEventListener('click', () => {
      if (state.controllersBusy || entry.snapshot?.armed) return;
      entry.draft = entry.draft.filter((row) => row.id !== item.id);
      changed();
    });
    heading.append(element('span', 'socket-number'), remove);
    card.append(visual, heading);
    for (const [field, label, tag] of [
      ['name', 'Название', 'input'],
      ['inputId', 'Цифровой вход', 'select'],
      ['sensorType', 'Тип датчика', 'select'],
    ] as const) {
      const input = element(tag);
      input.id = `security-${item.id}-${field}`;
      input.dataset.securityField = field;
      if (field === 'name' && input instanceof HTMLInputElement) {
        input.maxLength = 64;
        input.required = true;
      }
      if (field === 'sensorType' && input instanceof HTMLSelectElement) {
        for (const [type, { label }] of securitySensorTypes) input.add(new Option(label, type));
      }
      const caption = element('label', '', label);
      caption.htmlFor = input.id;
      input.addEventListener(field === 'name' ? 'input' : 'change', () => {
        const draft = entry.draft.find((row) => row.id === item.id);
        if (draft) {
          draft[field] = input.value;
          changed();
        }
      });
      card.append(caption, input);
    }
    const label = element('label', 'checkbox-field'),
      delay = element('input');
    delay.type = 'checkbox';
    delay.dataset.securityField = 'entryDelay';
    delay.addEventListener('change', () => {
      const draft = entry.draft.find((row) => row.id === item.id);
      if (draft) {
        draft.entryDelay = delay.checked;
        changed();
      }
    });
    label.append(delay, element('span', '', 'Задержка входа'));
    card.append(label, element('p', 'hint security-zone-level'));
    return card;
  }
  /** @brief Display current contact state and any latched alarm for one zone. */
  function renderSecurityCard(
    card: HTMLElement,
    entry: T.ItemModel,
    item: T.Item,
    claims: T.Claim[],
  ) {
    context.controllerOptions(
      card.querySelector<HTMLSelectElement>('[data-security-field="inputId"]')!,
      entry.snapshot?.ports.inputs || [],
      item.inputId,
      entry,
      item.id,
      claims,
    );
    const saved = entry.snapshot?.items.find((row) => row.id === item.id),
      bound =
        saved &&
        (['inputId', 'sensorType', 'entryDelay'] as const).every((key) => saved[key] === item[key]);
    const known =
      entry.fresh && bound && saved.available === true && typeof saved.active === 'boolean';
    const active = known && saved.active;
    const latched =
      entry.fresh &&
      bound &&
      entry.snapshot!.enabled === true &&
      entry.snapshot!.armed === true &&
      saved.latched === true;
    const zoneState = active || latched ? 'alarm' : known ? 'normal' : 'unknown';
    card.dataset.securityZoneState = zoneState;
    const caption = !bound
      ? 'Назначение не сохранено'
      : active
        ? 'Сработка'
        : latched
          ? 'Сработал ранее'
          : known
            ? 'Норма'
            : 'Нет данных';
    context.renderControllerVisual(card.querySelector<HTMLElement>('[data-security-visual]')!, {
      icon: securitySensorIcon(item.sensorType),
      tone: 'security',
      state: zoneState === 'alarm' ? 'error' : zoneState === 'normal' ? 'on' : 'unknown',
      caption,
      number: `#${entry.draft.findIndex((row) => row.id === item.id) + 1}`,
      detail:
        item.sensorType === 'motion'
          ? 'Норма: разомкнут · тревога: замкнут'
          : 'Норма: замкнут · тревога: разомкнут',
    });
    card.querySelector<HTMLSelectElement>('[data-security-field="sensorType"]')!.value =
      item.sensorType;
    card.querySelector<HTMLInputElement>('[data-security-field="entryDelay"]')!.checked =
      item.entryDelay;
    for (const input of card.querySelectorAll<HTMLInputElement>('input,select'))
      input.disabled = state.controllersBusy || !!entry.snapshot?.armed;
    card.querySelector<HTMLButtonElement>('[data-security-remove]')!.disabled =
      state.controllersBusy || !!entry.snapshot?.armed;
    card.querySelector<HTMLElement>('.security-zone-level')!.textContent = !bound
      ? 'Сохраните назначение датчика'
      : !known
        ? context.errorMessage(saved?.error) || 'Ожидание достоверного входа'
        : [
            typeof saved.inputLevel === 'boolean' ? (saved.inputLevel ? 'HIGH' : 'LOW') : '',
            typeof saved.closed === 'boolean' ? (saved.closed ? 'замкнут' : 'разомкнут') : '',
            item.entryDelay ? 'с задержкой входа' : '',
          ]
            .filter(Boolean)
            .join(' · ');
  }
  return {
    securityCommonSettings,
    validIbuttonAddress,
    validateSecuritySettings,
    renderSecurity,
    createSecurityCard,
    renderSecurityCard,
    setSecurityArmed,
  };
}
