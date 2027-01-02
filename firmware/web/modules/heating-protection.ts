/**
 * @file heating-protection.ts
 * @brief Boiler protection settings and confirmed PLC status.
 */
import type * as T from './types.ts';
export const defaults = {
  targetC: 0,
  deltaC: 10,
  delaySeconds: 300,
  restartOffSeconds: 5,
  restart: false,
  notify: false,
};
const fields = {
  targetC: 'target',
  deltaC: 'delta',
  delaySeconds: 'delay',
  restartOffSeconds: 'restart-off',
  restart: 'restart',
  notify: 'notify',
};
const states: Record<string, string> = {
  off: 'Защита котла выключена',
  idle: 'Ожидает запроса тепла',
  'sensor-unavailable': 'Датчик подачи недоступен',
  'power-off': 'Отключена фаза · проверка нагрева приостановлена',
  'power-unavailable': 'Питание не подтверждено · проверка нагрева приостановлена',
  waiting: 'Ожидает нагрева подачи',
  normal: 'Температура подачи в норме',
  alarm: 'Авария котла · подача не нагревается',
};
const restartStates: Record<string, string> = {
  idle: 'Автоперезапуск готов',
  pulsing: 'Реле перезапуска включено',
  attempted: 'Попытка перезапуска завершена',
  unavailable: 'Перезапуск недоступен',
};
const celsius = new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 3 });
const inRange = (value: number, min: number, max: number) =>
  Number.isFinite(value) && value >= min && value <= max;
const wholeSeconds = (value: number, min: number, max: number) =>
  Number.isInteger(value) && inRange(value, min, max);
const numericValue = (value: unknown) => (value === '' ? NaN : Number(value));
const localPowerLineId = /^[a-zA-Z0-9_-]{1,32}$/;
const remotePowerLineId = /^fcplcn-[a-zA-Z0-9_-]{1,97}\/[a-zA-Z0-9_-]{1,32}$/;
const localPowerGroup = 'На этом контроллере';
const remotePowerGroup = 'На других контроллерах';

/** @brief Select unique remote power lines with usable hub identifiers. */
export function remotePowerCatalogue(value: unknown) {
  const entries = new Map<string, Pick<T.Remote, 'name' | 'id' | 'deviceName'>>();
  for (const row of Array.isArray(value) ? value : []) {
    if (
      row &&
      typeof row.id === 'string' &&
      remotePowerLineId.test(row.id) &&
      typeof row.name === 'string' &&
      typeof row.deviceName === 'string'
    )
      entries.set(row.id, { id: row.id, name: row.name, deviceName: row.deviceName });
  }
  return [...entries.values()];
}

/** @brief Make the saved snapshot and the editable form comparable in a stable field order. */
export function boilerProtectionSettings(settings: T.ProtectionDraft) {
  const result: T.Protection = {
    targetC: numericValue(settings.targetC),
    deltaC: numericValue(settings.deltaC),
    delaySeconds: numericValue(settings.delaySeconds),
    restartOffSeconds: numericValue(settings.restartOffSeconds),
    restart: settings.restart,
    notify: settings.notify,
  };
  if (Object.hasOwn(settings, 'powerLineId')) result.powerLineId = settings.powerLineId;
  return result;
}

/** @brief Detect protection settings that differ from firmware defaults. */
export function usesBoilerProtectionSettings(settings: T.Protection) {
  return (
    settings &&
    (Object.keys(defaults) as (keyof typeof defaults)[]).some(
      (field) => settings[field] !== defaults[field],
    )
  );
}

/** @brief Validate portable settings as well as a proposed change to the live controller. */
export function boilerProtectionSettingsError(config: T.Heating) {
  if (!Object.hasOwn(config, 'boilerProtection')) return '';
  const settings = config.boilerProtection;
  if (
    !settings ||
    Object.keys(settings).some(
      (field) => !Object.hasOwn(fields, field) && field !== 'powerLineId',
    ) ||
    typeof settings.restart !== 'boolean' ||
    typeof settings.notify !== 'boolean'
  )
    return 'Проверьте параметры защиты котла.';
  if (
    Object.hasOwn(settings, 'powerLineId') &&
    (typeof settings.powerLineId !== 'string' ||
      (settings.powerLineId &&
        !localPowerLineId.test(settings.powerLineId) &&
        !remotePowerLineId.test(settings.powerLineId)))
  )
    return 'Выберите линию питания котла.';
  if (settings.targetC !== 0 && !inRange(settings.targetC, 5, 125))
    return 'Укажите целевую температуру от 5 до 125 °C или 0 для отключения защиты.';
  if (
    !inRange(settings.deltaC, 0.5, 50) ||
    (settings.targetC > 0 && settings.deltaC >= settings.targetC)
  )
    return 'Укажите отклонение от 0,5 до 50 °C. Оно должно быть меньше заданной температуры.';
  if (!wholeSeconds(settings.delaySeconds, 10, 3600))
    return 'Укажите время ожидания нагрева от 10 до 3600 с.';
  if (!wholeSeconds(settings.restartOffSeconds, 1, 60))
    return 'Укажите время отключения питания от 1 до 60 с.';
  if (settings.targetC > 0 && !config.supplyMeteoId)
    return 'Для защиты котла назначьте датчик подачи.';
  if (settings.restart && (settings.targetC === 0 || !config.restartRelayId))
    return 'Для автоперезапуска задайте температуру защиты и назначьте реле перезапуска.';
  return '';
}

/** @brief Check the protection and restart state names supplied by the PLC. */
export function validBoilerProtectionStatus(snapshot: T.Snapshot) {
  return (
    (!Object.hasOwn(snapshot, 'boilerProtection') ||
      (Object.hasOwn(states, snapshot.boilerProtectionState) &&
        typeof snapshot.boilerProtectionAlarm === 'boolean' &&
        Object.hasOwn(restartStates, snapshot.boilerProtectionRestartState))) &&
    (!Object.hasOwn(snapshot, 'boilerProtectionAvailable') ||
      typeof snapshot.boilerProtectionAvailable === 'boolean')
  );
}

/** @brief Bind threshold, restart and power-line edits to the heating draft. */
export function bindBoilerProtection(
  model: T.HeatingModel,
  byId: T.UI['byId'],
  editHeating: (model: T.HeatingModel, field: 'boilerProtection', value: T.ProtectionDraft) => void,
) {
  for (const [field, id] of Object.entries(fields) as [keyof typeof fields, string][]) {
    const input = byId<HTMLInputElement>(`heating-protection-${id}`);
    const isCheckbox = input.type === 'checkbox';
    input.addEventListener(isCheckbox ? 'change' : 'input', () => {
      if (!model.loaded || !model.draft.boilerProtection) return;
      const settings = {
        ...model.draft.boilerProtection,
        [field]: isCheckbox ? input.checked : input.value,
      };
      if (
        field === 'restart' &&
        !settings.restart &&
        !wholeSeconds(numericValue(settings.restartOffSeconds), 1, 60)
      )
        settings.restartOffSeconds = model.snapshot!.boilerProtection!.restartOffSeconds;
      editHeating(model, 'boilerProtection', settings);
    });
  }
  const powerLine = byId<HTMLSelectElement>('heating-protection-power-line');
  powerLine.addEventListener('change', () => {
    if (!model.loaded || !model.draft.boilerProtection || powerLine.disabled) return;
    editHeating(model, 'boilerProtection', {
      ...model.draft.boilerProtection,
      powerLineId: powerLine.value,
    });
  });
}

/** @brief Present alarm and restart progress using confirmed readings only. */
function renderProtectionStatus(model: T.HeatingModel, byId: T.UI['byId'], supported: boolean) {
  const live = byId('heating-protection-live');
  live.hidden = !supported;
  if (!supported) return;
  const { snapshot, fresh } = model;
  if (!snapshot?.boilerProtection) return;
  const state = fresh ? snapshot.boilerProtectionState : 'unknown';
  const alarm = fresh && (snapshot.boilerProtectionAlarm || state === 'alarm');
  const status = byId('heating-protection-status');
  const message =
    state === 'unknown'
      ? 'Нет свежих данных о защите котла'
      : alarm && state !== 'alarm'
        ? `${states[state]} · тревога сохраняется`
        : states[state];
  if (status.textContent !== message) status.textContent = message;
  status.dataset.state = state;
  status.dataset.alarm = String(alarm);
  const restart = byId('heating-protection-restart-status');
  const restartState = fresh ? snapshot.boilerProtectionRestartState : 'unknown';
  const powerBlocked = state === 'power-off' || state === 'power-unavailable';
  const restartMessage =
    powerBlocked && (restartState === 'idle' || restartState === 'unavailable')
      ? 'Перезапуск приостановлен до подтверждения всех фаз'
      : fresh
        ? restartStates[restartState]
        : 'Нет данных о перезапуске';
  restart.hidden = !snapshot.boilerProtection.restart && restartState !== 'pulsing';
  if (restart.textContent !== restartMessage) restart.textContent = restartMessage;
  restart.dataset.state = restartState;
}

/** @brief Reconcile protection controls with feature support and power sources. */
export function renderBoilerProtection(
  model: T.HeatingModel,
  { byId, groupedOptions }: T.UI,
  editingDisabled: boolean,
  localPowerLines: T.Reading[],
) {
  const supported = Boolean(model.snapshot?.boilerProtection);
  const draft = model.draft.boilerProtection;
  const form = byId<HTMLFieldSetElement>('heating-protection');
  const relaySupported = Object.hasOwn(model.snapshot || {}, 'restartRelayId');
  form.hidden = !supported && !relaySupported;
  form.disabled = editingDisabled;
  for (const settings of form.querySelectorAll<HTMLFieldSetElement>(
    '[data-boiler-protection-settings]',
  )) {
    settings.hidden = !supported;
    settings.disabled = !supported || !draft;
  }
  renderProtectionStatus(model, byId, supported);
  if (!supported) return;

  const settings: T.ProtectionDraft = draft || defaults;
  const powerLine = byId<HTMLSelectElement>('heating-protection-power-line');
  const powerSupported = Object.hasOwn(model.snapshot!.boilerProtection!, 'powerLineId');
  powerLine.parentElement!.hidden = !powerSupported;
  powerLine.disabled = !powerSupported || !draft;
  if (powerSupported) {
    const selected = settings.powerLineId || '';
    const options: T.OptionEntry[] = localPowerLines.map(({ id, name }) => ({
      id,
      label: name || id,
      group: localPowerGroup,
    }));
    for (const { id, name, deviceName } of model.remotePowerLines || []) {
      const [deviceId, lineId] = id.split('/');
      options.push({
        id,
        label: `${name || lineId} · ${deviceName || deviceId}`,
        group: remotePowerGroup,
      });
    }
    if (selected && !options.some(({ id }) => id === selected))
      options.push({
        id: selected,
        label: `${selected} · недоступна`,
        group: remotePowerLineId.test(selected) ? remotePowerGroup : localPowerGroup,
        disabled: true,
      });
    groupedOptions(powerLine, options, selected, 'Без проверки питания');
  }
  for (const [field, id] of Object.entries(fields) as [keyof typeof fields, string][]) {
    const input = byId<HTMLInputElement>(`heating-protection-${id}`);
    if (input.type === 'checkbox') input.checked = !!settings[field];
    else if (input.value !== String(settings[field])) input.value = String(settings[field]);
  }
  const offSeconds = byId<HTMLInputElement>('heating-protection-restart-off');
  offSeconds.parentElement!.hidden = !settings.restart;
  offSeconds.disabled = !settings.restart;
  const threshold = byId('heating-protection-threshold');
  const target = numericValue(settings.targetC);
  const delta = numericValue(settings.deltaC);
  const thresholdValid = inRange(target, 5, 125) && inRange(delta, 0.5, 50) && delta < target;
  const value = thresholdValid ? `${celsius.format(target - delta)} °C` : '—';
  if (threshold.textContent !== value) threshold.textContent = value;
}
