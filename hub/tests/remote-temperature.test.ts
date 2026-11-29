/** @file Verify that the local MQTT relay cannot revive a stale remote thermostat sample. */
import assert from 'node:assert/strict';
import test from 'node:test';
import { REMOTE_TEMPERATURE_TOPIC, remoteMeteoReference } from '../shared/remote-temperature.js';
import { HubRegistry } from '../src/protocol/registry.js';

test('remote Meteo selection routes only recent dedicated observations from a different live PLC', () => {
  const publications: { topic: string; reply: Record<string, unknown>; expiry: number }[] = [];
  const source = 'fcplcn-source';
  const target = 'fcplcn-target';
  const legacy = 'fcplcn-legacy';
  const local = 'air';
  const reference = source + '/' + local;
  const missing = 'fcplcn-unregistered/air';
  let now = 0;
  const registry = new HubRegistry(
    {
      product: { id: 'fcplcn', name: 'FCPLCn', fullName: 'Future City PLC Next' },
      mode: 'mqtt',
      brokerUrl: 'mqtt://localhost',
      clientId: 'test-remote-temperature',
      staleAfterMs: 35_000,
      commandTimeoutMs: 1000,
      labels: { [source]: { name: 'Котельная', room: 'Цоколь' } },
      onLabelsChanged() {},
    },
    {
      async publish(topic, payload, expiry) {
        publications.push({ topic, reply: JSON.parse(payload), expiry });
      },
    },
    () => now,
  );
  const receive = (id: string, topic: string, value: unknown, retained = false) =>
    registry.receive('fcplcn/' + id + '/' + topic, JSON.stringify(value), retained);
  const boot = (id: string) => id + '-boot';
  const heartbeat = (id: string, sequence = 1, bootId = boot(id)) =>
    receive(id, 'system/status', {
      deviceId: id,
      bootId,
      sequence,
      uptimeSec: 100 + Math.floor(now / 1000),
      product: 'FCPLCn',
      schemaVersion: 1,
      boardId: 'fcplcn-161608-1v0',
      firmwareVersion: 'test',
      socketCommandSequence: 0,
      lightCommandSequence: 0,
      thermostatCommandSequence: 0,
      securityCommandSequence: 0,
    });
  const report = (
    uptimeMs: number,
    temperatureC: unknown,
    validForMs: unknown,
    { retained = false, id = source, bootId = boot(id) } = {},
  ) =>
    receive(
      id,
      REMOTE_TEMPERATURE_TOPIC + '/source',
      { bootId, uptimeMs, items: [{ id: local, name: 'Воздух', temperatureC, validForMs }] },
      retained,
    );
  const request = (sequence: number, sources: string[] = [reference], retained = false) => {
    publications.length = 0;
    receive(
      target,
      REMOTE_TEMPERATURE_TOPIC + '/request',
      { bootId: boot(target), sequence, sources },
      retained,
    );
    return publications.map(({ reply }) => reply);
  };
  const value = (sequence: number) => request(sequence)[0]?.temperatureC;

  assert.deepEqual(remoteMeteoReference(reference), { deviceId: source, meteoId: local });
  for (const invalid of [
    local,
    'remote:x:y',
    'foo/a',
    source + '/air\n',
    source + '/air/x',
    source + '/',
  ])
    assert.equal(remoteMeteoReference(invalid), null);
  registry.setConnection(true);
  [source, target, legacy].forEach((id) => heartbeat(id));
  try {
    receive(legacy, 'controllers/meteo/status', {
      bootId: boot(legacy),
      uptimeMs: 100_100,
      enabled: true,
      items: [{ id: local, name: 'Старый датчик', temperatureC: 88, available: true }],
    });
    report(100_100, 18.2, 14_000, { retained: true });
    assert.deepEqual(request(1, [reference], true), []);
    assert.deepEqual(request(1, [local]), []);
    assert.equal(value(1), null);

    now = 1000;
    report(101_500, 18.2, 2400);
    report(101_500, 99, 15_000, { id: target });
    const rows = request(2, [reference, missing, target + '/air']);
    assert.deepEqual(
      rows.map(({ source, id, sourceName, name, temperatureC, validForMs }) => ({
        source,
        id,
        sourceName,
        name,
        temperatureC,
        validForMs,
      })),
      [
        {
          source,
          id: local,
          sourceName: 'Котельная',
          name: 'Воздух',
          temperatureC: 18.2,
          validForMs: 1900,
        },
        {
          source: 'fcplcn-unregistered',
          id: local,
          sourceName: 'fcplcn-unregistered',
          name: local,
          temperatureC: null,
          validForMs: 0,
        },
        {
          source: legacy,
          id: local,
          sourceName: legacy,
          name: 'Старый датчик',
          temperatureC: null,
          validForMs: 0,
        },
      ],
    );
    assert.ok(
      publications.every(
        ({ topic, expiry, reply }) =>
          topic === 'fcplcn/' + target + '/' + REMOTE_TEMPERATURE_TOPIC + '/reply' &&
          expiry === 1 &&
          reply.bootId === boot(target) &&
          reply.sequence === 2,
      ),
    );
    assert.deepEqual(request(2), []);
    assert.deepEqual(request(3), [], 'A client cannot fan out requests faster than the poll rate');

    now = 1600;
    report(101_500, 42, 15_000);
    report(101_400, 42, 15_000);
    report(101_900, 500, 15_000);
    report(101_900, null, 1000);
    report(101_900, 19, 15_000, { bootId: 'different-boot' });
    const [held] = request(3);
    assert.equal(held.temperatureC, 18.2);
    assert.equal(held.validForMs, 1300, 'Replaying a frame cannot extend sample validity');
    now = 3100;
    assert.equal(value(4), null, 'The source sample expires even while both heartbeats are live');

    now = 4000;
    report(104_600, 19.1, 15_000);
    assert.equal(value(5), 19.1);
    now = 4600;
    report(104_900, null, 0);
    assert.equal(value(6), null, 'A newer unavailable report supersedes a good sample');

    now = 5200;
    report(105_500, 19.3, 15_000);
    assert.equal(value(7), 19.3);
    registry.setConnection(false);
    registry.setConnection(true);
    now = 5800;
    heartbeat(source, 2);
    heartbeat(target, 2);
    assert.equal(value(8), null, 'Reconnecting cannot revive a report from the last generation');

    now = 6400;
    report(106_500, 18.4, 15_000);
    assert.equal(value(9), 18.4);
    registry.receive('fcplcn/' + source + '/availability', 'offline');
    now = 7000;
    assert.equal(value(10), null, 'An offline source cannot authorize either heat or cooling');

    now = 7600;
    heartbeat(source, 1, 'new-boot');
    report(107_700, 19.5, 15_000);
    assert.equal(value(11), null, 'Old boot packets cannot authorize the rejoined source');
    now = 8200;
    report(108_500, 20, 15_000, { bootId: 'new-boot' });
    assert.equal(value(12), 20);
    registry.forgetDevice(source);
    now = 8800;
    report(109_100, 21, 15_000, { bootId: 'new-boot' });
    assert.equal(value(13), null, 'Unlink discards the most recent remote observations');
  } finally {
    registry.close();
  }
});
