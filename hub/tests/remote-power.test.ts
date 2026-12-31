/**
 * @file remote-power.test.ts
 * @brief Freshness and connectivity rules for remote boiler power evidence.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { REMOTE_BOILER_POWER_TOPIC } from '../shared/remote-power.js';
import { HubRegistry } from '../src/protocol/registry.js';

test('boiler power polling authorizes only fresh, live observations from another PLC', () => {
  const source = 'fcplcn-utility';
  const target = 'fcplcn-boiler';
  const line = 'feed';
  const reference = `${source}/${line}`;
  const bootId = 'boot-a';
  const publications: { topic: string; expiry: number; reply: Record<string, unknown> }[] = [];
  let now = 0;
  const registry = new HubRegistry(
    {
      product: { id: 'fcplcn', name: 'FCPLCn', fullName: 'Future City PLC Next' },
      mode: 'mqtt',
      brokerUrl: 'mqtt://localhost',
      clientId: 'test-remote-power',
      staleAfterMs: 35_000,
      commandTimeoutMs: 1000,
      labels: { [source]: { name: 'Щитовая', room: '' } },
      onLabelsChanged() {},
    },
    {
      async publish(topic, payload, expiry) {
        publications.push({ topic, expiry, reply: JSON.parse(payload) });
      },
    },
    () => now,
  );
  const receive = (id: string, route: string, payload: unknown, retained = false) =>
    registry.receive(`fcplcn/${id}/${route}`, JSON.stringify(payload), retained);
  const heartbeat = (id: string, sequence = 1, boot = bootId) =>
    receive(id, 'system/status', {
      deviceId: id,
      bootId: boot,
      sequence,
      uptimeSec: 100 + Math.floor(now / 1000),
      product: 'FCPLCn',
      schemaVersion: 1,
      boardId: 'kincony-b16',
      firmwareVersion: 'test',
      socketCommandSequence: 0,
      lightCommandSequence: 0,
      thermostatCommandSequence: 0,
      securityCommandSequence: 0,
    });
  const report = (
    uptimeMs: number,
    power: boolean | null,
    { retained = false, device = source, boot = bootId } = {},
  ) =>
    receive(
      device,
      `${REMOTE_BOILER_POWER_TOPIC}/source`,
      {
        bootId: boot,
        uptimeMs,
        items: [{ id: line, name: 'Питание котла', power, validForMs: power === null ? 0 : 3000 }],
      },
      retained,
    );
  const request = (sequence: number, sources = [reference], retained = false) => {
    publications.length = 0;
    receive(
      target,
      `${REMOTE_BOILER_POWER_TOPIC}/request`,
      { bootId, sequence, sources },
      retained,
    );
    return publications.slice();
  };
  const power = (sequence: number) => request(sequence)[0]?.reply.power;

  registry.setConnection(true);
  heartbeat(source);
  heartbeat(target);
  try {
    report(100_000, true, { retained: true });
    assert.deepEqual(request(1), []);

    now = 1000;
    report(101_000, true);
    report(101_000, true, { device: target });
    assert.deepEqual(request(2, [`${target}/${line}`]), []);
    assert.deepEqual(request(2, [reference], true), []);
    assert.deepEqual(request(2, []), [
      {
        topic: `fcplcn/${target}/${REMOTE_BOILER_POWER_TOPIC}/reply`,
        expiry: 1,
        reply: {
          bootId,
          sequence: 2,
          source,
          sourceName: 'Щитовая',
          id: line,
          name: 'Питание котла',
          power: true,
          validForMs: 2000,
        },
      },
    ]);

    now = 2000;
    report(102_000, false);
    report(101_000, true);
    assert.equal(power(3), false, 'An out-of-order powered report cannot undo an outage');
    assert.deepEqual(request(3), []);

    now = 4100;
    const [expired] = request(4);
    assert.equal(expired.reply.power, null);
    assert.equal(expired.reply.validForMs, 0);

    now = 4800;
    report(104_800, true);
    assert.equal(power(5), true);

    now = 5500;
    report(105_500, null);
    assert.equal(power(6), null, 'Unknown phase state overrides the last powered sample');

    now = 6200;
    report(106_200, true);
    assert.equal(power(7), true);
    registry.setConnection(false);
    registry.setConnection(true);
    now = 6900;
    heartbeat(source, 2);
    heartbeat(target, 2);
    assert.equal(power(8), null, 'A broker reconnect invalidates pre-reconnect observations');

    now = 7600;
    heartbeat(source, 1, 'boot-b');
    report(107_600, true);
    assert.deepEqual(request(9), [], 'A delayed packet from an earlier boot cannot restore power');
    now = 8300;
    report(108_300, true, { boot: 'boot-b' });
    assert.equal(power(10), true);
  } finally {
    registry.close();
  }
});
