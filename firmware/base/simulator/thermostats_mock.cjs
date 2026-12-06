/**
 * @file thermostats_mock.cjs
 * @brief Model local thermostat freshness and minimum-cycle protection without saving demand.
 */
'use strict';
const { performance } = require('node:perf_hooks');
const { thermostatMinimumCycleSeconds } = require('./thermostat_policy.cjs');

const localFreshMs = 15000;
const remoteValidMs = 3000;
const remoteCatalogueMs = 15000;
const remoteMeteoReference = (id) =>
  typeof id === 'string' ? /^(fcplcn-[A-Za-z0-9_-]{1,97})\/([A-Za-z0-9_-]{1,32})$/.exec(id) : null;

function validTemperature(value) {
  return Number.isFinite(value) && value >= -55 && value <= 125;
}

function isFreshMeteoObservation(observation) {
  return (
    observation?.enabled &&
    !observation.readFailed &&
    observation.available &&
    observation.postChangeSample &&
    validTemperature(observation.temperatureC) &&
    Number.isFinite(observation.ageMs) &&
    observation.ageMs >= 0 &&
    observation.ageMs <= localFreshMs
  );
}

/** @brief Evaluate local samples and confirmed outputs using a monotonic virtual runtime clock. */
function createThermostatsMock({
  deviceId,
  hardware,
  configuration,
  observation,
  inhibited,
  persistenceError,
}) {
  const runtime = new Map();
  let remoteMeteo = new Map();
  let remoteSequence = 0;
  let remoteGeneration = 0;
  let offset = 0;
  const now = () => performance.now() + offset;

  function setRemoteMeteo(rows, elapsedMs = 0) {
    const received = now();
    const next = new Map();
    const elapsed = Number.isFinite(elapsedMs) && elapsedMs >= 0 ? elapsedMs : remoteCatalogueMs;
    for (const row of rows) {
      if (next.size >= 96) break;
      const reference = remoteMeteoReference(row?.id);
      if (
        !reference ||
        reference[1] === deviceId ||
        next.has(row.id) ||
        typeof row.name !== 'string' ||
        typeof row.deviceName !== 'string'
      )
        continue;
      const { id, name, deviceName: sourceName, temperatureC, validForMs } = row;
      const ttl =
        validTemperature(temperatureC) &&
        Number.isInteger(validForMs) &&
        validForMs > 0 &&
        validForMs <= remoteValidMs
          ? validForMs
          : 0;
      const catalogueUntil = received + (ttl || remoteValidMs) + remoteCatalogueMs - elapsed;
      if (catalogueUntil <= received) continue;
      const previous = remoteMeteo.get(id);
      const contiguous =
        previous &&
        previous.temperatureC !== null &&
        previous.validUntil > received &&
        ttl > elapsed;
      next.set(id, {
        id,
        name,
        deviceName: sourceName,
        temperatureC: ttl > elapsed ? temperatureC : null,
        sequence: ++remoteSequence,
        generation: contiguous ? previous.generation : ++remoteGeneration,
        validUntil: received + ttl - elapsed,
        catalogueUntil,
      });
    }
    remoteMeteo = next;
    step();
  }

  function sourceObservation(id, time) {
    if (!remoteMeteoReference(id)) return observation(id);
    const source = remoteMeteo.get(id);
    if (!source || time >= source.catalogueUntil) return null;
    const available = source.temperatureC !== null && time < source.validUntil;
    return {
      name: `${source.deviceName} · ${source.name}`,
      remote: true,
      available,
      temperatureC: available ? source.temperatureC : null,
      enabled: true,
      readFailed: false,
      ageMs: 0,
      generation: source.generation,
      sequence: source.sequence,
      postChangeSample: available,
    };
  }

  function step() {
    const module = configuration(),
      time = now();
    for (const id of runtime.keys())
      if (!module.items.some((item) => item.id === id)) runtime.delete(id);
    for (const item of module.items) {
      const binding = `${item.meteoId}/${item.relayId}/${item.mode}`;
      let state = runtime.get(item.id);
      if (!state || state.binding !== binding) {
        state = {
          binding,
          state: false,
          generation: null,
          blockedSequence: -1,
          waiting: false,
          confirmed: null,
          transitionAt: time,
          cached: null,
        };
        runtime.set(item.id, state);
        hardware.driveRelay(item.relayId, false);
      }
      // A binding reset above has already confirmed OFF; never reuse its pre-reset readback
      // as an ON epoch and accidentally apply minimum ON to the required safety transition.
      const relay = hardware.snapshot().relays.find((entry) => entry.id === item.relayId);
      const relayKnown = relay?.valid === true && typeof relay.value === 'boolean';
      if (relayKnown && state.confirmed !== relay.value) {
        state.confirmed = relay.value;
        state.transitionAt = time;
      }
      const source = sourceObservation(item.meteoId, time);
      const sourceChanged = source && state.generation !== source.generation;
      if (sourceChanged) {
        state.state = false;
        state.waiting = false;
        state.blockedSequence = -1;
        state.generation = source.generation;
        state.cached = null;
      }
      const directHealthy = isFreshMeteoObservation(source);
      if (directHealthy)
        state.cached = {
          temperatureC: source.temperatureC,
          sequence: source.sequence,
          sampleAt: time - source.ageMs,
        };
      const cachedHealthy =
        source?.enabled &&
        source?.readFailed &&
        state.cached &&
        time - state.cached.sampleAt <= localFreshMs &&
        time >= state.cached.sampleAt;
      state.usingCachedTemperature = Boolean(cachedHealthy);
      const sample = cachedHealthy ? state.cached : directHealthy ? source : null;
      state.temperatureC = sample?.temperatureC ?? null;
      state.holdReason = '';
      state.holdRemainingSeconds = 0;
      // After a gap a new grant is a different source generation. Even if the next tick
      // did not observe the gap, a relay that was ON must restart from confirmed OFF.
      const recoveryOff = sourceChanged && source.remote && relay?.value === true;
      const forceOff =
        !module.enabled ||
        !item.enabled ||
        inhibited(item.id) ||
        !sample ||
        !relayKnown ||
        recoveryOff;
      if (forceOff) {
        state.state = false;
        state.waiting = true;
        state.blockedSequence = source?.sequence ?? -1;
        if (!relayKnown) state.confirmed = null;
        state.error = inhibited(item.id)
          ? persistenceError(item.id) || 'Режим не сохранён; выход заблокирован'
          : !module.enabled
            ? 'Модуль выключен'
            : !item.enabled
              ? null
              : !relayKnown
                ? 'Выход недоступен'
                : recoveryOff
                  ? 'Ожидается новое измерение после восстановления'
                  : !source
                    ? 'Метеоточка удалена или недоступна'
                    : 'Датчик недоступен или данные устарели';
      } else if (state.waiting && sample.sequence <= state.blockedSequence) {
        state.state = false;
        state.error = 'Ожидается новое измерение после восстановления';
      } else {
        state.waiting = false;
        state.error = null;
        let desired = state.state;
        const temperature = sample.temperatureC;
        if (item.mode === 'heating') {
          if (temperature <= item.setpointC - item.hysteresisC) desired = true;
          else if (temperature >= item.setpointC) desired = false;
        } else {
          if (temperature >= item.setpointC + item.hysteresisC) desired = true;
          else if (temperature <= item.setpointC) desired = false;
        }
        if (desired !== state.confirmed) {
          const duration = thermostatMinimumCycleSeconds * 1000;
          const remaining = Math.max(0, duration - (time - state.transitionAt));
          if (remaining > 0) {
            desired = state.confirmed;
            state.holdReason = desired ? 'minimum_on' : 'minimum_off';
            state.holdRemainingSeconds = Math.ceil(remaining / 1000);
          }
        }
        state.state = desired;
      }
      const error = hardware.driveRelay(item.relayId, state.state);
      if (error) {
        state.state = false;
        state.confirmed = null;
        state.error = error;
      } else if (state.confirmed !== state.state) {
        state.confirmed = state.state;
        state.transitionAt = time;
      }
    }
  }
  return {
    step,
    setRemoteMeteo,
    /** @brief Advance only monotonic cycle protection for deterministic simulator checks. */
    advanceTime(milliseconds) {
      if (!Number.isFinite(milliseconds) || milliseconds < 0)
        throw new Error('Invalid virtual duration');
      offset += milliseconds;
      step();
    },
    snapshot(includeRemote = true) {
      const module = configuration(),
        io = hardware.snapshot(),
        time = now();
      return {
        revision: module.revision,
        enabled: module.enabled,
        ports: {
          relays: io.relays.map((relay) => relay.id),
          inputs: io.inputs.map((input) => input.id),
        },
        items: module.items.map((item) => {
          const source = sourceObservation(item.meteoId, time),
            state = runtime.get(item.id),
            relay = io.relays.find((channel) => channel.id === item.relayId);
          const sensorAvailable = Boolean(state && state.temperatureC !== null && !state.waiting);
          const input = item.inputId
            ? io.inputs.find((channel) => channel.id === item.inputId)
            : null;
          const inputAvailable = Boolean(input?.valid && typeof input.value === 'boolean');
          return {
            ...item,
            inhibited: inhibited(item.id),
            inputLevel: inputAvailable ? input.value : null,
            inputAvailable,
            inputError: item.inputId && !inputAvailable ? input?.error || 'Вход недоступен' : null,
            sensorName: source?.name || '',
            temperatureC: sensorAvailable ? state.temperatureC : null,
            state: state?.state || false,
            actual: relay?.valid ? relay.value : null,
            sensorAvailable,
            holdReason: state?.holdReason || '',
            holdRemainingSeconds: state?.holdRemainingSeconds || 0,
            usingCachedTemperature: state?.usingCachedTemperature || false,
            available: Boolean(
              module.enabled &&
              item.enabled &&
              !inhibited(item.id) &&
              sensorAvailable &&
              relay?.valid,
            ),
            error: state?.error || (!sensorAvailable && item.enabled ? 'Датчик недоступен' : null),
          };
        }),
        ...(includeRemote && {
          remoteMeteo: [...remoteMeteo.values()]
            .filter(({ catalogueUntil }) => time < catalogueUntil)
            .map(({ id, name, deviceName, temperatureC, validUntil }) => ({
              id,
              name,
              deviceName,
              temperatureC: time < validUntil ? temperatureC : null,
            })),
        }),
      };
    },
    reset() {
      for (const item of configuration().items) hardware.driveRelay(item.relayId, false);
      runtime.clear();
    },
    resetItem(id) {
      const item = configuration().items.find((item) => item.id === id);
      if (item) hardware.driveRelay(item.relayId, false);
      runtime.delete(id);
    },
  };
}

module.exports = {
  createThermostatsMock,
  isFreshMeteoObservation,
  remoteMeteoReference,
  thermostatSource(item, observation) {
    const validForMs = isFreshMeteoObservation(observation)
      ? Math.max(0, Math.min(remoteValidMs, Math.floor(localFreshMs - observation.ageMs)))
      : 0;
    return {
      id: item.id,
      name: item.name,
      temperatureC: validForMs ? observation.temperatureC : null,
      validForMs,
    };
  },
};
