/**
 * @file browser.cts
 * @brief Real PostgreSQL/auth/cloud HTTP + shared HubControl and virtual PLC browser integration.
 */
'use strict';
import type {
  APIResponse,
  Browser,
  BrowserContext,
  FrameLocator,
  Page,
  Request,
  Route,
} from 'playwright-core';
import type { Server } from 'node:http';
import type { CloudSession } from '../shared/api.ts';
import type { CloudActor, CloudMethod } from '../../hub/shared/cloud.ts';
import type { CameraMediaUpload, CameraArchiveDownloadUpload } from '../../hub/shared/cameras.ts';
import type { HubSnapshot } from '../../hub/shared/types.ts';

/** @brief Public operations exercised on the compiled hub by this browser fixture. */
interface Control {
  overview(): HubSnapshot;
  close(): Promise<void>;
  setFirmware(installer: {
    start(deviceId: string, body: Record<string, unknown>): unknown;
    status(jobId: string): unknown;
  }): void;
  cameras: {
    streams: {
      status(id: string): { ready: boolean };
      media(id: string, filename: string): Promise<Buffer>;
      stop(id: string, options: Record<string, unknown>): Promise<void>;
    };
  };
}

type CloudRequest = (
  url: string,
  body?: unknown,
  method?: string,
  context?: BrowserContext,
) => Promise<APIResponse>;
type Session = (context?: BrowserContext) => Promise<CloudSession>;

const assert: typeof import('node:assert/strict') = require('node:assert/strict');
const fs: typeof import('node:fs/promises') = require('node:fs/promises');
const path: typeof import('node:path') = require('node:path');
const os: typeof import('node:os') = require('node:os');
const { randomBytes, randomUUID }: typeof import('node:crypto') = require('node:crypto');
const { pathToFileURL }: typeof import('node:url') = require('node:url');
const { chromium, expect }: typeof import('@playwright/test') = require('@playwright/test');
const camerasBrowser = require('../../hub/tests/cameras.browser.cts');
const { checkBuiltinAppearance } = require('../../hub/tests/scenes.browser.cts');

/** @brief Distinguish identically named PLCs and cancel before an installation is requested. */
async function checkFirmwareSelection(
  page: Page,
  homeId: string,
  artifacts: {
    upload(request: import('node:http').IncomingMessage, home: string): Promise<unknown>;
  },
  image: Buffer,
) {
  const panel = page.locator('[data-cloud-firmware]');
  const overview = `**/homes/${homeId}/hub/overview`;
  const upload = `**/homes/${homeId}/firmware`;
  const ids = ['fcplcn-demo-living', 'fcplcn-demo-utility'];
  const release = Promise.withResolvers<void>();
  const installs: string[] = [];
  const recordInstall = (request: Request) => {
    if (request.url().endsWith('/install')) installs.push(request.url());
  };
  await page.route(overview, async (route) => {
    const response = await route.fetch();
    const data: HubSnapshot = await response.json();
    for (const device of data.devices) if (ids.includes(device.id)) device.name = 'Щит';
    await route.fulfill({ json: data });
  });
  // Pause the real upload response. Aborting XHR can consume a Playwright route
  // before its handler is resumed, so do not intercept the cancelled request.
  const originalUpload = artifacts.upload;
  artifacts.upload = async function (request, home) {
    const result = await originalUpload.call(this, request, home);
    await release.promise;
    return result;
  };
  page.on('request', recordInstall);
  try {
    await panel.getByRole('button', { name: 'Проверить статус' }).click();
    for (const id of ids)
      await expect(panel.locator(`option[value="${id}"]`)).toHaveText(`Щит (${id})`);
    await panel.getByRole('combobox').selectOption({ label: 'Щит (fcplcn-demo-utility)' });
    await panel.getByLabel('Файл приложения').setInputFiles({
      name: 'FCPLCn.bin',
      mimeType: 'application/octet-stream',
      buffer: image,
    });
    let confirmation = '';
    page.once('dialog', (dialog) => {
      confirmation = dialog.message();
      return dialog.accept();
    });
    const started = page.waitForRequest(upload);
    await panel.getByRole('button', { name: 'Загрузить и обновить' }).click();
    await started;
    assert.ok(confirmation.includes('Щит (fcplcn-demo-utility)'));
    await panel.getByRole('button', { name: 'Отменить загрузку' }).click();
    await expect(panel.getByRole('alert')).toContainText('Загрузка файла отменена');
    await expect(panel.getByRole('combobox')).toBeEnabled();
    assert.deepEqual(installs, []);
  } finally {
    artifacts.upload = originalUpload;
    release.resolve();
    await page.unroute(overview);
    page.off('request', recordInstall);
  }
}

/** @brief A reboot discards in-memory OTA jobs. Recover the active one without resending the file. */
async function checkLostFirmware(
  page: Page,
  homeId: string,
  expectHttpError: (url: string, status: number) => void,
) {
  const panel = page.locator('[data-cloud-firmware]');
  const key = 'fcplcn-cloud-firmware:' + homeId;
  const saved = () => page.evaluate((name) => sessionStorage.getItem(name), key);
  const controller = panel.getByRole('combobox', { name: 'Контроллер', exact: true });
  await controller.selectOption('fcplcn-demo-utility');
  const active = {
    id: randomUUID(),
    deviceId: 'fcplcn-demo-living',
    state: 'uploading',
    progress: 47,
  };
  let job: typeof active | null = active;
  let offline = false;
  const jobs = `**/homes/${homeId}/firmware/jobs/*`;
  await page.route(jobs, async (route) => {
    const url = route.request().url();
    if (offline) {
      expectHttpError(url, 503);
      await route.fulfill({ status: 503, json: { error: 'Хаб не в сети' } });
      return;
    }
    if (url.endsWith('/active') || url.endsWith('/' + job?.id)) {
      await route.fulfill({ json: { job } });
      return;
    }
    expectHttpError(url, 404);
    await route.fulfill({ status: 404, json: { error: 'Задание обновления не найдено' } });
  });
  try {
    const file = panel.getByLabel('Файл приложения');
    const refresh = panel.getByRole('button', { name: 'Проверить статус' });
    await refresh.click();
    await expect(file).toBeDisabled();
    await expect(controller).toHaveValue('fcplcn-demo-utility');
    await expect(panel.getByRole('status')).toContainText('Гостиная');
    await expect(panel.getByRole('status')).toContainText(active.deviceId);
    assert.equal(await saved(), active.id);
    offline = true;
    await refresh.click();
    await expect(panel.getByRole('alert')).toContainText('Хаб не в сети');
    await expect(file).toBeDisabled();
    assert.equal(await saved(), active.id);
    offline = false;
    job = { ...active, id: randomUUID(), deviceId: 'fcplcn-demo-garage', progress: 8 };
    await refresh.click();
    await expect(panel.locator('progress')).toHaveJSProperty('value', 8);
    await expect(panel.getByRole('status')).toContainText(job.deviceId);
    await expect(panel.getByRole('status')).not.toContainText(active.deviceId);
    assert.equal(await saved(), job.id);
    job = null;
    await refresh.click();
    await expect(file).toBeEnabled();
    await expect(panel.getByRole('alert')).toContainText('Результат обновления неизвестен');
    assert.equal(await saved(), null);
  } finally {
    await page.unroute(jobs);
  }
}

/** @brief Discover and pair a virtual PLC through the selected home's hub, without a second login. */
async function checkHubPlcDiscovery(
  page: Page,
  portal: FrameLocator,
  homeId: string,
  artifacts: string,
) {
  await portal.locator('[data-nav="devices"]').click();
  await expect(portal.locator('[data-nav="new-devices"]')).toHaveCount(0);
  const endpoint = `/api/v1/homes/${homeId}/hub/plc-discovery/`;
  const reply = (name: string) =>
    page.waitForResponse((response) => response.url().endsWith(endpoint + name));
  const [network, scan] = await Promise.all([
    reply('network'),
    reply('scan'),
    portal.getByRole('button', { name: 'Найти и добавить ПЛК' }).click(),
  ]);
  assert.equal(network.request().method(), 'GET');
  assert.equal(scan.request().method(), 'POST');
  assert.deepEqual(scan.request().postDataJSON(), {});
  assert.equal(scan.status(), 200, await scan.text());
  const dialog = portal.locator('dialog.local-plc-search[open]');
  await expect(dialog.locator('input')).toHaveCount(0);
  await expect(dialog.locator('.plc-search-network')).toContainText('192.0.2.1');
  await expect(dialog.locator('.plc-search-network')).toContainText('192.0.2.0/24');
  const deviceId = 'fcplcn-demo-kincony';
  const card = dialog.locator('article.new-device-card').filter({ hasText: 'Мастерская' });
  await expect(card).toContainText(deviceId);
  const viewport = page.viewportSize();
  const picture = card.locator('.plc-board-art');
  await expect(picture).toBeVisible();
  await dialog.screenshot({ path: path.join(artifacts, 'cloud-plc-search.png') });
  await dialog.getByRole('button', { name: 'Закрыть поиск ПЛК' }).click();
  await expect(dialog).toBeHidden();
  try {
    await page.setViewportSize({ width: 390, height: 844 });
    await portal.getByRole('button', { name: 'Найти и добавить ПЛК' }).click();
    await expect(dialog.locator('article').first().locator('.plc-board-art')).toBeInViewport({
      ratio: 1,
    });
    await expect.poll(() => dialog.evaluate((el) => el.clientWidth)).toBeLessThan(390);
    assert.ok(await dialog.evaluate((el) => el.scrollWidth <= el.clientWidth + 1));
    const board = await picture.boundingBox();
    assert.ok(board && board.width >= 190 && board.height >= 120);
    await page.screenshot({ path: path.join(artifacts, 'cloud-plc-search-mobile.png') });
  } finally {
    if (viewport) await page.setViewportSize(viewport);
  }
  const [added] = await Promise.all([
    reply('add'),
    card.getByRole('button', { name: 'Добавить' }).click(),
  ]);
  assert.deepEqual(added.request().postDataJSON(), { deviceId, ip: '192.0.2.41' });
  assert.ok(added.ok(), await added.text());
  await expect(dialog).toBeHidden({ timeout: 15000 });
  await expect(portal.locator(`[data-device-id="${deviceId}"]`)).toBeVisible();
  await portal.locator('[data-nav="overview"]').click();
}

/** @brief Save a scene's appearance through the owner Pult and check the same card on the hub overview. */
async function checkSceneAppearance(page: Page, portal: FrameLocator) {
  await checkBuiltinAppearance(portal.locator('.scene-cards'));
  await portal.locator('[data-nav="pult"]').click();
  await portal.locator('[data-pult-tab="scenes"]').click();
  await checkBuiltinAppearance(portal.locator('[data-pult-scene-group="instant"]'));
  const homeScene = portal.locator('[data-pult-scene="home"]').locator('..');
  await homeScene.locator('[data-pult-scene-edit="home"]').click();
  const editor = portal.locator('[data-scene-editor="home"]');
  await editor.locator('[data-scene-color-option="violet"]').click();
  await editor.locator('[data-scene-icon-option="moon"]').click();
  const save = editor.locator('[data-scene-save]');
  await expect(save).toBeEnabled();
  const [saved] = await Promise.all([
    page.waitForResponse(
      (reply) => reply.url().endsWith('/hub/scenes/home') && reply.request().method() === 'PUT',
    ),
    save.click(),
  ]);
  assert.equal(saved.status(), 200, await saved.text());
  await expect(editor).toBeHidden();
  await expect(homeScene).toHaveAttribute('data-scene-color', 'violet');
  await expect(homeScene.locator('.scene-art [data-icon="moon"]')).toBeVisible();
  await portal.getByRole('button', { name: 'Панель хаба', exact: true }).click();
  const quickHome = portal.locator('.scene-card[data-scene-id="home"]');
  await expect(quickHome).toHaveAttribute('data-scene-color', 'violet');
  await expect(quickHome.locator('.scene-art [data-icon="moon"]')).toBeVisible();
}

/** @brief Exercise a dry zone through the cloud owner portal and its embedded PLC editor. */
async function checkLeaks({
  page,
  portal,
  base,
  homeId,
  request,
}: {
  page: Page;
  portal: FrameLocator;
  base: string;
  homeId: string;
  request: CloudRequest;
}) {
  const deviceId = 'fcplcn-demo-utility';
  const id = 'leak-boiler';
  const route = `/homes/${homeId}/hub/devices/${deviceId}/service/controllers/leaks`;
  const valveUrl = `${base}/api/v1${route}/valve`;
  const card = portal.locator(`[data-pult-tile="${deviceId}/leaks/${id}"]`);
  await portal.locator('[data-nav="pult"]').click();
  await portal.locator('[data-pult-filter="leaks"]').click();
  await expect(card).toContainText('Ввод воды в котельной');
  const sensors = card.getByRole('list', { name: 'Датчики протечки' });
  await expect(sensors.getByRole('listitem')).toHaveCount(2);
  await expect(sensors.getByText('Сухо', { exact: true })).toHaveCount(2);
  await expect(card.locator('[data-leak-valve-status="closed"]')).toHaveText(
    'Реле крана выключено',
  );
  await expect(card.locator('[data-leak-valve]')).toHaveCount(0);

  await card.getByRole('button', { name: /Котельная.*Протечки/ }).click();
  await portal.locator('[data-module-tab="leaks"]').click();
  const detail = portal.locator(`[data-module="leaks"] [data-item-id="${id}"]`);
  const current = await request(route);
  assert.equal(current.status(), 200, await current.text());
  const { revision: baseRevision, items } = await current.json();
  const { closeSequence } = items.find((zone: { id: string }) => zone.id === id);
  const overview = await request(`/homes/${homeId}/hub/overview`);
  assert.equal(overview.status(), 200);
  const { bootId: expectedBootId } = (await overview.json()).devices.find(
    (device: { id: string }) => device.id === deviceId,
  );
  assert.ok(expectedBootId && Number.isInteger(closeSequence));

  /** @brief Check the displayed valve state against the confirmed cloud response. */
  async function setValve(open: boolean) {
    const pending = page.waitForResponse(
      (reply) => reply.url() === valveUrl && reply.request().method() === 'POST',
    );
    const command = detail.locator(`[data-leak-valve="${open ? 'open' : 'close'}"]`);
    if (open) {
      const confirmed = page.waitForEvent('dialog').then(async (dialog) => {
        const message = dialog.message();
        await dialog.accept();
        return message;
      });
      const [, message] = await Promise.all([command.click(), confirmed]);
      assert.match(message, /Открыть воду/);
    } else await command.click();
    const result = await pending;
    assert.equal(result.status(), 200, await result.text());
    assert.deepEqual(
      result.request().postDataJSON(),
      open
        ? { id, open, baseRevision, closeSequence, expectedBootId }
        : { id, open, expectedBootId },
    );
    const response = await result.json();
    assert.equal(response.ok, true);
    assert.equal(response.items.find((zone: { id: string }) => zone.id === id).valveOpen, open);
    await expect(detail).toContainText(`Реле крана · ${open ? 'включено' : 'выключено'}`);
  }
  await setValve(true);
  await setValve(false);

  await portal.locator(`[data-plc-configure="${deviceId}"]`).click();
  const editor = portal.frameLocator('[data-plc-settings-frame]');
  await expect(editor.locator('#app-view')).toBeVisible();
  await editor.locator('#tab-controllers').click();
  await editor.locator('#leaks-open').click();
  await expect(editor.locator('#leaks-page-title')).toHaveText('Защита от протечки');
  const zone = editor.locator(`[data-leak-id="${id}"]`);
  await expect(zone.locator('[data-leak-field="relayId"]')).toHaveValue('rly-0/10');
  const contacts = zone.locator('[data-leak-sensor-field="contact"]');
  await expect(contacts.nth(0)).toHaveValue('no');
  await expect(contacts.nth(1)).toHaveValue('nc');
  await expect(zone.locator('[data-leak-valve]')).toHaveText('Реле крана выключено');
  const saved = await request(route);
  assert.equal(saved.status(), 200, await saved.text());
  const savedZone = (await saved.json()).items.find((item: { id: string }) => item.id === id);
  assert.equal(savedZone.valveOpen, false);
  assert.equal(savedZone.closeSequence, closeSequence + 1);
  // The embedded service panel must use the boot displayed at confirmation, too.
  const opened = page.waitForResponse(
    (reply) => reply.url() === valveUrl && reply.request().method() === 'POST',
  );
  page.once('dialog', (dialog) => dialog.accept());
  await zone.locator('[data-leak-open]').click();
  const confirmed = await opened;
  assert.equal(confirmed.status(), 200, await confirmed.text());
  assert.deepEqual(confirmed.request().postDataJSON(), {
    id,
    open: true,
    baseRevision,
    closeSequence: savedZone.closeSequence,
    expectedBootId,
  });
  await expect(zone.locator('[data-leak-valve]')).toHaveText('Реле крана включено');
  await zone.locator('[data-leak-close]').click();
  await expect(zone.locator('[data-leak-valve]')).toHaveText('Реле крана выключено');
  await portal.locator('[data-plc-settings-back]').click();
  console.log(
    'FCPLCn cloud leak browser passed: Pult valve status, confirmed open/close from device detail, NO/NC settings in the embedded PLC editor.',
  );
}

/** @brief Create a restricted user and verify the resulting grants in a separate session. */
async function checkDirectUserCreation({
  page,
  browser,
  base,
  homeId,
  request,
  session,
}: {
  page: Page;
  browser: Browser;
  base: string;
  homeId: string;
  request: CloudRequest;
  session: Session;
}) {
  const previous = page.viewportSize();
  const login = 'direct-operator';
  const password = 'FCPLCn-direct-operator-123';
  const context = await browser.newContext({ viewport: { width: 390, height: 900 } });
  try {
    await page.setViewportSize({ width: 390, height: 900 });
    const anotherHome = await request('/homes', { name: 'Дом без выдачи доступа' });
    assert.equal(anotherHome.status(), 201);
    await page.locator('[data-cloud-nav="access"]').click();
    await page.getByRole('button', { name: 'Настроить доступ к домам', exact: true }).click();
    const open = page.getByRole('button', { name: 'Создать пользователя', exact: true });
    const dialog = page.getByRole('dialog', { name: 'Создать пользователя', exact: true });
    const passwordInput = dialog.getByLabel('Пароль', { exact: true });
    await open.click();
    await expect(dialog).toBeVisible();
    await passwordInput.fill(password);
    await page.keyboard.press('Escape');
    await expect(dialog).toBeHidden();
    await expect(open).toBeFocused();
    await open.click();
    await expect(dialog).toBeVisible();
    await expect(passwordInput).toHaveValue('');
    assert.equal(
      await dialog.evaluate((element) => element.scrollWidth > element.clientWidth),
      false,
      'New user dialog fits a phone screen',
    );
    await dialog.getByLabel('Логин', { exact: true }).fill(login.toUpperCase());
    await passwordInput.fill(password);
    await expect(dialog.getByLabel('Администратор', { exact: true })).not.toBeChecked();
    await dialog.getByLabel('Получать уведомления в облаке').uncheck();
    await dialog.getByLabel('Дом FCPLCn', { exact: true }).check();
    await expect(dialog.getByLabel('Дом без выдачи доступа', { exact: true })).not.toBeChecked();
    const responsePromise = page.waitForResponse(
      (response) =>
        response.url() === base + '/api/v1/admin/users' && response.request().method() === 'POST',
    );
    await dialog.getByRole('button', { name: 'Создать', exact: true }).click();
    const response = await responsePromise;
    assert.equal(response.status(), 201, await response.text());
    const { user } = await response.json();
    assert.equal(user.username, login);
    assert.equal(user.isAdmin, false);
    assert.equal(user.notificationsEnabled, false);
    assert.deepEqual(user.homeIds, [homeId]);
    assert.equal('password' in user, false);
    assert.equal('password_hash' in user, false);
    await expect(dialog).toBeHidden();
    await expect(open).toBeFocused();
    const userCard = page.locator(`[data-admin-user="${user.id}"]`);
    await expect(userCard).toBeVisible();
    await expect(userCard.getByLabel('Дом FCPLCn', { exact: true })).toBeChecked();
    const badge = userCard.locator('.person-avatar');
    const sample = await badge.screenshot();
    await badge.click();
    await userCard.locator('input[type=file]').setInputFiles({
      name: 'profile.png',
      mimeType: 'image/png',
      buffer: sample,
    });
    await userCard.locator('[data-avatar-save]').click();
    await expect(badge.locator('img')).toBeVisible();

    const member = await context.newPage();
    await member.goto(base);
    await member.getByLabel('Логин', { exact: true }).fill(login);
    await member.getByLabel('Пароль', { exact: true }).fill(password);
    await member.getByRole('button', { name: 'Войти', exact: true }).click();
    await expect(member.locator('#selected-home option')).toHaveCount(1);
    await expect(member.locator('#selected-home')).toHaveValue(homeId);
    await expect(member.locator('.account-button .avatar img')).toBeVisible();
    await expect(
      member
        .frameLocator('[data-hub-portal]')
        .getByRole('heading', { name: 'Пульт.', exact: true }),
    ).toBeVisible();
    await expect(member.locator('[data-cloud-nav="users"]')).toHaveCount(0);
    await expect(member.locator('[data-cloud-nav="telegram"]')).toHaveCount(0);
    assert.equal(
      (await request(`/homes/${homeId}/telegram`, undefined, 'GET', context)).status(),
      403,
    );
    await expect(member.locator('[data-cloud-nav="notifications"]')).toHaveCount(0);
    assert.equal((await session(context)).user?.id, user.id);
  } finally {
    await context.close();
    if (previous) await page.setViewportSize(previous);
  }
  console.log(
    'FCPLCn direct cloud user creation passed: mobile dialog, grants, private credentials and first sign-in.',
  );
}

/** @brief Accept an owner invitation from a separate browser context. */
async function joinAsViewer(page: Page, visitor: Page) {
  await page.locator('[data-cloud-nav="access"]').click();
  await page.getByLabel('Электронная почта', { exact: false }).fill('viewer@example.test');
  await page.getByLabel('Права доступа').selectOption('viewer');
  await page.getByRole('button', { name: 'Создать приглашение' }).click();
  const inviteURL = page.locator('.secret-card input[readonly]');
  await expect(inviteURL).toHaveValue(/(?:\/invite\/|\?invite=)/);
  await visitor.goto(await inviteURL.inputValue());
  await visitor.getByLabel('Ваше имя').fill('Анна · наблюдатель');
  await visitor.getByLabel('Электронная почта', { exact: true }).fill('viewer@example.test');
  await visitor.getByLabel('Пароль', { exact: true }).fill('FCPLCn-viewer-password-123');
  await visitor.getByRole('button', { name: 'Создать учётную запись' }).click();
  await expect(
    visitor.getByRole('combobox', { name: 'Выбрать дом' }).locator('option:checked'),
  ).toHaveText('Дом FCPLCn');
}

/** @brief A read-only viewer can page and reorder personal tiles without sending a command to the hub. */
async function checkTileLayout({
  visitor,
  base,
  homeId,
  request,
  session,
  artifacts,
}: {
  visitor: Page;
  base: string;
  homeId: string;
  request: CloudRequest;
  session: Session;
  artifacts: string;
}) {
  const viewer = visitor.context();
  const initialViewport = visitor.viewportSize();
  const scope = visitor.frameLocator('[data-hub-portal]');
  const slots = scope.locator('.pult-controls.paged:not(.departing) > [data-slot]');
  const first = slots.first();
  const route = `/homes/${homeId}/tile-layout`;
  const url = base + '/api/v1' + route;
  const seen: string[] = [];
  const record = (req: Request) => {
    if (req.url().endsWith('/tile-layout')) seen.push(req.url());
  };
  const reply = (method: string) =>
    visitor.waitForResponse((res) => res.url() === url && res.request().method() === method);
  const empty = { order: [], revision: 0 };
  visitor.on('request', record);
  try {
    const { user, csrfToken } = await session(viewer);
    assert.ok(user);
    const [read] = await Promise.all([reply('GET'), visitor.goto(base)]);
    assert.ok(read.request().headers()['x-fcplcn-csrf'] === csrfToken);
    assert.deepEqual(await read.json(), empty);
    await expect(visitor.locator('[data-hub-portal]')).toHaveAttribute('data-tile-pages', '');
    await expect(scope.locator('[data-layout-ready]')).toHaveAttribute('data-layout-ready', 'true');
    await expect(scope.locator('.tile-window')).toHaveAttribute('data-page', '1');
    for (const [name, width, height] of [
      ['desktop', 1344, 886],
      ['mobile', 390, 844],
    ] as const) {
      await visitor.setViewportSize({ width, height });
      await expect(first).toBeVisible();
      await visitor.evaluate(() => window.scrollTo({ top: 0, behavior: 'instant' }));
      await expect(first).toBeInViewport({ ratio: 0.99 });
      await expect(slots.last()).toBeInViewport({ ratio: 0.99 });
      await visitor.screenshot({
        path: path.join(artifacts, 'cloud-pult-' + name + '.png'),
        animations: 'disabled',
      });
      await visitor
        .locator('[data-hub-portal]')
        .evaluate((frame) => frame.scrollIntoView({ block: 'start', behavior: 'instant' }));
      await visitor.screenshot({
        path: path.join(artifacts, 'cloud-pult-grid-' + name + '.png'),
        animations: 'disabled',
      });
    }
    await visitor.setViewportSize({ width: 1040, height: 710 });
    await expect(slots.nth(1)).toBeVisible();
    const a = await first.getAttribute('data-pult-tile');
    const b = await slots.nth(1).getAttribute('data-pult-tile');
    assert.ok(a && b && a !== b);
    await expect(first.locator('[data-pult-command]')).toBeDisabled();
    const [saved] = await Promise.all([reply('PATCH'), first.press('Alt+ArrowRight')]);
    assert.equal(saved.status(), 200);
    assert.ok(saved.request().headers()['x-fcplcn-csrf'] === csrfToken);
    const layout = await saved.json();
    assert.equal(layout.revision, 1);
    assert.deepEqual(layout.order.slice(0, 2), [b, a]);
    assert.deepEqual(saved.request().postDataJSON(), { order: layout.order, revision: 0 });
    assert.deepEqual(await (await request(route)).json(), empty);
    await expect(first).toHaveAttribute('data-pult-tile', b);
    await scope.locator('.tile-pager [data-step-page="1"]').click();
    await expect(scope.locator('.tile-window')).toHaveAttribute('data-page', '2');
    const key = `fcplcn.pult.anchor.cloud.${homeId}.${user.id}`;
    assert.ok(Number(await visitor.evaluate((key) => localStorage.getItem(key), key)) > 0);
    const [refreshed] = await Promise.all([reply('GET'), visitor.reload()]);
    assert.deepEqual(await refreshed.json(), layout);
    await expect(scope.locator('.tile-window')).toHaveAttribute('data-page', '2');
    await scope.locator('.tile-pager [data-step-page="-1"]').click();
    await expect(first).toHaveAttribute('data-pult-tile', b);
    // Let another client save first. The portal should read its revision, never retry the PATCH.
    const compete = async (pending: Route) => {
      if (pending.request().method() === 'PATCH') await request(route, layout, 'PATCH', viewer);
      await pending.continue();
    };
    await visitor.route(url, compete);
    try {
      const [conflict] = await Promise.all([
        reply('PATCH'),
        visitor.waitForResponse(
          async (response) =>
            response.url() === url &&
            response.request().method() === 'GET' &&
            (await response.json()).revision === 2,
        ),
        first.press('Alt+ArrowRight'),
      ]);
      assert.equal(conflict.status(), 409);
      await expect(first).toHaveAttribute('data-pult-tile', b);
      assert.deepEqual(await (await request(route, undefined, 'GET', viewer)).json(), {
        ...layout,
        revision: 2,
      });
    } finally {
      await visitor.unroute(url, compete);
    }
    assert.ok(seen.length >= 5 && seen.every((address) => address === url));
    console.log(
      'FCPLCn cloud tile layout passed: personal viewer order, page, CSRF, reload, conflict.',
    );
  } finally {
    visitor.off('request', record);
    if (initialViewport) await visitor.setViewportSize(initialViewport);
  }
}

/** @brief Bind an isolated HTTP server and return the port selected by the OS. */
async function listen(server: Server, port: number) {
  await new Promise<void>((resolve) => server.listen(port, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  return address.port;
}

/** @brief Release HTTP clients and the test port before restarting or tearing down the fixture. */
async function closeServer(server: Server) {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
}

/** @brief Run the cloud browser flow against an isolated schema and an in-process demo hub. */
async function run() {
  const root = path.resolve(__dirname, '../..');
  if (!process.env.FCPLCN_CLOUD_TEST_DATABASE_URL) {
    const env =
      process.env.FCPLCN_CLOUD_TEST_ENV || '/Users/sergey/esp/build/fcplcn/cloud-dev/test.env';
    try {
      process.loadEnvFile(env);
    } catch {
      /* The explicit database variable remains required below. */
    }
  }
  const databaseURL = process.env.FCPLCN_CLOUD_TEST_DATABASE_URL;
  assert.ok(
    databaseURL,
    'Set FCPLCN_CLOUD_TEST_DATABASE_URL to the isolated PostgreSQL test service',
  );
  const module = async (file: string) => import(pathToFileURL(path.join(root, file)).href);
  const { CloudDatabase } = await module('cloud/dist/cloud/server/db.js');
  const { createCloudServer } = await module('cloud/dist/cloud/server/http.js');
  const { totp } = await module('cloud/dist/cloud/server/totp.js');
  const { CloudArtifacts } = await module('cloud/dist/cloud/server/artifacts.js');
  const { CloudFirmwareInstaller } = await module('hub/dist/server/cloud/firmware.js');
  const { cloudAppImage } = await module('hub/dist/tests/cloud-fixtures.js');
  const { createEngine } = await module('hub/dist/src/engine.js');
  const { Scenes } = await module('hub/dist/server/scenes.js');
  const { HubControl } = await module('hub/dist/server/control.js');
  const { dispatchHubRoute } = await module('hub/dist/server/control-routes.js');
  const { LabelStore } = await module('hub/dist/server/storage.js');
  const product = JSON.parse(await fs.readFile(path.join(root, 'config/product.json'), 'utf8'));
  const source = await fs.readFile(path.join(root, 'cloud/web/index.html'), 'utf8');
  const title = `${product.name} · Облако`;
  assert.ok(source.includes(`<title>${title}</title>`), 'Cloud title is readable before Vite runs');
  assert.doesNotMatch(source, /__PRODUCT_\w+__/);
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'fcplcn-cloud-browser-'));
  const artifacts = path.join(root, 'cloud/.artifacts');
  await fs.mkdir(artifacts, { recursive: true });
  const admin = new CloudDatabase(databaseURL);
  const schema = 'browser_' + randomBytes(8).toString('hex');
  await admin.query('CREATE SCHEMA ' + schema);
  const db = new CloudDatabase(databaseURL, { schema });
  const illustrationOnly = process.env.FCPLCN_CLOUD_BROWSER_ILLUSTRATION_ONLY === '1';
  const securityOnly = process.env.FCPLCN_CLOUD_BROWSER_SECURITY_ONLY === '1';
  const noticesOnly = process.env.FCPLCN_CLOUD_BROWSER_NOTICES_ONLY === '1';
  const leaksOnly = process.env.FCPLCN_CLOUD_BROWSER_LEAKS_ONLY === '1';
  const newUserOnly = process.env.FCPLCN_CLOUD_BROWSER_NEW_USER_ONLY === '1';
  const telegramOnly = process.env.FCPLCN_CLOUD_BROWSER_TELEGRAM_ONLY === '1';
  const camerasOnly = process.env.FCPLCN_CLOUD_BROWSER_CAMERAS_ONLY === '1';
  let server: Server | undefined;
  let activeControl: Control | undefined;
  let failurePage: Page | undefined;
  let engine, scenes, installer, browser, securityHarness;
  try {
    await db.migrate();
    const labels = new LabelStore(path.join(directory, 'hub'));
    engine = createEngine({
      mode: 'demo',
      product,
      brokerUrl: 'mqtt://127.0.0.1:1883',
      clientId: 'cloud-browser-' + schema,
      staleAfterMs: 45000,
      commandTimeoutMs: 8000,
      labels: labels.load(),
      onLabelsChanged(value: unknown) {
        labels.save(value);
      },
      demoDataDir: path.join(directory, 'hub'),
    });
    {
      securityHarness =
        require('../../hub/tests/house-security.browser.cts').instrumentSecurityEngine(engine);
      engine = securityHarness.engine;
    }
    await engine.start();
    scenes = new Scenes(engine, { directory: path.join(directory, 'hub'), demo: true });
    const control: Control = new HubControl({
      engine,
      scenes,
      product,
      mode: 'demo',
      dataDir: path.join(directory, 'hub'),
    });
    activeControl = control;
    let linkedId = '',
      online = true;
    const revoked = new Set<string>();
    const cameraTransportStarts = new Map<string, number>();
    let beforeInstall: (() => Promise<void>) | undefined;
    const bridge = {
      snapshot(id: string) {
        return {
          online: id === linkedId && online && !revoked.has(id),
          sessionId: 'browser-session',
          lastSeenAt: new Date().toISOString(),
          snapshot: id === linkedId ? control.overview() : null,
        };
      },
      async request(
        id: string,
        method: CloudMethod,
        route: string,
        body: Record<string, unknown> | undefined,
        actor: CloudActor,
      ) {
        assert.equal(id, linkedId);
        if (method === 'POST' && route.endsWith('/firmware/install')) await beforeInstall?.();
        if (
          method === 'POST' &&
          /^\/cameras\/[^/]+\/stream$/.test(route) &&
          body?.archiveAt === undefined
        )
          cameraTransportStarts.set(route, (cameraTransportStarts.get(route) ?? 0) + 1);
        try {
          return await dispatchHubRoute(control, method, route, body, {
            actor,
            cameraUpload: async (
              ...[stream, ticket, file, content, signal]: Parameters<CameraMediaUpload>
            ) => {
              const response = await fetch(
                `${config.publicOrigin}/api/v1/camera-media/${stream}/${file}`,
                {
                  method: 'PUT',
                  headers: {
                    Authorization: 'Bearer ' + ticket,
                    'Content-Type':
                      file === 'index.m3u8' ? 'application/vnd.apple.mpegurl' : 'video/mp2t',
                  },
                  body: Buffer.from(content),
                  signal,
                },
              );
              if (!response.ok)
                throw Object.assign(new Error('Media intake rejected'), {
                  statusCode: response.status,
                });
            },
            cameraArchiveDownloadUpload: async (
              ...[download, ticket, chunk, signal]: Parameters<CameraArchiveDownloadUpload>
            ) => {
              const { filename, size, offset, content } = chunk;
              const response = await fetch(
                `${config.publicOrigin}/api/v1/camera-downloads/${download}`,
                {
                  method: 'PUT',
                  headers: {
                    Authorization: 'Bearer ' + ticket,
                    'Content-Type': 'video/mp2t',
                    'X-FCPLCn-Archive-Name': filename,
                    'X-FCPLCn-Archive-Size': String(size),
                    'X-FCPLCn-Archive-Offset': String(offset),
                  },
                  body: Buffer.from(content),
                  signal,
                },
              );
              if (!response.ok)
                throw Object.assign(new Error('Archive download intake rejected'), {
                  statusCode: response.status,
                });
            },
          });
        } catch (error) {
          const status =
            error instanceof Error && 'statusCode' in error && typeof error.statusCode === 'number'
              ? error.statusCode
              : 503;
          return {
            status,
            data: { error: error instanceof Error ? error.message : String(error) },
          };
        }
      },
      revoke(id: string) {
        revoked.add(id);
      },
    };
    const broker = {
      async provision(id: string) {
        linkedId = id;
        return {
          username: id,
          password: randomBytes(32).toString('base64url'),
          brokerUrl: 'mqtts://localhost:8883',
        };
      },
      async revoke(id: string) {
        revoked.add(id);
      },
    };
    const config = {
      host: '127.0.0.1',
      port: 4100,
      publicOrigin: 'http://127.0.0.1:4100',
      secureCookies: false,
      databaseUrl: databaseURL,
      setupKey: randomBytes(24).toString('hex'),
      masterKey: randomBytes(32),
      dataDir: directory,
      brokerUrl: 'mqtts://localhost:8883',
      mqttUsername: 'browser-service',
      mqttPassword: 'unused-browser-test',
      publicBrokerUrl: 'mqtts://localhost:8883',
      allowInsecureLoopback: false,
    };
    installer = new CloudFirmwareInstaller({
      control,
      origin: () => config.publicOrigin,
      hubId: () => linkedId,
      isActive: () => online && Boolean(linkedId) && !revoked.has(linkedId),
      connection: () => (online ? 'browser-session' : null),
      dataDir: path.join(directory, 'hub'),
    });
    control.setFirmware(installer);
    const serverOptions = {
      config,
      db,
      product,
      bridge,
      broker,
      artifacts: new CloudArtifacts(directory, product.name),
      webDir: path.join(root, 'cloud/dist/web'),
      portalDir: path.join(root, 'cloud/dist/portal'),
      plcDir: path.join(root, 'cloud/dist/plc'),
    };
    const startServer = (): Server => createCloudServer(serverOptions);
    server = startServer();
    const port = await listen(server, 0);
    const base = 'http://127.0.0.1:' + port;
    config.publicOrigin = base;
    browser = await chromium.launch({ headless: true });
    await require('./web-update.browser.cts').checkCloudUpdate(browser, base, artifacts);
    await require('../../hub/tests/system-monitor.browser.cts').checkSystemMonitor(
      browser,
      base,
      'cloud',
      expect,
      artifacts,
    );
    await require('../../hub/tests/system-logs.browser.cts').checkSystemLogs(
      browser,
      base,
      'cloud',
      expect,
    );
    const owner = await browser.newContext({ viewport: { width: 1440, height: 1050 } });
    const page = await owner.newPage();
    failurePage = page;
    page.setDefaultTimeout(15000);
    const errors: (string | Error)[] = [],
      external: string[] = [],
      expectedHttpErrors = new Set<{ url: string; status: number; remaining: number }>();
    const expectHttpError = (url: string, status: number) => {
      const expected = { url, status, remaining: 1 };
      expectedHttpErrors.add(expected);
      return () => expectedHttpErrors.delete(expected);
    };
    page.on('pageerror', (error) => errors.push(error.message));
    page.on('console', (message) => {
      if (message.type() !== 'error') return;
      for (const expected of expectedHttpErrors) {
        if (
          expected.remaining &&
          message.location().url === expected.url &&
          message
            .text()
            .startsWith(
              `Failed to load resource: the server responded with a status of ${expected.status} (`,
            )
        ) {
          expected.remaining--;
          return;
        }
      }
      errors.push(`${message.text()} ${message.location().url}`);
    });
    page.on('request', (request) => {
      if (!request.url().startsWith(base) && !request.url().startsWith('data:image/jpeg;base64,'))
        external.push(request.url());
    });
    /** @brief Capture one cloud screen and verify the document fits the viewport. */
    async function shot(name: string) {
      await page.screenshot({
        path: path.join(artifacts, name + '.png'),
        fullPage: true,
        animations: 'disabled',
      });
      assert.equal(
        await page.evaluate(() => document.documentElement.scrollWidth > innerWidth),
        false,
        name + ': no horizontal scrolling',
      );
    }
    const session: Session = async (context = owner) =>
      context.request.get(base + '/api/v1/session').then((reply) => reply.json());
    const request = async (
      route: string,
      body?: unknown,
      method = body === undefined ? 'GET' : 'POST',
      context = owner,
    ) =>
      context.request.fetch(base + '/api/v1' + route, {
        method,
        headers: {
          Origin: base,
          'Content-Type': 'application/json',
          'X-FCPLCN-CSRF': (await session(context)).csrfToken || '',
        },
        ...(body === undefined ? {} : { data: body }),
      });

    /** @brief Check shared camera transport and session-local stream and grid state. */
    async function checkCloudMonitor({
      visitor,
      viewer,
      homeId,
      cameraId,
      secondCameraId,
    }: {
      visitor: Page;
      viewer: BrowserContext;
      homeId: string;
      cameraId: string;
      secondCameraId: string;
    }) {
      const tab = visitor.locator('[data-cloud-nav="cameras"]');
      await tab.click();
      const otherHomeKey = 'fcplcn.camera-monitor.' + randomUUID();
      const unrelatedLayout = JSON.stringify({ layout: '9', cameras: [] });
      await visitor.evaluate(
        ({ otherHomeKey, unrelatedLayout }) => localStorage.setItem(otherHomeKey, unrelatedLayout),
        { otherHomeKey, unrelatedLayout },
      );
      const cameraRoute = `/homes/${homeId}/hub/cameras`;
      const streamRoute = `/homes/${homeId}/hub/camera-streams`;
      const hubCamera = `/cameras/${cameraId}/stream`;
      const hls = process.env.FCPLCN_TEST_HLS_PLAYBACK === '1';

      await camerasBrowser.checkCameraMonitor({
        page: visitor,
        scope: visitor.frameLocator('[data-hub-portal]'),
        expect,
        id: cameraId,
        secondId: secondCameraId,
        prefix: `/api/v1${cameraRoute}`,
        reloadCameras: async () => {
          await visitor.reload();
          await tab.click();
        },
        whilePlaying: async ({
          streamId: viewerStream,
          playback,
        }: {
          streamId: string;
          playback: Record<string, unknown>;
        }) => {
          const before = cameraTransportStarts.get(hubCamera);
          const joined = await request(`${cameraRoute}/${cameraId}/stream`, playback);
          assert.equal(joined.status(), 202, await joined.text());
          const { id: ownerStream } = await joined.json();
          const local = await dispatchHubRoute(control, 'POST', hubCamera, playback);
          try {
            assert.notEqual(ownerStream, viewerStream);
            assert.equal(cameraTransportStarts.get(hubCamera), before);
            assert.equal(local.status, 202);
            const privateStatus = (id: string, context: BrowserContext) =>
              request(`${streamRoute}/${id}/status`, undefined, 'GET', context);
            assert.equal((await privateStatus(ownerStream, viewer)).status(), 404);
            assert.equal((await privateStatus(viewerStream, owner)).status(), 404);
            if (hls) {
              const cloudPlaylist = await request(`${streamRoute}/${ownerStream}/index.m3u8`);
              assert.equal(cloudPlaylist.status(), 200, await cloudPlaylist.text());
              assert.match(await cloudPlaylist.text(), /^#EXTM3U/);
              await expect
                .poll(() => control.cameras.streams.status(local.data.id).ready, { timeout: 15000 })
                .toBe(true);
              assert.match(
                (await control.cameras.streams.media(local.data.id, 'index.m3u8')).toString(),
                /^#EXTM3U/,
              );
            }
            assert.equal(
              (await request(`${streamRoute}/${ownerStream}`, {}, 'DELETE')).status(),
              200,
            );
            assert.equal((await privateStatus(viewerStream, viewer)).status(), 200);
            assert.doesNotThrow(() => control.cameras.streams.status(local.data.id));
          } finally {
            await control.cameras.streams.stop(local.data.id, {});
          }
        },
      });
      assert.equal(
        await visitor.evaluate((key) => localStorage.getItem(key), otherHomeKey),
        unrelatedLayout,
      );
      const monitor = async (context: BrowserContext) =>
        (await request(`${cameraRoute}/monitor`, undefined, 'GET', context)).json();
      const grids = (await monitor(viewer)).screens;
      assert.equal(grids.find(({ screen }: { screen: number }) => screen === 1).layout, 'focus');
      assert.equal(grids.find(({ screen }: { screen: number }) => screen === 2).layout, '9');
      assert.deepEqual((await monitor(owner)).screens, []);
    }

    await page.goto(base);
    await expect(page).toHaveTitle(title);
    await expect(page.getByLabel('Логин', { exact: true })).toHaveValue('admin');
    await expect(page.getByLabel('Пароль', { exact: true })).toHaveValue('');
    const mint = 'rgb(131, 229, 193)';
    await expect(page.locator('html')).toHaveCSS('background-color', 'rgb(16, 19, 23)');
    await expect(page.locator('.auth-card .brand-symbol .icon')).toHaveCSS('color', mint);
    assert.equal((await session()).setupRequired, false);

    const skipPassword = await browser.newContext();
    const skipPage = await skipPassword.newPage();
    try {
      await skipPage.goto(base);
      const login = skipPage.getByRole('button', { name: 'Войти', exact: true });
      await login.click();
      await expect(skipPage.getByRole('heading', { name: 'Задайте пароль' })).toBeVisible();
      const later = skipPage.getByRole('button', { name: 'Позже' });
      await expect(later).toHaveCSS('background-color', 'rgb(36, 43, 51)');
      await expect(later.locator('.icon')).toHaveCSS('color', mint);
      await later.hover();
      await expect(later).toHaveCSS('border-top-color', mint);
      await later.click();
      const start = skipPage.getByRole('heading', { name: 'Ваш первый дом' });
      await expect(start).toBeVisible();
      await skipPage.getByRole('button', { name: 'Выйти из облака' }).click();
      await login.click();
      await expect(start).toBeVisible();
    } finally {
      await skipPassword.close();
    }

    await page.getByRole('button', { name: 'Войти', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Задайте пароль' })).toBeVisible();
    await expect(
      page.getByRole('checkbox', { name: 'Изменить пароль', exact: true }),
    ).toBeChecked();
    await expect(
      page.getByRole('button', { name: 'Сохранить учётные данные', exact: true }),
    ).toBeDisabled();
    await page.getByLabel('Логин', { exact: true }).fill('sergey');
    await expect(page.getByLabel('Текущий пароль', { exact: true })).toHaveValue('');
    await page.getByLabel('Новый пароль', { exact: true }).fill('FCPLCn-owner-password-123');
    await expect(page.getByLabel('Логин', { exact: true })).toHaveValue('sergey');
    const credentialsSaved = page.waitForResponse(
      (response) =>
        response.url().endsWith('/auth/account') && response.request().method() === 'POST',
    );
    await page.getByRole('button', { name: 'Сохранить учётные данные', exact: true }).click();
    const accountReply = await credentialsSaved;
    assert.equal(accountReply.request().postDataJSON().username, 'sergey');
    assert.equal(accountReply.status(), 200);
    assert.equal((await accountReply.json()).user.username, 'sergey');
    await expect.poll(async () => (await session()).user?.username).toBe('sergey');
    await expect(page.getByRole('heading', { name: 'Профиль и безопасность' })).toBeVisible();
    const defaultId = (await session()).user?.id;
    const avatar = page.locator('.account-button .avatar img');
    const editor = page.locator('.account-grid .avatar-editor');
    await editor.locator('input[type=file]').setInputFiles({
      name: 'profile.png',
      mimeType: 'image/png',
      buffer: await page.locator('.cloud-topbar .brand-symbol').screenshot(),
    });
    await expect(editor.locator('[data-avatar-save]')).toBeEnabled();
    await expect(avatar).toHaveCount(0);
    await editor.locator('[data-avatar-save]').click();
    await expect(avatar).toHaveJSProperty('naturalWidth', 256);
    const savedPhoto = await avatar.getAttribute('src');
    assert.ok(savedPhoto);
    await shot('cloud-account-desktop');
    const oldLogin = await browser.newContext();
    assert.equal(
      (
        await request('/auth/login', { username: 'admin', password: '' }, 'POST', oldLogin)
      ).status(),
      401,
      'Changing the default credentials removes access through admin with an empty password',
    );
    await oldLogin.close();
    await closeServer(server);
    server = startServer();
    await listen(server, port);
    await page.reload();
    assert.equal((await session()).user?.username, 'sergey');
    await expect(avatar).toHaveAttribute('src', savedPhoto);
    assert.equal((await session()).user?.id, defaultId);
    assert.equal(
      Number((await db.query('SELECT count(*) AS count FROM cloud_users')).rows[0].count),
      1,
      'A restart preserves the renamed account and never recreates the default administrator',
    );
    await page.getByRole('button', { name: 'Выйти из облака' }).click();
    await expect(page.getByRole('heading', { name: 'Войти в свой дом' })).toBeVisible();
    await page.getByLabel('Логин', { exact: true }).fill('sergey');
    await page.getByLabel('Пароль', { exact: true }).fill('FCPLCn-owner-password-123');
    await page.getByRole('button', { name: 'Войти', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Ваш первый дом' })).toBeVisible();
    await page.getByRole('button', { name: 'Добавить дом', exact: true }).last().click();
    await page.getByLabel('Название', { exact: true }).fill('Дом FCPLCn');
    await page.getByRole('button', { name: 'Создать дом', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Дом FCPLCn.' })).toBeVisible();
    const homeId = (await request('/homes').then((reply) => reply.json())).homes[0].id;
    await page.getByRole('button', { name: 'Получить код привязки' }).click();
    await expect(page.locator('.pair-code code')).toHaveText(/[0-9A-F]{4}-/);
    const pairCode = await page.locator('.pair-code code').innerText();
    const claim = await request('/hubs/claim', {
      code: pairCode,
      installationId: randomUUID(),
      name: 'Домашний Linux-хаб',
    });
    assert.equal(claim.status(), 200, await claim.text());
    await expect(page.locator('.connection-badge')).toContainText('Дом на связи');
    await shot('cloud-connection-desktop');
    if (process.env.FCPLCN_CLOUD_BROWSER_TILE_LAYOUT_ONLY === '1') {
      const viewer = await browser.newContext({ viewport: { width: 390, height: 900 } });
      try {
        const visitor = await viewer.newPage();
        await joinAsViewer(page, visitor);
        await checkTileLayout({ visitor, base, homeId, request, session, artifacts });
        assert.deepEqual(errors, []);
        assert.deepEqual(external, []);
      } finally {
        await viewer.close();
      }
      return;
    }
    let cameraId, secondCameraId;
    if (
      camerasOnly ||
      (!telegramOnly &&
        !newUserOnly &&
        !illustrationOnly &&
        !securityOnly &&
        !noticesOnly &&
        !leaksOnly &&
        process.env.FCPLCN_CLOUD_BROWSER_RESIZE_ONLY !== '1')
    ) {
      await page.locator('[data-cloud-nav="cameras"]').click();
      const cameraScope = page.frameLocator('[data-hub-portal]');
      const cameraPrefix = `/api/v1/homes/${homeId}/hub/cameras`;
      cameraId = await camerasBrowser.checkCameraPage({
        page,
        scope: cameraScope,
        expect,
        prefix: cameraPrefix,
        screenshot: (kind = 'photo') => shot(`cloud-camera-${kind}`),
      });
      await expect(cameraScope.locator('[data-camera-monitor]')).toBeVisible();
      secondCameraId = await camerasBrowser.addMonitorCamera((settings: Record<string, unknown>) =>
        request(`/homes/${homeId}/hub/cameras`, settings),
      );
      await page.locator('[data-cloud-nav="control"]').click();
      await cameraScope.locator('[data-nav="pult"]').click();
      await cameraScope.locator('[data-pult-tab="cameras"]').click();
      await expect(
        cameraScope.locator(
          `[data-pult-cameras] [data-camera-card="${cameraId}"] [data-camera-thumbnail] img`,
        ),
      ).toBeVisible();
      await expect(cameraScope.locator('[data-pult-cameras] [data-camera-settings]')).toHaveCount(
        0,
      );
      await expect(cameraScope.locator('[data-camera-monitor]')).toHaveCount(0);
      if (process.env.FCPLCN_TEST_HLS_PLAYBACK === '1')
        await camerasBrowser.checkCameraPlayback({
          page,
          scope: cameraScope,
          expect,
          id: cameraId,
          prefix: cameraPrefix,
        });
      await cameraScope.getByRole('button', { name: 'Панель хаба', exact: true }).click();
      await camerasBrowser.checkSecurityCamera({
        page,
        scope: cameraScope,
        expect,
        id: cameraId,
        prefix: cameraPrefix,
      });
      if (camerasOnly) {
        const viewer = await browser.newContext({ viewport: { width: 390, height: 900 } });
        try {
          const visitor = await viewer.newPage();
          await joinAsViewer(page, visitor);
          await camerasBrowser.checkPultSecurityCamera({
            page: visitor,
            scope: visitor.frameLocator('[data-hub-portal]'),
            expect,
            id: cameraId,
            prefix: cameraPrefix,
          });
          await checkCloudMonitor({ visitor, viewer, homeId, cameraId, secondCameraId });
        } finally {
          await viewer.close();
        }
        assert.deepEqual(errors, []);
        assert.deepEqual(external, []);
        console.log('FCPLCn cloud cameras passed: profiles, fresh JPEGs and shared Monitor.');
        return;
      }
      await page.locator('[data-cloud-nav="connection"]').click();
    }
    if (
      telegramOnly ||
      (!newUserOnly &&
        !illustrationOnly &&
        !securityOnly &&
        !noticesOnly &&
        !leaksOnly &&
        process.env.FCPLCN_CLOUD_BROWSER_RESIZE_ONLY !== '1')
    ) {
      const settings = await request(`/homes/${homeId}/telegram`);
      assert.equal(settings.status(), 200, await settings.text());
      const telegram = await settings.json();
      assert.equal(telegram.config.enabled, false);
      assert.equal(telegram.config.tokenConfigured, false);
      assert.equal(Object.hasOwn(telegram.config, 'token'), false);
      await require('./telegram.browser.cts').checkTelegram({
        page,
        base,
        homeId,
        artifacts,
        expectHttpError,
      });
      const portal = page.frameLocator('[data-hub-portal]');
      await portal.locator('[data-device-id="fcplcn-demo-living"]').waitFor();
      await expect(portal.locator('[data-nav="telegram"]')).toHaveCount(0);
      if (telegramOnly) {
        assert.deepEqual(errors, []);
        assert.deepEqual(external, []);
        return;
      }
    }
    if (
      newUserOnly ||
      (!illustrationOnly &&
        !securityOnly &&
        !noticesOnly &&
        !leaksOnly &&
        process.env.FCPLCN_CLOUD_BROWSER_RESIZE_ONLY !== '1')
    ) {
      await checkDirectUserCreation({ page, browser, base, homeId, request, session });
      if (newUserOnly) {
        assert.deepEqual(errors, []);
        assert.deepEqual(external, []);
        return;
      }
      await page.locator('.cloud-topbar .brand').click();
    }
    await page.locator('[data-cloud-nav="control"]').click();
    const portal = page.frameLocator('[data-hub-portal]');
    await portal.locator('[data-device-id="fcplcn-demo-living"]').waitFor();
    // The portal is built separately. Check the actual drawings on both sides of the iframe.
    for (const [cloudTab, hubTab] of [
      ['control', 'pult'],
      ['connection', 'devices'],
      ['history', 'activity'],
    ]) {
      const shape = await page.locator(`[data-cloud-nav="${cloudTab}"] svg path`).getAttribute('d');
      assert.ok(shape);
      await expect(portal.locator(`[data-nav="${hubTab}"] svg path`)).toHaveAttribute('d', shape);
    }
    await checkHubPlcDiscovery(page, portal, homeId, artifacts);
    if (!illustrationOnly && !securityOnly && !noticesOnly && !leaksOnly)
      await require('./portal-resize.cts').checkPortalResize({
        page,
        artifacts,
        deviceId: 'fcplcn-demo-living',
      });
    if (process.env.FCPLCN_CLOUD_BROWSER_RESIZE_ONLY === '1') {
      assert.deepEqual(errors, []);
      assert.deepEqual(external, []);
      return;
    }
    if (!illustrationOnly && !securityOnly && !noticesOnly)
      await checkLeaks({ page, portal, base, homeId, request });
    if (leaksOnly) {
      assert.deepEqual(errors, []);
      assert.deepEqual(external, []);
      return;
    }
    if (!securityOnly && !noticesOnly)
      await require('../../hub/tests/illustration.browser.cts').checkIllustration({
        page,
        scope: portal,
        expect,
        artifacts,
        label: 'cloud',
        persisted: () => new LabelStore(path.join(directory, 'hub')).load(),
        request: (route: string, body?: unknown, method = body === undefined ? 'GET' : 'PATCH') =>
          request('/homes/' + homeId + '/hub' + route, body, method),
      });
    if (securityOnly)
      await require('../../hub/tests/house-security.browser.cts').checkHouseSecurity({
        page,
        scope: portal,
        request: (route: string, body?: unknown, method = body === undefined ? 'GET' : 'POST') =>
          request('/homes/' + homeId + '/hub' + route, body, method),
        harness: securityHarness,
        control,
        artifacts,
        label: 'cloud',
        expect,
      });
    if (!illustrationOnly && !securityOnly && !noticesOnly) {
      await portal.locator('[data-nav="pult"]').click();
      await portal.locator('[data-pult-filter="irrigation"]').click();
      const garden = portal.locator(
        '[data-pult-tile="fcplcn-demo-utility/irrigation/irrigation-garden"]',
      );
      await expect(garden).toContainText('Полив сада');
      await expect(garden).toContainText('07:00');
      await garden.getByRole('button', { name: 'Настроить правило «Полив сада»' }).click();
      const editor = portal.frameLocator('[data-plc-settings-frame]');
      const rule = editor.locator('[data-irrigation-id="irrigation-garden"]');
      await expect(rule).toBeVisible();
      await expect(rule.locator('[data-irrigation-field="startTime"]')).toHaveValue('07:00');
      const tank = rule.locator('[data-irrigation-field="tankId"]');
      await expect(tank).toHaveValue('tank-water');
      for (const tankId of ['', 'tank-water']) {
        await tank.selectOption(tankId);
        const reply = page.waitForResponse(
          (r) =>
            r.request().method() === 'POST' && r.url().endsWith('/service/controllers/irrigation'),
        );
        await editor.locator('#irrigation-save').click();
        const response = await reply;
        assert.equal(response.status(), 200, await response.text());
        const saved = (await response.json()).items.find(
          (row: { id: string }) => row.id === 'irrigation-garden',
        );
        assert.equal(saved.tankId, tankId);
        if (tankId === '') assert.equal(saved.waterAvailable, null);
      }
      await portal.locator('[data-plc-settings-back]').click();
    }
    if (!illustrationOnly && !securityOnly) {
      await portal.locator('[data-nav="overview"]').click();
      await portal.locator('[data-device-id="fcplcn-demo-utility"]').click();
      await portal.locator('[data-plc-configure="fcplcn-demo-utility"]').click();
      const tankEditor = portal.frameLocator('[data-plc-settings-frame]');
      await tankEditor.locator('#app-view').waitFor({ state: 'visible' });
      await tankEditor.locator('#tab-controllers').click();
      await tankEditor.locator('#tanks-open').click();
      await require('../../hub/tests/plc-notices.browser.cts').checkPLCNotices({
        page,
        scope: portal,
        service: base + '/api/v1/homes/' + homeId + '/hub/devices/fcplcn-demo-utility/service',
        tankId: 'tank-water',
        artifacts,
        label: 'cloud',
        expect,
      });
      await portal.locator('[data-plc-settings-back]').click();
      await portal.locator('[data-nav="overview"]').click();
      if (noticesOnly) {
        assert.deepEqual(errors, []);
        assert.deepEqual(external, []);
        return;
      }
      assert.equal(await portal.locator('.scene-cards .scene-card').count(), 3);
      await checkSceneAppearance(page, portal);
      await portal.locator('[data-device-id="fcplcn-demo-living"]').click();
      assert.equal(await portal.locator('.scene-cards .scene-card').count(), 0);
      const light = portal.locator('[data-item-id="light-main"] button');
      const pending = page.waitForResponse(
        (reply) =>
          reply.url().endsWith('/hub/devices/fcplcn-demo-living/commands') &&
          reply.request().method() === 'POST',
      );
      await light.click();
      assert.equal((await (await pending).json()).status, 'applied');
      await portal.locator('[data-plc-configure="fcplcn-demo-living"]').click();
      const plc = portal.frameLocator('[data-plc-settings-frame]');
      await plc.locator('#app-view').waitFor({ state: 'visible' });
      assert.equal(await portal.locator('.scene-cards .scene-card').count(), 0);
      await plc.locator('#tab-network').click();
      await plc.locator('#network-open-rs485').click();
      await expect(plc.locator('#rs485-diagnostics-mode')).toHaveText('Активный режим CLIENT');
      await plc.locator('#rs485-probe-address').fill('7');
      await plc.locator('#rs485-probe-submit').click();
      await expect(plc.locator('#rs485-probe-result')).toContainText('217 · 0x00D9');
      await plc.locator('#tab-system').click();
      const storageTarget = plc.locator('#config-storage-target');
      await expect(storageTarget).toBeEnabled();
      const storageSaved = page.waitForResponse(
        (reply) =>
          reply.url().endsWith('/service/config-storage') && reply.request().method() === 'POST',
      );
      await storageTarget.selectOption('nvs');
      assert.equal((await storageSaved).status(), 200);
      await expect(storageTarget).toHaveValue('nvs');
      await expect(plc.locator('#config-storage-effective')).toHaveText('NVS');
      await plc.locator('#device-name').fill('PLC через облако');
      const savedConfig = page.waitForResponse(
        (reply) => reply.url().endsWith('/service/config') && reply.request().method() === 'POST',
      );
      await plc.locator('#system-form button[type="submit"]').click();
      assert.equal((await savedConfig).status(), 200);
      const saved = await request(
        '/homes/' + homeId + '/hub/devices/fcplcn-demo-living/service/config',
      ).then((reply) => reply.json());
      assert.equal(saved.device.name, 'PLC через облако');
      await shot('cloud-plc-settings-desktop');
      await page.locator('[data-cloud-nav="firmware"]').click();
      const firmware = page.locator('[data-cloud-firmware]');
      await expect(firmware.getByRole('heading', { name: 'Прошивка PLC' })).toBeVisible();
      await checkLostFirmware(page, homeId, expectHttpError);
      await checkFirmwareSelection(page, homeId, serverOptions.artifacts, cloudAppImage(32768));
      await expect(
        firmware.getByRole('combobox', { name: 'Контроллер', exact: true }),
      ).toContainText('Гостиная (fcplcn-demo-living)');
      await firmware
        .getByRole('combobox', { name: 'Контроллер', exact: true })
        .selectOption('fcplcn-demo-living');
      const uploads = [];
      const recordUpload = (request: Request) => {
        if (request.method() === 'POST' && request.url().endsWith('/firmware'))
          uploads.push(request.url());
      };
      page.on('request', recordUpload);
      await firmware.getByLabel('Файл приложения').setInputFiles({
        name: 'not-firmware.txt',
        mimeType: 'text/plain',
        buffer: Buffer.alloc(300),
      });
      await firmware.getByRole('button', { name: 'Загрузить и обновить' }).click();
      await expect(
        firmware.getByRole('alert').filter({ hasText: 'Выберите бинарник приложения' }),
      ).toBeVisible();
      assert.equal(uploads.length, 0, 'Invalid files are rejected before upload');
      const image = cloudAppImage(32768);
      await firmware.getByLabel('Файл приложения').setInputFiles({
        name: 'FCPLCn.bin',
        mimeType: 'application/octet-stream',
        buffer: image,
      });
      const uploaded = page.waitForResponse(
        (reply) => reply.request().method() === 'POST' && reply.url().endsWith('/firmware'),
      );
      const installed = page.waitForResponse(
        (reply) =>
          reply.request().method() === 'POST' && /\/firmware\/[^/]+\/install$/.test(reply.url()),
      );
      const releaseInstall = Promise.withResolvers<void>();
      let installStarted = false;
      beforeInstall = () => {
        installStarted = true;
        return releaseInstall.promise;
      };
      try {
        page.once('dialog', (dialog) => dialog.accept());
        await firmware.getByRole('button', { name: 'Загрузить и обновить' }).click();
        assert.equal((await uploaded).status(), 201);
        await expect(firmware.getByRole('status')).toContainText('Ждём ответа хаба');
        await expect.poll(() => installStarted).toBe(true);
        await expect(firmware.getByRole('button', { name: 'Отменить загрузку' })).toHaveCount(0);
        await expect(firmware.getByRole('button', { name: 'Загрузить и обновить' })).toBeDisabled();
        await expect(firmware.getByRole('combobox')).toBeDisabled();
      } finally {
        beforeInstall = undefined;
        releaseInstall.resolve();
      }
      const installation = await installed;
      assert.equal(installation.status(), 202, await installation.text());
      const target = installation.request().postDataJSON();
      assert.equal(target.deviceId, 'fcplcn-demo-living');
      assert.equal(target.expectedBootId, saved.expectedBootId);
      assert.ok(Number.isSafeInteger(target.expectedConnectionGeneration));
      await expect(firmware.getByRole('status')).toContainText('Новая прошивка запущена', {
        timeout: 30000,
      });
      await expect(firmware.locator('.notice.success')).toContainText(
        'новый образ и загрузочный раздел',
      );
      assert.equal(uploads.length, 1, 'A GUI installation uploads its artifact exactly once');
      const runningFirmware = await request(
        '/homes/' + homeId + '/hub/devices/fcplcn-demo-living/service/firmware',
      ).then((reply) => reply.json());
      assert.equal(runningFirmware.imageId, image.subarray(176, 208).toString('hex'));
      assert.equal(runningFirmware.version, '1.0.0-cloud-test');
      const afterFirmware = await request(
        '/homes/' + homeId + '/hub/devices/fcplcn-demo-living/service/config',
      ).then((reply) => reply.json());
      const { expectedBootId: previousBoot, ...beforeSettings } = saved;
      const { expectedBootId: runningBoot, ...afterSettings } = afterFirmware;
      assert.ok(
        previousBoot && runningBoot && previousBoot !== runningBoot,
        'Cloud OTA starts a new PLC boot before accepting editor commands',
      );
      assert.deepEqual(
        afterSettings,
        beforeSettings,
        'Cloud OTA preserves the complete PLC configuration',
      );
      await shot('cloud-firmware-desktop');
      await page.setViewportSize({ width: 390, height: 900 });
      await shot('cloud-firmware-mobile');
      await page.setViewportSize({ width: 1440, height: 1050 });
      await expect(firmware.getByRole('status')).toContainText('fcplcn-demo-living');
      await firmware.getByRole('combobox').selectOption('fcplcn-demo-utility');
      await firmware.getByRole('button', { name: 'Проверить статус' }).click();
      await expect(firmware.getByRole('status')).toHaveCount(0);
      await expect(firmware.locator('.notice.success')).toHaveCount(0);
      page.off('request', recordUpload);
    }
    const viewer = await browser.newContext({ viewport: { width: 390, height: 900 } });
    const visitor = await viewer.newPage();
    await joinAsViewer(page, visitor);
    const legacy = await browser.newContext();
    assert.equal(
      (
        await request(
          '/auth/login',
          { email: 'viewer@example.test', password: 'FCPLCn-viewer-password-123' },
          'POST',
          legacy,
        )
      ).status(),
      200,
      'Existing email-based account clients remain compatible with the username login API',
    );
    assert.equal((await session(legacy)).user?.username, 'viewer@example.test');
    await legacy.close();
    const readPortal = visitor.frameLocator('[data-hub-portal]');
    await expect(readPortal.getByRole('heading', { name: 'Пульт.', exact: true })).toBeVisible();
    await expect(visitor.locator('[data-cloud-nav="users"]')).toHaveCount(0);
    await expect(visitor.locator('[data-cloud-nav="connection"]')).toHaveCount(0);
    await expect(visitor.locator('[data-cloud-nav="notifications"]')).toHaveCount(1);
    await checkTileLayout({ visitor, base, homeId, request, session, artifacts });
    await readPortal.locator('[data-pult-tab="scenes"]').click();
    await expect(readPortal.locator('[data-pult-scene="home"]')).toBeDisabled();
    await expect(readPortal.locator('[data-pult-scene-edit]')).toHaveCount(0);
    if (cameraId) {
      await visitor.locator('[data-cloud-nav="cameras"]').click();
      const camera = readPortal.locator(`[data-camera-card="${cameraId}"]`);
      await expect(camera).toContainText('Камера у ворот');
      await expect(camera.locator('[data-camera-settings]')).toHaveCount(0);
      await expect(readPortal.locator('[data-camera-add]')).toHaveCount(0);
      const thumbnail = camera.locator('[data-camera-thumbnail]');
      await expect(thumbnail.locator('img')).toBeVisible();
      const cameraRoute = `/homes/${homeId}/hub/cameras`;
      const list = await request(cameraRoute, undefined, 'GET', viewer);
      assert.deepEqual(Object.keys((await list.json()).cameras[0]).sort(), [
        'id',
        'name',
        'recordingStatus',
        'revision',
      ]);
      assert.equal((await request(cameraRoute, {}, 'POST', viewer)).status(), 403);
      if (process.env.FCPLCN_TEST_HLS_PLAYBACK === '1')
        await expect(thumbnail.locator('[data-camera-rec]')).toHaveText('REC');
      await thumbnail.click();
      const photo = readPortal.getByRole('dialog', { name: 'Камера у ворот' });
      const channels = photo.getByRole('combobox', { name: 'Профиль потока' });
      await expect(channels).toHaveValue('2');
      const [selectedPhoto] = await Promise.all([
        visitor.waitForResponse((response) =>
          response.url().endsWith(`${cameraRoute}/${cameraId}/snapshot?channel=1`),
        ),
        channels.selectOption('1'),
      ]);
      assert.equal(selectedPhoto.status(), 200, await selectedPhoto.text());
      await photo.getByRole('button', { name: 'Закрыть' }).click();
      await checkCloudMonitor({ visitor, viewer, homeId, cameraId, secondCameraId });
      await visitor.locator('[data-cloud-nav="control"]').click();
      await camerasBrowser.checkPultSecurityCamera({
        page: visitor,
        scope: readPortal,
        expect,
        id: cameraId,
        prefix: `/api/v1${cameraRoute}`,
      });
    }
    const openViewerOverview = () =>
      readPortal.getByRole('button', { name: 'Панель хаба', exact: true }).click();
    await openViewerOverview();
    await readPortal.locator('[data-device-id="fcplcn-demo-living"]').click();
    await expect(readPortal.locator('[data-item-id="light-main"] button')).toBeDisabled();
    assert.equal(await readPortal.locator('[data-security-demo-touch]').count(), 0);
    assert.equal(
      (
        await request(
          '/homes/' + homeId + '/hub/devices/fcplcn-demo-garage/security/key',
          {},
          'POST',
          viewer,
        )
      ).status(),
      403,
    );
    await expect(readPortal.locator('[data-edit-illustration]')).not.toBeVisible();
    assert.equal(await readPortal.locator('[data-illustration-picker]').count(), 0);
    assert.equal(
      (
        await request(
          '/homes/' + homeId + '/hub/devices/fcplcn-demo-garage',
          { name: 'Гараж', room: '', illustrationId: 'house' },
          'PATCH',
          viewer,
        )
      ).status(),
      403,
    );
    assert.equal(await readPortal.locator('[data-plc-configure]').count(), 0);
    assert.equal(await visitor.locator('[data-cloud-nav="access"]').count(), 0);
    assert.equal(await visitor.locator('[data-cloud-nav="firmware"]').count(), 0);
    assert.equal(
      (
        await request('/homes/' + homeId + '/firmware/jobs/active', undefined, 'GET', viewer)
      ).status(),
      403,
    );
    const denied = await request(
      '/homes/' + homeId + '/hub/devices/fcplcn-demo-living/commands',
      { controller: 'lights', itemId: 'light-main', value: true },
      'POST',
      viewer,
    );
    assert.equal(denied.status(), 403);
    const second = await request('/homes', { name: 'Другой дом' }).then((reply) => reply.json());
    assert.ok(
      [403, 404].includes(
        (await request('/homes/' + second.id, undefined, 'GET', viewer)).status(),
      ),
      'Another home is not disclosed to the observer',
    );
    const third = await request('/homes', { name: 'Тестовый дом' }).then((reply) => reply.json());
    await page.locator('[data-cloud-nav="users"]').click();
    const viewerSettings = page
      .locator('[data-admin-user]')
      .filter({ hasText: 'viewer@example.test' });
    const viewerNotifications = viewerSettings.getByLabel('Получать уведомления в облаке');
    const viewerSecondHome = viewerSettings.getByLabel('Другой дом', { exact: true });
    await viewerSecondHome.check();
    await viewerNotifications.uncheck();
    await viewerSettings.getByRole('button', { name: 'Сохранить', exact: true }).click();
    await expect(viewerSettings.getByRole('status')).toHaveText('Изменения сохранены');
    await expect(visitor.locator('#selected-home option')).toHaveCount(2);
    await expect(visitor.locator('[data-cloud-nav="notifications"]')).toHaveCount(0, {
      timeout: 12000,
    });
    await viewerSecondHome.uncheck();
    await viewerNotifications.check();
    await viewerSettings.getByRole('button', { name: 'Сохранить', exact: true }).click();
    await expect(viewerSettings.getByRole('status')).toHaveText('Изменения сохранены');
    await expect(visitor.locator('#selected-home option')).toHaveCount(1);
    await expect(visitor.locator('[data-cloud-nav="notifications"]')).toHaveCount(1, {
      timeout: 12000,
    });
    await page.locator('.cloud-topbar .brand').click();
    const homeSelect = page.locator('#selected-home');
    for (const action of [
      {
        section: 'connection',
        endpoint: 'pairing',
        button: 'Получить код привязки',
        secret: '.pair-code code',
        field: 'code',
      },
      {
        section: 'access',
        endpoint: 'invites',
        button: 'Создать приглашение',
        secret: '.secret-card input[readonly]',
        field: 'url',
      },
    ]) {
      const source = `${base}/api/v1/homes/${second.id}/${action.endpoint}`;
      const destination = `${base}/api/v1/homes/${third.id}/${action.endpoint}`;
      const ready = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const open = async (id: string) => {
        await homeSelect.selectOption(id);
        await page.locator(`[data-cloud-nav="${action.section}"]`).click();
      };
      const button = page.getByRole('button', { name: action.button });
      const secret = page.locator(action.secret);
      await page.route(source, async (route) => {
        const result = await route.fetch();
        ready.resolve();
        await release.promise;
        await route.fulfill({ response: result });
      });
      try {
        await open(second.id);
        await button.click();
        await ready.promise;
        await open(third.id);
        await expect(button).toBeEnabled();
        const saved = page.waitForResponse(destination);
        await button.click();
        const expected = (await (await saved).json())[action.field];
        assert.ok(expected);
        const showExpected = () =>
          action.field === 'url'
            ? expect(secret).toHaveValue(expected)
            : expect(secret).toHaveText(expected);
        await showExpected();
        const stale = page.waitForResponse(source);
        release.resolve();
        await (await stale).finished();
        await page.evaluate(
          () =>
            new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))),
        );
        await showExpected();
      } finally {
        release.resolve();
        await page.unroute(source);
      }
    }
    await homeSelect.selectOption(homeId);
    await visitor.screenshot({
      path: path.join(artifacts, 'cloud-viewer-mobile.png'),
      fullPage: true,
    });
    assert.equal(
      await visitor.evaluate(() => document.documentElement.scrollWidth > innerWidth),
      false,
    );
    const membership = (
      await request('/homes/' + homeId + '/members').then((reply) => reply.json())
    ).members.find((member: { email: string | null }) => member.email === 'viewer@example.test');
    assert.ok(membership);
    assert.equal(
      (
        await request(
          '/homes/' + homeId + '/members/' + membership.userId,
          { role: 'operator', securityControl: false },
          'PATCH',
        )
      ).status(),
      200,
    );
    await expect(visitor.locator('.eyebrow').first()).toContainText('Пользователь');
    assert.equal(await visitor.locator('[data-cloud-nav="firmware"]').count(), 0);
    await openViewerOverview();
    await readPortal.locator('[data-device-id="fcplcn-demo-living"]').click();
    await expect(readPortal.locator('[data-item-id="light-main"] button')).toBeEnabled();
    assert.equal(await readPortal.locator('[data-security-demo-touch]').count(), 0);
    assert.equal(
      (
        await request(
          '/homes/' + homeId + '/hub/devices/fcplcn-demo-garage/security/key',
          {},
          'POST',
          viewer,
        )
      ).status(),
      403,
    );
    await expect(readPortal.locator('[data-edit-illustration]')).not.toBeVisible();
    assert.equal(await readPortal.locator('[data-illustration-picker]').count(), 0);
    assert.equal(
      (
        await request(
          '/homes/' + homeId + '/hub/devices/fcplcn-demo-garage',
          { name: 'Гараж', room: '', illustrationId: 'house' },
          'PATCH',
          viewer,
        )
      ).status(),
      403,
    );
    assert.equal(
      (
        await request('/homes/' + homeId + '/hub/overview').then((reply) => reply.json())
      ).devices.find((device: { id: string }) => device.id === 'fcplcn-demo-garage').illustrationId,
      securityOnly ? 'board' : 'garage',
    );
    if (securityOnly) {
      assert.equal(
        (
          await request(
            '/homes/' + homeId + '/members/' + membership.userId,
            { role: 'operator', securityControl: true },
            'PATCH',
          )
        ).status(),
        200,
      );
      await openViewerOverview();
      await expect(readPortal.locator('[data-device-id="fcplcn-demo-living"]')).toBeVisible();
      await readPortal.locator('[data-device-id="fcplcn-demo-living"]').click();
      await expect(readPortal.locator('[data-security-demo-touch]')).toBeEnabled();
      const touchReply = visitor.waitForResponse(
        (reply) =>
          reply.url().endsWith('/devices/fcplcn-demo-living/security/key') &&
          reply.request().method() === 'POST',
      );
      const before = (
        await request('/homes/' + homeId + '/hub/overview').then((reply) => reply.json())
      ).scenes.runs.length;
      await readPortal.locator('[data-security-demo-touch]').click();
      assert.equal((await touchReply).status(), 200);
      await expect
        .poll(
          async () => {
            const state = await request('/homes/' + homeId + '/hub/overview').then((reply) =>
              reply.json(),
            );
            return (
              state.houseSecurity?.desiredArmed === false && state.scenes.runs.length === before + 1
            );
          },
          { timeout: 15000 },
        )
        .toBe(true);
      online = false;
      await expect(visitor.locator('.connection-badge')).toContainText('Хаб недоступен');
      await expect(readPortal.locator('[data-house-security]')).toHaveAttribute(
        'data-house-stale',
        'true',
      );
      await expect(readPortal.locator('[data-house-security-count]')).toContainText(
        'Нет свежих подтверждений',
      );
      assert.deepEqual(errors, []);
      assert.deepEqual(external, []);
      await viewer.close();
      console.log(
        'FCPLCn cloud key permissions passed: owner and explicitly allowed operator touch; observer and ordinary operator denied.',
      );
      return;
    }
    if (illustrationOnly) {
      assert.deepEqual(errors, []);
      assert.deepEqual(external, []);
      await viewer.close();
      console.log(
        'FCPLCn cloud illustration permissions passed: owner edit, viewer/operator read-only UI and API denial.',
      );
      return;
    }
    await readPortal.locator('[data-nav="overview"]').click();
    await expect(readPortal.locator('[data-scene-run="home"]')).toBeDisabled();
    await expect(readPortal.locator('[data-scene-run="away"]')).toBeDisabled();
    await expect(readPortal.locator('[data-scene-run="prepare"]')).toBeEnabled();
    await readPortal.locator('[data-device-id="fcplcn-demo-living"]').click();
    const guard = readPortal.locator('[data-security-action]');
    if (await guard.count()) await expect(guard).toBeDisabled();
    await page.locator('[data-cloud-nav="connection"]').click();
    await page.setViewportSize({ width: 390, height: 900 });
    await shot('cloud-owner-mobile');
    await page.locator('.account-button').click();
    await page.getByLabel('Текущий пароль', { exact: true }).fill('FCPLCn-owner-password-123');
    await page.getByRole('button', { name: 'Настроить двухфакторную защиту' }).click();
    const secret = await page.locator('.secret-card>code').innerText();
    await page.getByLabel('Код подтверждения', { exact: true }).fill(totp(secret));
    await page.getByRole('button', { name: 'Подтвердить включение' }).click();
    await expect(page.getByText('Сохраните коды восстановления')).toBeVisible();
    await expect(page.locator('.facts')).toContainText('Включена');
    await page.getByRole('button', { name: 'Выйти из облака' }).click();
    await expect(page.getByRole('heading', { name: 'Войти в свой дом' })).toBeVisible();
    await page.getByLabel('Логин', { exact: true }).fill('sergey');
    await page.getByLabel('Пароль', { exact: true }).fill('FCPLCn-owner-password-123');
    await page.getByLabel('Код двухфакторной защиты', { exact: false }).fill(totp(secret));
    await page.getByRole('button', { name: 'Войти', exact: true }).click();
    await expect(page.locator('#selected-home')).toBeVisible();
    assert.equal((await session()).user?.totpEnabled, true);
    await page.locator('.cloud-topbar .brand').click();
    await page.locator('[data-cloud-nav="control"]').click();
    await portal.locator('[data-device-id="fcplcn-demo-living"]').waitFor();
    await require('../../hub/tests/house-security.browser.cts').checkHouseSecurity({
      page,
      scope: portal,
      request: (route: string, body?: unknown, method = body === undefined ? 'GET' : 'POST') =>
        request('/homes/' + homeId + '/hub' + route, body, method),
      harness: securityHarness,
      control,
      artifacts,
      label: 'cloud',
      expect,
    });
    const beforeOffline = engine.snapshot().commands.length;
    online = false;
    await expect(visitor.locator('.connection-badge')).toContainText('Хаб недоступен');
    await expect(readPortal.locator('[data-house-security]')).toHaveAttribute(
      'data-house-stale',
      'true',
    );
    await expect(readPortal.locator('[data-house-security-count]')).toContainText(
      'Нет свежих подтверждений',
    );
    await expect(readPortal.locator('[data-item-id="light-main"] button')).toBeDisabled();
    assert.equal(
      (
        await request(
          '/homes/' + homeId + '/hub/devices/fcplcn-demo-living/commands',
          { controller: 'lights', itemId: 'light-main', value: true },
          'POST',
          viewer,
        )
      ).status(),
      503,
    );
    assert.equal(
      engine.snapshot().commands.length,
      beforeOffline,
      'An offline cloud command is never queued locally',
    );
    assert.deepEqual(errors, []);
    assert.deepEqual(external, []);
    await viewer.close();
    console.log(
      'FCPLCn cloud browser passed: real PostgreSQL/auth, admin with empty password, editable persisted credentials and restart, legacy email login, home pairing, shared hub and PLC editor, confirmed command, real HTTP artifact upload and verified virtual PLC update, named invitations, observer/operator restrictions, cross-home isolation, TOTP and mobile layout.',
    );
    console.log(
      'Browser bridge uses real HubControl with virtual PLCs; TLS MQTT transport is covered independently.',
    );
  } catch (error) {
    if (failurePage)
      await failurePage
        .screenshot({ path: path.join(artifacts, 'cloud-browser-failure.png'), fullPage: true })
        .catch(() => {});
    throw error;
  } finally {
    if (browser) await browser.close();
    await installer?.stop();
    if (server) await closeServer(server);
    await activeControl?.close();
    await scenes?.stop();
    await engine?.stop();
    await db.close();
    await admin.query('DROP SCHEMA ' + schema + ' CASCADE');
    await admin.close();
    await fs.rm(directory, { recursive: true, force: true });
  }
}
run().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
