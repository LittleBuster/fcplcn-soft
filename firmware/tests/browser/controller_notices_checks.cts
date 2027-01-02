/**
 * @file controller_notices_checks.cts
 * @brief Check replacement, expiry and session isolation of controller action notifications.
 */
'use strict';
import type { Browser, Page } from 'playwright-core';
const assert: typeof import('node:assert/strict') = require('node:assert/strict');
const path: typeof import('node:path') = require('node:path');

/** @brief Exercise visible acknowledgements across modules using a controlled browser clock. */
async function checkControllerNotices({
  browser,
  createMock,
  artifacts,
}: {
  browser: Browser;
  createMock: import('../../simulator/service.cts').CreateMock;
  artifacts: string;
}) {
  const mock = createMock();
  const context = await browser.newContext({
    viewport: { width: 1280, height: 1000 },
    reducedMotion: 'reduce',
  });
  const page = await context.newPage();
  page.setDefaultTimeout(10000);
  const errors: (string | Error)[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('dialog', (dialog) => dialog.accept());
  await page.clock.install();
  await new Promise<void>((resolve) => mock.server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${(mock.server.address() as import('node:net').AddressInfo).port}`;
  const toast = page.locator('#action-toast');
  const toastText = toast.locator('#action-toast-text');
  /** @brief Sign into the isolated PLC service before opening its configuration panels. */
  async function login() {
    await page.locator('#login-form button').click();
    await page.locator('#app-view').waitFor({ state: 'visible' });
    await page.locator('#tab-controllers').click();
    // Measure the settled grid after the first snapshot has rendered optional controllers.
    await page.locator('#lights-tile-enabled:enabled').waitFor({ state: 'visible' });
  }
  /** @brief Switch the module and wait for its updated view. */
  async function toggleModule(id: string, status = 200) {
    const response = page.waitForResponse(
      (response) =>
        response.url().endsWith(`/api/v1/controllers/${id}`) &&
        response.request().method() === 'POST',
    );
    await page.locator(`#${id}-tile-enabled`).click();
    assert.equal((await response).status(), status);
    await toast.waitFor({ state: 'visible' });
    assert.equal(await page.locator(`#${id}-notice`).isVisible(), false);
    return toastText.textContent();
  }
  /** @brief Advance the simulated timer to observe notice expiry. */
  async function advance(milliseconds: number) {
    await page.clock.fastForward(milliseconds);
    // Let a real aggregate response complete, so polling also exercises notification rendering.
    const response = page.waitForResponse(
      (response) =>
        response.url().endsWith('/api/v1/controllers') && response.request().method() === 'GET',
    );
    await page.clock.fastForward(1000);
    await response;
  }
  try {
    await page.goto(url);
    await login();
    await page.clock.pauseAt((await page.evaluate(() => Date.now())) + 1000);

    const anchor = page.locator('#tab-controllers');
    const before = await anchor.boundingBox();
    const pageHeight = await page.evaluate(() => document.documentElement.scrollHeight);
    assert.match((await toggleModule('sockets'))!, /Розетки/);
    assert.deepEqual(await anchor.boundingBox(), before, 'Showing feedback preserves layout');
    assert.equal(await page.evaluate(() => document.documentElement.scrollHeight), pageHeight);
    const fixed = await toast.evaluate((element) => ({
      bottom: innerHeight - element.getBoundingClientRect().bottom,
      position: getComputedStyle(element).position,
    }));
    assert.deepEqual(fixed, { bottom: 16, position: 'fixed' });
    await page.clock.fastForward(2500);
    assert.match((await toggleModule('lights'))!, /Свет/);
    await page.clock.fastForward(1600);
    assert.match((await toastText.textContent())!, /Свет/);
    await page.clock.fastForward(2500);
    assert.equal(
      await toast.isVisible(),
      false,
      'Successful acknowledgements expire after four seconds',
    );

    assert.match((await toggleModule('thermostats'))!, /Термостат/);
    await page.locator('#thermostats-open').click();
    assert.match((await toastText.textContent())!, /Термостат/);
    await page.locator('#thermostats-back').click();
    assert.match((await toastText.textContent())!, /Термостат/);
    await advance(4500);
    assert.equal(
      await toast.isVisible(),
      false,
      'Polling cannot resurrect an expired acknowledgement',
    );

    mock.setLightsFaults({ save: 'Test controller save failed' });
    assert.match((await toggleModule('lights', 503))!, /Test controller save failed/);
    await advance(5000);
    assert.match((await toastText.textContent())!, /Test controller save failed/);
    await toast.getByRole('button', { name: 'Закрыть уведомление' }).click();
    await page.locator('#thermostats-open').click();
    await page.locator('#thermostats-back').click();
    await advance(2000);
    assert.equal(
      await toast.isVisible(),
      false,
      'Navigation and polling cannot restore a dismissed error',
    );
    assert.match((await toggleModule('lights', 503))!, /Test controller save failed/);
    mock.setLightsFaults({ save: '' });
    assert.match((await toggleModule('sockets'))!, /Розетки/);
    if (artifacts)
      await page.screenshot({
        path: path.join(artifacts, 'controller-notices.png'),
        animations: 'disabled',
        fullPage: true,
      });

    await page.clock.fastForward(2500);
    await page.locator('#logout').click();
    await page.locator('#login-view').waitFor({ state: 'visible' });
    await login();
    assert.equal(
      await toast.isVisible(),
      false,
      'A new session starts without previous action messages',
    );
    assert.match((await toggleModule('lights'))!, /Свет/);
    await page.clock.fastForward(1600);
    assert.equal(
      await toast.isVisible(),
      true,
      'A timer from the prior session cannot clear a new acknowledgement',
    );
    await advance(2500);
    assert.equal(await toast.isVisible(), false);
    await checkControllerOutage(page, artifacts);
    assert.deepEqual(errors, []);
    console.log(
      'FCPLCn controller notice checks passed: layout, expiry, replacement, dismissal, session isolation, deduplicated timeouts and draft recovery.',
    );
  } finally {
    await context.close();
    mock.controllers.close();
    mock.server.closeAllConnections();
    await new Promise((resolve) => mock.server.close(resolve));
  }
}

/** A failed aggregate read must not produce an alert per module or discard local edits. */
async function checkControllerOutage(page: Page, artifacts: string) {
  const controllers = '**/api/v1/controllers';
  const status = '**/api/v1/status';
  const alert = page.locator('#controllers-error');
  const toast = page.locator('#action-toast');
  const field = page.locator('#sockets-items [data-socket-name]').last();
  await page.locator('#sockets-open').click();
  await page.locator('#sockets-add').click();
  await field.fill('Черновик розетки');
  await page.locator('#sockets-back').click();

  // The status warning can already be visible when the controller request fails.
  await page.route(status, (route) => route.abort());
  await page.clock.fastForward(5000);
  await toast.getByText(/Нет связи с контроллером/).waitFor();
  await page.route(controllers, (route) => route.abort());
  await page.clock.fastForward(1100);
  await alert.waitFor();
  await toast.waitFor({ state: 'hidden' });
  assert.equal(await page.locator('#panel-controllers > [role="alert"]:visible').count(), 1);
  assert.match((await alert.textContent())!, /Нет связи с контроллером/);
  const original = await alert.evaluateHandle((element) => element.firstChild);
  const retry = page.waitForEvent('requestfailed', (r) => r.url().endsWith('/api/v1/controllers'));
  await page.clock.fastForward(5000);
  await retry;
  await page.locator('#lights-open').click();
  await page.locator('#lights-reload').click();
  await page.locator('#lights-reload:enabled').waitFor();
  assert.equal(await toast.isVisible(), false, 'Manual refresh uses the same outage message');
  await page.locator('#lights-back').click();
  await page.locator('#sockets-open').click();
  assert.equal(
    await alert.evaluate((element, node) => element.firstChild === node, original),
    true,
  );
  assert.equal(await toast.isVisible(), false);
  await original.dispose();

  // Let the real fetch deadline expire with the module editor still open.
  await page.unroute(controllers);
  await page.route(controllers, () => {}, { times: 2 });
  const pending = page.waitForRequest(controllers);
  await page.clock.fastForward(1100);
  await pending;
  await page.clock.fastForward(10001);
  await alert.getByText(/Контроллер не ответил вовремя/).waitFor();
  await page.locator('#sockets-back').click();
  assert.equal(await toast.isVisible(), false);
  assert.equal(
    await page
      .getByText(/Контроллер не ответил вовремя/)
      .filter({ visible: true })
      .count(),
    1,
  );
  if (artifacts)
    await page.screenshot({
      path: path.join(artifacts, 'controllers-timeout.png'),
      animations: 'disabled',
    });

  // The status endpoint alone coming back cannot confirm a successful controller refresh.
  await page.unroute(status);
  const secondRequest = page.waitForRequest(controllers);
  await page.clock.fastForward(5000);
  await secondRequest;
  await page.locator('#connection-badge').getByText('На связи').waitFor();
  assert.equal(await alert.isVisible(), true);
  assert.equal(await toast.isVisible(), false);
  await page.clock.fastForward(10001);
  await page.clock.fastForward(1100);
  await alert.waitFor({ state: 'hidden' });
  await page.locator('#sockets-open').click();
  assert.equal(await field.inputValue(), 'Черновик розетки');
  assert.equal(await page.locator('#sockets-save').isEnabled(), true);
}

module.exports = { checkControllerNotices };
