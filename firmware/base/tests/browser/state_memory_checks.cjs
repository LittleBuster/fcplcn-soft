/**
 * @file state_memory_checks.cjs
 * @brief Verify profile activation and EEPROM-specific memory diagnostics in the shipped UI.
 */
'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {
  canonicalBoardId,
  eepromBoardId,
  kinconyBoardId,
} = require('../../simulator/board_profiles_mock.cjs');
const { demoRoms } = require('../../simulator/meteo_mock.cjs');

/** @brief Select the physical EEPROM profile, reboot, and inspect its real UI contract. */
async function checkStateMemory({ browser, createMock, artifacts }) {
  const mock = createMock({ interactive: true });
  await new Promise((resolve) => mock.server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${mock.server.address().port}`;
  const context = await browser.newContext({ viewport: { width: 1280, height: 1000 } });
  const page = await context.newPage();
  page.setDefaultTimeout(10000);
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  const waitText = (id, text) => page.locator(`#${id}`).getByText(text, { exact: true }).waitFor();
  const save = () =>
    page.waitForResponse((r) => r.url().endsWith('/config') && r.request().method() === 'POST');
  const reboot = () => page.waitForResponse((r) => r.url().endsWith('/reboot'));
  try {
    await page.goto(url);
    await page.locator('#login-form button').click();
    await page.locator('#app-view').waitFor({ state: 'visible' });
    await page.locator('#tab-system').click();
    await page.waitForFunction(() => !document.getElementById('hardware-board-id').disabled);
    assert.deepEqual(
      await page
        .locator('#hardware-board-id option')
        .evaluateAll((options) => options.map((o) => o.value)),
      [canonicalBoardId, eepromBoardId, kinconyBoardId],
    );
    const profiles = await (await page.request.get(`${url}/api/v1/board-profiles`)).json();
    const eeprom = profiles.find((profile) => profile.boardId === eepromBoardId);
    assert.equal(eeprom.stateMemory.type, 'eeprom');
    assert.equal(eeprom.stateMemory.capacityBytes, 65536);
    assert.equal(eeprom.stateMemory.pageSizeBytes, 128);
    assert.equal(eeprom.capabilities.fram, false);
    assert.equal(eeprom.capabilities.eeprom, true);
    assert.equal(Object.hasOwn(eeprom, 'fram'), false);
    for (const profile of profiles.filter(({ boardId }) => boardId !== kinconyBoardId))
      assert.equal(profile.capabilities.analogInputs, 0);
    const kincony = profiles.find((profile) => profile.boardId === kinconyBoardId);
    assert.equal(kincony.capabilities.analogInputs, 4);
    assert.equal(kincony.capabilities.sensorPorts, 7);
    const analogIds = ['sensA-0/1', 'sensA-0/2', 'sensA-0/3', 'sensA-0/4'];
    assert.deepEqual(
      kincony.peripherals.adc.inputs.map(({ id }) => id),
      analogIds,
    );

    const savedSocket = await mock.sockets.save({
      baseRevision: 1,
      enabled: true,
      items: Array.from({ length: 9 }, (_, i) => ({
        id: `existing-socket-${i + 1}`,
        name: `Розетка ${i + 1}`,
        relayId: `rly-0/${i + 1}`,
        inputId: i === 0 ? 'in-0/16' : '',
      })),
    });
    assert.equal(savedSocket.status, 200);
    assert.equal((await mock.sockets.state({ id: 'existing-socket-1', value: true })).status, 200);
    assert.equal(mock.hardware.stateStorageSnapshot().payloadBytes, 11);

    await page.locator('#hardware-board-id').selectOption(eepromBoardId);
    mock.setFaults({ reboot: 'Reboot held to inspect the active board' });
    const pendingSave = save();
    const pendingReboot = reboot();
    await page.locator('#hardware-save').click();
    assert.equal((await pendingSave).status(), 200);
    assert.equal((await pendingReboot).status(), 500);
    assert.equal(mock.activeBoardId, canonicalBoardId);
    await page.locator('#tab-hardware').click();
    await waitText('hardware-fram-title', 'Память FRAM');
    assert.equal(await page.locator('#hardware-fram-model').textContent(), 'FM24CL64B-GTR');
    assert.equal(await page.locator('#hardware-peripherals-card').isVisible(), false);

    await page.locator('#tab-system').click();
    mock.setFaults({ reboot: '' });
    const finalSave = save();
    const acceptedReboot = reboot();
    await page.locator('#hardware-save').click();
    assert.equal((await finalSave).status(), 200);
    assert.equal((await acceptedReboot).status(), 200);
    await page.locator('#login-view').waitFor({ state: 'visible' });
    assert.equal(mock.activeBoardId, eepromBoardId);
    await page.locator('#login-form button').click();
    await page.locator('#app-view').waitFor({ state: 'visible' });
    await page.locator('#tab-hardware').click();
    await waitText('hardware-fram-title', 'Память EEPROM');
    await waitText('hardware-fram-status', 'Исправна');
    assert.equal(await page.locator('#hardware-fram-model').textContent(), '24LC512-I/SM');
    assert.match(await page.locator('#hardware-fram-binding').textContent(), /io-expanders.*0x50/);
    assert.match(await page.locator('#hardware-fram-used').textContent(), /64\s*КиБ/);
    assert.equal(await page.locator('#hardware-fram-progress').evaluate((e) => e.max), 65536);
    assert.equal(await page.locator('#hardware-relays [data-channel-id]').count(), 8);
    assert.equal(await page.locator('#hardware-inputs [data-channel-id]').count(), 8);
    assert.equal(await page.locator('#hardware-sensors strong').count(), 8);
    await waitText('hardware-peripherals', 'microSD');
    const snapshot = mock.hardware.snapshot();
    assert.equal(snapshot.relays[0].value, false);
    assert.equal(mock.sockets.snapshot().items.length, 0);
    assert.deepEqual(
      snapshot.sensors.map((sensor) => sensor.gpio),
      [15, 16, 17, 18, 8, 9, 47, 48],
    );
    assert.deepEqual(
      snapshot.relays.map((relay) => relay.pin),
      [7, 6, 5, 4, 3, 2, 1, 15],
    );
    assert.equal(snapshot.inputs[0].activeHigh, true);
    assert.equal(snapshot.i2c[0].sdaGpio, 2);
    assert.equal(snapshot.i2c[0].sclGpio, 1);
    assert.match(await page.locator('#hardware-pin-map').textContent(), /onewire-security/);

    mock.setHardwareFaults({ fram: 'missing' });
    await waitText('hardware-fram-status', 'Нет связи');
    assert.match(await page.locator('#hardware-fram-error').textContent(), /EEPROM/);
    assert.doesNotMatch(await page.locator('#hardware-fram-error').textContent(), /FRAM/);
    assert.equal(await page.locator('#hardware-fram-progress').isVisible(), false);
    mock.setHardwareFaults({ fram: 'corrupt' });
    await waitText('hardware-fram-status', 'Ошибка данных');
    assert.match(await page.locator('#hardware-fram-error').textContent(), /EEPROM/);
    mock.setHardwareFaults({ fram: '' });
    await waitText('hardware-fram-status', 'Исправна');
    assert.equal(await page.locator('#hardware-fram-error').isVisible(), false);
    await page.setViewportSize({ width: 320, height: 900 });
    await page.locator('#hardware-fram-title').scrollIntoViewIfNeeded();
    assert.equal(
      await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1),
      true,
    );
    fs.mkdirSync(artifacts, { recursive: true });
    await page
      .locator('.fram-card')
      .screenshot({ path: path.join(artifacts, 'eeprom-narrow.png') });

    await page.locator('#tab-system').click();
    await page.waitForFunction(() => !document.getElementById('hardware-board-id').disabled);
    await page.locator('#hardware-board-id').selectOption(kinconyBoardId);
    const kinconySave = save();
    const kinconyReboot = reboot();
    await page.locator('#hardware-save').click();
    assert.equal((await kinconySave).status(), 200);
    assert.equal((await kinconyReboot).status(), 200);
    await page.locator('#login-view').waitFor({ state: 'visible' });
    assert.equal(mock.activeBoardId, kinconyBoardId);
    await page.locator('#login-form button').click();
    await page.locator('#app-view').waitFor({ state: 'visible' });
    await page.locator('#tab-hardware').click();
    await waitText('hardware-fram-title', 'Память EEPROM');
    await waitText('hardware-fram-model', '24C02');
    await waitText('hardware-fram-binding', 'board-i2c · 0x50');
    assert.equal(await page.locator('#hardware-fram-progress').evaluate((e) => e.max), 256);
    assert.equal(mock.hardware.stateStorageSnapshot().payloadBytes, 9);
    assert.equal(await page.locator('#hardware-relays [data-channel-id]').count(), 8);
    assert.equal(await page.locator('#hardware-inputs [data-channel-id]').count(), 8);
    assert.equal(await page.locator('#hardware-sensors strong').count(), 7);
    await page.getByText('PCF8575 · 0x22 · P15', { exact: true }).waitFor();
    await page.getByText('PCF8575 · 0x22 · P0', { exact: true }).waitFor();
    await waitText('hardware-rtc-binding', 'board-i2c · 0x68');
    await waitText('hardware-peripherals', 'Аналоговые входы ADS1115');
    const peripherals = await page.locator('#hardware-peripherals').textContent();
    assert.doesNotMatch(peripherals, /24C02/);
    const analogCards = page.locator('#hardware-peripherals [data-analog-channel]');
    assert.deepEqual(await analogCards.locator('.analog-input-id').allTextContents(), analogIds);
    assert.deepEqual(await analogCards.locator('.analog-input-range').allTextContents(), [
      '0–5 В',
      '0–5 В',
      '4–20 мА',
      '4–20 мА',
    ]);
    const checkAnalogValues = async (values) => {
      for (const [index, reading] of values.entries()) {
        await analogCards.nth(index).getByText(reading, { exact: true }).waitFor();
      }
    };
    assert.equal(await analogCards.count(), 4);
    assert.deepEqual(await analogCards.locator('h4').allTextContents(), ['A1', 'A2', 'A3', 'A4']);
    mock.hardware.setAnalogInputs([0, 4.53, 7.26, 16.75]);
    await checkAnalogValues(['0,00 В', '4,53 В', '7,26 мА', '16,75 мА']);
    const firstAnalogCard = await analogCards.first().elementHandle();
    mock.hardware.setAnalogInputs([2.15, 3.42, 0.25, 19.85]);
    await checkAnalogValues(['2,15 В', '3,42 В', '0,25 мА', '19,85 мА']);
    assert(await firstAnalogCard.evaluate((card) => card.isConnected));
    for (const fault of ['stale', 'missing', 'legacy']) {
      mock.setHardwareFaults({ analog: fault });
      await checkAnalogValues(Array(4).fill('Нет данных'));
      mock.setHardwareFaults({ analog: '' });
      await checkAnalogValues(['2,15 В', '3,42 В', '0,25 мА', '19,85 мА']);
    }
    mock.setHardwareFaults({ poll: 'Нет связи с ПЛК' });
    await checkAnalogValues(Array(4).fill('Нет данных'));
    mock.setHardwareFaults({ poll: '' });
    await checkAnalogValues(['2,15 В', '3,42 В', '0,25 мА', '19,85 мА']);

    const sdCard = page.locator('#hardware-peripherals [data-sd-panel]');
    const checkMicroSd = async (status, total = '—', free = '—') => {
      await sdCard.getByText(status, { exact: true }).waitFor();
      assert.equal(await sdCard.locator('.sd-card-total').textContent(), total);
      assert.equal(await sdCard.locator('.sd-card-free').textContent(), free);
    };
    mock.setMicroSd({ present: false });
    await checkMicroSd('Карта не вставлена');
    await sdCard.getByText('SPI3 · CS GPIO 9 · CD GPIO 5', { exact: true }).waitFor();
    const initialSdCard = await sdCard.elementHandle();
    mock.setMicroSd({ present: true, state: 'mounting' });
    await checkMicroSd('Монтирование…');
    const mountedMicroSd = { present: true, totalBytes: 32 * 2 ** 30, freeBytes: 18.5 * 2 ** 30 };
    mock.setMicroSd(mountedMicroSd);
    await checkMicroSd('Смонтирована', '32 ГиБ', '18,5 ГиБ');

    mock.setHardwareFaults({ poll: 'Нет связи с ПЛК' });
    await checkMicroSd('Нет данных');
    mock.setHardwareFaults({ poll: '' });
    await checkMicroSd('Смонтирована', '32 ГиБ', '18,5 ГиБ');
    const hardwareEndpoint = `${url}/api/v1/hardware`;
    const legacyHardware = async (route) => {
      const response = await route.fetch();
      const { sdCard, ...legacySnapshot } = await response.json();
      await route.fulfill({ response, json: legacySnapshot });
    };
    await page.route(hardwareEndpoint, legacyHardware);
    await checkMicroSd('Нет данных');
    await page.unroute(hardwareEndpoint, legacyHardware);
    await checkMicroSd('Смонтирована', '32 ГиБ', '18,5 ГиБ');
    mock.setMicroSd({ present: true, error: 'Не удалось прочитать файловую систему' });
    await checkMicroSd('Ошибка карты');
    await sdCard.getByText('Не удалось прочитать файловую систему', { exact: true }).waitFor();
    mock.setMicroSd({ present: false });
    await checkMicroSd('Карта не вставлена');
    assert.equal(await sdCard.locator('.field-error').isVisible(), false);
    assert(await initialSdCard.evaluate((card) => card.isConnected));
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
    assert.deepEqual(
      mock.hardware.snapshot().sensors.map(({ gpio }) => gpio),
      [47, 48, 7, 40, 13, 14, 21],
    );
    const controllers = await (await page.request.get(`${url}/api/v1/controllers`)).json();
    const sensorIds = [
      'sens-0/1',
      'sens-0/2',
      'sens-0/3',
      'sens-0/4',
      'sens-ext-0/1',
      'sens-ext-0/2',
      'sens-ext-0/3',
    ];
    assert.deepEqual(controllers.meteo.ports.sensors, sensorIds);
    assert.deepEqual(
      controllers.resources.filter(({ kind }) => kind === 'sensor').map(({ id }) => id),
      sensorIds,
    );
    assert.equal(controllers.meteo.ports.rs485, true);
    assert.deepEqual(controllers.sockets.ports.inputs, [
      'in-0/1',
      'in-0/2',
      'in-0/3',
      'in-0/4',
      'in-0/5',
      'in-0/6',
      'in-0/7',
      'in-0/8',
    ]);
    assert.equal(controllers.resources.length, 27);
    assert.deepEqual(
      controllers.resources.filter(({ kind }) => kind === 'analog-input'),
      analogIds.map((id) => ({
        id,
        kind: 'analog-input',
        ownerController: null,
        ownerId: null,
        ownerName: null,
        conflict: false,
      })),
    );

    await page.locator('#tab-controllers').click();
    const meteoRequest = (suffix = '') =>
      page.waitForResponse(
        (response) =>
          response.url().endsWith(`/api/v1/controllers/meteo${suffix}`) &&
          response.request().method() === 'POST',
      );
    const enableMeteo = meteoRequest();
    await page.locator('#meteo-tile-enabled').click();
    assert.equal((await enableMeteo).status(), 200);
    await page.locator('#meteo-open').click();
    await page.locator('#meteo-add').click();
    const meteo = page.locator('#meteo-items [data-meteo-id]').first();
    const meteoField = (name) => meteo.locator(`[data-meteo-field="${name}"]`);
    const externalPort = 'sens-ext-0/1';
    await meteoField('name').fill('Внешний датчик');
    await meteoField('sensorType').selectOption('onewire');
    await meteoField('portId').selectOption(externalPort);
    const scan = meteoRequest('/scan');
    await meteo.locator('[data-meteo-scan]').click();
    const scanReply = await scan;
    assert.equal(scanReply.status(), 200);
    assert.equal(scanReply.request().postDataJSON().portId, externalPort);
    const [externalAddress] = demoRoms(externalPort);
    assert(!demoRoms('sens-0/1').includes(externalAddress));
    await meteoField('address').selectOption(externalAddress);
    const saveMeteo = meteoRequest();
    await page.locator('#meteo-save').click();
    assert.equal((await saveMeteo).status(), 200);
    await page.waitForFunction(() =>
      /21[.,]5/.test(document.querySelector('#meteo-items [data-meteo-temperature]')?.textContent),
    );
    assert.equal(mock.meteo.exportSettings().items[0].portId, externalPort);

    await page.locator('#meteo-add').click();
    const ntc = page.locator('#meteo-items [data-meteo-id]').last();
    const ntcField = (name) => ntc.locator(`[data-meteo-field="${name}"]`);
    const ntcParameter = (name) => ntc.locator(`[data-meteo-ntc-field="${name}"]`);
    await ntcField('name').fill('Терморезистор');
    await ntcField('sensorType').selectOption({ label: 'NTC-10K' });
    await ntc.locator('.controller-visual-icon use[href="#visual-ntc10k"]').waitFor();
    await ntc.locator('.socket-number use[href="#icon-ntc10k"]').waitFor();
    await meteo.locator('.controller-visual-icon use[href="#visual-onewire"]').waitFor();
    const ntcPorts = await ntcField('portId')
      .locator('option')
      .evaluateAll((options) => options.map(({ value }) => value).filter(Boolean));
    assert.deepEqual(ntcPorts, analogIds.slice(0, 2));
    assert.equal(await ntc.locator('[data-meteo-address-field]').isVisible(), false);
    assert.equal(await ntc.locator('[data-meteo-scan]').isVisible(), false);
    assert.equal(await ntcParameter('beta').inputValue(), '3950');
    assert.equal(await ntcParameter('referenceMv').inputValue(), '1240');
    await ntcField('portId').selectOption(analogIds[1]);
    await ntcParameter('beta').fill('4000');
    mock.hardware.setAnalogInputs([1.24, 1.24, 7.26, 19.85]);
    const saveNtc = meteoRequest();
    await page.locator('#meteo-save').click();
    const ntcResponse = await saveNtc;
    assert.equal(ntcResponse.status(), 200);
    const savedNtc = ntcResponse.request().postDataJSON().items[1];
    assert.equal(savedNtc.sensorType, 'ntc10k');
    assert.equal(savedNtc.portId, analogIds[1]);
    assert.equal(savedNtc.address, '');
    assert.deepEqual(savedNtc.ntc, { beta: 4000, referenceMv: 1240 });
    const ntcTemperature = ntc.locator('[data-meteo-temperature]');
    await ntcTemperature.getByText('25.0 °C').waitFor();
    mock.setHardwareFaults({ analog: 'stale' });
    await ntcTemperature.getByText('Нет данных').waitFor();
    mock.setHardwareFaults({ analog: '' });
    await ntcTemperature.getByText('25.0 °C').waitFor();
    assert.deepEqual(errors, []);
    console.log(
      'FCPLCn EEPROM and KinCony B8 UI checks passed: registry, reboot-only activation, memory, I/O, microSD status and space, external OneWire, NTC configuration and readings, faults and narrow layout.',
    );
  } finally {
    await context.close();
    mock.server.closeAllConnections();
    await new Promise((resolve) => mock.server.close(resolve));
  }
}
module.exports = { checkStateMemory };
