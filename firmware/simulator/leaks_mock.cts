/** @file Model the fail-closed valve and latched leak contacts of each virtual protection zone. */
'use strict';
import type { SimRecord, SimModule, SimHardware } from './model.ts';
const { randomUUID }: typeof import('node:crypto') = require('node:crypto');

const validId = (id: string) => typeof id === 'string' && /^[a-zA-Z0-9_-]{1,32}$/.test(id);
const validRevision = (value: number) =>
  Number.isInteger(value) && value >= 1 && value <= 0xffffffff;
const validName = (name: string) =>
  typeof name === 'string' &&
  name.trim() &&
  Buffer.byteLength(name) <= 64 &&
  !/[\x00-\x1f\x7f]/.test(name);
const fields = (row: SimRecord, keys: string[]) =>
  row &&
  typeof row === 'object' &&
  !Array.isArray(row) &&
  Object.keys(row).length === keys.length &&
  keys.every((key: string) => Object.hasOwn(row, key));

/** @brief Check leak protection wiring, sensor polarity and valve assignments. */
function validateLeaks(module: SimModule, ports: SimRecord) {
  if (
    !module ||
    typeof module.enabled !== 'boolean' ||
    !Array.isArray(module.items) ||
    module.items.length > 16
  )
    return 'Некорректные настройки защиты от протечек';
  const ids = new Set();
  const inputs = new Set();
  let count = 0;
  for (const zone of module.items) {
    if (
      !fields(zone, ['id', 'name', 'relayId', 'sensors']) ||
      !validId(zone.id) ||
      ids.has(zone.id) ||
      !validName(zone.name) ||
      !ports.relays.includes(zone.relayId) ||
      !Array.isArray(zone.sensors) ||
      zone.sensors.length < 1 ||
      zone.sensors.length > 16
    )
      return 'Укажите реле клапана и датчики зоны';
    ids.add(zone.id);
    count += zone.sensors.length;
    const sensorIds = new Set();
    for (const sensor of zone.sensors) {
      if (
        !fields(sensor, ['id', 'name', 'inputId', 'contact']) ||
        !validId(sensor.id) ||
        sensorIds.has(sensor.id) ||
        !validName(sensor.name) ||
        !ports.inputs.includes(sensor.inputId) ||
        inputs.has(sensor.inputId) ||
        !['no', 'nc'].includes(sensor.contact)
      )
        return 'Некорректный датчик протечки';
      sensorIds.add(sensor.id);
      inputs.add(sensor.inputId);
    }
  }
  return count > 16 ? 'Допускается не более 16 датчиков протечки' : '';
}

const leakBinding = (zone: SimRecord) =>
  JSON.stringify([
    zone.relayId,
    zone.sensors.map(({ id, inputId, contact }: SimRecord) => [id, inputId, contact]),
  ]);

/** @brief Report water from the board-normalized contact, also preserving unknown measurements. */
function leakWet(input: SimRecord | undefined, sensor: SimRecord) {
  if (!input?.valid || typeof input.active !== 'boolean') return null;
  return sensor.contact === 'nc' ? !input.active : input.active;
}

/** @brief Simulate one owner of valve outputs, with an explicit permission that never persists. */
function createLeaksMock({
  hardware,
  configuration,
  resources,
  latches,
  saveLatches,
  suspended,
}: {
  hardware: SimHardware;
  configuration: () => SimModule;
  resources: () => SimRecord[];
  latches: () => Record<string, string[]>;
  saveLatches: (latches: Record<string, string[]>) => void;
  suspended: () => boolean;
}) {
  const runtime = new Map();
  // A reboot recovers stored latches. Editing a zone keeps any live identity it still owns.
  const bootAlarms = () =>
    new Map<string, { alarmId: string; alarmRestored?: true }>(
      Object.keys(latches()).map((id) => [id, { alarmId: randomUUID(), alarmRestored: true }]),
    );
  let alarms = bootAlarms();
  let retryAt = 0;
  let saveError = '';

  // An unreadable startup journal inhibits every input without fabricating a wet edge.
  // A confirmed save retains the other checks with this configuration, not in alarm NVS.
  const savedChecks = new WeakMap<SimModule, Set<string>>();
  const inputs = (module: SimModule) =>
    module.items.flatMap((zone) => zone.sensors.map((sensor: SimRecord) => sensor.inputId));
  function bootChecks() {
    const module = configuration();
    return module.items.length && !hardware.snapshot().stateStorage.valid
      ? new Set<string>(inputs(module))
      : new Set(savedChecks.get(module));
  }
  let unchecked = bootChecks();

  /** @brief Convert the requested valve position into its electrical output level. */
  function relayLevel(id: string, relays = hardware.snapshot().relays) {
    const relay = relays.find((channel: SimRecord) => id === channel.id);
    return relay?.valid && typeof relay.value === 'boolean' ? relay.value : null;
  }

  /** @brief Apply a virtual output change and propagate the driver's diagnostic on failure. */
  function drive(id: string, open: boolean) {
    if (relayLevel(id) === open) return '';
    return (
      hardware.driveRelay(id, open) ||
      (relayLevel(id) === open ? '' : 'Состояние клапана не подтверждено')
    );
  }

  /** @brief Clear the open flag and drive the valve to its closed position. */
  function close(row: SimRecord, relayId: string) {
    row.open = false;
    return drive(relayId, false);
  }

  /** @brief Persist pending changes to the simulated leak alarm latches. */
  function flush(confirm = false) {
    if (suspended()) return;
    const next = Object.fromEntries(
      [...runtime].flatMap(([id, row]) =>
        row.latched.size ? [[id, [...row.latched].sort()]] : [],
      ),
    );
    if (!confirm && JSON.stringify(next) === JSON.stringify(latches())) {
      saveError = '';
      return;
    }
    if (Date.now() < retryAt) return;
    try {
      // The durable simulator bundle also models the PLC's emergency NVS latches.
      // A journal outage blocks opening and acknowledgement in step(), but not alarm storage.
      saveLatches(next);
      saveError = '';
      retryAt = 0;
    } catch (error) {
      if (!(error instanceof Error)) throw error;
      saveError = 'Не удалось сохранить срабатывание: ' + error.message;
      retryAt = Date.now() + 250;
    }
  }

  /** @brief Evaluate one leak protection cycle using the current virtual clock and inputs. */
  function step(now = Date.now()) {
    const module = configuration();
    if (!module.items.length && !runtime.size) return;
    const memory = latches();
    const io = hardware.snapshot();
    const conflicts = new Set(
      resources()
        .filter(({ conflict }: SimRecord) => conflict)
        .map(({ id }: SimRecord) => id),
    );
    for (const id of runtime.keys())
      if (!module.items.some((zone: SimRecord) => zone.id === id)) runtime.delete(id);
    for (const zone of module.items) {
      const binding = leakBinding(zone);
      let row = runtime.get(zone.id);
      if (!row || row.binding !== binding) {
        row = {
          binding,
          open: false,
          closeSequence: 0,
          feedbackReady: false,
          storageFault: false,
          wetSensors: new Set<string>(),
          latched: new Set(Object.hasOwn(memory, zone.id) ? memory[zone.id] : []),
          drySince: null,
          sample: -1,
          samples: 0,
          dryReady: false,
        };
        runtime.set(zone.id, row);
      }

      const wet = zone.sensors.map((sensor: SimRecord) =>
        leakWet(
          io.inputs.find((channel: SimRecord) => channel.id === sensor.inputId),
          sensor,
        ),
      );
      if (!suspended())
        zone.sensors.forEach((sensor: SimRecord, index: number) => {
          if (wet[index] === false) row.wetSensors.delete(sensor.id);
          if (wet[index] !== true) return;
          if (!row.wetSensors.has(sensor.id) && row.closeSequence < 0xffff_ffff)
            row.closeSequence++;
          row.wetSensors.add(sensor.id);
          if (!row.latched.size) alarms.set(zone.id, { alarmId: randomUUID() });
          row.latched.add(sensor.id);
        });
      const conflict = [
        zone.relayId,
        ...zone.sensors.map((sensor: SimRecord) => sensor.inputId),
      ].some((id) => conflicts.has(id));
      const inputsKnown = wet.every((value: boolean | null) => value !== null);
      const wetAny = wet.some((value: boolean | null) => value === true);
      const observedOpen = relayLevel(zone.relayId, io.relays);
      const relayKnown = observedOpen !== null;
      const stateReady = io.stateStorage.valid;
      const feedbackReady = inputsKnown && relayKnown && observedOpen === row.open;
      if (row.feedbackReady && !feedbackReady && row.closeSequence < 0xffff_ffff)
        row.closeSequence++;
      row.feedbackReady = feedbackReady;
      // Revoke pre-outage approvals once, even if a valve was already closed.
      if (!stateReady && !row.storageFault && row.closeSequence < 0xffff_ffff) row.closeSequence++;
      row.storageFault = !stateReady;
      const dry =
        module.enabled && !suspended() && !conflict && feedbackReady && stateReady && !wetAny;
      if (dry) {
        if (row.drySince === null) row.drySince = now;
        const sample = Math.floor(now / 10);
        if (row.sample !== sample) {
          row.sample = sample;
          row.samples++;
        }
      } else {
        row.drySince = null;
        row.sample = -1;
        row.samples = 0;
      }
      row.dryReady = row.drySince !== null && row.samples >= 3 && now - row.drySince >= 50;

      // Only a private explicit command energizes a valve. A relay fault or unexpected closure
      // drops its permission so the next successful sample cannot open it again.
      const denied = !dry || !row.open;
      const problem = denied ? close(row, zone.relayId) : '';
      row.wet = wet;
      row.available =
        module.enabled &&
        !suspended() &&
        !problem &&
        !conflict &&
        inputsKnown &&
        relayKnown &&
        stateReady &&
        (wetAny || row.dryReady);
      row.error =
        problem ||
        (conflict
          ? 'Конфликт назначений портов'
          : !inputsKnown
            ? 'Датчик протечки недоступен'
            : !relayKnown
              ? 'Реле клапана недоступно'
              : wetAny
                ? 'Обнаружена протечка. Реле клапана отключено'
                : module.enabled && !stateReady
                  ? 'Память состояний недоступна'
                  : null);
    }
    flush();
  }

  /** @brief Expose the current leak protection state to the caller without handing out driver internals. */
  function snapshot(refreshRuntime = true) {
    if (refreshRuntime) step();
    const module = configuration();
    const io = hardware.snapshot();
    return {
      revision: module.revision,
      enabled: module.enabled,
      ports: {
        inputs: io.inputs.map(({ id }: SimRecord) => id),
        relays: io.relays.map(({ id }: SimRecord) => id),
      },
      items: module.items.map((zone: SimRecord) => {
        const row = runtime.get(zone.id);
        return {
          ...zone,
          sensors: zone.sensors.map((sensor: SimRecord, index: number) => ({
            ...sensor,
            wet: row?.wet[index] ?? null,
            latched: row?.latched.has(sensor.id) ?? false,
          })),
          latched: Boolean(row?.latched.size),
          ...alarms.get(zone.id),
          available: Boolean(row?.available) && !saveError,
          valveOpen: relayLevel(zone.relayId, io.relays),
          closeSequence: row?.closeSequence ?? 0,
          error: row?.error || saveError || null,
        };
      }),
    };
  }

  const fail = (status: number, error: string) => ({ status, data: { error } });
  const okay = () => ({ status: 200, data: { ok: true, ...snapshot() } });
  /** @brief Execute an explicit valve command, preserving alarms on automatic opening. */
  function valve(data: SimRecord, trustedManagement: boolean) {
    const hasRevision = data != null && Object.hasOwn(data, 'baseRevision');
    const hasAutomatic = data != null && Object.hasOwn(data, 'automatic');
    const keys = hasRevision ? ['id', 'open', 'baseRevision'] : ['id', 'open'];
    if (hasAutomatic) keys.push('automatic');
    const hasSequence = data != null && Object.hasOwn(data, 'closeSequence');
    if (hasSequence) keys.push('closeSequence');
    if (
      !fields(data, keys) ||
      !validId(data.id) ||
      typeof data.open !== 'boolean' ||
      ((data.open || data.automatic === true) && !hasRevision) ||
      (data.open && data.automatic === true && !hasSequence) ||
      (hasSequence &&
        (!data.open ||
          !Number.isInteger(data.closeSequence) ||
          data.closeSequence < 0 ||
          data.closeSequence > 0xffff_ffff)) ||
      (hasRevision && !validRevision(data.baseRevision))
    )
      return fail(400, 'Некорректная команда клапана');
    if (
      hasAutomatic &&
      (!trustedManagement || typeof data.automatic !== 'boolean' || (!data.open && !data.automatic))
    )
      return fail(400, 'Некорректное поле automatic в команде клапана');
    const module = configuration();
    if ((data.open || data.automatic) && data.baseRevision !== module.revision)
      return fail(
        409,
        data.open
          ? 'Настройки зоны изменились. Обновите состояние и подтвердите открытие заново'
          : 'Настройки зоны изменились. Перекрытие по сценарию отменено',
      );
    const zone = module.items.find(({ id }: SimRecord) => id === data.id);
    if (!zone) return fail(404, 'Зона защиты не найдена');
    step();
    const row = runtime.get(zone.id);
    const failedOpening = (reason: string) =>
      fail(
        503,
        close(row, zone.relayId)
          ? `${reason}. Закрытие клапана не подтверждено`
          : `${reason}. Реле клапана отключено`,
      );
    if (!data.open) {
      // Revoke older scene openings even when the relay is already off or fails to respond.
      if (row.closeSequence < 0xffff_ffff) row.closeSequence++;
      const error = close(row, zone.relayId);
      return error ? fail(503, 'Закрытие клапана не подтверждено') : okay();
    }
    const needsCheck = zone.sensors.some((sensor: SimRecord) => unchecked.has(sensor.inputId));
    if (
      row.closeSequence === 0xffff_ffff ||
      (hasSequence
        ? data.closeSequence !== row.closeSequence
        : row.closeSequence !== 0 || row.latched.size || needsCheck)
    )
      return fail(409, 'Состояние защиты изменилось. Подтвердите открытие заново.');
    if (!module.enabled) return fail(503, 'Защита от протечек выключена');
    if (!row.available || !row.dryReady || saveError)
      return fail(
        503,
        saveError || row.error || 'Открытие возможно после подтверждения сухих датчиков',
      );
    if (data.automatic === true) {
      for (const zone of module.items) {
        const peer = runtime.get(zone.id);
        if (peer.latched.size)
          return fail(409, 'Зафиксирована протечка. Откройте кран вручную после проверки');
        if (!peer.dryReady)
          return fail(
            409,
            'Для автоматического открытия нужны свежие сухие датчики во всех зонах PLC',
          );
      }
      if (unchecked.size)
        return fail(409, 'После сбоя чтения памяти проверьте каждую зону и откройте краны вручную');
    }
    const error = drive(zone.relayId, true);
    if (error) return failedOpening(error);
    row.open = true;
    if (data.automatic === true) return okay();
    const previous = row.latched;
    row.latched = new Set();
    retryAt = 0;
    flush(needsCheck);
    if (saveError) {
      row.latched = previous;
      return failedOpening(saveError);
    }
    if (needsCheck) {
      for (const sensor of zone.sensors) unchecked.delete(sensor.inputId);
      savedChecks.set(module, new Set(unchecked));
    }
    alarms.delete(zone.id);
    return okay();
  }

  /** @brief Require confirmed closure of previous and replacement valves before changing settings. */
  function prepareConfig(next: SimRecord) {
    const current = configuration();
    for (const row of runtime.values()) {
      row.open = false;
      row.drySince = null;
      row.sample = -1;
      row.samples = 0;
      row.dryReady = false;
    }
    let error = '';
    for (const relayId of new Set(
      [...current.items, ...next.items].map(({ relayId }) => relayId),
    )) {
      const failed = drive(relayId, false);
      error ||= failed;
    }
    return error;
  }

  return {
    step,
    snapshot,
    valve,
    prepareConfig,
    /** @brief Identify water sensors that require acknowledgement before reopening. */
    latchedInputs() {
      return new Set(
        configuration().items.flatMap((zone: SimRecord) =>
          zone.sensors
            .filter((sensor: SimRecord) => runtime.get(zone.id)?.latched.has(sensor.id))
            .map(({ inputId }: SimRecord) => inputId),
        ),
      );
    },
    /** @brief Clear transient leak protection state after a reboot or configuration change. */
    reset(retainedLatches?: Record<string, string[]>) {
      prepareConfig({ enabled: false, items: [] });
      runtime.clear();
      if (retainedLatches) {
        const module = configuration();
        unchecked = new Set(inputs(module).filter((input) => unchecked.has(input)));
        savedChecks.set(module, new Set(unchecked));
      } else unchecked = bootChecks();
      alarms = retainedLatches
        ? new Map(
            Object.keys(retainedLatches).map((id) => [
              id,
              alarms.get(id) ?? { alarmId: randomUUID() },
            ]),
          )
        : bootAlarms();
      retryAt = 0;
      saveError = '';
    },
  };
}

module.exports = { createLeaksMock, leakWet, validateLeaks };
