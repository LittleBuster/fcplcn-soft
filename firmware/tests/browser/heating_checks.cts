/** @file Exercise heating configuration and live relay feedback in the PLC simulator. */
'use strict';
import type { Browser, Page } from 'playwright-core';
import type { SimRecord as Fixture } from '../../simulator/model.ts';

const assert: typeof import('node:assert/strict') = require('node:assert/strict');
const fs: typeof import('node:fs') = require('node:fs');
const os: typeof import('node:os') = require('node:os');
const path: typeof import('node:path') = require('node:path');
const { demoRoms } = require('../../simulator/meteo_mock.cts');

/** @brief Exercise zone bindings, interlocks and backward-compatible heating backups. */
async function checkHeating({
  browser,
  createMock,
  artifacts,
}: {
  browser: Browser;
  createMock: import('../../simulator/service.cts').CreateMock;
  artifacts: string;
}) {
  const stateDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'fcplcn-heating-'));
  const statePath = path.join(stateDirectory, 'controllers.json');
  const mock = createMock({ interactive: true, statePath });
  const emptyHeating = mock.controllers.modules.heating.exportSettings();
  await new Promise<void>((resolve) => mock.server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(mock.server.address() as import('node:net').AddressInfo).port}`;
  const controller = '/api/v1/controllers/';
  const context = await browser.newContext({ viewport: { width: 1200, height: 900 } });
  const page = await context.newPage();
  page.setDefaultTimeout(10000);
  const errors: (string | Error)[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  const post = async (route: string, data?: unknown, status = 200) => {
    const response = await context.request.post(base + route, { data });
    assert.equal(response.status(), status, await response.text());
    return response.json();
  };
  const get = async (route: string) => {
    const response = await context.request.get(base + route);
    assert.equal(response.status(), 200, await response.text());
    return response.json();
  };
  const command = async (id: string) => {
    const pending = page.waitForResponse(
      (response) =>
        response.url() === `${base}${controller}heating` && response.request().method() === 'POST',
    );
    await page.locator(id).click();
    const response = await pending;
    assert.equal(response.status(), 200, await response.text());
    return response.json();
  };
  const login = async () => {
    await page.locator('#login-form button').click();
    await page.locator('#app-view').waitFor();
  };
  const showHeating = async () => {
    if (!(await page.locator('#heating-view').isVisible())) {
      await page.locator('#tab-controllers').click();
      await page.locator('#heating-open').click();
    }
    await page.locator('#heating-valve-delay:enabled').waitFor();
  };
  const expectOutput = (output: string, state: string) =>
    page.locator(`#heating-${output}-visual [data-state="${state}"]`).waitFor();
  const floor = page.locator('#heating-floor-thermostat-1');
  const air = page.locator('#heating-air-thermostat-1');
  const boilerRelay = page.locator('#heating-boiler-relay');
  const pumpRelay = page.locator('#heating-pump-relay');
  const restartRelay = page.locator('#heating-restart-relay');
  const supply = page.locator('#heating-supply-meteo');
  const returnProbe = page.locator('#heating-return-meteo');
  const supplyReading = page.locator('#heating-boiler-visual [data-heating-temperature="supply"]');
  const returnReading = page.locator('#heating-boiler-visual [data-heating-temperature="return"]');
  const contactor = 'rly-0/6';
  const delay = page.locator('#heating-valve-delay');

  try {
    await page.goto(base);
    await login();
    const sources: Fixture[] = ['floor', 'air'].map((id, index) => ({
      id,
      name: ['Пол спальни', 'Воздух гостиной'][index],
      portId: `sens-0/${index + 1}`,
      sensorType: 'dht22',
      address: '',
    }));
    const modbus = {
      address: 1,
      channel: 1,
      function: 4,
      temperatureRegister: 0,
      temperatureScale: 0.1,
      humidityRegister: null,
      humidityScale: 0.1,
    };
    sources.push(
      {
        id: 'supply',
        name: 'Подача котла',
        portId: 'sens-0/3',
        sensorType: 'onewire',
        address: demoRoms('sens-0/3')[0],
      },
      {
        id: 'return',
        name: 'Обратка котла',
        portId: 'rs485',
        sensorType: 'modbus_rtu',
        address: '',
        modbus: { ...modbus, sensorModel: 'ntc10k' },
      },
      {
        id: 'generic',
        name: 'Датчик Modbus',
        portId: 'rs485',
        sensorType: 'modbus_rtu',
        address: '',
        modbus: { ...modbus, channel: 2, temperatureRegister: 2 },
      },
    );
    await post(`${controller}meteo`, { baseRevision: 1, enabled: true, items: sources });
    const valves = ['floor', 'air', 'cool'].map((id, index) => ({
      id,
      name: ['Пол спальни', 'Радиатор гостиной', 'Охлаждение'][index],
      meteoId: id === 'floor' ? 'floor' : 'air',
      relayId: `rly-0/${index + 3}`,
      inputId: '',
      mode: id === 'cool' ? 'cooling' : 'heating',
      setpointC: 22,
      hysteresisC: 1,
    }));
    await post(`${controller}thermostats`, { baseRevision: 1, enabled: true, items: valves });
    await showHeating();
    for (const select of [supply, returnProbe]) {
      assert.equal(await select.locator('option[value="floor"], option[value="air"]').count(), 0);
      assert.equal(await select.locator('option[value="generic"]').count(), 0);
      assert.equal(await select.locator('option[value="supply"]').isDisabled(), false);
      assert.equal(await select.locator('option[value="return"]').isDisabled(), false);
    }
    assert.equal(await delay.inputValue(), '180');
    await expectOutput('boiler', 'unknown');
    await expectOutput('pump', 'unknown');
    await boilerRelay.selectOption('rly-0/1');
    assert(await pumpRelay.locator('option[value="rly-0/1"]').isDisabled());
    assert(await pumpRelay.locator('option[value="rly-0/3"]').isDisabled());
    await pumpRelay.selectOption('rly-0/2');
    await page.locator('#heating-floor-add').click();
    await floor.selectOption('floor');
    await page.locator('#heating-air-add').click();
    assert(await air.locator('option[value="floor"]').isDisabled());
    assert.equal(await air.locator('option[value="cool"]').count(), 0);
    await air.selectOption('air');
    await delay.fill('1');
    const settings = await command('#heating-save');
    assert.deepEqual(settings.floorThermostatIds, ['floor']);
    assert.deepEqual(settings.airThermostatIds, ['air']);
    assert.equal(settings.valveOpenDelaySeconds, 1);
    await expectOutput('boiler', 'off');
    await expectOutput('pump', 'off');
    const legacyBackup = await get('/api/v1/config/backup');
    assert.equal(legacyBackup.version, 17);
    for (const field of ['supplyMeteoId', 'returnMeteoId', 'restartRelayId'])
      assert.equal(Object.hasOwn(legacyBackup.controllers.heating, field), false);

    mock.setMeteoTemperature('supply', 43.2);
    mock.setMeteoTemperature('return', 37.8);
    await post('/api/v1/hardware/relay', { id: contactor, value: true });
    const contactorValue = () =>
      mock.hardware.snapshot().relays.find(({ id }: Fixture) => id === contactor).value;
    assert.equal(contactorValue(), true);
    await supply.selectOption('supply');
    await returnProbe.selectOption('return');
    assert(await restartRelay.locator('option[value="rly-0/1"]').isDisabled());
    assert(await restartRelay.locator('option[value="rly-0/3"]').isDisabled());
    await restartRelay.selectOption(contactor);
    const bindings = await command('#heating-save');
    assert.equal(bindings.enabled, false);
    assert.equal(bindings.supplyTemperatureC, 43.2);
    assert.equal(bindings.returnTemperatureC, 37.8);
    await supplyReading.getByText(/^43[,.]2 °C$/).waitFor();
    await returnReading.getByText(/^37[,.]8 °C$/).waitFor();
    assert.equal(contactorValue(), false);
    await post('/api/v1/hardware/relay', { id: contactor, value: true }, 409);
    await post(
      `${controller}heating`,
      {
        ...legacyBackup.controllers.heating,
        baseRevision: bindings.revision,
        restartRelayId: 'rly-0/1',
      },
      400,
    );
    await post(
      `${controller}heating`,
      {
        ...legacyBackup.controllers.heating,
        baseRevision: bindings.revision,
        restartRelayId: 'rly-0/3',
      },
      409,
    );
    await post(
      `${controller}heating`,
      {
        ...legacyBackup.controllers.heating,
        baseRevision: bindings.revision,
        supplyMeteoId: 'fcplcn-remote/probe',
      },
      400,
    );
    for (const supplyMeteoId of ['missing', 'floor', 'generic']) {
      await post(
        `${controller}heating`,
        {
          ...legacyBackup.controllers.heating,
          baseRevision: bindings.revision,
          supplyMeteoId,
        },
        409,
      );
    }
    const preserved = await post(`${controller}heating`, {
      ...legacyBackup.controllers.heating,
      baseRevision: bindings.revision,
    });
    assert.equal(preserved.supplyMeteoId, 'supply');
    assert.equal(preserved.returnMeteoId, 'return');
    assert.equal(preserved.restartRelayId, contactor);
    mock.setMeteoTemperature('return', 37.8, { ageMs: 15001 });
    assert.equal((await get(`${controller}heating`)).returnTemperatureC, null);
    await returnReading.getByText('—').waitFor();
    mock.setMeteoTemperature('return', 37.8, { ageMs: 15000 });
    assert.equal((await get(`${controller}heating`)).returnTemperatureC, 37.8);
    mock.setMeteoTemperature('return', 37.8);
    await command('#heating-enabled');

    for (const id of ['floor', 'air']) {
      mock.setMeteoTemperature(id, 18);
      await post(`${controller}thermostats/enabled`, { id, value: true });
    }
    mock.controllers.advanceThermostatTime(60001);
    await expectOutput('boiler', 'on');
    await expectOutput('pump', 'on');
    assert.equal(contactorValue(), false);
    // Losing the journal must withdraw the existing heat request and all valve timing.
    mock.setHardwareFaults({ fram: 'missing' });
    mock.controllers.tick();
    const blocked = await get(`${controller}heating`);
    assert.equal(blocked.boilerActual, false);
    assert.equal(blocked.pumpActual, false);
    assert.match(blocked.error, /отопления временно заблокирована/);
    await expectOutput('boiler', 'off');
    await expectOutput('pump', 'off');
    mock.setHardwareFaults({ fram: 'corrupt' });
    mock.controllers.advanceHeatingTime(2000);
    assert.equal((await get(`${controller}heating`)).boilerActual, false);
    mock.setHardwareFaults({ fram: '' });
    mock.controllers.tick();
    const recovered = await get(`${controller}heating`);
    assert.equal(recovered.error, null);
    assert.equal(recovered.boilerActual, false);
    assert.equal(recovered.pumpActual, false);
    assert.equal(recovered.pumpDelayState, 'waiting-on');
    mock.controllers.advanceHeatingTime(1001);
    await expectOutput('boiler', 'on');
    await expectOutput('pump', 'on');
    const nativeSvg = page.locator(
      '#thermostats-items [data-thermostat-id="floor"] .thermostat-visual .controller-visual-icon use',
    );
    const icon = await nativeSvg.getAttribute('href');
    assert.equal(icon, '#visual-heating');
    for (const [group, name] of [
      ['floor', 'Пол спальни'],
      ['air', 'Радиатор гостиной'],
    ] as const) {
      const card = page.locator(`#heating-${group}-items > article`);
      const visual = card.locator('.controller-visual');
      assert.equal(await visual.locator('.controller-visual-icon use').getAttribute('href'), icon);
      assert.equal(await visual.getAttribute('data-tone'), 'heating');
      const readings = visual.locator('.meteo-readings .meteo-reading');
      assert.equal(await readings.count(), 2);
      await readings.getByText(/^18(?:[,.]0)? °C$/).waitFor();
      await readings.getByText(/^22(?:[,.]0)? °C$/).waitFor();
      assert.equal(
        await card.locator('input, select, textarea').count(),
        group === 'floor' ? 2 : 1,
      );
      assert.equal(
        await card.locator(`#heating-${group}-thermostat-1 option:checked`).textContent(),
        name,
      );
    }
    await page
      .locator('#heating-view')
      .screenshot({ path: path.join(artifacts, 'heating-active.png') });
    await delay.fill('45');
    mock.setMeteoTemperature('floor', 24);
    mock.controllers.advanceThermostatTime(60001);
    await expectOutput('pump', 'off');
    await expectOutput('boiler', 'on');
    assert.equal(await delay.inputValue(), '45');
    await page.getByRole('button', { name: 'Удалить термостат «Пол спальни»' }).click();
    assert.equal(await floor.count(), 0);
    assert.equal(await air.inputValue(), 'air');

    const backup = await get('/api/v1/config/backup');
    assert.equal(backup.version, 18);
    assert.deepEqual(backup.controllers.heating.floorThermostatIds, ['floor']);
    assert.equal(backup.controllers.heating.supplyMeteoId, 'supply');
    assert.equal(backup.controllers.heating.returnMeteoId, 'return');
    assert.equal(backup.controllers.heating.restartRelayId, contactor);
    await page.locator('#tab-system').click();
    await page.locator('#config-backup-file').setInputFiles({
      name: 'heating.json',
      mimeType: 'application/json',
      buffer: Buffer.from(JSON.stringify(backup)),
    });
    await page
      .locator('#config-backup-heating')
      .filter({ hasText: /Тёплый пол · 1/ })
      .waitFor();
    await post('/api/v1/reboot', {});
    await page.locator('#login-view').waitFor();
    await login();
    await showHeating();
    await floor.waitFor();
    assert.equal(await delay.inputValue(), '1');
    assert.equal(await floor.inputValue(), 'floor');
    assert.equal(await air.inputValue(), 'air');
    assert.equal(await supply.inputValue(), 'supply');
    assert.equal(await returnProbe.inputValue(), 'return');
    assert.equal(await restartRelay.inputValue(), contactor);
    await page.getByRole('button', { name: 'Удалить термостат «Пол спальни»' }).click();
    await pumpRelay.selectOption('');
    const radiatorOnly = await command('#heating-save');
    assert.equal(radiatorOnly.enabled, true);
    assert.equal(radiatorOnly.pumpRelayId, '');
    assert.deepEqual(radiatorOnly.floorThermostatIds, []);
    await page.setViewportSize({ width: 390, height: 844 });
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
    const config = await get('/api/v1/config');
    await post('/api/v1/config/restore', { baseRevision: config.revision, document: legacyBackup });
    await page.locator('#login-view').waitFor();
    await login();
    let restored = await get(`${controller}heating`);
    assert.equal(restored.supplyMeteoId, '');
    assert.equal(restored.returnMeteoId, '');
    assert.equal(restored.restartRelayId, '');
    const restoredConfig = await get('/api/v1/config');
    const olderBackup = structuredClone(backup);
    olderBackup.controllers.heating.supplyMeteoId = 'floor';
    await post('/api/v1/config/restore', {
      baseRevision: restoredConfig.revision,
      document: olderBackup,
    });
    await page.locator('#login-view').waitFor();
    await login();
    mock.setMeteoTemperature('floor', 42.3);
    const restoredMeteo = await get(`${controller}meteo`);
    assert.equal(restoredMeteo.items.find(({ id }: Fixture) => id === 'floor').temperatureC, 42.3);
    restored = await get(`${controller}heating`);
    assert.equal(restored.supplyMeteoId, 'floor');
    assert.equal(restored.supplyTemperatureC, null);
    assert.equal(restored.returnMeteoId, 'return');
    assert.equal(restored.restartRelayId, contactor);
    assert.equal(contactorValue(), false);
    await post('/api/v1/hardware/relay', { id: contactor, value: true }, 409);
    await showHeating();
    assert.equal(await supply.inputValue(), 'floor');
    assert.equal(await supply.locator('option[value="floor"]').isDisabled(), true);
    await supplyReading.getByText('—').waitFor();
    await delay.fill('2');
    const retained = await command('#heating-save');
    assert.equal(retained.supplyMeteoId, 'floor');
    mock.setMeteoTemperature('supply', 43.2);
    await supply.selectOption('supply');
    const replaced = await command('#heating-save');
    assert.equal(replaced.supplyMeteoId, 'supply');
    assert.equal(replaced.supplyTemperatureC, 43.2);
    const cleared = await post(`${controller}heating`, {
      ...backup.controllers.heating,
      baseRevision: replaced.revision,
      supplyMeteoId: '',
      returnMeteoId: '',
      restartRelayId: '',
    });
    assert.equal((await get('/api/v1/config/backup')).version, 17);
    await post(`${controller}heating`, {
      ...backup.controllers.heating,
      baseRevision: cleared.revision,
    });
    await page.reload();
    await page.locator('#heating-valve-delay:enabled').waitFor();
    const protectionBackup = await checkBoilerProtection({
      page,
      mock,
      createMock,
      statePath,
      getHeating: () => get(`${controller}heating`),
      getBackup: () => get('/api/v1/config/backup'),
      save: () => command('#heating-save'),
      expectOutput,
      contactorValue,
    });
    const currentConfig = await get('/api/v1/config');
    await post('/api/v1/config/restore', {
      baseRevision: currentConfig.revision,
      document: protectionBackup,
    });
    await page.locator('#login-view').waitFor();
    await login();
    const protectionRestored = await get(`${controller}heating`);
    assert.deepEqual(protectionRestored.boilerProtection, {
      ...protectionBackup.controllers.heating.boilerProtection,
      powerLineId: '',
    });
    assert.equal(protectionRestored.pumpSupplyMeteoId, 'supply');
    assert.equal(protectionRestored.pumpReturnMeteoId, 'return');
    const powerBackup = await checkPowerInterlock({
      page,
      mock,
      get,
      post,
      command,
      showHeating,
      contactorValue,
    });
    const configWithPower = await get('/api/v1/config');
    delete powerBackup.controllers.power;
    await post('/api/v1/config/restore', {
      baseRevision: configWithPower.revision,
      document: powerBackup,
    });
    await page.locator('#login-view').waitFor();
    await login();
    const withoutPower = await get(`${controller}heating`);
    assert.equal(withoutPower.boilerProtection.powerLineId, 'boiler-line');
    assert.equal(withoutPower.boilerProtectionState, 'power-unavailable');
    await showHeating();
    const dangling = page.locator('#heating-protection-power-line');
    assert.equal(await dangling.inputValue(), 'boiler-line');
    assert.equal(await dangling.locator('option[value="boiler-line"]').isDisabled(), true);
    await checkPumpDelays({ page, get, command, showHeating });
    const floorProbe = page.locator('#heating-floor-probe-1');
    await floorProbe.waitFor();
    assert.equal(await floorProbe.inputValue(), '');
    assert.equal(await floorProbe.locator('option[value="floor"]').count(), 0);
    await floorProbe.selectOption('return');
    const floorSaved = await command('#heating-save');
    const floorProbes = [{ thermostatId: 'floor', meteoId: 'return' }];
    assert.deepEqual(floorSaved.floorProbes, floorProbes);
    assert.equal(floorSaved.floorTemperatures[0].id, 'floor');
    const floorBackup = await get('/api/v1/config/backup');
    assert.equal(floorBackup.version, 23);
    assert.deepEqual(floorBackup.controllers.heating.floorProbes, floorProbes);
    await page.locator('#tab-system').click();
    await page.locator('#config-backup-file').setInputFiles({
      name: 'heating-floor-probes.json',
      mimeType: 'application/json',
      buffer: Buffer.from(JSON.stringify(floorBackup)),
    });
    await page.locator('#config-backup-preview').waitFor();
    await page.reload();
    await page.locator('#app-view').waitFor();
    await showHeating();
    await floorProbe.waitFor();
    assert.equal(await floorProbe.inputValue(), 'return');

    // Reset a fully configured module, including settings inherited when omitted from a POST.
    await page.locator('#heating-pump-on-delay').fill('37');
    await page.locator('#heating-pump-off-delay').fill('18');
    const configured = await command('#heating-save');
    assert.equal(configured.enabled, true);
    assert.equal(configured.pumpOnDelaySeconds, 37);
    assert.equal(configured.pumpOffDelaySeconds, 18);
    assert.equal(configured.boilerProtection.powerLineId, 'boiler-line');
    assert.deepEqual(configured.floorProbes, floorProbes);
    const relays = ['rly-0/1', 'rly-0/2', contactor];
    const owner = (id: string) =>
      mock.controllers.resources().find((port: Fixture) => port.id === id).ownerController;
    for (const id of relays) assert.equal(owner(id), 'heating');
    page.once('dialog', (dialog) => dialog.accept());
    const [confirmation] = await Promise.all([
      page.waitForEvent('dialog'),
      command('#heating-enabled'),
    ]);
    assert.equal(confirmation.type(), 'confirm');
    await page.locator('#heating-enabled[aria-pressed="false"]').waitFor();
    assert.deepEqual(mock.controllers.modules.heating.exportSettings(), emptyHeating);
    const outputs = mock.hardware.snapshot().relays;
    for (const id of relays) {
      assert.equal(owner(id), null);
      assert.equal(outputs.find((relay: Fixture) => relay.id === id)?.value, false);
    }
    assert.equal(owner('rly-0/3'), 'thermostats');
    for (const field of [boilerRelay, pumpRelay, restartRelay, supply, returnProbe])
      assert.equal(await field.inputValue(), '');
    assert.equal(await floorProbe.count(), 0);
    assert.deepEqual(errors, []);
    console.log(
      'FCPLCn heating UI checks passed: probes, restart, power interlock, pump delays, floor sensors, v17–v23 backups and confirmed module reset.',
    );
  } finally {
    await context.close();
    mock.server.closeAllConnections();
    await new Promise((resolve) => mock.server.close(resolve));
    fs.rmSync(stateDirectory, { recursive: true, force: true });
  }
}

/** @brief Verify the floor pump deadlines independently of boiler demand. */
async function checkPumpDelays({
  page,
  get,
  command,
  showHeating,
}: {
  page: Page;
  get: (route: string) => Promise<Fixture>;
  command: (id: string) => Promise<Fixture>;
  showHeating: () => Promise<void>;
}) {
  const delay = page.locator('#heating-valve-delay');
  const pumpOn = page.locator('#heating-pump-on-delay');
  const pumpOff = page.locator('#heating-pump-off-delay');
  const backupPath = '/api/v1/config/backup';
  await pumpOn.waitFor();
  assert.equal(await pumpOn.inputValue(), '');
  assert.equal(await pumpOn.getAttribute('placeholder'), await delay.inputValue());
  assert.equal(await pumpOff.inputValue(), '0');
  await pumpOn.fill('37');
  await pumpOff.fill('18');
  const saved = await command('#heating-save');
  assert.equal(saved.pumpOnDelaySeconds, 37);
  assert.equal(saved.pumpOffDelaySeconds, 18);

  const backup = await get(backupPath);
  assert.equal(backup.version, 22);
  assert.equal(backup.controllers.heating.pumpOnDelaySeconds, 37);
  assert.equal(backup.controllers.heating.pumpOffDelaySeconds, 18);
  await page.locator('#tab-system').click();
  await page.locator('#config-backup-file').setInputFiles({
    name: 'heating-pump-delays.json',
    mimeType: 'application/json',
    buffer: Buffer.from(JSON.stringify(backup)),
  });
  await page.locator('#config-backup-preview').waitFor();

  await page.reload();
  await page.locator('#app-view').waitFor();
  await showHeating();
  await pumpOn.waitFor();
  assert.equal(await pumpOn.inputValue(), '37');
  assert.equal(await pumpOff.inputValue(), '18');
  await pumpOn.fill('');
  await pumpOff.fill('0');
  const defaults = await command('#heating-save');
  assert.equal(defaults.pumpOnDelaySeconds, null);
  assert.equal(defaults.pumpOffDelaySeconds, 0);
  assert.equal((await get(backupPath)).version, 21);

  const heatingFields = ['pumpOnDelaySeconds', 'pumpOffDelaySeconds', 'pumpDelayState'];
  const legacyEndpoint = /\/api\/v1\/controllers(?:\/heating)?$/;
  await page.route(legacyEndpoint, async (route) => {
    const response = await route.fetch();
    const json = await response.json();
    const heating = json.heating ?? json;
    for (const field of heatingFields) delete heating[field];
    await route.fulfill({ response, json });
  });
  await page.reload();
  await page.locator('#heating-valve-delay:enabled').waitFor();
  assert.equal(await pumpOn.isVisible(), false);
  assert.equal(await pumpOff.isVisible(), false);
  await delay.fill('43');
  const request = page.waitForRequest(
    (request) =>
      request.url().endsWith('/api/v1/controllers/heating') && request.method() === 'POST',
  );
  await command('#heating-save');
  const payload = (await request).postDataJSON();
  assert.equal(payload.valveOpenDelaySeconds, 43);
  for (const field of heatingFields) assert.equal(Object.hasOwn(payload, field), false);
  await page.unroute(legacyEndpoint);
}

/** @brief Check the guard alarm and restart sequence across a simulated reboot. */
async function checkBoilerProtection({
  page,
  mock,
  createMock,
  statePath,
  getHeating,
  getBackup,
  save,
  expectOutput,
  contactorValue,
}: {
  page: Page;
  mock: Fixture;
  createMock: import('../../simulator/service.cts').CreateMock;
  statePath: string;
  getHeating: () => Promise<Fixture>;
  getBackup: () => Promise<Fixture>;
  save: () => Promise<Fixture>;
  expectOutput: (output: string, state: string) => Promise<void>;
  contactorValue: () => boolean;
}) {
  const pumpSupply = page.locator('#heating-pump-supply-meteo');
  const pumpReturn = page.locator('#heating-pump-return-meteo');
  const target = page.locator('#heating-protection-target');
  const restart = page.locator('#heating-protection-restart');
  const notify = page.locator('#heating-protection-notify');
  const status = (state: string) =>
    page.locator(`#heating-protection-status[data-state="${state}"]`).waitFor();

  mock.setMeteoTemperature('floor', 24);
  mock.setMeteoTemperature('air', 24);
  mock.setMeteoTemperature('supply', 43.2);
  mock.setMeteoTemperature('return', 37.8);
  mock.controllers.advanceThermostatTime(60001);
  assert.equal(
    await pumpSupply.locator('option[value="floor"], option[value="generic"]').count(),
    0,
  );
  await pumpSupply.selectOption('supply');
  await pumpReturn.selectOption('return');
  const pump = await save();
  assert.equal(pump.pumpSupplyTemperatureC, 43.2);
  assert.equal(pump.pumpReturnTemperatureC, 37.8);
  assert.equal(pump.boilerProtectionState, 'off');
  assert.equal(pump.boilerProtection.targetC, 0);
  await page
    .locator('#heating-pump-visual [data-heating-temperature="supply"]')
    .getByText(/^43[,.]2 °C$/)
    .waitFor();
  await page
    .locator('#heating-pump-visual [data-heating-temperature="return"]')
    .getByText(/^37[,.]8 °C$/)
    .waitFor();
  const pumpBackup = await getBackup();
  assert.equal(pumpBackup.version, 19);
  assert.equal(pumpBackup.controllers.heating.pumpSupplyMeteoId, 'supply');
  assert.equal(pumpBackup.controllers.heating.pumpReturnMeteoId, 'return');
  assert.equal(pumpBackup.controllers.heating.boilerProtection.targetC, 0);

  assert.equal(await target.inputValue(), '0');
  assert.equal(await restart.isChecked(), false);
  assert.equal(await notify.isChecked(), false);
  await target.fill('60');
  await page.locator('#heating-protection-delay').fill('10');
  assert.equal(await page.locator('#heating-protection-threshold').textContent(), '50 °C');
  assert.equal((await save()).boilerProtectionState, 'idle');
  mock.controllers.advanceHeatingTime(10001);
  assert.equal((await getHeating()).boilerProtectionAlarm, false);

  mock.setMeteoTemperature('supply', 43.2, { ageMs: 15001 });
  mock.setMeteoTemperature('floor', 18);
  mock.controllers.advanceThermostatTime(60001);
  mock.controllers.tick();
  mock.controllers.advanceHeatingTime(1001);
  await status('sensor-unavailable');
  mock.controllers.advanceHeatingTime(10001);
  assert.equal((await getHeating()).boilerProtectionAlarm, false);
  mock.setMeteoTemperature('supply', 50);
  mock.controllers.advanceHeatingTime(5000);
  mock.setMeteoTemperature('supply', 50, { ageMs: 15001 });
  mock.controllers.advanceHeatingTime(10001);
  assert.equal((await getHeating()).boilerProtectionAlarm, false);
  mock.setMeteoTemperature('supply', 50);
  await status('waiting');
  mock.controllers.advanceHeatingTime(10001);
  await status('alarm');
  assert.equal(contactorValue(), false);
  assert.equal((await getHeating()).boilerActual, true);
  mock.setMeteoTemperature('supply', 55);
  assert.equal((await getHeating()).boilerProtectionAlarm, true);
  mock.setMeteoTemperature('supply', 60);
  await status('normal');

  await restart.check();
  await notify.check();
  await page.locator('#heating-protection-restart-off').fill('20');
  const armed = await save();
  assert.equal(armed.boilerProtection.restart, true);
  assert.equal(armed.boilerProtection.notify, true);
  const guardedBackup = await getBackup();
  assert.equal(guardedBackup.version, 19);
  assert.deepEqual(
    { ...guardedBackup.controllers.heating.boilerProtection, powerLineId: '' },
    armed.boilerProtection,
  );
  mock.controllers.advanceHeatingTime(1001);
  mock.setMeteoTemperature('supply', 49);
  await status('waiting');
  mock.controllers.advanceHeatingTime(10001);
  await status('alarm');
  await page.locator('#heating-protection-restart-status[data-state="pulsing"]').waitFor();
  assert.equal(contactorValue(), true);
  assert.equal((await getHeating()).boilerActual, false);
  assert.equal((await getHeating()).boilerProtectionRestartOutcome, 'pulsing');
  // An existing bounded contactor pulse completes independently of the heat request.
  mock.setHardwareFaults({ fram: 'missing' });
  mock.controllers.tick();
  assert.equal(contactorValue(), true);
  assert.equal((await getHeating()).boilerActual, false);
  mock.setHardwareFaults({ fram: '' });

  const reopened = createMock({ statePath });
  try {
    const restored = reopened.controllers.modules.heating.snapshot();
    assert.equal(restored.boilerProtectionAlarm, true);
    assert.equal(restored.boilerProtectionRestartState, 'attempted');
    assert.equal(restored.boilerProtectionRestartOutcome, 'unconfirmed');
    assert.equal(restored.pumpSupplyMeteoId, 'supply');
    assert.equal(
      reopened.hardware.snapshot().relays.find(({ id }: Fixture) => id === armed.restartRelayId)
        .value,
      false,
    );
  } finally {
    reopened.controllers.close();
  }

  mock.controllers.advanceHeatingTime(20001);
  await page.locator('#heating-protection-restart-status[data-state="attempted"]').waitFor();
  await expectOutput('boiler', 'on');
  mock.controllers.advanceHeatingTime(10001);
  assert.equal(contactorValue(), false);
  assert.equal((await getHeating()).boilerProtectionRestartOutcome, 'relay-cycle-confirmed');
  mock.setMeteoTemperature('supply', 49, { ageMs: 15001 });
  assert.equal((await getHeating()).boilerProtectionAlarm, true);
  mock.setMeteoTemperature('supply', 60);
  await status('normal');
  assert.equal((await getHeating()).boilerProtectionRestartState, 'idle');
  assert.equal((await getHeating()).boilerProtectionRecovered, true);

  mock.setMeteoTemperature('supply', 49);
  mock.controllers.advanceHeatingTime(10001);
  assert.equal(contactorValue(), true);
  mock.setMeteoTemperature('supply', 49, { ageMs: 15001 });
  assert.equal(contactorValue(), false);
  assert.equal((await getHeating()).boilerProtectionAlarm, true);
  assert.equal((await getHeating()).boilerProtectionRestartOutcome, 'interrupted');
  await restart.uncheck();
  await target.fill('0');
  const disabled = await save();
  assert.equal(disabled.boilerProtectionState, 'off');
  assert.equal(disabled.boilerProtectionAlarm, false);
  return guardedBackup;
}

/** @brief Verify that missing power evidence inhibits automatic boiler recovery. */
async function checkPowerInterlock({
  page,
  mock,
  get,
  post,
  command,
  showHeating,
  contactorValue,
}: {
  page: Page;
  mock: Fixture;
  get: (route: string) => Promise<Fixture>;
  post: (route: string, data: unknown, status?: number) => Promise<Fixture>;
  command: (id: string) => Promise<Fixture>;
  showHeating: () => Promise<void>;
  contactorValue: () => boolean;
}) {
  const heating = '/api/v1/controllers/heating';
  const power = '/api/v1/controllers/power';
  const line = {
    id: 'boiler-line',
    name: 'Питание котла',
    phaseCount: 3,
    inputIds: ['in-0/10', 'in-0/11', 'in-0/12'],
    notify: false,
  };
  const choose = page.locator('#heating-protection-power-line');
  const status = (state: string) =>
    page.locator(`#heating-protection-status[data-state="${state}"]`).waitFor();
  const setPhase = (present: boolean) =>
    post('/__simulator/input', { id: 'in-0/11', pressed: present });
  await post(power, { baseRevision: (await get(power)).revision, enabled: true, items: [line] });
  mock.setMeteoTemperature('floor', 18);
  mock.setMeteoTemperature('supply', 60);
  mock.controllers.advanceThermostatTime(60001);
  mock.controllers.tick();
  await showHeating();
  await choose.selectOption(line.id);
  const saved = await command('#heating-save');
  assert.equal(saved.boilerProtection.powerLineId, line.id);
  const backup = await get('/api/v1/config/backup');
  assert.equal(backup.version, 21);
  assert.deepEqual(backup.controllers.power.items, [line]);
  const { powerLineId, ...legacyProtection } = saved.boilerProtection;
  const preserved = await post(heating, {
    ...backup.controllers.heating,
    baseRevision: saved.revision,
    boilerProtection: legacyProtection,
  });
  assert.equal(preserved.boilerProtection.powerLineId, line.id);

  mock.controllers.advanceHeatingTime(1001);
  mock.setMeteoTemperature('supply', 49);
  await setPhase(false);
  await status('power-off');
  mock.controllers.advanceHeatingTime(12001);
  assert.equal((await get(heating)).boilerProtectionAlarm, false);
  assert.equal(contactorValue(), false);

  await setPhase(true);
  await status('waiting');
  mock.controllers.advanceHeatingTime(5000);
  mock.setHardwareFaults({ inputs: 'Нет связи с входами' });
  mock.controllers.tick();
  await status('power-unavailable');
  mock.controllers.advanceHeatingTime(12001);
  assert.equal((await get(heating)).boilerProtectionAlarm, false);
  mock.setHardwareFaults({ inputs: '' });
  mock.controllers.tick();
  mock.controllers.advanceHeatingTime(5000);
  assert.equal((await get(heating)).boilerProtectionAlarm, false);
  await post(power, {
    baseRevision: (await get(power)).revision,
    enabled: true,
    items: [{ ...line, name: 'Питание котла · ввод' }],
  });
  mock.controllers.tick();
  mock.controllers.advanceHeatingTime(5000);
  assert.equal((await get(heating)).boilerProtectionAlarm, false);
  mock.controllers.advanceHeatingTime(6000);
  await status('alarm');
  assert.equal(contactorValue(), true);

  await setPhase(false);
  await status('power-off');
  assert.equal(contactorValue(), true, 'A monitored downstream outage does not end an active cut');
  mock.controllers.advanceHeatingTime(saved.boilerProtection.restartOffSeconds * 1000 + 1);
  assert.equal(contactorValue(), false);
  mock.setMeteoTemperature('supply', 60);
  assert.equal((await get(heating)).boilerProtectionAlarm, true);
  await setPhase(true);
  await status('normal');
  assert.equal((await get(heating)).boilerProtectionAlarm, false);
  return backup;
}

module.exports = { checkHeating };
