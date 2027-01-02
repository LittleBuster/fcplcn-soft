/** @file Exercise real tank forms and the simulator's autonomous water/output policy. */
'use strict';
import type { Browser, Route } from 'playwright-core';
import type { SimRecord as Fixture } from '../../simulator/model.ts';

const assert: typeof import('node:assert/strict') = require('node:assert/strict');
const fs: typeof import('node:fs') = require('node:fs');
const path: typeof import('node:path') = require('node:path');
const os: typeof import('node:os') = require('node:os');
const {
  setTimeout: delay,
}: typeof import('node:timers/promises') = require('node:timers/promises');

/** @brief Polls and sensor messages must not restart old outputs between staging and reboot. */
async function checkPendingRestoreOutputs(
  createMock: import('../../simulator/service.cts').CreateMock,
) {
  const tank = {
    id: 'tank',
    name: 'Tank',
    levelInputs: ['in-0/1', 'in-0/2'],
    fillLevel: 2,
    pumpRelayId: 'rly-0/1',
    valveRelayId: 'rly-0/2',
  };
  const rule = {
    id: 'garden',
    name: 'Garden',
    relayId: 'rly-0/3',
    tankId: '',
    days: [1],
    startTime: '06:00',
    durationMinutes: 1,
  };
  const remote = {
    id: 'fcplcn-garage/outside',
    name: 'Outside',
    deviceName: 'Garage',
    temperatureC: 18,
    validForMs: 3000,
  };
  const heat = {
    id: 'heat',
    name: 'Heat',
    meteoId: remote.id,
    relayId: 'rly-0/4',
    inputId: '',
    mode: 'heating',
    setpointC: 22,
    hysteresisC: 1,
    minOffSeconds: 0,
    minOnSeconds: 0,
  };
  for (const mode of ['restore', 'factory reset']) {
    const { controllers, hardware } = createMock();
    const { tanks, irrigation, thermostats } = controllers.modules;
    const levels = () =>
      hardware
        .snapshot()
        .relays.slice(0, 4)
        .map((relay: Fixture) => relay.value);
    const start = Date.parse('2026-11-30T06:00:00Z');
    const empty = controllers.exportSettings();
    const driveRelay = hardware.driveRelay;
    try {
      controllers.setIrrigationTime(start - 500, 1000);
      for (const [module, item] of [
        [tanks, tank],
        [irrigation, rule],
        [thermostats, heat],
      ] as const) {
        assert.equal(
          (await module.save({ baseRevision: 1, enabled: true, items: [item] })).status,
          200,
        );
        assert.equal((await module.enabled({ id: item.id, value: true })).status, 200);
      }
      controllers.setRemoteMeteo([remote]);
      assert.equal(controllers.simulateTankLevel({ id: tank.id, wet: [true, false] }).status, 200);
      await delay(30);
      tanks.get();
      await delay(30);
      tanks.get();
      assert.deepEqual(levels(), [true, true, false, true]);
      if (mode === 'restore') await controllers.stageRestore(empty);
      else await controllers.stageFactoryReset();
      assert.deepEqual(levels(), [false, false, false, false]);

      const onWrites: string[] = [];
      hardware.driveRelay = (id: string, value: boolean) => {
        if (value) onWrites.push(id);
        return driveRelay(id, value);
      };
      // Three independent level samples and a schedule boundary before the deferred reboot.
      assert.equal(tanks.get().status, 200);
      await delay(30);
      assert.equal(controllers.get().status, 200);
      await delay(30);
      controllers.irrigationWaterSource();
      controllers.setIrrigationTime(start, 1500);
      controllers.setRemoteMeteo([remote]);
      controllers.tick();
      assert.deepEqual(onWrites, [], mode);
      assert.deepEqual(levels(), [false, false, false, false]);
      assert.equal(controllers.irrigationWaterSource()[0].water, null);
      assert.equal((await tanks.enabled({ id: tank.id, value: true })).status, 503);
      assert.match(tanks.get().data.items[0].error, /перезагрузка/);
      controllers.applyRestore();
      controllers.reboot();
      assert.deepEqual(tanks.get().data.items, []);
      assert.deepEqual(levels(), [false, false, false, false]);
    } finally {
      hardware.driveRelay = driveRelay;
      controllers.close();
    }
  }
}

/** @brief Test discrete levels, pump and valve control and persistence for independent tanks. */
async function checkTanks({
  browser,
  createMock,
  artifacts,
}: {
  browser: Browser;
  createMock: import('../../simulator/service.cts').CreateMock;
  artifacts: string;
}) {
  await checkPendingRestoreOutputs(createMock);
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'fcplcn-tanks-ui-'));
  const statePath = path.join(directory, 'controllers.json');
  const mock = createMock({ interactive: true, statePath });
  const context = await browser.newContext({ viewport: { width: 1280, height: 1000 } });
  const page = await context.newPage();
  page.setDefaultTimeout(10000);
  page.on('dialog', (dialog) => dialog.accept());
  const errors: (string | Error)[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await new Promise<void>((resolve) => mock.server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(mock.server.address() as import('node:net').AddressInfo).port}`;
  const module = mock.controllers.modules.tanks;
  const post = (route: string, data?: unknown) =>
    context.request.post(base + '/api/v1' + route, { data });
  let id: string | null;
  const card = () => page.locator(`[data-tank-id="${id}"]`);
  const field = (name: string) => card().locator(`[data-tank-field="${name}"]`);
  const contact = (index: number) => card().locator(`[data-tank-level-index="${index}"]`);
  const runtime = () => module.snapshot().items.find((item: Fixture) => item.id === id);
  /** @brief Wait for a test condition within a bounded interval. */
  async function until(check: () => unknown) {
    const deadline = Date.now() + 3000;
    while (!check()) {
      if (Date.now() >= deadline) assert.fail(JSON.stringify(runtime()));
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  }
  /** @brief Submit the edited tank settings for validation and persistence. */
  async function save() {
    const pending = page.waitForResponse(
      (reply) => reply.url().endsWith('/controllers/tanks') && reply.request().method() === 'POST',
    );
    await page.locator('#tanks-save').click();
    const reply = await pending;
    assert.equal(reply.status(), 200, await reply.text());
  }
  /** @brief Hold the save response long enough to verify the editor's busy state. */
  async function saveWithBusyCheck() {
    let release;
    let intercepted: () => void;
    const released = new Promise<void>((resolve) => (release = resolve));
    const requestStarted = new Promise<void>((resolve) => (intercepted = resolve));
    const routePattern = '**/api/v1/controllers/tanks';
    const delayPost = async (route: Route) => {
      if (route.request().method() === 'POST') {
        intercepted();
        await released;
      }
      await route.continue();
    };
    await page.route(routePattern, delayPost);
    const response = page.waitForResponse(
      (reply) => reply.url().endsWith('/controllers/tanks') && reply.request().method() === 'POST',
    );
    const button = page.locator('#tanks-save');
    try {
      await button.click();
      await requestStarted;
      assert.equal(await button.getAttribute('aria-busy'), 'true');
      assert.equal(await button.isDisabled(), true);
      assert.equal(await button.evaluate((node) => getComputedStyle(node).cursor), 'progress');
      release!();
      const reply = await response;
      assert.equal(reply.status(), 200, await reply.text());
      await page.waitForFunction(() => {
        const save = document.querySelector('#tanks-save');
        const status = document.querySelector('[data-save-state="tanks"]');
        return (
          save!.getAttribute('aria-busy') === 'false' &&
          status!.textContent === 'Все изменения сохранены'
        );
      });
      assert.equal(await button.isDisabled(), true, 'A saved form has no pending changes');
      assert.ok(
        !['wait', 'progress'].includes(
          await button.evaluate((node) => getComputedStyle(node).cursor),
        ),
        'The completed save must stop displaying a waiting cursor',
      );
    } finally {
      release!();
      await page.unroute(routePattern, delayPost);
    }
  }
  /** @brief Compare the rendered fill and relay indications with the injected level contacts. */
  async function level(wet: boolean[], pct: number | null, pump: boolean, valve: boolean) {
    assert.equal(mock.controllers.simulateTankLevel({ id, wet }).status, 200);
    await until(() => {
      const current = runtime();
      return (
        current.levelPct === pct && current.pumpActual === pump && current.valveActual === valve
      );
    });
    await page.locator('#tanks-reload').click();
    await page.waitForFunction(
      ({ id, pct }) =>
        document.querySelector(`[data-tank-id="${id}"] [data-tank-percentage]`)?.textContent ===
        (pct === null ? '—' : `${pct} %`),
      { id, pct },
    );
    if (pct !== null && pct > 0) {
      const y = Number(await card().locator('[data-tank-water]').getAttribute('y'));
      assert.equal(y, 185 - pct * 1.5, 'SVG water follows the confirmed discrete percentage');
    }
  }
  try {
    await page.goto(base);
    await page.locator('#login-form button').click();
    await page.locator('#app-view').waitFor({ state: 'visible' });
    await page.locator('#tab-controllers').click();
    await page.locator('#tanks-open').click();
    await page.locator('#tanks-enabled').click();
    await page.waitForFunction(
      () => document.querySelector('#tanks-enabled').getAttribute('aria-pressed') === 'true',
    );
    await page.locator('#tanks-add').click();
    id = await page.locator('[data-tank-id]').last().getAttribute('data-tank-id');
    assert.equal(await field('levelCount').inputValue(), '2');
    assert.equal(await card().locator('[data-tank-level-index]').count(), 2);
    await field('name').fill('Бак водоснабжения');
    // Reserve each level independently, including while editing a brand-new tank.
    await field('levelCount').selectOption('3');
    await contact(1).selectOption('in-0/3');
    await contact(0).selectOption('in-0/2');
    const upper = contact(2);
    const upperIn2 = upper.locator('option[value="in-0/2"]');
    const upperIn3 = upper.locator('option[value="in-0/3"]');
    assert.ok(await upperIn2.isDisabled());
    assert.ok(await upperIn3.isDisabled());
    assert.match(await upperIn2.innerText(), /Нижний уровень/);
    assert.match(await upperIn3.innerText(), /Средний уровень/);
    assert.ok(await contact(0).locator('option[value="in-0/2"]:checked').isEnabled());
    assert.ok(await contact(1).locator('option[value="in-0/3"]:checked').isEnabled());
    await upper.click();
    assert.deepEqual(
      await upper.evaluate((select) => ({
        open: select.matches(':open'),
        background: getComputedStyle(select, '::picker(select)').backgroundColor,
        selected: getComputedStyle(select.querySelector('option:checked')!).color,
      })),
      { open: true, background: 'rgb(25, 30, 36)', selected: 'rgb(131, 229, 193)' },
    );
    await page.keyboard.press('Escape');
    await contact(0).selectOption('in-0/1');
    assert.ok(await upperIn2.isEnabled());
    await contact(1).selectOption('in-0/2');
    await upper.selectOption('in-0/3');
    assert.ok(await contact(0).locator('option[value="in-0/3"]').isDisabled());
    await field('levelCount').selectOption('2');
    assert.ok(await contact(0).locator('option[value="in-0/3"]').isEnabled());

    const pump = field('pumpRelayId');
    const valve = field('valveRelayId');
    await pump.selectOption('rly-0/3');
    assert.ok(await valve.locator('option[value="rly-0/3"]').isDisabled());
    await pump.selectOption('rly-0/1');
    assert.ok(await valve.locator('option[value="rly-0/3"]').isEnabled());
    await valve.selectOption('rly-0/2');
    assert.ok(await pump.locator('option[value="rly-0/2"]').isDisabled());
    assert.ok(await pump.locator('option[value="rly-0/1"]:checked').isEnabled());
    assert.ok(await valve.locator('option[value="rly-0/2"]:checked').isEnabled());
    await saveWithBusyCheck();
    await field('name').fill('Бак водоснабжения — резерв');
    assert.equal(await page.locator('#tanks-save').isDisabled(), false);
    assert.equal(await page.locator('#tanks-save').getAttribute('aria-busy'), 'false');
    assert.equal(
      await page.locator('[data-save-state="tanks"]').textContent(),
      'Есть несохранённые изменения',
    );
    await field('name').fill('Бак водоснабжения');
    await save();
    assert.equal(
      runtime().enabled,
      false,
      'A newly configured tank starts with monitoring disabled',
    );
    await card().locator('[data-tank-enabled]').click();
    await until(() => runtime().enabled && runtime().available);
    await level([false, false], 0, false, true);
    await level([true, false], 50, true, true);
    await page.waitForFunction(() =>
      [...document.querySelectorAll('.tank-water')].some(
        (water) => getComputedStyle(water).opacity === '1',
      ),
    );
    assert.equal(await card().locator('[data-tank-error]').isVisible(), false);
    await page.screenshot({ path: path.join(artifacts, 'tanks-half-full.png'), fullPage: true });
    mock.controllers.simulateTankLevel({ id, wet: [true, true] });
    let pending = runtime();
    assert.equal(pending.available, false);
    assert.equal(pending.pumpActual, true, 'An unchanged wet bottom keeps the draining pump ON');
    assert.equal(
      pending.valveActual,
      false,
      'Wet selected level closes the fill valve immediately',
    );
    await level([true, false], 50, true, true);
    const upperContact = page.locator(
      `[data-simulator-tank="${id}"][data-simulator-tank-level="1"]`,
    );
    await upperContact.waitFor({ state: 'visible' });
    await upperContact.click();
    await until(() => runtime().levelPct === 100 && runtime().valveActual === false);
    await level([true, true], 100, true, false);
    // A previous command failure must not mask a newly reported sensor fault.
    const failedCommand = 'Команда мониторинга отклонена';
    await page.route(
      '**/api/v1/controllers/tanks/enabled',
      (route) => route.fulfill({ status: 503, json: { error: failedCommand } }),
      { times: 1 },
    );
    await card().locator('[data-tank-enabled]').click();
    await page.locator('#action-toast-text').filter({ hasText: failedCommand }).waitFor();
    assert.equal(runtime().enabled, true);
    await level([false, true], null, false, false);
    assert.match(runtime().error, /последовательность/);
    assert.equal(await card().locator('[data-tank-error]').textContent(), runtime().error);
    assert.deepEqual(runtime().levelsWet, [null, null]);
    await level([true, false], 50, true, true);
    assert.ok(await card().locator('[data-tank-error]').isHidden());

    // A click queued behind a poll belongs to the binding displayed before that read.
    const poll = '**/api/v1/controllers';
    const enable = '**/api/v1/controllers/tanks/enabled';
    let writes = 0;
    await page.route(enable, (route) => {
      writes++;
      return route.fulfill({ status: 503, json: { error: failedCommand } });
    });
    try {
      for (const change of ['disconnect', 'rebind']) {
        let intercept!: (route: Route) => void;
        const blocked = new Promise<Route>((resolve) => (intercept = resolve));
        await page.route(poll, intercept, { times: 1 });
        const route = await blocked;
        await card().locator('[data-tank-enabled]').click();
        const recovered = page.waitForResponse(
          (response) =>
            response.url() === route.request().url() && response.request() !== route.request(),
        );
        if (change === 'disconnect') await route.abort();
        else {
          const reply = await route.fetch();
          const snapshot = await reply.json();
          snapshot.tanks.revision++;
          snapshot.tanks.items[0].pumpRelayId = 'rly-0/3';
          await route.fulfill({ json: snapshot });
        }
        await recovered;
        assert.equal(writes, 0, `Poll ${change} must invalidate queued monitoring commands`);
      }
    } finally {
      await page.unroute(enable);
    }

    const ownership = await post('/controllers/sockets', {
      baseRevision: mock.sockets.snapshot().revision,
      enabled: true,
      items: [{ id: 'occupied', name: 'Занято баком', relayId: 'rly-0/1', inputId: '' }],
    });
    assert.equal(ownership.status(), 409);
    assert.equal((await post('/hardware/relay', { id: 'rly-0/1', value: false })).status(), 409);
    const bad = { ...module.exportSettings(), baseRevision: module.snapshot().revision };
    delete bad.items[0].enabled;
    bad.items[0].levelInputs = ['in-0/1', 'in-0/1'];
    assert.equal((await post('/controllers/tanks', bad)).status(), 400);

    // Exercise handlers after reload/reconciliation has replaced draft objects.
    await field('levelCount').selectOption('3');
    assert.ok(await upperIn2.isDisabled());
    await contact(1).selectOption('in-0/3');
    assert.ok(await upperIn2.isEnabled(), 'Reassigning a saved input frees it in this tank');
    await contact(1).selectOption('in-0/2');
    await upper.selectOption('in-0/3');
    await field('fillLevel').selectOption('3');
    await save();
    assert.equal(
      runtime().enabled,
      true,
      'Configuration edits preserve the confirmed monitoring permission',
    );
    assert.deepEqual(runtime().levelInputs, ['in-0/1', 'in-0/2', 'in-0/3']);
    await level([false, false, false], 0, false, true);
    await level([true, false, false], 33, true, true);
    mock.controllers.simulateTankLevel({ id, wet: [true, true, false] });
    pending = runtime();
    assert.equal(pending.available, false);
    assert.equal(pending.pumpActual, true, 'An upper contact cannot interrupt the confirmed pump');
    assert.equal(pending.valveActual, true, 'An unchanged dry selected contact keeps filling ON');
    await level([true, true, false], 67, true, true);
    await level([true, true, true], 100, true, false);
    await field('fillLevel').selectOption('2');
    await save();
    await level([true, true, false], 67, true, false);

    mock.setHardwareFaults({ inputs: 'I/O read failed' });
    await until(
      () =>
        runtime().available === false &&
        runtime().pumpActual === false &&
        runtime().valveActual === false,
    );
    assert.equal(runtime().levelPct, null);
    assert.deepEqual(runtime().levelsWet, [null, null, null]);
    mock.setHardwareFaults({ inputs: '' });
    pending = runtime();
    assert.equal(pending.available, false, 'Fault recovery requires a new stable input baseline');
    assert.equal(pending.pumpActual, false);
    assert.equal(pending.valveActual, false);
    await until(() => runtime().available);
    await card().locator('[data-tank-enabled]').click();
    await until(
      () => !runtime().enabled && runtime().pumpActual === false && runtime().valveActual === false,
    );
    assert.equal(runtime().levelPct, null);
    await card().locator('[data-tank-enabled]').click();
    await until(() => runtime().enabled && runtime().available);

    // One PLC owns multiple independent tanks; adding a row must preserve the first.
    const firstId = id;
    const firstRuntime = () => module.snapshot().items.find((item: Fixture) => item.id === firstId);
    await page.locator('#tanks-add').click();
    id = await page.locator('[data-tank-id]').last().getAttribute('data-tank-id');
    const secondId = id;
    assert.notEqual(secondId, firstId);
    assert.equal(await page.locator('[data-tank-id]').count(), 2);
    assert.deepEqual(
      await card()
        .locator('[data-tank-level-index]')
        .evaluateAll((inputs) => inputs.map((input) => (input as HTMLInputElement).value)),
      ['in-0/4', 'in-0/5'],
      'A second tank defaults to distinct free inputs after the first tank’s three levels',
    );
    assert.equal(
      await field('pumpRelayId').locator('option[value="rly-0/1"]').isDisabled(),
      true,
      'The first tank’s pump remains reserved while configuring the second tank',
    );
    assert.equal(
      await card().locator('[data-tank-level-index="0"] option[value="in-0/1"]').isDisabled(),
      true,
      'A second tank cannot reuse the first tank’s level contact',
    );
    await field('name').fill('Бак полива');
    await field('pumpRelayId').selectOption('rly-0/3');
    await field('valveRelayId').selectOption('rly-0/4');
    await save();
    assert.equal(module.snapshot().items.length, 2);
    assert.equal(firstRuntime().enabled, true);
    assert.equal(runtime().enabled, false);
    await card().locator('[data-tank-enabled]').click();
    await level([false, false], 0, false, true);
    assert.equal(firstRuntime().levelPct, 67);
    assert.equal(firstRuntime().pumpActual, true);
    assert.equal(firstRuntime().valveActual, false);
    await level([true, false], 50, true, true);
    id = firstId;
    await level([false, false, false], 0, false, true);
    id = secondId;
    assert.equal(runtime().levelPct, 50, 'Changing the first tank cannot alter the second level');
    assert.equal(runtime().pumpActual, true, 'The second draining pump remains independent');
    assert.equal(runtime().valveActual, true, 'The second fill valve remains independent');

    const savedTanks = module.exportSettings();
    const storedTanks = JSON.parse(fs.readFileSync(statePath, 'utf8')).controllers.tanks;
    assert.deepEqual(storedTanks.items, savedTanks.items);
    const beforeReboot = fs.readFileSync(statePath, 'utf8');
    assert.equal((await post('/reboot', {})).status(), 200);
    await page.waitForFunction(async () => {
      const reply = await fetch('/api/v1/controllers/tanks');
      return reply.status === 401;
    });
    await page.reload();
    await page.locator('#login-form button').click();
    await page.locator('#tanks-view').waitFor();
    await page.locator(`[data-tank-id="${secondId}"]`).waitFor({ state: 'visible' });
    assert.equal(await page.locator('[data-tank-id]').count(), 2);
    assert.equal(
      await page.locator(`[data-tank-id="${firstId}"] [data-tank-field="name"]`).inputValue(),
      'Бак водоснабжения',
    );
    assert.equal(await field('name').inputValue(), 'Бак полива');
    assert.deepEqual(module.exportSettings(), savedTanks);
    assert.equal(fs.readFileSync(statePath, 'utf8'), beforeReboot);
    const restarted = createMock({ interactive: true, statePath });
    try {
      assert.deepEqual(
        restarted.controllers.modules.tanks.exportSettings(),
        savedTanks,
        'Both tanks, independent port bindings and monitoring permissions survive process restart',
      );
    } finally {
      restarted.controllers.close();
    }
    assert.equal(JSON.parse(fs.readFileSync(statePath, 'utf8')).version, 10);
    const backup = await context.request.get(base + '/api/v1/config/backup');
    const document = await backup.json();
    assert.equal(document.version, 10);
    assert.equal(document.controllers.tanks.items.length, 2);
    assert.equal(
      document.controllers.tanks.items.every((item: Fixture) => item.enabled),
      true,
    );
    assert.equal('levelPct' in document.controllers.tanks.items[0], false);
    await page.locator('#tab-system').click();
    await page.locator('#tab-controllers').click();
    await page.setViewportSize({ width: 390, height: 844 });
    await page.screenshot({ path: path.join(artifacts, 'tanks-mobile.png'), fullPage: true });
    assert.equal(
      await page.evaluate(() => document.documentElement.scrollWidth > innerWidth),
      false,
    );
    assert.deepEqual(errors, []);
    console.log(
      'Tank local UI passed: confirmed save busy/cursor/footer, editing re-enables save, default2/3levels, blue SVG0/33/50/67/100, pump/valve autonomy, fault/disabledOFF, ownerclaims, two independent tanks with durable ports/monitoring across reboot/process restart, draft reload, backup and mobile.',
    );
  } finally {
    await context.close();
    mock.server.closeAllConnections();
    await new Promise((resolve) => mock.server.close(resolve));
    fs.rmSync(directory, { recursive: true, force: true });
  }
}
module.exports = { checkTanks, checkPendingRestoreOutputs };
