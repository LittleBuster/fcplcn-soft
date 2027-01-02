/** @file security_checks.cts @brief Exercise autonomous alarm configuration, contacts, timing and persistence. */
'use strict';
import type { Browser } from 'playwright-core';
import type { SimRecord as Fixture } from '../../simulator/model.ts';

const assert: typeof import('node:assert/strict') = require('node:assert/strict');
const fs: typeof import('node:fs') = require('node:fs');
const os: typeof import('node:os') = require('node:os');
const path: typeof import('node:path') = require('node:path');
const { demoKeys } = require('../../simulator/security_mock.cts');

/** @brief Recover an alarm after storage returns, even if no contact was active. */
async function checkAlarmRetry(createMock: import('../../simulator/service.cts').CreateMock) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'fcplcn-alarm-retry-'));
  try {
    for (const cause of ['input-fault', 'motion', 'delayed-entry', 'additional-zone']) {
      const statePath = path.join(directory, cause + '.json');
      const mock = createMock({ statePath });
      const { security, controllers } = mock;
      const settle = () => {
        for (let i = 0; i < 4; ++i) controllers.advanceSecurityTime(30);
      };
      const pulse = async (id: string) => {
        for (const active of [true, false]) {
          assert.equal((await controllers.simulateSecurityZone({ id, active })).status, 200);
          settle();
        }
      };
      try {
        const saved = await security.save({
          baseRevision: 1,
          enabled: true,
          sirenRelayId: 'rly-0/2',
          readerPortId: '',
          entryDelaySeconds: 15,
          exitDelaySeconds: 0,
          keys: [],
          items: ['hall', 'room'].map((id, index) => ({
            id,
            name: id,
            inputId: 'in-0/' + (index + 1),
            sensorType: 'motion',
            entryDelay: cause === 'delayed-entry',
          })),
        });
        assert.equal(saved.status, 200);
        settle();
        controllers.advanceSecurityTime(350);
        assert.equal((await security.armed({ value: true })).status, 200);
        if (cause === 'additional-zone') await pulse('room');
        security.setFaults({ state: 'write failed' });
        if (cause === 'input-fault') {
          mock.setHardwareFaults({ inputs: 'offline' });
          settle();
          mock.setHardwareFaults({ inputs: '' });
          settle();
        } else await pulse('hall');
        const pending = security.snapshot();
        assert.equal(pending.triggered, true);
        assert.equal(pending.sirenActual, true);
        assert.equal(pending.items[0].latched, cause !== 'input-fault');
        assert.equal(pending.error, 'write failed');
        assert.equal(security.exportSettings().triggered, cause === 'additional-zone');
        security.setFaults({ state: '' });
        controllers.advanceSecurityTime(1100);
        assert.equal(security.snapshot().alarmId, pending.alarmId);
        assert.equal(security.snapshot().error, '');
      } finally {
        controllers.close();
      }
      const restarted = createMock({ statePath });
      try {
        const alarm = restarted.security.snapshot();
        assert.equal(
          alarm.triggered,
          true,
          cause + ' alarm lost on restart after storage recovery',
        );
        assert.equal(alarm.alarmRestored, true);
        assert.equal(alarm.sirenActual, true);
        assert.equal(alarm.items[0].latched, cause !== 'input-fault');
        assert.equal(alarm.items[1].latched, cause === 'additional-zone');
      } finally {
        restarted.controllers.close();
      }
    }
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

/** @brief Drive the shipped alarm UI and verify outputs through an isolated virtual PLC. */
async function checkSecurity({
  browser,
  createMock,
  artifacts,
}: {
  browser: Browser;
  createMock: import('../../simulator/service.cts').CreateMock;
  artifacts: string;
}) {
  await checkAlarmRetry(createMock);
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'fcplcn-security-'));
  const statePath = path.join(directory, 'state.json');
  const mock = createMock({ interactive: true, statePath });
  const emptySecurity = mock.security.exportSettings();
  const context = await browser.newContext({ viewport: { width: 1280, height: 1000 } });
  const page = await context.newPage();
  page.setDefaultTimeout(10000);
  page.on('dialog', (dialog) => dialog.accept());
  const errors: (string | Error)[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await new Promise<void>((resolve) => mock.server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${(mock.server.address() as import('node:net').AddressInfo).port}`;
  const post = (route: string, data?: unknown) =>
    context.request.post(`${url}${route.startsWith('/__') ? route : '/api/v1' + route}`, { data });
  const alarm = () => mock.security.snapshot();
  const row = (id: string) => page.locator(`[data-security-id="${id}"]`);
  const field = (id: string, name: string) => row(id).locator(`[data-security-field="${name}"]`);
  const visual = () => page.locator('[data-security-armed]');
  /** @brief Submit the edited security zone settings for validation and persistence. */
  async function save() {
    const response = page.waitForResponse(
      (response) =>
        response.url().endsWith('/controllers/security') && response.request().method() === 'POST',
    );
    await page.locator('#security-save').click();
    assert.equal((await response).status(), 200);
  }
  /** @brief Allow pending asynchronous notifications to reach their test observers. */
  async function settled(predicate: () => unknown) {
    for (let attempt = 0; attempt < 100; attempt++) {
      if (predicate()) return;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    assert.fail('Alarm condition did not settle');
  }
  /** @brief Apply an arming command through the service page. */
  async function arm(value: unknown) {
    await page.waitForFunction(
      (value) =>
        document.querySelector('[data-security-armed]')?.getAttribute('aria-pressed') ===
        String(!value),
      value,
    );
    const response = page.waitForResponse(
      (response) =>
        response.url().endsWith('/security/armed') && response.request().method() === 'POST',
    );
    await visual().click();
    assert.equal((await response).request().postDataJSON().baseRevision, alarm().revision);
    assert.equal((await response).status(), 200);
    await settled(() => alarm().armed === value);
  }
  /** @brief Enable the module without issuing an arming command. */
  async function toggleModule(selector: string) {
    const target = !alarm().enabled;
    const response = page.waitForResponse(
      (response) =>
        response.url().endsWith('/controllers/security') && response.request().method() === 'POST',
    );
    await page.locator(selector).click();
    assert.equal((await response).status(), 200);
    await page.waitForFunction(
      ({ selector, target }) =>
        document.querySelector(selector)?.getAttribute('aria-pressed') === String(target),
      { selector, target },
    );
    assert.equal(alarm().enabled, target);
    assert.equal(alarm().armed, false, 'Module enable never arms the alarm');
    assert.equal(alarm().triggered, false);
  }
  /** @brief Create a security zone entry in the open editor. */
  async function add(name: string, inputId: string, type: string, entryDelay = false) {
    await page.locator('#security-add').click();
    const id = await page.locator('[data-security-id]').last().getAttribute('data-security-id');
    await field(id!, 'name').fill(name);
    await field(id!, 'inputId').selectOption(inputId);
    await field(id!, 'sensorType').selectOption(type);
    if (entryDelay) await field(id!, 'entryDelay').check();
    return id;
  }
  try {
    await page.goto(url);
    await page.locator('#login-form button').click();
    await page.locator('#app-view').waitFor({ state: 'visible' });
    await page.locator('#tab-controllers').click();
    assert.equal(await page.locator('[data-controller-id]').count(), 11);
    await toggleModule('#security-tile-enabled');
    assert.equal(alarm().phase, 'disarmed');
    assert.equal(alarm().readyToArm, false);
    assert.equal(alarm().error, '');
    assert.equal(
      (await post('/controllers/security/armed', { value: true })).status(),
      409,
      'Unconfigured module can be enabled, but cannot be armed',
    );
    const emptyBackup = await (await context.request.get(url + '/api/v1/config/backup')).json();
    assert.equal(mock.controllers.validateRestore(emptyBackup.controllers), '');
    const invalidArmed = JSON.parse(JSON.stringify(emptyBackup.controllers));
    invalidArmed.security.armed = true;
    assert.ok(mock.controllers.validateRestore(invalidArmed));
    const enabledRestart = createMock({ statePath });
    try {
      assert.equal(enabledRestart.security.snapshot().enabled, true);
      assert.equal(enabledRestart.security.snapshot().phase, 'disarmed');
      assert.equal(enabledRestart.security.snapshot().triggered, false);
    } finally {
      enabledRestart.controllers.close();
    }
    await page.locator('#security-open').click();
    await toggleModule('#security-enabled');
    await toggleModule('#security-enabled');
    assert.equal(await page.locator('#security-arm-error').isVisible(), false);
    await toggleModule('#security-enabled');
    await page.locator('#security-siren').selectOption('rly-0/16');
    await page.locator('#security-exit-delay').fill('0');
    await page.locator('#security-exit-delay').dispatchEvent('change');
    const webOnlyZone = await add('Дверь без считывателя', 'in-0/16', 'reed');
    await save();
    await toggleModule('#security-enabled');
    await settled(() => alarm().readyToArm);
    const stale = await post('/controllers/security/armed', {
      value: true,
      baseRevision: alarm().revision + 1,
    });
    assert.equal(stale.status(), 409);
    assert.equal(alarm().armed, false);
    const zoneState = () => alarm().items.find((item: Fixture) => item.id === webOnlyZone);
    assert.equal(
      (await post('/__simulator/security-zone', { id: webOnlyZone, active: true })).status(),
      200,
    );
    await settled(() => zoneState().available && zoneState().active);
    assert.equal(zoneState().latched, false);
    assert.equal(alarm().phase, 'disarmed');
    assert.equal(alarm().triggered, false);
    assert.equal(
      alarm().sirenActual,
      false,
      'A disarmed zone still senses changes without sounding the siren',
    );
    await page.waitForFunction(
      (id) =>
        document.querySelector<HTMLElement>(`[data-security-id="${id}"] [data-security-visual]`)
          ?.dataset.state === 'error',
      webOnlyZone,
    );
    assert.equal(
      await row(webOnlyZone!).locator('.controller-visual-caption').textContent(),
      'Сработка',
    );
    assert.equal(
      (await post('/__simulator/security-zone', { id: webOnlyZone, active: false })).status(),
      200,
    );
    await settled(() => zoneState().available && !zoneState().active);
    await page.waitForFunction(
      (id) =>
        document.querySelector<HTMLElement>(`[data-security-id="${id}"] [data-security-visual]`)
          ?.dataset.state === 'on',
      webOnlyZone,
    );
    await arm(true);
    assert.equal(alarm().readerPortId, '', 'Web arming does not require an iButton reader');
    await post('/__simulator/security-zone', { id: webOnlyZone, active: true });
    await settled(() => alarm().phase === 'alarm');
    await page.waitForFunction(
      () => document.querySelector<HTMLElement>('[data-security-armed]')?.dataset.phase === 'alarm',
    );
    assert.equal(await visual().locator('use').getAttribute('href'), '#visual-security-alarm');
    assert.equal(await visual().locator('.controller-visual-caption').textContent(), 'Тревога');
    assert.equal(
      await row(webOnlyZone!).locator('[data-security-visual] use').getAttribute('href'),
      '#visual-door',
    );
    assert.equal(
      await row(webOnlyZone!).locator('.controller-visual-caption').textContent(),
      'Сработка',
    );
    const alarmColors = await visual().evaluate((node) => ({
      icon: getComputedStyle(node.querySelector('.controller-visual-icon')!).color,
      caption: getComputedStyle(node.querySelector('.controller-visual-caption')!).color,
    }));
    assert.equal(alarmColors.icon, alarmColors.caption, 'Alarm icon and text share the red tone');
    const channels = alarmColors.icon.match(/[\d.]+/g)!.map(Number);
    assert.ok(channels[0] > channels[1] && channels[0] > channels[2], 'Alarm tone is red');
    const reedAlarmColor = await row(webOnlyZone!)
      .locator('.controller-visual-icon')
      .evaluate((node) => getComputedStyle(node).color);
    assert.equal(reedAlarmColor, alarmColors.icon, 'Active reed keeps its door icon in red');
    for (const [width, name] of [
      [1280, 'desktop'],
      [390, 'mobile'],
    ] as const) {
      await page.setViewportSize({ width, height: 1000 });
      await page.screenshot({
        path: path.join(artifacts, `security-alarm-${name}.png`),
        fullPage: true,
        animations: 'disabled',
      });
    }
    await page.setViewportSize({ width: 1280, height: 1000 });
    await post('/__simulator/security-zone', { id: webOnlyZone, active: false });
    await settled(() => zoneState().available && !zoneState().active && zoneState().latched);
    await page.waitForFunction((id) => {
      const indicator = document.querySelector<HTMLElement>(
        `[data-security-id="${id}"] [data-security-visual]`,
      );
      return (
        indicator?.dataset.state === 'error' &&
        indicator.querySelector('.controller-visual-caption')?.textContent === 'Сработал ранее'
      );
    }, webOnlyZone);
    assert.equal(alarm().sirenActual, true);
    await arm(false);
    assert.equal(zoneState().latched, false);
    await page.waitForFunction((id) => {
      const indicator = document.querySelector<HTMLElement>(
        `[data-security-id="${id}"] [data-security-visual]`,
      );
      return (
        indicator?.dataset.state === 'on' &&
        indicator.querySelector('.controller-visual-caption')?.textContent === 'Норма'
      );
    }, webOnlyZone);
    await page.locator('#security-siren').selectOption('');
    await save();
    await settled(() => alarm().readyToArm);
    await arm(true);
    await post('/__simulator/security-zone', { id: webOnlyZone, active: true });
    await settled(() => alarm().phase === 'alarm');
    assert.equal(alarm().sirenActual, null, 'Visual-only alarm does not invent a siren output');
    await arm(false);
    await post('/__simulator/security-zone', { id: webOnlyZone, active: false });
    await page.locator(`[data-security-remove="${webOnlyZone}"]`).click();
    await save();
    await toggleModule('#security-enabled');
    await page.locator('#security-reader').selectOption('sens-0/8');
    await page.locator('#security-siren').selectOption('rly-0/16');
    await page.locator('#security-exit-delay').fill('0');
    await page.locator('#security-exit-delay').dispatchEvent('change');
    await page.locator('#security-entry-delay').fill('3');
    await page.locator('#security-entry-delay').dispatchEvent('change');
    const reed = await add('Входная дверь', 'in-0/16', 'reed', true);
    const motion = await add('Движение', 'in-0/15', 'motion');
    const windowZone = await add('Окно', 'in-0/14', 'window');
    const hatch = await add('Люк', 'in-0/13', 'hatch');
    const reedVariants = [
      [windowZone, 'window'],
      [hatch, 'hatch'],
    ];
    assert.equal(
      await row(reed!).evaluate((node) =>
        node.firstElementChild!.hasAttribute('data-security-visual'),
      ),
      true,
    );
    assert.equal(await row(reed!).locator('use').first().getAttribute('href'), '#visual-door');
    assert.equal(await row(motion!).locator('use').first().getAttribute('href'), '#visual-motion');
    for (const [id, type] of reedVariants) {
      assert.equal(
        await row(id!).locator('[data-security-visual] use').getAttribute('href'),
        `#visual-${type}`,
      );
      assert.equal(
        await row(id!).locator('.socket-number use').getAttribute('href'),
        `#icon-${type}`,
      );
    }
    await post('/__simulator/ibutton', { address: demoKeys[0], present: true });
    await page.locator('#security-key-scan').click();
    await page
      .locator(`#security-key-address option[value="${demoKeys[0]}"]`)
      .waitFor({ state: 'attached' });
    await page.locator('#security-key-name').fill('Семья');
    await page.locator('#security-key-address').selectOption(demoKeys[0]);
    // Older PLCs may include addresses from the previous scan alongside a read error.
    await page.route(
      '**/controllers/security/scan',
      (route) =>
        route.fulfill({
          json: { busy: false, complete: true, addresses: [demoKeys[0]], error: 'Ошибка чтения' },
        }),
      { times: 1 },
    );
    await page.locator('#security-key-scan').click();
    await page.locator('#security-key-scan-status').filter({ hasText: 'Ошибка чтения' }).waitFor();
    assert.equal(await page.locator('#security-key-address option').count(), 1);
    assert.equal(await page.locator('#security-key-add').isDisabled(), true);
    await page.locator('#security-key-scan').click();
    await page.locator('#security-key-address').selectOption(demoKeys[0]);
    await page.locator('#security-key-add').click();
    assert.equal(await page.locator('[data-security-key-remove]').count(), 1);
    await save();
    const enabled = page.waitForResponse(
      (response) =>
        response.url().endsWith('/controllers/security') && response.request().method() === 'POST',
    );
    await page.locator('#security-enabled').click();
    assert.equal((await enabled).status(), 200);
    await settled(() => alarm().readyToArm);
    await page.waitForFunction(
      () => !document.querySelector<HTMLButtonElement>('[data-security-armed]')!.disabled,
    );
    mock.controllers.setSecurityReaderFault('Считыватель недоступен');
    await arm(true);
    assert.equal(alarm().phase, 'armed', 'Reader failure does not block web arming');
    await arm(false);
    mock.controllers.setSecurityReaderFault('');
    assert.equal(
      alarm().items.find((item: Fixture) => item.id === reed).inputLevel,
      false,
      'Closed reed is LOW and normal',
    );
    assert.equal(
      alarm().items.find((item: Fixture) => item.id === motion).inputLevel,
      true,
      'Open motion contact is HIGH and normal',
    );
    for (const [id, type] of reedVariants) {
      const state = () => alarm().items.find((item: Fixture) => item.id === id);
      assert.equal(state().sensorType, type);
      assert.equal(state().inputLevel, false);
      await post('/__simulator/security-zone', { id, active: true });
      await settled(() => state().active);
      assert.equal(state().inputLevel, true);
      assert.equal(state().latched, false);
      await row(id!).locator('[data-security-visual][data-state="error"]').waitFor();
      await post('/__simulator/security-zone', { id, active: false });
      await row(id!).locator('[data-security-visual][data-state="on"]').waitFor();
    }
    await arm(true);
    assert.equal(alarm().phase, 'armed');
    assert.equal(
      (await post('/controllers/security/scan', { portId: 'sens-0/8', refresh: true })).status(),
      409,
      'Enrollment rejected while armed',
    );
    await post('/__simulator/security-zone', { id: reed, active: true });
    await settled(() => alarm().phase === 'entry_delay');
    assert.equal(alarm().sirenActual, false);
    await post('/__simulator/security-zone', { id: reed, active: false });
    mock.controllers.advanceSecurityTime(3500);
    await settled(() => alarm().phase === 'alarm');
    assert.equal(
      alarm().sirenActual,
      true,
      'Closing delayed entry does not cancel alarm countdown',
    );
    const latchedIds = (snapshot: Fixture) =>
      snapshot.items.filter((item: Fixture) => item.latched).map(({ id }: Fixture) => id);
    assert.deepEqual(latchedIds(alarm()), [reed]);
    await post('/__simulator/security-zone', { id: motion, active: true });
    await settled(() => alarm().items.find((item: Fixture) => item.id === motion).latched);
    await post('/__simulator/security-zone', { id: motion, active: false });
    for (const [id] of reedVariants) {
      await post('/__simulator/security-zone', { id, active: true });
      await settled(() => alarm().items.find((item: Fixture) => item.id === id).latched);
      await post('/__simulator/security-zone', { id, active: false });
      await row(id!).getByText('Сработал ранее', { exact: true }).waitFor();
    }
    await settled(() => alarm().items.every((item: Fixture) => item.available && !item.active));
    mock.controllers.reboot();
    assert.equal(alarm().armed, true);
    assert.equal(alarm().triggered, true);
    assert.equal(alarm().sirenActual, true, 'Latched alarm is restored at reboot');
    assert.deepEqual(latchedIds(alarm()), [reed, motion, windowZone, hatch]);
    const diskRestart = createMock({ statePath });
    try {
      const rebooted = diskRestart.security.snapshot();
      assert.equal(rebooted.armed, true);
      assert.equal(rebooted.triggered, true);
      assert.equal(
        rebooted.sirenActual,
        true,
        'A new simulator process restores the durable alarm',
      );
      assert.deepEqual(latchedIds(rebooted), [reed, motion, windowZone, hatch]);
    } finally {
      diskRestart.controllers.close();
    }
    await post('/__simulator/ibutton', { present: false });
    mock.controllers.advanceSecurityTime(31000);
    mock.controllers.advanceSecurityTime(200);
    await post('/__simulator/ibutton', { address: demoKeys[0], present: true });
    mock.controllers.advanceSecurityTime(200);
    await settled(() => !alarm().armed);
    assert.equal(alarm().sirenActual, false);
    assert.deepEqual(latchedIds(alarm()), []);
    mock.controllers.advanceSecurityTime(10000);
    assert.equal(alarm().armed, false, 'Held authorized key never toggles repeatedly');
    await post('/__simulator/ibutton', { present: false });
    mock.controllers.advanceSecurityTime(200);
    mock.controllers.advanceSecurityTime(200);
    await post('/__simulator/ibutton', { address: demoKeys[1], present: true });
    mock.controllers.advanceSecurityTime(200);
    assert.equal(alarm().armed, false, 'Unknown key ignored');
    await post('/__simulator/ibutton', { present: false });
    mock.controllers.advanceSecurityTime(200);
    mock.controllers.advanceSecurityTime(200);
    await post('/__simulator/ibutton', { address: demoKeys[0], present: true });
    mock.controllers.advanceSecurityTime(200);
    await settled(() => alarm().armed);
    assert.equal(alarm().phase, 'armed', 'Known key arms after a released contact');
    assert.deepEqual(latchedIds(alarm()), []);
    await post('/__simulator/security-zone', { id: reed, active: true });
    await settled(() => alarm().phase === 'entry_delay');
    assert.equal(alarm().triggered, true, 'Intrusion is durable before the entry grace expires');
    assert.equal(alarm().sirenActual, false, 'Entry grace holds the siren OFF');
    await post('/__simulator/security-zone', { id: reed, active: false });
    await settled(() => alarm().items.every((item: Fixture) => item.available && !item.active));
    mock.controllers.reboot();
    assert.equal(alarm().phase, 'alarm', 'A reboot cannot grant a new entry grace after intrusion');
    assert.equal(alarm().sirenActual, true);
    await arm(false);
    await arm(true);
    await post('/__simulator/security-zone', { id: motion, active: true });
    await settled(() => alarm().triggered);
    assert.equal(alarm().sirenActual, true, 'Motion contact closing causes immediate alarm');
    await page.waitForFunction(
      (id) =>
        document.querySelector<HTMLElement>(`[data-security-id="${id}"] [data-security-visual]`)
          ?.dataset.state === 'error',
      motion,
    );
    assert.equal(
      await row(motion!).locator('[data-security-visual] use').getAttribute('href'),
      '#visual-motion',
    );
    assert.equal(
      await row(motion!).locator('.controller-visual-caption').textContent(),
      'Сработка',
    );
    const motionAlarmColor = await row(motion!)
      .locator('.controller-visual-icon')
      .evaluate((node) => getComputedStyle(node).color);
    assert.equal(motionAlarmColor, alarmColors.icon, 'Active motion keeps its motion icon in red');
    await arm(false);
    await post('/__simulator/security-zone', { id: motion, active: false });
    await settled(() => alarm().items.every((item: Fixture) => item.available && !item.active));
    await page.locator('#security-exit-delay').fill('2');
    await page.locator('#security-exit-delay').dispatchEvent('change');
    await save();
    await arm(true);
    assert.equal(alarm().phase, 'exit_delay');
    await post('/__simulator/security-zone', { id: reed, active: true });
    await settled(() => alarm().items.find((item: Fixture) => item.id === reed).active);
    assert.equal(alarm().items.find((item: Fixture) => item.id === reed).latched, false);
    assert.equal(alarm().triggered, false, 'Exit grace tolerates active healthy zones');
    await post('/__simulator/security-zone', { id: reed, active: false });
    await settled(() => alarm().items.every((item: Fixture) => item.available && !item.active));
    mock.controllers.advanceSecurityTime(2500);
    assert.equal(alarm().phase, 'armed');
    assert.equal(alarm().items.find((item: Fixture) => item.id === reed).latched, false);
    mock.controllers.reboot();
    assert.equal(alarm().phase, 'armed', 'Armed reboot does not create another free exit period');
    await arm(false);
    await page.locator('#security-back').click();
    await page.locator('#sockets-open').click();
    await page.locator('#sockets-add').click();
    const socket = await page.locator('[data-socket-id]').last().getAttribute('data-socket-id');
    assert.equal(
      await page
        .locator(
          `[data-socket-id="${socket}"] [data-socket-field="relayId"] option[value="rly-0/16"]`,
        )
        .isDisabled(),
      true,
      'Siren relay is reserved',
    );
    assert.equal(
      await page
        .locator(
          `[data-socket-id="${socket}"] [data-socket-field="inputId"] option[value="in-0/16"]`,
        )
        .isDisabled(),
      true,
      'Alarm input is reserved',
    );
    await page.locator(`[data-socket-remove="${socket}"]`).click();
    await page.locator('#sockets-back').click();
    await page.locator('#meteo-open').click();
    await page.locator('#meteo-add').click();
    const meteo = await page.locator('[data-meteo-id]').last().getAttribute('data-meteo-id');
    assert.equal(
      await page
        .locator(`[data-meteo-id="${meteo}"] [data-meteo-field="portId"] option[value="sens-0/8"]`)
        .isDisabled(),
      true,
      'iButton port is exclusive',
    );
    assert.equal(
      (await post('/controllers/meteo/scan', { portId: 'sens-0/8', refresh: true })).status(),
      409,
      'Direct OneWire scan cannot use the saved reader port',
    );
    await page.locator(`[data-meteo-remove="${meteo}"]`).click();
    await page.locator('#meteo-back').click();
    await page.locator('#security-open').click();
    for (const [width, name] of [
      [1280, 'desktop'],
      [390, 'mobile'],
      [320, 'narrow'],
    ] as const) {
      await page.setViewportSize({ width, height: 1000 });
      await page.screenshot({
        path: path.join(artifacts, `security-${name}.png`),
        fullPage: true,
        animations: 'disabled',
      });
      assert.equal(
        await page.evaluate(() => document.documentElement.scrollWidth > innerWidth),
        false,
        `No overflow at ${width}`,
      );
    }
    // Hold each transient reader state across a browser poll without relying on contact timing.
    const endpoint = /\/api\/v1\/controllers(?:\/security)?$/;
    const status = page.locator('#security-reader-status');
    const lastError = page.locator('#security-key-error');
    const reader = {
      available: true,
      present: true,
      error: '',
      waitingForRelease: false as boolean | undefined,
    };
    let lastKeyError = '';
    let enrollmentRemainingSeconds = 0;
    await page.route(endpoint, async (route) => {
      const response = await route.fetch();
      const json = await response.json();
      Object.assign(json.security ?? json, {
        reader,
        lastKeyError,
        enrollmentRemainingSeconds,
        hubSync: { version: 1, connected: false, busy: false },
      });
      await route.fulfill({ response, json });
    });
    await status.filter({ hasText: 'Считывается ключ' }).waitFor();
    assert.match((await status.textContent())!, /автономно/);
    reader.waitingForRelease = true;
    lastKeyError = 'Неизвестный ключ iButton';
    await status.filter({ hasText: 'Уберите ключ' }).waitFor();
    await lastError.filter({ hasText: lastKeyError }).waitFor();
    reader.error = 'Приложите только один iButton';
    await status.filter({ hasText: reader.error }).waitFor();
    assert.equal(await status.getAttribute('class'), 'field-error');
    reader.error = lastKeyError = '';
    enrollmentRemainingSeconds = 15;
    await status.filter({ hasText: 'Добавление ключа' }).waitFor();
    assert.equal(await lastError.isVisible(), false);
    reader.waitingForRelease = undefined;
    enrollmentRemainingSeconds = 0;
    await status.filter({ hasText: 'Ключ приложен' }).waitFor();
    await page.unroute(endpoint);
    const exported = await (await context.request.get(url + '/api/v1/config/backup')).json();
    assert.equal(exported.version, 10);
    const invalidRestore = JSON.parse(JSON.stringify(exported.controllers));
    invalidRestore.security = {
      ...invalidRestore.security,
      enabled: false,
      armed: true,
      triggered: true,
    };
    assert.ok(
      mock.controllers.validateRestore(invalidRestore),
      'A disabled module cannot restore armed/alarm flags',
    );
    assert.equal(exported.controllers.security.keys[0].address, demoKeys[0]);
    const sensorTypes = ['reed', 'motion', 'window', 'hatch'];
    assert.deepEqual(
      exported.controllers.security.items.map(({ sensorType }: Fixture) => sensorType),
      sensorTypes,
    );
    assert.equal(mock.controllers.validateRestore(exported.controllers), '');
    const disk = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    assert.equal(disk.version, 10);
    assert.equal(disk.controllers.security.keys.length, 1);
    assert.deepEqual(
      disk.controllers.security.items.map(({ sensorType }: Fixture) => sensorType),
      sensorTypes,
    );
    await page.locator('#tab-system').click();
    await page.locator('#config-backup-file').setInputFiles({
      name: 'security-zones.json',
      mimeType: 'application/json',
      buffer: Buffer.from(JSON.stringify(exported)),
    });
    await page.locator('#config-backup-preview').waitFor();
    assert.match((await page.locator('#config-backup-security').textContent())!, /4 датчиков/);

    // The confirmed master switch also disarms a live alarm before releasing the siren relay.
    await page.locator('#tab-controllers').click();
    if (!(await page.locator('#security-view').isVisible()))
      await page.locator('#security-open').click();
    await arm(true);
    mock.controllers.advanceSecurityTime(2500);
    await post('/__simulator/security-zone', { id: motion, active: true });
    await settled(() => alarm().triggered && alarm().sirenActual);
    const [confirmation] = await Promise.all([
      page.waitForEvent('dialog'),
      toggleModule('#security-enabled'),
    ]);
    assert.equal(confirmation.type(), 'confirm');
    assert.match(confirmation.message(), /iButton/);
    assert.deepEqual(mock.security.exportSettings(), emptySecurity);
    const resources = mock.controllers.resources();
    for (const id of ['rly-0/16', 'sens-0/8', 'in-0/16', 'in-0/15', 'in-0/14', 'in-0/13'])
      assert.equal(resources.find((port: Fixture) => port.id === id).ownerController, null);
    const outputs = mock.hardware.snapshot().relays;
    assert.equal(outputs.find((relay: Fixture) => relay.id === 'rly-0/16')?.value, false);
    await page.locator('#security-empty').waitFor();
    assert.equal(await page.locator('#security-siren').inputValue(), '');
    assert.equal(await page.locator('#security-reader').inputValue(), '');
    assert.equal(await page.locator('[data-security-key-remove]').count(), 0);
    assert.deepEqual(errors, []);
  } finally {
    await context.close();
    mock.controllers.close();
    mock.server.closeAllConnections();
    await new Promise((resolve) => mock.server.close(resolve));
    fs.rmSync(directory, { recursive: true, force: true });
  }
  console.log(
    'FCPLCn security checks passed: independent module enable/arming, key discovery/allowlist/one-touch, distinct door/window/hatch/motion visuals, NC/NO zone polarity, entry/exit timing, latched alarm/reboot, resource exclusivity, backup, responsive layout and confirmed reset during an alarm.',
  );
}
module.exports = { checkAlarmRetry, checkSecurity };
