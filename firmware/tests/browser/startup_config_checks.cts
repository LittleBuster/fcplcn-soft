/**
 * @file startup_config_checks.cts
 * @brief Exercise independent startup snapshots and configuration destination selection.
 */
'use strict';
import type { Browser } from 'playwright-core';

const assert: typeof import('node:assert/strict') = require('node:assert/strict');
const { waveshareLcd4BoardId } = require('../../simulator/board_profiles_mock.cts');

/** @brief Verify boot source selection after saving to internal storage or removable media. */
async function checkStartupConfig({
  browser,
  createMock,
}: {
  browser: Browser;
  createMock: import('../../simulator/service.cts').CreateMock;
}) {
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
