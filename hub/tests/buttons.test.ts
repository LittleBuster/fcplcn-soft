/** @file Verify that physical button commands require a recent edge and live remote evidence. */
import assert from 'node:assert/strict';
import test from 'node:test';
import { HubRegistry } from '../src/protocol/registry.js';

test('the button directory and command router share the live PLC registry', () => {
  const input = 'fcplcn-input';
  const remote = 'fcplcn-remote';
  const retainedDevice = 'fcplcn-retained';
  const sent: { topic: string; packet: Record<string, unknown>; expiry: number }[] = [];
  let now = 0;
  const registry = new HubRegistry(
    {
      product: { id: 'fcplcn', name: 'FCPLCn', fullName: 'Future City PLC Next' },
      mode: 'mqtt',
      brokerUrl: 'mqtt://localhost',
      clientId: 'buttons-test',
      staleAfterMs: 35_000,
      commandTimeoutMs: 5000,
      labels: { [remote]: { name: 'Сад', room: '' } },
      onLabelsChanged() {},
    },
    {
      async publish(topic, payload, expiry) {
        sent.push({ topic, packet: JSON.parse(payload), expiry });
      },
    },
    () => now,
  );
  const boot = (id: string) => `${id}-boot`;
  const receive = (id: string, route: string, packet: unknown, retained = false) =>
    registry.receive(`fcplcn/${id}/${route}`, JSON.stringify(packet), retained);
  const heartbeat = (id: string, sequence = 1, retained = false) =>
    receive(
      id,
      'system/status',
      {
        deviceId: id,
        bootId: boot(id),
        sequence,
        uptimeSec: 100 + now / 1000,
        product: 'FCPLCn',
        schemaVersion: 1,
        boardId: 'plc',
        firmwareVersion: 'test',
        buttonCommandVersion: 1,
        socketCommandSequence: 0,
        lightCommandSequence: 0,
        thermostatCommandSequence: 0,
        securityCommandSequence: 0,
      },
      retained,
    );
  const status = (id: string, kind: string, fields: Record<string, unknown> = {}) =>
    receive(id, `controllers/${kind}/status`, {
      enabled: true,
      ...(kind === 'lights' && { revision: 3 }),
      bootId: boot(id),
      commandSequence: 0,
      uptimeMs: 100_000 + now,
      items: [{ id: 'item', name: 'Устройство', available: true, ...fields }],
    });
  const press = (sequence: number, overrides: Record<string, unknown> = {}, retained = false) =>
    receive(
      input,
      'controllers/buttons/press',
      {
        bootId: boot(input),
        uptimeMs: 100_000 + now,
        sequence,
        id: 'button-a',
        targetDeviceId: remote,
        targetKind: 'lights',
        targetItemId: 'item',
        ...overrides,
      },
      retained,
    );
  registry.setConnection(true);
  heartbeat(input);
  heartbeat(remote);
  heartbeat(retainedDevice, 1, true);
  status(input, 'lights', { actual: true });
  status(retainedDevice, 'lights', { actual: true });
  status(remote, 'lights', { actual: false });
  status(remote, 'thermostats', { enabled: true, actual: false });
  try {
    const catalogue = { bootId: boot(input), sequence: 7 };
    receive(input, 'controllers/buttons/catalogue/request', catalogue, true);
    assert.equal(sent.length, 0);
    receive(input, 'controllers/buttons/catalogue/request', catalogue);
    assert.deepEqual(sent.splice(0), [
      {
        topic: `fcplcn/${input}/controllers/buttons/catalogue`,
        expiry: 1,
        packet: {
          ...catalogue,
          targets: ['lights', 'thermostats'].map((kind) => ({
            deviceId: remote,
            name: 'Сад',
            kind,
            itemId: 'item',
            itemName: 'Устройство',
          })),
        },
      },
    ]);

    press(1, {}, true);
    press(1, { uptimeMs: 97_000 });
    press(1, { bootId: 'retired-boot' });
    press(1, { targetDeviceId: input });
    press(1, { targetKind: 'security' });
    assert.equal(sent.length, 0);
    press(1);
    press(1);
    assert.equal(sent.length, 1);
    assert.deepEqual(sent[0], {
      topic: `fcplcn/${remote}/controllers/lights/set`,
      expiry: 2,
      packet: {
        bootId: boot(remote),
        id: 'item',
        value: true,
        expected: false,
        baseRevision: 3,
        sequence: 1,
        expiresAtUptimeMs: 102_000,
      },
    });
    receive(remote, 'controllers/lights/ack', { ...sent[0].packet, ok: true });
    assert.equal(registry.snapshot().commands[0]!.status, 'applied');
    assert.equal(registry.snapshot().commands[0]!.actor?.id, `${input}/button-a`);

    // The thermostat is active but currently not heating. Toggle its permission.
    press(2, { targetKind: 'thermostats' });
    assert.equal(sent[1]?.packet.value, false);
    assert.equal(sent[1]?.packet.expected, true);
    receive(remote, 'controllers/thermostats/ack', { ...sent[1].packet, ok: true });

    registry.receive(`fcplcn/${remote}/availability`, 'offline');
    press(3);
    now = 1000;
    heartbeat(remote, 2);
    status(remote, 'lights', { actual: true });
    press(3);
    assert.equal(sent.length, 2);
    registry.setConnection(false);
    registry.setConnection(true);
    press(4);
    assert.equal(sent.length, 2);
  } finally {
    registry.close();
  }
});
