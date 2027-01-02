/** @file Exercise fail-closed leak protection through the canonical standalone PLC UI. */
'use strict';
import type { Browser } from 'playwright-core';
import type { SimRecord as Fixture } from '../../simulator/model.ts';

const assert: typeof import('node:assert/strict') = require('node:assert/strict');

/** @brief A missing startup journal requires a human check of each zone, even when dry. */
async function checkLeakBootRecovery(createMock: import('../../simulator/service.cts').CreateMock) {
  const mock = createMock();
  const { controllers, hardware } = mock;
  const { leaks } = controllers.modules;
  const zones = ['bath', 'kitchen'].map((id, i) => ({
    id,
    name: id,
    relayId: `rly-0/${i + 1}`,
    sensors: [{ id: 'floor', name: 'Floor', inputId: `in-0/${i + 1}`, contact: 'no' }],
  }));
  const settle = async () => {
    const deadline = Date.now() + 2000;
    while (!leaks.snapshot().items.every((zone: Fixture) => zone.available)) {
      assert.ok(Date.now() < deadline, 'Dry contacts did not settle');
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  };
  const open = async (id: string, automatic: boolean) => {
    const { items, revision } = leaks.snapshot();
    const { closeSequence } = items.find((zone: Fixture) => zone.id === id);
    const command = { id, open: true, baseRevision: revision, closeSequence };
    return leaks.valve(automatic ? { ...command, automatic } : command, automatic);
  };
  const expectBlocked = async (id: string) => {
    const result = await open(id, true);
    assert.equal(result.status, 409, 'A scene must wait for all manual checks after boot');
    assert.ok(hardware.snapshot().relays.every((relay: Fixture) => relay.value === false));
  };
  try {
    assert.equal((await leaks.save({ baseRevision: 1, enabled: true, items: zones })).status, 200);
    mock.setHardwareFaults({ fram: 'missing' });
    controllers.reboot();
    mock.setHardwareFaults({ fram: '' });
    await settle();
    for (const zone of leaks.snapshot().items) {
      assert.equal(zone.latched, false, 'A failed journal read is not a wet contact');
      assert.equal(zone.alarmId, undefined);
    }
    await expectBlocked('bath');
    mock.setHardwareFaults({ relayWrite: 'No feedback' });
    assert.equal((await open('kitchen', false)).status, 503);
    mock.setHardwareFaults({ relayWrite: '' });
    assert.equal((await open('bath', false)).status, 200);
    assert.equal((await leaks.valve({ id: 'bath', open: false })).status, 200);
    await expectBlocked('bath');
    controllers.reboot();
    await settle();
    await expectBlocked('kitchen');
    // Keep the remaining check with its physical contact across an edit.
    const items = [{ ...zones[1], id: 'sink' }, zones[0]];
    assert.equal((await leaks.save({ baseRevision: 2, enabled: true, items })).status, 200);
    await settle();
    await expectBlocked('bath');
    assert.equal((await open('sink', false)).status, 200);
    assert.equal((await open('bath', true)).status, 200);
    assert.equal(hardware.snapshot().relays[0].value, true);
    // A runtime outage revokes old commands but does not lose the known startup state.
    mock.setHardwareFaults({ fram: 'missing' });
    controllers.tick();
    assert.equal(hardware.snapshot().relays[0].value, false);
    mock.setHardwareFaults({ fram: '' });
    await settle();
    assert.equal((await open('bath', true)).status, 200);
  } finally {
    controllers.close();
  }
}

/** @brief Exercise raw water contacts while a switch command holds the settings queue. */
async function checkBusyWater(createMock: import('../../simulator/service.cts').CreateMock) {
  const mock = createMock();
  const { controllers, hardware } = mock;
  const { tanks, irrigation, leaks } = controllers.modules;
  const zone = {
    id: 'water',
    name: 'Water',
    relayId: 'rly-0/1',
    sensors: [{ id: 'floor', name: 'Floor', inputId: 'in-0/1', contact: 'no' }],
  };
  const tank = {
    id: 'tank',
    name: 'Tank',
    levelInputs: ['in-0/2', 'in-0/3'],
    fillLevel: 2,
    pumpRelayId: 'rly-0/2',
    valveRelayId: '',
  };
  const rule = {
    id: 'garden',
    name: 'Garden',
    relayId: 'rly-0/3',
    tankId: tank.id,
    startTime: '06:00',
    days: [1],
    durationMinutes: 5,
  };
  const lamp = { id: 'lamp', name: 'Light', relayId: 'rly-0/4', inputId: '' };
  const levels = Array(16).fill(true);
  levels[1] = false;
  const outputs = () =>
    hardware
      .snapshot()
      .relays.slice(0, 4)
      .map((r: Fixture) => r.value);
  try {
    for (const [module, item] of [
      [mock.lights, lamp],
      [leaks, zone],
      [tanks, tank],
      [irrigation, rule],
    ] as const)
      assert.equal(
        (await module.save({ baseRevision: 1, enabled: true, items: [item] })).status,
        200,
      );
    assert.equal((await tanks.enabled({ id: tank.id, value: true })).status, 200);
    assert.equal((await irrigation.enabled({ id: rule.id, value: true })).status, 200);
    mock.setHardwareInputs(levels);
    const deadline = Date.now() + 2000;
    while (!leaks.snapshot().items[0].available || !outputs()[1]) {
      assert.ok(Date.now() < deadline, 'Dry zone and wet tank did not settle');
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.equal((await leaks.valve({ id: zone.id, open: true, baseRevision: 2 })).status, 200);
    const start = Date.parse('2026-11-30T06:00:00Z');
    controllers.setIrrigationTime(start - 1000, 1000);
    controllers.setIrrigationTime(start, 2000);
    assert.deepEqual(outputs(), [true, true, true, false]);
    mock.setLightsFaults({ stateDelayMs: 200 });
    const command = mock.lights.state({ id: lamp.id, value: true });
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(mock.lights.counts.state, 1);
    const rename = leaks.save({
      baseRevision: 2,
      enabled: true,
      items: [{ ...zone, name: 'Kitchen' }],
    });
    for (const wet of [true, false]) {
      levels[0] = !wet;
      levels[1] = wet;
      mock.setHardwareInputs(levels);
      controllers.tick();
      assert.deepEqual(
        outputs(),
        [false, false, false, false],
        'Safety OFF precedes the queued edit',
      );
    }
    assert.equal((await command).status, 200);
    assert.equal((await rename).status, 200);
    assert.equal(outputs()[2], false, 'Refilling must not resume interrupted irrigation');
    controllers.reboot();
    const restored = leaks.snapshot().items[0];
    assert.equal(restored.name, 'Kitchen');
    assert.equal(restored.sensors[0].latched, true);
    assert.equal(restored.valveOpen, false);
  } finally {
    controllers.close();
  }
}

/** @brief Exercise sensor polarity, alarm latching and the checks before restoring water. */
async function checkLeaks({
  browser,
  createMock,
}: {
  browser: Browser;
  createMock: import('../../simulator/service.cts').CreateMock;
}) {
  await checkLeakBootRecovery(createMock);
  await checkBusyWater(createMock);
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
    const boot = (await context.request.get(base + '/api/v1/config')).headers()['x-fcplcn-boot'];
    assert.ok(boot && reply.request().headers()['x-fcplcn-boot'] === boot);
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
    const outdated = await context.request.post(base + valveRoute, {
      headers: { 'X-FCPLCn-Boot': 'previous-boot' },
      data: { id, open: true, baseRevision, closeSequence: 0 },
    });
    assert.equal(outdated.status(), 409);
    assert.equal(
      (await (await context.request.get(base + route)).json()).items[0].valveOpen,
      false,
    );
    const accepted = response(valveRoute);
    await confirmOpen(true);
    assert.equal((await accepted).request().headers()['x-fcplcn-boot'], boot);
    assert.deepEqual(requests.at(-1), { id, open: true, baseRevision, closeSequence: 0 });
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
    const closeSequence = (await (await manualClose).json()).items[0].closeSequence;
    assert.equal(closeSequence, 2, 'The wet edge and the explicit close each revoke prior opens');
    const sceneOpening = { id, open: true, baseRevision, automatic: true, closeSequence };
    assert.equal((await post(valveRoute, sceneOpening)).status(), 400);
    const refused = await runScene(sceneOpening);
    assert.equal(refused.status(), 409);
    assert.match((await refused.json()).error, /Зафиксирована протечка/);
    await latchText('Срабатывание сохранено');
    await valveText('Реле крана выключено');
    await confirmOpen(true);
    assert.deepEqual(requests.at(-1), { id, open: true, baseRevision, closeSequence });
    await valveText('Реле крана включено');
    await latchText('Срабатывания нет');
    assert.equal(await sensor(1).locator('[data-leak-sensor-state]').textContent(), 'Сухо');

    const zoneStatus = async () =>
      (await (await context.request.get(base + route)).json()).items[0];
    // Both an open valve and a closed valve can have approvals awaiting delivery.
    for (const wasOpen of [true, false]) {
      const before = await zoneStatus();
      assert.equal(before.valveOpen, wasOpen);
      const oldOpening = { id, open: true, baseRevision, closeSequence: before.closeSequence };
      mock.setHardwareFaults({ inputs: 'I/O read failed' });
      await reading(0, 'Нет данных');
      await valveText('Реле крана выключено');
      assert.equal(await open.isDisabled(), true);
      mock.setHardwareFaults({ inputs: '' });
      await reading(0, 'Сухо');
      await card.locator('[data-leak-open]:enabled').waitFor();
      assert.equal((await post(valveRoute, oldOpening)).status(), 409);
      assert.equal((await runScene({ ...oldOpening, automatic: true })).status(), 409);
      const after = await zoneStatus();
      assert.equal(after.closeSequence, before.closeSequence + 1);
      assert.equal(after.valveOpen, false);
      assert.equal(after.latched, false);
    }

    // Lose the journal, then reboot while dry. Only a real wet edge creates emergency evidence.
    mock.setHardwareFaults({ fram: 'missing' });
    await card.locator('[data-leak-open]:disabled').waitFor();
    mock.controllers.reboot();
    assert.equal((await zoneStatus()).latched, false);
    await wet(1, true);
    await wet(1, false);
    assert.equal((await zoneStatus()).latched, true);
    mock.controllers.reboot();
    const restored = await zoneStatus();
    assert.equal(restored.latched, true, 'A dry contact cannot clear an alarm during FRAM loss');
    assert.equal(restored.alarmRestored, true);
    assert.equal(restored.sensors[0].latched, false);
    assert.equal(restored.sensors[1].latched, true);
    assert.equal(restored.valveOpen, false);
    mock.setHardwareFaults({ fram: '' });
    await card.locator('[data-leak-open]:enabled').waitFor();
    await latchText('Срабатывание сохранено');
    const blocked = await runScene({ ...sceneOpening, closeSequence: restored.closeSequence });
    assert.equal(blocked.status(), 409, await blocked.text());
    assert.match((await blocked.json()).error, /Зафиксирована протечка/);
    assert.equal((await zoneStatus()).valveOpen, false);
    await confirmOpen(true);
    await valveText('Реле крана включено');
    mock.controllers.reboot();
    await valveText('Реле крана выключено');
    await card.locator('[data-leak-open]:enabled').waitFor();
    const acknowledged = await zoneStatus();
    assert.equal(acknowledged.latched, false);
    assert.equal(acknowledged.alarmId, undefined);
    const freshManual = { id, open: true, baseRevision, closeSequence: acknowledged.closeSequence };
    const freshScene = { ...freshManual, automatic: true };
    const openedByScene = await runScene(freshScene);
    assert.equal(openedByScene.status(), 200, await openedByScene.text());
    assert.equal((await openedByScene.json()).items[0].valveOpen, true);
    await valveText('Реле крана включено');

    // A single memory outage revokes every earlier opening, even across repeated polls.
    mock.setHardwareFaults({ fram: 'missing' });
    await valveText('Реле крана выключено');
    const outage = await zoneStatus();
    assert.equal(outage.valveOpen, false);
    assert.equal(outage.latched, false);
    assert.equal(outage.closeSequence, freshScene.closeSequence + 1);
    mock.setHardwareFaults({ fram: 'corrupt' });
    assert.equal((await zoneStatus()).closeSequence, outage.closeSequence);
    mock.setHardwareFaults({ fram: '' });
    await card.locator('[data-leak-open]:enabled').waitFor();
    assert.equal((await runScene(freshScene)).status(), 409);
    assert.equal((await post(valveRoute, freshManual)).status(), 409);
    assert.equal((await zoneStatus()).valveOpen, false);
    await confirmOpen(true);
    assert.deepEqual(requests.at(-1), {
      id,
      open: true,
      baseRevision,
      closeSequence: outage.closeSequence,
    });
    await valveText('Реле крана включено');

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
    const afterRelay = (await zoneStatus()).closeSequence;
    assert.equal(afterRelay, outage.closeSequence + 2, 'Feedback loss and explicit close');

    // Home's asynchronous prompt permits fresh controller polls while the user is deciding.
    // Even after the contact dries, that approval must not acknowledge the new alarm.
    let approve!: (value: boolean) => void;
    const approval = new Promise<boolean>((resolve) => {
      approve = resolve;
    });
    await page.exposeFunction('fcplcnConfirm', () => approval);
    await open.click();
    await wet(0, true);
    await reading(0, 'Мокро');
    await wet(0, false);
    await reading(0, 'Сухо · срабатывал');
    await card.locator('[data-leak-open]:enabled').waitFor();
    const pendingOpen = response(valveRoute);
    approve(true);
    const staleOpen = await pendingOpen;
    assert.equal(staleOpen.status(), 409, await staleOpen.text());
    assert.deepEqual(requests.at(-1), { id, open: true, baseRevision, closeSequence: afterRelay });
    await page.evaluate(() => Reflect.deleteProperty(window, 'fcplcnConfirm'));
    await latchText('Срабатывание сохранено');
    await valveText('Реле крана выключено');
    const protectedZone = (await (await context.request.get(base + route)).json()).items[0];
    assert.equal(protectedZone.closeSequence, afterRelay + 1);
    assert.equal(protectedZone.valveOpen, false);
    assert.equal(protectedZone.latched, true);
    assert.equal(protectedZone.sensors[0].latched, true);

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
    assert.deepEqual(requests.at(-1), {
      id,
      open: true,
      baseRevision,
      closeSequence: protectedZone.closeSequence,
    });
    const after = await context.request.get(base + route).then((value) => value.json());
    assert.equal(after.items[0].relayId, reboundRelay);
    assert.equal(after.items[0].valveOpen, false);
    const sceneClose = { id, open: false, automatic: true, baseRevision };
    assert.equal((await post(valveRoute, sceneClose)).status(), 400);
    assert.equal((await runScene({ id, open: false, automatic: true })).status(), 400);
    assert.equal((await runScene(sceneClose)).status(), 409);
    const closed = await runScene({ ...sceneClose, baseRevision: after.revision });
    assert.equal(closed.status(), 200, await closed.text());
    assert.equal((await closed.json()).items[0].closeSequence, after.items[0].closeSequence + 1);
    assert.equal((await post(valveRoute, { id, open: false, baseRevision })).status(), 200);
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
