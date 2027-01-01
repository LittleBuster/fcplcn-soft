/** @file Exercise MQTT5 discovery, retained snapshots and confirmed SET against an isolated broker. */
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import net from 'node:net';
import mqtt, { type IPublishPacket, type MqttClient } from 'mqtt';
import { HubCloudStore } from '../server/cloud/store.js';
import { HubCloud } from '../server/cloud/uplink.js';
import type { HubControl } from '../server/control.js';
import {
  CLOUD_TOPIC_PREFIX,
  type CloudReply,
  type CloudRequest,
  type CloudState,
} from '../shared/cloud.js';
import type { HubSnapshot } from '../shared/types.js';
import { createEngine } from '../src/engine.js';

const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
/** @brief Wait for a test condition within a bounded interval. */
async function until(predicate: () => boolean, timeout = 5000): Promise<void> {
  const deadline = Date.now() + timeout;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('MQTT integration condition timed out');
    await delay(20);
  }
}
/** @brief Pick an unused loopback port for an isolated broker. */
async function vacantPort(): Promise<number> {
  const server = net.createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as net.AddressInfo).port;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}
/** @brief Disconnect the MQTT client and wait for its final callback. */
async function end(client: MqttClient): Promise<void> {
  await new Promise<void>((resolve) => client.end(true, {}, () => resolve()));
}

/** @brief Start a private broker with test accounts and release it on teardown. */
async function brokerFixture(t: TestContext) {
  const executable =
    ['/opt/homebrew/sbin/mosquitto', '/usr/sbin/mosquitto', '/usr/bin/mosquitto'].find(
      existsSync,
    ) || spawnSync('which', ['mosquitto'], { encoding: 'utf8' }).stdout?.trim();
  if (!executable) {
    t.skip('Mosquitto is not installed');
    return;
  }
  const port = await vacantPort();
  const directory = mkdtempSync(join(tmpdir(), 'fcplcn-hub-mqtt-'));
  const config = join(directory, 'mosquitto.conf');
  writeFileSync(config, `listener ${port} 127.0.0.1\nallow_anonymous true\npersistence false\n`);
  let broker: ChildProcess | undefined;
  const startBroker = async () => {
    broker = spawn(executable, ['-c', config], { stdio: 'ignore' });
    await until(() => broker?.exitCode === null, 1000);
    await new Promise<void>((resolve, reject) => {
      const deadline = Date.now() + 3000;
      const attempt = () => {
        const socket = net.connect(port, '127.0.0.1');
        socket.once('connect', () => {
          socket.destroy();
          resolve();
        });
        socket.once('error', () => {
          socket.destroy();
          if (Date.now() > deadline) reject(new Error('Mosquitto failed to start'));
          else setTimeout(attempt, 20);
        });
      };
      attempt();
    });
  };
  const stopBroker = async () => {
    if (!broker || broker.exitCode !== null) return;
    const active = broker;
    const exited = new Promise<void>((resolve) => active.once('exit', () => resolve()));
    active.kill('SIGTERM');
    await exited;
  };
  t.after(async () => {
    await stopBroker();
    rmSync(directory, { recursive: true, force: true });
  });
  return { url: `mqtt://127.0.0.1:${port}`, directory, startBroker, stopBroker };
}

/** @brief Compose the PLC status report consumed by the broker integration test. */
function plcTelemetry(deviceId: string) {
  const heartbeat = (sequence: number) =>
    JSON.stringify({
      deviceId,
      product: 'FCPLCn',
      schemaVersion: 1,
      boardId: 'fcplcn-161608-1v0',
      firmwareVersion: 'integration',
      bootId: 'boot-integration',
      sequence,
      uptimeSec: 100,
      socketCommandSequence: 3,
      lightCommandSequence: 0,
      thermostatCommandSequence: 0,
      securityCommandSequence: 0,
    });
  let uptimeMs = 100_000;
  const status = (actual = false, sequence = 3) =>
    JSON.stringify({
      enabled: true,
      commandSequence: sequence,
      bootId: 'boot-integration',
      uptimeMs: uptimeMs++,
      items: [{ id: 'socket-1', name: 'Тестовая розетка', state: actual, actual, available: true }],
    });
  return { heartbeat, status };
}

test(
  'the same cloud uplink resumes telemetry and requests after repeated MQTT reconnects',
  { timeout: 20_000 },
  async (t) => {
    const fixture = await brokerFixture(t);
    if (!fixture) return;
    const { url, directory, startBroker } = fixture;
    const hubId = 'hub-reconnect-test';
    const topic = `${CLOUD_TOPIC_PREFIX}/${hubId}`;
    const store = new HubCloudStore(directory, true);
    store.pair(
      'https://cloud.example',
      {
        protocolVersion: 1,
        hubId,
        homeId: 'home-reconnect-test',
        broker: { username: hubId, password: 'fixture-only-'.repeat(3), brokerUrl: url },
      },
      'Reconnect test hub',
    );
    const control = {
      overview: (): HubSnapshot => ({
        broker: { connected: true, error: null },
        devices: [],
        commands: [],
        product: { name: 'FCPLCn', fullName: 'Future City PLC Next', id: 'fcplcn' },
        mode: 'mqtt',
        now: new Date().toISOString(),
        scenes: { definitions: [], activeRun: null, runs: [] },
      }),
    } as HubControl;
    const uplink = new HubCloud(store, control);
    await startBroker();
    const observer = await mqtt.connectAsync(url, { protocolVersion: 5, reconnectPeriod: 0 });
    const hellos: CloudState[] = [];
    const replies = new Map<string, CloudReply>();
    try {
      observer.on('message', (received, payload) => {
        if (received === `${topic}/hello`)
          hellos.push(JSON.parse(payload.toString()) as CloudState);
        if (received === `${topic}/reply`) {
          const reply = JSON.parse(payload.toString()) as CloudReply;
          replies.set(reply.id, reply);
        }
      });
      await observer.subscribeAsync([`${topic}/hello`, `${topic}/reply`]);
      uplink.start();
      const sessionIds = new Set<string>();
      for (let attempt = 1; attempt <= 3; attempt++) {
        if (attempt > 1) {
          // A client ID takeover closes the uplink socket without rebuilding its MQTT client.
          const takeover = await mqtt.connectAsync(url, {
            protocolVersion: 5,
            reconnectPeriod: 0,
            clientId: hubId,
          });
          try {
            await until(() => uplink.sessionId() === null);
          } finally {
            await end(takeover);
          }
        }
        await until(() => hellos.length >= attempt || uplink.snapshot().status.state === 'error');
        const { state, error } = uplink.snapshot().status;
        assert.equal(state, 'online', error ?? undefined);
        const hello = hellos[attempt - 1];
        assert.equal(uplink.sessionId(), hello.sessionId);
        assert.equal(hello.sequence, 1);
        assert.equal(sessionIds.has(hello.sessionId), false);
        sessionIds.add(hello.sessionId);

        const request: CloudRequest = {
          version: 1,
          id: `overview-${attempt}`,
          hubId,
          sessionId: hello.sessionId,
          sequence: 1,
          expiresAtUptimeMs: hello.uptimeMs + 5000,
          method: 'GET',
          path: '/overview',
          actor: { userId: 'observer', role: 'viewer' },
        };
        await observer.publishAsync(`${topic}/request`, JSON.stringify(request));
        await until(() => replies.has(request.id));
        const reply = replies.get(request.id)!;
        assert.equal(reply.status, 200);
        assert.equal(reply.sessionId, hello.sessionId);
      }
    } finally {
      await uplink.stop();
      await end(observer);
    }
  },
);

test(
  'an already connected PLC refreshes cached state on hub startup and broker reconnect',
  { timeout: 15_000 },
  async (t) => {
    const fixture = await brokerFixture(t);
    if (!fixture) return;
    const { url, startBroker } = fixture;
    const id = 'fcplcn-refresh-plc';
    const hubId = 'fcplcn-refresh-hub';
    const refreshTopic = 'fcplcn/hub/status/request';
    const socketTopic = `fcplcn/${id}/controllers/sockets`;
    const commandTopic = `${socketTopic}/set`;
    const { heartbeat, status } = plcTelemetry(id);
    const engine = createEngine({
      product: { name: 'FCPLCn', fullName: 'Future City PLC Next', id: 'fcplcn' },
      mode: 'mqtt',
      brokerUrl: url,
      clientId: hubId,
      staleAfterMs: 35_000,
      commandTimeoutMs: 2000,
      labels: {},
      onLabelsChanged() {},
    });
    let plc: MqttClient | undefined;
    const refreshes: IPublishPacket[] = [];
    const commands: IPublishPacket[] = [];
    const assertRefresh = (refresh: IPublishPacket) => {
      assert.deepEqual(refresh.payload, Buffer.from('1'));
      assert.equal(refresh.retain, false);
      assert.equal(refresh.qos, 0);
    };
    const device = () => engine.snapshot().devices.find((entry) => entry.id === id);
    const socketState = () =>
      (device()?.controllers.sockets?.data.items as { actual: boolean }[] | undefined)?.[0]?.actual;
    try {
      await startBroker();
      const activePlc = await mqtt.connectAsync(url, {
        protocolVersion: 5,
        reconnectPeriod: 0,
        clientId: id,
      });
      plc = activePlc;
      activePlc.on('message', (topic, _payload, packet) => {
        if (topic === refreshTopic) refreshes.push(packet);
        if (topic === commandTopic) commands.push(packet);
      });
      await activePlc.subscribeAsync([refreshTopic, commandTopic], { qos: 1, rap: true, nl: true });
      const publishSnapshot = async (heartbeatSequence: number, socketStatus: string) => {
        await activePlc.publishAsync(`fcplcn/${id}/system/status`, heartbeat(heartbeatSequence), {
          qos: 1,
          retain: true,
        });
        await activePlc.publishAsync(`${socketTopic}/status`, socketStatus, {
          qos: 1,
          retain: true,
        });
      };
      await publishSnapshot(1, status());

      await engine.start();
      await until(() => refreshes.length > 0 && Boolean(device()), 3000);
      assertRefresh(refreshes[0]);
      assert.equal(
        device()!.online,
        false,
        'Retained heartbeat stays offline until the PLC replies',
      );
      await assert.rejects(engine.command(id, 'sockets', 'socket-1', true), /свежих/);
      assert.equal(commands.length, 0);
      // The PLC sends no periodic data during this test. Only a refresh request gets a live reply.
      await publishSnapshot(2, status());
      await until(() => device()?.controllers.sockets?.fresh === true);
      assert.equal(socketState(), false);
      const applied = engine.command(id, 'sockets', 'socket-1', true);
      await until(() => commands.length > 0);
      const [packet] = commands;
      assert.equal(packet.retain, false);
      assert.equal(packet.qos, 0);
      const command = JSON.parse(packet.payload.toString()) as { sequence: number; value: boolean };
      assert.equal(command.sequence, 4);
      assert.equal(command.value, true);
      await activePlc.publishAsync(
        `${socketTopic}/ack`,
        JSON.stringify({ ...command, ok: true, duplicate: false }),
      );
      await activePlc.publishAsync(`${socketTopic}/status`, status(true, command.sequence), {
        qos: 1,
        retain: true,
      });
      assert.equal((await applied).status, 'applied');
      await until(() => socketState() === true);
      assert.equal(refreshes.length, 1, 'One refresh is sent on the first connection');

      // A client ID takeover interrupts only the hub. The PLC and its retained state stay on the broker.
      const takeover = await mqtt.connectAsync(url, {
        protocolVersion: 5,
        reconnectPeriod: 0,
        clientId: hubId,
      });
      try {
        await until(() => !engine.snapshot().broker.connected);
      } finally {
        await end(takeover);
      }
      await until(() => refreshes.length === 2);
      assertRefresh(refreshes[1]);
      assert.equal(device()?.controllers.sockets?.fresh, false);
      await publishSnapshot(3, status(true, command.sequence));
      await until(() => device()?.controllers.sockets?.fresh === true);
      assert.equal(socketState(), true);
      assert.equal(refreshes.length, 2, 'One refresh is sent on the replacement connection');
      assert.equal(commands.length, 1, 'Reconnect does not repeat the socket command');
    } finally {
      await engine.stop();
      if (plc) await end(plc);
    }
  },
);

test(
  'real MQTT5 broker confirms fresh commands and never replays a command after disconnect',
  { timeout: 20_000 },
  async (t) => {
    const fixture = await brokerFixture(t);
    if (!fixture) return;
    const { url, startBroker, stopBroker } = fixture;
    let plc: MqttClient | undefined;
    let buttonBoard: MqttClient | undefined;
    const engine = createEngine({
      product: { name: 'FCPLCn', fullName: 'Future City PLC Next', id: 'fcplcn' },
      mode: 'mqtt',
      brokerUrl: url,
      clientId: 'fcplcn-hub-integration',
      staleAfterMs: 35_000,
      commandTimeoutMs: 2000,
      labels: {},
      onLabelsChanged() {},
    });
    const id = 'fcplcn-integration-plc';
    const { heartbeat, status } = plcTelemetry(id);
    try {
      await startBroker();
      plc = await mqtt.connectAsync(url, { protocolVersion: 5, reconnectPeriod: 0, clientId: id });
      await plc.publishAsync(`fcplcn/${id}/system/status`, heartbeat(1), { retain: true });
      await plc.publishAsync(`fcplcn/${id}/controllers/sockets/status`, status(), { retain: true });
      const published: Record<string, unknown>[] = [];
      let acknowledge = true;
      const commandTopic = `fcplcn/${id}/controllers/sockets/set`;
      await plc.subscribeAsync(commandTopic, { qos: 0, rap: true, nl: true });
      plc.on('message', (topic, payload, packet) => {
        if (packet.retain && payload.length === 0) return;
        const data = JSON.parse(payload.toString()) as Record<string, unknown>;
        published.push(data);
        assert.equal(packet.retain, false);
        assert.equal(packet.qos, 0);
        assert.ok((packet.properties?.messageExpiryInterval || 0) > 0);
        if (!acknowledge) return;
        void plc!.publishAsync(
          topic.replace(/\/set$/, '/ack'),
          JSON.stringify({ ...data, ok: true, duplicate: false }),
        );
        void plc!.publishAsync(
          topic.replace(/\/set$/, '/status'),
          status(data.value as boolean, data.sequence as number),
          { retain: true },
        );
      });
      await engine.start();
      await until(() => engine.snapshot().devices.length === 1);
      assert.equal(
        engine.snapshot().devices[0].online,
        false,
        'Retained bootstrap is never fresh authority',
      );
      await assert.rejects(engine.command(id, 'sockets', 'socket-1', true), /свежих/);
      await plc.publishAsync(`fcplcn/${id}/system/status`, heartbeat(2), { retain: true });
      await plc.publishAsync(`fcplcn/${id}/controllers/sockets/status`, status(), { retain: true });
      await until(() => engine.snapshot().devices[0]?.controllers.sockets?.fresh === true);
      const applied = await engine.command(id, 'sockets', 'socket-1', true);
      assert.equal(applied.status, 'applied');
      assert.equal(published[0].sequence, 4);
      assert.equal(published[0].bootId, 'boot-integration');
      assert.ok(
        Number(published[0].expiresAtUptimeMs) > 100_000 &&
          Number(published[0].expiresAtUptimeMs) <= 160_000,
      );
      await until(
        () =>
          (
            engine.snapshot().devices[0].controllers.sockets!.data.items as Record<
              string,
              unknown
            >[]
          )[0].actual === true,
      );

      const buttonId = 'fcplcn-integration-z-button';
      buttonBoard = await mqtt.connectAsync(url, {
        protocolVersion: 5,
        reconnectPeriod: 0,
        clientId: buttonId,
      });
      const buttons = `fcplcn/${buttonId}/controllers/buttons`;
      const buttonHeartbeat = {
        ...JSON.parse(heartbeat(1)),
        deviceId: buttonId,
        bootId: 'button-boot',
      };
      await buttonBoard.publishAsync(
        `fcplcn/${buttonId}/system/status`,
        JSON.stringify(buttonHeartbeat),
      );
      await until(() => engine.snapshot().devices.some((row) => row.id === buttonId && row.online));
      await buttonBoard.subscribeAsync(`${buttons}/catalogue`, { qos: 0, rap: true, rh: 2 });
      let catalogue: unknown;
      buttonBoard.on('message', (_topic, payload, packet) => {
        assert.equal(packet.retain, false);
        catalogue = JSON.parse(payload.toString());
      });
      await buttonBoard.publishAsync(
        `${buttons}/catalogue/request`,
        JSON.stringify({
          bootId: buttonHeartbeat.bootId,
          sequence: 1,
        }),
      );
      await until(() => Boolean(catalogue));
      assert.deepEqual(catalogue, {
        bootId: buttonHeartbeat.bootId,
        sequence: 1,
        targets: [
          {
            deviceId: id,
            name: id,
            kind: 'sockets',
            itemId: 'socket-1',
            itemName: 'Тестовая розетка',
          },
        ],
      });
      const press = JSON.stringify({
        bootId: buttonHeartbeat.bootId,
        uptimeMs: 100_000,
        sequence: 1,
        id: 'switch',
        targetDeviceId: id,
        targetKind: 'sockets',
        targetItemId: 'socket-1',
      });
      await buttonBoard.publishAsync(`${buttons}/press`, press, { qos: 1, retain: true });
      await delay(75);
      assert.equal(published.length, 1);
      await buttonBoard.publishAsync(`${buttons}/press`, press);
      await until(() =>
        engine
          .snapshot()
          .commands.some(
            (row) =>
              row.actor?.id === `${buttonId}/switch` && row.status === 'applied' && !row.value,
          ),
      );
      await buttonBoard.publishAsync(`${buttons}/press`, press);
      await delay(75);
      assert.equal(published.length, 2, 'A duplicate edge must not toggle a second time');

      const diagnosticTopic = `fcplcn/${id}/diagnostic`;
      await plc.publishAsync(diagnosticTopic, 'keep', { qos: 1, retain: true });
      await plc.publishAsync(commandTopic, '{"value":true}', { qos: 1, retain: true });
      await engine.forgetDevice!(id);
      await engine.clearRetainedDevice!(id);
      const audit = await mqtt.connectAsync(url, { protocolVersion: 5, reconnectPeriod: 0 });
      try {
        const retained: string[] = [];
        audit.on('message', (topic, _payload, packet) => {
          if (packet.retain) retained.push(topic);
        });
        await audit.subscribeAsync(`fcplcn/${id}/#`);
        await until(() => retained.includes(diagnosticTopic));
        await delay(75);
        assert.deepEqual(retained, [diagnosticTopic], 'Removal clears telemetry and commands only');
      } finally {
        await end(audit);
      }
      engine.permitDevice!(id);
      await plc.publishAsync(`fcplcn/${id}/system/status`, heartbeat(3), { retain: true });
      await plc.publishAsync(`fcplcn/${id}/controllers/sockets/status`, status(true, 4), {
        retain: true,
      });
      await until(() => engine.snapshot().devices[0]?.controllers.sockets?.fresh === true);

      acknowledge = false;
      const uncertain = engine.command(id, 'sockets', 'socket-1', false);
      await until(() => published.length === 3);
      await stopBroker();
      assert.equal((await uncertain).status, 'unknown');
      await until(() => !engine.snapshot().broker.connected);
      await startBroker();
      await until(() => engine.snapshot().broker.connected);
      await delay(100);
      await assert.rejects(engine.command(id, 'sockets', 'socket-1', false), /свежих/);
      assert.equal(published.length, 3, 'Old command was never queued for reconnect replay');
      const stopping = engine.stop();
      await engine.start();
      await stopping;
      await until(() => engine.snapshot().broker.connected);
      await delay(100);
      assert.equal(
        engine.snapshot().broker.connected,
        true,
        'Retired client events cannot disconnect the replacement client',
      );
    } finally {
      await engine.stop();
      if (buttonBoard) await end(buttonBoard);
      if (plc) await end(plc);
    }
  },
);
