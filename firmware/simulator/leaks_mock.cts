/** @file Model the fail-closed valve and latched leak contacts of each virtual protection zone. */
'use strict';
import type { SimRecord, SimModule, SimHardware } from './model.ts';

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
  let retryAt = 0;
  let saveError = '';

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
  function flush() {
    if (suspended()) return;
    const next = Object.fromEntries(
      [...runtime].flatMap(([id, row]) =>
        row.latched.size ? [[id, [...row.latched].sort()]] : [],
      ),
    );
    if (JSON.stringify(next) === JSON.stringify(latches())) {
      saveError = '';
      return;
    }
    if (Date.now() < retryAt) return;
    try {
      if (!hardware.stateStorageSnapshot().valid) throw new Error('Память состояний недоступна');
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
          if (wet[index] === true) row.latched.add(sensor.id);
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
      const dry =
        module.enabled &&
        !suspended() &&
        !conflict &&
        relayKnown &&
        stateReady &&
        observedOpen === row.open &&
        inputsKnown &&
        !wetAny;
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
          available: Boolean(row?.available) && !saveError,
          valveOpen: relayLevel(zone.relayId, io.relays),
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
    if (
      !fields(data, keys) ||
      !validId(data.id) ||
      typeof data.open !== 'boolean' ||
      (data.open && !hasRevision) ||
      (hasRevision && !validRevision(data.baseRevision))
    )
      return fail(400, 'Некорректная команда клапана');
    if (hasAutomatic && (!trustedManagement || !data.open || typeof data.automatic !== 'boolean'))
      return fail(400, 'Поле automatic true/false разрешено только в сервисной команде открытия');
    const module = configuration();
    if (data.open && data.baseRevision !== module.revision)
      return fail(
        409,
        'Настройки зоны изменились. Обновите состояние и подтвердите открытие заново',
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
      const error = close(row, zone.relayId);
      return error ? fail(503, 'Закрытие клапана не подтверждено') : okay();
    }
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
    }
    const error = drive(zone.relayId, true);
    if (error) return failedOpening(error);
    row.open = true;
    if (data.automatic === true) return okay();
    const previous = row.latched;
    row.latched = new Set();
    retryAt = 0;
    flush();
    if (saveError) {
      row.latched = previous;
      return failedOpening(saveError);
    }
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
    reset() {
      prepareConfig({ enabled: false, items: [] });
      runtime.clear();
      retryAt = 0;
      saveError = '';
    },
  };
}

module.exports = { createLeaksMock, leakWet, validateLeaks };
