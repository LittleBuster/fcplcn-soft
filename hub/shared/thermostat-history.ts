/**
 * @file thermostat-history.ts
 * @brief Thermostat temperatures and relay-state intervals returned by history queries.
 */
export type ThermostatHistoryPeriod = 'day' | 'week';

export interface ThermostatHistoryPoint {
  at: string;
  temperatureC: number | null;
}

export interface ThermostatHistoryInterval {
  from: string;
  to: string;
  setpointC: number | null;
  relayOn: boolean | null;
}

export interface ThermostatHistory {
  deviceName: string;
  thermostatName: string;
  period: ThermostatHistoryPeriod;
  from: string;
  to: string;
  points: ThermostatHistoryPoint[];
  intervals: ThermostatHistoryInterval[];
}
