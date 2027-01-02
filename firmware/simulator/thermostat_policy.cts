/** @file thermostat_policy.cts @brief Validate and migrate per-thermostat relay dwell times. */
'use strict';
import type { SimRecord } from './model.ts';

const defaultCycleSeconds = 60;

/** @brief Reject invalid seconds but allow older clients to leave either setting unchanged. */
function validThermostatDurations(item: SimRecord, required = false) {
  return ['minOnSeconds', 'minOffSeconds'].every(
    (field) =>
      (!required && item[field] === undefined) ||
      (Number.isInteger(item[field]) && item[field] >= 0 && item[field] <= 86400),
  );
}

/** @brief Resolve omitted fields by stable thermostat ID before falling back to legacy defaults. */
function thermostatDurations(item: SimRecord, previous?: SimRecord) {
  return {
    minOnSeconds: item.minOnSeconds ?? previous?.minOnSeconds ?? defaultCycleSeconds,
    minOffSeconds: item.minOffSeconds ?? previous?.minOffSeconds ?? defaultCycleSeconds,
  };
}

/** @brief Only a non-default setting requires the extended portable backup format. */
function hasCustomThermostatDurations(item: SimRecord) {
  const { minOnSeconds, minOffSeconds } = thermostatDurations(item);
  return minOnSeconds !== defaultCycleSeconds || minOffSeconds !== defaultCycleSeconds;
}

/** @brief Discard obsolete v6 fields and keep default settings compatible with older records. */
function withoutThermostatDurations(item: SimRecord) {
  const { minOnSeconds, minOffSeconds, ...current } = item;
  return current;
}

module.exports = {
  validThermostatDurations,
  thermostatDurations,
  hasCustomThermostatDurations,
  withoutThermostatDurations,
};
