/**
 * @file registry-state.ts
 * @brief Shared registry observation state and wire validation.
 */
import type { ControllerKind, WritableControllerKind } from '../../shared/types.js';
import type { HeatingAlarmStatus, PowerAlarmStatus } from '../engine-types.js';

export const MAX_SEQUENCE = 0xffff_ffff;
export const reservedKeys = new Set(['__proto__', 'prototype', 'constructor']);

export interface RegistryTransport {
  /** Publish once; implementations must never queue or retransmit an offline command. */
  publish(topic: string, payload: string, expirySeconds: number): Promise<void>;
}

export interface Observation<T = Record<string, unknown>> {
  data: T;
  at: number;
  wall: string;
  live: boolean;
  epoch: number;
  /** Estimated sample time in the hub's monotonic clock, accounting for delivery delay. */
  sampleAt?: number;
}

export type AlarmObservation =
  | { kind: 'heating'; observation: Observation<HeatingAlarmStatus> }
  | { kind: 'power'; observation: Observation<PowerAlarmStatus> }
  | { kind: 'security' | 'leaks'; observation: Observation };

export interface Device {
  id: string;
  heartbeat?: Observation;
  heatingAlarm?: Observation<HeatingAlarmStatus>;
  powerAlarm?: Observation<PowerAlarmStatus>;
  /** Live reports awaiting boot and uptime confirmation, separate from control targets. */
  deferredAlarms: AlarmObservation[];
  controllers: Map<ControllerKind, Observation & { retained: boolean }>;
  /** Latest confirmed tick by topic, independent of candidates for an unconfirmed boot. */
  sampleTicks: Map<ControllerKind | 'heating' | 'power', number>;
  availability: 'online' | 'offline' | 'unknown';
  retiredBoots: Set<string>;
  sequences: Map<WritableControllerKind, { bootId: string; value: number }>;
  connectionGeneration: number;
}

/** @brief An operational refusal that the local HTTP API may report without a stack trace. */
export class EngineError extends Error {
  /** @brief Carry a registry error's HTTP status to the API boundary. */
  constructor(
    message: string,
    public readonly statusCode = 409,
  ) {
    super(message);
    this.name = 'EngineError';
  }
}

/** @brief Check that a decoded payload is a record. */
export function object(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** @brief Validate an integer within its wire limits. */
export function integer(value: unknown, maximum = Number.MAX_SAFE_INTEGER): value is number {
  return Number.isSafeInteger(value) && (value as number) >= 0 && (value as number) <= maximum;
}

/** @brief Check the length and type of a protocol string. */
export function text(value: unknown, maximum: number): value is string {
  return (
    typeof value === 'string' &&
    Buffer.byteLength(value) <= maximum &&
    !/[\x00-\x1f\x7f]/.test(value)
  );
}

/** Truncate a network label without splitting a UTF-8 code point. */
export function wireLabel(label: string): string {
  let byteCount = 0;
  let result = '';
  for (const char of label) {
    byteCount += Buffer.byteLength(char);
    if (byteCount > 64) break;
    result += char;
  }
  return result;
}

/** @brief Validate a controller or device identifier. */
export function identifier(value: unknown, maximum: number): value is string {
  return text(value, maximum) && /^[a-zA-Z0-9_-]+$/.test(value) && !reservedKeys.has(value);
}

/** @brief Keep the tightest known bound on a heartbeat's send time within one boot. */
export function heartbeatSampleAt(
  previous: Observation | undefined,
  bootId: string,
  uptimeSec: number,
  at: number,
): number {
  if (!previous || previous.data.bootId !== bootId) return at;
  // Allow 1 ms of clock drift per elapsed second, not a new whole second of
  // rounding per packet. Only uptime differences within one boot are comparable.
  const drift = (at - previous.at) / 1000;
  const elapsed = (uptimeSec - (previous.data.uptimeSec as number)) * 1000;
  return Math.min(at, (previous.sampleAt ?? previous.at) + elapsed + drift);
}

/** @brief Estimate PLC uptime even when a newer heartbeat spent longer in transit. */
export function heartbeatUptime(heartbeat: Observation, at: number): number {
  return (
    (heartbeat.data.uptimeSec as number) * 1000 +
    Math.floor(at - (heartbeat.sampleAt ?? heartbeat.at))
  );
}
