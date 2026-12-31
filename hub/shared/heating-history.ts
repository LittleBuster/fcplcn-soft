/**
 * @file heating-history.ts
 * @brief Public history of measured heating temperatures and confirmed output states.
 */
export type HeatingHistoryPeriod = 'day' | 'week';

export interface HeatingHistoryCircuit {
  id: string;
  name: string;
}

export interface HeatingHistoryPoint {
  at: string;
  boilerSupplyC: number | null;
  boilerReturnC: number | null;
  pumpSupplyC: number | null;
  pumpReturnC: number | null;
  floor: { id: string; temperatureC: number | null }[];
}

export interface HeatingHistoryInterval {
  from: string;
  to: string;
  boilerOn: boolean | null;
  pumpOn: boolean | null;
  alarmOn: boolean | null;
}

export interface HeatingHistory {
  deviceName: string;
  period: HeatingHistoryPeriod;
  from: string;
  to: string;
  sampleIntervalMs: number;
  circuits: HeatingHistoryCircuit[];
  points: HeatingHistoryPoint[];
  intervals: HeatingHistoryInterval[];
  demo?: boolean;
}
