/** @file Simulate how local thermostat observations drive the boiler request and floor pump. */
'use strict';
import type { SimRecord, SimModule, SimHardware } from './model.ts';

const { isFreshMeteoObservation } = require('./thermostats_mock.cts');
const {
  createBoilerProtectionMock,
  defaultBoilerProtection,
  usesBoilerProtection,
  validBoilerProtection,
} = require('./boiler_protection_mock.cts');

const defaultValveOpenDelaySeconds = 180;
const heatingExtensionDefaults = {
  supplyMeteoId: '',
  returnMeteoId: '',
  restartRelayId: '',
};
const heatingExtensionFields = Object.keys(heatingExtensionDefaults);
const pumpProbeDefaults = { pumpSupplyMeteoId: '', pumpReturnMeteoId: '' };
const heatingV19Fields = [
  ...heatingExtensionFields,
  ...Object.keys(pumpProbeDefaults),
  'boilerProtection',
];
const heatingTimingFields = ['pumpOnDelaySeconds', 'pumpOffDelaySeconds'];
const heatingOptionalFields = [...heatingV19Fields, ...heatingTimingFields, 'floorProbes'];
const heatingProbeFields = ['supplyMeteoId', 'returnMeteoId', ...Object.keys(pumpProbeDefaults)];

const emptyHeating = () => ({
  revision: 1,
  enabled: false,
  boilerRelayId: '',
  pumpRelayId: '',
  floorThermostatIds: [],
  airThermostatIds: [],
  valveOpenDelaySeconds: defaultValveOpenDelaySeconds,
  pumpOnDelaySeconds: null,
  pumpOffDelaySeconds: 0,
  floorProbes: [],
  ...heatingExtensionDefaults,
  ...pumpProbeDefaults,
  boilerProtection: { ...defaultBoilerProtection },
});
const heatingRequiredFields = Object.keys(emptyHeating()).filter(
  (field) => field !== 'revision' && !heatingOptionalFields.includes(field),
);

const usesHeatingExtension = (config: SimRecord) =>
  Boolean(config && heatingExtensionFields.some((field) => config[field]));
const usesHeatingV21 = (config: SimRecord) => Boolean(config?.boilerProtection?.powerLineId);
const usesHeatingV22 = (config: SimRecord) =>
  config?.pumpOnDelaySeconds != null || Boolean(config?.pumpOffDelaySeconds);
const usesHeatingV23 = (config: SimRecord) =>
  Array.isArray(config?.floorProbes) && config.floorProbes.length > 0;
const usesHeatingV19 = (config: SimRecord) =>
  Boolean(
    config &&
    (config.pumpSupplyMeteoId ||
      config.pumpReturnMeteoId ||
      usesBoilerProtection(config.boilerProtection)),
  );

const usesHeating = (config: SimRecord) =>
  config &&
  (config.enabled ||
    config.boilerRelayId ||
    config.pumpRelayId ||
    config.floorThermostatIds.length ||
    config.airThermostatIds.length ||
    config.valveOpenDelaySeconds !== defaultValveOpenDelaySeconds ||
    usesHeatingV22(config) ||
    usesHeatingExtension(config) ||
    usesHeatingV19(config));

/** @brief Check the allowed heating keys for the supplied backup version. */
function heatingFieldsMatch(config: SimRecord, required = [], optional = heatingOptionalFields) {
  if (!config || typeof config !== 'object' || Array.isArray(config)) return false;
  const fields = [...heatingRequiredFields, ...required];
  return (
    fields.every((field) => Object.hasOwn(config, field)) &&
    Object.keys(config).every((field) => fields.includes(field) || optional.includes(field))
  );
}

/** @brief Keep only the heating options represented by the target backup schema. */
function backupHeating(config: SimRecord) {
  const {
    revision,
    boilerProtection,
    pumpSupplyMeteoId,
    pumpReturnMeteoId,
    pumpOnDelaySeconds,
    pumpOffDelaySeconds,
    floorProbes,
    ...settings
  } = config;
  const additions = {
    ...(usesHeatingV22(config) && { pumpOnDelaySeconds, pumpOffDelaySeconds }),
    ...(usesHeatingV23(config) && { floorProbes }),
  };
  if (usesHeatingV19(config)) {
    const { powerLineId, ...legacyProtection } = boilerProtection;
    return {
      ...settings,
      ...additions,
      pumpSupplyMeteoId,
      pumpReturnMeteoId,
      boilerProtection: usesHeatingV21(config) ? boilerProtection : legacyProtection,
    };
  }
  if (usesHeatingExtension(settings)) return { ...settings, ...additions };
  return {
    ...Object.fromEntries(heatingRequiredFields.map((field) => [field, settings[field]])),
    ...additions,
  };
}

/** @brief Validate heating settings against the thermostat and boiler protection configuration. */
function validHeating(config: SimRecord, relays: string[]) {
  if (!config || typeof config.enabled !== 'boolean') return false;
  const {
    boilerRelayId,
    pumpRelayId,
    restartRelayId = '',
    supplyMeteoId = '',
    floorThermostatIds,
    airThermostatIds,
    valveOpenDelaySeconds,
    pumpOnDelaySeconds = null,
    pumpOffDelaySeconds = 0,
    floorProbes = [],
    boilerProtection = defaultBoilerProtection,
  } = config;
  const outputs = [boilerRelayId, pumpRelayId, restartRelayId].filter((id) => id !== '');
  if (
    !outputs.every((id) => relays.includes(id)) ||
    new Set(outputs).size !== outputs.length ||
    !heatingProbeFields.every(
      (field) => !Object.hasOwn(config, field) || config[field] === '' || validId(config[field]),
    ) ||
    !Array.isArray(floorThermostatIds) ||
    !Array.isArray(airThermostatIds) ||
    !Number.isInteger(valveOpenDelaySeconds) ||
    valveOpenDelaySeconds < 1 ||
    valveOpenDelaySeconds > 900 ||
    (pumpOnDelaySeconds !== null && !validDelay(pumpOnDelaySeconds, 1)) ||
    !validDelay(pumpOffDelaySeconds, 0) ||
    !validBoilerProtection(boilerProtection, supplyMeteoId, restartRelayId)
  )
    return false;
  const ids = [...floorThermostatIds, ...airThermostatIds];
  return (
    ids.length <= 16 &&
    ids.every(validId) &&
    new Set(ids).size === ids.length &&
    validFloorProbes(floorProbes, floorThermostatIds) &&
    (!config.enabled ||
      Boolean(boilerRelayId && ids.length && (!floorThermostatIds.length || pumpRelayId)))
  );
}

const validDelay = (seconds: number, minimum: number) =>
  Number.isInteger(seconds) && seconds >= minimum && seconds <= 900;

/** @brief Check the identifier format used for references between controllers. */
function validId(id: string) {
  return typeof id === 'string' && /^[a-zA-Z0-9_-]{1,32}$/.test(id);
}

/** @brief Validate the mapping from floor thermostats to temperature probes. */
function validFloorProbes(probes: SimRecord[], floorIds: string[]) {
  return (
    Array.isArray(probes) &&
    probes.length <= floorIds.length &&
    probes.every(
      (row) =>
        row &&
        typeof row === 'object' &&
        !Array.isArray(row) &&
        Object.keys(row).length === 2 &&
        floorIds.includes(row.thermostatId) &&
        validId(row.meteoId),
    ) &&
    new Set(probes.map(({ thermostatId }) => thermostatId)).size === probes.length
  );
}

/** @brief Reject heating zones whose assigned thermostat is missing. */
function heatingThermostatsExist(heating: SimModule, thermostats: SimModule) {
  return (
    Array.isArray(thermostats) &&
    [...heating.floorThermostatIds, ...heating.airThermostatIds].every((id) =>
      thermostats.some((row) => row?.id === id && row.mode === 'heating'),
    )
  );
}

/** @brief Restrict boiler and floor probes to compatible temperature sensors. */
function isHeatingProbe(item: SimRecord) {
  return (
    item.sensorType === 'onewire' ||
    item.sensorType === 'ntc10k' ||
    (item.sensorType === 'modbus_rtu' && item.modbus?.sensorModel === 'ntc10k')
  );
}

/** @brief Prevent changes that would leave a heating circuit without a suitable probe. */
function validHeatingProbeChanges(heating: SimModule, previous: SimRecord, meteo: SimModule) {
  const selectable = (id: string) =>
    meteo.some((item: SimRecord) => item.id === id && isHeatingProbe(item));
  const priorFloor = new Map(
    (previous.floorProbes ?? []).map(({ thermostatId, meteoId }: SimRecord) => [
      thermostatId,
      meteoId,
    ]),
  );
  return (
    heatingProbeFields.every((field) => {
      const id = heating[field];
      return !id || id === previous[field] || selectable(id);
    }) &&
    (heating.floorProbes ?? []).every(
      ({ thermostatId, meteoId }: SimRecord) =>
        priorFloor.get(thermostatId) === meteoId || selectable(meteoId),
    )
  );
}

/** @brief Simulate the autonomous heating cycle with virtual relays and a controllable clock. */
function createHeatingMock({
  hardware,
  config,
  thermostats,
  observation,
  now,
  incident,
  saveIncident,
  powerEvidence,
  remotePowerLines,
}: {
  hardware: SimHardware;
  config: () => SimModule;
  thermostats: () => SimModule;
  observation: (id: string) => SimRecord;
  now: () => number;
  incident: () => SimRecord | null;
  saveIncident: (value: SimRecord | null) => void;
  powerEvidence: (id: string) => SimRecord;
  remotePowerLines: () => SimRecord[];
}) {
  const opening = new Map();
  let thermostatRevision: number | undefined;
  let boilerDemand = false;
  let pumpDemand = false;
  let floorWasServed = false;
  let pumpRunOnUntil: number | null = null;
  let pumpDelayState: string | null = null;
  let error = '';
  let inhibit = '';
  const protection = createBoilerProtectionMock({
    relay,
    setRelay: set,
    stopHeating: () => stop(),
    incident,
    saveIncident,
    powerEvidence,
  });

  /** @brief Access the assigned virtual relay using the simulator hardware contract. */
  function relay(id: string) {
    const channel = !!id && hardware.snapshot().relays.find((row: SimRecord) => row.id === id);
    return channel && channel.valid && typeof channel.value === 'boolean' ? channel.value : null;
  }

  /** @brief Apply the requested relay state through the hardware driver. */
  function set(id: string, on: boolean) {
    return !id || relay(id) === on || (!hardware.driveRelay(id, on) && relay(id) === on);
  }

  /** @brief Clear pending pump transitions and request shutdown of the assigned outputs. */
  function stop(...assignments: SimRecord[]) {
    opening.clear();
    resetPumpDelay();
    boilerDemand = pumpDemand = false;
    for (const { boilerRelayId, pumpRelayId, restartRelayId } of assignments.length
      ? assignments
      : [config()]) {
      if (!set(boilerRelayId, false)) error = 'Выключение запроса тепла не подтверждено';
      if (!set(pumpRelayId, false)) error = 'Выключение насоса не подтверждено';
      if (!set(restartRelayId, false)) error = 'Выключение контактора котла не подтверждено';
    }
    return !error;
  }

  /** @brief Discard any outstanding delayed pump transition. */
  function resetPumpDelay() {
    floorWasServed = false;
    pumpRunOnUntil = null;
    pumpDelayState = null;
  }

  /** @brief Determine whether a zone can participate in the current heating cycle. */
  function healthyZone(row: SimRecord) {
    return (
      row.mode === 'heating' &&
      row.enabled &&
      row.available &&
      !row.error &&
      !row.usingCachedTemperature
    );
  }

  /** @brief Resolve the configured heating circuits against current thermostat observations. */
  function zones(current: SimRecord, observed: SimRecord, time: number) {
    const { floorThermostatIds, airThermostatIds, valveOpenDelaySeconds, pumpOnDelaySeconds } =
      current;
    const used = new Set([...floorThermostatIds, ...airThermostatIds]);
    return observed.items
      .filter((row: SimRecord) => row.mode === 'heating' || used.has(row.id))
      .map((row: SimRecord) => {
        const demand = observed.enabled && healthyZone(row) && row.state === true;
        const open = demand && row.actual === true && used.has(row.id) && current.enabled;
        const since = opening.get(row.id);
        const delay = floorThermostatIds.includes(row.id)
          ? (pumpOnDelaySeconds ?? valveOpenDelaySeconds)
          : valveOpenDelaySeconds;
        const { id, name, mode, temperatureC, setpointC } = row;
        return {
          id,
          name,
          mode,
          temperatureC,
          setpointC,
          valveActual: row.actual,
          demand,
          ready: open && since !== undefined && time - since >= delay * 1000,
        };
      });
  }

  /** @brief Evaluate one heating cycle using the current virtual clock and inputs. */
  function step() {
    const current = config();
    if (
      !current.enabled &&
      !current.boilerRelayId &&
      !current.pumpRelayId &&
      !current.restartRelayId &&
      !current.boilerProtection.targetC
    )
      return;
    const { floorThermostatIds, airThermostatIds, boilerRelayId, pumpRelayId } = current;
    const observed = thermostats();
    const time = now();
    const supply = temperature(current.supplyMeteoId);
    const holdBoiler = protection.holdBoiler(current, time, supply);
    // Let an existing restart pulse finish. Normal operation needs a healthy journal
    // and a full valve-opening delay after recovery.
    const storageFault = current.enabled && !holdBoiler && !hardware.stateStorageSnapshot().valid;
    if (inhibit || storageFault) {
      error = '';
      stop();
      error ||= inhibit || 'Автоматика отопления временно заблокирована';
      protection.observe(current, time, supply, false);
      return;
    }
    if (thermostatRevision !== observed.revision) {
      opening.clear();
      resetPumpDelay();
      thermostatRevision = observed.revision;
    }
    const eligible = new Set([...floorThermostatIds, ...airThermostatIds]);
    for (const id of opening.keys()) if (!eligible.has(id)) opening.delete(id);
    for (const row of observed.items) {
      if (
        current.enabled &&
        !holdBoiler &&
        observed.enabled &&
        eligible.has(row.id) &&
        healthyZone(row) &&
        row.state === true &&
        row.actual === true
      ) {
        if (!opening.has(row.id)) opening.set(row.id, time);
      } else opening.delete(row.id);
    }
    const readings = zones(current, observed, time);
    const ready = readings.filter((row: SimRecord) => row.ready);
    const floorReady =
      !holdBoiler &&
      Boolean(pumpRelayId) &&
      ready.some(({ id }: SimRecord) => floorThermostatIds.includes(id));
    const radiatorReady = ready.some(({ id }: SimRecord) => airThermostatIds.includes(id));
    const floorClosed =
      current.enabled &&
      observed.enabled &&
      !holdBoiler &&
      floorThermostatIds.every((id: string) =>
        observed.items.some(
          (row: SimRecord) =>
            row.id === id && healthyZone(row) && row.state === false && row.actual === false,
        ),
      );
    if (floorReady || !floorClosed || relay(pumpRelayId) !== true) {
      pumpRunOnUntil = null;
    } else if (floorWasServed && current.pumpOffDelaySeconds > 0) {
      pumpRunOnUntil = time + current.pumpOffDelaySeconds * 1000;
    }
    if (pumpRunOnUntil !== null && time >= pumpRunOnUntil) pumpRunOnUntil = null;
    const waitingForValve =
      !floorReady &&
      current.enabled &&
      !holdBoiler &&
      readings.some(
        (row: SimRecord) =>
          floorThermostatIds.includes(row.id) && row.demand && row.valveActual === true,
      );
    pumpDelayState =
      pumpRunOnUntil !== null ? 'waiting-off' : waitingForValve ? 'waiting-on' : null;
    pumpDemand = floorReady || pumpRunOnUntil !== null;
    error = '';
    if (
      !holdBoiler &&
      (!current.enabled || relay(current.restartRelayId) === true) &&
      !set(current.restartRelayId, false)
    ) {
      error = 'Выключение контактора котла не подтверждено';
      stop();
      protection.observe(current, time, supply, false);
      return;
    }
    if (
      !radiatorReady &&
      (!floorReady || relay(pumpRelayId) !== true) &&
      !set(boilerRelayId, false)
    )
      error = 'Выключение запроса тепла не подтверждено';
    if (!set(pumpRelayId, pumpDemand)) error = 'Состояние насоса не подтверждено';
    floorWasServed = floorReady && relay(pumpRelayId) === true;
    boilerDemand = !holdBoiler && !error && (radiatorReady || floorWasServed);
    if (!set(boilerRelayId, boilerDemand)) error = 'Состояние реле котла не подтверждено';
    if (error) stop();
    protection.observe(current, time, supply, boilerDemand && relay(boilerRelayId) === true);
  }

  /** @brief Return a fresh probe temperature or null if the source cannot be trusted. */
  function temperature(id?: string) {
    const sample = id && observation(id);
    return sample && isFreshMeteoObservation(sample) ? sample.temperatureC : null;
  }

  return {
    step,
    inhibited: () => Boolean(inhibit),
    /** @brief Release the simulated heating lock after its cause is cleared. */
    clearInhibit() {
      if (error === inhibit) error = '';
      inhibit = '';
    },
    /** @brief Keep outputs disabled and retain the reason until explicitly cleared. */
    latchInhibit(reason: string) {
      inhibit = reason;
      error = reason;
    },
    /** @brief Apply the requested operating mode's shutdown policy. */
    stopForMode() {
      const current = config();
      error = '';
      protection.holdBoiler(
        { ...current, enabled: false },
        now(),
        temperature(current.supplyMeteoId),
      );
      const stopped = stop();
      if (!stopped) inhibit = error;
      else error = inhibit;
      return stopped;
    },
    /** @brief End a boiler restart pulse when its configured duration expires. */
    enforcePulseDeadline() {
      const current = config();
      protection.holdBoiler(current, now(), temperature(current.supplyMeteoId));
    },
    /** @brief Clear transient heating state after a reboot or configuration change. */
    reset(...assignments: SimRecord[]) {
      error = '';
      const stopped = stop(...assignments);
      if (stopped) protection.reset();
      return stopped;
    },
    /** @brief Expose the current heating state to the caller without handing out driver internals. */
    snapshot(includeRemote = false) {
      const current = config();
      const observed = thermostats();
      const floorProbes = new Map<string, string>(
        current.floorProbes.map(({ thermostatId, meteoId }: SimRecord) => [thermostatId, meteoId]),
      );
      const boilerActual = relay(current.boilerRelayId);
      const supplyTemperatureC = temperature(current.supplyMeteoId);
      return {
        ...current,
        supported: hardware.snapshot().relays.length > 0,
        sceneControl: true,
        boilerActual,
        pumpActual: relay(current.pumpRelayId),
        boilerDemand,
        pumpDemand,
        pumpDelayState,
        supplyTemperatureC,
        ...(includeRemote && { remotePowerLines: remotePowerLines() }),
        returnTemperatureC: temperature(current.returnMeteoId),
        pumpSupplyTemperatureC: temperature(current.pumpSupplyMeteoId),
        pumpReturnTemperatureC: temperature(current.pumpReturnMeteoId),
        floorTemperatures: current.floorThermostatIds.map((id: string) => ({
          id,
          name: observed.items.find((row: SimRecord) => row.id === id)?.name || id,
          temperatureC: temperature(floorProbes.get(id)),
        })),
        ...protection.snapshot(current, supplyTemperatureC, boilerDemand && boilerActual === true),
        thermostats: zones(current, observed, now()),
        error: error || null,
      };
    },
  };
}

module.exports = {
  backupHeating,
  createHeatingMock,
  emptyHeating,
  heatingExtensionFields,
  heatingTimingFields,
  heatingV19Fields,
  heatingFieldsMatch,
  heatingThermostatsExist,
  isHeatingProbe,
  usesHeating,
  usesHeatingExtension,
  usesHeatingV19,
  usesHeatingV21,
  usesHeatingV22,
  usesHeatingV23,
  validHeating,
  validHeatingProbeChanges,
};
