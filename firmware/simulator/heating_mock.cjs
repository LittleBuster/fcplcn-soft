/** @file Simulate how local thermostat observations drive the boiler request and floor pump. */
'use strict';

const { isFreshMeteoObservation } = require('./thermostats_mock.cjs');
const {
  createBoilerProtectionMock,
  defaultBoilerProtection,
  usesBoilerProtection,
  validBoilerProtection,
} = require('./boiler_protection_mock.cjs');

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

const usesHeatingExtension = (config) =>
  Boolean(config && heatingExtensionFields.some((field) => config[field]));
const usesHeatingV21 = (config) => Boolean(config?.boilerProtection?.powerLineId);
const usesHeatingV22 = (config) =>
  config?.pumpOnDelaySeconds != null || Boolean(config?.pumpOffDelaySeconds);
const usesHeatingV23 = (config) =>
  Array.isArray(config?.floorProbes) && config.floorProbes.length > 0;
const usesHeatingV19 = (config) =>
  Boolean(
    config &&
    (config.pumpSupplyMeteoId ||
      config.pumpReturnMeteoId ||
      usesBoilerProtection(config.boilerProtection)),
  );

const usesHeating = (config) =>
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

function heatingFieldsMatch(config, required = [], optional = heatingOptionalFields) {
  if (!config || typeof config !== 'object' || Array.isArray(config)) return false;
  const fields = [...heatingRequiredFields, ...required];
  return (
    fields.every((field) => Object.hasOwn(config, field)) &&
    Object.keys(config).every((field) => fields.includes(field) || optional.includes(field))
  );
}

function backupHeating(config) {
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

function validHeating(config, relays) {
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

const validDelay = (seconds, minimum) =>
  Number.isInteger(seconds) && seconds >= minimum && seconds <= 900;

function validId(id) {
  return typeof id === 'string' && /^[a-zA-Z0-9_-]{1,32}$/.test(id);
}

function validFloorProbes(probes, floorIds) {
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

function heatingThermostatsExist(heating, thermostats) {
  return (
    Array.isArray(thermostats) &&
    [...heating.floorThermostatIds, ...heating.airThermostatIds].every((id) =>
      thermostats.some((row) => row?.id === id && row.mode === 'heating'),
    )
  );
}

function isHeatingProbe(item) {
  return (
    item.sensorType === 'onewire' ||
    item.sensorType === 'ntc10k' ||
    (item.sensorType === 'modbus_rtu' && item.modbus?.sensorModel === 'ntc10k')
  );
}

function validHeatingProbeChanges(heating, previous, meteo) {
  const selectable = (id) => meteo.some((item) => item.id === id && isHeatingProbe(item));
  const priorFloor = new Map(
    (previous.floorProbes ?? []).map(({ thermostatId, meteoId }) => [thermostatId, meteoId]),
  );
  return (
    heatingProbeFields.every((field) => {
      const id = heating[field];
      return !id || id === previous[field] || selectable(id);
    }) &&
    (heating.floorProbes ?? []).every(
      ({ thermostatId, meteoId }) =>
        priorFloor.get(thermostatId) === meteoId || selectable(meteoId),
    )
  );
}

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
}) {
  const opening = new Map();
  let thermostatRevision;
  let boilerDemand = false;
  let pumpDemand = false;
  let floorWasServed = false;
  let pumpRunOnUntil = null;
  let pumpDelayState = null;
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

  function relay(id) {
    const channel = id && hardware.snapshot().relays.find((row) => row.id === id);
    return channel?.valid && typeof channel.value === 'boolean' ? channel.value : null;
  }

  function set(id, on) {
    return !id || relay(id) === on || (!hardware.driveRelay(id, on) && relay(id) === on);
  }

  function stop(...assignments) {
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

  function resetPumpDelay() {
    floorWasServed = false;
    pumpRunOnUntil = null;
    pumpDelayState = null;
  }

  function healthyZone(row) {
    return (
      row.mode === 'heating' &&
      row.enabled &&
      row.available &&
      !row.error &&
      !row.usingCachedTemperature
    );
  }

  function zones(current, observed, time) {
    const { floorThermostatIds, airThermostatIds, valveOpenDelaySeconds, pumpOnDelaySeconds } =
      current;
    const used = new Set([...floorThermostatIds, ...airThermostatIds]);
    return observed.items
      .filter((row) => row.mode === 'heating' || used.has(row.id))
      .map((row) => {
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
    if (inhibit) {
      error = '';
      stop();
      error ||= inhibit;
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
    const ready = readings.filter((row) => row.ready);
    const floorReady =
      !holdBoiler &&
      Boolean(pumpRelayId) &&
      ready.some(({ id }) => floorThermostatIds.includes(id));
    const radiatorReady = ready.some(({ id }) => airThermostatIds.includes(id));
    const floorClosed =
      current.enabled &&
      observed.enabled &&
      !holdBoiler &&
      floorThermostatIds.every((id) =>
        observed.items.some(
          (row) => row.id === id && healthyZone(row) && row.state === false && row.actual === false,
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
        (row) => floorThermostatIds.includes(row.id) && row.demand && row.valveActual === true,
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

  function temperature(id) {
    const sample = id && observation(id);
    return isFreshMeteoObservation(sample) ? sample.temperatureC : null;
  }

  return {
    step,
    inhibited: () => Boolean(inhibit),
    clearInhibit() {
      if (error === inhibit) error = '';
      inhibit = '';
    },
    latchInhibit(reason) {
      inhibit = reason;
      error = reason;
    },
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
    enforcePulseDeadline() {
      const current = config();
      protection.holdBoiler(current, now(), temperature(current.supplyMeteoId));
    },
    reset(...assignments) {
      error = '';
      const stopped = stop(...assignments);
      if (stopped) protection.reset();
      return stopped;
    },
    snapshot(includeRemote = false) {
      const current = config();
      const observed = thermostats();
      const floorProbes = new Map(
        current.floorProbes.map(({ thermostatId, meteoId }) => [thermostatId, meteoId]),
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
        floorTemperatures: current.floorThermostatIds.map((id) => ({
          id,
          name: observed.items.find((row) => row.id === id)?.name || id,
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
