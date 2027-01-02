/**
 * @file startup_config_checks.cts
 * @brief Exercise independent startup snapshots and configuration destination selection.
 */
'use strict';
import type { Browser } from 'playwright-core';

const assert: typeof import('node:assert/strict') = require('node:assert/strict');
const fs: typeof import('node:fs') = require('node:fs');
const os: typeof import('node:os') = require('node:os');
const path: typeof import('node:path') = require('node:path');
const { eepromBoardId, waveshareLcd4BoardId } = require('../../simulator/board_profiles_mock.cts');

/** @brief Failure to mirror the selected medium must never re-energise the previous one. */
async function checkStartupFileFailure(
  browser: Browser,
  createMock: import('../../simulator/service.cts').CreateMock,
  interactive: boolean,
) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'fcplcn-boot-'));
  const statePath = path.join(directory, 'controllers.json');
  let boots = 0;
  const mock = createMock({
    boardId: eepromBoardId,
    statePath,
    interactive,
    onReboot: () => boots++,
  });
  await new Promise<void>((resolve) => mock.server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${(mock.server.address() as import('node:net').AddressInfo).port}/api/v1`;
  const context = await browser.newContext();
  const post = async (route: string, data = {}, status = 200) => {
    const reply = await context.request.post(url + route, { data });
    assert.equal(reply.status(), status, await reply.text());
  };
  const login = () => post('/login', { username: 'admin', password: '' });
  const reboot = async () => {
    const before = boots;
    await post('/reboot');
    const deadline = Date.now() + 5000;
    while (boots === before) {
      assert.ok(Date.now() < deadline, 'Reboot did not complete');
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    if (interactive) await login();
    return (await context.request.get(url + '/config-storage')).json();
  };
  const rename = fs.renameSync;
  let blocked = false;
  fs.renameSync = (from, to) => {
    if (blocked && to === statePath) throw new Error('Simulated state file write failure');
    return rename(from, to);
  };
  try {
    await login();
    for (const [index, relayId] of ['rly-0/1', 'rly-0/2'].entries()) {
      mock.setMicroSd({ present: index === 1 });
      await post('/controllers/sockets', {
        baseRevision: index + 1,
        enabled: true,
        items: [{ id: 'socket', name: 'Розетка', inputId: '', relayId }],
      });
      await post('/controllers/sockets/state', { id: 'socket', value: true });
    }
    const onWrites: string[] = [];
    const drive = mock.hardware.driveRelay;
    mock.hardware.driveRelay = (id: string, value: boolean) => {
      if (value) onWrites.push(id);
      return drive(id, value);
    };
    for (const present of [false, true]) {
      const source = present ? 'sd' : 'nvs';
      const relayId = present ? 'rly-0/2' : 'rly-0/1';
      const previous = fs.readFileSync(statePath, 'utf8');
      mock.setMicroSd({ present });
      blocked = true;
      onWrites.length = 0;
      const status = await reboot();
      assert.deepEqual(onWrites, [relayId], 'No ON from the previous boot medium');
      assert.equal(status.source, source);
      assert.ok(status.stateFileError);
      assert.equal(mock.sockets.snapshot().items[0].actual, true);
      if (!interactive) {
        const retry = await reboot();
        assert.equal(retry.source, source);
        assert.ok(retry.stateFileError);
        await post('/controllers/sockets/state', { id: 'socket', value: false }, 503);
        assert.equal(mock.sockets.snapshot().items[0].actual, true);
        const document = await (await context.request.get(url + '/config/backup')).json();
        await post('/config/restore', { baseRevision: mock.config.revision, document }, 503);
        assert.equal(mock.restorePending, false);
        await post('/config-storage', { target: 'auto', saveCurrent: true }, 503);
      }
      assert.equal(fs.readFileSync(statePath, 'utf8'), previous);
      blocked = false;
      const recovered = await reboot();
      assert.equal(recovered.source, source);
      assert.equal(recovered.stateFileError, undefined);
      const saved = JSON.parse(fs.readFileSync(statePath, 'utf8')).controllers.sockets.items[0];
      assert.equal(saved.relayId, relayId);
      assert.equal(saved.state, true);
    }
    console.log(
      `FCPLCn ${interactive ? 'delayed' : 'immediate'} reboot passed for both media with a persistent state file failure and recovery.`,
    );
  } finally {
    fs.renameSync = rename;
    await context.close();
    mock.server.closeAllConnections();
    await new Promise((resolve) => mock.server.close(resolve));
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

/** @brief Keep confirmed states on their own board and startup medium across SD removal. */
async function checkStartupStates(
  browser: Browser,
  createMock: import('../../simulator/service.cts').CreateMock,
) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'fcplcn-startup-'));
  const statePath = path.join(directory, 'controllers.json');
  const mock = createMock({ boardId: eepromBoardId, statePath });
  await new Promise<void>((resolve) => mock.server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${(mock.server.address() as import('node:net').AddressInfo).port}/api/v1`;
  const context = await browser.newContext();
  const post = async (path: string, data = {}) => {
    const result = await context.request.post(url + path, { data });
    assert.equal(result.status(), 200, await result.text());
    return result.json();
  };
  const reboot = async (present: boolean) => {
    mock.setMicroSd({ present });
    await post('/reboot');
    const status = await context.request.get(url + '/config-storage');
    assert.equal((await status.json()).source, present ? 'sd' : 'nvs');
    return mock.controllers.snapshot();
  };
  const settle = () => {
    for (let i = 0; i < 4; ++i) mock.controllers.advanceSecurityTime(30);
  };
  // Wait for the operation to enter the delayed driver, not just reach the HTTP server.
  const delayed = async (path: string, data: object, count: () => number) => {
    const config = await context.request.get(url + '/config');
    const headers = { 'X-FCPLCn-Boot': config.headers()['x-fcplcn-boot'] };
    const before = count();
    const response = context.request.post(url + path, { data, headers });
    const deadline = Date.now() + 2000;
    while (count() === before) {
      assert.ok(Date.now() < deadline, 'Command did not enter the driver');
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    return { response };
  };
  try {
    await post('/login', { username: 'admin', password: '' });
    const freeOutputs = await (await context.request.get(url + '/hardware')).json();
    await post('/controllers/sockets', {
      baseRevision: 1,
      enabled: true,
      items: [{ id: 'socket', name: 'Розетка', inputId: '', relayId: 'rly-0/3' }],
    });
    await post('/controllers/lights', {
      baseRevision: 1,
      enabled: true,
      items: [{ id: 'lamp', name: 'Свет', inputId: '', relayId: 'rly-0/4' }],
    });
    for (const id of ['rly-0/3', 'rly-0/4']) {
      const stale = await context.request.post(url + '/hardware/relay', {
        data: { id, value: true, relayConfig: freeOutputs.relayConfig },
      });
      assert.equal(stale.status(), 409, 'An old manual ON cannot become a persistent switch ON');
    }
    const assigned = await (await context.request.get(url + '/hardware')).json();
    assert.equal(typeof assigned.relayConfig, 'string');
    assert.notEqual(freeOutputs.relayConfig, assigned.relayConfig);
    for (const value of [true, false]) {
      const reply = await post('/hardware/relay', {
        id: 'rly-0/3',
        value,
        relayConfig: assigned.relayConfig,
      });
      assert.equal(reply.hardware.relays[2].value, value);
      assert.equal(reply.hardware.relayConfig, assigned.relayConfig);
    }
    const lightOn = { id: 'lamp', value: true, baseRevision: 2 };
    mock.setLightsFaults({ stateDelayMs: 500 });
    const light = await delayed(
      '/controllers/lights/state',
      lightOn,
      () => mock.lights.counts.state,
    );
    const queuedSocket = mock.controllers.relay({ id: 'rly-0/3', value: true });
    const changedBinding = {
      baseRevision: 2,
      enabled: true,
      items: [{ id: 'lamp', name: 'Свет', inputId: '', relayId: 'rly-0/6' }],
    };
    const queuedSave = mock.lights.save(changedBinding);
    await reboot(false);
    assert.equal((await light.response).status(), 409, 'A delayed ON cannot survive a reboot');
    assert.equal((await queuedSocket).status, 409, 'Queued hardware writes expire on reboot');
    assert.equal((await queuedSave).status, 409, 'Queued assignment changes expire on reboot');
    mock.setLightsFaults({ stateDelayMs: 0 });
    assert.equal(mock.lights.snapshot().items[0].actual, false);
    assert.equal(mock.sockets.snapshot().items[0].actual, false);
    await post('/controllers/meteo', {
      baseRevision: 1,
      enabled: true,
      items: [{ id: 'room', name: 'Датчик', portId: 'sens-0/1', sensorType: 'dht22', address: '' }],
    });
    await post('/controllers/thermostats', {
      baseRevision: 1,
      enabled: true,
      items: [
        {
          id: 'heat',
          name: 'Обогрев',
          relayId: 'rly-0/5',
          meteoId: 'room',
          mode: 'heating',
          setpointC: 22,
          hysteresisC: 1,
        },
      ],
    });
    mock.thermostats.setFaults({ enabledDelayMs: 500 });
    const heat = await delayed(
      '/controllers/thermostats/enabled',
      { id: 'heat', value: true, baseRevision: 2 },
      () => mock.thermostats.counts.enabled,
    );
    await reboot(false);
    assert.equal((await heat.response).status(), 409);
    assert.equal(mock.thermostats.snapshot().items[0].enabled, false);
    mock.thermostats.setFaults({ enabledDelayMs: 0 });
    await post('/controllers/security', {
      baseRevision: 1,
      enabled: true,
      sirenRelayId: 'rly-0/2',
      readerPortId: '',
      entryDelaySeconds: 0,
      exitDelaySeconds: 0,
      keys: [],
      items: [
        { id: 'door', name: 'Вход', inputId: 'in-0/2', sensorType: 'motion', entryDelay: false },
      ],
    });
    const configureValve = async (revision: number, inputId: string) =>
      post('/controllers/leaks', {
        baseRevision: revision,
        enabled: true,
        items: [
          {
            id: 'water',
            name: 'Вода',
            relayId: 'rly-0/1',
            sensors: [{ id: 'floor', name: 'Пол', inputId, contact: 'no' }],
          },
        ],
      });
    await configureValve(1, 'in-0/4');
    mock.setMicroSd({ present: true });
    await configureValve(2, 'in-0/1');
    const pulse = () => {
      for (const wet of [true, false])
        assert.equal(
          mock.controllers.simulateLeak({ id: 'water', sensorId: 'floor', wet }).status,
          200,
        );
      assert.equal(mock.controllers.snapshot().leaks.items[0].latched, true);
    };
    pulse();
    await post('/controllers/sockets/state', { id: 'socket', value: true });
    settle();
    await post('/controllers/security/armed', { value: true });
    for (const active of [true, false]) {
      await mock.controllers.simulateSecurityZone({ id: 'door', active });
      settle();
    }
    assert.equal(mock.security.snapshot().items[0].latched, true);
    const portable = await context.request.get(url + '/config/backup');
    assert.equal(portable.status(), 200);
    for (const document of [await portable.json(), mock.startupConfig])
      assert.doesNotMatch(
        JSON.stringify(document),
        /securityLatchedZoneIds|leakLatchedSensors|localState/,
      );
    mock.setHardwareFaults({ relays: 'Нет обратной связи' });
    const restore = await context.request.post(url + '/config/restore', {
      data: { baseRevision: mock.config.revision, document: await portable.json() },
    });
    assert.equal(restore.status(), 503, 'A live import must still confirm valve closure');
    assert.equal(mock.restorePending, false);
    const internal = await reboot(false);
    assert.equal(internal.leaks.items[0].sensors[0].inputId, 'in-0/4');
    assert.equal(internal.leaks.items[0].latched, false);
    assert.equal(internal.security.armed, false);
    assert.equal(internal.sockets.items[0].actual, null);
    mock.setHardwareFaults({ relays: '' });
    mock.controllers.tick();
    assert.equal(mock.sockets.snapshot().items[0].actual, false, 'Never replay ON from removed SD');
    assert.equal(mock.security.snapshot().sirenActual, false);
    mock.setHardwareFaults({ relays: 'Нет обратной связи' });
    const mounted = await reboot(true);
    assert.equal(mounted.sockets.items[0].actual, null);
    assert.equal(mounted.security.items[0].latched, true);
    assert.equal(mounted.leaks.items[0].latched, true);
    mock.setHardwareFaults({ relays: '' });
    mock.controllers.tick();
    const card = mock.controllers.snapshot();
    assert.equal(
      card.leaks.items[0].latched,
      true,
      'An unacknowledged leak belongs to the SD configuration',
    );
    assert.equal(card.leaks.items[0].valveOpen, false);
    assert.equal(card.security.items[0].latched, true);
    assert.equal(card.security.sirenActual, true);
    assert.equal(card.sockets.items[0].actual, true);
    const state = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    assert.deepEqual(state.securityLatchedZoneIds, ['door']);
    assert.deepEqual(state.leakLatchedSensors, { water: ['floor'] });
    const valve = mock.controllers.modules.leaks;
    const deadline = Date.now() + 2000;
    while (!valve.snapshot().items[0].available) {
      assert.ok(Date.now() < deadline, 'The dry sensor must become available');
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    const open = {
      id: 'water',
      open: true,
      baseRevision: card.leaks.revision,
      closeSequence: card.leaks.items[0].closeSequence,
    };
    assert.equal((await valve.valve({ ...open, automatic: true }, true)).status, 409);
    await post('/controllers/leaks/valve', open);
    await post('/controllers/security/armed', { value: false });
    // The hardware tab controls the same persistent outputs as the module cards.
    const off = await post('/hardware/relay', { id: 'rly-0/3', value: false });
    assert.equal(off.ok, true);
    assert.equal(off.hardware.relays[2].value, false);
    const on = await post('/hardware/relay', { id: 'rly-0/4', value: true });
    assert.equal(on.ok, true);
    assert.equal(on.hardware.relays[3].value, true);
    const saved = JSON.parse(fs.readFileSync(statePath, 'utf8')).controllers;
    assert.equal(saved.sockets.items[0].state, false, 'Hardware OFF must replace the saved ON');
    assert.equal(saved.lights.items[0].state, true, 'Hardware ON must reach the light owner');
    assert.equal((await reboot(false)).lights.items[0].actual, false);
    pulse();
    const returned = await reboot(true);
    assert.equal(returned.leaks.items[0].latched, false);
    assert.equal(returned.leaks.items[0].valveOpen, false);
    assert.equal(returned.security.armed, false);
    assert.equal(returned.sockets.items[0].actual, false);
    assert.equal(returned.lights.items[0].actual, true);
    mock.setHardwareFaults({ relays: 'Нет обратной связи' });
    const failed = await context.request.post(url + '/hardware/relay', {
      data: { id: 'rly-0/3', value: true },
    });
    assert.equal(failed.status(), 503);
    mock.setHardwareFaults({ relays: '' });
    assert.equal((await reboot(true)).sockets.items[0].actual, false);
    await post('/controllers/lights/state', { ...lightOn, value: false });
    assert.equal((await reboot(false)).leaks.items[0].latched, true);

    // This relay belongs to a light on the card and is unassigned in internal storage.
    await post('/controllers/lights', changedBinding);
    mock.setHardwareFaults({ relayDelayMs: 500 });
    const freeRelay = { id: 'rly-0/4', value: true };
    const delayedOn = () =>
      delayed('/hardware/relay', freeRelay, () => mock.hardware.relayRequests);
    const lostFeedback = await delayedOn();
    mock.setHardwareFaults({ relays: 'Нет обратной связи' });
    const refusal = await lostFeedback.response;
    mock.setHardwareFaults({ relays: '' });
    assert.equal(refusal.status(), 503, 'A free relay cannot confirm ON without feedback');
    assert.equal((await refusal.json()).error, 'Нет обратной связи');
    assert.equal(mock.hardware.snapshot().relays[3].value, false, 'No deferred ON after recovery');

    const raw = await delayedOn();
    const queuedLight = mock.lights.state({ ...lightOn, baseRevision: 3 });
    const remounted = await reboot(true);
    assert.equal((await raw.response).status(), 409);
    assert.equal((await queuedLight).status, 409);
    assert.equal(remounted.lights.items[0].relayId, 'rly-0/4');
    assert.equal(remounted.lights.items[0].actual, false);
    mock.setHardwareFaults({ relayDelayMs: 0 });
    assert.equal((await reboot(false)).lights.items[0].actual, false, 'No stale ON saved to NVS');
    assert.equal((await mock.lights.state(lightOn)).status, 409, 'Old relay binding');
    await post('/controllers/lights/state', { ...lightOn, baseRevision: 3 });
    assert.equal((await reboot(false)).lights.items[0].actual, true, 'New commands still persist');

    // A failed OFF must not publish the new owner or release a live output.
    const rejectTransfer = async (id: string, data: object) => {
      const before = fs.readFileSync(statePath, 'utf8');
      mock.setHardwareFaults({ relayWrite: 'OFF failed' });
      const path = id === 'restore' ? '/config/restore' : '/controllers/' + id;
      const result = await context.request.post(url + path, { data });
      mock.setHardwareFaults({ relayWrite: '' });
      assert.equal(result.status(), 503, `${id} must reject unconfirmed OFF`);
      assert.equal(fs.readFileSync(statePath, 'utf8'), before);
      mock.controllers.tick();
    };
    const moved = {
      ...changedBinding,
      baseRevision: 3,
      items: [{ ...changedBinding.items[0], relayId: 'rly-0/4' }],
    };
    const remove = { baseRevision: 2, enabled: false, items: [] };
    await post('/hardware/relay', { id: 'rly-0/3', value: true });
    await rejectTransfer('lights', moved);
    await rejectTransfer('sockets', remove);
    const unchanged = await reboot(false);
    assert.equal(unchanged.lights.items[0].relayId, 'rly-0/6');
    assert.equal(unchanged.lights.items[0].actual, true);
    assert.equal(unchanged.sockets.items[0].actual, true);
    await post('/controllers/lights', moved);
    await post('/controllers/sockets', remove);
    const relay = (n: number) => mock.hardware.snapshot().relays[n - 1].value;
    for (const n of [3, 4, 6]) assert.equal(relay(n), false);

    // A manually energised destination must also be switched off before claiming it.
    await post('/hardware/relay', { id: 'rly-0/6', value: true });
    const claim = { ...changedBinding, baseRevision: 4 };
    await rejectTransfer('lights', claim);
    assert.equal(mock.lights.snapshot().items[0].relayId, 'rly-0/4');
    await post('/controllers/lights', claim);
    assert.equal(relay(6), false);

    const startHeat = async () => {
      mock.setMeteoTemperature('room', 20);
      await post('/controllers/thermostats/enabled', { id: 'heat', value: true });
      mock.controllers.advanceThermostatTime(61000);
      assert.equal(relay(5), true);
    };
    await startHeat();
    await rejectTransfer('restore', {
      baseRevision: mock.config.revision,
      document: await portable.json(),
    });
    assert.equal(mock.restorePending, false);
    await startHeat();
    await rejectTransfer('thermostats', remove);
    assert.equal(mock.thermostats.snapshot().items[0].relayId, 'rly-0/5');
    await startHeat();
    await rejectTransfer('thermostats/enabled', { id: 'heat', value: false });
    assert.equal(mock.thermostats.snapshot().items[0].enabled, true);
    await post('/controllers/thermostats', remove);
    assert.equal(relay(5), false);

    const tank = {
      id: 'tank',
      name: 'Бак',
      levelInputs: ['in-0/3'],
      fillLevel: 1,
      pumpRelayId: 'rly-0/4',
      valveRelayId: 'rly-0/5',
    };
    await post('/controllers/tanks', { baseRevision: 1, enabled: true, items: [tank] });
    const fill = async () => {
      await post('/controllers/tanks/enabled', { id: 'tank', value: true });
      const filling = Date.now() + 2000;
      while (!relay(5)) {
        assert.ok(Date.now() < filling, 'The empty tank must start filling');
        await new Promise((resolve) => setTimeout(resolve, 20));
        mock.controllers.tick();
      }
    };
    await fill();
    await rejectTransfer('tanks/enabled', { id: 'tank', value: false });
    assert.equal(mock.controllers.snapshot().tanks.items[0].enabled, true);
    await fill();
    await rejectTransfer('tanks', remove);
    assert.equal(mock.controllers.snapshot().tanks.items[0].valveRelayId, 'rly-0/5');
    await post('/controllers/tanks', remove);
    assert.equal(relay(5), false);

    settle();
    await post('/controllers/security/armed', { value: true });
    await mock.controllers.simulateSecurityZone({ id: 'door', active: true });
    settle();
    assert.equal(relay(2), true);
    const disable = {
      ...remove,
      sirenRelayId: '',
      readerPortId: '',
      entryDelaySeconds: 0,
      exitDelaySeconds: 0,
      keys: [],
    };
    await rejectTransfer('security', disable);
    assert.equal(mock.security.snapshot().triggered, true);
    await rejectTransfer('security/armed', { value: false });
    assert.equal(mock.security.snapshot().armed, true);
    await post('/controllers/security', disable);
    assert.equal(relay(2), false);
  } finally {
    await context.close();
    mock.server.closeAllConnections();
    await new Promise((resolve) => mock.server.close(resolve));
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

/** @brief Verify boot source selection after saving to internal storage or removable media. */
async function checkStartupConfig({
  browser,
  createMock,
}: {
  browser: Browser;
  createMock: import('../../simulator/service.cts').CreateMock;
}) {
  await checkStartupFileFailure(browser, createMock, false);
  await checkStartupFileFailure(browser, createMock, true);
  await checkStartupStates(browser, createMock);
  const mock = createMock({ interactive: true, boardId: waveshareLcd4BoardId });
  await new Promise<void>((resolve) => mock.server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${(mock.server.address() as import('node:net').AddressInfo).port}`;
  const context = await browser.newContext();
  const page = await context.newPage();
  const settings = page.locator('#system-form');
  const storage = page.locator('#config-storage-target');
  const getStorage = async () => (await context.request.get(`${url}/api/v1/config-storage`)).json();
  const waitStatus = (id: string, value: unknown) =>
    page
      .locator(`#config-storage-${id}`)
      .filter({ hasText: new RegExp(`^${value}$`) })
      .waitFor();
  const login = async () => {
    await page.goto(url);
    await page.locator('#login-form button[type="submit"]').click();
    await page.locator('#tab-system').click();
    await page.locator('#config-storage-panel').waitFor();
  };
  const saveName = async (name: string) => {
    const saved = page.waitForResponse(
      (response) =>
        response.url().endsWith('/api/v1/config') && response.request().method() === 'POST',
    );
    await settings.locator('#device-name').fill(name);
    await settings.getByRole('button', { name: 'Сохранить настройки' }).click();
    return saved;
  };
  const saveMeteo = async (name: string) =>
    context.request.post(`${url}/api/v1/controllers/meteo`, {
      data: {
        baseRevision: mock.meteo.snapshot().revision,
        enabled: false,
        items: [
          {
            id: 'room',
            name,
            portId: 'rs485',
            sensorType: 'modbus_rtu',
            address: '',
            modbus: {
              address: 1,
              channel: 1,
              function: 4,
              temperatureRegister: 0,
              temperatureScale: 0.1,
              humidityRegister: null,
              humidityScale: 0.1,
            },
          },
        ],
      },
    });
  const selectStorage = async (target: string) => {
    const saved = page.waitForResponse(
      (response) =>
        response.url().endsWith('/api/v1/config-storage') && response.request().method() === 'POST',
    );
    await storage.selectOption(target);
    assert.equal((await saved).status(), 200);
  };
  const reboot = async () => {
    assert.equal((await context.request.post(`${url}/api/v1/reboot`, { data: {} })).status(), 200);
    const deadline = Date.now() + 5000;
    for (let response; ; await new Promise((resolve) => setTimeout(resolve, 50))) {
      response = await context.request.get(`${url}/api/v1/config-storage`);
      if (response.status() === 401) break;
      assert.ok(Date.now() < deadline, 'Reboot must revoke the current browser session');
    }
    await login();
  };

  try {
    assert.equal((await context.request.get(`${url}/api/v1/config-storage`)).status(), 401);
    await login();
    assert.deepEqual(await getStorage(), {
      target: 'auto',
      effectiveTarget: 'nvs',
      source: 'nvs',
      sdAvailable: false,
    });
    await waitStatus('source', 'NVS');
    await waitStatus('effective', 'NVS');
    assert.equal((await saveName('Настройки во Flash')).status(), 200);
    assert.equal(
      (
        await context.request.post(`${url}/api/v1/config-storage`, { data: { target: 'sd' } })
      ).status(),
      409,
    );

    mock.setMicroSd({ present: true });
    await waitStatus('effective', 'microSD');
    await waitStatus('source', 'NVS');
    await reboot();
    await waitStatus('source', 'NVS');
    assert.equal(mock.config.device.name, 'Настройки во Flash');
    const savedSnapshot = page.waitForResponse(
      (response) =>
        response.url().endsWith('/api/v1/config-storage') && response.request().method() === 'POST',
    );
    const unchangedRevision = mock.config.revision;
    await page.locator('#config-storage-save').click();
    assert.equal((await savedSnapshot).status(), 200);
    assert.equal(mock.config.revision, unchangedRevision);
    assert.equal(mock.startupConfig.config.device.name, 'Настройки во Flash');
    await page.locator('#config-storage-note').waitFor();
    assert.equal((await saveName('Настройки на карте')).status(), 200);
    assert.equal((await saveMeteo('Датчик microSD')).status(), 200);
    assert.equal(mock.startupConfig.format, 'fcplcn-startup');
    assert.equal(mock.startupConfig.config.device.name, 'Настройки на карте');
    assert.equal(mock.startupConfig.controllers.meteo.items[0].name, 'Датчик microSD');
    assert.equal(Object.hasOwn(mock.startupConfig, 'boardId'), false);
    assert.equal(Object.hasOwn(mock.startupConfig.config, 'hardware'), false);

    await selectStorage('sd');
    mock.setMicroSd({ present: false });
    await waitStatus('effective', 'microSD недоступна');
    const revision = mock.config.revision;
    assert.equal((await saveName('Запись без карты')).status(), 503);
    assert.equal(mock.config.revision, revision);
    assert.equal(mock.config.device.name, 'Настройки на карте');

    mock.setMicroSd({ present: true });
    await selectStorage('nvs');
    await waitStatus('effective', 'NVS');
    assert.equal((await saveName('Новый конфиг во Flash')).status(), 200);
    assert.equal((await saveMeteo('Датчик NVS')).status(), 200);
    assert.equal(mock.startupConfig.config.device.name, 'Настройки на карте');
    await reboot();
    await waitStatus('source', 'microSD');
    assert.equal(mock.config.device.name, 'Настройки на карте');
    assert.equal(mock.meteo.snapshot().items[0].name, 'Датчик microSD');
    assert.equal(mock.activeBoardId, waveshareLcd4BoardId);
    assert.equal((await getStorage()).target, 'auto');

    mock.setMicroSd({ present: false });
    await waitStatus('effective', 'NVS');
    await waitStatus('source', 'microSD');
    await reboot();
    await waitStatus('source', 'NVS');
    assert.equal(mock.config.device.name, 'Новый конфиг во Flash');
    assert.equal(mock.meteo.snapshot().items[0].name, 'Датчик NVS');
    assert.equal(mock.activeBoardId, waveshareLcd4BoardId);
    console.log('FCPLCn startup config checks passed: save destination and SD-first reboot.');
  } finally {
    await context.close();
    mock.server.closeAllConnections();
    await new Promise((resolve) => mock.server.close(resolve));
  }
}

module.exports = { checkStartupConfig };
