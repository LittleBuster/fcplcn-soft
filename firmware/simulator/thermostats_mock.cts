/**
 * @file thermostats_mock.cts
 * @brief Model local thermostat freshness and minimum-cycle protection without saving demand.
 */
'use strict';
import type { SimRecord, SimModule, SimHardware } from './model.ts';
const { performance }: typeof import('node:perf_hooks') = require('node:perf_hooks');
const { thermostatDurations } = require('./thermostat_policy.cts');

const localFreshMs = 15000;
const remoteValidMs = 3000;
const remoteCatalogueMs = 15000;
const remoteMeteoReference = (id: string) =>
  typeof id === 'string' ? /^(fcplcn-[A-Za-z0-9_-]{1,97})\/([A-Za-z0-9_-]{1,32})$/.exec(id) : null;

/** @brief Reject readings outside the supported temperature range. */
function validTemperature(value: number) {
  return Number.isFinite(value) && value >= -55 && value <= 125;
}

/** @brief Require a recent valid sample collected after the latest binding change. */
function isFreshMeteoObservation(observation: SimRecord | null): observation is SimRecord {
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
  inhibitReason,
}: {
  deviceId: string;
  hardware: SimHardware;
  configuration: () => SimModule;
  observation: (id: string) => SimRecord;
  inhibitReason: (id: string) => string | null;
}) {
  const runtime = new Map();
  let remoteMeteo = new Map();
  let remoteSequence = 0;
  let remoteGeneration = 0;
  let offset = 0;
  const now = () => performance.now() + offset;

  /** @brief Replace remote measurements used by the simulated thermostat. */
  function setRemoteMeteo(rows: SimRecord[], elapsedMs = 0) {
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

  /** @brief Select the bound sensor reading and its age for this thermostat. */
  function sourceObservation(id: string, time: number) {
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

  /** @brief Evaluate one thermostat cycle using the current virtual clock and inputs. */
  function step() {
    const module = configuration(),
      time = now();
    for (const id of runtime.keys())
      if (!module.items.some((item: SimRecord) => item.id === id)) runtime.delete(id);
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
      // Re-read after the binding reset. The requested OFF may have failed.
      const relay = hardware
        .snapshot()
        .relays.find((entry: SimRecord) => entry.id === item.relayId);
      const relayKnown = relay?.valid === true && typeof relay.value === 'boolean';
      if (relayKnown && state.confirmed !== relay.value) {
        state.state = false;
        state.confirmed = relay.value;
        state.transitionAt = time;
      }
      const source = sourceObservation(item.meteoId, time);
      const sourceChanged = source && state.generation !== source.generation;
      if (sourceChanged) {
        // A new remote grant after an outage starts a fresh OFF interval, even if the
        // relay was already OFF. Timely renewals keep the same generation and timer.
        if (source.remote) state.transitionAt = time;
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
      const inhibit = inhibitReason(item.id);
      const forceOff =
        !module.enabled || !item.enabled || inhibit || !sample || !relayKnown || recoveryOff;
      if (forceOff) {
        state.state = false;
        state.waiting = true;
        state.blockedSequence = source?.sequence ?? -1;
        if (!relayKnown) state.confirmed = null;
        state.error =
          inhibit ??
          (!module.enabled
            ? 'Модуль выключен'
            : !item.enabled
              ? null
              : !relayKnown
                ? 'Выход недоступен'
                : recoveryOff
                  ? 'Ожидается новое измерение после восстановления'
                  : !source
                    ? 'Метеоточка удалена или недоступна'
                    : 'Датчик недоступен или данные устарели');
      } else if (state.waiting && sample.sequence <= state.blockedSequence) {
        state.state = false;
        state.error = 'Ожидается новое измерение после восстановления';
      } else {
        // A failed OFF, an output drift or a new binding must return to confirmed OFF
        // before ordinary hysteresis and minimum ON can take effect again.
        if (relay.value && !state.state) {
          const error = hardware.driveRelay(item.relayId, false);
          if (error) {
            state.confirmed = null;
            state.error = error;
            continue;
          }
          state.confirmed = false;
          state.transitionAt = time;
        }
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
          const { minOnSeconds, minOffSeconds } = thermostatDurations(item);
          const duration = (state.confirmed ? minOnSeconds : minOffSeconds) * 1000;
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
  /** @brief Require a confirmed OFF before replacing an operative permission or configuration. */
  function resetItem(id: string) {
    const item = configuration().items.find((item: SimRecord) => item.id === id);
    runtime.delete(id);
    if (!item) return false;
    const relay = hardware.snapshot().relays.find((channel) => channel.id === item.relayId);
    return (
      Boolean(relay?.valid && relay.value === false) || !hardware.driveRelay(item.relayId, false)
    );
  }
  return {
    step,
    setRemoteMeteo,
    /** @brief Discard old remote grants without evaluating local inputs during boot. */
    clearRemote() {
      remoteMeteo.clear();
    },
    /** @brief Advance only monotonic cycle protection for deterministic simulator checks. */
    advanceTime(milliseconds: number) {
      if (!Number.isFinite(milliseconds) || milliseconds < 0)
        throw new Error('Invalid virtual duration');
      offset += milliseconds;
      step();
    },
    /** @brief Expose the current thermostat state to the caller without handing out driver internals. */
    snapshot(includeRemote = true) {
      const module = configuration(),
        io = hardware.snapshot(),
        time = now();
      return {
        revision: module.revision,
        enabled: module.enabled,
        ports: {
          relays: io.relays.map((relay: SimRecord) => relay.id),
          inputs: io.inputs.map((input: SimRecord) => input.id),
        },
        items: module.items.map((item: SimRecord) => {
          const source = sourceObservation(item.meteoId, time),
            state = runtime.get(item.id),
            relay = io.relays.find((channel: SimRecord) => channel.id === item.relayId);
          const sensorAvailable = Boolean(state && state.temperatureC !== null && !state.waiting);
          const inhibit = inhibitReason(item.id);
          const input = item.inputId
            ? io.inputs.find((channel: SimRecord) => channel.id === item.inputId)
            : null;
          const inputAvailable = Boolean(input?.valid && typeof input.value === 'boolean');
          return {
            ...item,
            ...thermostatDurations(item),
            inhibited: Boolean(inhibit),
            inputLevel: inputAvailable ? input!.value : null,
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
              module.enabled && item.enabled && !inhibit && sensorAvailable && relay?.valid,
            ),
            error:
              inhibit ||
              state?.error ||
              (!sensorAvailable && item.enabled ? 'Датчик недоступен' : null),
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
    /** @brief Clear transient thermostat state after a reboot or configuration change. */
    reset() {
      let stopped = true;
      for (const item of configuration().items) if (!resetItem(item.id)) stopped = false;
      runtime.clear();
      return stopped;
    },
    resetItem,
  };
}

module.exports = {
  createThermostatsMock,
  isFreshMeteoObservation,
  remoteMeteoReference,
  /** @brief Describe a temperature source for the thermostat configuration UI. */
  thermostatSource(item: SimRecord, observation: SimRecord) {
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
