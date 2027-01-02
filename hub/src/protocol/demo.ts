/**
 * @file demo.ts
 * @brief Virtual PLCs share the tested local web-service, I/O, persistence and controller model.
 */
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import type { DiscoveredPlc } from '../../shared/plc-discovery.js';
import type {
  ControllerKind,
  ManagementReply,
  ManagementRequest,
  Product,
} from '../../shared/types.js';
import { EngineError, HubRegistry, type CommandPacket } from './registry.js';
import { DemoPLC, demoBoard, demoRoms, demoKeys } from './demo-plc.js';
import {
  demoEntryPreset,
  demoKinconyB16Preset,
  demoKinconyPreset,
  demoPresets,
  type DemoPreset,
} from './demo-presets.js';
import { remoteTankReference } from '../../shared/irrigation.js';
import { remoteMeteoReference, REMOTE_TEMPERATURE_TOPIC } from '../../shared/remote-temperature.js';
import { remotePowerReference, REMOTE_BOILER_POWER_TOPIC } from '../../shared/remote-power.js';

type RemoteTank = Parameters<
  DemoPLC['fixture']['controllers']['setRemoteIrrigationTanks']
>[0][number];
interface WaterRound {
  sequence: number;
  rows: Map<string, RemoteTank>;
}
type RemoteMeteo = Parameters<DemoPLC['fixture']['controllers']['setRemoteMeteo']>[0][number];
interface MeteoRound {
  sequence: number;
  rows: Map<string, RemoteMeteo>;
}
type RemoteBoilerPower = Parameters<
  DemoPLC['fixture']['controllers']['setRemoteBoilerPower']
>[0][number];
interface PowerRound {
  sequence: number;
  rows: Map<string, RemoteBoilerPower>;
}

/** @brief Start an isolated object; no operation is sent to real MQTT, GPIO or network configuration. */
export function createDemo(
  registry: HubRegistry,
  product: Product,
  options: { dataDir?: string; presets?: readonly DemoPreset[] } = {},
): {
  command(topic: string, payload: string): void;
  discover(): DiscoveredPlc[];
  enroll(deviceId?: string): string;
  forget(deviceId: string): Promise<void>;
  securityTouch(deviceId: string, keyId?: string): Promise<{ status: number; data: unknown }>;
  buttonPress(deviceId: string, inputId: string): Promise<{ status: number; data: unknown }>;
  service(
    deviceId: string,
    request: ManagementRequest,
  ): Promise<Pick<ManagementReply, 'status' | 'data'>>;
  stop(): Promise<void>;
} {
  const temporary = !options.dataDir;
  const directory = options.dataDir
    ? join(options.dataDir, 'demo-plcs')
    : mkdtempSync(join(tmpdir(), 'fcplcn-hub-demo-'));
  const entry = demoEntryPreset(product);
  const kincony = demoKinconyPreset(product);
  const kinconyB16 = demoKinconyB16Preset(product);
  const presets = options.presets ?? [
    ...demoPresets(product, demoRoms, demoKeys),
    entry,
    kincony,
    kinconyB16,
  ];
  const enrollmentMarkers = new Map([
    [entry.id, join(directory, 'entry-enrolled')],
    [kincony.id, join(directory, 'kincony-enrolled')],
    [kinconyB16.id, join(directory, 'kincony-b16-enrolled')],
  ]);
  const unlinkMarker = (id: string) => join(directory, `${id}-unlinked`);
  const devices: DemoPLC[] = [];
  const retiring = new Map<string, Promise<void>>();
  const timers = new Set<ReturnType<typeof setTimeout>>();
  const waterRounds = new Map<DemoPLC, WaterRound>();
  const meteoRounds = new Map<DemoPLC, MeteoRound>();
  const powerRounds = new Map<DemoPLC, PowerRound>();
  let waterSequence = 0;
  let meteoSequence = 0;
  let powerSequence = 0;
  let waterPollAt = 0;
  let stopped = false;

  function publish(device: DemoPLC): void {
    if (stopped || !devices.includes(device)) return;
    const up = device.uptimeMs();
    registry.receive(
      product.id + '/' + device.preset.id + '/system/status',
      JSON.stringify({
        deviceId: device.preset.id,
        product: product.name,
        schemaVersion: 1,
        boardId: device.boardId(),
        firmwareVersion: device.fixture.firmware.snapshot().version,
        bootId: device.bootId,
        sequence: ++device.heartbeatSequence,
        uptimeSec: Math.floor(up / 1000),
        socketCommandSequence: device.sequences.sockets,
        lightCommandSequence: device.sequences.lights,
        thermostatCommandSequence: device.sequences.thermostats,
        securityCommandSequence: device.sequences.security,
        tankCommandSequence: device.sequences.tanks,
        irrigationCommandSequence: device.sequences.irrigation,
        buttonCommandVersion: 1,
        managementVersion: 1,
        managementSequence: device.managementSequence,
      }),
    );
    const snapshot = device.fixture.controllers.snapshot();
    for (const [kind, data] of Object.entries(device.snapshots(snapshot)))
      registry.receive(
        product.id + '/' + device.preset.id + '/controllers/' + kind + '/status',
        JSON.stringify({
          ...data,
          commandSequence:
            kind === 'meteo' || kind === 'leaks'
              ? undefined
              : device.sequences[kind as keyof typeof device.sequences],
          ...(['sockets', 'lights', 'thermostats', 'tanks', 'irrigation'].includes(kind) && {
            commandRevisionVersion: 1,
          }),
          bootId: device.bootId,
          uptimeMs: up,
        }),
      );
    const heating = snapshot.heating;
    const guard = heating.boilerProtection;
    registry.receive(
      `${product.id}/${device.preset.id}/controllers/heating/status`,
      JSON.stringify({
        bootId: device.bootId,
        uptimeMs: up,
        alarm: heating.boilerProtectionAlarm,
        notify: guard.notify,
        ...(guard.targetC && {
          protection: {
            targetC: guard.targetC,
            thresholdC: guard.targetC - guard.deltaC,
            recovered: heating.boilerProtectionRecovered,
            restartEnabled: guard.restart,
            restartOutcome: heating.boilerProtectionRestartOutcome,
          },
        }),
        enabled: heating.enabled,
        sceneControl: heating.sceneControl,
        revision: heating.revision,
        boilerAssigned: Boolean(heating.boilerRelayId),
        pumpAssigned: Boolean(heating.pumpRelayId),
        boilerActual: heating.boilerActual,
        pumpActual: heating.pumpActual,
        supplyTemperatureC: heating.supplyTemperatureC,
        returnTemperatureC: heating.returnTemperatureC,
        pumpSupplyTemperatureC: heating.pumpSupplyTemperatureC,
        pumpReturnTemperatureC: heating.pumpReturnTemperatureC,
        floorTemperatures: heating.floorTemperatures,
      }),
    );
    registry.receive(
      `${product.id}/${device.preset.id}/controllers/power/status`,
      JSON.stringify({
        ...snapshot.power,
        bootId: device.bootId,
        uptimeMs: up,
      }),
    );
  }

  function exchangeTankReports(): void {
    // Emit the actual local safety observation, independently from the public tank dashboard.
    for (const device of devices) {
      const { bootId, preset } = device;
      // Sampling can itself confirm the bottom contact. Stamp the report afterwards.
      const items = device.fixture.controllers.irrigationWaterSource();
      registry.receive(
        `${product.id}/${preset.id}/irrigation-water/source`,
        JSON.stringify({
          bootId,
          uptimeMs: device.uptimeMs(),
          items,
        }),
      );
    }
    for (const device of devices) {
      const controllers = device.fixture.controllers;
      const requested = controllers.exportSettings().irrigation.items;
      const sources = Array.isArray(requested)
        ? [
            ...new Set(
              requested.map(({ tankId }) => tankId).filter((ref) => remoteTankReference(ref)),
            ),
          ]
        : [];
      const started = performance.now();
      const round = { sequence: ++waterSequence, rows: new Map<string, RemoteTank>() };
      waterRounds.set(device, round);
      registry.receive(
        `${product.id}/${device.preset.id}/irrigation-water/request`,
        JSON.stringify({
          bootId: device.bootId,
          sequence: round.sequence,
          sources,
        }),
      );
      waterRounds.delete(device);
      controllers.setRemoteIrrigationTanks(
        [...round.rows.values()],
        Math.floor(3000 - (performance.now() - started)),
      );
      publish(device);
    }
  }

  function exchangeTemperatureReports(): void {
    for (const device of devices)
      registry.receive(
        `${product.id}/${device.preset.id}/${REMOTE_TEMPERATURE_TOPIC}/source`,
        JSON.stringify({
          bootId: device.bootId,
          uptimeMs: device.uptimeMs(),
          items: device.fixture.controllers.thermostatMeteoSource(),
        }),
      );
    for (const device of devices) {
      const controllers = device.fixture.controllers;
      const requested = controllers.exportSettings().thermostats.items;
      const sources = Array.isArray(requested)
        ? [...new Set(requested.map(({ meteoId }) => meteoId).filter(remoteMeteoReference))]
        : [];
      const started = performance.now();
      const round = { sequence: ++meteoSequence, rows: new Map<string, RemoteMeteo>() };
      meteoRounds.set(device, round);
      registry.receive(
        `${product.id}/${device.preset.id}/${REMOTE_TEMPERATURE_TOPIC}/request`,
        JSON.stringify({ bootId: device.bootId, sequence: round.sequence, sources }),
      );
      meteoRounds.delete(device);
      controllers.setRemoteMeteo([...round.rows.values()], performance.now() - started);
      publish(device);
    }
  }

  function exchangeBoilerPowerReports(): void {
    for (const device of devices)
      registry.receive(
        `${product.id}/${device.preset.id}/${REMOTE_BOILER_POWER_TOPIC}/source`,
        JSON.stringify({
          bootId: device.bootId,
          uptimeMs: device.uptimeMs(),
          items: device.fixture.controllers.boilerPowerSource(),
        }),
      );
    for (const device of devices) {
      const controllers = device.fixture.controllers;
      const source = controllers.snapshot().heating.boilerProtection.powerLineId;
      const reference = remotePowerReference(source);
      const sources = reference && reference.deviceId !== device.preset.id ? [source] : [];
      const started = performance.now();
      const round = { sequence: ++powerSequence, rows: new Map<string, RemoteBoilerPower>() };
      powerRounds.set(device, round);
      registry.receive(
        `${product.id}/${device.preset.id}/${REMOTE_BOILER_POWER_TOPIC}/request`,
        JSON.stringify({ bootId: device.bootId, sequence: round.sequence, sources }),
      );
      powerRounds.delete(device);
      controllers.setRemoteBoilerPower([...round.rows.values()], performance.now() - started);
      publish(device);
    }
  }

  function addDevice(preset: DemoPreset, markEnrollment = false): void {
    const device = new DemoPLC(
      preset,
      join(directory, preset.id),
      () => publish(device),
      (event) => {
        if (devices.includes(device)) {
          registry.receive(
            `${product.id}/${preset.id}/controllers/security/event`,
            JSON.stringify(event),
          );
        }
      },
      (event) => {
        if (!stopped && devices.includes(device))
          registry.receive(
            `${product.id}/${preset.id}/controllers/buttons/press`,
            JSON.stringify(event),
          );
      },
      (request) => {
        const servers = devices.filter(
          (other) =>
            other !== device && other.fixture.controllers.modbusAddress() === request.address,
        );
        if (stopped || !devices.includes(device) || servers.length !== 1)
          return {
            status: 503,
            data: {
              error:
                servers.length > 1
                  ? 'Адрес RS-485 занят несколькими ПЛК'
                  : 'Устройство Modbus не ответило',
            },
          };
        return servers[0].fixture.controllers.modbusCoil(request);
      },
    );
    try {
      if (markEnrollment) {
        const marker = enrollmentMarkers.get(preset.id);
        if (marker) writeFileSync(marker, '', { mode: 0o600, flush: true });
        else rmSync(unlinkMarker(preset.id), { force: true });
      }
    } catch (error) {
      void device.stop();
      throw error;
    }
    devices.push(device);
    registry.permitDevice(preset.id);
    publish(device);
    if (registry.snapshot().devices.find((entry) => entry.id === preset.id)?.name === preset.id)
      registry.rename(preset.id, preset.name, preset.room);
  }

  try {
    for (const preset of presets) {
      const marker = enrollmentMarkers.get(preset.id);
      const enrolled = marker ? existsSync(marker) : !existsSync(unlinkMarker(preset.id));
      if (enrolled) addDevice(preset);
      else registry.forgetDevice(preset.id);
    }
  } catch (error) {
    for (const device of devices) void device.stop();
    if (temporary) rmSync(directory, { recursive: true, force: true });
    throw error;
  }
  const interval = setInterval(() => {
    for (const device of devices) publish(device);
    const now = performance.now();
    if (now >= waterPollAt) {
      exchangeTankReports();
      exchangeTemperatureReports();
      exchangeBoilerPowerReports();
      for (const device of devices)
        device.requestButtonTargets((payload) =>
          registry.receive(
            `${product.id}/${device.preset.id}/controllers/buttons/catalogue/request`,
            payload,
          ),
        );
      waterPollAt = now + 1000;
    }
  }, 500).unref();
  return {
    discover() {
      return presets.flatMap(({ id, name, boardId }, index) =>
        devices.some((device) => device.preset.id === id) || retiring.has(id)
          ? []
          : [{ deviceId: id, name, ip: `192.0.2.${37 + index}`, ...demoBoard(boardId) }],
      );
    },
    enroll(deviceId = entry.id) {
      if (stopped) throw new EngineError('Демонстрация остановлена', 503);
      const preset = presets.find(({ id }) => id === deviceId);
      if (!preset) throw new EngineError('Виртуальный PLC не найден', 404);
      if (retiring.has(deviceId)) throw new EngineError('Виртуальный PLC ещё отключается');
      if (!devices.some((device) => device.preset.id === deviceId)) addDevice(preset, true);
      return deviceId;
    },
    async forget(deviceId) {
      const index = devices.findIndex((device) => device.preset.id === deviceId);
      if (index === -1) return retiring.get(deviceId);
      const device = devices[index];
      const marker = enrollmentMarkers.get(deviceId);
      if (marker) rmSync(marker, { force: true });
      else writeFileSync(unlinkMarker(deviceId), '', { mode: 0o600, flush: true });
      devices.splice(index, 1);
      waterRounds.delete(device);
      meteoRounds.delete(device);
      powerRounds.delete(device);
      registry.forgetDevice(deviceId);
      const pending = device.retire();
      retiring.set(deviceId, pending);
      try {
        await pending;
      } finally {
        retiring.delete(deviceId);
      }
    },
    command(topic, payload) {
      if (stopped) throw new Error('Demo stopped');
      const parts = topic.split('/');
      const device = devices.find((entry) => entry.preset.id === parts[1]);
      if (
        device &&
        parts[2] === 'controllers' &&
        parts[3] === 'buttons' &&
        parts[4] === 'catalogue'
      ) {
        device.receiveButtonTargets(JSON.parse(payload));
        return;
      }
      if (device && parts[2] === REMOTE_TEMPERATURE_TOPIC && parts[3] === 'reply') {
        const round = meteoRounds.get(device);
        const reply = JSON.parse(payload);
        const id = `${reply.source}/${reply.id}`;
        if (
          round &&
          reply.bootId === device.bootId &&
          reply.sequence === round.sequence &&
          !round.rows.has(id)
        )
          round.rows.set(id, {
            id,
            name: reply.name,
            deviceName: reply.sourceName,
            temperatureC: reply.temperatureC,
            validForMs: reply.validForMs,
          });
        return;
      }
      if (device && parts[2] === REMOTE_BOILER_POWER_TOPIC && parts[3] === 'reply') {
        const round = powerRounds.get(device);
        const reply = JSON.parse(payload);
        const id = `${reply.source}/${reply.id}`;
        if (
          round &&
          reply.bootId === device.bootId &&
          reply.sequence === round.sequence &&
          !round.rows.has(id)
        )
          round.rows.set(id, {
            id,
            name: reply.name,
            deviceName: reply.sourceName,
            power: reply.power,
            validForMs: reply.validForMs,
          });
        return;
      }
      if (parts[2] === 'irrigation-water' && parts[3] === 'reply') {
        const round = device && waterRounds.get(device);
        const reply = JSON.parse(payload);
        const id = `${reply.source}/${reply.id}`;
        if (
          round &&
          reply.bootId === device.bootId &&
          reply.sequence === round.sequence &&
          !round.rows.has(id)
        )
          round.rows.set(id, {
            id,
            name: reply.name,
            deviceName: reply.sourceName,
            waterAvailable: reply.water,
          });
        return;
      }
      const kind = parts[3] as ControllerKind;
      if (
        !device ||
        !['sockets', 'lights', 'thermostats', 'security', 'tanks', 'irrigation'].includes(kind)
      )
        throw new Error('Demo PLC not found');
      if (parts[4] === 'hub' && kind === 'security') {
        device.receiveSecurityLease(JSON.parse(payload));
        return;
      }
      const packet = JSON.parse(payload) as CommandPacket;
      // A reboot can reuse the same sequence while the SET or its reply is still in flight.
      const currentBoot = () =>
        !stopped && devices.includes(device) && packet.bootId === device.bootId;
      const timer = setTimeout(() => {
        timers.delete(timer);
        if (!currentBoot()) return;
        void (async () => {
          let result: Pick<ManagementReply, 'status' | 'data'>;
          try {
            result = await device.command(kind, packet);
          } catch (error) {
            result = {
              status: 503,
              data: {
                error: error instanceof Error ? error.message : 'Виртуальный PLC недоступен',
              },
            };
          }
          if (!currentBoot()) return;
          device.sequences[kind as keyof typeof device.sequences] = packet.sequence;
          registry.receive(
            topic.replace(/\/set$/, '/ack'),
            JSON.stringify({
              ok: result.status === 200,
              bootId: packet.bootId,
              sequence: packet.sequence,
              id: packet.id,
              value: packet.value,
              duplicate: false,
              ...(result.status !== 200
                ? { error: !Array.isArray(result.data) ? result.data.error : 'Команда отклонена' }
                : {}),
            }),
          );
          publish(device);
        })();
      }, 100).unref();
      timers.add(timer);
    },
    async service(deviceId, request) {
      const device = devices.find((entry) => entry.preset.id === deviceId);
      if (!device || stopped) return { status: 503, data: { error: 'Виртуальный PLC недоступен' } };
      return device.service(request);
    },
    async securityTouch(deviceId, keyId) {
      const device = devices.find((entry) => entry.preset.id === deviceId);
      if (!device || stopped) return { status: 503, data: { error: 'Виртуальный PLC недоступен' } };
      return device.securityTouch(keyId);
    },
    async buttonPress(deviceId, inputId) {
      const device = devices.find((entry) => entry.preset.id === deviceId);
      if (!device || stopped) return { status: 503, data: { error: 'Виртуальный PLC недоступен' } };
      return device.buttonPress(inputId);
    },
    async stop() {
      if (stopped) return;
      stopped = true;
      clearInterval(interval);
      for (const timer of timers) clearTimeout(timer);
      timers.clear();
      await Promise.all([...devices.map((device) => device.stop()), ...retiring.values()]);
      if (temporary) rmSync(directory, { recursive: true, force: true });
    },
  };
}
