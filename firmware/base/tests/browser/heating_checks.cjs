/** @file Exercise heating configuration and live relay feedback in the PLC simulator. */
'use strict';

const assert = require('node:assert/strict');
const path = require('node:path');

async function checkHeating({ browser, createMock, artifacts }) {
  const mock = createMock({ interactive: true });
  await new Promise((resolve) => mock.server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${mock.server.address().port}`;
  const controller = '/api/v1/controllers/';
  const context = await browser.newContext({ viewport: { width: 1200, height: 900 } });
  const page = await context.newPage();
  page.setDefaultTimeout(10000);
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  const post = async (route, data) => {
    const response = await context.request.post(base + route, { data });
    assert.equal(response.status(), 200, await response.text());
    return response.json();
  };
  const command = async (id) => {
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
    await page.locator('#tab-controllers').click();
    await page.locator('#heating-open').click();
  };
  const expectOutput = (output, state) =>
    page.locator(`#heating-${output}-visual [data-state="${state}"]`).waitFor();
  const floor = page.locator('#heating-floor-thermostat-1');
  const air = page.locator('#heating-air-thermostat-1');
  const boilerRelay = page.locator('#heating-boiler-relay');
  const pumpRelay = page.locator('#heating-pump-relay');
  const delay = page.locator('#heating-valve-delay');

  try {
    await page.goto(base);
    await login();
    const sources = ['floor', 'air'].map((id, index) => ({
      id,
      name: id === 'floor' ? 'Пол спальни' : 'Воздух гостиной',
      portId: `sens-0/${index + 1}`,
      sensorType: 'dht22',
      address: '',
    }));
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
    await command('#heating-enabled');

    for (const id of ['floor', 'air']) {
      mock.setMeteoTemperature(id, 18);
      await post(`${controller}thermostats/enabled`, { id, value: true });
    }
    mock.controllers.advanceThermostatTime(60001);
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
    ]) {
      const card = page.locator(`#heating-${group}-items > article`);
      const visual = card.locator('.controller-visual');
      assert.equal(await visual.locator('.controller-visual-icon use').getAttribute('href'), icon);
      assert.equal(await visual.getAttribute('data-tone'), 'heating');
      const readings = visual.locator('.meteo-readings .meteo-reading');
      assert.equal(await readings.count(), 2);
      await readings.getByText(/^18(?:[,.]0)? °C$/).waitFor();
      await readings.getByText(/^22(?:[,.]0)? °C$/).waitFor();
      assert.equal(await card.locator('input, select, textarea').count(), 1);
      assert.equal(await card.locator('select option:checked').textContent(), name);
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

    const backup = await (await context.request.get(`${base}/api/v1/config/backup`)).json();
    assert.equal(backup.version, 17);
    assert.deepEqual(backup.controllers.heating.floorThermostatIds, ['floor']);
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
    await page.getByRole('button', { name: 'Удалить термостат «Пол спальни»' }).click();
    await pumpRelay.selectOption('');
    const radiatorOnly = await command('#heating-save');
    assert.equal(radiatorOnly.enabled, true);
    assert.equal(radiatorOnly.pumpRelayId, '');
    assert.deepEqual(radiatorOnly.floorThermostatIds, []);
    await page.setViewportSize({ width: 390, height: 844 });
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
    assert.deepEqual(errors, []);
    console.log(
      'FCPLCn heating UI checks passed: role exclusions, relay feedback, drafts and reboot.',
    );
  } finally {
    await context.close();
    mock.server.closeAllConnections();
    await new Promise((resolve) => mock.server.close(resolve));
  }
}

module.exports = { checkHeating };
