/**
 * @file ui_test.cts
 * @brief Serve isolated API fixtures and exercise the shipped browser UI with Playwright.
 */
'use strict';
import type { Browser, Locator, Page } from 'playwright-core';
import type { SimRecord as Fixture } from '../../simulator/model.ts';

// Exercise the shipped browser assets against an HTTP mock of the API contract.
// The production config/model code is covered independently by test-base-config.
const fs: typeof import('node:fs') = require('node:fs');
const path: typeof import('node:path') = require('node:path');
const assert: typeof import('node:assert/strict') = require('node:assert/strict');
const { createMock, defaultProfiles } = require('../../simulator/service.cts');
const {
  canonicalBoardId,
  legacyBoardId,
  waveshareLcd4BoardId,
} = require('../../simulator/board_profiles_mock.cts');

const repository = path.resolve(__dirname, '../../..');
const artifacts = path.join(__dirname, '.artifacts');
const product = JSON.parse(fs.readFileSync(path.join(repository, 'config/product.json'), 'utf8'));

/** @brief Select a nested network page using its stable view identifier. */
async function openNetwork(page: Page, view: string) {
  await page.locator('#tab-network').click();
  const back = page.locator('[data-network-back]:visible');
  if (await back.count()) await back.first().click();
  await page.locator(`#network-open-${view}`).click();
  await page.locator(`#panel-${view}`).waitFor({ state: 'visible' });
}

/** @brief Exercise delayed replies at bootstrap, draft editing, and session boundaries. */
async function checkAsyncLifecycle(browser: Browser) {
  const mock = createMock();
  await new Promise<void>((resolve) => mock.server.listen(0, '127.0.0.1', resolve));
  const context = await browser.newContext();
  const page = await context.newPage();
  const deferred = () => {
    let resolve!: () => void;
    const promise = new Promise<void>((done) => {
      resolve = done;
    });
    return { promise, resolve };
  };
  const bootstrapSeen = deferred(),
    bootstrapRelease = deferred();
  const releases = [bootstrapRelease];
  let holdBootstrap = true,
    heldSave: { seen: ReturnType<typeof deferred>; release: ReturnType<typeof deferred> } | null =
      null;
  const settled = () =>
    page.evaluate(
      () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))),
    );
  try {
    const apiUrl = `http://127.0.0.1:${(mock.server.address() as import('node:net').AddressInfo).port}/api/v1`;
    const discovery = await context.request.get(`${apiUrl}/discovery`);
    const identity = {
      protocol: 1,
      product: product.name,
      deviceId: 'fcplcn-test',
      name: product.name,
      boardId: canonicalBoardId,
      boardName: 'FCPLCN-161608-1v0',
    };
    assert.equal(discovery.status(), 200);
    assert.deepEqual(await discovery.json(), { ...identity, configured: false });
    assert.equal((await context.request.get(`${apiUrl}/status`)).status(), 401);
    assert.equal((await context.request.get(`${apiUrl}/config`)).status(), 401);
    await page.route('**/api/v1/config', async (route) => {
      const request = route.request();
      if (request.method() === 'GET' && holdBootstrap) {
        holdBootstrap = false;
        const response = await route.fetch();
        bootstrapSeen.resolve!();
        await bootstrapRelease.promise;
        return route.fulfill({ response });
      }
      if (request.method() === 'POST' && heldSave) {
        const hold = heldSave;
        heldSave = null;
        const response = await route.fetch();
        hold.seen.resolve();
        await hold.release.promise;
        return route.fulfill({ response });
      }
      return route.continue();
    });
    await page.goto(
      `http://127.0.0.1:${(mock.server.address() as import('node:net').AddressInfo).port}`,
    );
    await bootstrapSeen.promise;
    await page.locator('#login-form button').click();
    await page.locator('#app-view').waitFor({ state: 'visible' });
    const bootstrapResponse = page.waitForResponse(
      (response) => response.url().endsWith('/api/v1/config') && response.status() === 401,
    );
    bootstrapRelease.resolve!();
    await bootstrapResponse;
    await settled();
    assert.equal(
      await page.locator('#app-view').isVisible(),
      true,
      'Obsolete bootstrap 401 cannot end the successful login',
    );
    const invalidPatch = JSON.parse(
      `{"baseRevision":${mock.config.revision},"wifi":{"__proto__":{"fcplcnTestPollution":true}}}`,
    );
    assert.equal(
      (
        await page.request.post(
          `http://127.0.0.1:${(mock.server.address() as import('node:net').AddressInfo).port}/api/v1/config`,
          {
            data: invalidPatch,
          },
        )
      ).status(),
      400,
    );
    assert.equal(
      Object.hasOwn(Object.prototype, 'fcplcnTestPollution'),
      false,
      'Unknown patch keys cannot mutate shared prototypes',
    );
    assert.equal(
      (await page.request.get(`${apiUrl}/logout`)).status(),
      404,
      'Read requests cannot end a session',
    );
    assert.equal((await page.request.get(`${apiUrl}/config`)).status(), 200);
    assert.equal(
      (
        await page.request.post(`${apiUrl}/user`, { data: { currentPassword: '', username: '' } })
      ).status(),
      400,
    );
    const cookie = (await context.cookies()).find((entry) => entry.name === 'session');
    assert.equal(
      (
        await page.request.get(`${apiUrl}/config`, {
          headers: { Cookie: `session=${cookie!.value}-suffix` },
        })
      ).status(),
      401,
      'Cookie tokens must match exactly',
    );

    await page.locator('#tab-hub').click();
    await page.locator('#linux-host').fill('saved-hub.local');
    const editSave = { seen: deferred(), release: deferred() };
    releases.push(editSave.release);
    heldSave = editSave;
    await page.locator('#hub-form button[type=submit]').click();
    await editSave.seen.promise;
    await page.locator('#linux-host').fill('newer-draft.local');
    const firstResponse = page.waitForResponse(
      (response) =>
        response.url().endsWith('/api/v1/config') && response.request().method() === 'POST',
    );
    editSave.release.resolve!();
    await firstResponse;
    await settled();
    assert.equal(mock.config.linux.host, 'saved-hub.local');
    const discovered = await fetch(`${apiUrl}/discovery`);
    assert.deepEqual(await discovered.json(), { ...identity, configured: true });
    assert.equal(
      await page.locator('#linux-host').inputValue(),
      'newer-draft.local',
      'Edits made during save remain a draft',
    );
    assert.match((await page.locator('[data-save-state="hub"]').textContent())!, /несохранённые/);
    const secondResponse = page.waitForResponse(
      (response) =>
        response.url().endsWith('/api/v1/config') && response.request().method() === 'POST',
    );
    await page.locator('#hub-form button[type=submit]').click();
    assert.equal((await secondResponse).status(), 200);
    await page.waitForFunction(
      () => document.querySelector('[data-save-state="hub"]')!.textContent === '',
    );
    assert.equal(
      mock.config.linux.host,
      'newer-draft.local',
      'The retained draft can save with the updated revision',
    );

    await page.locator('#linux-host').fill('previous-session.local');
    const oldSave = { seen: deferred(), release: deferred() };
    releases.push(oldSave.release);
    heldSave = oldSave;
    await page.locator('#hub-form button[type=submit]').click();
    await oldSave.seen.promise;
    page.once('dialog', (dialog) => dialog.accept());
    await page.locator('#logout').click();
    await page.locator('#login-view').waitFor({ state: 'visible' });
    await page.locator('#login-form button').click();
    await page.locator('#app-view').waitFor({ state: 'visible' });
    await page.locator('#tab-hub').click();
    await page.locator('#linux-host').fill('current-session-draft.local');
    const oldResponse = page.waitForResponse(
      (response) =>
        response.url().endsWith('/api/v1/config') && response.request().method() === 'POST',
    );
    oldSave.release.resolve!();
    await oldResponse;
    await settled();
    assert.equal(
      await page.locator('#linux-host').inputValue(),
      'current-session-draft.local',
      'A previous-session save cannot overwrite the new session',
    );
    assert.match((await page.locator('[data-save-state="hub"]').textContent())!, /несохранённые/);
    console.log(
      'FCPLCn asynchronous UI checks passed: obsolete bootstrap, edits during save, previous-session reply.',
    );
  } finally {
    for (const release of releases) release.resolve!();
    await context.close();
    mock.server.closeAllConnections();
    await new Promise((resolve) => mock.server.close(resolve));
  }
}

/** @brief Exercise profile changes, dirty drafts and activation after a simulated reboot. */
async function checkBoardSelection(browser: Browser) {
  // This extra profile exists only in this test invocation. Both supported
  // physical boards remain in the default registry; the UI must use the API list.
  const testProfile = {
    ...defaultProfiles[0],
    boardId: 'test-only-board-profile',
    boardName: 'Test-only board profile',
    displayUi: 'meteo-dashboard',
    legacyIds: [],
  };
  const mock = createMock({ interactive: true, profiles: [...defaultProfiles, testProfile] });
  mock.setFaults({ registry: 'Registry temporarily unavailable' });
  await new Promise<void>((resolve) => mock.server.listen(0, '127.0.0.1', resolve));
  const context = await browser.newContext({ viewport: { width: 1200, height: 1000 } });
  const page = await context.newPage();
  page.setDefaultTimeout(10000);
  page.setDefaultNavigationTimeout(10000);
  const errors: (string | Error)[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  const configResponse = () =>
    page.waitForResponse(
      (response) =>
        response.url().endsWith('/api/v1/config') && response.request().method() === 'POST',
    );
  const rebootResponse = () =>
    page.waitForResponse((response) => response.url().endsWith('/api/v1/reboot'));
  try {
    await page.goto(
      `http://127.0.0.1:${(mock.server.address() as import('node:net').AddressInfo).port}`,
    );
    await page.locator('#login-form button').click();
    await page.locator('#app-view').waitFor({ state: 'visible' });
    await page.locator('#tab-system').click();
    await page.locator('#hardware-profiles-error').waitFor({ state: 'visible' });
    assert.match(
      (await page.locator('#hardware-profiles-error').textContent())!,
      /Registry temporarily unavailable/,
    );
    assert.equal(await page.locator('#hardware-board-id').isDisabled(), true);
    assert.equal(await page.locator('#hardware-save').isDisabled(), true);
    assert.equal(
      mock.configRequests,
      0,
      'No empty profile may be submitted when registry loading fails',
    );
    assert.equal(mock.activeBoardId, defaultProfiles[0].boardId);

    mock.setFaults({ registry: '' });
    await page.locator('#hardware-reload').click();
    await page.waitForFunction(
      () => !document.querySelector<HTMLSelectElement>('#hardware-board-id')!.disabled,
    );
    assert.equal(
      await page.locator('#hardware-board-id option').count(),
      defaultProfiles.length + 1,
    );
    assert.equal(await page.locator('#hardware-board-id').inputValue(), defaultProfiles[0].boardId);

    const unknown = await page.request.post(
      `http://127.0.0.1:${(mock.server.address() as import('node:net').AddressInfo).port}/api/v1/config`,
      {
        data: { baseRevision: mock.config.revision, hardware: { boardId: 'not-in-registry' } },
      },
    );
    assert.equal(unknown.status(), 400);
    assert.equal(mock.config.revision, 1);
    await page.locator('#hardware-board-id').selectOption(testProfile.boardId);
    await page.locator('#tab-hub').click();
    await page.locator('#linux-host').fill('gateway-before-reboot.local');
    await page.waitForTimeout(5200);
    assert.equal(
      await page.locator('#hardware-board-id').inputValue(),
      testProfile.boardId,
      'Polling preserves dirty hardware selection',
    );
    const savedHub = configResponse();
    await page.locator('#hub-form button[type=submit]').click();
    assert.equal((await savedHub).status(), 200);
    await page
      .locator('#action-toast')
      .getByText(/Настройки хаба сохранены/)
      .waitFor();
    assert.equal(mock.config.linux.host, 'gateway-before-reboot.local');
    assert.equal(
      await page.locator('#hardware-board-id').inputValue(),
      testProfile.boardId,
      'Saving another form preserves hardware selection',
    );
    assert.match(
      (await page.locator('[data-save-state="hardware"]').textContent())!,
      /Есть несохранённые изменения/,
    );

    await page.locator('#linux-host').fill('unsaved-gateway.local');
    await page.locator('#tab-system').click();
    const requestsBeforeCancel = mock.configRequests;
    page.once('dialog', (dialog) => dialog.dismiss());
    await page.locator('#hardware-save').click();
    assert.equal(
      mock.configRequests,
      requestsBeforeCancel,
      'Cancel discarding other edits before any config request',
    );
    assert.equal(mock.rebootRequests, 0);
    assert.equal(await page.locator('#linux-host').inputValue(), 'unsaved-gateway.local');
    assert.equal(await page.locator('#hardware-board-id').inputValue(), testProfile.boardId);

    mock.setFaults({ config: 'Test flash save failure' });
    page.once('dialog', (dialog) => dialog.accept());
    const failedSave = configResponse();
    await page.locator('#hardware-save').click();
    assert.equal((await failedSave).status(), 500);
    await page
      .locator('#action-toast')
      .getByText('Test flash save failure', { exact: true })
      .waitFor();
    assert.equal(mock.config.hardware.boardId, defaultProfiles[0].boardId);
    assert.equal(mock.rebootRequests, 0, 'Failed config save must not reboot');
    assert.equal(await page.locator('#hardware-board-id').inputValue(), testProfile.boardId);
    assert.equal(
      await page.locator('#linux-host').inputValue(),
      'unsaved-gateway.local',
      'Failed hardware save preserves another form',
    );

    mock.setFaults({ config: '' });
    mock.config.revision++;
    page.once('dialog', (dialog) => dialog.accept());
    const staleSave = configResponse();
    await page.locator('#hardware-save').click();
    assert.equal((await staleSave).status(), 409);
    await page
      .locator('#action-toast')
      .getByText(/Конфигурация изменена/)
      .waitFor();
    assert.equal(mock.rebootRequests, 0, 'Stale revision must not reboot');
    assert.equal(await page.locator('#hardware-board-id').inputValue(), testProfile.boardId);
    assert.equal(await page.locator('#linux-host').inputValue(), 'unsaved-gateway.local');

    // The user explicitly reloads after the conflict, then selects the profile.
    page.once('dialog', (dialog) => dialog.accept());
    await page.locator('#reload-config').click();
    await page
      .locator('#action-toast')
      .getByText('Сохранённые настройки загружены.', { exact: true })
      .waitFor();
    await page.locator('#hardware-board-id').selectOption(testProfile.boardId);
    mock.setFaults({ reboot: 'Test reboot scheduling failure' });
    const hardwareSave = configResponse();
    const rejectedReboot = rebootResponse();
    await page.locator('#hardware-save').click();
    assert.equal((await hardwareSave).status(), 200);
    assert.equal((await rejectedReboot).status(), 500);
    await page.locator('#hardware-reboot-notice').waitFor({ state: 'visible' });
    assert.match(
      (await page.locator('#hardware-reboot-notice').textContent())!,
      /test-only-board-profile/,
    );
    assert.equal(mock.lastConfigResponse.rebootRequired, true);
    assert.equal(mock.lastConfigResponse.networkRestart, false);
    assert.equal(mock.config.hardware.boardId, testProfile.boardId);
    assert.equal(
      mock.activeBoardId,
      defaultProfiles[0].boardId,
      'Saved profile is not active before reboot',
    );
    assert.equal(await page.locator('#status-board-id').textContent(), defaultProfiles[0].boardId);
    assert.equal(await page.locator('#display-form').isHidden(), true);
    assert.equal(
      await page.locator('#status-board-name').textContent(),
      defaultProfiles[0].boardName,
    );

    mock.setFaults({ reboot: '' });
    const revisionBeforeReboot = mock.config.revision;
    const noOpSave = configResponse();
    const acceptedReboot = rebootResponse();
    await page.locator('#hardware-save').click();
    assert.equal((await noOpSave).status(), 200);
    assert.equal((await acceptedReboot).status(), 200);
    assert.equal(
      mock.config.revision,
      revisionBeforeReboot,
      'Saving the same profile does not increment revision',
    );
    assert.equal(mock.rebootCount, 1);
    await page.locator('#login-view').waitFor({ state: 'visible' });
    assert.equal(
      mock.activeBoardId,
      testProfile.boardId,
      'Virtual reboot activates the saved profile',
    );
    await page.locator('#login-form button').click();
    await page.locator('#app-view').waitFor({ state: 'visible' });
    await page.locator('#tab-system').click();
    await page.waitForFunction(
      (id) => document.querySelector<HTMLSelectElement>('#hardware-board-id')!.value === id,
      testProfile.boardId,
    );
    assert.equal(await page.locator('#status-board-id').textContent(), testProfile.boardId);
    assert.equal(await page.locator('#status-board-name').textContent(), testProfile.boardName);
    assert.equal(await page.locator('#hardware-reboot-notice').isVisible(), false);
    await page.locator('#display-form').waitFor();
    const foreignActiveBackup = await (
      await page.request.get(
        `http://127.0.0.1:${(mock.server.address() as import('node:net').AddressInfo).port}/api/v1/config/backup`,
      )
    ).json();
    foreignActiveBackup.boardId = legacyBoardId;
    foreignActiveBackup.config.hardware.boardId = legacyBoardId;
    const foreignRestore = await page.request.post(
      `http://127.0.0.1:${(mock.server.address() as import('node:net').AddressInfo).port}/api/v1/config/restore`,
      {
        data: { baseRevision: mock.config.revision, document: foreignActiveBackup },
      },
    );
    assert.equal(
      foreignRestore.status(),
      409,
      'The current board alias cannot resolve to a different registered active profile',
    );
    assert.equal(mock.activeBoardId, testProfile.boardId);
    assert.equal(mock.restorePending, false);
    assert.deepEqual(errors, []);
    console.log(
      'FCPLCn hardware selection checks passed: registry failure/retry, physical boards and an extra test-only profile, unknown ID, dirty forms/polling, cancelled discard, save failure, stale CAS, pending active/configured status, failed reboot and virtual activation.',
    );
  } finally {
    await context.close();
    mock.server.closeAllConnections();
    await new Promise((resolve) => mock.server.close(resolve));
  }
}

/** @brief Check that fixed hardware profiles cannot be changed through the editor. */
async function checkFixedBoardSelection(browser: Browser) {
  const mock = createMock({ fixedBoardId: waveshareLcd4BoardId });
  mock.setFaults({ registry: 'Registry temporarily unavailable' });
  await new Promise<void>((resolve) => mock.server.listen(0, '127.0.0.1', resolve));
  const context = await browser.newContext();
  const page = await context.newPage();
  const url = `http://127.0.0.1:${(mock.server.address() as import('node:net').AddressInfo).port}`;
  try {
    await page.goto(url);
    await page.locator('#login-form button').click();
    await page.locator('#app-view').waitFor();
    const ethernet = page.locator('#network-open-ethernet');
    await ethernet.getByText('На этой плате нет Ethernet').waitFor();
    assert.equal(await ethernet.isDisabled(), true);
    assert.equal(await ethernet.getByText('Настроить Ethernet').isVisible(), false);
    await page.locator('#tab-system').click();
    await page.locator('#hardware-profile-locked').waitFor();
    assert.equal(await page.locator('#hardware-board-id').inputValue(), waveshareLcd4BoardId);
    assert.equal(await page.locator('#hardware-board-id').isDisabled(), true);
    assert.equal(await page.locator('#hardware-save').isDisabled(), true);
    assert.equal(await page.locator('#hardware-profiles-error').isHidden(), true);
    const { hardware } = await (await page.request.get(`${url}/api/v1/status`)).json();
    assert.equal(hardware.profileLocked, true);
    assert.equal(hardware.capabilities.ethernet, false);

    await page
      .locator('#hardware-form')
      .evaluate((form) => (form as HTMLFormElement).requestSubmit());
    assert.equal(mock.configRequests, 0);
    const revision = mock.config.revision;
    const rejected = await page.request.post(`${url}/api/v1/config`, {
      data: { baseRevision: revision, hardware: { boardId: canonicalBoardId } },
    });
    assert.equal(rejected.status(), 409);
    assert.equal(mock.config.revision, revision);
    assert.equal(mock.config.hardware.boardId, waveshareLcd4BoardId);
    assert.equal(mock.rebootRequests, 0);

    await openNetwork(page, 'wifi');
    await page.locator('#wifi-enabled').uncheck();
    await page.locator('#wifi-form button[type=submit]').click();
    await page
      .locator('#action-toast')
      .getByText(/Сеть выключается/)
      .waitFor();
    assert.equal(mock.config.wifi.enabled, false);
    const { wifi } = await (await page.request.get(`${url}/api/v1/status`)).json();
    assert.equal(wifi.ap.enabled, false);
    assert.equal(wifi.sta.enabled, false);
    console.log('FCPLCn fixed board checks passed: locked model, Ethernet unavailable, WiFi OFF.');
  } finally {
    await context.close();
    mock.server.closeAllConnections();
    await new Promise((resolve) => mock.server.close(resolve));
  }
}

/** @brief Verify virtual hardware readings, diagnostics and the effects of confirmed writes. */
async function checkHardware(browser: Browser) {
  const mock = createMock({ interactive: true });
  // Fixed raw signals make assertions independent of demo animation/time.
  mock.setHardwareInputs(Array.from({ length: 16 }, (_, i) => i % 2 === 0));
  await new Promise<void>((resolve) => mock.server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${(mock.server.address() as import('node:net').AddressInfo).port}`;
  const context = await browser.newContext({ viewport: { width: 1280, height: 1000 } });
  const page = await context.newPage();
  page.setDefaultTimeout(10000);
  const errors: (string | Error)[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  const card = (id: string) => page.locator(`[data-channel-id="${id}"]`);
  const relay = (id: string) => page.locator(`[data-relay-id="${id}"]`);
  const badge = (id: string) => card(id).locator('.channel-state');
  const waitText = async (locator: Locator, expected: string) => {
    await locator.getByText(expected, { exact: true }).waitFor();
  };
  try {
    assert.equal((await context.request.get(`${url}/api/v1/hardware`)).status(), 401);
    await page.goto(url);
    await page.locator('#login-form button').click();
    await page.locator('#app-view').waitFor({ state: 'visible' });
    await page.locator('#tab-hardware').click();
    await relay('rly-0/1').waitFor();
    await waitText(badge('rly-0/1'), 'Выключено');
    assert.equal(await relay('rly-0/1').getAttribute('aria-pressed'), 'false');
    assert.match((await relay('rly-0/1').getAttribute('aria-label'))!, /Включить.*rly-0\/1/);
    assert.equal(await page.locator('#hardware-relays [data-channel-id]').count(), 16);
    assert.equal(await page.locator('#hardware-inputs [data-channel-id]').count(), 16);
    assert.equal(await page.locator('#hardware-sensors strong').count(), 8);
    for (const [memory, free, minimum, largest] of [
      ['internal', '120 КиБ', '104 КиБ', '64 КиБ'],
      ['psram', '6,5 МиБ', '6,25 МиБ', '6 МиБ'],
    ] as const) {
      await waitText(page.locator(`#hardware-memory-${memory}-free`), free);
      await waitText(page.locator(`#hardware-memory-${memory}-minimum`), minimum);
      await waitText(page.locator(`#hardware-memory-${memory}-largest`), largest);
    }
    const hardwareResponse = await page.request.get(`${url}/api/v1/hardware`);
    assert.equal(hardwareResponse.status(), 200);
    const { flash } = await hardwareResponse.json();
    assert.deepEqual(flash, {
      totalBytes: 16 * 1024 ** 2,
      imageBytes: 2653296,
      appPartitionBytes: 6 * 1024 ** 2,
      appPartitionLabel: 'ota_0',
    });
    await waitText(page.locator('#hardware-flash-total'), '16 МиБ');
    await waitText(page.locator('#hardware-flash-image'), '2,53 МиБ');
    await waitText(page.locator('#hardware-flash-partition'), '6 МиБ · ota_0');
    await waitText(page.locator('#hardware-flash-free'), '3,47 МиБ');
    const flashProgress = page.locator('#hardware-flash-progress');
    assert.equal(await flashProgress.isVisible(), true);
    assert.deepEqual(
      await flashProgress.evaluate((element) => ({
        value: (element as HTMLProgressElement).value,
        max: (element as HTMLProgressElement).max,
      })),
      { value: flash.imageBytes, max: flash.appPartitionBytes },
    );
    await waitText(badge('in-0/1'), 'HIGH');
    await waitText(badge('in-0/2'), 'LOW');
    assert.match((await page.locator('#hardware-pin-map').textContent())!, /rs485-dir/);
    assert.match((await page.locator('#hardware-pin-map').textContent())!, /sens-0\/8/);
    assert.match(
      (await page.locator('#hardware-rtc-binding').textContent())!,
      /io-expanders.*0x68/,
    );
    await waitText(page.locator('#hardware-rtc-status'), 'Время установлено');
    await waitText(page.locator('#hardware-fram-status'), 'Исправна');
    assert.equal(await page.locator('#hardware-fram-title').textContent(), 'Память FRAM');
    assert.equal(await page.locator('#hardware-fram-model').textContent(), 'FM24CL64B-GTR');
    assert.match(
      (await page.locator('#hardware-fram-binding').textContent())!,
      /io-expanders.*0x50/,
    );
    assert.match(
      (await page.locator('#hardware-fram-used').textContent())!,
      /512\s*Б.*8\s*КиБ.*6,25/,
    );
    assert.match((await page.locator('#hardware-fram-free').textContent())!, /7,5\s*КиБ/);
    assert.match((await page.locator('#hardware-fram-payload').textContent())!, /^\d+\s*Б$/);
    assert.deepEqual(
      await page.locator('#hardware-fram-progress').evaluate((element) => ({
        value: (element as HTMLProgressElement).value,
        max: (element as HTMLProgressElement).max,
      })),
      { value: 512, max: 8192 },
    );
    assert.equal(await page.locator('#hardware-fram-progress').isVisible(), true);

    mock.setHardwareFaults({ relayDelayMs: 250 });
    const write = page.waitForResponse((response) => response.url().endsWith('/hardware/relay'));
    await relay('rly-0/1').click();
    assert.equal(
      await badge('rly-0/1').textContent(),
      'Выключено',
      'No optimistic ON before hardware confirmation',
    );
    assert.equal(
      await relay('rly-0/1').getAttribute('aria-pressed'),
      'false',
      'Pending switch retains the last confirmed state',
    );
    assert.equal(await relay('rly-0/1').getAttribute('aria-busy'), 'true');
    assert.equal(await relay('rly-0/1').isDisabled(), true);
    const relayResponse = await write;
    assert.equal(relayResponse.status(), 200);
    const sentConfig = relayResponse.request().postDataJSON().relayConfig;
    assert.equal(typeof sentConfig, 'string');
    assert.equal(sentConfig, mock.hardware.snapshot().relayConfig);
    await waitText(badge('rly-0/1'), 'Включено');
    assert.equal(await relay('rly-0/1').getAttribute('aria-pressed'), 'true');
    assert.notEqual(await relay('rly-0/1').getAttribute('aria-busy'), 'true');
    assert.match((await relay('rly-0/1').getAttribute('aria-label'))!, /Выключить.*rly-0\/1/);
    assert.equal(mock.hardware.snapshot().relays[0].value, true);

    const writesBeforeKeyboard = mock.hardware.relayRequests;
    const keyboardWrite = page.waitForResponse((response) =>
      response.url().endsWith('/hardware/relay'),
    );
    await relay('rly-0/4').focus();
    await relay('rly-0/4').press('Space');
    assert.equal((await keyboardWrite).status(), 200);
    await waitText(badge('rly-0/4'), 'Включено');
    assert.equal(
      mock.hardware.relayRequests,
      writesBeforeKeyboard + 1,
      'One Space key activates the native button once',
    );
    assert.equal(await relay('rly-0/4').getAttribute('aria-pressed'), 'true');

    mock.setHardwareFaults({
      relayWrite: 'Test MCP write failure',
      relayDelayMs: 0,
      getDelayMs: 500,
    });
    const rejected = page.waitForResponse((response) => response.url().endsWith('/hardware/relay'));
    await relay('rly-0/2').click();
    assert.equal((await rejected).status(), 503);
    assert.notEqual(
      await relay('rly-0/2').getAttribute('aria-pressed'),
      'true',
      'Failed write cannot confirm ON',
    );
    await card('rly-0/2')
      .locator('.field-error')
      .getByText(/Test MCP write failure/)
      .waitFor();
    assert.equal(
      await relay('rly-0/2').getAttribute('aria-pressed'),
      'mixed',
      'Failed command remains unknown until a fresh readback',
    );
    assert.equal(await relay('rly-0/2').getAttribute('data-state'), 'unknown');
    assert.equal(await relay('rly-0/2').isDisabled(), true);
    mock.setHardwareFaults({ getDelayMs: 0 });
    await waitText(badge('rly-0/2'), 'Выключено');
    assert.equal(await relay('rly-0/2').getAttribute('aria-pressed'), 'false');
    assert.equal(mock.hardware.snapshot().relays[1].value, false);
    assert.match(
      (await card('rly-0/2').locator('.field-error').textContent())!,
      /Команда не подтверждена/,
    );
    mock.setHardwareFaults({ relayWrite: '', poll: 'Test I2C API unavailable' });
    await page
      .locator('#hardware-error')
      .getByText(/Test I2C API unavailable/)
      .waitFor();
    await waitText(badge('rly-0/1'), 'Нет данных');
    assert.equal(
      await relay('rly-0/1').getAttribute('aria-pressed'),
      'mixed',
      'Unknown hardware state is distinct from confirmed OFF',
    );
    assert.equal(await relay('rly-0/1').isDisabled(), true);
    await waitText(badge('in-0/1'), 'Нет данных');
    await waitText(page.locator('#hardware-fram-status'), 'Нет данных');
    assert.equal(await page.locator('#hardware-fram-progress').isVisible(), false);
    assert.equal(await page.locator('#hardware-fram-used').textContent(), 'Нет данных');
    mock.setHardwareFaults({ poll: '', rtc: 'RTC oscillator stopped' });
    await waitText(badge('rly-0/1'), 'Включено');
    await waitText(page.locator('#hardware-rtc-status'), 'Время недостоверно');
    assert.equal(await page.locator('#hardware-rtc-time').textContent(), 'Нет данных');
    mock.setHardwareFaults({ rtc: '' });
    await waitText(page.locator('#hardware-rtc-status'), 'Время установлено');

    mock.setHardwareFaults({ fram: 'missing' });
    await waitText(page.locator('#hardware-fram-status'), 'Нет связи');
    assert.equal(await page.locator('#hardware-fram-progress').isVisible(), false);
    assert.equal(await page.locator('#hardware-fram-payload').textContent(), '—');
    assert.equal(await page.locator('#hardware-fram-error').isVisible(), true);
    mock.setHardwareFaults({ fram: 'corrupt' });
    await waitText(page.locator('#hardware-fram-status'), 'Ошибка данных');
    assert.equal(await page.locator('#hardware-fram-payload').textContent(), '—');
    mock.setHardwareFaults({ fram: '' });
    await waitText(page.locator('#hardware-fram-status'), 'Исправна');
    assert.equal(await page.locator('#hardware-fram-error').isVisible(), false);

    const hardwareRoute = '**/api/v1/hardware';
    await page.route(hardwareRoute, async (route) => {
      const response = await route.fetch();
      const body = await response.json();
      body.stateStorage.usedBytes = body.stateStorage.capacityBytes + 1;
      await route.fulfill({ response, json: body });
    });
    await waitText(page.locator('#hardware-fram-used'), 'Нет данных');
    assert.equal(
      await page.locator('#hardware-fram-progress').isVisible(),
      false,
      'Invalid byte bounds cannot create a misleading usage bar',
    );
    await page.unroute(hardwareRoute);
    await page.route(hardwareRoute, async (route) => {
      const response = await route.fetch();
      const body = await response.json();
      delete body.stateStorage;
      await route.fulfill({ response, json: body });
    });
    await waitText(page.locator('#hardware-fram-status'), 'Нет данных');
    assert.equal(await page.locator('#hardware-fram-progress').isVisible(), false);
    await page.unroute(hardwareRoute);
    await waitText(page.locator('#hardware-fram-status'), 'Исправна');

    await page.locator('#hardware-scan').click();
    await page
      .locator('[data-bus-id="io-expanders"] .address-chip')
      .getByText('0x68', { exact: true })
      .waitFor();
    await page
      .locator('[data-bus-id="io-expanders"] .address-chip')
      .getByText('0x50', { exact: true })
      .waitFor();
    await page
      .locator('[data-bus-id="isolated-sensors"] .address-chip')
      .getByText('0x44', { exact: true })
      .waitFor();
    assert.equal(mock.hardware.scanRequests, 1);
    assert.match((await page.locator('.simulator-banner').textContent())!, /демонстрационные/);

    // A delayed GET captures OFF; clicking during it must wait for that GET and
    // then publish explicit ON, with no stale read overwriting the confirmation.
    mock.setHardwareFaults({ getDelayMs: 300 });
    await page.waitForRequest(
      (request) => request.url().endsWith('/api/v1/hardware') && request.method() === 'GET',
    );
    await relay('rly-0/3').click();
    await waitText(badge('rly-0/3'), 'Включено');
    mock.setHardwareFaults({ getDelayMs: 0 });
    assert.equal(
      mock.hardware.maxActiveRequests,
      1,
      'Hardware polling and relay POST are serialized',
    );
    fs.mkdirSync(artifacts, { recursive: true });
    await page.screenshot({ path: path.join(artifacts, 'hardware-desktop.png'), fullPage: true });
    await page.setViewportSize({ width: 390, height: 900 });
    await page.screenshot({ path: path.join(artifacts, 'hardware-mobile.png'), fullPage: true });
    assert.equal(
      await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth),
      false,
      'Hardware mobile horizontal overflow',
    );
    await page.locator('#hardware-fram-title').scrollIntoViewIfNeeded();
    await page.locator('.fram-card').screenshot({ path: path.join(artifacts, 'fram-mobile.png') });
    await page.setViewportSize({ width: 320, height: 900 });
    assert.equal(
      await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth),
      false,
      'FRAM card fits a narrow mobile viewport',
    );
    await page.locator('.fram-card').screenshot({ path: path.join(artifacts, 'fram-narrow.png') });
    await page.setViewportSize({ width: 1280, height: 1000 });
    await page.locator('.fram-card').screenshot({ path: path.join(artifacts, 'fram-desktop.png') });

    await page.locator('#tab-system').click();
    await page.waitForTimeout(400); // Allow the one in-flight read to complete.
    const reads = mock.hardware.getRequests;
    await page.waitForTimeout(1250);
    assert.equal(mock.hardware.getRequests, reads, 'Hardware polling stops outside its tab');
    const badRelay = await context.request.post(`${url}/api/v1/hardware/relay`, {
      data: { id: 'unknown', value: true },
    });
    assert.equal(badRelay.status(), 404);
    assert.equal(
      (
        await context.request.post(`${url}/api/v1/hardware/relay`, {
          data: { id: 'rly-0/1', value: 'false' },
        })
      ).status(),
      400,
    );
    // Repeated explicit desired values remain ON; reboot alone resets outputs.
    for (let i = 0; i < 2; i++)
      assert.equal(
        (
          await context.request.post(`${url}/api/v1/hardware/relay`, {
            data: { id: 'rly-0/1', value: true },
          })
        ).status(),
        200,
      );
    assert.equal(mock.hardware.snapshot().relays[0].value, true);
    const revision = mock.config.revision;
    assert.equal((await context.request.post(`${url}/api/v1/reboot`, { data: {} })).status(), 200);
    await page.waitForTimeout(1150);
    assert.equal((await context.request.get(`${url}/api/v1/hardware`)).status(), 401);
    assert.equal(mock.config.revision, revision);
    assert.equal(
      mock.hardware.snapshot().relays.every((channel: Fixture) => channel.value === false),
      true,
    );
    assert.deepEqual(errors, []);
    console.log(
      'FCPLCn hardware browser checks passed: 16 relays/inputs, raw HIGH/LOW, 8 sensor pins, confirmed writes/errors, polling serialization, RTC validity, FRAM health/allocation/payload/fault recovery/stale and malformed data, both I2C scans, reboot OFF, desktop/mobile/narrow layout.',
    );
  } finally {
    await context.close();
    mock.server.closeAllConnections();
    await new Promise((resolve) => mock.server.close(resolve));
  }
}

/** @brief Run the browser suites against loopback PLCs and close all test contexts. */
async function run() {
  await require('./thermostat_policy_checks.cts').checkThermostatPolicy({ createMock });
  console.log(
    'FCPLCn thermostat policy checks passed: startup/minimum ON/OFF, immediate safety OFF and bounded cached samples.',
  );
  await require('./static_assets_checks.cts').checkStaticAssets({ createMock });
  console.log(
    'FCPLCn static assets checks passed: ES modules, deterministic gzip, ETags, coding exclusions and version-bound cache.',
  );
  const playwrightPackage =
    process.env.FCPLCN_PLAYWRIGHT_PACKAGE ||
    path.join(repository, 'tools/firmware/web-smoke/node_modules/@playwright/test');
  let chromium: typeof import('playwright-core').chromium;
  try {
    ({ chromium } = require(playwrightPackage));
  } catch (_) {
    throw new Error(
      `Existing Playwright dependency not found at ${playwrightPackage}. Restore tools/firmware/web-smoke dependencies first.`,
    );
  }
  const mock = createMock();
  await new Promise<void>((resolve) => mock.server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${(mock.server.address() as import('node:net').AddressInfo).port}`;
  let browser;
  try {
    browser = await chromium.launch({ headless: true });
    const { checkStartupConfig } = require('./startup_config_checks.cts');
    const { checkBoardSetup } = require('./board_setup_checks.cts');
    if (process.env.FCPLCN_UI_BOARD_SETUP_ONLY === '1') {
      await checkBoardSetup({ browser, artifacts });
      return;
    }
    if (process.env.FCPLCN_UI_STARTUP_CONFIG_ONLY === '1') {
      await checkStartupConfig({ browser, createMock });
      return;
    }
    if (process.env.FCPLCN_UI_LEAKS_ONLY === '1') {
      await require('./leaks_checks.cts').checkLeaks({ browser, createMock });
      return;
    }
    if (process.env.FCPLCN_UI_POWER_ONLY === '1') {
      await require('./power_checks.cts').checkPower({ browser, createMock });
      return;
    }
    if (process.env.FCPLCN_UI_HEATING_ONLY === '1') {
      await require('./heating_checks.cts').checkHeating({ browser, createMock, artifacts });
      return;
    }
    if (process.env.FCPLCN_UI_BUTTONS_ONLY === '1') {
      await require('./buttons_checks.cts').checkButtons({ browser, createMock });
      return;
    }
    if (process.env.FCPLCN_UI_MODBUS_ONLY === '1') {
      await require('./modbus_checks.cts').checkModbus({ browser, createMock, artifacts });
      return;
    }
    if (process.env.FCPLCN_UI_SESSIONS_ONLY === '1') {
      await require('./simulator_sessions_checks.cts').checkSimulatorSessions({
        browser,
        createMock,
      });
      return;
    }
    if (process.env.FCPLCN_UI_IRRIGATION_ONLY === '1') {
      await require('./irrigation_checks.cts').checkIrrigation({ browser, createMock });
      return;
    }
    if (process.env.FCPLCN_UI_TANKS_ONLY === '1') {
      await require('./tanks_checks.cts').checkTanks({ browser, createMock, artifacts });
      return;
    }
    if (process.env.FCPLCN_UI_SECURITY_ONLY === '1') {
      await require('./security_checks.cts').checkSecurity({ browser, createMock, artifacts });
      return;
    }
    if (process.env.FCPLCN_UI_NOTICES_ONLY === '1') {
      await require('./controller_notices_checks.cts').checkControllerNotices({
        browser,
        createMock,
        artifacts,
      });
      return;
    }
    if (process.env.FCPLCN_UI_BOARDS_ONLY === '1') {
      await checkFixedBoardSelection(browser);
      await checkBoardSelection(browser);
      await require('./state_memory_checks.cts').checkStateMemory({
        browser,
        createMock,
        artifacts,
      });
      return;
    }
    if (process.env.FCPLCN_UI_HARDWARE_ONLY === '1') {
      await checkHardware(browser);
      await require('./state_memory_checks.cts').checkStateMemory({
        browser,
        createMock,
        artifacts,
      });
      return;
    }
    if (process.env.FCPLCN_UI_SOCKETS_ONLY === '1') {
      await require('./sockets_checks.cts').checkSockets({ browser, createMock, artifacts });
      return;
    }
    if (process.env.FCPLCN_UI_CONTROLLERS_ONLY === '1') {
      await require('./controllers_checks.cts').checkControllers({
        browser,
        createMock,
        artifacts,
      });
      return;
    }
    if (process.env.FCPLCN_UI_METEO_ONLY === '1') {
      await require('./meteo_checks.cts').checkMeteo({ browser, createMock, artifacts });
      return;
    }
    if (process.env.FCPLCN_UI_THERMOSTATS_ONLY === '1') {
      await require('./thermostats_checks.cts').checkThermostats({
        browser,
        createMock,
        artifacts,
      });
      return;
    }
    if (process.env.FCPLCN_UI_BACKUP_ONLY === '1') {
      await require('./backup_checks.cts').checkBackup({ browser, createMock, artifacts });
      return;
    }
    await require('./simulator_sessions_checks.cts').checkSimulatorSessions({
      browser,
      createMock,
    });
    const context = await browser.newContext({ viewport: { width: 1200, height: 1000 } });
    const page = await context.newPage();
    page.setDefaultTimeout(10000);
    page.setDefaultNavigationTimeout(10000);
    const errors: (string | Error)[] = [];
    page.on('pageerror', (error) => errors.push(error.message));
    await page.goto(url);
    await page.locator('#login-username').waitFor({ state: 'visible' });
    assert.equal(await page.locator('#login-username').inputValue(), 'admin');
    assert.equal(await page.title(), `${product.name} — ${product.fullName}`);

    await page.locator('#login-password').fill('wrong');
    await page.locator('#login-form button').click();
    await page.locator('#login-error').waitFor({ state: 'visible' });
    assert.match((await page.locator('#login-error').textContent())!, /Неверный/);
    await page.locator('#login-password').fill('');
    await page.locator('#login-form button').click();
    await page.locator('#app-view').waitFor({ state: 'visible' });
    await page.getByText('На связи', { exact: true }).waitFor();
    assert.deepEqual(
      await page
        .locator('[role="tablist"] [role="tab"]')
        .evaluateAll((tabs) => tabs.map((tab) => tab.dataset.tab)),
      ['network', 'hub', 'hardware', 'controllers', 'system', 'users'],
    );
    assert.equal(
      await page.locator('#tab-wifi, #tab-ethernet').count(),
      0,
      'WiFi/Ethernet are nested network views',
    );
    assert.equal(
      await page.locator('#network-list-view').isVisible(),
      true,
      'Network landing is the default view',
    );
    await page.locator('#tab-network').focus();
    await page.locator('#tab-network').press('ArrowRight');
    assert.equal(await page.locator('#tab-hub').getAttribute('aria-selected'), 'true');
    assert.equal(await page.locator('#panel-hub').isVisible(), true);
    await page.locator('#tab-hub').press('End');
    assert.equal(await page.locator('#tab-users').getAttribute('aria-selected'), 'true');
    await page.locator('#tab-users').press('Home');
    assert.equal(await page.locator('#tab-network').getAttribute('aria-selected'), 'true');
    for (const id of ['wifi-enabled', 'ap-enabled', 'ethernet-enabled', 'ethernet-dhcp']) {
      assert.equal(await page.locator(`#${id}`).isChecked(), true, id);
    }
    assert.equal(await page.locator('#ap-channel').getAttribute('max'), '11');
    assert.equal(await page.locator('#sta-enabled').isChecked(), false);

    await openNetwork(page, 'wifi');
    await page.locator('#ap-ssid').fill('FCPLCn Office');
    await page.locator('#sta-enabled').check();
    await page.locator('#sta-ssid').fill('Router');
    await page.locator('#network-back-wifi').click();
    assert.equal(await page.locator('#network-list-view').isVisible(), true);
    assert.equal(await page.locator('#tab-network [data-dirty="network"]').isVisible(), true);
    assert.equal(await page.locator('[data-dirty="wifi"]').isVisible(), true);
    assert.equal(await page.locator('[data-dirty="ethernet"]').isVisible(), false);
    await page.locator('#network-open-ethernet').click();
    await page.locator('#ethernet-dhcp').uncheck();
    await page.locator('#ethernet-ip').fill('192.168.1.80');
    await page.locator('#network-back-ethernet').click();
    assert.equal(await page.locator('[data-dirty="ethernet"]').isVisible(), true);
    await page.locator('#tab-system').click();
    assert.equal(await page.locator('#status-board-id').textContent(), canonicalBoardId);
    assert.equal(await page.locator('#status-board-name').textContent(), 'FCPLCN-161608-1v0');
    await page.waitForFunction(
      () => !document.querySelector<HTMLSelectElement>('#hardware-board-id')!.disabled,
    );
    assert.equal(
      await page.locator('#hardware-board-id option').count(),
      defaultProfiles.length,
      'Default registry exposes all supported physical boards',
    );
    assert.equal(await page.locator('#hardware-board-id').inputValue(), canonicalBoardId);
    assert.equal(await page.locator('#status-chip-temperature').textContent(), '43.5 °C');
    await page.locator('#time-timezone').fill('UTC-3');
    await page.locator('#time-ntp-server').fill('ntp.example.test');
    await page.locator('#tab-hub').click();
    await page.locator('#linux-host').fill('192.168.1.10');
    await page.waitForTimeout(5200);
    assert.equal(await page.locator('#ap-ssid').inputValue(), 'FCPLCn Office');
    assert.equal(await page.locator('#ethernet-ip').inputValue(), '192.168.1.80');
    assert.equal(await page.locator('#time-timezone').inputValue(), 'UTC-3');
    assert.equal(
      await page.locator('#linux-host').inputValue(),
      '192.168.1.10',
      'Polling preserves all four independent drafts',
    );
    for (const tab of ['network', 'hub', 'system'])
      assert.equal(await page.locator(`#tab-${tab} [data-dirty="${tab}"]`).isVisible(), true);
    await openNetwork(page, 'wifi');
    await page.locator('#wifi-form button[type=submit]').click();
    await page
      .locator('#action-toast')
      .getByText(/Сетевые интерфейсы перезапускаются/)
      .waitFor();
    assert.equal(mock.config.wifi.ap.ssid, 'FCPLCn Office');
    assert.equal(mock.lastConfigPatch.baseRevision, 1);
    assert.deepEqual(Object.keys(mock.lastConfigPatch).sort(), ['baseRevision', 'wifi']);
    assert.equal(mock.config.ethernet.dhcp, true, 'WiFi save leaves Ethernet draft unapplied');
    assert.equal(
      await page.locator('#tab-network [data-dirty="network"]').isVisible(),
      true,
      'Ethernet draft keeps the parent Network dirty',
    );

    await page.locator('#tab-hub').click();
    assert.equal(await page.locator('#linux-host').inputValue(), '192.168.1.10');
    const linuxSave = page.waitForResponse(
      (response) =>
        response.url().endsWith('/api/v1/config') && response.request().method() === 'POST',
    );
    await page.locator('#hub-form button[type=submit]').click();
    assert.equal((await linuxSave).status(), 200);
    await page
      .locator('#action-toast')
      .getByText(/Настройки хаба сохранены/)
      .waitFor();
    assert.equal(mock.config.linux.host, '192.168.1.10');
    assert.equal(mock.lastConfigPatch.baseRevision, 2);
    assert.deepEqual(
      Object.keys(mock.lastConfigPatch).sort(),
      ['baseRevision', 'linux'],
      'Hub sends only Linux settings',
    );
    assert.equal(
      mock.config.time.timezone,
      'UTC-7',
      'Hub save does not apply an unsaved time zone',
    );
    assert.equal(mock.config.time.ntpServer, 'pool.ntp.org');
    await page.locator('#linux-host').fill('pending-hub.local');
    await page.locator('#linux-password').fill('pending-hub-password');
    await page.locator('#tab-system').click();
    assert.equal(await page.locator('#time-timezone').inputValue(), 'UTC-3');
    const timeSave = page.waitForResponse(
      (response) =>
        response.url().endsWith('/api/v1/config') && response.request().method() === 'POST',
    );
    await page.locator('#system-form button[type=submit]').click();
    assert.equal((await timeSave).status(), 200);
    assert.deepEqual(
      Object.keys(mock.lastConfigPatch).sort(),
      ['baseRevision', 'device', 'time'],
      'System sends device name and time settings',
    );
    assert.equal(mock.lastConfigResponse.networkRestart, false);
    assert.equal(mock.config.time.timezone, 'UTC-3');
    assert.equal(
      mock.config.linux.host,
      '192.168.1.10',
      'Time save leaves the Hub draft unapplied',
    );
    assert.equal(mock.config.linux.passwordSet, false);
    assert.equal(await page.locator('#linux-host').inputValue(), 'pending-hub.local');
    assert.equal(
      await page.locator('#linux-password').inputValue(),
      'pending-hub-password',
      'Saving time preserves the unsaved Hub secret',
    );
    assert.equal(await page.locator('#tab-system [data-dirty="system"]').isVisible(), false);
    assert.equal(await page.locator('#tab-hub [data-dirty="hub"]').isVisible(), true);
    await page.locator('#status-external-rtc').getByText('Подключён', { exact: true }).waitFor();
    await page.locator('#time-from-browser').click();
    await page.route(
      '**/api/v1/time',
      async (route) => {
        const response = await route.fetch();
        const receipt = await response.json();
        // Simulate another client saving settings before the clock handler replied.
        await route.fulfill({ response, json: { ...receipt, revision: receipt.revision + 1 } });
      },
      { times: 1 },
    );
    await page.locator('#manual-time-form button[type=submit]').click();
    await page
      .locator('#action-toast')
      .getByText(/Время контроллера установлено/)
      .waitFor();
    assert.equal(mock.timeRequests, 1);
    assert.equal(
      await page.locator('#footer-revision').textContent(),
      `Конфигурация: ${mock.config.revision}`,
      'A clock reply cannot advance the revision of the loaded settings',
    );
    // Commit the remaining drafts explicitly before the legacy fault/auth tests.
    await page.locator('#tab-hub').click();
    const pendingHub = page.waitForResponse(
      (response) =>
        response.url().endsWith('/api/v1/config') && response.request().method() === 'POST',
    );
    await page.locator('#hub-form button[type=submit]').click();
    assert.equal((await pendingHub).status(), 200);
    await openNetwork(page, 'ethernet');
    assert.equal(await page.locator('#ethernet-ip').inputValue(), '192.168.1.80');
    const ethernetSave = page.waitForResponse(
      (response) =>
        response.url().endsWith('/api/v1/config') && response.request().method() === 'POST',
    );
    await page.locator('#ethernet-form button[type=submit]').click();
    assert.equal((await ethernetSave).status(), 200);
    assert.equal(await page.locator('#tab-network [data-dirty="network"]').isVisible(), false);

    mock.setFaults({
      sta: 'Ошибка авторизации WiFi',
      ethernet: 'Не удалось запустить W5500 <ошибка>',
      linux: 'Ошибка авторизации MQTT',
    });
    mock.setChipTemperature(null);
    await openNetwork(page, 'wifi');
    await page.locator('#status-sta-error').waitFor({ state: 'visible' });
    assert.match(
      (await page.locator('#status-sta-error').textContent())!,
      /Ошибка авторизации WiFi/,
    );
    await openNetwork(page, 'ethernet');
    await page.locator('#status-ethernet-error').waitFor({ state: 'visible' });
    assert.match((await page.locator('#status-ethernet-error').textContent())!, /<ошибка>/);
    assert.equal(await page.locator('#status-ethernet-error *').count(), 0);
    await page.locator('#tab-hub').click();
    await page.locator('#status-linux-error').waitFor({ state: 'visible' });
    assert.match(
      (await page.locator('#status-linux-error').textContent())!,
      /Ошибка авторизации MQTT/,
    );
    await page.locator('#tab-system').click();
    assert.equal(await page.locator('#status-chip-temperature').textContent(), 'Недоступна');
    mock.setFaults({ sta: '', ethernet: '', linux: '' });
    mock.setChipTemperature(0);
    await page.waitForFunction(() => document.getElementById('status-linux-error')!.hidden);
    assert.equal(await page.locator('#status-sta-error').getAttribute('hidden'), '');
    assert.equal(await page.locator('#status-ethernet-error').getAttribute('hidden'), '');
    assert.equal(await page.locator('#status-chip-temperature').textContent(), '0.0 °C');
    mock.setChipTemperature(43.5);

    await openNetwork(page, 'ethernet');
    await page.locator('#ethernet-enabled').uncheck();
    await page.locator('#ethernet-form button[type=submit]').click();
    await page
      .locator('#action-toast')
      .getByText(/Сетевые интерфейсы перезапускаются/)
      .waitFor();
    await openNetwork(page, 'wifi');
    await page.locator('#wifi-enabled').uncheck();
    await page.locator('#wifi-form button[type=submit]').click();
    await page
      .locator('#action-toast')
      .getByText(/Оставьте включённым хотя бы один/)
      .waitFor();
    assert.equal(mock.config.wifi.enabled, true);
    await page.locator('#wifi-enabled').check();

    await page.locator('#tab-users').click();
    await page.locator('#user-username').fill('operator');
    await page.locator('#user-change-password').check();
    await page.locator('#user-new-password').fill('new-password');
    await page.locator('#user-confirm-password').fill('new-password');
    await page.locator('#user-form button[type=submit]').click();
    await page.locator('#login-view').waitFor({ state: 'visible' });
    assert.equal(await page.locator('#login-username').inputValue(), 'operator');
    await page.locator('#login-password').fill('new-password');
    await page.locator('#login-form button').click();
    await page.locator('#app-view').waitFor({ state: 'visible' });

    // Capture the usable page before the simulated restart notice.
    await openNetwork(page, 'wifi');
    await page.locator('#network-back-wifi').click();
    await page.getByText('На связи', { exact: true }).waitFor();
    fs.mkdirSync(artifacts, { recursive: true });
    await page.screenshot({ path: path.join(artifacts, 'network-desktop.png'), fullPage: true });
    await page.setViewportSize({ width: 390, height: 900 });
    await page.screenshot({ path: path.join(artifacts, 'network-mobile.png'), fullPage: true });
    assert.equal(
      await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth),
      false,
      'Network mobile horizontal overflow',
    );
    await page.locator('#tab-hub').click();
    await page.screenshot({ path: path.join(artifacts, 'hub-mobile.png'), fullPage: true });
    assert.equal(
      await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth),
      false,
      'Hub mobile horizontal overflow',
    );
    await page.setViewportSize({ width: 1200, height: 1000 });
    await page.screenshot({ path: path.join(artifacts, 'hub-desktop.png'), fullPage: true });
    fs.copyFileSync(
      path.join(artifacts, 'network-desktop.png'),
      path.join(artifacts, 'desktop.png'),
    );
    fs.copyFileSync(path.join(artifacts, 'network-mobile.png'), path.join(artifacts, 'mobile.png'));

    await page.locator('#tab-system').click();
    page.once('dialog', (dialog) => dialog.accept());
    await page.locator('#reboot').click();
    await page
      .locator('#action-toast')
      .getByText(/Команда перезагрузки принята/)
      .waitFor();
    assert.equal(mock.rebootCount, 1);
    const revisionBeforeProfileSave = mock.config.revision;
    // This non-interactive fixture keeps the browser connected across a virtual reboot.
    // The old page must still fail closed, even though its revision matches.
    const staleSave = page.waitForResponse(
      (response) =>
        response.url().endsWith('/api/v1/config') && response.request().method() === 'POST',
    );
    await page.locator('#hardware-save').click();
    const previous = await staleSave;
    assert.equal(previous.status(), 409);
    assert.equal(mock.rebootCount, 1);
    assert.equal(mock.config.revision, revisionBeforeProfileSave);
    await page.reload();
    await page.locator('#tab-system').click();
    await page.waitForFunction(
      (id) => document.querySelector<HTMLSelectElement>('#hardware-board-id')!.value === id,
      canonicalBoardId,
    );
    const sameProfileSave = page.waitForResponse(
      (response) =>
        response.url().endsWith('/api/v1/config') && response.request().method() === 'POST',
    );
    const sameProfileReboot = page.waitForResponse((response) =>
      response.url().endsWith('/api/v1/reboot'),
    );
    await page.locator('#hardware-save').click();
    const refreshed = await sameProfileSave;
    assert.equal(refreshed.status(), 200);
    assert.notEqual(
      refreshed.request().headers()['x-fcplcn-boot'],
      previous.request().headers()['x-fcplcn-boot'],
    );
    assert.equal((await sameProfileReboot).status(), 200);
    assert.equal(mock.config.revision, revisionBeforeProfileSave);
    assert.equal(mock.lastConfigResponse.networkRestart, false);
    assert.equal(
      mock.rebootCount,
      2,
      'Save and reboot remains usable with an already-selected profile',
    );
    assert.equal(await page.locator('#hardware-board-id').inputValue(), canonicalBoardId);
    assert.deepEqual(errors, []);
    console.log(
      'FCPLCn UI browser checks passed: six-tab keyboard navigation, nested Network views, independent WiFi/Ethernet/Hub/System drafts, Linux-only/Device+time save isolation, auth, board/temperature, network errors/guard, reboot, Network/Hub desktop/mobile layout, CSP self-only.',
    );
    console.log(`Screenshots: ${artifacts}`);
    await checkAsyncLifecycle(browser);
    await checkFixedBoardSelection(browser);
    await checkBoardSelection(browser);
    await checkHardware(browser);
    await require('./state_memory_checks.cts').checkStateMemory({ browser, createMock, artifacts });
    await require('./sockets_checks.cts').checkSockets({ browser, createMock, artifacts });
    await require('./controllers_checks.cts').checkControllers({ browser, createMock, artifacts });
    await require('./controller_notices_checks.cts').checkControllerNotices({
      browser,
      createMock,
      artifacts,
    });
    await require('./meteo_checks.cts').checkMeteo({ browser, createMock, artifacts });
    await require('./modbus_checks.cts').checkModbus({ browser, createMock, artifacts });
    await require('./buttons_checks.cts').checkButtons({ browser, createMock });
    await require('./thermostats_checks.cts').checkThermostats({ browser, createMock, artifacts });
    await require('./heating_checks.cts').checkHeating({ browser, createMock, artifacts });
    await require('./security_checks.cts').checkSecurity({ browser, createMock, artifacts });
    await require('./tanks_checks.cts').checkTanks({ browser, createMock, artifacts });
    await require('./leaks_checks.cts').checkLeaks({ browser, createMock });
    await require('./power_checks.cts').checkPower({ browser, createMock });
    await require('./irrigation_checks.cts').checkIrrigation({ browser, createMock });
    await require('./backup_checks.cts').checkBackup({ browser, createMock, artifacts });
    await checkStartupConfig({ browser, createMock });
    await checkBoardSetup({ browser, artifacts });
  } finally {
    if (browser) await browser.close();
    mock.server.closeAllConnections();
    await new Promise((resolve) => mock.server.close(resolve));
  }
}

module.exports = { createMock, checkAsyncLifecycle, checkHardware };
if (require.main === module)
  run().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
