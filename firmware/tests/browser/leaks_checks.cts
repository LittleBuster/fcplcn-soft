/** @file Exercise fail-closed leak protection through the canonical standalone PLC UI. */
'use strict';
import type { Browser } from 'playwright-core';
import type { SimRecord as Fixture } from '../../simulator/model.ts';

const assert: typeof import('node:assert/strict') = require('node:assert/strict');

/** @brief Exercise sensor polarity, alarm latching and the checks before restoring water. */
async function checkLeaks({
  browser,
  createMock,
}: {
  browser: Browser;
  createMock: import('../../simulator/service.cts').CreateMock;
}) {
  const managementToken = 'test-only-fcplcn-leak-management-token';
  const mock = createMock({ interactive: true, managementToken });
  await new Promise<void>((resolve) => mock.server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(mock.server.address() as import('node:net').AddressInfo).port}`;
  const context = await browser.newContext({ viewport: { width: 1280, height: 1000 } });
  const page = await context.newPage();
  page.setDefaultTimeout(10000);
  const route = '/api/v1/controllers/leaks';
  const valveRoute = `${route}/valve`;
  const requests: Fixture[] = [];
  const errors: (string | Error)[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('request', (request) => {
    if (request.url() === base + valveRoute && request.method() === 'POST')
      requests.push(request.postDataJSON());
  });
  const post = (url: string, data?: unknown) => context.request.post(base + url, { data });
  const runScene = (data?: unknown) =>
    context.request.post(base + valveRoute, {
      data,
      headers: { 'x-fcplcn-management-token': managementToken },
    });
  const response = (url: string) =>
    page.waitForResponse(
      (reply) => reply.url() === base + url && reply.request().method() === 'POST',
    );

  try {
    await page.goto(base);
    await page.locator('#login-form button').click();
    await page.locator('#app-view').waitFor({ state: 'visible' });
    const socket = await post('/api/v1/controllers/sockets', {
      baseRevision: 1,
      enabled: true,
      items: [{ id: 'existing', name: 'Занятая розетка', inputId: 'in-0/8', relayId: 'rly-0/2' }],
    });
    assert.equal(socket.status(), 200, await socket.text());
    await page.locator('#tab-controllers').click();
    const waterColor = (selector: string) =>
      page.locator(selector).evaluate((icon) => getComputedStyle(icon).getPropertyValue('--water'));
    await page.locator('.module-off #leaks-open').waitFor();
    for (const module of ['leaks', 'tanks'])
      assert.equal(await waterColor(`#${module}-open .tile-icon use`), 'currentColor');
    await page.locator('#leaks-open').click();
    const enabled = response(route);
    await page.locator('#leaks-enabled').click();
    assert.equal((await enabled).status(), 200);
    await page.locator('#leaks-add').click();
    const drop = '[data-leak-visual] .controller-visual-icon use';
    assert.equal(await waterColor(drop), 'currentColor');
    const card = page.locator('[data-leak-id]').first();
    const id = await card.getAttribute('data-leak-id');
    const valve = card.locator('[data-leak-valve]');
    const latched = card.locator('[data-leak-latch]');
    const open = card.locator('[data-leak-open]');
    const close = card.locator('[data-leak-close]');
    const valveText = (hasText: string) => valve.filter({ hasText }).waitFor();
    const latchText = (hasText: string) => latched.filter({ hasText }).waitFor();
    const sensor = (number: number) => card.locator('[data-leak-sensor-id]').nth(number);
    const field = (number: number, name: string) =>
      sensor(number).locator(`[data-leak-sensor-field="${name}"]`);
    const reading = (number: number, hasText: string) =>
      sensor(number).locator('[data-leak-sensor-state]').filter({ hasText }).waitFor();
    const sensorId = async (number: number) => sensor(number).getAttribute('data-leak-sensor-id');
    /** @brief Inject the requested sensor state into the simulated leak detector. */
    async function wet(number: number, value: unknown) {
      const reply = await post('/__simulator/leak', {
        id,
        sensorId: await sensorId(number),
        wet: value,
      });
      assert.equal(reply.status(), 200, await reply.text());
    }
    /** @brief Acknowledge the operator prompt before opening the simulated water valve. */
    async function confirmOpen(accepted: boolean) {
      const pending = accepted && response(valveRoute);
      page.once('dialog', (dialog) => (accepted ? dialog.accept() : dialog.dismiss()));
      await open.click();
      if (pending) assert.equal((await pending).status(), 200);
    }

    await card.locator('[data-leak-field="name"]').fill('Ванная');
    const relay = card.locator('[data-leak-field="relayId"]');
    assert.equal(await relay.locator('option[value="rly-0/2"]').isDisabled(), true);
    await relay.selectOption('rly-0/1');
    await field(0, 'name').fill('Под раковиной');
    await field(0, 'inputId').selectOption('in-0/1');
    await card.locator('[data-leak-sensor-add]').click();
    await field(1, 'name').fill('Под стиральной машиной');
    const input = field(1, 'inputId');
    assert.equal(await input.locator('option[value="in-0/1"]').isDisabled(), true);
    assert.equal(await input.locator('option[value="in-0/8"]').isDisabled(), true);
    await input.selectOption('in-0/2');
    await field(1, 'contact').selectOption('nc');
    const saved = response(route);
    await page.locator('#leaks-save').click();
    const reply = await saved;
    assert.equal(reply.status(), 200, await reply.text());
    const savedItems = reply.request().postDataJSON().items;
    const baseRevision = (await reply.json()).revision;
    assert.deepEqual(savedItems, [
      {
        id,
        name: 'Ванная',
        relayId: 'rly-0/1',
        sensors: [
          { id: await sensorId(0), name: 'Под раковиной', inputId: 'in-0/1', contact: 'no' },
          {
            id: await sensorId(1),
            name: 'Под стиральной машиной',
            inputId: 'in-0/2',
            contact: 'nc',
          },
        ],
      },
    ]);
    await wet(0, false);
    await wet(1, false);
    await reading(0, 'Сухо');
    await reading(1, 'Сухо');
    await valveText('Реле крана выключено');
    assert.equal(await waterColor(drop), '#77c5fa');

    await confirmOpen(false);
    assert.deepEqual(requests, [], 'Declining confirmation sends no valve command');
    await confirmOpen(true);
    assert.deepEqual(requests.at(-1), { id, open: true, baseRevision });
    await valveText('Реле крана включено');
    await latchText('Срабатывания нет');

    await wet(1, true);
    await reading(1, 'Мокро');
    await valveText('Реле крана выключено');
    await latchText('Срабатывание сохранено');
    assert.equal(await open.isDisabled(), true);
    const manualClose = response(valveRoute);
    await close.click();
    assert.equal((await manualClose).status(), 200);
    assert.deepEqual(requests.at(-1), { id, open: false });
    await latchText('Срабатывание сохранено');

    await wet(1, false);
    await reading(1, 'Сухо · срабатывал');
    await valveText('Реле крана выключено');
    await card.locator('[data-leak-open]:enabled').waitFor();
    const sceneOpening = { id, open: true, baseRevision, automatic: true };
    assert.equal((await post(valveRoute, sceneOpening)).status(), 400);
    const refused = await runScene(sceneOpening);
    assert.equal(refused.status(), 409);
    assert.match((await refused.json()).error, /Зафиксирована протечка/);
    await latchText('Срабатывание сохранено');
    await valveText('Реле крана выключено');
    await confirmOpen(true);
    await valveText('Реле крана включено');
    await latchText('Срабатывания нет');
    assert.equal(await sensor(1).locator('[data-leak-sensor-state]').textContent(), 'Сухо');

    mock.setHardwareFaults({ inputs: 'I/O read failed' });
    await reading(0, 'Нет данных');
    await valveText('Реле крана выключено');
    assert.equal(await open.isDisabled(), true);
    mock.setHardwareFaults({ inputs: '' });
    await reading(0, 'Сухо');
    await valveText('Реле крана выключено');

    await card.locator('[data-leak-open]:enabled').waitFor();
    const openedByScene = await runScene(sceneOpening);
    assert.equal(openedByScene.status(), 200, await openedByScene.text());
    assert.equal((await openedByScene.json()).items[0].valveOpen, true);
    mock.setHardwareFaults({ relays: 'I/O read failed' });
    await valveText('Нет данных реле крана');
    const closeFault = response(valveRoute);
    await close.click();
    const unconfirmed = await closeFault;
    assert.equal(unconfirmed.status(), 503, await unconfirmed.text());
    assert.match((await unconfirmed.json()).error, /Закрытие клапана не подтверждено/);
    await valveText('Нет данных реле крана');
    mock.setHardwareFaults({ relays: '' });
    await valveText('Реле крана выключено');

    const backup = await context.request
      .get(`${base}/api/v1/config/backup`)
      .then((value) => value.json());
    assert.equal(backup.version, 13);
    assert.deepEqual(backup.controllers.leaks.items, savedItems);
    await page.locator('#tab-system').click();
    await page.locator('#config-backup-file').setInputFiles({
      name: 'leaks.json',
      mimeType: 'application/json',
      buffer: Buffer.from(JSON.stringify(backup)),
    });
    await page.locator('#config-backup-preview').waitFor({ state: 'visible' });
    assert.equal(await page.locator('#config-backup-leaks').textContent(), '1 · модуль включён');

    await page.locator('#tab-controllers').click();
    if (!(await page.locator('#leaks-page-title').isVisible()))
      await page.locator('#leaks-open').click();
    const reboundRelay = 'rly-0/3';
    await page.route(
      base + valveRoute,
      async (command) => {
        const rebound = await post(route, {
          baseRevision,
          enabled: true,
          items: savedItems.map((zone) => ({ ...zone, relayId: reboundRelay })),
        });
        assert.equal(rebound.status(), 200, await rebound.text());
        await command.continue();
      },
      { times: 1 },
    );
    const stale = response(valveRoute);
    page.once('dialog', (dialog) => dialog.accept());
    await open.click();
    const rejected = await stale;
    assert.equal(rejected.status(), 409, await rejected.text());
    assert.deepEqual(requests.at(-1), { id, open: true, baseRevision });
    const after = await context.request.get(base + route).then((value) => value.json());
    assert.equal(after.items[0].relayId, reboundRelay);
    assert.equal(after.items[0].valveOpen, false);
    assert.deepEqual(errors, []);
    console.log(
      'FCPLCn leak UI checks passed: exclusive ports, dry/wet and latched status, manual and scenario opening, automatic closure on leakage or lost input, explicit close and backup preview v13.',
    );
  } finally {
    await context.close();
    mock.controllers.close();
    mock.server.closeAllConnections();
    await new Promise((resolve) => mock.server.close(resolve));
  }
}

module.exports = { checkLeaks };
