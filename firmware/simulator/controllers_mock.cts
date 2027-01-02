/**
 * @file controllers_mock.cts
 * @brief Model serialized controller operations and durable settings for desktop simulation.
 */
'use strict';
import type { SimRecord, SimModule, SimHardware } from './model.ts';
const { AsyncLocalStorage }: typeof import('node:async_hooks') = require('node:async_hooks');
const fs: typeof import('node:fs') = require('node:fs');
const path: typeof import('node:path') = require('node:path');
const crypto: typeof import('node:crypto') = require('node:crypto');
const {
  setTimeout: delay,
}: typeof import('node:timers/promises') = require('node:timers/promises');
const {
  canonicalBoardId,
  isKinconyBoardId,
  kinconySensorPorts,
} = require('./board_profiles_mock.cts');
const {
  createMeteoMock,
  defaultNtc,
  defaultRs485,
  defaultRs485Server,
  rs485ServerSettings,
  usesRs485,
  usesRs485Server,
  validModbusSource,
  validNtcSource,
  validRom,
  validRs485,
  validRs485Server,
} = require('./meteo_mock.cts');
const { createIrrigationMock, isRemoteTank, validateIrrigation } = require('./irrigation_mock.cts');
const { createTanksMock, validateTank } = require('./tanks_mock.cts');
const { createLeaksMock, leakWet, validateLeaks } = require('./leaks_mock.cts');
const { createPowerMock, remotePowerReference, validatePower } = require('./power_mock.cts');
const {
  defaultBoilerProtection,
  sameBoilerProtectionCriteria,
} = require('./boiler_protection_mock.cts');
const {
  backupHeating,
  createHeatingMock,
  emptyHeating,
  heatingFieldsMatch,
  heatingThermostatsExist,
  isHeatingProbe,
  usesHeating,
  validHeating,
  validHeatingProbeChanges,
} = require('./heating_mock.cts');
const {
  createThermostatsMock,
  remoteMeteoReference,
  thermostatSource,
} = require('./thermostats_mock.cts');
const {
  createSecurityMock,
  emptySecurity,
  securityInputLevel,
  validateSecurity,
} = require('./security_mock.cts');
const {
  validThermostatDurations,
  thermostatDurations,
  hasCustomThermostatDurations,
  withoutThermostatDurations,
} = require('./thermostat_policy.cts');

const buttonTargets = ['lights', 'sockets', 'thermostats', 'tanks', 'irrigation'];
const validButtonRs485 = (binding: SimRecord) =>
  binding &&
  Object.keys(binding).sort().join(',') === 'action,address,channel' &&
  Number.isInteger(binding.address) &&
  binding.address >= 1 &&
  binding.address <= 247 &&
  Number.isInteger(binding.channel) &&
  binding.channel >= 1 &&
  binding.channel <= 32 &&
  ['on', 'off', 'toggle'].includes(binding.action);
const sameButtonBinding = (a: SimRecord, b: SimRecord) =>
  a.id === b.id &&
  a.inputId === b.inputId &&
  a.targetDeviceId === b.targetDeviceId &&
  a.targetKind === b.targetKind &&
  a.targetItemId === b.targetItemId &&
  a.rs485?.address === b.rs485?.address &&
  a.rs485?.channel === b.rs485?.channel &&
  a.rs485?.action === b.rs485?.action;

// The mock has one durable store and operation queue for both controllers.
/** @brief Own the shared virtual resource catalog, request queue, and durable controller bundle. */
function createControllersMock({
  deviceId,
  hardware,
  statePath,
  boardId = canonicalBoardId,
  normalizeId = (id: string) => id,
  irrigationClock = Date.now,
  profile = () => undefined,
  hasRs485 = () => boardId === canonicalBoardId,
  uptimeMs = () => Math.floor(process.uptime() * 1000),
  waterUptimeMs = uptimeMs,
  readChipTemperature = () => null,
  exchangeRs485Coil,
}: {
  deviceId: string;
  hardware: SimHardware;
  statePath?: string;
  boardId?: string;
  normalizeId?: (id: string) => string;
  irrigationClock?: () => number;
  profile?: () => SimRecord | undefined;
  hasRs485?: () => boolean;
  uptimeMs?: () => number;
  waterUptimeMs?: () => number;
  readChipTemperature?: () => number | null;
  exchangeRs485Coil?: (request: SimRecord) => SimRecord;
}) {
  const actuatorIds = ['sockets', 'lights'],
    legacyIds = [...actuatorIds, 'meteo', 'thermostats', 'security', 'tanks', 'irrigation'],
    withButtonsIds = [...legacyIds, 'buttons'],
    beforePowerIds = [...withButtonsIds, 'leaks'],
    ids = [...beforePowerIds, 'power'];
  const portNames = (count: number, prefix: string) =>
    Array.from({ length: count }, (_, i) => `${prefix}-0/${i + 1}`);
  const ports = {
    get relays() {
      return portNames(profile()?.capabilities?.relays ?? 16, 'rly');
    },
    get inputs() {
      return portNames(profile()?.capabilities?.inputs ?? 16, 'in');
    },
    get sensors() {
      const activeProfile = profile();
      return isKinconyBoardId(activeProfile?.boardId)
        ? kinconySensorPorts.map(({ id }: SimRecord) => id)
        : portNames(activeProfile?.capabilities?.sensorPorts ?? 8, 'sens');
    },
    get analogInputs() {
      return (profile()?.peripherals?.adc?.inputs ?? [])
        .filter(({ type }: SimRecord) => type === 'voltage')
        .map(({ id }: SimRecord) => id);
    },
  };
  const clone = (value: unknown) => JSON.parse(JSON.stringify(value));
  const empty = () => ({ revision: 1, enabled: false, items: [] });
  const emptySettings = (): Record<string, SimModule> => ({
    ...Object.fromEntries(ids.map((id) => [id, empty()])),
    security: emptySecurity(),
    heating: emptyHeating(),
  });
  // Only the local boot selector holds this record. Portable exports never include
  // the alarm masks, and a new configuration always gets a separate state owner.
  type StartupState = {
    boardId: string;
    settings: SimRecord;
    securityLatchedZoneIds: string[];
    leakLatchedSensors: Record<string, string[]>;
    heatingIncident: SimRecord | null;
  };
  const inactiveBoards = new Map<string, StartupState>();
  let activeStartup: StartupState | undefined;
  let stateFileError = '';
  let settings = emptySettings(),
    stagedRestore: StartupState | undefined;
  // Keep the same order as ControllerKind in the firmware.
  const revisionIds = [...beforePowerIds, 'heating', 'power'];
  const relayConfig = () => revisionIds.map((id) => settings[id].revision).join('.');
  hardware.setStateStorageSource?.(() => settings, relayConfig);
  let securityLatchedZoneIds: string[] = [];
  let leakLatchedSensors: Record<string, string[]> = {};
  let heatingIncident: SimRecord | null = null;
  let heatingClockOffset = 0;
  let powerClockOffset = 0;
  let lockedInputs = new Set<string>();
  const filters = new Map(),
    errors = new Map();
  const inhibitedThermostats = new Set();
  const inhibitedIrrigation = new Set();
  const inhibitedTanks = new Set();
  const buttonIds = [...actuatorIds, 'thermostats', 'buttons'];
  let remoteButtonTargets: SimRecord[] = [],
    remoteButtonTargetsUntil = 0,
    pressRemoteButton: ((item: SimRecord) => void) | undefined;
  const faults = Object.fromEntries(
    ids.map((id) => [
      id,
      { get: '', save: '', state: '', stateDelayMs: 0, enabled: '', enabledDelayMs: 0 },
    ]),
  );
  const counts = Object.fromEntries(
    ids.map((id) => [id, { get: 0, save: 0, state: 0, enabled: 0 }]),
  );
  let queue: Promise<unknown> = Promise.resolve(),
    busy = false;
  let boot = new AbortController();
  /** @brief Interrupt writes already waiting on a driver and invalidate queued requests. */
  function cancelCommands() {
    boot.abort();
    boot = new AbortController();
  }
  const fail = (error: string, status = 400) => ({ status, data: { error } });
  const key = (moduleId: string, itemId: string) => `${moduleId}/${itemId}`;
  // Only the operation that received a command inherits its guard. Autonomous ticks
  // and subsequent requests must never inherit the deadline of an earlier command.
  const commandContext = new AsyncLocalStorage<() => string>();
  class RejectedCommand extends Error {}
  function checkCommand() {
    const error = commandContext.getStore()?.();
    if (error) throw new RejectedCommand(error);
  }
  /** @brief Serialize mutations while keeping a rejected operation from poisoning the queue. */
  function exclusive<T>(
    operation: (signal: AbortSignal) => T | Promise<T>,
    mode: 'command' | 'staging' = 'command',
  ) {
    const { signal } = boot;
    const run = queue.then(async () => {
      busy = true;
      try {
        signal.throwIfAborted();
        checkCommand();
        return await operation(signal);
      } catch (error) {
        // A cancelled staging operation must reject so the caller cannot publish it.
        if (mode === 'command' && error instanceof RejectedCommand) return fail(error.message, 409);
        if (mode === 'command' && signal.aborted)
          return fail('ПЛК перезапущен. Обновите состояние перед повтором команды.', 409);
        throw error;
      } finally {
        busy = false;
      }
    });
    queue = run.catch(() => {});
    return run;
  }
  /** @brief Check sensor-specific wiring and calibration before assigning a meteo port. */
  function validMeteoItem(item: SimRecord) {
    if (item.sensorType === 'ntc10k')
      return (
        ports.analogInputs.includes(item.portId) &&
        item.address === '' &&
        !('modbus' in item) &&
        (!('ntc' in item) || validNtcSource(item.ntc))
      );
    if ('ntc' in item) return false;
    if (item.sensorType === 'modbus_rtu')
      return (
        hasRs485() &&
        item.portId === 'rs485' &&
        item.address === '' &&
        validModbusSource(item.modbus)
      );
    return (
      ports.sensors.includes(item.portId) &&
      !('modbus' in item) &&
      (item.sensorType === 'dht22'
        ? item.address === ''
        : item.sensorType === 'onewire' && validRom(item.address))
    );
  }
  /** @brief Validate one controller's configuration, optionally including persisted operating state. */
  function validate(module: SimRecord, states = false, kind = 'sockets') {
    if (kind === 'power') return validatePower(module, ports.inputs);
    if (kind === 'leaks') {
      const { inputs, relays } = hardware.snapshot();
      return validateLeaks(module, {
        inputs: inputs.map(({ id }: SimRecord) => id),
        relays: relays.map(({ id }: SimRecord) => id),
      });
    }
    if (kind === 'irrigation')
      return validateIrrigation(
        module,
        hardware.snapshot().relays.map((r: SimRecord) => r.id),
        states,
      );
    if (kind === 'tanks')
      return validateTank(
        module,
        {
          relays: hardware.snapshot().relays.map((row: SimRecord) => row.id),
          inputs: hardware.snapshot().inputs.map((row: SimRecord) => row.id),
        },
        states,
      );
    if (kind === 'security') return validateSecurity(module, ports, states);
    if (
      !module ||
      typeof module !== 'object' ||
      Array.isArray(module) ||
      typeof module.enabled !== 'boolean' ||
      !Array.isArray(module.items) ||
      module.items.length > 16
    )
      return 'Некорректные настройки контроллера';
    if (kind === 'meteo' && 'rs485' in module && (!hasRs485() || !validRs485(module.rs485)))
      return 'Некорректные параметры линии RS-485';
    if (
      kind === 'meteo' &&
      'rs485Server' in module &&
      (!hasRs485() || !validRs485Server(module.rs485Server, module.items))
    )
      return 'Некорректная конфигурация RS485-SERVER';
    const seen = new Set();
    const modbusChannels = new Set();
    for (const item of module.items) {
      if (
        !item ||
        typeof item !== 'object' ||
        typeof item.id !== 'string' ||
        !/^[a-zA-Z0-9_-]{1,32}$/.test(item.id) ||
        typeof item.name !== 'string' ||
        !item.name.trim() ||
        Buffer.byteLength(item.name) > 64 ||
        /[\x00-\x1f\x7f]/.test(item.name) ||
        (kind === 'thermostats'
          ? !ports.relays.includes(item.relayId) ||
            typeof item.meteoId !== 'string' ||
            (!/^[a-zA-Z0-9_-]{1,32}$/.test(item.meteoId) && !remoteMeteoReference(item.meteoId)) ||
            ((states || item.inputId !== undefined) &&
              (typeof item.inputId !== 'string' ||
                (item.inputId && !ports.inputs.includes(item.inputId)))) ||
            (states ? typeof item.enabled !== 'boolean' : 'enabled' in item) ||
            !['heating', 'cooling'].includes(item.mode) ||
            !Number.isFinite(item.setpointC) ||
            item.setpointC < -55 ||
            item.setpointC > 125 ||
            Math.abs(item.setpointC * 10 - Math.round(item.setpointC * 10)) > 1e-8 ||
            !Number.isInteger(item.hysteresisC) ||
            item.hysteresisC < 1 ||
            item.hysteresisC > 20 ||
            !validThermostatDurations(item)
          : kind === 'buttons'
            ? !hardware.snapshot().inputs.some(({ id }: SimRecord) => id === item.inputId) ||
              ('rs485' in item
                ? !hasRs485() || !validButtonRs485(item.rs485)
                : !buttonTargets.includes(item.targetKind) ||
                  typeof item.targetDeviceId !== 'string' ||
                  (item.targetDeviceId !== '' &&
                    (item.targetDeviceId === deviceId ||
                      !/^fcplcn-[a-zA-Z0-9_-]{1,97}$/.test(item.targetDeviceId))) ||
                  typeof item.targetItemId !== 'string' ||
                  !/^[a-zA-Z0-9_-]{1,32}$/.test(item.targetItemId))
            : kind === 'meteo'
              ? !validMeteoItem(item)
              : !ports.relays.includes(item.relayId) ||
                typeof item.inputId !== 'string' ||
                (item.inputId && !ports.inputs.includes(item.inputId)) ||
                (states && (typeof item.state !== 'boolean' || (!module.enabled && item.state))))
      )
        return 'Некорректный элемент или порт контроллера';
      if (seen.has(item.id)) return 'Идентификаторы элементов должны быть уникальны';
      seen.add(item.id);
      if (kind === 'meteo' && item.sensorType === 'modbus_rtu') {
        const channel = `${item.modbus.address}/${item.modbus.channel}`;
        if (modbusChannels.has(channel)) return 'Этот канал устройства Modbus уже назначен';
        modbusChannels.add(channel);
      }
      if (
        (states || kind === 'meteo' || kind === 'buttons') &&
        Object.keys(item).some(
          (name) =>
            !(
              kind === 'thermostats'
                ? [
                    'id',
                    'name',
                    'meteoId',
                    'relayId',
                    'inputId',
                    'enabled',
                    'mode',
                    'setpointC',
                    'hysteresisC',
                    'minOnSeconds',
                    'minOffSeconds',
                  ]
                : kind === 'meteo'
                  ? ['id', 'name', 'portId', 'sensorType', 'address', 'modbus', 'ntc']
                  : kind === 'buttons'
                    ? 'rs485' in item
                      ? ['id', 'name', 'inputId', 'rs485']
                      : ['id', 'name', 'inputId', 'targetDeviceId', 'targetKind', 'targetItemId']
                    : ['id', 'name', 'relayId', 'inputId', 'state']
            ).includes(name),
        )
      )
        return 'Неизвестное поле элемента';
    }
    return '';
  }
  /** @brief Derive saved ownership, including exclusive analog input bindings. */
  function resources(bundle = settings) {
    const all = [
      ...ports.relays.map((id) => ({ id, kind: 'relay' })),
      ...ports.inputs.map((id) => ({ id, kind: 'input' })),
      ...ports.sensors.map((id: string) => ({ id, kind: 'sensor' })),
      ...(profile()?.peripherals?.adc?.inputs ?? [])
        .filter(({ id }: SimRecord) => typeof id === 'string' && id)
        .map(({ id }: SimRecord) => ({ id, kind: 'analog-input' })),
    ];
    return all.map((resource) => {
      const owners: SimRecord[] = [];
      for (const moduleId of ids)
        for (const item of bundle[moduleId].items)
          if (
            item.relayId === resource.id ||
            item.inputId === resource.id ||
            item.portId === resource.id ||
            item.pumpRelayId === resource.id ||
            item.valveRelayId === resource.id ||
            item.levelInputs?.includes(resource.id) ||
            item.inputIds?.includes(resource.id) ||
            item.sensors?.some(({ inputId }: SimRecord) => inputId === resource.id)
          )
            owners.push({
              ownerController: moduleId,
              ownerId: item.id,
              ownerName: item.name,
              tankId: item.tankId ?? '',
              sensorType: item.sensorType,
              address: item.address?.toLowerCase(),
            });
      if (bundle.security?.sirenRelayId === resource.id)
        owners.push({ ownerController: 'security', ownerId: 'siren', ownerName: 'Сирена' });
      if (bundle.heating?.boilerRelayId === resource.id)
        owners.push({ ownerController: 'heating', ownerId: 'boiler', ownerName: 'Котёл' });
      if (bundle.heating?.pumpRelayId === resource.id)
        owners.push({
          ownerController: 'heating',
          ownerId: 'pump',
          ownerName: 'Насос тёплого пола',
        });
      if (bundle.heating?.restartRelayId === resource.id)
        owners.push({
          ownerController: 'heating',
          ownerId: 'restart',
          ownerName: 'Контактор котла',
        });
      if (bundle.security?.readerPortId === resource.id)
        owners.push({
          ownerController: 'security',
          ownerId: 'reader',
          ownerName: 'Считыватель iButton',
        });
      const sharedBus =
        resource.kind === 'sensor' &&
        owners.every(
          (owner) => owner.ownerController === 'meteo' && owner.sensorType === 'onewire',
        ) &&
        new Set(owners.map((owner) => owner.address)).size === owners.length;
      const sharedValve =
        resource.kind === 'relay' &&
        owners.every(
          (owner) => owner.ownerController === 'irrigation' && owner.tankId === owners[0].tankId,
        );
      const owner = owners[0];
      return {
        ...resource,
        ownerController: owner?.ownerController || null,
        ownerId: owner?.ownerId || null,
        ownerName: owner?.ownerName || null,
        conflict: owners.length > 1 && !sharedBus && !sharedValve,
      };
    });
  }
  const conflict = (bundle: SimRecord) => resources(bundle).find((resource) => resource.conflict);
  /** @brief Require OFF on released and newly claimed relays, without interrupting retained rows. */
  function prepareBindings(id: string, next: SimModule, rollback: string[]) {
    const current = settings[id];
    const retained = (a: SimRecord, b: SimRecord) =>
      current.enabled === next.enabled &&
      a.id === b.id &&
      a.relayId === b.relayId &&
      (id === 'thermostats'
        ? a.meteoId === b.meteoId && a.mode === b.mode
        : a.inputId === b.inputId);
    const changed = new Set<string>();
    for (const [from, to] of [
      [current, next],
      [next, current],
    ])
      for (const item of from.items)
        if (!to.items.some((other: SimRecord) => retained(item, other))) changed.add(item.relayId);
    if (!changed.size) return;
    const relays = hardware.snapshot().relays;
    for (const relayId of changed) {
      const relay = relays.find((channel) => channel.id === relayId);
      if (!relay?.valid || typeof relay.value !== 'boolean')
        throw new Error('Нельзя подтвердить состояние реле перед изменением назначения');
      if (!relay.value) continue;
      const error = hardware.driveRelay(relayId, false);
      if (error) throw new Error(`Выключение реле ${relayId} не подтверждено: ${error}`);
      // Only a static switch or manual relay may recover ON without fresh sensor evidence.
      if (id !== 'thermostats') rollback.push(relayId);
    }
  }
  /** @brief Detect references to local water supplies that no longer exist. */
  function hasMissingTank(rules: SimRecord[], tanks: SimRecord[]) {
    return rules.some(
      (rule: SimRecord) =>
        rule.tankId &&
        !isRemoteTank(rule.tankId) &&
        !tanks.some((tank: SimRecord) => tank.id === rule.tankId),
    );
  }

  /** @brief Write a private temporary record before atomically replacing the durable bundle. */
  function persist(
    bundle: SimRecord,
    latchedZoneIds = securityLatchedZoneIds,
    latchedSensors = leakLatchedSensors,
    boilerIncident = heatingIncident,
  ) {
    if (!statePath) return;
    const target = path.resolve(statePath),
      temporary = `${target}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
    const { buttons, leaks, heating, power, ...previous } = bundle;
    const withButtons = buttons.enabled || buttons.items.length > 0 || buttons.revision > 1;
    const withLeaks = leaks.enabled || leaks.items.length > 0 || leaks.revision > 1;
    const withHeating = usesHeating(heating) || heating.revision > 1;
    const withPower = power.enabled || power.items.length > 0 || power.revision > 1;
    const record: SimRecord = {
      version: withPower ? 14 : withHeating ? 13 : withLeaks ? 12 : withButtons ? 11 : 10,
      boardId,
      controllers: withPower
        ? bundle
        : withHeating
          ? { ...previous, buttons, leaks, heating }
          : withLeaks
            ? { ...previous, buttons, leaks }
            : withButtons
              ? { ...previous, buttons }
              : previous,
    };
    if (latchedZoneIds.length) record.securityLatchedZoneIds = latchedZoneIds;
    if (Object.keys(latchedSensors).length) record.leakLatchedSensors = latchedSensors;
    if (boilerIncident) record.heatingIncident = boilerIncident;
    if (conflict(bundle)) record.legacyConflicts = true;
    try {
      fs.writeFileSync(temporary, JSON.stringify(record, null, 2) + '\n', {
        flag: 'wx',
        mode: 0o600,
      });
      // The rename commits the command. Complete all fallible preparation first.
      fs.chmodSync(temporary, 0o600);
      fs.renameSync(temporary, target);
      stateFileError = '';
    } catch (error) {
      if (fs.existsSync(temporary)) fs.unlinkSync(temporary);
      throw error;
    }
  }
  /** @brief Update the selected startup record after a journal or emergency NVS write. */
  function persistLocalState(
    bundle: SimRecord,
    zones = securityLatchedZoneIds,
    sensors = leakLatchedSensors,
    incident = heatingIncident,
  ) {
    persist(bundle, zones, sensors, incident);
    if (activeStartup?.settings === settings)
      Object.assign(activeStartup, {
        settings: bundle,
        securityLatchedZoneIds: zones,
        leakLatchedSensors: sensors,
        heatingIncident: incident,
      });
  }
  /** @brief Boards without a journal store their operative states directly in NVS. */
  function journalError() {
    const storage = hardware.stateStorageSnapshot();
    return storage.type === 'none' || storage.valid ? '' : storage.error;
  }
  /** @brief Confirm a command only after its assigned state memory accepts the write. */
  function persistState(bundle: SimRecord, zones = securityLatchedZoneIds) {
    const error = journalError();
    if (error) throw new Error(error);
    persistLocalState(bundle, zones);
  }
  if (statePath && fs.existsSync(statePath)) {
    const record = JSON.parse(fs.readFileSync(statePath, 'utf8')),
      legacy = record.version === 1;
    const savedBoard = legacy ? record.sockets?.boardId : record.boardId;
    if (savedBoard !== undefined && normalizeId(savedBoard) !== boardId)
      throw new Error('Сохранённые контроллеры относятся к другой плате');
    if (legacy) {
      settings.sockets = clone(record.sockets);
      delete settings.sockets.boardId;
    } else if (
      record.version === 2 &&
      record.controllers &&
      Object.keys(record.controllers).sort().join(',') === 'lights,sockets'
    )
      settings = { ...clone(record.controllers), meteo: empty(), thermostats: empty() };
    else if (
      record.version === 3 &&
      record.controllers &&
      Object.keys(record.controllers).sort().join(',') === 'lights,meteo,sockets'
    )
      settings = { ...clone(record.controllers), thermostats: empty() };
    else if (
      [4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14].includes(record.version) &&
      record.controllers &&
      Object.keys(record.controllers).sort().join(',') ===
        (record.version === 14
          ? [...ids, 'heating'].sort().join(',')
          : record.version === 13
            ? [...beforePowerIds, 'heating'].sort().join(',')
            : record.version === 12
              ? beforePowerIds.slice().sort().join(',')
              : record.version === 11
                ? withButtonsIds.slice().sort().join(',')
                : record.version === 10
                  ? legacyIds.slice().sort().join(',')
                  : record.version === 9
                    ? 'lights,meteo,security,sockets,tanks,thermostats'
                    : record.version === 8
                      ? 'lights,meteo,security,sockets,thermostats'
                      : 'lights,meteo,sockets,thermostats')
    ) {
      settings = clone(record.controllers);
      if (record.version === 4)
        settings.thermostats.items = settings.thermostats.items.map((item: SimRecord) => ({
          ...item,
          inputId: '',
          enabled: true,
        }));
    } else throw new Error('Файл состояния симулятора имеет неверный формат');
    if (record.version === 6) {
      if (
        settings.thermostats.items.some((item: SimRecord) => !validThermostatDurations(item, true))
      )
        throw new Error('Invalid legacy thermostat durations');
      settings.thermostats.items = settings.thermostats.items.map(withoutThermostatDurations);
    }
    settings.security ||= emptySecurity();
    settings.tanks ||= empty();
    settings.irrigation ||= empty();
    settings.buttons ||= empty();
    settings.leaks ||= empty();
    settings.power ||= empty();
    settings.heating ||= emptyHeating();
    if (
      !validHeating(settings.heating, ports.relays) ||
      !heatingThermostatsExist(settings.heating, settings.thermostats.items) ||
      !Number.isInteger(settings.heating.revision) ||
      settings.heating.revision < 1 ||
      settings.heating.revision > 0xffffffff
    )
      throw new Error('Настройки отопления симулятора имеют неверный формат');
    settings.heating = {
      ...emptyHeating(),
      ...settings.heating,
      boilerProtection: { ...defaultBoilerProtection, ...settings.heating.boilerProtection },
    };
    if (record.heatingIncident !== undefined) {
      if (
        !record.heatingIncident ||
        !settings.heating.boilerProtection.targetC ||
        Object.keys(record.heatingIncident).length !== 1 ||
        typeof record.heatingIncident.attempted !== 'boolean'
      )
        throw new Error('Файл состояния защиты котла симулятора имеет неверный формат');
      heatingIncident = record.heatingIncident;
    }
    for (const id of ids)
      if (
        validate(settings[id], true, id) ||
        !Number.isSafeInteger(settings[id].revision) ||
        settings[id].revision < 1 ||
        (id === 'power' && settings[id].revision > 0xffffffff)
      )
        throw new Error('Файл состояния симулятора имеет неверный формат');
    if (record.securityLatchedZoneIds !== undefined) {
      const zoneIds = record.securityLatchedZoneIds;
      if (
        !Array.isArray(zoneIds) ||
        (zoneIds.length > 0 && !settings.security.armed) ||
        new Set(zoneIds).size !== zoneIds.length ||
        zoneIds.some((id) => !settings.security.items.some((zone: SimRecord) => zone.id === id))
      )
        throw new Error('Файл состояния симулятора имеет неверный формат');
      securityLatchedZoneIds = zoneIds;
    }
    if (record.leakLatchedSensors !== undefined) {
      const latches = record.leakLatchedSensors;
      if (
        !latches ||
        typeof latches !== 'object' ||
        Array.isArray(latches) ||
        Object.entries(latches).some(
          ([id, sensors]) =>
            !Array.isArray(sensors) ||
            !sensors.length ||
            new Set(sensors).size !== sensors.length ||
            !settings.leaks.items.some(
              (zone: SimRecord) =>
                zone.id === id &&
                sensors.every((sensor) => zone.sensors.some(({ id }: SimRecord) => id === sensor)),
            ),
        )
      )
        throw new Error('Файл состояния протечек симулятора имеет неверный формат');
      leakLatchedSensors = latches;
    }
    settings.thermostats.items = settings.thermostats.items.map((row: SimRecord) =>
      hasCustomThermostatDurations(row) ? row : withoutThermostatDurations(row),
    );
    for (const item of settings.irrigation.items) item.tankId ??= '';
    for (const item of settings.meteo.items) item.address = item.address.toLowerCase();
    const clashes = resources().filter((resource) => resource.conflict);
    if (
      clashes.some((resource) => resource.kind !== 'input') ||
      (clashes.length && !legacy && !record.legacyConflicts)
    )
      throw new Error('Конфликт портов в файле состояния');
  }
  /** @brief Apply the configured polarity and idle state to newly claimed digital inputs. */
  function configureInputs() {
    const next = new Set<string>(
      [
        ...buttonIds.flatMap((id) => settings[id].items.map((item: SimRecord) => item.inputId)),
        ...settings.security.items.map((item: SimRecord) => item.inputId),
        ...settings.tanks.items.flatMap((item: SimRecord) => item.levelInputs),
        ...settings.power.items.flatMap((item: SimRecord) => item.inputIds),
        ...settings.leaks.items.flatMap((zone: SimRecord) =>
          zone.sensors.map(({ inputId }: SimRecord) => inputId),
        ),
      ].filter(Boolean),
    );
    for (const id of lockedInputs)
      if (!next.has(id)) {
        hardware.unlockInput(id);
        filters.delete(id);
      }
    for (const id of next) {
      const fresh = !lockedInputs.has(id);
      hardware.lockInput(id);
      if (fresh) {
        const zone = settings.security.items.find((item: SimRecord) => item.inputId === id);
        if (zone) {
          const input = hardware.snapshot().inputs.find((row: SimRecord) => row.id === id);
          hardware.setInputLevel(id, securityInputLevel(zone.sensorType, false, input!.activeHigh));
        }
        if (settings.tanks.items.some((item: SimRecord) => item.levelInputs.includes(id))) {
          const channel = hardware.snapshot().inputs.find((input: SimRecord) => input.id === id);
          hardware.setInputLevel(id, !channel!.activeHigh);
        }
        if (settings.buttons.items.some((item: SimRecord) => item.inputId === id)) {
          const channel = hardware.snapshot().inputs.find((input: SimRecord) => input.id === id);
          hardware.setInputLevel(id, !channel!.activeHigh);
        }
        if (settings.power.items.some((item: SimRecord) => item.inputIds.includes(id))) {
          const channel = hardware.snapshot().inputs.find((input: SimRecord) => input.id === id);
          hardware.setInputLevel(id, channel!.activeHigh);
        }
        const sensor = settings.leaks.items
          .flatMap(({ sensors }: SimRecord) => sensors)
          .find(({ inputId }: SimRecord) => inputId === id);
        if (sensor) {
          const input = hardware.snapshot().inputs.find((input: SimRecord) => input.id === id);
          hardware.setInputLevel(id, input!.activeHigh === (sensor.contact === 'nc'));
        }
      }
    }
    lockedInputs = next;
  }
  /** @brief Find the phase label assigned to a simulated input channel. */
  function powerInputLabel(id: string) {
    const row = settings.power.items.find(({ inputIds }: SimRecord) => inputIds.includes(id));
    return row && `${row.name} · L${row.inputIds.indexOf(id) + 1}`;
  }
  /** @brief Expose the inputs that the simulator panel can drive through controller bindings. */
  function simulatedInputs() {
    const inputs = hardware.snapshot().inputs;
    return [...lockedInputs]
      .filter(
        (id) =>
          powerInputLabel(id) ||
          buttonIds.some((module) =>
            settings[module].items.some((item: SimRecord) => item.inputId === id),
          ),
      )
      .map((id) => {
        const input = inputs.find((channel: SimRecord) => channel.id === id);
        const power = powerInputLabel(id);
        return {
          id,
          ...(power && { power }),
          level: input?.value ?? null,
          pressed: input?.active === true,
        };
      });
  }
  /** @brief Reconcile requested relay states with port conflicts and controller priorities. */
  function drive() {
    const clashes = new Set(
      resources()
        .filter((resource) => resource.conflict && resource.kind === 'relay')
        .map((resource) => resource.id),
    );
    for (const id of actuatorIds)
      for (const item of settings[id].items) {
        if (clashes.has(item.relayId)) continue;
        const error = hardware.driveRelay(item.relayId, settings[id].enabled && item.state);
        if (error) errors.set(key(id, item.id), error);
        else errors.delete(key(id, item.id));
      }
  }
  /** @brief Describe the controller objects available for Modbus register bindings. */
  function rs485Objects() {
    const catalogue: SimRecord = {};
    for (const id of ids) {
      if (id === 'meteo' || id === 'power') continue;
      const objects = [];
      for (const item of settings[id].items) {
        objects.push({
          id: item.id,
          name: item.name,
          ...(id === 'tanks' && { levelCount: item.levelInputs.length }),
        });
        if (id === 'leaks')
          for (const sensor of item.sensors)
            objects.push({ id: `${item.id}/${sensor.id}`, name: `${item.name} · ${sensor.name}` });
      }
      catalogue[id] = objects;
    }
    return catalogue;
  }
  /** @brief Expose the current controller state to the caller without handing out driver internals. */
  function snapshot(id: string, includeCatalogue = true, refreshRuntime = true) {
    if (id === 'power') return powerDriver.snapshot();
    if (id === 'leaks') return leaksDriver.snapshot(refreshRuntime);
    if (id === 'buttons') {
      const inputs = hardware.snapshot().inputs;
      const module = settings.buttons;
      return {
        revision: module.revision,
        enabled: module.enabled,
        items: module.items.map((item: SimRecord) => {
          const input = inputs.find(({ id }: SimRecord) => id === item.inputId);
          const available = input?.valid === true;
          return {
            ...item,
            available,
            pressed: available ? input.active === true : null,
            error: available
              ? filters.get(key('buttons', item.id))?.error || null
              : input?.error || 'Вход недоступен',
          };
        }),
        ports: {
          inputs: inputs.map(({ id }: SimRecord) => id),
          ...(hasRs485() && {
            rs485Control: true,
            rs485Client: !settings.meteo.rs485Server?.enabled,
          }),
        },
        ...(includeCatalogue ? { targets: availableButtonTargets() } : {}),
      };
    }
    if (id === 'irrigation')
      return {
        ...irrigationDriver.snapshot(includeCatalogue, refreshRuntime),
        commandRevisionVersion: 1,
      };
    if (id === 'tanks')
      return { ...tankDriver.snapshot(refreshRuntime), commandRevisionVersion: 1 };
    if (id === 'security') return securityDriver.snapshot();
    if (id === 'thermostats')
      return { ...thermostatDriver.snapshot(includeCatalogue), commandRevisionVersion: 1 };
    if (id === 'meteo') {
      const inventoriedPorts = new Set();
      return {
        revision: settings.meteo.revision,
        enabled: settings.meteo.enabled,
        ...(hasRs485()
          ? {
              rs485: clone(settings.meteo.rs485 || defaultRs485),
              rs485Server: clone(settings.meteo.rs485Server || defaultRs485Server),
              ...(includeCatalogue && { rs485Objects: rs485Objects() }),
            }
          : {}),
        ports: {
          sensors: clone(ports.sensors),
          analogInputs: ports.analogInputs,
          rs485: hasRs485(),
          ...(hasRs485() && {
            rs485CpuTemperature: true,
            rs485ControllerSources: true,
            rs485FcplcnPreset: true,
            rs485Diagnostics: true,
            rs485Control: true,
          }),
        },
        items: settings.meteo.items.map((item: SimRecord) => {
          const reading = meteoDriver.reading(item, settings.meteo.enabled);
          if (item.sensorType === 'onewire') {
            if (inventoriedPorts.has(item.portId)) reading.devices = [];
            inventoriedPorts.add(item.portId);
          }
          return {
            ...clone(item),
            ...(item.modbus?.sensorModel && { sensorModel: item.modbus.sensorModel }),
            ...reading,
          };
        }),
      };
    }
    const io = hardware.snapshot(),
      claims = resources(),
      module = settings[id];
    const result: SimRecord = {
      revision: module.revision,
      commandRevisionVersion: 1,
      enabled: module.enabled,
      ports: { relays: clone(ports.relays), inputs: clone(ports.inputs) },
      items: module.items.map((item: SimRecord) => {
        const relay = io.relays.find((channel: SimRecord) => channel.id === item.relayId),
          input = item.inputId
            ? io.inputs.find((channel: SimRecord) => channel.id === item.inputId)
            : null;
        const relayKnown = relay?.valid === true && typeof relay.value === 'boolean',
          inputKnown = !item.inputId || (input?.valid === true && typeof input.value === 'boolean');
        const clash = claims.find(
          (resource) =>
            resource.conflict && (resource.id === item.relayId || resource.id === item.inputId),
        );
        const relayError =
          errors.get(key(id, item.id)) || (!relayKnown ? relay?.error || 'Реле недоступно' : '');
        return {
          ...item,
          actual: relayKnown ? relay.value : null,
          inputLevel: item.inputId && inputKnown ? input!.value : null,
          available: module.enabled && relayKnown && !relayError && !(clash?.kind === 'relay'),
          error:
            relayError ||
            (clash
              ? `Конфликт порта ${clash.id}: кнопочная автоматика приостановлена`
              : !inputKnown
                ? input?.error || 'Вход недоступен'
                : null),
        };
      }),
    };
    if (result.items.some((item: SimRecord) => item.error?.includes('Конфликт')))
      result.error = 'Сохранённые привязки конфликтуют. Исправьте назначения портов.';
    return result;
  }
  /** @brief Serialize controller settings without copying transient runtime observations. */
  function exportModule(id: string) {
    const { revision, ...module } = settings[id];
    return clone(module);
  }
  const exportSettings = () =>
    Object.fromEntries(
      [
        ...ids.filter(
          (id) =>
            !['buttons', 'leaks', 'power'].includes(id) ||
            settings[id].enabled ||
            settings[id].items.length ||
            (id === 'power' && settings.power.revision > 1),
        ),
        ...(usesHeating(settings.heating) ? ['heating'] : []),
      ].map((id) => [
        id,
        id === 'heating' ? clone(backupHeating(settings.heating)) : exportModule(id),
      ]),
    );
  /** @brief Collect eligible local and remote controls for a button assignment. */
  function availableButtonTargets() {
    return [
      ...buttonTargets.flatMap((kind) =>
        settings[kind].items.map((item: SimRecord) => ({
          deviceId: '',
          name: 'Этот PLC',
          kind,
          itemId: item.id,
          itemName: item.name,
        })),
      ),
      ...(uptimeMs() < remoteButtonTargetsUntil ? remoteButtonTargets : []),
    ];
  }
  /** @brief Apply a controller state transition through its assigned outputs and persistence path. */
  function transition(id: string, items: SimRecord[]) {
    const next = { ...settings, [id]: { ...settings[id], items } };
    persistState(next);
    settings = next;
    drive();
  }
  /** @brief Change the thermostat permission independently of its instantaneous demand. */
  function setThermostatEnabled(data: SimRecord) {
    if (stagedRestore) return fail('Перезагрузка после восстановления', 503);
    if (typeof data?.id !== 'string' || typeof data.value !== 'boolean')
      return fail('Некорректная команда режима термостата');
    const item = settings.thermostats.items.find((item: SimRecord) => item.id === data.id);
    if (!item) return fail('Термостат не найден', 404);
    if (item.enabled && data.value && !inhibitedThermostats.has(item.id) && !journalError())
      return { status: 200, data: { ok: true, ...snapshot('thermostats') } };
    const next = {
      ...settings,
      thermostats: {
        ...settings.thermostats,
        items: settings.thermostats.items.map((item: SimRecord) =>
          item.id === data.id ? { ...item, enabled: data.value } : item,
        ),
      },
    };
    try {
      if (!thermostatDriver.resetItem(item.id))
        throw new Error('Выключение реле термостата не подтверждено');
      if (faults.thermostats.enabled) throw new Error(faults.thermostats.enabled);
      persistState(next);
    } catch (error) {
      if (!(error instanceof Error)) throw error;
      inhibitedThermostats.add(item.id);
      errors.set(key('thermostats', item.id), error.message);
      return fail(error.message, 503);
    }
    settings = next;
    inhibitedThermostats.delete(item.id);
    errors.delete(key('thermostats', item.id));
    thermostatDriver.step();
    return { status: 200, data: { ok: true, ...snapshot('thermostats') } };
  }

  /** @brief Confirm a switch output and persist the same operative state as the HTTP command. */
  function setSwitchState(id: string, item: SimRecord, value: boolean) {
    if (faults[id].state) return fail(faults[id].state, 503);
    const known = snapshot(id).items.find((entry: SimRecord) => entry.id === item.id);
    if (!known?.available) return fail(known?.error || 'Оборудование недоступно', 503);
    const error = hardware.driveRelay(item.relayId, value);
    if (error) {
      errors.set(key(id, item.id), error);
      return fail(error, 503);
    }
    try {
      transition(
        id,
        settings[id].items.map((entry: SimRecord) =>
          entry.id === item.id ? { ...entry, state: value } : entry,
        ),
      );
    } catch (error) {
      if (!(error instanceof Error)) throw error;
      drive();
      return fail(error.message, 503);
    }
    return { status: 200, data: { ok: true, ...snapshot(id) } };
  }

  /** @brief Buttons toggle the stored relay state or the automation permission. */
  function buttonTargetState(kind: string, target: SimRecord): boolean {
    return actuatorIds.includes(kind) ? target.state : target.enabled;
  }

  /** @brief Resolve the configured action against the target's current state. */
  function setButtonTarget(kind: string, target: SimRecord, value: boolean) {
    const data = { id: target.id, value };
    return actuatorIds.includes(kind)
      ? setSwitchState(kind, target, value)
      : kind === 'thermostats'
        ? setThermostatEnabled(data)
        : kind === 'tanks'
          ? setTankEnabled(data)
          : setIrrigationEnabled(data);
  }

  /** @brief Apply one simulated coil read or write directly on the receiving virtual PLC. */
  function modbusCoil({
    address,
    channel,
    bus,
    value,
  }: {
    address: number;
    channel: number;
    bus: SimRecord;
    value?: boolean;
  }) {
    const server = settings.meteo.rs485Server;
    const serial = settings.meteo.rs485 || defaultRs485;
    if (
      !hasRs485() ||
      !server?.enabled ||
      server.address !== address ||
      Object.keys(defaultRs485).some((key) => serial[key] !== bus[key])
    )
      return fail('Устройство Modbus не ответило', 503);
    if (busy || stagedRestore) return fail('Устройство Modbus занято', 503);
    const binding = server.controls?.find((row: SimRecord) => row.channel === channel);
    if (!binding) return fail('Канал управления RS-485 не назначен', 404);
    const kind = binding.controller;
    const target = settings[kind].items.find(({ id }: SimRecord) => id === binding.itemId);
    if (!target || !settings[kind].enabled) return fail('Назначенное устройство недоступно', 409);
    if (value !== undefined) return setButtonTarget(kind, target, value);
    if (!actuatorIds.includes(kind)) return { status: 200, data: { value: target.enabled } };
    const state = snapshot(kind).items.find(({ id }: SimRecord) => id === target.id);
    return state.available && typeof state.actual === 'boolean'
      ? { status: 200, data: { value: state.actual } }
      : fail('Нет подтверждённого состояния реле', 503);
  }

  /** @brief Deliver a debounced physical press without retaining any remote command. */
  function applyPhysicalButton(item: SimRecord) {
    if (item.rs485) {
      if (settings.meteo.rs485Server?.enabled) return 'Для кнопки RS-485 нужен режим CLIENT';
      if (!exchangeRs485Coil) return 'Устройство Modbus не ответило';
      const { address, channel, action } = item.rs485;
      const request = { address, channel, bus: settings.meteo.rs485 || defaultRs485 };
      let value = action === 'on';
      if (action === 'toggle') {
        const result = exchangeRs485Coil(request);
        if (result.status !== 200) return result.data.error;
        value = !result.data.value;
      }
      const result = exchangeRs485Coil({ ...request, value });
      return result.status === 200 ? '' : result.data.error;
    }
    if (item.targetDeviceId) {
      if (!pressRemoteButton) return 'Хаб недоступен';
      pressRemoteButton(clone(item));
      return '';
    }
    const kind = item.targetKind;
    const target = settings[kind].items.find(
      (candidate: SimRecord) => candidate.id === item.targetItemId,
    );
    if (!target || !settings[kind].enabled) return 'Назначенное устройство недоступно';
    const result = setButtonTarget(kind, target, !buttonTargetState(kind, target));
    return result.status === 200 ? '' : result.data.error;
  }
  /** @brief Advance virtual buttons and regulation without persisting transient thermostat demand. */
  function tick(now = Date.now()) {
    powerDriver.step();
    if (stagedRestore) {
      heatingDriver.enforcePulseDeadline();
      return;
    }
    // Mutations commit synchronously. Keep sampling during I/O waits so a release
    // between two short presses cannot disappear from the debounce filter.
    pollSwitches(now);
    thermostatDriver.step();
    heatingDriver.step();
    securityDriver.step();
    tankDriver.step();
    irrigationDriver.step();
    leaksDriver.step(now);
  }
  /** @brief Retry confirmed switch states and apply debounced button commands. */
  function pollSwitches(now: number) {
    if (errors.size) drive();
    const inputs = hardware.snapshot().inputs,
      conflicted = new Set(
        resources()
          .filter((resource) => resource.conflict)
          .map((resource) => resource.id),
      );
    for (const moduleId of buttonIds)
      for (const item of settings[moduleId].items) {
        const filterKey = key(moduleId, item.id);
        if (
          !settings[moduleId].enabled ||
          !item.inputId ||
          conflicted.has(item.inputId) ||
          conflicted.has(item.relayId)
        ) {
          filters.delete(filterKey);
          continue;
        }
        const input = inputs.find((channel: SimRecord) => channel.id === item.inputId);
        if (input?.valid !== true || typeof input.value !== 'boolean') {
          filters.delete(filterKey);
          continue;
        }
        const released = input.active === false;
        const filter = filters.get(filterKey);
        if (!filter) {
          filters.set(filterKey, {
            armed: released,
            lockoutUntil: 0,
            releaseSince: null,
            releaseSamples: 0,
            pressSamples: 0,
            pressSampleAt: null,
          });
          continue;
        }
        if (filter.armed && !released) {
          if (filter.pressSampleAt === null || now - filter.pressSampleAt >= 20) {
            filter.pressSamples++;
            filter.pressSampleAt = now;
          }
          if (filter.pressSamples < 3) continue;
          // Consume the press even if the relay rejects it. A new press starts from zero.
          filter.pressSamples = 0;
          filter.pressSampleAt = null;
          filter.armed = false;
          filter.lockoutUntil = now + 300;
          filter.releaseSince = null;
          filter.releaseSamples = 0;
          try {
            if (moduleId === 'buttons') filter.error = applyPhysicalButton(item);
            else if (moduleId === 'thermostats')
              setThermostatEnabled({ id: item.id, value: !item.enabled });
            else {
              const result = setSwitchState(moduleId, item, !item.state);
              if (result.status !== 200) errors.set(filterKey, result.data.error);
            }
          } catch (error) {
            if (!(error instanceof Error)) throw error;
            errors.set(filterKey, error.message);
          }
        } else if (filter.armed) {
          filter.pressSamples = 0;
          filter.pressSampleAt = null;
        } else if (!filter.armed) {
          if (now < filter.lockoutUntil || !released) {
            filter.releaseSince = null;
            filter.releaseSamples = 0;
          } else {
            if (filter.releaseSince === null) filter.releaseSince = now;
            if (++filter.releaseSamples >= 2 && now - filter.releaseSince >= 50)
              filter.armed = true;
          }
        }
      }
  }
  const meteoDriver = createMeteoMock({
    sensors: () => ports.sensors,
    analogReading: hardware.analogReading,
    setAnalogInput: hardware.setAnalogInput,
    hasRs485,
    uptimeMs,
    readChipTemperature,
    dhtClaimed: (port: SimRecord, data: SimRecord) => {
      const owners = settings.meteo.items.filter((item: SimRecord) => item.portId === port);
      if (!owners.some((item: SimRecord) => item.sensorType === 'dht22')) return false;
      return !(
        owners.length === 1 &&
        data.itemId === owners[0].id &&
        data.baseRevision === settings.meteo.revision
      );
    },
  });
  /** @brief Return a measurement with its availability and freshness metadata. */
  function observation(id: string, accepts?: (item: SimRecord) => boolean) {
    const item = settings.meteo.items.find((item: SimRecord) => item.id === id);
    if (!item || (accepts && !accepts(item))) return null;
    return {
      ...meteoDriver.observation(item, settings.meteo.enabled),
      name: item.name,
      enabled: settings.meteo.enabled,
    };
  }
  // Status reads and remote sensor updates also run the drivers outside tick().
  // Keep the old bindings off until the staged configuration takes over at boot.
  const pendingRebootReason = () => (stagedRestore ? 'Ожидается перезагрузка ПЛК' : null);
  const thermostatDriver = createThermostatsMock({
    deviceId,
    hardware,
    configuration: () => settings.thermostats,
    observation,
    inhibitReason: (id: string) =>
      pendingRebootReason() ??
      (inhibitedThermostats.has(id)
        ? errors.get(key('thermostats', id)) || 'Режим не сохранён. Выход заблокирован'
        : null),
  });
  const heatingDriver = createHeatingMock({
    hardware,
    config: () => settings.heating,
    thermostats: () => thermostatDriver.snapshot(false),
    observation: (id: string) => observation(id, isHeatingProbe),
    now: () => uptimeMs() + heatingClockOffset,
    powerEvidence: (id: string) => powerDriver.lineEvidence(id),
    remotePowerLines: () => powerDriver.remotePowerLines(),
    incident: () => heatingIncident,
    /** @brief Persist boiler protection evidence independently of normal output transitions. */
    saveIncident(value: SimRecord) {
      persistLocalState(settings, securityLatchedZoneIds, leakLatchedSensors, value);
      heatingIncident = value;
    },
  });
  const powerDriver = createPowerMock({
    deviceId,
    hardware,
    config: () => settings.power,
    ports: () => ports.inputs,
    now: () => uptimeMs() + powerClockOffset,
    remoteNow: () => uptimeMs() + heatingClockOffset,
    available: () => !stagedRestore,
  });
  const securityDriver = createSecurityMock({
    hardware,
    ports,
    journalError,
    faults: faults.security,
    configuration: () => settings.security,
    savedLatchedZoneIds: () => securityLatchedZoneIds,
    /** @brief Publish the staged configuration only after the backing operation succeeds. */
    commit(module: SimModule, latchedZoneIds: string[], source: 'alarm' | 'command') {
      if (stagedRestore) throw new Error('Перезагрузка после восстановления');
      const next = { ...settings, security: module };
      if (source === 'alarm') persistLocalState(next, latchedZoneIds);
      else persistState(next, latchedZoneIds);
      settings = next;
      securityLatchedZoneIds = latchedZoneIds;
    },
    claim: (port: SimRecord) =>
      resources().some(
        (resource) =>
          resource.id === port &&
          resource.ownerController &&
          resource.ownerController !== 'security',
      ),
  });
  const tankDriver = createTanksMock({
    hardware,
    uptimeMs: waterUptimeMs,
    configuration: () => settings.tanks,
    resources,
    inhibitReason: (id: string) =>
      pendingRebootReason() ??
      (inhibitedTanks.has(id) ? 'Режим не сохранён. Выходы заблокированы' : null),
  });
  const irrigationDriver = createIrrigationMock({
    hardware,
    configuration: () => settings.irrigation,
    waterForIrrigation: tankDriver.waterForIrrigation,
    localClock: irrigationClock,
    inhibitReason: (id: string) =>
      pendingRebootReason() ??
      (inhibitedIrrigation.has(id) ? 'Правило заблокировано после ошибки сохранения' : null),
  });
  const leaksDriver = createLeaksMock({
    hardware,
    configuration: () => settings.leaks,
    resources,
    suspended: () => Boolean(stagedRestore),
    latches: () => leakLatchedSensors,
    /** @brief Store the active leak latches so a reboot cannot silently re-open the valve. */
    saveLatches(value: SimRecord) {
      persistLocalState(settings, securityLatchedZoneIds, value);
      leakLatchedSensors = value;
    },
  });
  meteoDriver.configure(settings.meteo);
  configureInputs();
  drive();
  tick();
  const timer = setInterval(() => tick(), 10).unref();

  /** @brief Confirm a live import or factory reset before accepting it for the next reboot. */
  function stageConfiguration(next: StartupState) {
    if (next.boardId !== boardId) throw new Error('Состояния относятся к другой плате');
    const closeError = leaksDriver.prepareConfig({ enabled: false, items: [] });
    if (closeError) throw new Error(closeError);
    if (!heatingDriver.reset()) throw new Error('Выключение отопления не подтверждено');
    if (!thermostatDriver.reset()) throw new Error('Выключение реле термостата не подтверждено');
    if (!tankDriver.reset()) throw new Error('Выключение реле бака не подтверждено');
    if (!irrigationDriver.reset()) throw new Error('Закрытие крана не подтверждено');
    persist(
      next.settings,
      next.securityLatchedZoneIds,
      next.leakLatchedSensors,
      next.heatingIncident,
    );
    leaksDriver.reset();
    stagedRestore = next;
    powerDriver.step();
  }

  const engine: SimRecord = {
    cancelCommands,
    /** @brief Keep transport checks outside editable data and persisted controller settings. */
    withCommandGuard<T>(check: () => string, dispatch: () => T) {
      return commandContext.run(check, dispatch);
    },
    /** @brief Re-read the live target on dequeue and after any simulated driver delay. */
    checkButtonTarget(kind: string, id: string, expected: boolean, baseRevision?: number) {
      if (!buttonTargets.includes(kind)) return 'Некорректное действие кнопки';
      const module = settings[kind];
      if (baseRevision !== undefined && module.revision !== baseRevision)
        return 'Привязка канала изменилась. Обновите состояние';
      if (!module.enabled) return 'Целевой контроллер выключен';
      const target = module.items.find((item: SimRecord) => item.id === id);
      // The setter handles missing items with its usual 404 response.
      if (target && buttonTargetState(kind, target) !== expected)
        return 'Состояние изменилось до выполнения команды кнопки';
      return '';
    },
    modules: {},
    resources,
    tick,
    exportSettings,
    /** @brief Bind immutable settings and their confirmed states to this exact startup copy. */
    bindStartup() {
      activeStartup = {
        boardId,
        settings,
        securityLatchedZoneIds,
        leakLatchedSensors,
        heatingIncident,
      };
      return activeStartup;
    },
    /** @brief Load a saved virtual medium after hardware reset, independently of host disk I/O. */
    stageStartup(record: StartupState) {
      return exclusive(() => {
        if (record.boardId !== boardId) throw new Error('Состояния относятся к другой плате');
        stagedRestore = record;
      }, 'staging');
    },
    get stateFileError() {
      return stateFileError;
    },
    /** @brief Copy the active medium to disk for the next simulator process. */
    syncStateFile() {
      try {
        persist(settings);
      } catch (error) {
        if (!stateFileError) {
          stateFileError =
            'Не удалось сохранить состояния ПЛК в файл симулятора. Повторите сохранение.';
          console.warn(stateFileError, error instanceof Error ? error.message : error);
        }
      }
      return stateFileError;
    },
    configurationRevisions: () =>
      Object.fromEntries(revisionIds.map((id) => [id, settings[id].revision])),
    modbusServerRegisters: (request: SimRecord) =>
      meteoDriver.serverRegisters(settings.meteo, request, (kind: string) =>
        snapshot(kind, false, false),
      ),
    modbusCoil,
    modbusAddress: () =>
      settings.meteo.rs485Server?.enabled ? settings.meteo.rs485Server.address : null,
    /** @brief Expose the current controller state to the caller without handing out driver internals. */
    snapshot() {
      return {
        sockets: snapshot('sockets'),
        lights: snapshot('lights'),
        meteo: snapshot('meteo', false),
        thermostats: snapshot('thermostats', false),
        security: snapshot('security'),
        tanks: snapshot('tanks'),
        irrigation: snapshot('irrigation', false),
        buttons: snapshot('buttons', false),
        leaks: snapshot('leaks'),
        heating: heatingDriver.snapshot(),
        power: powerDriver.snapshot(),
        resources: resources(),
      };
    },
    /** @brief Read the current service view with the configured delay and failure behaviour. */
    get() {
      const error = ids.map((id) => faults[id].get).find(Boolean);
      return error ? fail(error, 503) : { status: 200, data: engine.snapshot() };
    },
    /** @brief Check restored bindings against the active hardware before staging any settings. */
    validateRestore(data: SimRecord) {
      if (
        !data ||
        Object.keys(data).sort().join(',') !==
          [
            ...legacyIds,
            ...['buttons', 'leaks', 'heating', 'power'].filter((id) => Object.hasOwn(data, id)),
          ]
            .sort()
            .join(',')
      )
        return 'Неполный набор контроллеров';
      for (const id of Object.keys(data)) {
        if (id === 'heating') {
          if (
            !heatingFieldsMatch(data.heating) ||
            !validHeating(data.heating, ports.relays) ||
            !heatingThermostatsExist(data.heating, data.thermostats?.items)
          )
            return 'Некорректные настройки отопления';
          continue;
        }
        const allowed = ['enabled', 'items'];
        if (id === 'meteo' && data.meteo) {
          if ('rs485' in data.meteo) allowed.push('rs485');
          if ('rs485Server' in data.meteo) allowed.push('rs485Server');
        }
        if (
          validate(data[id], true, id) ||
          (id !== 'security' && Object.keys(data[id]).sort().join(',') !== allowed.join(','))
        )
          return 'Некорректный контроллер';
      }
      if (hasMissingTank(data.irrigation.items, data.tanks.items))
        return 'Бак правила полива отсутствует';
      return conflict({ buttons: empty(), leaks: empty(), power: empty(), ...data })
        ? 'Конфликт назначенных портов'
        : '';
    },
    /** @brief Prepare restored controller revisions and incidents under the mutation queue. */
    stageRestore(data: SimRecord, revisions: Record<string, number> = {}) {
      return exclusive(() => {
        const next = Object.fromEntries(
          ids.map((id) => [
            id,
            {
              revision:
                revisions[id] ??
                (id === 'power' && !data.power && settings.power.revision === 1
                  ? 1
                  : settings[id].revision + 1),
              ...clone(data[id] || { enabled: false, items: [] }),
            },
          ]),
        );
        next.heating = data.heating
          ? {
              ...emptyHeating(),
              revision: revisions.heating ?? settings.heating.revision + 1,
              ...clone(data.heating),
              boilerProtection: { ...defaultBoilerProtection, ...data.heating.boilerProtection },
            }
          : emptyHeating();
        for (const item of next.irrigation.items) item.tankId ??= '';
        for (const item of next.meteo.items) {
          item.address = item.address.toLowerCase();
          if (item.sensorType === 'ntc10k') item.ntc ??= { ...defaultNtc };
        }
        if (next.meteo.rs485Server) {
          const server = rs485ServerSettings(next.meteo.rs485Server, next.meteo.items);
          if (usesRs485Server(server)) next.meteo.rs485Server = server;
          else delete next.meteo.rs485Server;
        }
        const nextIncident = sameBoilerProtectionCriteria(settings.heating, next.heating)
          ? heatingIncident
          : null;
        stageConfiguration({
          boardId,
          settings: next,
          securityLatchedZoneIds: [],
          leakLatchedSensors: {},
          heatingIncident: nextIncident,
        });
      }, 'staging');
    },
    /** @brief Schedule empty settings and clear saved protection incidents at restart. */
    stageFactoryReset() {
      return exclusive(() => {
        stageConfiguration({
          boardId,
          settings: emptySettings(),
          securityLatchedZoneIds: [],
          leakLatchedSensors: {},
          heatingIncident: null,
        });
        heatingIncident = null;
        inactiveBoards.clear();
      }, 'staging');
    },
    /** @brief Activate the pending replacement and rebuild derived controller state. */
    applyRestore() {
      if (stagedRestore) {
        activeStartup = stagedRestore;
        ({ settings, securityLatchedZoneIds, leakLatchedSensors, heatingIncident } = stagedRestore);
        stagedRestore = undefined;
        filters.clear();
        errors.clear();
        inhibitedThermostats.clear();
        inhibitedTanks.clear();
        inhibitedIrrigation.clear();
        configureInputs();
        meteoDriver.configure(settings.meteo);
        powerDriver.reset();
        powerDriver.step();
      }
    },
    setIrrigationTime: irrigationDriver.setTime,
    setRemoteIrrigationTanks: irrigationDriver.setRemoteTanks,
    setRemoteMeteo: thermostatDriver.setRemoteMeteo,
    /** @brief Supply simulated evidence for a boiler fed by another PLC. */
    setRemoteBoilerPower(rows: SimRecord[], elapsedMs: number) {
      powerDriver.setRemote(rows, elapsedMs);
      tick();
    },
    boilerPowerSource: powerDriver.sourceRows,
    /** @brief List the readings available to thermostat source selection. */
    thermostatMeteoSource() {
      return settings.meteo.items.map((item: SimRecord) =>
        thermostatSource(item, observation(item.id)),
      );
    },
    irrigationWaterSource: tankDriver.irrigationWaterSource,
    /** @brief Switch profiles without driving any outputs until the boot source is selected. */
    selectBoard(nextBoardId: string) {
      if (nextBoardId !== boardId) {
        inactiveBoards.set(boardId, {
          boardId,
          settings,
          securityLatchedZoneIds,
          leakLatchedSensors,
          heatingIncident,
        });
        const saved = inactiveBoards.get(nextBoardId);
        activeStartup = saved;
        inactiveBoards.delete(nextBoardId);
        boardId = nextBoardId;
        settings = saved?.settings || emptySettings();
        securityLatchedZoneIds = saved?.securityLatchedZoneIds || [];
        leakLatchedSensors = saved?.leakLatchedSensors || {};
        heatingIncident = saved?.heatingIncident || null;
        for (const id of lockedInputs) hardware.unlockInput(id);
        lockedInputs.clear();
        configureInputs();
      }
    },
    /** @brief Reinitialize the virtual device from its retained state. */
    reboot(nextBoardId = boardId) {
      cancelCommands();
      engine.selectBoard(nextBoardId);
      heatingClockOffset = 0;
      powerClockOffset = 0;
      leaksDriver.reset();
      heatingDriver.clearInhibit();
      heatingDriver.reset();
      powerDriver.reset();
      powerDriver.clearRemote();
      remoteButtonTargets = [];
      remoteButtonTargetsUntil = 0;
      irrigationDriver.reboot();
      thermostatDriver.clearRemote();
      filters.clear();
      errors.clear();
      inhibitedThermostats.clear();
      inhibitedTanks.clear();
      inhibitedIrrigation.clear();
      thermostatDriver.reset();
      tankDriver.reset();
      securityDriver.reset();
      meteoDriver.reset();
      meteoDriver.configure(settings.meteo);
      drive();
      tick();
    },
    setMeteoFault: meteoDriver.setFault,
    setMeteoReadFailure: meteoDriver.setReadFailure,
    advanceThermostatTime: (milliseconds: number) => thermostatDriver.advanceTime(milliseconds),
    /** @brief Advance the virtual phase monitor without sleeping in the test process. */
    advancePowerTime(milliseconds: number) {
      if (!Number.isSafeInteger(milliseconds) || milliseconds < 0)
        throw new Error('Некорректная длительность имитации питания');
      powerClockOffset += milliseconds;
      powerDriver.step();
    },
    /** @brief Advance the simulated heating clock for pump and protection deadlines. */
    advanceHeatingTime(milliseconds: number) {
      if (!Number.isSafeInteger(milliseconds) || milliseconds < 0)
        throw new Error('Некорректная длительность симуляции отопления');
      heatingClockOffset += milliseconds;
      tick();
    },
    advanceSecurityTime: (milliseconds: number) => securityDriver.advanceTime(milliseconds),
    setSecurityReaderFault: securityDriver.setReaderFault,
    securityDemo: securityDriver.demo,
    simulateIbutton: (data: SimRecord) => exclusive(() => securityDriver.contact(data)),
    setSecurityTouchHandlers: (handlers: SimRecord) => securityDriver.setTouchHandlers(handlers),
    /** @brief Route cross-controller button presses to the injected test transport. */
    setButtonPressHandler(handler: (item: SimRecord) => void) {
      pressRemoteButton = handler;
    },
    /** @brief Replace the remote endpoints offered in the button editor. */
    setRemoteButtonTargets(rows: SimRecord[]) {
      remoteButtonTargets = clone(rows);
      remoteButtonTargetsUntil = uptimeMs() + 45000;
    },
    simulateSecurityZone: (data: SimRecord) => exclusive(() => securityDriver.zone(data)),
    /** @brief Inject a temperature sample with optional age for stale-reading scenarios. */
    setMeteoTemperature(id: string, temperatureC: number, options: SimRecord) {
      const item = settings.meteo.items.find((item: SimRecord) => item.id === id);
      if (!item) throw new Error('Метеоточка не найдена');
      meteoDriver.setTemperature(item, temperatureC, options);
      tick();
    },
    /** @brief List temperature controls exposed to the interactive simulator. */
    simulatedTemperatures() {
      return settings.meteo.items.map((item: SimRecord) => ({
        id: item.id,
        name: item.name,
        ...meteoDriver.reading(item, settings.meteo.enabled),
      }));
    },
    /** @brief Validate an interactive temperature change before updating virtual measurements. */
    simulateTemperature(data: SimRecord) {
      try {
        engine.setMeteoTemperature(data?.id, data?.temperatureC);
        return { status: 200, data: { ok: true, temperatures: engine.simulatedTemperatures() } };
      } catch (error) {
        if (!(error instanceof Error)) throw error;
        return fail(error.message);
      }
    },
    /** @brief Access the assigned virtual relay using the simulator hardware contract. */
    relay(data: SimRecord) {
      return exclusive((signal) => {
        if (stagedRestore) return fail('Перезагрузка после восстановления', 409);
        if (typeof data?.id !== 'string' || typeof data.value !== 'boolean')
          return fail('Некорректная команда реле');
        if (data.relayConfig !== undefined) {
          if (
            typeof data.relayConfig !== 'string' ||
            !data.relayConfig ||
            data.relayConfig.length > 160
          )
            return fail('Некорректная версия назначений реле');
          if (data.relayConfig !== relayConfig())
            return fail('Настройки изменились. Проверьте назначение реле перед повтором.', 409);
        }
        const { boilerRelayId, pumpRelayId, restartRelayId } = settings.heating;
        if ([boilerRelayId, pumpRelayId, restartRelayId].includes(data?.id))
          return fail('Реле принадлежит автоматике отопления', 409);
        if (settings.leaks.items.some((zone: SimRecord) => zone.relayId === data?.id))
          return fail('Реле принадлежит защите от протечек', 409);
        if (settings.irrigation.items.some((rule: SimRecord) => rule.relayId === data?.id))
          return fail('Реле принадлежит поливу', 409);
        if (settings.security.sirenRelayId === data?.id)
          return fail('Реле принадлежит сирене охраны', 409);
        if (
          settings.tanks.items.some((item: SimRecord) =>
            [item.pumpRelayId, item.valveRelayId].includes(data?.id),
          )
        )
          return fail('Реле принадлежит баку', 409);
        if (settings.thermostats.items.some((item: SimRecord) => item.relayId === data?.id))
          return fail('Реле принадлежит термостату', 409);
        for (const id of actuatorIds) {
          const item = settings[id].items.find((row: SimRecord) => row.relayId === data.id);
          if (!item) continue;
          if (!settings[id].enabled) return fail('Модуль выключен', 409);
          const result = setSwitchState(id, item, data.value);
          if (result.status !== 200) return result;
          return { status: 200, data: { ok: true, hardware: hardware.snapshot() } };
        }
        return hardware.relay(data, signal, checkCommand);
      });
    },
    simulatedInputs,
    /** @brief List leak inputs and their current simulated wet or dry state. */
    simulatedLeaks() {
      const inputs = hardware.snapshot().inputs;
      return settings.leaks.items.map(({ id, name, sensors }: SimRecord) => ({
        id,
        name,
        sensors: sensors.map((sensor: SimRecord) => ({
          id: sensor.id,
          name: sensor.name,
          wet: leakWet(
            inputs.find(({ id }: SimRecord) => id === sensor.inputId),
            sensor,
          ),
        })),
      }));
    },
    /** @brief Convert wet sensor flags to electrical levels using the configured contact polarity. */
    simulateLeak(data: SimRecord) {
      const zone = settings.leaks.items.find(({ id }: SimRecord) => id === data?.id);
      const sensor = zone?.sensors.find(({ id }: SimRecord) => id === data.sensorId);
      if (!sensor || typeof data.wet !== 'boolean') return fail('Некорректный датчик протечки');
      const input = hardware.snapshot().inputs.find(({ id }: SimRecord) => id === sensor.inputId);
      if (!input) return fail('Вход датчика недоступен', 404);
      const closed = sensor.contact === 'nc' ? !data.wet : data.wet;
      hardware.setInputLevel(sensor.inputId, input.activeHigh === closed);
      leaksDriver.step();
      return { status: 200, data: { ok: true, leaks: engine.simulatedLeaks() } };
    },
    /** @brief Apply a user-supplied signal to a virtual digital input. */
    simulateInput(data: SimRecord) {
      if (!simulatedInputs().some(({ id }) => id === data?.id))
        return fail('Вход не назначен кнопке', 404);
      if (typeof data.pressed !== 'boolean') return fail('Некорректное состояние кнопки');
      const input = hardware.snapshot().inputs.find(({ id }: SimRecord) => id === data.id);
      hardware.setInputLevel(data.id, input?.activeHigh ? data.pressed : !data.pressed);
      tick();
      return { status: 200, data: { ok: true, inputs: simulatedInputs() } };
    },
    /** @brief Stop the controller service and release its local resources. */
    close() {
      cancelCommands();
      clearInterval(timer);
      heatingDriver.reset();
      leaksDriver.reset();
      meteoDriver.reset();
      for (const id of lockedInputs) hardware.unlockInput(id);
    },
  };
  for (const id of ids)
    engine.modules[id] = {
      snapshot: () => snapshot(id),
      tick,
      reboot: engine.reboot,
      close: engine.close,
      simulatedInputs,
      get boardId() {
        return boardId;
      },
      get counts() {
        return { ...counts[id] };
      },
      /** @brief Override only the specified simulated failures, leaving other test conditions intact. */
      setFaults(value: SimRecord) {
        Object.assign(faults[id], value);
      },
      exportSettings: () => exportModule(id),
      /** @brief Read the current service view with the configured delay and failure behaviour. */
      get() {
        counts[id].get++;
        return faults[id].get ? fail(faults[id].get, 503) : { status: 200, data: snapshot(id) };
      },
      /** @brief Submit the edited controller settings for validation and persistence. */
      save(data: SimRecord) {
        return exclusive(() => {
          counts[id].save++;
          if (stagedRestore) return fail('Перезагрузка после восстановления', 503);
          if (
            id === 'power' &&
            (!Number.isInteger(data?.baseRevision) ||
              data.baseRevision < 1 ||
              data.baseRevision > 0xffffffff)
          )
            return fail('Некорректная ревизия контроля питания');
          if (data?.baseRevision !== settings[id].revision)
            return fail('Конфигурация контроллера изменена. Перезагрузите настройки.', 409);
          const error = validate(data, false, id);
          if (error) return fail(error);
          if (id === 'leaks' && Object.keys(data).sort().join(',') !== 'baseRevision,enabled,items')
            return fail('Некорректные поля защиты от протечек');
          if (id === 'power' && Object.keys(data).sort().join(',') !== 'baseRevision,enabled,items')
            return fail('Некорректные поля контроля питания');
          if (id === 'irrigation' && hasMissingTank(data.items, settings.tanks.items))
            return fail('Бак не найден', 409);
          if (id === 'tanks' && hasMissingTank(settings.irrigation.items, data.items))
            return fail('Бак назначен правилу полива', 409);
          if (id === 'thermostats' && !heatingThermostatsExist(settings.heating, data.items))
            return fail('Сначала уберите изменяемый термостат из контроллера отопления', 409);
          if (faults[id].save) {
            if (id === 'irrigation') {
              for (const row of settings.irrigation.items) inhibitedIrrigation.add(row.id);
              irrigationDriver.reset();
              irrigationDriver.step();
            }
            if (id === 'tanks') {
              for (const item of settings.tanks.items) inhibitedTanks.add(item.id);
              tankDriver.reset();
              tankDriver.step();
            }
            if (id === 'thermostats') thermostatDriver.reset();
            return fail(faults[id].save, 503);
          }
          if (
            id === 'thermostats' &&
            data.items.some(
              (item: SimRecord) =>
                !remoteMeteoReference(item.meteoId) &&
                !settings.meteo.items.some((source: SimRecord) => source.id === item.meteoId) &&
                !settings.thermostats.items.some(
                  (old: SimRecord) => old.id === item.id && old.meteoId === item.meteoId,
                ),
            )
          )
            return fail('Метеоточка не найдена');
          const nextModule: SimModule = {
            revision: settings[id].revision,
            enabled: data.enabled,
            items: data.items.map((item: SimRecord) => {
              if (id === 'buttons')
                return {
                  id: item.id,
                  name: item.name.trim(),
                  inputId: item.inputId,
                  ...(item.rs485
                    ? { rs485: { ...item.rs485 } }
                    : {
                        targetDeviceId: item.targetDeviceId,
                        targetKind: item.targetKind,
                        targetItemId: item.targetItemId,
                      }),
                };
              if (id === 'leaks')
                return {
                  ...item,
                  name: item.name.trim(),
                  sensors: item.sensors.map((sensor: SimRecord) => ({
                    ...sensor,
                    name: sensor.name.trim(),
                  })),
                };
              if (id === 'power')
                return { ...item, name: item.name.trim(), inputIds: [...item.inputIds] };
              if (id === 'meteo')
                return {
                  id: item.id,
                  name: item.name.trim(),
                  portId: item.portId,
                  sensorType: item.sensorType,
                  address: item.address.toLowerCase(),
                  ...(item.sensorType === 'modbus_rtu' ? { modbus: clone(item.modbus) } : {}),
                  ...(item.sensorType === 'ntc10k' ? { ntc: clone(item.ntc ?? defaultNtc) } : {}),
                };
              if (id === 'irrigation')
                return {
                  id: item.id,
                  name: item.name.trim(),
                  relayId: item.relayId,
                  tankId: item.tankId ?? '',
                  days: [...item.days].sort((a, b) => a - b),
                  startTime: item.startTime,
                  durationMinutes: item.durationMinutes,
                  enabled:
                    settings.irrigation.items.find((old: SimRecord) => old.id === item.id)
                      ?.enabled || false,
                };
              if (id === 'tanks')
                return {
                  id: item.id,
                  name: item.name.trim(),
                  pumpRelayId: item.pumpRelayId,
                  valveRelayId: item.valveRelayId,
                  levelInputs: [...item.levelInputs],
                  fillLevel: item.fillLevel,
                  enabled:
                    settings.tanks.items.find((old: SimRecord) => old.id === item.id)?.enabled ||
                    false,
                };
              if (id === 'thermostats') {
                const previous = settings.thermostats.items.find(
                  (old: SimRecord) => old.id === item.id,
                );
                const durations = thermostatDurations(item, previous);
                return {
                  id: item.id,
                  name: item.name.trim(),
                  meteoId: item.meteoId,
                  relayId: item.relayId,
                  inputId: item.inputId || '',
                  enabled: previous?.enabled || false,
                  mode: item.mode,
                  setpointC: item.setpointC,
                  hysteresisC: item.hysteresisC,
                  ...(hasCustomThermostatDurations(durations) && durations),
                };
              }
              const old = settings[id].items.find(
                (old: SimRecord) =>
                  old.id === item.id &&
                  old.relayId === item.relayId &&
                  old.inputId === item.inputId,
              );
              return {
                id: item.id,
                name: item.name.trim(),
                relayId: item.relayId,
                inputId: item.inputId,
                state: data.enabled && old ? old.state : false,
              };
            }),
          };
          if (id === 'meteo') {
            const rs485 = data.rs485 ?? settings.meteo.rs485 ?? defaultRs485;
            if (usesRs485({ ...nextModule, rs485 })) nextModule.rs485 = clone(rs485);
            const server = rs485ServerSettings(
              data.rs485Server ?? settings.meteo.rs485Server ?? defaultRs485Server,
              nextModule.items,
            );
            if (usesRs485Server(server)) nextModule.rs485Server = server;
          }
          const next = { ...settings, [id]: nextModule },
            clash = conflict(next);
          if (clash) return fail(`Порт ${clash.id} уже назначен: ${clash.ownerName}`, 409);
          if (JSON.stringify(nextModule) !== JSON.stringify(settings[id])) {
            if (id === 'power' && nextModule.revision === 0xffffffff)
              return fail('Исчерпана ревизия контроля питания', 409);
            nextModule.revision++;
          }
          if (
            id === 'irrigation' &&
            nextModule.revision !== settings.irrigation.revision &&
            !irrigationDriver.reset(nextModule.items)
          ) {
            for (const rule of settings.irrigation.items) inhibitedIrrigation.add(rule.id);
            return fail('Нельзя подтвердить закрытие крана перед изменением правила', 503);
          }
          if (
            id === 'tanks' &&
            nextModule.revision !== settings.tanks.revision &&
            !tankDriver.reset(nextModule.items)
          ) {
            for (const item of settings.tanks.items) inhibitedTanks.add(item.id);
            return fail('Выключение реле бака не подтверждено', 503);
          }
          let nextLeakLatches = leakLatchedSensors;
          const changeLeaks = id === 'leaks' && nextModule.revision !== settings.leaks.revision;
          if (changeLeaks) {
            const latchedInputs = leaksDriver.latchedInputs();
            const closeError = leaksDriver.prepareConfig(nextModule);
            if (closeError) return fail(closeError, 503);
            nextLeakLatches = Object.fromEntries(
              nextModule.items.flatMap((zone: SimRecord) => {
                const latched = zone.sensors
                  .filter(({ inputId }: SimRecord) => latchedInputs.has(inputId))
                  .map(({ id }: SimRecord) => id)
                  .sort();
                return latched.length > 0 ? [[zone.id, latched]] : [];
              }),
            );
          }
          const rollback: string[] = [];
          try {
            if (actuatorIds.includes(id) || id === 'thermostats')
              prepareBindings(id, nextModule, rollback);
            persist(next, securityLatchedZoneIds, nextLeakLatches);
          } catch (error) {
            for (const relayId of rollback) hardware.driveRelay(relayId, true);
            if (!(error instanceof Error)) throw error;
            if (id === 'irrigation') {
              for (const row of settings.irrigation.items) inhibitedIrrigation.add(row.id);
              irrigationDriver.step();
            }
            if (id === 'tanks') {
              for (const item of settings.tanks.items) inhibitedTanks.add(item.id);
              tankDriver.step();
            }
            if (id === 'thermostats') thermostatDriver.reset();
            return fail(error.message, 503);
          }
          if (id === 'power') {
            if (nextModule.revision !== settings.power.revision) powerDriver.reset();
            settings = next;
            configureInputs();
            powerDriver.step();
            return { status: 200, data: { ok: true, ...powerDriver.snapshot() } };
          }
          for (const item of [...settings[id].items, ...nextModule.items]) {
            const sameBinding = (entry: SimRecord) =>
              id === 'buttons'
                ? sameButtonBinding(entry, item)
                : entry.id === item.id &&
                  entry.relayId === item.relayId &&
                  entry.inputId === item.inputId;
            const unchanged =
              settings[id].enabled === nextModule.enabled &&
              settings[id].items.some(sameBinding) &&
              nextModule.items.some(sameBinding);
            if (!unchanged) filters.delete(key(id, item.id));
          }
          settings = next;
          leakLatchedSensors = nextLeakLatches;
          if (changeLeaks) leaksDriver.reset(nextLeakLatches);
          for (const itemId of inhibitedThermostats)
            if (!settings.thermostats.items.some((item: SimRecord) => item.id === itemId))
              inhibitedThermostats.delete(itemId);
          for (const errorKey of errors.keys())
            if (
              !errorKey.startsWith('thermostats/') ||
              !inhibitedThermostats.has(errorKey.slice('thermostats/'.length))
            )
              errors.delete(errorKey);
          configureInputs();
          drive();
          meteoDriver.configure(settings.meteo);
          tick();
          return { status: 200, data: { ok: true, ...snapshot(id) } };
        });
      },
      /** @brief Apply an explicit state command to the selected simulated item. */
      state(data: SimRecord) {
        return exclusive(async (signal) => {
          counts[id].state++;
          if (stagedRestore) return fail('Перезагрузка после восстановления', 503);
          if (typeof data?.id !== 'string' || typeof data.value !== 'boolean')
            return fail('Некорректная команда контроллера');
          if (Object.hasOwn(data, 'baseRevision')) {
            if (
              !Number.isInteger(data.baseRevision) ||
              data.baseRevision < 1 ||
              data.baseRevision > 0xffffffff
            )
              return fail('Некорректная ревизия канала');
            if (settings[id].revision !== data.baseRevision)
              return fail('Привязка канала изменилась. Обновите состояние', 409);
          }
          const item = settings[id].items.find((item: SimRecord) => item.id === data.id);
          if (!item) return fail('Элемент не найден', 404);
          if (!settings[id].enabled) return fail('Модуль выключен', 409);
          await delay(Math.min(Number(faults[id].stateDelayMs) || 0, 3000), undefined, { signal });
          signal.throwIfAborted();
          checkCommand();
          return setSwitchState(id, item, data.value);
        });
      },
    };
  engine.modules.heating = {
    snapshot: heatingDriver.snapshot,
    exportSettings: () => exportModule('heating'),
    get: () => ({ status: 200, data: heatingDriver.snapshot(true) }),
    /** @brief Apply a change to the module permission through its configuration endpoint. */
    enabled(data: SimRecord) {
      return exclusive(() => {
        if (
          !data ||
          typeof data !== 'object' ||
          Array.isArray(data) ||
          Object.keys(data).length !== 2 ||
          typeof data.value !== 'boolean' ||
          !Number.isInteger(data.baseRevision) ||
          data.baseRevision < 1 ||
          data.baseRevision > 0xffffffff
        )
          return fail('Укажите режим отопления true/false и ревизию настроек');
        if (stagedRestore) return fail('Перезагрузка после восстановления', 409);
        const current = settings.heating;
        const { baseRevision, value } = data;
        if (baseRevision !== current.revision)
          return fail('Настройки отопления изменились. Обновите страницу', 409);
        if (!current.boilerRelayId)
          return fail('Назначьте реле запроса котла в настройках отопления', 409);
        if (value && heatingDriver.inhibited())
          return fail(
            'Возобновление отопления заблокировано. Проверьте и сохраните настройки',
            409,
          );
        const heating = { ...current, enabled: value };
        if (!validHeating(heating, ports.relays))
          return fail('Проверьте назначение контуров отопления и реле', 409);
        const changed = current.enabled !== value;
        if (changed && baseRevision === 0xffffffff) return fail('Исчерпана ревизия отопления', 409);
        if ((!value || changed) && !heatingDriver.stopForMode())
          return fail('Выключение реле отопления не подтверждено', 503);
        if (changed) {
          heating.revision++;
          const next = { ...settings, heating };
          try {
            persistState(next);
          } catch (error) {
            if (!(error instanceof Error)) throw error;
            heatingDriver.latchInhibit(error.message);
            return fail(error.message, 503);
          }
          settings = next;
        }
        return { status: 200, data: { ok: true, ...heatingDriver.snapshot() } };
      });
    },
    /** @brief Submit the edited controller settings for validation and persistence. */
    save(data: SimRecord) {
      return exclusive(() => {
        if (stagedRestore) return fail('Перезагрузка после восстановления', 503);
        if (
          !heatingFieldsMatch(data, ['baseRevision']) ||
          !Number.isInteger(data.baseRevision) ||
          data.baseRevision < 1 ||
          data.baseRevision > 0xffffffff
        )
          return fail('Некорректные настройки отопления');
        if (data.baseRevision !== settings.heating.revision)
          return fail('Настройки отопления изменились. Обновите страницу', 409);
        const { baseRevision, ...updates } = data;
        const heating = { ...settings.heating, ...clone(updates) };
        if (!Object.hasOwn(updates, 'floorProbes') && Array.isArray(heating.floorThermostatIds))
          heating.floorProbes = settings.heating.floorProbes.filter(({ thermostatId }: SimRecord) =>
            heating.floorThermostatIds.includes(thermostatId),
          );
        const guard = heating.boilerProtection;
        const previousPowerLine = settings.heating.boilerProtection.powerLineId;
        if (
          guard &&
          typeof guard === 'object' &&
          !Array.isArray(guard) &&
          !Object.hasOwn(guard, 'powerLineId')
        )
          heating.boilerProtection = { ...guard, powerLineId: previousPowerLine };
        if (!validHeating(heating, ports.relays)) return fail('Некорректные настройки отопления');
        const powerLine = heating.boilerProtection.powerLineId;
        if (
          powerLine &&
          powerLine !== previousPowerLine &&
          !(remotePowerReference(powerLine)
            ? powerDriver.remoteSelectable(powerLine)
            : settings.power.items.some(({ id }: SimRecord) => id === powerLine))
        )
          return fail('Выберите существующую линию питания', 409);
        if (!heatingThermostatsExist(heating, settings.thermostats.items))
          return fail('Выберите существующие термостаты в режиме нагрева', 409);
        if (!validHeatingProbeChanges(heating, settings.heating, settings.meteo.items))
          return fail('Выберите локальный датчик DS18B20 или NTC-10K', 409);
        const next = { ...settings, heating };
        const clash = conflict(next);
        if (clash) return fail(`Порт ${clash.id} уже назначен: ${clash.ownerName}`, 409);
        if (JSON.stringify(heating) === JSON.stringify(settings.heating)) {
          if (heatingDriver.inhibited() && !heatingDriver.stopForMode())
            return fail('Выключение реле отопления не подтверждено', 503);
          heatingDriver.clearInhibit();
          return { status: 200, data: { ok: true, ...heatingDriver.snapshot() } };
        }
        if (baseRevision === 0xffffffff) return fail('Исчерпана ревизия отопления', 409);
        if (!heatingDriver.reset(settings.heating, heating))
          return fail('Выключение реле отопления не подтверждено', 503);
        const nextIncident = sameBoilerProtectionCriteria(settings.heating, heating)
          ? heatingIncident
          : null;
        heating.revision++;
        try {
          persist(next, securityLatchedZoneIds, leakLatchedSensors, nextIncident);
        } catch (error) {
          if (!(error instanceof Error)) throw error;
          return fail(error.message, 503);
        }
        settings = next;
        heatingIncident = nextIncident;
        heatingDriver.clearInhibit();
        heatingDriver.step();
        return { status: 200, data: { ok: true, ...heatingDriver.snapshot() } };
      });
    },
  };
  engine.modules.leaks.valve = (data: SimRecord, trustedManagement: boolean) =>
    exclusive(() =>
      stagedRestore && data?.open === true
        ? fail('Перезагрузка после восстановления', 409)
        : leaksDriver.valve(data, trustedManagement),
    );
  engine.modules.security = {
    snapshot: () => snapshot('security'),
    exportSettings: () => exportSettings().security,
    get counts() {
      return { ...counts.security };
    },
    /** @brief Override only the specified simulated failures, leaving other test conditions intact. */
    setFaults(value: SimRecord) {
      Object.assign(faults.security, value);
    },
    /** @brief Read the current service view with the configured delay and failure behaviour. */
    get() {
      counts.security.get++;
      return faults.security.get
        ? fail(faults.security.get, 503)
        : { status: 200, data: snapshot('security') };
    },
    scan: (data: SimRecord) => exclusive(() => securityDriver.scan(data)),
    armed: (data: SimRecord) => exclusive(() => securityDriver.setArmed(data)),
    /** @brief Submit the edited controller settings for validation and persistence. */
    save(data: SimRecord) {
      return exclusive(() => {
        counts.security.save++;
        if (stagedRestore) return fail('Перезагрузка после восстановления', 503);
        if (data?.baseRevision !== settings.security.revision)
          return fail('Конфигурация охраны изменена', 409);
        const error = validateSecurity(data, ports);
        if (error) return fail(error);
        if (settings.security.armed && data.enabled) return fail('Сначала снимите охрану', 409);
        if (faults.security.save) return fail(faults.security.save, 503);
        const nextModule: SimModule = {
          ...clone(data),
          revision: settings.security.revision + 1,
          armed: data.enabled ? settings.security.armed : false,
          triggered: data.enabled ? settings.security.triggered : false,
        };
        delete nextModule.baseRevision;
        for (const key of nextModule.keys) key.address = key.address.toLowerCase();
        const next = { ...settings, security: nextModule },
          clash = conflict(next);
        if (clash) return fail(`Порт ${clash.id} уже занят: ${clash.ownerName}`, 409);
        const previousSiren = settings.security.sirenRelayId;
        if (!nextModule.enabled || previousSiren !== nextModule.sirenRelayId) {
          for (const relay of new Set([previousSiren, nextModule.sirenRelayId]))
            if (relay && hardware.driveRelay(relay, false))
              return fail('Выключение реле сирены не подтверждено', 503);
        }
        try {
          persist(next, []);
        } catch (error) {
          if (!(error instanceof Error)) throw error;
          return fail(error.message, 503);
        }
        settings = next;
        securityLatchedZoneIds = [];
        configureInputs();
        securityDriver.reset();
        return { status: 200, data: { ok: true, ...snapshot('security') } };
      });
    },
  };
  engine.modules.meteo.scan = (data: SimRecord) =>
    exclusive(() =>
      settings.security.readerPortId === data?.portId
        ? fail('Порт занят считывателем iButton', 409)
        : meteoDriver.scan(data),
    );
  engine.modules.thermostats.enabled = (data: SimRecord, baseRevision: number) =>
    exclusive(async (signal) => {
      counts.thermostats.enabled++;
      await delay(Math.min(Number(faults.thermostats.enabledDelayMs) || 0, 3000), undefined, {
        signal,
      });
      signal.throwIfAborted();
      checkCommand();
      if (baseRevision !== undefined && settings.thermostats.revision !== baseRevision)
        return fail('Привязка канала изменилась. Обновите состояние', 409);
      return setThermostatEnabled(data);
    });
  /** @brief Set the rule permission without changing its calendar. */
  function setIrrigationEnabled(data: SimRecord) {
    if (stagedRestore) return fail('Перезагрузка после восстановления', 503);
    if (
      !data ||
      typeof data.id !== 'string' ||
      typeof data.value !== 'boolean' ||
      Object.keys(data).some((key) => !['id', 'value'].includes(key))
    )
      return fail('Некорректная команда правила');
    const rule = settings.irrigation.items.find((row: SimRecord) => row.id === data.id);
    if (!rule) return fail('Правило не найдено', 404);
    if (rule.enabled && data.value && !inhibitedIrrigation.has(rule.id) && !journalError())
      return { status: 200, data: { ok: true, ...snapshot('irrigation') } };
    if (!irrigationDriver.resetRule(rule.id)) {
      inhibitedIrrigation.add(rule.id);
      irrigationDriver.step();
      return fail('Закрытие крана не подтверждено', 503);
    }
    const next = {
      ...settings,
      irrigation: {
        ...settings.irrigation,
        items: settings.irrigation.items.map((row: SimRecord) =>
          row.id === data.id ? { ...row, enabled: data.value } : row,
        ),
      },
    };
    try {
      if (faults.irrigation.enabled) throw new Error(faults.irrigation.enabled);
      persistState(next);
    } catch (error) {
      if (!(error instanceof Error)) throw error;
      inhibitedIrrigation.add(data.id);
      irrigationDriver.step();
      return fail(error.message, 503);
    }
    settings = next;
    inhibitedIrrigation.delete(data.id);
    return { status: 200, data: { ok: true, ...snapshot('irrigation') } };
  }
  engine.modules.irrigation.enabled = (data: SimRecord, baseRevision: number) =>
    exclusive(() => {
      counts.irrigation.enabled++;
      if (baseRevision !== undefined && settings.irrigation.revision !== baseRevision)
        return fail('Привязка канала изменилась. Обновите состояние', 409);
      return setIrrigationEnabled(data);
    });
  /** @brief Change tank monitoring permission while preserving the configured level inputs. */
  function setTankEnabled(data: SimRecord) {
    if (stagedRestore) return fail('Перезагрузка после восстановления', 503);
    if (
      typeof data?.id !== 'string' ||
      typeof data.value !== 'boolean' ||
      Object.keys(data).some((key) => !['id', 'value'].includes(key))
    )
      return fail('Некорректный режим бака');
    const item = settings.tanks.items.find((entry: SimRecord) => entry.id === data.id);
    if (!item) return fail('Бак не найден', 404);
    if (item.enabled && data.value && !inhibitedTanks.has(item.id) && !journalError())
      return { status: 200, data: { ok: true, ...snapshot('tanks') } };
    if (!tankDriver.resetItem(item) || faults.tanks.enabled) {
      inhibitedTanks.add(item.id);
      tankDriver.step();
      return fail(faults.tanks.enabled || 'Выключение реле бака не подтверждено', 503);
    }
    const next = {
      ...settings,
      tanks: {
        ...settings.tanks,
        items: settings.tanks.items.map((row: SimRecord) =>
          row.id === item.id ? { ...row, enabled: data.value } : row,
        ),
      },
    };
    try {
      persistState(next);
    } catch (error) {
      if (!(error instanceof Error)) throw error;
      inhibitedTanks.add(item.id);
      tankDriver.step();
      return fail(error.message, 503);
    }
    settings = next;
    inhibitedTanks.delete(item.id);
    tankDriver.step();
    irrigationDriver.step();
    return { status: 200, data: { ok: true, ...snapshot('tanks') } };
  }
  engine.modules.tanks.enabled = (data: SimRecord, baseRevision: number) =>
    exclusive(() => {
      counts.tanks.enabled++;
      if (baseRevision !== undefined && settings.tanks.revision !== baseRevision)
        return fail('Привязка канала изменилась. Обновите состояние', 409);
      return setTankEnabled(data);
    });
  engine.simulateTankLevel = (data: SimRecord) => {
    const item = settings.tanks.items.find((row: SimRecord) => row.id === data?.id);
    if (
      !item ||
      !Array.isArray(data.wet) ||
      data.wet.length !== item.levelInputs.length ||
      data.wet.some((v: SimRecord) => typeof v !== 'boolean')
    )
      return fail('Некорректные уровни бака');
    item.levelInputs.forEach((id: string, index: number) => {
      const channel = hardware.snapshot().inputs.find((row: SimRecord) => row.id === id);
      hardware.setInputLevel(id, channel!.activeHigh ? data.wet[index] : !data.wet[index]);
    });
    tankDriver.step();
    irrigationDriver.step();
    return { status: 200, data: { ok: true, ...snapshot('tanks') } };
  };
  engine.simulatedTanks = () =>
    snapshot('tanks').items.map((item: SimRecord) => ({
      ...item,
      simulatedWet: item.levelInputs.map(
        (id: string) =>
          hardware.snapshot().inputs.find((row: SimRecord) => row.id === id)?.active === true,
      ),
    }));
  return engine;
}
module.exports = { createControllersMock };
