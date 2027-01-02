/** @file thermostat_policy_checks.cts @brief Deterministically check local cycle holds and sample reuse. */
'use strict';
import type { SimRecord } from '../../simulator/model.ts';
const assert: typeof import('node:assert/strict') = require('node:assert/strict');

/** @brief Exercise adjustable relay holds, immediate safety OFF and bounded last-sample reuse. */
async function checkThermostatPolicy({
  createMock,
}: {
  createMock: import('../../simulator/service.cts').CreateMock;
}) {
  const mock = createMock();
  const module = mock.thermostats;
  const state = () => module.snapshot().items[0];
  const advance = (milliseconds: number) => mock.controllers.advanceThermostatTime(milliseconds);
  try {
    assert.equal(
      (
        await mock.meteo.save({
          baseRevision: 1,
          enabled: true,
          items: [
            { id: 'room', name: 'Room', portId: 'sens-0/1', sensorType: 'dht22', address: '' },
          ],
        })
      ).status,
      200,
    );
    mock.setMeteoTemperature('room', 20);
    const item = {
      id: 'heat',
      name: 'Heat',
      meteoId: 'room',
      relayId: 'rly-0/1',
      inputId: '',
      mode: 'heating',
      setpointC: 22,
      hysteresisC: 1,
    };
    assert.equal(
      (await module.save({ baseRevision: 1, enabled: true, items: [item] })).status,
      200,
    );
    assert.equal((await module.enabled({ id: 'heat', value: true })).status, 200);
    assert.equal(state().actual, false, 'Startup imposes minimum OFF after confirmed OFF');
    assert.equal(state().holdReason, 'minimum_off');
    advance(58000);
    assert.equal(state().actual, false);
    advance(2100);
    assert.equal(state().actual, true);
    mock.setMeteoTemperature('room', 22);
    assert.equal(state().actual, true, 'Ordinary threshold OFF waits for minimum ON');
    assert.equal(state().holdReason, 'minimum_on');
    advance(58000);
    assert.equal(state().actual, true);
    advance(2100);
    assert.equal(state().actual, false);
    mock.setMeteoTemperature('room', 20);
    assert.equal(state().actual, false);
    advance(60001);
    assert.equal(state().actual, true);
    assert.equal((await module.enabled({ id: 'heat', value: false })).status, 200);
    assert.equal(state().actual, false, 'Explicit disable overrides minimum ON immediately');
    assert.equal((await module.enabled({ id: 'heat', value: true })).status, 200);
    advance(60001);
    assert.equal(state().actual, true);
    mock.setMeteoFault('sens-0/1', 'Sensor disconnected');
    mock.controllers.tick();
    assert.equal(state().actual, false, 'A hard sensor fault bypasses minimum ON');
    mock.setMeteoFault('sens-0/1', '');
    mock.setMeteoTemperature('room', 20);
    advance(60001);
    assert.equal(state().actual, true);
    for (const recoveryTemperature of [24, 20]) {
      mock.setHardwareFaults({ relayWrite: 'fault' });
      mock.setMeteoTemperature('room', 20, { ageMs: 15001 });
      assert.equal(state().actual, true, 'Failed safety OFF leaves the contact energised');
      assert.equal(state().state, false);
      mock.setHardwareFaults({ relayWrite: '' });
      mock.setMeteoTemperature('room', recoveryTemperature);
      assert.equal(state().actual, false, 'Finish safety OFF before resuming the ordinary cycle');
      mock.setMeteoTemperature('room', 20);
      assert.equal(state().holdReason, 'minimum_off');
      advance(58000);
      assert.equal(state().actual, false);
      advance(2100);
      assert.equal(state().actual, true);
    }
    // Let a different actuator hold the command queue across a complete sensor outage.
    const lamp = { id: 'lamp', name: 'Light', relayId: 'rly-0/3', inputId: '' };
    assert.equal(
      (await mock.lights.save({ baseRevision: 1, enabled: true, items: [lamp] })).status,
      200,
    );
    mock.setLightsFaults({ stateDelayMs: 200 });
    const pending = mock.lights.state({ id: lamp.id, value: true });
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(mock.lights.counts.state, 1);
    assert.equal(mock.lights.snapshot().items[0].actual, false);
    assert.equal(state().actual, true);
    mock.setMeteoTemperature('room', 20, { ageMs: 15001 });
    assert.equal(state().actual, false, 'A stale sample forces OFF while a light command waits');
    assert.equal(state().sensorAvailable, false);
    mock.setMeteoTemperature('room', 20);
    assert.equal(state().actual, false);
    assert.equal(state().holdReason, 'minimum_off');
    assert.equal((await pending).status, 200);
    assert.equal(mock.lights.snapshot().items[0].actual, true);
    mock.setLightsFaults({ stateDelayMs: 0 });
    advance(60001);
    assert.equal(state().actual, true);
    mock.controllers.setMeteoReadFailure('room', true);
    mock.controllers.tick();
    assert.equal(state().actual, true, 'Transient snapshot failure reuses a fresh prior sample');
    assert.equal(state().usingCachedTemperature, true);
    advance(16000);
    assert.equal(state().actual, false, 'A cached sample cannot outlive freshness');
    assert.equal(state().sensorAvailable, false);
    mock.controllers.setMeteoReadFailure('room', false);
    mock.setMeteoTemperature('room', 20);
    for (const field of ['minOnSeconds', 'minOffSeconds'])
      for (const value of [-1, 1.5, 86401, null, false, '10']) {
        const request = {
          baseRevision: module.snapshot().revision,
          enabled: true,
          items: [{ ...item, [field]: value }],
        };
        assert.equal((await module.save(request)).status, 400);
      }
    assert.equal(
      (
        await module.save({
          baseRevision: module.snapshot().revision,
          enabled: true,
          items: [{ ...item, mode: 'cooling' }],
        })
      ).status,
      200,
    );
    assert.equal(state().minOnSeconds, 60);
    assert.equal(state().minOffSeconds, 60);
    mock.setMeteoTemperature('room', 24);
    assert.equal(state().actual, false, 'Cooling uses the same default minimum OFF');
    advance(58000);
    assert.equal(state().actual, false);
    advance(2100);
    assert.equal(state().actual, true);
    mock.setMeteoTemperature('room', 22);
    assert.equal(state().actual, true, 'Cooling also uses default minimum ON');
    advance(60001);
    assert.equal(state().actual, false);
    mock.setMeteoTemperature('room', 24);
    advance(60001);
    assert.equal(state().actual, true);
    const save = async (changes: { minOnSeconds?: number; minOffSeconds?: number }) => {
      const result = await module.save({
        baseRevision: module.snapshot().revision,
        enabled: true,
        items: [{ ...item, ...changes }],
      });
      assert.equal(result.status, 200);
    };
    await save({ minOnSeconds: 30, minOffSeconds: 20 });
    assert.equal(state().actual, false, 'Changing a binding/mode confirms OFF without minimum ON');
    mock.setMeteoTemperature('room', 20);
    assert.equal(state().holdReason, 'minimum_off');
    assert.equal(state().holdRemainingSeconds, 20);
    advance(11000);
    await save({ minOffSeconds: 15 });
    assert.equal(state().minOnSeconds, 30, 'Omitted fields keep their saved values');
    assert.equal(state().holdRemainingSeconds, 4, 'Elapsed OFF time survives a duration edit');
    advance(4100);
    assert.equal(state().actual, true);
    mock.setMeteoTemperature('room', 22);
    assert.equal(state().holdReason, 'minimum_on');
    assert.equal(state().holdRemainingSeconds, 30);
    advance(7000);
    await save({ minOnSeconds: 5 });
    assert.equal(state().actual, false, 'Shortening ON below elapsed time releases the hold');
    mock.setMeteoTemperature('room', 20);
    assert.equal(state().holdRemainingSeconds, 15);
    await save({ minOffSeconds: 0, minOnSeconds: 86400 });
    assert.equal(state().actual, true, 'Zero OFF allows immediate activation');
    mock.setMeteoTemperature('room', 22);
    assert.equal(state().holdRemainingSeconds, 86400);
    await save({});
    assert.equal(state().minOnSeconds, 86400);
    assert.equal(state().minOffSeconds, 0, 'Legacy saves preserve a zero value');
    await save({ minOnSeconds: 0 });
    assert.equal(state().actual, false, 'Zero ON allows immediate deactivation');
    assert.equal(state().holdReason, '');
    assert.equal(state().holdRemainingSeconds, 0);
    mock.setMeteoTemperature('room', 21.5);
    assert.equal(state().actual, false, 'Hysteresis still applies with both timers disabled');
    mock.setMeteoTemperature('room', 21);
    assert.equal(state().actual, true);
    mock.setMeteoTemperature('room', 21.5);
    assert.equal(state().actual, true);

    // A final OFF snapshot would hide a pulse from a sample taken before reboot.
    mock.setMeteoTemperature('room', 20);
    assert.equal(state().actual, true);
    const drive = mock.hardware.driveRelay;
    const writes: boolean[] = [];
    mock.hardware.driveRelay = (id: string, value: boolean) => {
      if (id === item.relayId) writes.push(value);
      return drive(id, value);
    };
    try {
      mock.hardware.reboot();
      mock.controllers.reboot();
      assert.equal(state().actual, false);
      assert.ok(!writes.includes(true), 'Do not energise the thermostat on a pre-boot sample');
      mock.setMeteoTemperature('room', 20);
      assert.equal(state().actual, true, 'A fresh sample allows immediate heating again');
    } finally {
      mock.hardware.driveRelay = drive;
    }

    const reordered = await module.save({
      baseRevision: module.snapshot().revision,
      enabled: true,
      items: [{ ...item, id: 'second', relayId: 'rly-0/2' }, item],
    });
    assert.equal(reordered.status, 200);
    assert.deepEqual(
      module
        .snapshot()
        .items.map(({ id, minOnSeconds, minOffSeconds }: SimRecord) => [
          id,
          minOnSeconds,
          minOffSeconds,
        ]),
      [
        ['second', 60, 60],
        ['heat', 0, 0],
      ],
      'Settings follow thermostat IDs, while new rows use defaults',
    );

    const remote = {
      id: 'fcplcn-garage/outside',
      name: 'Outside',
      deviceName: 'Garage',
      temperatureC: 18,
      validForMs: 3000,
    };
    const refresh = (elapsedMs = 0) => mock.controllers.setRemoteMeteo([remote], elapsedMs);
    const remoteSettings = await module.save({
      baseRevision: module.snapshot().revision,
      enabled: true,
      items: [{ ...item, meteoId: remote.id, minOffSeconds: 5, minOnSeconds: 30 }],
    });
    assert.equal(remoteSettings.status, 200);
    refresh();
    advance(6000);
    assert.equal(state().sensorAvailable, false);
    refresh(3000);
    assert.equal(state().sensorAvailable, false, 'A reply expired in transit grants no time');
    refresh();
    assert.equal(state().actual, false, 'Recovery starts a new OFF interval even if already OFF');
    assert.equal(state().holdRemainingSeconds, 5);
    advance(2000);
    refresh();
    advance(2000);
    refresh();
    assert.equal(state().actual, false);
    assert.equal(state().holdReason, 'minimum_off');
    advance(1100);
    assert.equal(state().actual, true, 'Continuous fresh replies preserve elapsed OFF time');
    advance(2000);
    assert.equal(state().actual, false, 'Grant expiry overrides minimum ON');
    assert.equal(state().sensorAvailable, false);
  } finally {
    mock.controllers.close();
  }
}
module.exports = { checkThermostatPolicy };
