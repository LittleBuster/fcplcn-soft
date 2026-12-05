/** @file Simulate how local thermostat observations drive the boiler request and floor pump. */
'use strict';

const emptyHeating = () => ({
  revision: 1,
  enabled: false,
  boilerRelayId: '',
  pumpRelayId: '',
  floorThermostatIds: [],
  airThermostatIds: [],
  valveOpenDelaySeconds: 180,
});

const usesHeating = (config) =>
  config &&
  (config.enabled ||
    config.boilerRelayId ||
    config.pumpRelayId ||
    config.floorThermostatIds.length ||
    config.airThermostatIds.length ||
    config.valveOpenDelaySeconds !== 180);

function validHeating(config, relays) {
  if (!config || typeof config.enabled !== 'boolean') return false;
  const {
    boilerRelayId,
    pumpRelayId,
    floorThermostatIds,
    airThermostatIds,
    valveOpenDelaySeconds,
  } = config;
  if (
    ![boilerRelayId, pumpRelayId].every((id) => id === '' || relays.includes(id)) ||
    (boilerRelayId && boilerRelayId === pumpRelayId) ||
    !Array.isArray(floorThermostatIds) ||
    !Array.isArray(airThermostatIds) ||
    !Number.isInteger(valveOpenDelaySeconds) ||
    valveOpenDelaySeconds < 1 ||
    valveOpenDelaySeconds > 900
  )
    return false;
  const ids = [...floorThermostatIds, ...airThermostatIds];
  return (
    ids.length <= 16 &&
    ids.every((id) => typeof id === 'string' && /^[a-zA-Z0-9_-]{1,32}$/.test(id)) &&
    new Set(ids).size === ids.length &&
    (!config.enabled ||
      Boolean(boilerRelayId && ids.length && (!floorThermostatIds.length || pumpRelayId)))
  );
}

function heatingThermostatsExist(heating, thermostats) {
  return [...heating.floorThermostatIds, ...heating.airThermostatIds].every((id) =>
    thermostats.some((row) => row.id === id && row.mode === 'heating'),
  );
}

function createHeatingMock({ hardware, config, thermostats, now }) {
  const opening = new Map();
  let thermostatRevision;
  let boilerDemand = false;
  let pumpDemand = false;
  let error = '';

  function relay(id) {
    const channel = id && hardware.snapshot().relays.find((row) => row.id === id);
    return channel?.valid && typeof channel.value === 'boolean' ? channel.value : null;
  }

  function set(id, on) {
    return !id || relay(id) === on || (!hardware.driveRelay(id, on) && relay(id) === on);
  }

  function stop(...assignments) {
    opening.clear();
    boilerDemand = pumpDemand = false;
    for (const { boilerRelayId, pumpRelayId } of assignments.length ? assignments : [config()]) {
      if (!set(boilerRelayId, false)) error = 'Выключение запроса тепла не подтверждено';
      if (!set(pumpRelayId, false)) error = 'Выключение насоса не подтверждено';
    }
    return !error;
  }

  function zones(current, observed, time) {
    const { floorThermostatIds, airThermostatIds, valveOpenDelaySeconds } = current;
    const used = new Set([...floorThermostatIds, ...airThermostatIds]);
    return observed.items
      .filter((row) => row.mode === 'heating' || used.has(row.id))
      .map((row) => {
        const demand = observed.enabled && row.enabled && row.available && row.state === true;
        const open = demand && row.actual === true && used.has(row.id) && current.enabled;
        const since = opening.get(row.id);
        const { id, name, mode, temperatureC, setpointC } = row;
        return {
          id,
          name,
          mode,
          temperatureC,
          setpointC,
          valveActual: row.actual,
          demand,
          ready: open && since !== undefined && time - since >= valveOpenDelaySeconds * 1000,
        };
      });
  }

  function step() {
    const current = config();
    if (!current.enabled && !current.boilerRelayId && !current.pumpRelayId) return;
    const { floorThermostatIds, airThermostatIds, boilerRelayId, pumpRelayId } = current;
    const observed = thermostats();
    const time = now();
    if (thermostatRevision !== observed.revision) {
      opening.clear();
      thermostatRevision = observed.revision;
    }
    const eligible = new Set([...floorThermostatIds, ...airThermostatIds]);
    for (const id of opening.keys()) if (!eligible.has(id)) opening.delete(id);
    for (const row of observed.items) {
      if (
        current.enabled &&
        observed.enabled &&
        eligible.has(row.id) &&
        row.mode === 'heating' &&
        row.enabled &&
        row.available &&
        row.state === true &&
        row.actual === true
      ) {
        if (!opening.has(row.id)) opening.set(row.id, time);
      } else opening.delete(row.id);
    }
    const ready = zones(current, observed, time).filter((row) => row.ready);
    pumpDemand = ready.some(({ id }) => floorThermostatIds.includes(id)) && Boolean(pumpRelayId);
    const radiatorReady = ready.some(({ id }) => airThermostatIds.includes(id));
    error = '';
    if (
      !radiatorReady &&
      (!pumpDemand || relay(pumpRelayId) !== true) &&
      !set(boilerRelayId, false)
    )
      error = 'Выключение запроса тепла не подтверждено';
    if (!set(pumpRelayId, pumpDemand)) error = 'Состояние насоса не подтверждено';
    boilerDemand = !error && (radiatorReady || (pumpDemand && relay(pumpRelayId) === true));
    if (!set(boilerRelayId, boilerDemand)) error = 'Состояние реле котла не подтверждено';
    if (error) stop();
  }

  return {
    step,
    reset(...assignments) {
      error = '';
      return stop(...assignments);
    },
    snapshot() {
      const current = config();
      return {
        ...current,
        supported: hardware.snapshot().relays.length > 0,
        boilerActual: relay(current.boilerRelayId),
        pumpActual: relay(current.pumpRelayId),
        boilerDemand,
        pumpDemand,
        thermostats: zones(current, thermostats(), now()),
        error: error || null,
      };
    },
  };
}

module.exports = {
  createHeatingMock,
  emptyHeating,
  heatingThermostatsExist,
  usesHeating,
  validHeating,
};
