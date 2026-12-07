/** @file Simulate the boiler's low-temperature alarm and one-shot contactor pulse. */
'use strict';

const { remotePowerReference } = require('./power_mock.cjs');

const defaultBoilerProtection = Object.freeze({
  targetC: 0,
  deltaC: 10,
  delaySeconds: 300,
  restartOffSeconds: 5,
  restart: false,
  notify: false,
  powerLineId: '',
});
const legacyGuardFields = Object.keys(defaultBoilerProtection).filter(
  (field) => field !== 'powerLineId',
);

function validBoilerProtection(value, supplyMeteoId, restartRelayId) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const {
    targetC,
    deltaC,
    delaySeconds,
    restartOffSeconds,
    restart,
    notify,
    powerLineId = '',
  } = value;
  return (
    legacyGuardFields.every((field) => Object.hasOwn(value, field)) &&
    Object.keys(value).every((field) => Object.hasOwn(defaultBoilerProtection, field)) &&
    typeof powerLineId === 'string' &&
    (powerLineId === '' ||
      /^[a-zA-Z0-9_-]{1,32}$/.test(powerLineId) ||
      remotePowerReference(powerLineId)) &&
    Number.isFinite(targetC) &&
    (targetC === 0 || (targetC >= 5 && targetC <= 125 && Boolean(supplyMeteoId))) &&
    Number.isFinite(deltaC) &&
    deltaC >= 0.5 &&
    deltaC <= 50 &&
    (!targetC || deltaC < targetC) &&
    Number.isInteger(delaySeconds) &&
    delaySeconds >= 10 &&
    delaySeconds <= 3600 &&
    Number.isInteger(restartOffSeconds) &&
    restartOffSeconds >= 1 &&
    restartOffSeconds <= 60 &&
    typeof restart === 'boolean' &&
    (!restart || (targetC > 0 && Boolean(restartRelayId))) &&
    typeof notify === 'boolean'
  );
}

const usesBoilerProtection = (value) =>
  Boolean(
    value &&
    Object.keys(defaultBoilerProtection).some(
      (field) => Object.hasOwn(value, field) && value[field] !== defaultBoilerProtection[field],
    ),
  );

function sameBoilerProtectionCriteria(before, after) {
  return (
    before.supplyMeteoId === after.supplyMeteoId &&
    ['targetC', 'deltaC', 'delaySeconds'].every(
      (field) => before.boilerProtection[field] === after.boilerProtection[field],
    )
  );
}

function createBoilerProtectionMock({
  relay,
  setRelay,
  stopHeating,
  incident,
  saveIncident,
  powerEvidence,
}) {
  let lowSince = null;
  let powerRevision = null;
  let pulseUntil = null;
  let pendingOff = false;
  let restartFailed = false;
  let volatileAlarm = false;
  let recovered = false;
  let restartOutcome = 'idle';

  function persist(value) {
    try {
      saveIncident(value);
      return true;
    } catch {
      return false;
    }
  }

  function restartAvailable(current, blocked) {
    const protection = current.boilerProtection;
    return Boolean(
      current.enabled &&
      protection.targetC &&
      protection.restart &&
      current.restartRelayId &&
      !blocked &&
      relay(current.restartRelayId) !== null,
    );
  }

  function powerBlock(evidence) {
    if (!evidence || evidence.status === 'online') return '';
    return evidence.status === 'outage' ? 'power-off' : 'power-unavailable';
  }

  function holdBoiler(current, time, supply) {
    if (pulseUntil === null && !pendingOff) return false;
    const { restartRelayId, boilerRelayId, pumpRelayId, boilerProtection: protection } = current;
    if (
      pulseUntil !== null &&
      time < pulseUntil &&
      current.enabled &&
      protection.restart &&
      supply !== null &&
      supply < protection.targetC &&
      relay(restartRelayId) === true &&
      relay(boilerRelayId) === false &&
      (!pumpRelayId || relay(pumpRelayId) === false)
    )
      return true;

    const elapsed = pulseUntil !== null && time >= pulseUntil;
    const wasPulsing = pulseUntil !== null;
    pulseUntil = null;
    pendingOff = !setRelay(restartRelayId, false);
    if (wasPulsing)
      restartOutcome = pendingOff
        ? 'unconfirmed'
        : elapsed
          ? 'relay-cycle-confirmed'
          : 'interrupted';
    restartFailed ||= pendingOff;
    return pendingOff;
  }

  function observe(current, time, supply, confirmedRequest) {
    const protection = current.boilerProtection;
    if (!protection.targetC) return;
    const evidence = protection.powerLineId ? powerEvidence(protection.powerLineId) : null;
    if (powerBlock(evidence)) {
      lowSince = null;
      return;
    }
    const nextPowerRevision = evidence?.revision ?? null;
    if (powerRevision !== nextPowerRevision) {
      lowSince = null;
      powerRevision = nextPowerRevision;
    }
    if (supply !== null && supply >= protection.targetC) {
      lowSince = null;
      if (incident() || volatileAlarm) recovered = true;
      volatileAlarm = false;
      if (!incident() || persist(null)) restartFailed = false;
      return;
    }
    if (incident() || volatileAlarm) return;
    if (!confirmedRequest || supply === null || supply > protection.targetC - protection.deltaC) {
      lowSince = null;
      return;
    }
    lowSince ??= time;
    if (time - lowSince < protection.delaySeconds * 1000) return;

    // Never cut power without saving the attempt first. Persistence failure leaves an alarm only.
    volatileAlarm = !persist({ attempted: false });
    recovered = false;
    restartOutcome = 'idle';
    if (!protection.restart) return;
    restartFailed = true;
    restartOutcome = 'unconfirmed';
    if (volatileAlarm || !restartAvailable(current) || relay(current.restartRelayId) !== false)
      return;
    if (!persist({ attempted: true }) || !stopHeating()) return;
    if (!setRelay(current.restartRelayId, true)) {
      pendingOff = !setRelay(current.restartRelayId, false);
      return;
    }
    restartFailed = false;
    restartOutcome = 'pulsing';
    pulseUntil = time + protection.restartOffSeconds * 1000;
  }

  function snapshot(current, supply, confirmedRequest) {
    const protection = current.boilerProtection;
    const evidence = protection.powerLineId ? powerEvidence(protection.powerLineId) : null;
    const blocked = powerBlock(evidence);
    const available = restartAvailable(current, blocked);
    const alarm = Boolean(incident() || volatileAlarm);
    let state = 'off';
    if (protection.targetC) {
      if (blocked) state = blocked;
      else if (alarm) state = 'alarm';
      else if (!current.enabled || !confirmedRequest) state = 'idle';
      else if (supply === null) state = 'sensor-unavailable';
      else state = lowSince === null ? 'normal' : 'waiting';
    }

    let restartState = 'idle';
    if (pulseUntil !== null) restartState = 'pulsing';
    else if (restartFailed) restartState = 'unavailable';
    else if (incident()?.attempted) restartState = 'attempted';
    else if (protection.restart && (alarm || !available)) restartState = 'unavailable';
    return {
      boilerProtectionState: state,
      boilerProtectionAlarm: alarm,
      boilerProtectionRestartState: restartState,
      boilerProtectionRestartAvailable: available,
      boilerProtectionRecovered: recovered,
      boilerProtectionRestartOutcome:
        restartOutcome === 'idle' && incident()?.attempted ? 'unconfirmed' : restartOutcome,
    };
  }

  return {
    holdBoiler,
    observe,
    snapshot,
    reset() {
      lowSince = null;
      powerRevision = null;
      pulseUntil = null;
      pendingOff = false;
      restartFailed = false;
      volatileAlarm = false;
      recovered = false;
      restartOutcome = 'idle';
    },
  };
}

module.exports = {
  createBoilerProtectionMock,
  defaultBoilerProtection,
  sameBoilerProtectionCriteria,
  usesBoilerProtection,
  validBoilerProtection,
};
