/**
 * @file retained-plc.ts
 * @brief Remove retained MQTT messages on the known topics for a single PLC.
 */
import { randomUUID } from 'node:crypto';
import mqtt from 'mqtt';
import { controllerKinds } from '../../shared/types.js';
import { REMOTE_TEMPERATURE_TOPIC } from '../../shared/remote-temperature.js';
import { REMOTE_BOILER_POWER_TOPIC } from '../../shared/remote-power.js';
import type { EngineOptions } from '../engine-types.js';
import { EngineError } from './registry-state.js';

const CLEANUP_TIMEOUT_MS = 5000;

/** @brief Clear retained telemetry on the known topics for one forgotten PLC. */
export function clearRetainedPlc(options: EngineOptions, deviceId: string): Promise<void> {
  const prefix = `${options.product.id}/${deviceId}`;
  const topics = [
    `${prefix}/availability`,
    `${prefix}/system/status`,
    ...controllerKinds.map((kind) => `${prefix}/controllers/${kind}/status`),
    `${prefix}/controllers/heating/status`,
    `${prefix}/controllers/power/status`,
    ...controllerKinds
      .filter((kind) => kind !== 'meteo' && kind !== 'leaks')
      .map((kind) => `${prefix}/controllers/${kind}/set`),
    `${prefix}/controllers/security/hub`,
    `${prefix}/management/request`,
    `${prefix}/irrigation-water/reply`,
    `${prefix}/${REMOTE_TEMPERATURE_TOPIC}/reply`,
    `${prefix}/${REMOTE_BOILER_POWER_TOPIC}/reply`,
  ];

  return new Promise<void>((resolve, reject) => {
    // MQTT clients normally retry unconfirmed QoS 1 publishes. A one-shot session keeps a
    // timed-out removal from being replayed after the same PLC has been added again.
    const connection = mqtt.connect(options.brokerUrl, {
      protocolVersion: 5,
      clientId: `${options.clientId}-remove-${randomUUID()}`,
      username: options.username,
      password: options.password,
      clean: true,
      reconnectPeriod: 0,
      connectTimeout: CLEANUP_TIMEOUT_MS,
    });
    let settled = false;
    const timeout = setTimeout(() => failed(), CLEANUP_TIMEOUT_MS).unref();
    const failed = () => finish(new EngineError('Брокер не подтвердил очистку состояния PLC', 503));
    const finish = (error?: EngineError) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      connection.off('close', failed);
      connection.off('error', failed);
      connection.end(true);
      if (error) reject(error);
      else resolve();
    };
    connection.once('close', failed);
    connection.once('error', failed);
    connection.once('connect', () => {
      void Promise.all(
        topics.map((topic) => connection.publishAsync(topic, '', { qos: 1, retain: true })),
      ).then(() => finish(), failed);
    });
  });
}
