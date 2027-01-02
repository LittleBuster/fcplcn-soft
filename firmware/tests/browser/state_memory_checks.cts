/**
 * @file state_memory_checks.cts
 * @brief Verify hardware profile activation and diagnostics in the shipped UI.
 */
'use strict';
import type { Browser, Page, Route } from 'playwright-core';
import type { SimRecord as Fixture } from '../../simulator/model.ts';

const assert: typeof import('node:assert/strict') = require('node:assert/strict');
const fs: typeof import('node:fs') = require('node:fs');
const os: typeof import('node:os') = require('node:os');
const path: typeof import('node:path') = require('node:path');
const {
  canonicalBoardId,
  eepromBoardId,
  kinconyBoardId,
  kinconyB16BoardId,
  waveshareLcd4BoardId,
} = require('../../simulator/board_profiles_mock.cts');
const { demoRoms } = require('../../simulator/meteo_mock.cts');

/** @brief Exercise journal failures through assigned relay commands and autonomous permissions. */
async function checkOperativeMemory(createMock: import('../../simulator/service.cts').CreateMock) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'fcplcn-journal-'));
  try {
    // The shipped NVS-only display has no relays. Give a test profile one manual output.
    const { defaultProfiles } = require('../../simulator/service.cts');
    const profiles = structuredClone(defaultProfiles);
    const display = profiles.find((row: Fixture) => row.boardId === waveshareLcd4BoardId);
    display.capabilities.relays = 1;
    const nvs = createMock({ profiles, boardId: waveshareLcd4BoardId });
    try {
      assert.equal(nvs.hardware.stateStorageSnapshot().type, 'none');
      const saved = await nvs.lights.save({
        baseRevision: 1,
        enabled: true,
        items: [{ id: 'one', name: 'One', relayId: 'rly-0/1', inputId: '' }],
      });
      assert.equal(saved.status, 200, saved.data.error);
      assert.equal((await nvs.controllers.relay({ id: 'rly-0/1', value: true })).status, 200);
      nvs.hardware.reboot();
      nvs.controllers.reboot();
      assert.equal(nvs.lights.snapshot().items[0].actual, true);
    } finally {
      nvs.controllers.close();
    }
    for (const boardId of [canonicalBoardId, eepromBoardId]) {
      const statePath = path.join(directory, boardId + '.json');
      const mock = createMock({ boardId, statePath });
      const { controllers, hardware, security } = mock;
      const { lights, sockets, thermostats, tanks, irrigation, leaks } = controllers.modules;
      const permissions = [thermostats, tanks, irrigation];
      const save = async (module: Fixture, item: Fixture) => {
        const reply = await module.save({ baseRevision: 1, enabled: true, items: [item] });
        assert.equal(reply.status, 200, reply.data.error);
      };
      const outputs = () => hardware.snapshot().relays.map((relay: Fixture) => relay.value);
      const flags = () => permissions.map((module) => module.snapshot().items[0].enabled);
      const permit = (value: boolean) =>
        Promise.all(permissions.map((module) => module.enabled({ id: 'one', value })));
      const start = Date.parse('2026-11-30T06:00:00Z');
      try {
        const item = { id: 'one', name: 'One' };
        await save(lights, { ...item, relayId: 'rly-0/1', inputId: '' });
        mock.setHardwareFaults({ fram: 'missing' });
        const free = await controllers.relay({ id: 'rly-0/2', value: true });
        assert.equal(free.status, 200);
        assert.equal(outputs()[1], true);
        hardware.reboot();
        controllers.reboot();
        assert.equal(outputs()[1], false);
        mock.setHardwareFaults({ fram: '' });
        await save(sockets, { ...item, relayId: 'rly-0/2', inputId: '' });
        await save(thermostats, {
          ...item,
          relayId: 'rly-0/3',
          inputId: '',
          meteoId: 'fcplcn-garage/outside',
          mode: 'heating',
          setpointC: 22,
          hysteresisC: 1,
          minOnSeconds: 0,
          minOffSeconds: 0,
        });
        await save(tanks, {
          ...item,
          levelInputs: ['in-0/1', 'in-0/2'],
          pumpRelayId: 'rly-0/4',
          valveRelayId: 'rly-0/5',
          fillLevel: 2,
        });
        controllers.setIrrigationTime(start - 500, 1000);
        await save(irrigation, {
          ...item,
          relayId: 'rly-0/6',
          tankId: '',
          days: [1],
          startTime: '06:00',
          durationMinutes: 1,
        });
        await save(leaks, {
          ...item,
          relayId: 'rly-0/7',
          sensors: [{ id: 'floor', name: 'Floor', inputId: 'in-0/3', contact: 'no' }],
        });
        const guard = await security.save({
          baseRevision: 1,
          enabled: true,
          sirenRelayId: 'rly-0/8',
          readerPortId: '',
          entryDelaySeconds: 15,
          exitDelaySeconds: 0,
          keys: [],
          items: [{ ...item, inputId: 'in-0/4', sensorType: 'motion', entryDelay: true }],
        });
        assert.equal(guard.status, 200, guard.data.error);
        for (let i = 0; i < 4; i++) controllers.advanceSecurityTime(30);
        controllers.advanceSecurityTime(350);
        const confirmed = fs.readFileSync(statePath, 'utf8');
        mock.setHardwareFaults({ fram: 'missing' });
        const relay = await controllers.relay({ id: 'rly-0/1', value: true });
        assert.equal(relay.status, 503, boardId + ' accepted ON without a journal');
        assert.match(relay.data.error, /FRAM|EEPROM/);
        assert.equal((await sockets.state({ id: 'one', value: true })).status, 503);
        assert.equal((await security.armed({ value: true })).status, 503);
        for (const reply of await permit(true)) assert.equal(reply.status, 503);
        assert.deepEqual(flags(), [false, false, false]);
        assert.ok(outputs().every((value: boolean) => !value));
        assert.equal(fs.readFileSync(statePath, 'utf8'), confirmed);
        mock.setHardwareFaults({ fram: '' });
        assert.equal((await security.armed({ value: true })).status, 200);
        for (const reply of await permit(true)) assert.equal(reply.status, 200);
        controllers.setRemoteMeteo([
          {
            id: 'fcplcn-garage/outside',
            name: 'Outside',
            deviceName: 'Garage',
            temperatureC: 18,
            validForMs: 3000,
          },
        ]);
        controllers.simulateTankLevel({ id: 'one', wet: [true, false] });
        for (let i = 0; i < 2; i++) {
          await new Promise((resolve) => setTimeout(resolve, 30));
          controllers.tick();
        }
        controllers.setIrrigationTime(start, 1500);
        assert.deepEqual(outputs().slice(2, 6), [true, true, true, true]);
        mock.setHardwareFaults({ fram: 'corrupt' });
        for (const reply of await permit(false)) assert.equal(reply.status, 503);
        controllers.tick();
        assert.deepEqual(outputs().slice(2, 6), [false, false, false, false]);
        assert.deepEqual(flags(), [true, true, true]);
        controllers.simulateLeak({ id: 'one', sensorId: 'floor', wet: true });
        controllers.simulateLeak({ id: 'one', sensorId: 'floor', wet: false });
        await controllers.simulateSecurityZone({ id: 'one', active: true });
        for (let i = 0; i < 4; i++) controllers.advanceSecurityTime(30);
        assert.equal(
          security.snapshot().sirenActual,
          true,
          'An alarm needs a healthy journal for entry grace',
        );
        assert.equal((await security.armed({ value: false })).status, 503);
        assert.equal(security.snapshot().sirenActual, false);
      } finally {
        controllers.close();
      }
      const restarted = createMock({ boardId, statePath });
      try {
        assert.equal(restarted.lights.snapshot().items[0].actual, false);
        assert.equal(restarted.sockets.snapshot().items[0].actual, false);
        assert.equal(restarted.security.snapshot().items[0].latched, true);
        assert.equal(restarted.security.snapshot().sirenActual, true);
        assert.equal(restarted.controllers.modules.leaks.snapshot().items[0].latched, true);
        assert.equal((await restarted.security.armed({ value: false })).status, 200);
        assert.equal(
          (await restarted.controllers.relay({ id: 'rly-0/1', value: true })).status,
          200,
        );
      } finally {
        restarted.controllers.close();
      }
    }
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

/** @brief Exercise the display capability, board-specific slots and compatible restore. */
async function checkDisplaySettings(
  page: Page,
  mock: ReturnType<import('../../simulator/service.cts').CreateMock>,
  url: string,
) {
  const api = `${url}/api/v1`;
  const sensor = (
    id: string,
    name: string,
    channel: number,
    humidityRegister: number | null = null,
  ) => ({
    id,
    name,
    portId: 'rs485',
    sensorType: 'modbus_rtu',
    address: '',
    modbus: {
      address: 1,
      channel,
      function: 4,
      temperatureRegister: channel - 1,
      temperatureScale: 0.1,
      humidityRegister,
      humidityScale: 0.1,
    },
  });
  const room = sensor('room-reading', 'Воздух в комнате', 1, 4);
  const outside = sensor('outside-reading', 'Воздух на улице', 2, 5);
  const saveMeteo = (items: Fixture[]) =>
    page.request.post(`${api}/controllers/meteo`, {
      data: { baseRevision: mock.meteo.snapshot().revision, enabled: false, items },
    });
  assert.equal((await saveMeteo([room, outside])).status(), 200);
  const form = page.locator('#display-form');
  const roomSelect = form.getByLabel('Первый датчик');
  const floorSelect = form.getByLabel('Второй датчик');
  await page.locator('#tab-system').click();
  await form.waitFor();
  const firstRoomOption = roomSelect.locator(`option[value="${room.id}"]`);
  const secondRoomOption = floorSelect.locator(`option[value="${room.id}"]`);
  const firstOutsideOption = roomSelect.locator(`option[value="${outside.id}"]`);
  const secondOutsideOption = floorSelect.locator(`option[value="${outside.id}"]`);
  await firstRoomOption.waitFor({ state: 'attached' });
  await secondOutsideOption.waitFor({ state: 'attached' });
  assert.match((await firstRoomOption.textContent())!, /Темп\. и влажность/);
  assert.equal(await secondOutsideOption.textContent(), outside.name);
  await floorSelect.selectOption(outside.id);
  assert.equal(await firstOutsideOption.isDisabled(), true);
  await roomSelect.selectOption(room.id);
  assert.equal(await secondRoomOption.isDisabled(), true);
  const saveDisplay = async () => {
    const saved = page.waitForResponse(
      (response) => response.url() === `${api}/config` && response.request().method() === 'POST',
    );
    await form.getByRole('button', { name: 'Сохранить настройки экрана' }).click();
    return saved;
  };
  const reply = await saveDisplay();
  assert.equal(reply.status(), 200);
  assert.equal((await reply.json()).rebootRequired, false);
  const slots = { roomSensorId: room.id, floorSensorId: outside.id };
  const display = { [waveshareLcd4BoardId]: slots };
  assert.deepEqual(reply.request().postDataJSON().display, display);
  const revision = mock.config.revision;
  const saveConfig = (patch: Fixture, baseRevision = mock.config.revision) =>
    page.request.post(`${api}/config`, { data: { baseRevision, ...patch } });
  assert.equal(
    (
      await saveConfig({ display: { [waveshareLcd4BoardId]: { roomSensorId: outside.id } } })
    ).status(),
    400,
  );
  const duplicate = { roomSensorId: room.id, floorSensorId: room.id };
  assert.equal(
    (await saveConfig({ display: { [waveshareLcd4BoardId]: duplicate } })).status(),
    400,
  );
  assert.equal((await saveConfig({ display: { [kinconyBoardId]: slots } })).status(), 400);
  assert.equal((await saveConfig({ display: slots })).status(), 400);
  assert.equal(mock.config.revision, revision);
  const backup = await (await page.request.get(`${api}/config/backup`)).json();
  assert.deepEqual(backup.config.display, display);

  const resumeAfterReboot = async () => {
    await page.locator('#login-view').waitFor();
    await page.locator('#login-form button').click();
    await page.locator('#app-view').waitFor();
    await page.locator('#tab-system').click();
  };
  const reboot = async () => {
    assert.equal((await page.request.post(`${api}/reboot`, { data: {} })).status(), 200);
    await resumeAfterReboot();
  };
  assert.equal((await saveMeteo([outside])).status(), 200);
  await reboot();
  await form.getByText('Включите «Метео», чтобы экран получал показания.').waitFor();
  assert.equal(await roomSelect.inputValue(), room.id);
  assert.equal(await floorSelect.inputValue(), outside.id);
  assert.match((await roomSelect.locator('option:checked').textContent())!, /Недоступен/);
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));

  mock.setFaults({ reboot: 'Hold for checking the active display profile' });
  await page.locator('#hardware-board-id').selectOption(kinconyBoardId);
  const deferredReboot = page.waitForResponse((response) => response.url() === `${api}/reboot`);
  await page.locator('#hardware-save').click();
  assert.equal((await deferredReboot).status(), 500);
  await page.locator('#hardware-reboot-notice').waitFor();
  assert.equal(mock.activeBoardId, waveshareLcd4BoardId);
  await floorSelect.selectOption('');
  const oneSlot = { [waveshareLcd4BoardId]: { roomSensorId: room.id, floorSensorId: '' } };
  const singleSaved = await saveDisplay();
  assert.equal(singleSaved.status(), 200);
  assert.deepEqual(singleSaved.request().postDataJSON().display, oneSlot);
  assert.deepEqual(mock.config.display, oneSlot);

  mock.setFaults({ reboot: '' });
  await reboot();
  assert.equal(mock.activeBoardId, kinconyBoardId);
  await page.locator('#status-board-id').getByText(kinconyBoardId, { exact: true }).waitFor();
  assert.equal(await form.isHidden(), true);
  assert.deepEqual(mock.config.display, oneSlot);

  assert.equal((await saveConfig({ hardware: { boardId: waveshareLcd4BoardId } })).status(), 200);
  await reboot();
  await form.waitFor();
  assert.equal(await roomSelect.inputValue(), room.id);
  assert.equal(await floorSelect.inputValue(), '');

  const legacy = { ...backup, config: { ...backup.config, display: slots } };
  const restore = await page.request.post(`${api}/config/restore`, {
    data: { baseRevision: mock.config.revision, document: legacy },
  });
  assert.equal(restore.status(), 200);
  await resumeAfterReboot();
  await form.waitFor();
  assert.deepEqual(mock.config.display, display);
  assert.equal(await roomSelect.inputValue(), room.id);
  assert.equal(await floorSelect.inputValue(), outside.id);
}

/** @brief Select the physical EEPROM profile, reboot, and inspect its real UI contract. */
async function checkStateMemory({
  browser,
  createMock,
  artifacts,
}: {
  browser: Browser;
  createMock: import('../../simulator/service.cts').CreateMock;
  artifacts: string;
}) {
  await checkOperativeMemory(createMock);
  const mock = createMock({ interactive: true });
  await new Promise<void>((resolve) => mock.server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${(mock.server.address() as import('node:net').AddressInfo).port}`;
  const context = await browser.newContext({ viewport: { width: 1280, height: 1000 } });
  const page = await context.newPage();
  page.setDefaultTimeout(10000);
  const errors: (string | Error)[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  const waitText = (id: string, text: string) =>
    page.locator(`#${id}`).getByText(text, { exact: true }).waitFor();
  const save = () =>
    page.waitForResponse((r) => r.url().endsWith('/config') && r.request().method() === 'POST');
  const reboot = () => page.waitForResponse((r) => r.url().endsWith('/reboot'));
  try {
    await page.goto(url);
    await page.locator('#login-form button').click();
    await page.locator('#app-view').waitFor({ state: 'visible' });
    await page.locator('#tab-system').click();
    await page.waitForFunction(
      () => !document.querySelector<HTMLSelectElement>('#hardware-board-id')!.disabled,
    );
    assert.equal(await page.locator('#display-form').isHidden(), true);
    assert.deepEqual(
      await page
        .locator('#hardware-board-id option')
        .evaluateAll((options) => options.map((o) => (o as HTMLOptionElement).value)),
      [canonicalBoardId, eepromBoardId, kinconyBoardId, kinconyB16BoardId, waveshareLcd4BoardId],
    );
    const profiles = await (await page.request.get(`${url}/api/v1/board-profiles`)).json();
    const eeprom = profiles.find((profile: Fixture) => profile.boardId === eepromBoardId);
    assert.equal(eeprom.displayUi, 'none');
    assert.equal(eeprom.stateMemory.type, 'eeprom');
    assert.equal(eeprom.stateMemory.capacityBytes, 65536);
    assert.equal(eeprom.stateMemory.pageSizeBytes, 128);
    assert.equal(eeprom.capabilities.fram, false);
    assert.equal(eeprom.capabilities.eeprom, true);
    assert.equal(Object.hasOwn(eeprom, 'fram'), false);
    for (const profile of profiles.filter(({ boardId }: Fixture) =>
      [canonicalBoardId, eepromBoardId].includes(boardId),
    ))
      assert.equal(profile.capabilities.analogInputs, 0);
    const kincony = profiles.find((profile: Fixture) => profile.boardId === kinconyBoardId);
    assert.equal(kincony.displayUi, 'oled-boot');
    assert.equal(kincony.capabilities.analogInputs, 4);
    assert.equal(kincony.capabilities.sensorPorts, 7);
    const analogIds = ['sensA-0/1', 'sensA-0/2', 'sensA-0/3', 'sensA-0/4'];
    assert.deepEqual(
      kincony.peripherals.adc.inputs.map(({ id }: Fixture) => id),
      analogIds,
    );
    const b16 = profiles.find((profile: Fixture) => profile.boardId === kinconyB16BoardId);
    assert.equal(b16.displayUi, 'oled-boot');
    assert.equal(b16.boardName, 'KINCONY-B16');
    assert.deepEqual(b16.capabilities, { ...kincony.capabilities, relays: 16, inputs: 16 });
    assert.equal(Object.hasOwn(b16.peripherals.sdCard, 'detectGpio'), false);
    const waveshare = profiles.find((profile: Fixture) => profile.boardId === waveshareLcd4BoardId);
    assert.equal(waveshare.displayUi, 'meteo-dashboard');
    assert.equal(waveshare.boardName, 'WAVESHARE-LCD-4');
    assert.equal(waveshare.capabilities.stateMemory, false);
    assert.equal(waveshare.capabilities.i2cBuses, 1);
    assert.deepEqual(waveshare.peripherals.sdCard, {
      interface: 'sdmmc',
      busWidth: 1,
      clockGpio: 2,
      commandGpio: 1,
      dataGpio: 4,
    });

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
    assert.match(
      (await page.locator('#hardware-fram-binding').textContent())!,
      /io-expanders.*0x50/,
    );
    assert.match((await page.locator('#hardware-fram-used').textContent())!, /64\s*КиБ/);
    assert.equal(
      await page.locator('#hardware-fram-progress').evaluate((e) => (e as HTMLProgressElement).max),
      65536,
    );
    assert.equal(await page.locator('#hardware-relays [data-channel-id]').count(), 8);
    assert.equal(await page.locator('#hardware-inputs [data-channel-id]').count(), 8);
    assert.equal(await page.locator('#hardware-sensors strong').count(), 8);
    await waitText('hardware-peripherals', 'microSD');
    const snapshot = mock.hardware.snapshot();
    assert.equal(snapshot.relays[0].value, false);
    assert.equal(mock.sockets.snapshot().items.length, 0);
    assert.deepEqual(
      snapshot.sensors.map((sensor: Fixture) => sensor.gpio),
      [15, 16, 17, 18, 8, 9, 47, 48],
    );
    assert.deepEqual(
      snapshot.relays.map((relay: Fixture) => relay.pin),
      [7, 6, 5, 4, 3, 2, 1, 15],
    );
    assert.equal(snapshot.inputs[0].activeHigh, true);
    assert.equal(snapshot.i2c[0].sdaGpio, 2);
    assert.equal(snapshot.i2c[0].sclGpio, 1);
    assert.match((await page.locator('#hardware-pin-map').textContent())!, /onewire-security/);

    mock.setHardwareFaults({ fram: 'missing' });
    await waitText('hardware-fram-status', 'Нет связи');
    assert.match((await page.locator('#hardware-fram-error').textContent())!, /EEPROM/);
    assert.doesNotMatch((await page.locator('#hardware-fram-error').textContent())!, /FRAM/);
    assert.equal(await page.locator('#hardware-fram-progress').isVisible(), false);
    mock.setHardwareFaults({ fram: 'corrupt' });
    await waitText('hardware-fram-status', 'Ошибка данных');
    assert.match((await page.locator('#hardware-fram-error').textContent())!, /EEPROM/);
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
    await page.waitForFunction(
      () => !document.querySelector<HTMLSelectElement>('#hardware-board-id')!.disabled,
    );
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
    assert.equal(
      await page.locator('#hardware-fram-progress').evaluate((e) => (e as HTMLProgressElement).max),
      256,
    );
    assert.equal(mock.hardware.stateStorageSnapshot().payloadBytes, 9);
    assert.equal(await page.locator('#hardware-relays [data-channel-id]').count(), 8);
    assert.equal(await page.locator('#hardware-inputs [data-channel-id]').count(), 8);
    assert.equal(await page.locator('#hardware-sensors strong').count(), 7);
    await page.getByText('PCF8575 · 0x22 · P15', { exact: true }).waitFor();
    await page.getByText('PCF8575 · 0x22 · P0', { exact: true }).waitFor();
    await waitText('hardware-rtc-binding', 'board-i2c · 0x68');
    await waitText('hardware-peripherals', 'Аналоговые входы ADS1115');
    const peripherals = await page.locator('#hardware-peripherals').textContent();
    assert.doesNotMatch(peripherals!, /24C02/);
    const analogCards = page.locator('#hardware-peripherals [data-analog-channel]');
    assert.deepEqual(await analogCards.locator('.analog-input-id').allTextContents(), analogIds);
    assert.deepEqual(await analogCards.locator('.analog-input-range').allTextContents(), [
      '0–5 В',
      '0–5 В',
      '4–20 мА',
      '4–20 мА',
    ]);
    const checkAnalogValues = async (values: string[]) => {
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
    const checkMicroSd = async (status: string, total = '—', free = '—') => {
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
    const legacyHardware = async (route: Route) => {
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
      mock.hardware.snapshot().sensors.map(({ gpio }: Fixture) => gpio),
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
      controllers.resources
        .filter(({ kind }: Fixture) => kind === 'sensor')
        .map(({ id }: Fixture) => id),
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
      controllers.resources.filter(({ kind }: Fixture) => kind === 'analog-input'),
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
    const meteoRequest = () =>
      page.waitForResponse(
        (response) =>
          response.url().endsWith('/api/v1/controllers/meteo') &&
          response.request().method() === 'POST',
      );
    const enableMeteo = meteoRequest();
    await page.locator('#meteo-tile-enabled').click();
    assert.equal((await enableMeteo).status(), 200);
    await page.locator('#meteo-open').click();
    await page.locator('#meteo-add').click();
    const meteo = page.locator('#meteo-items [data-meteo-id]').first();
    const meteoField = (name: string) => meteo.locator(`[data-meteo-field="${name}"]`);
    const externalPort = 'sens-ext-0/1';
    await meteoField('name').fill('Внешний датчик');
    await meteoField('sensorType').selectOption('onewire');
    await meteoField('portId').selectOption(externalPort);
    const scan = page.waitForResponse(
      (response) =>
        response.url().endsWith('/api/v1/controllers/meteo/scan') &&
        response.request().method() === 'POST' &&
        response.request().postDataJSON().portId === externalPort,
    );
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
      /21[.,]5/.test(document.querySelector('#meteo-items [data-meteo-temperature]')?.textContent!),
    );
    assert.equal(mock.meteo.exportSettings().items[0].portId, externalPort);

    await page.locator('#meteo-add').click();
    const ntc = page.locator('#meteo-items [data-meteo-id]').last();
    const ntcField = (name: string) => ntc.locator(`[data-meteo-field="${name}"]`);
    const ntcParameter = (name: string) => ntc.locator(`[data-meteo-ntc-field="${name}"]`);
    await ntcField('name').fill('Терморезистор');
    await ntcField('sensorType').selectOption({ label: 'NTC-10K' });
    await ntc.locator('.controller-visual-icon use[href="#visual-ntc10k"]').waitFor();
    await ntc.locator('.socket-number use[href="#icon-ntc10k"]').waitFor();
    await meteo.locator('.controller-visual-icon use[href="#visual-onewire"]').waitFor();
    const ntcPorts = await ntcField('portId')
      .locator('option')
      .evaluateAll((options) =>
        options.map((option) => (option as HTMLOptionElement).value).filter(Boolean),
      );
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

    await page.locator('#tab-system').click();
    await page.locator('#hardware-board-id').selectOption({ label: 'KINCONY-B16' });
    const b16Save = save();
    const b16Reboot = reboot();
    await page.locator('#hardware-save').click();
    assert.equal((await b16Save).status(), 200);
    assert.equal((await b16Reboot).status(), 200);
    await page.locator('#login-view').waitFor({ state: 'visible' });
    assert.equal(mock.activeBoardId, kinconyB16BoardId);
    await page.locator('#login-form button').click();
    await page.locator('#app-view').waitFor({ state: 'visible' });
    await page.locator('#tab-hardware').click();
    await waitText('hardware-fram-model', '24C02');
    await waitText('hardware-rtc-binding', 'board-i2c · 0x68');
    const b16Relays = page.locator('#hardware-relays [data-channel-id]');
    const b16Inputs = page.locator('#hardware-inputs [data-channel-id]');
    assert.equal(await b16Relays.count(), 16);
    assert.equal(await b16Inputs.count(), 16);
    await b16Relays.last().getByText('PCF8575 · 0x22 · P15').waitFor();
    await b16Inputs.last().getByText('PCF8575 · 0x24 · P15').waitFor();
    const pins = Array.from({ length: 16 }, (_, index) => index);
    const b16Snapshot = mock.hardware.snapshot();
    assert.deepEqual(
      b16Snapshot.relays.map(({ address, pin, activeHigh }: Fixture) => [address, pin, activeHigh]),
      pins.map((pin) => [0x22, pin, false]),
    );
    assert.deepEqual(
      b16Snapshot.inputs.map(({ address, pin, activeHigh }: Fixture) => [address, pin, activeHigh]),
      pins.map((pin) => [0x24, pin, false]),
    );
    await b16Relays.last().getByRole('button').click();
    await b16Relays.last().getByText('Включено', { exact: true }).waitFor();
    assert.equal(mock.hardware.snapshot().relays.at(-1).level, false);
    const rawInputs = pins.map((pin) => pin !== 15);
    mock.setHardwareInputs(rawInputs);
    await b16Inputs.last().getByText('LOW', { exact: true }).waitFor();
    assert.equal(mock.hardware.snapshot().inputs.at(-1).active, true);
    await page.locator('#hardware-scan').click();
    await waitText('hardware-i2c', '0x24');
    await sdCard.getByText('SPI3 · CS GPIO 9', { exact: true }).waitFor();
    mock.setMicroSd({ present: true, totalBytes: 16 * 2 ** 30, freeBytes: 8 * 2 ** 30 });
    await checkMicroSd('Смонтирована', '16 ГиБ', '8 ГиБ');
    assert.deepEqual(await analogCards.locator('.analog-input-id').allTextContents(), analogIds);
    const b16Controllers = await (await page.request.get(`${url}/api/v1/controllers`)).json();
    assert.deepEqual(
      b16Controllers.sockets.ports.inputs,
      pins.map((pin) => `in-0/${pin + 1}`),
    );
    assert.deepEqual(
      b16Controllers.sockets.ports.relays,
      pins.map((pin) => `rly-0/${pin + 1}`),
    );
    assert.deepEqual(b16Controllers.meteo.ports.sensors, sensorIds);
    assert.equal(b16Controllers.meteo.ports.rs485, true);

    await page.locator('#tab-system').click();
    await page.locator('#hardware-board-id').selectOption({ label: 'WAVESHARE-LCD-4' });
    const waveshareSave = save();
    const waveshareReboot = reboot();
    await page.locator('#hardware-save').click();
    assert.equal((await waveshareSave).status(), 200);
    assert.equal((await waveshareReboot).status(), 200);
    await page.locator('#login-view').waitFor({ state: 'visible' });
    assert.equal(mock.activeBoardId, waveshareLcd4BoardId);
    await page.locator('#login-form button').click();
    await page.locator('#app-view').waitFor({ state: 'visible' });
    await page.locator('#tab-hardware').click();
    await waitText('hardware-rtc-binding', 'board-i2c · 0x51');
    const wavesharePeripherals = page.locator('#hardware-peripherals');
    for (const [heading, details] of [
      ['Дисплей ST7701', '480 × 480 · Готов'],
      ['Тачскрин GT911', 'board-i2c · 0x5D · Готов'],
      ['CH32V003', 'board-i2c · 0x24 · Готов · Восстановлений 0 · Батарея 3,92 В'],
      ['QMI8658', 'board-i2c · 0x6B · XYZ 0,02 / -0,01 / 1,00 g · XYZ 0,00 / 0,00 / 0,02 °/с'],
      ['CAN TJA1051T/3', 'TX GPIO 6 · RX GPIO 0 · 500 кбит/с · Только приём'],
    ] as const) {
      const card = wavesharePeripherals.locator('.hardware-bus').filter({ hasText: heading });
      await card.getByText(details, { exact: true }).waitFor();
    }
    await sdCard.getByText('SDMMC 1 бит · CLK GPIO 2 · CMD GPIO 1 · D0 GPIO 4').waitFor();
    await checkMicroSd('Карта не вставлена');
    mock.setMicroSd({ present: true, totalBytes: 16 * 2 ** 30, freeBytes: 8 * 2 ** 30 });
    await checkMicroSd('Смонтирована', '16 ГиБ', '8 ГиБ');
    for (const id of ['hardware-fram-title', 'hardware-relays', 'hardware-inputs']) {
      await page.locator(`#${id}`).waitFor({ state: 'hidden' });
    }
    await page.locator('#hardware-scan').click();
    for (const address of ['0x24', '0x51', '0x5D', '0x6B']) await waitText('hardware-i2c', address);
    const waveshareStatus = await (await page.request.get(`${url}/api/v1/status`)).json();
    assert.equal(waveshareStatus.stateStorage.type, 'none');
    assert.equal(waveshareStatus.time.externalRtcModel, 'PCF85063ATL');
    assert.equal(waveshareStatus.ethernet.linkUp, false);
    const waveshareControllers = await (await page.request.get(`${url}/api/v1/controllers`)).json();
    assert.deepEqual(waveshareControllers.sockets.ports.inputs, []);
    assert.deepEqual(waveshareControllers.sockets.ports.relays, []);
    assert.deepEqual(waveshareControllers.meteo.ports.sensors, []);
    assert.equal(waveshareControllers.meteo.ports.rs485, true);
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
    // This check follows the scoped display settings in NVS across hardware changes.
    mock.setMicroSd({ present: false });
    await checkDisplaySettings(page, mock, url);
    assert.deepEqual(errors, []);
    console.log(
      'FCPLCn EEPROM, KinCony B8/B16 and Waveshare LCD-4 UI checks passed: profiles, I/O, storage, peripherals and persisted LCD sensor selections.',
    );
  } finally {
    await context.close();
    mock.server.closeAllConnections();
    await new Promise((resolve) => mock.server.close(resolve));
  }
}
module.exports = { checkStateMemory, checkOperativeMemory };
