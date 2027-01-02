/**
 * @file engine.ts
 * @brief Connect the autonomous-PLC registry to MQTT or an isolated demonstration object.
 */
import mqtt, { type MqttClient } from 'mqtt';
import type { EngineOptions, HubEngine } from './engine-types.js';
import type { ManagementRequest } from '../shared/types.js';
import { REMOTE_TEMPERATURE_TOPIC } from '../shared/remote-temperature.js';
import { REMOTE_BOILER_POWER_TOPIC } from '../shared/remote-power.js';
import { EngineError, HubRegistry } from './protocol/registry.js';
import { ManagementClient, ManagementError } from './protocol/management.js';
import { clearRetainedPlc } from './protocol/retained-plc.js';
import { buttonTopics } from './protocol/buttons.js';

/** @brief Create a hub that never connects a demonstration object to real equipment. */
export function createEngine(options: EngineOptions): HubEngine {
  let client: MqttClient | undefined;
  let stopDemo: (() => void | Promise<void>) | undefined;
  let managementReady = false;
  let securityReady = false;
  let started = false;
  let startGeneration = 0;
  let outageTimer: NodeJS.Timeout | undefined;
  const registry = new HubRegistry(options, {
    async publish(topic, payload, expirySeconds) {
      if (options.mode === 'demo') {
        demoCommand(topic, payload);
        return;
      }
      const active = client;
      if (!active?.connected || active.disconnecting) throw new Error('MQTT disconnected');
      await new Promise<void>((resolve, reject) => {
        active.publish(
          topic,
          payload,
          { qos: 0, retain: false, properties: { messageExpiryInterval: expirySeconds } },
          (error) => (error ? reject(error) : resolve()),
        );
      });
    },
  });
  let demoCommand: (topic: string, payload: string) => void = () => {
    throw new Error('Demo stopped');
  };
  let demoService:
    | ((
        deviceId: string,
        request: ManagementRequest,
      ) => Promise<{ status: number; data: Record<string, unknown> | unknown[] }>)
    | undefined;
  let demoSecurityTouch: HubEngine['demoSecurityTouch'];
  let demoButtonPress: HubEngine['demoButtonPress'];
  let enrollDemo: HubEngine['enrollDemoDevice'];
  let discoverDemo: HubEngine['discoverDemoDevices'];
  let forgetDemo: HubEngine['forgetDevice'];
  const liveBootId = (deviceId: string, generation?: number) =>
    registry.liveBootId(deviceId, generation);
  const management = new ManagementClient(
    () => registry.snapshot(),
    async (deviceId, request, expiry) => {
      if (!managementReady)
        throw new ManagementError('Канал настройки недоступен. Проверьте права MQTT-брокера');
      if (options.mode === 'demo') {
        if (!demoService) throw new Error('Demo stopped');
        const reply = await demoService(deviceId, request);
        management.receive(
          deviceId,
          JSON.stringify({
            schemaVersion: 1,
            requestId: request.requestId,
            bootId: request.bootId,
            sequence: request.sequence,
            ...reply,
          }),
        );
        return;
      }
      const active = client;
      if (!active?.connected || active.disconnecting) throw new Error('MQTT disconnected');
      await new Promise<void>((resolve, reject) =>
        active.publish(
          `${options.product.id}/${deviceId}/management/request`,
          JSON.stringify(request),
          { qos: 0, retain: false, properties: { messageExpiryInterval: expiry } },
          (error) => (error ? reject(error) : resolve()),
        ),
      );
    },
    options.commandTimeoutMs,
  );
  const checkOutages = () => {
    registry.checkOutages();
    management.observe(liveBootId);
  };
  return {
    async start() {
      if (started) return;
      started = true;
      const generation = ++startGeneration;
      if (options.mode === 'demo') {
        try {
          const { createDemo } = await import('./protocol/demo.js');
          if (!started || generation !== startGeneration) return;
          registry.setConnection(true);
          const demo = createDemo(registry, options.product, {
            dataDir: options.demoDataDir,
            presets: options.demoPresets,
          });
          demoCommand = demo.command;
          stopDemo = demo.stop;
          demoService = demo.service;
          demoSecurityTouch = demo.securityTouch;
          demoButtonPress = demo.buttonPress;
          enrollDemo = demo.enroll;
          discoverDemo = demo.discover;
          forgetDemo = demo.forget;
          managementReady = true;
          securityReady = true;
          outageTimer = setInterval(checkOutages, 1000).unref();
        } catch (error) {
          if (generation === startGeneration) {
            started = false;
            registry.close();
          }
          throw error;
        }
        return;
      }
      outageTimer = setInterval(checkOutages, 1000).unref();
      const active = mqtt.connect(options.brokerUrl, {
        protocolVersion: 5,
        clientId: options.clientId,
        username: options.username,
        password: options.password,
        clean: true,
        reconnectPeriod: 2000,
        connectTimeout: 5000,
        queueQoSZero: false,
        resubscribe: false,
        properties: { maximumPacketSize: 131_072 },
      });
      client = active;
      const current = () => started && client === active;
      active.on('connect', () => {
        if (!current()) return;
        managementReady = false;
        securityReady = false;
        management.disconnect();
        registry.setConnection(false);
        // MQTT.js can deliver retained PUBLISH packets before the subscribe callback.
        // A new epoch still prevents every old snapshot from authorizing commands.
        registry.setConnection(true);
        active.subscribe(
          `${options.product.id}/+/controllers/security/event`,
          { qos: 0, rap: true, rh: 2 },
          (error, grants) => {
            if (current() && active.connected)
              securityReady =
                !error && Boolean(grants?.length) && grants!.every((grant) => grant.qos <= 2);
          },
        );
        active.subscribe(
          [
            `${options.product.id}/+/availability`,
            `${options.product.id}/+/system/status`,
            `${options.product.id}/+/controllers/+/status`,
            `${options.product.id}/+/controllers/+/ack`,
          ],
          { qos: 0, rap: false, rh: 0 },
          (error, grants) => {
            if (!current() || !active.connected) return;
            if (error || !grants?.length || grants.some((grant) => grant.qos > 2)) {
              registry.setConnection(false, `Брокер отклонил подписку ${options.product.name}`);
              return;
            }
            registry.setConnection(true);
            // PLCs may already be connected. Request fresh telemetry after the broker
            // confirms that we can receive their replies.
            active.publish(`${options.product.id}/hub/status/request`, '1', {
              qos: 0,
              retain: false,
              properties: { messageExpiryInterval: 5 },
            });
          },
        );
        active.subscribe(
          `${options.product.id}/+/management/reply`,
          { qos: 0, rap: true, rh: 2 },
          (error, grants) => {
            if (current() && active.connected)
              managementReady =
                !error && Boolean(grants?.length) && grants!.every((grant) => grant.qos <= 2);
          },
        );
        active.subscribe(
          [
            `${options.product.id}/+/irrigation-water/source`,
            `${options.product.id}/+/irrigation-water/request`,
            `${options.product.id}/+/${REMOTE_TEMPERATURE_TOPIC}/source`,
            `${options.product.id}/+/${REMOTE_TEMPERATURE_TOPIC}/request`,
            `${options.product.id}/+/${REMOTE_BOILER_POWER_TOPIC}/source`,
            `${options.product.id}/+/${REMOTE_BOILER_POWER_TOPIC}/request`,
            ...buttonTopics.map((topic) => `${options.product.id}/+/${topic}`),
          ],
          { qos: 0, rap: true, rh: 2 },
        );
      });
      active.on('message', (topic, payload, packet) => {
        if (!current() || !active.connected) return;
        const parts = topic.split('/');
        if (
          parts.length === 4 &&
          parts[0] === options.product.id &&
          parts[2] === 'management' &&
          parts[3] === 'reply'
        ) {
          management.observe(liveBootId);
          management.receive(parts[1], payload, packet.retain);
        } else {
          registry.receive(topic, payload, packet.retain);
          if (
            parts[2] !== 'irrigation-water' &&
            parts[2] !== REMOTE_TEMPERATURE_TOPIC &&
            parts[2] !== REMOTE_BOILER_POWER_TOPIC
          )
            management.observe(liveBootId);
        }
      });
      active.on('offline', () => {
        if (current()) {
          managementReady = false;
          securityReady = false;
          management.disconnect();
          registry.setConnection(false, 'Нет связи с MQTT-брокером');
        }
      });
      active.on('close', () => {
        if (current()) {
          managementReady = false;
          securityReady = false;
          management.disconnect();
          registry.setConnection(false, 'Нет связи с MQTT-брокером');
        }
      });
      active.on('error', () => {
        if (current()) {
          managementReady = false;
          securityReady = false;
          management.disconnect();
          registry.setConnection(false, 'Не удалось подключиться к MQTT-брокеру');
        }
      });
    },
    async stop() {
      started = false;
      clearInterval(outageTimer);
      outageTimer = undefined;
      managementReady = false;
      securityReady = false;
      management.disconnect();
      const retiredDemo = stopDemo;
      stopDemo = undefined;
      demoService = undefined;
      demoSecurityTouch = undefined;
      demoButtonPress = undefined;
      enrollDemo = undefined;
      discoverDemo = undefined;
      forgetDemo = undefined;
      registry.close();
      const active = client;
      client = undefined;
      await Promise.all([
        registry.flushActivity(),
        retiredDemo?.(),
        active
          ? new Promise<void>((resolve) => active.end(true, {}, () => resolve()))
          : Promise.resolve(),
      ]);
    },
    snapshot: () => {
      const snapshot = registry.snapshot();
      for (const device of snapshot.devices)
        if (device.management) device.management.busy = management.busy(device.id);
      return snapshot;
    },
    command: (deviceId, kind, itemId, value, timeoutMs, fence, target, guard) =>
      registry.command(deviceId, kind, itemId, value, timeoutMs, fence, undefined, target, guard),
    sendSecurityLease: (deviceId, input) =>
      securityReady
        ? registry.sendSecurityLease(deviceId, input)
        : Promise.reject(new Error('Канал iButton недоступен; проверьте права MQTT-брокера')),
    onSecurityTouch: (handler) => registry.onSecurityTouch(handler),
    async forgetDevice(deviceId) {
      if (options.mode === 'demo') {
        if (!forgetDemo) throw new EngineError('Демонстрация недоступна', 503);
        const pending = forgetDemo(deviceId);
        management.observe(liveBootId);
        await Promise.all([pending, registry.flushActivity(deviceId)]);
        return;
      }
      registry.forgetDevice(deviceId);
      management.observe(liveBootId);
      await registry.flushActivity(deviceId);
    },
    isDeviceForgotten: (deviceId) => registry.isDeviceForgotten(deviceId),
    permitDevice: (deviceId) => registry.permitDevice(deviceId),
    ...(options.mode === 'mqtt' && {
      pendingDeviceCleanups: () => registry.pendingDeviceCleanups(),
      completeDeviceCleanup: (deviceId: string) => registry.completeDeviceCleanup(deviceId),
    }),
    async clearRetainedDevice(deviceId) {
      if (options.mode === 'demo') return;
      if (!registry.isDeviceForgotten(deviceId)) {
        throw new EngineError('Сначала удалите PLC из хаба');
      }
      if (!client?.connected || client.disconnecting) {
        throw new EngineError('Нет связи с MQTT-брокером', 503);
      }
      await clearRetainedPlc(options, deviceId);
    },
    ...(options.mode === 'demo' && {
      demoButtonPress: (deviceId: string, inputId: string) => {
        if (!demoButtonPress) throw new EngineError('Демонстрация недоступна', 503);
        return demoButtonPress(deviceId, inputId);
      },
      discoverDemoDevices: () => discoverDemo?.() ?? [],
      enrollDemoDevice: (deviceId?: string) => {
        if (!enrollDemo) throw new EngineError('Демонстрация недоступна', 503);
        return enrollDemo(deviceId);
      },
    }),
    demoSecurityTouch: (deviceId, keyId) =>
      options.mode === 'demo' && demoSecurityTouch
        ? demoSecurityTouch(deviceId, keyId)
        : Promise.resolve({
            status: 403,
            data: { error: 'Имитация таблетки доступна только в демонстрации' },
          }),
    rename: (deviceId, name, room, illustrationId) =>
      registry.rename(deviceId, name, room, illustrationId),
    service: (deviceId, method, path, body, signal, timeoutMs, admit) => {
      if (!managementReady)
        return Promise.reject(
          new ManagementError(
            'Канал настройки недоступен. Проверьте соединение и права MQTT-брокера',
          ),
        );
      return management.request(deviceId, method, path, body, signal, timeoutMs, admit);
    },
  };
}
