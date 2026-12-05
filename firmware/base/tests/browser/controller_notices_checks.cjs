/**
 * @file controller_notices_checks.cjs
 * @brief Check replacement, expiry and session isolation of controller action notifications.
 */
'use strict';
const assert = require('node:assert/strict');
const path = require('node:path');

/** @brief Exercise visible acknowledgements across modules using a controlled browser clock. */
async function checkControllerNotices({ browser, createMock, artifacts }) {
  const mock = createMock();
  const context = await browser.newContext({
    viewport: { width: 1280, height: 1000 },
    reducedMotion: 'reduce',
  });
  const page = await context.newPage();
  page.setDefaultTimeout(10000);
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.clock.install();
  await new Promise((resolve) => mock.server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${mock.server.address().port}`;
  const toast = page.locator('#action-toast');
  const toastText = toast.locator('#action-toast-text');
  async function login() {
    await page.locator('#login-form button').click();
    await page.locator('#app-view').waitFor({ state: 'visible' });
    await page.locator('#tab-controllers').click();
    // Measure the settled grid after the first snapshot has rendered optional controllers.
    await page.locator('#lights-tile-enabled:enabled').waitFor({ state: 'visible' });
  }
  async function toggleModule(id, status = 200) {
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
  async function advance(milliseconds) {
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
    assert.match(await toggleModule('sockets'), /Розетки/);
    assert.deepEqual(await anchor.boundingBox(), before, 'Showing feedback preserves layout');
    assert.equal(await page.evaluate(() => document.documentElement.scrollHeight), pageHeight);
    const fixed = await toast.evaluate((element) => ({
      bottom: innerHeight - element.getBoundingClientRect().bottom,
      position: getComputedStyle(element).position,
    }));
    assert.deepEqual(fixed, { bottom: 16, position: 'fixed' });
    await page.clock.fastForward(2500);
    assert.match(await toggleModule('lights'), /Свет/);
    await page.clock.fastForward(1600);
    assert.match(await toastText.textContent(), /Свет/);
    await page.clock.fastForward(2500);
    assert.equal(
      await toast.isVisible(),
      false,
      'Successful acknowledgements expire after four seconds',
    );

    assert.match(await toggleModule('thermostats'), /Термостат/);
    await page.locator('#thermostats-open').click();
    assert.match(await toastText.textContent(), /Термостат/);
    await page.locator('#thermostats-back').click();
    assert.match(await toastText.textContent(), /Термостат/);
    await advance(4500);
    assert.equal(
      await toast.isVisible(),
      false,
      'Polling cannot resurrect an expired acknowledgement',
    );

    mock.setLightsFaults({ save: 'Test controller save failed' });
    assert.match(await toggleModule('lights', 503), /Test controller save failed/);
    await advance(5000);
    assert.match(await toastText.textContent(), /Test controller save failed/);
    await toast.getByRole('button', { name: 'Закрыть уведомление' }).click();
    await page.locator('#thermostats-open').click();
    await page.locator('#thermostats-back').click();
    await advance(2000);
    assert.equal(
      await toast.isVisible(),
      false,
      'Navigation and polling cannot restore a dismissed error',
    );
    assert.match(await toggleModule('lights', 503), /Test controller save failed/);
    mock.setLightsFaults({ save: '' });
    assert.match(await toggleModule('sockets'), /Розетки/);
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
    assert.match(await toggleModule('lights'), /Свет/);
    await page.clock.fastForward(1600);
    assert.equal(
      await toast.isVisible(),
      true,
      'A timer from the prior session cannot clear a new acknowledgement',
    );
    await advance(2500);
    assert.equal(await toast.isVisible(), false);
    assert.deepEqual(errors, []);
    console.log(
      'FCPLCn controller notice checks passed: fixed bottom placement, stable layout, expiry, replacement, dismissal, polling and session isolation.',
    );
  } finally {
    await context.close();
    mock.controllers.close();
    mock.server.closeAllConnections();
    await new Promise((resolve) => mock.server.close(resolve));
  }
}

module.exports = { checkControllerNotices };
