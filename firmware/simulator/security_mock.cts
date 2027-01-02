/** @file security_mock.cts @brief Model autonomous alarm zones, iButton contacts and durable permissions. */
'use strict';
import type { SimRecord, SimModule, SimHardware } from './model.ts';
const { randomUUID }: typeof import('node:crypto') = require('node:crypto');
const { performance }: typeof import('node:perf_hooks') = require('node:perf_hooks');

const clone = (value: SimRecord) => JSON.parse(JSON.stringify(value));
const sensorTypes = ['reed', 'window', 'hatch', 'motion'];
/** @brief Map a sensor's triggered state to its physical input level. */
function securityInputLevel(sensorType: string, active: boolean, activeHigh: boolean) {
  const closed = sensorType === 'motion' ? active : !active;
  return closed === activeHigh;
}

const emptySecurity = () => ({
  revision: 1,
  enabled: false,
  sirenRelayId: '',
  readerPortId: '',
  exitDelaySeconds: 30,
  entryDelaySeconds: 15,
  keys: [],
  items: [],
  armed: false,
  triggered: false,
});
/** @brief Validate family-0x01 wire-order ROM bytes including the Dallas CRC. */
function validIbutton(address: string) {
  if (typeof address !== 'string' || !/^01[0-9a-f]{14}$/i.test(address)) return false;
  let crc = 0;
  for (const byte of Buffer.from(address, 'hex')) {
    let part = byte;
    for (let bit = 0; bit < 8; bit++) {
      const mixed = (crc ^ part) & 1;
      crc >>= 1;
      if (mixed) crc ^= 0x8c;
      part >>= 1;
    }
  }
  return crc === 0;
}
/** @brief Generate repeatable, valid simulated contact-key identifiers. */
function demoKey(serial: number) {
  const bytes = [1, serial, 0x12, 0x34, 0x56, 0x78, 0x9a];
  let crc = 0;
  for (const byte of bytes) {
    let part = byte;
    for (let bit = 0; bit < 8; bit++) {
      const mixed = (crc ^ part) & 1;
      crc >>= 1;
      if (mixed) crc ^= 0x8c;
      part >>= 1;
    }
  }
  return Buffer.from([...bytes, crc]).toString('hex');
}
const demoKeys = [demoKey(0x11), demoKey(0x22), demoKey(0x33)];
/** @brief Validate configuration independently from the mutable alarm state. */
function validateSecurity(module: SimModule, ports: SimRecord, states = false) {
  const text = (value: string, maximum = 64) =>
    typeof value === 'string' &&
    value.trim() &&
    Buffer.byteLength(value) <= maximum &&
    !/[\x00-\x1f\x7f]/.test(value);
  const id = (value: string) => typeof value === 'string' && /^[a-zA-Z0-9_-]{1,32}$/.test(value);
  if (
    !module ||
    typeof module.enabled !== 'boolean' ||
    !Array.isArray(module.items) ||
    module.items.length > 16 ||
    !Array.isArray(module.keys) ||
    module.keys.length > 16 ||
    typeof module.sirenRelayId !== 'string' ||
    typeof module.readerPortId !== 'string' ||
    (module.sirenRelayId && !ports.relays.includes(module.sirenRelayId)) ||
    (module.readerPortId && !ports.sensors.includes(module.readerPortId)) ||
    !['exitDelaySeconds', 'entryDelaySeconds'].every(
      (key) => Number.isInteger(module[key]) && module[key] >= 0 && module[key] <= 300,
    ) ||
    (states &&
      (typeof module.armed !== 'boolean' ||
        typeof module.triggered !== 'boolean' ||
        (module.triggered && !module.armed) ||
        (!module.enabled && (module.armed || module.triggered)))) ||
    (!states && ('armed' in module || 'triggered' in module))
  )
    return 'Некорректные общие настройки охраны';
  const fields = [
    'enabled',
    'sirenRelayId',
    'readerPortId',
    'exitDelaySeconds',
    'entryDelaySeconds',
    'keys',
    'items',
    ...(states ? ['revision', 'armed', 'triggered'] : ['baseRevision']),
  ];
  if (Object.keys(module).some((key) => !fields.includes(key))) return 'Неизвестное поле охраны';
  if (states && module.armed && !module.items.length)
    return 'Для постановки на охрану добавьте хотя бы один датчик';
  if (
    module.items.some(
      (item: SimRecord) =>
        !item ||
        !id(item.id) ||
        !text(item.name) ||
        !ports.inputs.includes(item.inputId) ||
        !sensorTypes.includes(item.sensorType) ||
        typeof item.entryDelay !== 'boolean' ||
        Object.keys(item).some(
          (name) => !['id', 'name', 'inputId', 'sensorType', 'entryDelay'].includes(name),
        ),
    ) ||
    new Set(module.items.map((item: SimRecord) => item.id)).size !== module.items.length
  )
    return 'Некорректный датчик охраны';
  if (
    module.keys.some(
      (item: SimRecord) =>
        !item ||
        !id(item.id) ||
        !text(item.name) ||
        !validIbutton(item.address) ||
        Object.keys(item).some((name) => !['id', 'name', 'address'].includes(name)),
    ) ||
    new Set(module.keys.map((item: SimRecord) => item.id)).size !== module.keys.length ||
    new Set(module.keys.map((item: SimRecord) => item.address.toLowerCase())).size !==
      module.keys.length
  )
    return 'Некорректный или повторяющийся ключ iButton';
  return '';
}

/** @brief Run a local alarm state machine with a controllable monotonic test clock. */
function createSecurityMock({
  hardware,
  configuration,
  journalError,
  savedLatchedZoneIds,
  commit,
  ports,
  faults,
  claim,
}: {
  hardware: SimHardware;
  configuration: () => SimModule;
  journalError: () => string;
  savedLatchedZoneIds: () => string[];
  commit: (module: SimModule, ids: string[], source: 'alarm' | 'command') => void;
  ports: SimRecord;
  faults: SimRecord;
  claim: (port: string) => boolean;
}) {
  let touchHandlers: SimRecord | null = null;
  const filters = new Map();
  const latchedZones = new Set(savedLatchedZoneIds());
  const bootAlarm = () =>
    configuration().triggered ? { alarmId: randomUUID(), alarmRestored: true } : undefined;
  let alarm: { alarmId: string; alarmRestored?: boolean } | undefined = bootAlarm();
  let latchRetryAt = 0;
  let latchError = '';
  let pendingEntry = false;
  let offset = 0,
    phase = 'disarmed',
    deadline = 0,
    alarmZone = '',
    inhibited = false;
  let readerFault = '',
    contact = '',
    latchedContact = false,
    releaseSamples = 2,
    sameSamples = 0;
  let lastPoll = -Infinity,
    enrollmentUntil = 0,
    scanState: { portId: string; until: number } | null = null,
    lastError = '';
  const now = () => performance.now() + offset;
  let warmupUntil = now() + 300;
  const fail = (error: string, status = 400) => ({ status, data: { error } });
  /** @brief Resolve security zones against the current input snapshot. */
  function zoneRows(time = now()) {
    const config = configuration();
    const observations = hardware.snapshot().inputs;
    return config.items.map((item: SimRecord) => {
      const input = observations.find((row: SimRecord) => row.id === item.inputId);
      const available = input?.valid === true && typeof input.value === 'boolean';
      let filter = filters.get(item.id);
      const binding = `${item.inputId}/${item.sensorType}`;
      if (!filter || filter.binding !== binding) {
        filter = { binding, candidate: null, samples: 0, level: null, lastSample: -Infinity };
        filters.set(item.id, filter);
      }
      if (!available) {
        filter.level = null;
        filter.samples = 0;
      } else if (time - filter.lastSample >= 20) {
        filter.lastSample = time;
        if (filter.candidate !== input.value) {
          filter.candidate = input.value;
          filter.samples = 1;
        } else filter.samples++;
        if (filter.samples >= 3) filter.level = input.value;
      }
      return {
        ...item,
        id: item.id,
        available: available && filter.level !== null,
        inputLevel: available ? input.value : null,
        closed: available ? input.value === input.activeHigh : null,
        latched: config.enabled && config.armed && !inhibited && latchedZones.has(item.id),
        active:
          available && filter.level !== null
            ? filter.level === securityInputLevel(item.sensorType, true, input.activeHigh)
            : null,
        error: !available
          ? input?.error || 'Нет данных входа'
          : filter.level === null
            ? 'Подтверждение уровня входа'
            : '',
      };
    });
  }
  /** @brief Store arming and alarm flags together with the latched zone IDs. */
  function persistFlags(
    source: 'alarm' | 'command',
    armed: boolean,
    triggered: boolean,
    zoneIds = [...latchedZones],
  ) {
    // A new local latch has one identity, including entry grace and failed storage retries.
    if (triggered) alarm ??= { alarmId: randomUUID() };
    if (faults.state) throw new Error(faults.state);
    commit({ ...configuration(), armed, triggered }, zoneIds, source);
    latchRetryAt = 0;
    latchError = '';
    if (!triggered) alarm = undefined;
  }
  /** @brief Retry unsaved alarm evidence at most once per second while the siren stays active. */
  function persistAlarm() {
    if (now() < latchRetryAt) return false;
    try {
      persistFlags('alarm', true, true);
      return true;
    } catch (error) {
      if (!(error instanceof Error)) throw error;
      latchError = error.message;
      latchRetryAt = now() + 1000;
      return false;
    }
  }
  /** @brief Apply the alarm output to the configured virtual siren relay. */
  function output() {
    const config = configuration();
    if (!config.sirenRelayId) return '';
    const error = hardware.driveRelay(
      config.sirenRelayId,
      Boolean(
        config.enabled &&
        config.armed &&
        ((config.triggered && !pendingEntry) || phase === 'alarm') &&
        !inhibited,
      ),
    );
    if (error) lastError = error;
    return error;
  }
  /** @brief Grant entry grace only after the alarm is durable. */
  function trigger(id = '', delayed = false) {
    const config = configuration();
    const stored = config.triggered || persistAlarm();
    alarmZone = id;
    // An emergency NVS marker preserves the alarm but does not permit a silent entry delay.
    pendingEntry = delayed && stored && !journalError();
    phase = pendingEntry ? 'entry_delay' : 'alarm';
    deadline = pendingEntry ? now() + config.entryDelaySeconds * 1000 : 0;
    output();
  }
  /** @brief Explain why the current zone state prevents an arming transition. */
  function blockReason() {
    const config = configuration(),
      rows = zoneRows();
    if (!config.enabled) return 'Модуль охраны выключен';
    if (!config.items.length) return 'Добавьте и сохраните хотя бы один датчик охраны';
    const siren = hardware
      .snapshot()
      .relays.find((row: SimRecord) => row.id === config.sirenRelayId);
    if (config.sirenRelayId && (siren?.valid !== true || typeof siren.value !== 'boolean'))
      return 'Сирена недоступна';
    if (rows.some((row: SimRecord) => !row.available))
      return 'Нет подтверждённых данных всех датчиков';
    if (!config.exitDelaySeconds && rows.some((row: SimRecord) => row.active))
      return 'Датчик уже сработал';
    return '';
  }
  /** @brief Apply the requested guard mode and its entry or exit timing policy. */
  function setArmed(data: SimRecord) {
    if (typeof data?.value !== 'boolean') return fail('Укажите value для постановки или снятия');
    const config = configuration();
    if (data.baseRevision !== undefined) {
      if (
        !Number.isInteger(data.baseRevision) ||
        data.baseRevision < 1 ||
        data.baseRevision > 0xffffffff
      )
        return fail('Некорректная ревизия охраны');
      if (data.baseRevision !== config.revision)
        return fail('Настройки охраны изменились. Обновите данные ПЛК.', 409);
    }
    if (data.value && config.armed && !inhibited && !journalError())
      return { status: 200, data: { ok: true, ...snapshot() } };
    const clearLatch = !data.value || !config.armed;
    const keepAlarm = !clearLatch && (config.triggered || phase === 'alarm');
    if (data.value) {
      const reason = blockReason();
      if (reason) return fail(reason, 409);
    }
    if (!data.value) {
      inhibited = true;
      if (output()) return fail('Выключение реле сирены не подтверждено', 503);
    }
    try {
      persistFlags('command', data.value, keepAlarm, clearLatch ? [] : [...latchedZones]);
    } catch (error) {
      if (!(error instanceof Error)) throw error;
      lastError = data.value
        ? error.message
        : `Снятие не сохранено: ${error.message}; после перезапуска охрана восстановится`;
      return fail(lastError, 503);
    }
    inhibited = false;
    pendingEntry = false;
    if (clearLatch) latchedZones.clear();
    lastError = '';
    if (!keepAlarm) alarmZone = '';
    if (keepAlarm) phase = 'alarm';
    else if (!data.value) phase = 'disarmed';
    else phase = config.exitDelaySeconds ? 'exit_delay' : 'armed';
    deadline = phase === 'exit_delay' ? now() + config.exitDelaySeconds * 1000 : 0;
    output();
    return { status: 200, data: { ok: true, ...snapshot() } };
  }
  /** @brief Read a simulated key contact once per physical touch. */
  function pollKey(time: number) {
    if (time - lastPoll < 100) return;
    lastPoll = time;
    if (readerFault || !configuration().readerPortId) return;
    if (!contact) {
      sameSamples = 0;
      if (++releaseSamples >= 2) latchedContact = false;
      return;
    }
    releaseSamples = 0;
    if (latchedContact || ++sameSamples < 2) return;
    latchedContact = true;
    if (time < enrollmentUntil || !configuration().enabled) return;
    const key = configuration().keys.find(
      (key: SimRecord) => key.address.toLowerCase() === contact,
    );
    if (!key) return;
    let decision;
    try {
      decision = touchHandlers?.decide?.(clone(key));
    } catch {
      lastError = 'Недоступна сессия управления охраной';
      return;
    }
    const value = typeof decision?.value === 'boolean' ? decision.value : !configuration().armed;
    const busy = decision?.busy === true;
    const result = busy ? fail('Сценарий охраны уже выполняется', 409) : setArmed({ value });
    touchHandlers?.observed?.({
      keyId: key.id,
      keyName: key.name,
      value,
      busy,
      localApplied: result.status === 200,
    });
  }
  /** @brief Evaluate one security zone cycle using the current virtual clock and inputs. */
  function step() {
    const time = now();
    const rows = zoneRows(time);
    pollKey(time);
    const config = configuration();
    if (!config.enabled || !config.armed) {
      latchedZones.clear();
      phase = 'disarmed';
      deadline = 0;
      output();
      return;
    }
    if (!inhibited && (phase !== 'exit_delay' || time >= deadline)) {
      for (const row of rows) if (row.available && row.active) latchedZones.add(row.id);
      // Input faults can trigger an alarm without adding a single active zone.
      if (
        (config.triggered || phase === 'alarm') &&
        (!config.triggered || latchedZones.size > savedLatchedZoneIds().length)
      )
        persistAlarm();
    }
    if ((config.triggered && !pendingEntry) || phase === 'alarm') {
      phase = 'alarm';
      output();
      return;
    }
    if (phase === 'disarmed') phase = 'armed';
    if (phase === 'exit_delay') {
      if (time < deadline) {
        output();
        return;
      }
      phase = 'armed';
      deadline = 0;
      const unsafe = rows.find((row: SimRecord) => !row.available || row.active);
      if (unsafe) {
        trigger(unsafe.id);
        return;
      }
    }
    const bad = rows.find((row: SimRecord) => !row.available);
    if (bad && time < warmupUntil) {
      output();
      return;
    }
    if (bad) {
      trigger(bad.id);
      return;
    }
    const instant = rows.find(
      (row: SimRecord) => row.active && (!row.entryDelay || !config.entryDelaySeconds),
    );
    if (instant) {
      trigger(instant.id);
      return;
    }
    const delayed = rows.find((row: SimRecord) => row.active);
    if (phase === 'armed' && delayed) {
      trigger(delayed.id, true);
      return;
    }
    if (phase === 'entry_delay' && time >= deadline) {
      trigger(alarmZone);
      return;
    }
    output();
  }
  /** @brief Expose the current security zone state to the caller without handing out driver internals. */
  function snapshot() {
    const config = configuration(),
      io = hardware.snapshot();
    const siren = io.relays.find((row: SimRecord) => row.id === config.sirenRelayId);
    const reason = blockReason();
    return {
      ...clone(config),
      commandRevisionVersion: 1,
      triggered: config.triggered || phase === 'alarm',
      ...alarm,
      pendingEntry,
      phase: pendingEntry
        ? 'entry_delay'
        : config.triggered
          ? 'alarm'
          : !config.armed
            ? 'disarmed'
            : phase,
      inhibited,
      remainingSeconds: deadline ? Math.max(0, Math.ceil((deadline - now()) / 1000)) : 0,
      readyToArm: !reason,
      armBlockReason: reason,
      alarmZoneId: alarmZone,
      sirenActual: siren?.valid ? siren.value : null,
      sirenAvailable: siren?.valid === true,
      reader: {
        available: Boolean(config.readerPortId) && !readerFault,
        present: Boolean(contact),
        error: readerFault,
        updatedAtUptimeMs: Math.round(now()),
      },
      enrollmentRemainingSeconds: Math.max(0, Math.ceil((enrollmentUntil - now()) / 1000)),
      items: zoneRows(),
      ports: clone(ports),
      error: latchError || lastError,
    };
  }
  /** @brief Clear transient security zone state after a reboot or configuration change. */
  function reset() {
    alarm = bootAlarm();
    pendingEntry = false;
    filters.clear();
    latchedZones.clear();
    for (const id of savedLatchedZoneIds()) latchedZones.add(id);
    latchRetryAt = 0;
    latchError = '';
    deadline = 0;
    alarmZone = '';
    inhibited = false;
    lastError = '';
    phase = configuration().triggered ? 'alarm' : configuration().armed ? 'armed' : 'disarmed';
    warmupUntil = now() + 300;
    latchedContact = Boolean(contact);
    releaseSamples = contact ? 0 : 2;
    sameSamples = 0;
    output();
  }
  /** @brief Return the devices visible on the selected simulated bus. */
  function scan(data: SimRecord) {
    if (configuration().armed) return fail('Перед поиском ключа снимите охрану', 409);
    if (!ports.sensors.includes(data?.portId)) return fail('Выберите порт считывателя');
    if (claim(data.portId)) return fail('Порт датчика занят другим контроллером', 409);
    if (!scanState || data.refresh || scanState.portId !== data.portId) {
      enrollmentUntil = now() + 30000;
      scanState = { portId: data.portId, until: now() + 100 };
    }
    const busy = now() < scanState.until;
    return {
      status: 200,
      data: {
        portId: data.portId,
        busy,
        complete: !busy,
        addresses: !busy && contact && !readerFault ? [contact] : [],
        error: readerFault,
        updatedAtUptimeMs: Math.round(now()),
      },
    };
  }
  return {
    step,
    snapshot,
    setArmed,
    reset,
    scan,
    /** @brief Advance the virtual guard clock through entry and exit delays. */
    advanceTime(ms: number) {
      offset += ms;
      step();
    },
    /** @brief Inject or clear a simulated key-reader failure. */
    setReaderFault(error: string) {
      readerFault = error || '';
    },
    /** @brief Feed a virtual key contact through the same checks as a reader event. */
    contact(data: SimRecord) {
      if (data.present !== false && !validIbutton(data.address))
        return fail('Неверный серийный номер iButton');
      const next = data.present === false ? '' : data.address.toLowerCase();
      if (contact !== next) sameSamples = 0;
      contact = next;
      step();
      return { status: 200, data: { ok: true, ...demo() } };
    },
    /** @brief Translate a simulated zone event into the assigned physical input level. */
    zone(data: SimRecord) {
      const item = configuration().items.find((row: SimRecord) => row.id === data?.id);
      if (!item || typeof data.active !== 'boolean') return fail('Датчик не найден');
      const input = hardware.snapshot().inputs.find((row: SimRecord) => row.id === item.inputId);
      hardware.setInputLevel(
        item.inputId,
        securityInputLevel(item.sensorType, data.active, input!.activeHigh),
      );
      step();
      return { status: 200, data: { ok: true } };
    },
    demo,
    /** @brief Attach handlers for simulated physical key events. */
    setTouchHandlers(value: SimRecord) {
      touchHandlers = value;
    },
  };
  /** @brief Expose the virtual guard state and controls needed by the simulator panel. */
  function demo() {
    return { present: Boolean(contact), address: contact, demoKeys, zones: zoneRows() };
  }
}
module.exports = {
  createSecurityMock,
  emptySecurity,
  validIbutton,
  validateSecurity,
  securityInputLevel,
  demoKeys,
};
