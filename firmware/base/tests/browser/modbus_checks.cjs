/** @file Verify serial settings, two Modbus Meteo channels and thermostat bindings. */
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { eepromBoardId } = require('../../simulator/board_profiles_mock.cjs');

async function checkModbus({ browser, createMock, artifacts }) {
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'fcplcn-modbus-ui-'));
  const statePath = path.join(temporary, 'controllers.json');
  const mock = createMock({ interactive: true, statePath });
  const context = await browser.newContext({ viewport: { width: 1280, height: 1000 } });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await new Promise((resolve) => mock.server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${mock.server.address().port}`;
  const meteo = '/api/v1/controllers/meteo';
  const post = (route, data) => context.request.post(base + route, { data });

  async function save(selector, route) {
    const waiting = page.waitForResponse(
      (response) => response.url() === base + route && response.request().method() === 'POST',
    );
    await page.locator(selector).click();
    const result = await waiting;
    assert.equal(result.status(), 200, await result.text());
    return result.request().postDataJSON();
  }

  async function addChannel(name, channel, register, humidity = null) {
    const card = page.locator('#meteo-items [data-meteo-id]').last();
    const existing = (await card.count()) ? await card.getAttribute('data-meteo-id') : null;
    await page.locator('#meteo-add').click();
    await page.waitForFunction((id) => {
      const items = document.querySelectorAll('#meteo-items [data-meteo-id]');
      return items.length > 0 && items[items.length - 1].dataset.meteoId !== id;
    }, existing);
    await card.locator('[data-meteo-field="name"]').fill(name);
    await card.locator('[data-meteo-field="source"]').selectOption('rs485');
    const field = (name) => card.locator(`[data-meteo-modbus-field="${name}"]`);
    await field('address').fill('7');
    await field('channel').fill(String(channel));
    await card.locator('[data-meteo-modbus-mapping] summary').click();
    await field('temperatureRegister').fill(String(register));
    if (humidity !== null) await field('humidityRegister').fill(String(humidity));
    return card.getAttribute('data-meteo-id');
  }

  async function addThermostat(name, sourceId, relay) {
    await page.locator('#thermostats-add').click();
    const card = page.locator('#thermostats-items [data-thermostat-id]').last();
    const field = (name) => card.locator(`[data-thermostat-field="${name}"]`);
    await field('name').fill(name);
    await field('meteoId').selectOption(sourceId);
    await field('relayId').selectOption(relay);
  }

  try {
    await page.goto(base);
    await page.locator('#login-form button').click();
    await page.locator('#app-view').waitFor({ state: 'visible' });
    await page.locator('#tab-controllers').click();
    await save('#meteo-tile-enabled', meteo);
    await page.locator('#meteo-open').click();
    const first = await addChannel('Теплица', 1, 0, 1);
    const second = await addChannel('Подача', 2, 2);
    const saved = await save('#meteo-save', meteo);
    assert.deepEqual(
      saved.items.map(({ modbus }) => [modbus.address, modbus.channel]),
      [
        [7, 1],
        [7, 2],
      ],
    );
    assert.ok(
      saved.items.every(
        ({ portId, sensorType }) => portId === 'rs485' && sensorType === 'modbus_rtu',
      ),
    );

    await page.waitForFunction(
      (ids) =>
        ids.every((id) => {
          const node = document.querySelector(`[data-meteo-id="${id}"] [data-meteo-visual]`);
          return node?.dataset.state === 'on';
        }),
      [first, second],
    );
    const items = mock.meteo.snapshot().items;
    assert.ok(Math.abs(items[0].temperatureC - 21.7) < 0.00001);
    assert.ok(Math.abs(items[1].temperatureC - 22.9) < 0.00001);
    assert.ok(Math.abs(items[0].humidityPct - 40.6) < 0.00001);
    assert.equal(items[1].humidityPct, null);
    assert.ok(items.every(({ ageMs, sampledAtUptimeMs }) => ageMs >= 0 && sampledAtUptimeMs >= 0));
    mock.setMeteoFault('rs485', 'Устройство Modbus не ответило');
    assert.ok(
      mock.meteo
        .snapshot()
        .items.every(({ available, temperatureC }) => !available && temperatureC === null),
    );
    mock.setMeteoFault('rs485', '');

    await page.locator('#meteo-back').click();
    await save('#thermostats-tile-enabled', '/api/v1/controllers/thermostats');
    await page.locator('#thermostats-open').click();
    await addThermostat('Нагрев теплицы', first, 'rly-0/1');
    await addThermostat('Нагрев подачи', second, 'rly-0/2');
    await save('#thermostats-save', '/api/v1/controllers/thermostats');
    const thermostats = mock.thermostats.exportSettings().items;
    assert.deepEqual(
      thermostats.map(({ meteoId }) => meteoId),
      [first, second],
    );
    for (const { id } of thermostats)
      assert.equal(
        (await post('/api/v1/controllers/thermostats/enabled', { id, value: true })).status(),
        200,
      );
    await page.waitForFunction(async () => {
      const response = await fetch('/api/v1/controllers/thermostats');
      if (!response.ok) return false;
      const { items } = await response.json();
      return (
        items.length === 2 &&
        items.every(
          ({ sensorAvailable, temperatureC }, index) =>
            sensorAvailable && Math.abs(temperatureC - [21.7, 22.9][index]) < 0.00001,
        )
      );
    });

    await page.locator('#tab-network').click();
    await page.locator('#network-open-rs485').click();
    assert.equal(await page.locator('#rs485-baud-rate').inputValue(), '9600');
    const baud = page.locator('#rs485-baud-rate');
    if ((await baud.evaluate((node) => node.tagName)) === 'SELECT')
      await baud.selectOption('19200');
    else await baud.fill('19200');
    await page.locator('#rs485-parity').selectOption('none');
    await page.locator('#rs485-stop-bits').selectOption('2');
    const serial = await save('#rs485-save', meteo);
    assert.deepEqual(serial.rs485, { baudRate: 19200, parity: 'none', stopBits: 2 });
    assert.deepEqual(mock.meteo.exportSettings(), {
      enabled: true,
      items: saved.items,
      rs485: serial.rs485,
    });

    const snapshot = mock.meteo.snapshot();
    const duplicate = await post(meteo, {
      baseRevision: snapshot.revision,
      enabled: true,
      items: saved.items.map((item, index) =>
        index === 0 ? item : { ...item, modbus: { ...item.modbus, channel: 1 } },
      ),
    });
    assert.equal(duplicate.status(), 400);
    assert.equal(mock.meteo.snapshot().revision, snapshot.revision);
    const mode = await post(meteo, {
      baseRevision: snapshot.revision,
      enabled: snapshot.enabled,
      items: saved.items,
    });
    assert.equal(mode.status(), 200);
    assert.deepEqual(
      mock.meteo.snapshot().rs485,
      serial.rs485,
      'Omitted UART settings are preserved',
    );

    const backupResponse = await context.request.get(base + '/api/v1/config/backup');
    assert.equal(backupResponse.status(), 200);
    const backup = await backupResponse.json();
    assert.equal(backup.version, 11);
    assert.deepEqual(backup.controllers.meteo, mock.meteo.exportSettings());
    assert.equal(mock.controllers.validateRestore(backup.controllers), '');

    const reopened = createMock({ statePath });
    const legacy = createMock({ boardId: eepromBoardId });
    try {
      assert.deepEqual(reopened.meteo.exportSettings(), mock.meteo.exportSettings());
      assert.deepEqual(reopened.thermostats.exportSettings(), mock.thermostats.exportSettings());
      assert.equal(legacy.meteo.snapshot().ports.rs485, false);
      const rejected = await legacy.meteo.save({
        baseRevision: 1,
        enabled: true,
        items: saved.items,
      });
      assert.equal(rejected.status, 400);
    } finally {
      reopened.controllers.close();
      legacy.controllers.close();
    }

    if (artifacts) {
      fs.mkdirSync(artifacts, { recursive: true });
      await page.screenshot({ path: path.join(artifacts, 'rs485-settings.png'), fullPage: true });
    }
    assert.equal(
      (
        await post('/api/v1/config/restore', {
          baseRevision: mock.config.revision,
          document: backup,
        })
      ).status(),
      200,
      'The v11 backup is accepted by the restore API',
    );
    assert.deepEqual(errors, []);
    console.log(
      'FCPLCn RS-485 browser check passed: separate address/channel bindings, readings and line fault, two thermostat sources, preserved settings, backup, saved state and board capability.',
    );
  } finally {
    await context.close();
    mock.server.closeAllConnections();
    await new Promise((resolve) => mock.server.close(resolve));
    fs.rmSync(temporary, { recursive: true, force: true });
  }
}

module.exports = { checkModbus };
