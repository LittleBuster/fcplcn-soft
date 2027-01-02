/** @file Exercise local power monitoring, phase contacts and portable configuration. */
'use strict';
import type { Browser, Locator } from 'playwright-core';
import type { SimRecord as Fixture } from '../../simulator/model.ts';

const assert: typeof import('node:assert/strict') = require('node:assert/strict');
const fs: typeof import('node:fs') = require('node:fs');
const os: typeof import('node:os') = require('node:os');
const path: typeof import('node:path') = require('node:path');

/** @brief Check single and three phase monitoring with delayed and missing input reports. */
async function checkPower({
  browser,
  createMock,
}: {
  browser: Browser;
  createMock: import('../../simulator/service.cts').CreateMock;
}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'fcplcn-power-'));
  const statePath = path.join(directory, 'controllers.json');
  const mock = createMock({ interactive: true, statePath });
  await new Promise<void>((resolve) => mock.server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(mock.server.address() as import('node:net').AddressInfo).port}`;
  const route = '/api/v1/controllers/power';
  const context = await browser.newContext({ viewport: { width: 1200, height: 900 } });
  const page = await context.newPage();
  page.setDefaultTimeout(10000);
  const errors: (string | Error)[] = [];
  page.on('pageerror', (error) => errors.push(error.message));

  const read = async (url: string) => {
    const response = await context.request.get(base + url);
    assert.equal(response.status(), 200, await response.text());
    return response.json();
  };
  const post = async (url: string, data?: unknown, status = 200) => {
    const response = await context.request.post(base + url, { data });
    assert.equal(response.status(), status, await response.text());
    return response.json();
  };
  const clickPost = async (control: Locator, url = route) => {
    const pending = page.waitForResponse(
      (reply) => reply.url() === base + url && reply.request().method() === 'POST',
    );
    await control.click();
    const response = await pending;
    assert.equal(response.status(), 200, await response.text());
    return response.json();
  };
  const login = async () => {
    await page.locator('#login-form button').click();
    await page.locator('#app-view').waitFor();
  };
  const showPower = async () => {
    await page.locator('#tab-controllers').click();
    await page.locator('#power-open').click();
  };
  const restore = async (document: Fixture) => {
    const config = await read('/api/v1/config');
    await post('/api/v1/config/restore', { baseRevision: config.revision, document });
    await page.locator('#login-view').waitFor();
    await login();
    return read(route);
  };
  const relays = () => mock.hardware.snapshot().relays.map(({ value }: Fixture) => value);

  try {
    await page.goto(base);
    await login();
    const original = await read('/api/v1/config/backup');
    assert.ok(original.version < 20 && !Object.hasOwn(original.controllers, 'power'));
    await post('/api/v1/controllers/sockets', {
      baseRevision: 1,
      enabled: true,
      items: [{ id: 'existing', name: 'Занятая розетка', inputId: 'in-0/8', relayId: 'rly-0/2' }],
    });
    const initialRelays = relays();
    await showPower();
    assert.equal((await read(route)).supported, true);
    await clickPost(page.locator('#power-enabled'));
    await page.locator('#power-add').click();
    const rows = page.locator('#power-items [data-power-id]');
    const garage = rows.first();
    await garage.locator('[data-power-field="name"]').fill('Гараж');
    await garage.locator('[data-power-field="notify"]').check();
    assert.equal(await garage.locator('[data-power-input="1"]').inputValue(), 'in-0/1');
    assert.equal(await garage.locator('svg use[href="#visual-power-single"]').count(), 1);
    const single = await clickPost(page.locator('#power-save'));
    assert.deepEqual(single.items[0].phasePresent, [true]);

    await page.locator('#power-add').click();
    const main = rows.nth(1);
    await main.locator('[data-power-field="name"]').fill('Главный ввод');
    await main.locator('[data-power-field="phaseCount"]').selectOption('3');
    assert.equal(await main.locator('[data-power-input="1"]').inputValue(), 'in-0/2');
    assert.equal(
      await main.locator('[data-power-input="2"] option[value="in-0/8"]').isDisabled(),
      true,
    );
    await main.locator('[data-power-input="2"]').selectOption('in-0/3');
    const third = main.locator('[data-power-input="3"]');
    for (const id of ['in-0/1', 'in-0/2', 'in-0/3'])
      assert.equal(await third.locator(`option[value="${id}"]`).isDisabled(), true);
    await main.locator('[data-power-input="2"]').selectOption('in-0/5');
    assert.equal(await third.locator('option[value="in-0/3"]').isDisabled(), false);
    await main.locator('[data-power-input="2"]').selectOption('in-0/3');
    await main.locator('[data-power-input="3"]').selectOption('in-0/4');
    assert.equal(await main.locator('svg use[href="#visual-power-three"]').count(), 1);
    const three = await clickPost(page.locator('#power-save'));
    assert.deepEqual(three.items[1].phasePresent, [true, true, true]);
    await main.locator('.power-status[data-state="online"]').waitFor();
    const backup = await read('/api/v1/config/backup');
    assert.equal(backup.version, 20);
    assert.equal(Object.hasOwn(backup.controllers, 'heating'), false);
    assert.deepEqual(backup.controllers.power.items[1].inputIds, ['in-0/2', 'in-0/3', 'in-0/4']);
    assert.equal(Object.hasOwn(backup.controllers.power.items[1], 'phaseAlarms'), false);
    assert.equal(backup.controllers.power.items[0].notify, true);

    const conflict = {
      ...backup.controllers.power.items[1],
      inputIds: ['in-0/2', 'in-0/8', 'in-0/4'],
    };
    await post(route, { baseRevision: three.revision, enabled: true, items: [conflict] }, 409);
    const duplicate = { ...conflict, inputIds: ['in-0/2', 'in-0/2', 'in-0/4'] };
    await post(route, { baseRevision: three.revision, enabled: true, items: [duplicate] }, 400);
    await post(
      '/api/v1/controllers/lights',
      {
        baseRevision: 1,
        enabled: true,
        items: [{ id: 'lamp', name: 'Свет', inputId: 'in-0/3', relayId: 'rly-0/1' }],
      },
      409,
    );

    const phase2 = main.locator('[data-power-phase="2"]');
    const toggle = (id: string) => page.locator(`[data-simulator-input="${id}"]`);
    const inputRoute = '/__simulator/input';
    await post(inputRoute, { id: 'in-0/1', pressed: false });
    mock.controllers.advancePowerTime(1500);
    assert.deepEqual((await read(route)).items[0].phaseAlarms, [false]);
    await post(inputRoute, { id: 'in-0/1', pressed: true });
    mock.controllers.advancePowerTime(3001);
    assert.equal((await read(route)).items[0].status, 'online');
    assert.match((await toggle('in-0/3').textContent())!, /Отключить Главный ввод · L2/);
    await clickPost(toggle('in-0/3'), inputRoute);
    let power = await read(route);
    assert.deepEqual(power.items[1].phasePresent, [true, false, true]);
    assert.deepEqual(power.items[1].phaseAlarms, [false, false, false]);
    assert.equal(power.items[1].status, 'outage');
    mock.controllers.advancePowerTime(3001);
    await phase2.and(main.locator('[data-confirmed-loss="true"]')).waitFor();
    assert.deepEqual((await read(route)).items[1].phaseAlarms, [false, true, false]);
    assert.equal((await read(route)).items[0].status, 'online');
    for (const id of ['in-0/2', 'in-0/4']) await post(inputRoute, { id, pressed: false });
    mock.controllers.advancePowerTime(3001);
    assert.deepEqual((await read(route)).items[1].phaseAlarms, [true, true, true]);
    for (const id of ['in-0/2', 'in-0/4']) await post(inputRoute, { id, pressed: true });

    mock.setHardwareFaults({ inputs: 'Шина недоступна' });
    mock.controllers.advancePowerTime(0);
    await main.locator('.power-status[data-state="unknown"]').waitFor();
    assert.deepEqual((await read(route)).items[1].phaseAlarms, [null, null, null]);
    mock.setHardwareFaults({ inputs: '' });
    mock.controllers.advancePowerTime(0);
    assert.deepEqual((await read(route)).items[1].phaseAlarms, [false, false, false]);
    await clickPost(toggle('in-0/3'), inputRoute);
    await main.locator('.power-status[data-state="online"]').waitFor();
    assert.deepEqual(relays(), initialRelays);

    page.once('dialog', (dialog) => dialog.accept());
    await clickPost(page.locator('#power-enabled'));
    await page.locator('#power-empty').waitFor();
    assert.equal(await rows.count(), 0);
    const resources = mock.controllers.resources();
    for (const id of ['in-0/1', 'in-0/2', 'in-0/3', 'in-0/4'])
      assert.equal(resources.find((port: Fixture) => port.id === id).ownerController, null);
    assert.equal(
      resources.find((port: Fixture) => port.id === 'in-0/8').ownerController,
      'sockets',
    );
    assert.deepEqual(relays(), initialRelays);
    const reopened = createMock({ statePath });
    try {
      const saved = reopened.controllers.modules.power.exportSettings();
      assert.deepEqual(saved, { enabled: false, items: [] });
    } finally {
      reopened.controllers.close();
    }

    await page.locator('#tab-system').click();
    await page.locator('#config-backup-file').setInputFiles({
      name: 'power.json',
      mimeType: 'application/json',
      buffer: Buffer.from(JSON.stringify(backup)),
    });
    await page
      .locator('#config-backup-power')
      .filter({ hasText: /2 · модуль включён/ })
      .waitFor();
    power = await restore(backup);
    assert.equal(power.enabled, true);
    assert.equal(power.items.length, 2);
    power = await restore(original);
    assert.equal(power.enabled, false);
    assert.deepEqual(power.items, []);
    await page.setViewportSize({ width: 390, height: 844 });
    await showPower();
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
    assert.deepEqual(errors, []);
    console.log(
      'FCPLCn power UI checks passed: one/three phases, exclusive inputs, outage debounce, unknown/disabled, persistence and v20 backup.',
    );
  } finally {
    await context.close();
    mock.server.closeAllConnections();
    await new Promise((resolve) => mock.server.close(resolve));
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

module.exports = { checkPower };
