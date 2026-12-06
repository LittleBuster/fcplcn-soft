/** @file Shared registry observation state and wire validation. */
import type { ControllerKind, WritableControllerKind } from '../../shared/types.js';
import type { HeatingMonitorState } from '../../shared/monitoring.js';
import type { PowerAlarmStatus } from '../engine-types.js';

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
}

export interface HeatingAlarmStatus {
  bootId: string;
  uptimeMs: number;
  alarm: boolean;
  notify: boolean;
  monitoring?: HeatingMonitorState;
}

export interface Device {
  id: string;
  heartbeat?: Observation;
  heatingAlarm?: Observation<HeatingAlarmStatus>;
  powerAlarm?: Observation<PowerAlarmStatus>;
  controllers: Map<ControllerKind, Observation>;
  availability: 'online' | 'offline' | 'unknown';
  retiredBoots: Set<string>;
  sequences: Map<WritableControllerKind, { bootId: string; value: number }>;
  connectionGeneration: number;
}

/** @brief An operational refusal that the local HTTP API may report without a stack trace. */
export class EngineError extends Error {
  constructor(
    message: string,
    public readonly statusCode = 409,
  ) {
    super(message);
    this.name = 'EngineError';
  }
}

export function object(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function integer(value: unknown, maximum = Number.MAX_SAFE_INTEGER): value is number {
  return Number.isSafeInteger(value) && (value as number) >= 0 && (value as number) <= maximum;
}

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

export function identifier(value: unknown, maximum: number): value is string {
  return text(value, maximum) && /^[a-zA-Z0-9_-]+$/.test(value) && !reservedKeys.has(value);
}

export function heartbeatUptime(heartbeat: Observation, at: number): number {
  return (heartbeat.data.uptimeSec as number) * 1000 + Math.floor(at - heartbeat.at);
}
