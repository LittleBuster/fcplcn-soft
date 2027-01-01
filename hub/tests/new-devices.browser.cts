/** @file Проверяет модели плат при поиске, подтверждение владельца и подключение PLC. */
'use strict';
import type { Browser, Page, Route } from 'playwright-core';
import type { SimRecord as Fixture } from '../../firmware/simulator/model.ts';

const assert: typeof import('node:assert/strict') = require('node:assert/strict');
const { expect }: typeof import('@playwright/test') = require('@playwright/test');

/** @brief Verify the link between discovered PLCs and the device enrollment screen. */
async function checkDiscoveryLink(browser: Browser, base: string) {
  const page = await browser.newPage({ viewport: { width: 360, height: 780 } });
  const scans: Fixture[] = [];
  try {
    await page.route(base + '/api/v1/plc-discovery/scan', (route) => {
      scans.push(route.request().postDataJSON());
      return route.fulfill({ json: { address: null, subnet: null, devices: [] } });
    });
    await page.route(base + '/api/v1/overview', async (route) => {
      const response = await route.fetch();
      await route.fulfill({ response, json: { ...(await response.json()), devices: [] } });
    });
    await page.clock.install();
    await page.goto(base + '/#new-devices');
    await page.getByRole('button', { name: 'Войти в хаб' }).click();
    await page.locator('[data-password-setup]').getByRole('button', { name: 'Позже' }).click();
    const search = page.getByRole('button', { name: 'Искать PLC', exact: true });
    await expect(search).toBeVisible();
    await page.reload();
    await expect(search).toBeVisible();
    await page.clock.fastForward(21_000);
    assert.deepEqual(
      scans,
      [],
      'Ссылка и таймер не должны запускать поиск без участия пользователя',
    );
    await search.click();
    await expect(page.getByRole('heading', { name: 'Укажите локальный IP хаба' })).toBeVisible();
    assert.deepEqual(scans, [{}]);

    await page.locator('[data-nav="devices"]').click();
    await expect(page.getByRole('heading', { name: 'Добавим первый контроллер?' })).toBeVisible();
    assert.equal(
      await page.evaluate(() => document.documentElement.scrollWidth > innerWidth),
      false,
    );
    await page.getByRole('button', { name: 'Найти и добавить ПЛК' }).click();
    await expect(page).toHaveURL(base + '/#new-devices');
    await expect(page.getByRole('heading', { name: 'Укажите локальный IP хаба' })).toBeVisible();
    assert.deepEqual(scans, [{}, {}]);
  } finally {
    await page.close();
  }
}

/** @brief Exercise enrollment from discovery, including older devices without board metadata. */
async function checkNewDevices({
  page,
  base,
  expectHttpError,
}: {
  page: Page;
  base: string;
  expectHttpError: (url: string, status: number) => () => void;
}) {
  await checkDiscoveryLink(page.context().browser()!, base);
  const address = '192.168.50.10';
  const device = {
    deviceId: 'fcplcn-browser-entry',
    name: 'PLC Прихожая',
    ip: '192.168.50.70',
    boardId: 'fcplc-080806-3v1',
    boardName: 'FCPLC-080806-3v1',
  };
  const factory = {
    deviceId: 'fcplcn-browser-new',
    name: 'Новый PLC',
    ip: '192.168.50.71',
    boardId: 'fcplcn-161608-1v0',
    boardName: 'FCPLCN-161608-1v0',
  };
  const offline = { deviceId: 'fcplcn-browser-known', name: 'PLC без связи', ip: '192.168.50.72' };
  const legacy = { deviceId: 'fcplcn-browser-legacy', name: 'PLC без модели', ip: '192.168.50.73' };
  const kincony = {
    deviceId: 'fcplcn-browser-kincony',
    name: 'PLC KinCony',
    ip: '192.168.50.74',
    boardId: 'kincony-b8',
    boardName: 'KINCONY-B8',
  };
  const kinconyB16 = {
    deviceId: 'fcplcn-browser-kincony-b16',
    name: 'PLC Электрощит',
    ip: '192.168.50.75',
    boardId: 'kincony-b16',
    boardName: 'KINCONY-B16',
  };
  const waveshare = {
    deviceId: 'fcplcn-browser-waveshare',
    name: 'Пульт с экраном',
    ip: '192.168.50.76',
    boardId: 'waveshare-lcd-4',
    boardName: 'WAVESHARE-LCD-4',
  };
  const modelArtDevices = [kincony, kinconyB16, waveshare];
  const scanEndpoint = base + '/api/v1/plc-discovery/scan';
  const addEndpoint = base + '/api/v1/plc-discovery/add';
  const overviewEndpoint = base + '/api/v1/overview';
  const scanBodies: Fixture[] = [];
  const addBodies: Fixture[] = [];
  const accepted = new Set([offline.deviceId]);
  const online = new Set();
  const failMessage = 'Логин или пароль PLC не подошёл.';
  const scan = async (route: Route) => {
    const body = route.request().postDataJSON();
    scanBodies.push(body);
    await route.fulfill({
      json: body.address
        ? {
            address,
            subnet: '192.168.50.0/24',
            devices: [device, factory, offline, legacy, ...modelArtDevices],
          }
        : { address: null, subnet: null, devices: [] },
    });
  };
  const add = async (route: Route) => {
    const body = route.request().postDataJSON();
    addBodies.push(body);
    if (body.deviceId === device.deviceId && !body.password) {
      await route.fulfill({ status: 403, json: { error: failMessage } });
      return;
    }
    accepted.add(body.deviceId);
    await route.fulfill({ status: 202, json: { deviceId: body.deviceId } });
  };
  const overview = async (route: Route) => {
    if (!accepted.size) return route.continue();
    const response = await route.fetch();
    const snapshot = await response.json();
    for (const candidate of [device, factory, offline, ...modelArtDevices]) {
      if (accepted.has(candidate.deviceId)) {
        snapshot.devices.push({
          ...snapshot.devices[0],
          id: candidate.deviceId,
          name: candidate.name,
          boardId: 'boardId' in candidate ? candidate.boardId : '',
          illustrationId: 'board',
          online: online.has(candidate.deviceId),
        });
      }
    }
    await route.fulfill({ response, json: snapshot });
  };
  const viewport = page.viewportSize();
  // Эти платы существуют только в ответе тестового поиска и не имеют привязанных камер.
  const cameraEndpoints = modelArtDevices.map(
    ({ deviceId }) => base + '/api/v1/devices/' + deviceId + '/security/cameras',
  );
  const emptyCameras = (route: Route) => route.fulfill({ json: { bindings: {}, cameras: [] } });
  for (const endpoint of cameraEndpoints) await page.route(endpoint, emptyCameras);
  await page.route(scanEndpoint, scan);
  await page.route(addEndpoint, add);
  await page.route(overviewEndpoint, overview);
  try {
    await page.setViewportSize({ width: 360, height: 780 });
    await page.locator('[data-nav="devices"]').click();
    const main = page.locator('main');
    await expect(main.locator(`[data-device-id="${offline.deviceId}"]`)).toBeVisible();
    const search = async () => {
      await main.getByRole('button', { name: 'Найти и добавить ПЛК', exact: true }).click();
      await expect(main.getByRole('heading', { name: 'Укажите локальный IP хаба' })).toBeVisible();
      await main.getByRole('textbox', { name: 'IP хаба в локальной сети' }).fill(address);
      await main.getByRole('button', { name: 'Искать PLC' }).click();
    };
    await search();
    const cardFor = (candidate: Fixture) =>
      main
        .getByRole('article')
        .filter({ has: page.getByText(candidate.deviceId, { exact: true }) });
    const card = cardFor(device);
    for (const [candidate, relayCount] of [
      [device, 8],
      [factory, 16],
      [kincony, 8],
      [kinconyB16, 16],
      [waveshare, 0],
    ] as const) {
      const result = cardFor(candidate);
      await expect(
        result.getByRole('heading', { name: candidate.name, exact: true }),
      ).toBeVisible();
      await expect(result.getByText(candidate.boardName, { exact: true })).toBeVisible();
      await expect(result.getByText(candidate.deviceId, { exact: true })).toBeVisible();
      await expect(result.getByText(candidate.ip, { exact: true })).toBeVisible();
      const illustration = result.locator(`svg[data-board-art="${candidate.boardId}"]`);
      await expect(illustration).toBeVisible();
      await expect(illustration.locator('.plc-board-relay')).toHaveCount(relayCount);
      if (candidate === waveshare)
        await expect(illustration.locator('.plc-board-display')).toBeVisible();
    }
    const legacyCard = cardFor(legacy);
    await expect(legacyCard.getByText('Модель платы не передана', { exact: true })).toBeVisible();
    await expect(legacyCard.locator('svg.board-art')).toBeVisible();
    await expect(legacyCard.locator('svg[data-board-art]')).toHaveCount(0);
    await expect(cardFor(offline)).toHaveCount(0);
    assert.deepEqual(scanBodies, [{}, { address }]);
    assert.equal(
      await page.evaluate(() => document.documentElement.scrollWidth > innerWidth),
      false,
    );
    for (const candidate of modelArtDevices) {
      const candidateCard = cardFor(candidate);
      await candidateCard.getByRole('button', { name: 'Добавить' }).click();
      await expect(main.getByRole('status')).toContainText(`Ждём подключения ${candidate.name}`);
      await expect(page.getByRole('dialog')).toHaveCount(0);
      online.add(candidate.deviceId);
      const added = main.locator(`[data-device-id="${candidate.deviceId}"]`);
      const art = `svg[data-board-art="${candidate.boardId}"]`;
      await expect(added.getByText(candidate.boardName, { exact: true })).toBeVisible();
      await expect(added.locator(art)).toBeVisible();
      await added.click();
      await expect(main.locator('.device-detail-banner').locator(art)).toBeVisible();
      await main.getByRole('button', { name: 'Картинка', exact: true }).click();
      const picker = page.getByRole('dialog', { name: 'Картинка контроллера' });
      await expect(picker.locator('.illustration-preview').locator(art)).toBeVisible();
      await picker.getByRole('button', { name: 'Закрыть', exact: true }).click();
      await page.locator('[data-nav="devices"]').click();
      await search();
      await expect(candidateCard).toHaveCount(0);
    }
    const dialog = page.getByRole('dialog', { name: `Подключить ${device.name}` });
    const confirm = dialog.getByRole('button', { name: 'Подключить PLC' });
    const clearDefaultError = expectHttpError(addEndpoint, 403);
    try {
      await card.getByRole('button', { name: 'Добавить' }).click();
      await expect(dialog.getByRole('textbox', { name: 'Логин PLC' })).toHaveValue('admin');
      await expect(dialog.getByText(device.boardName, { exact: true })).toBeVisible();
    } finally {
      clearDefaultError();
    }
    const clearCredentialError = expectHttpError(addEndpoint, 403);
    try {
      await confirm.click();
      await expect(dialog.getByRole('alert')).toHaveText(failMessage);
    } finally {
      clearCredentialError();
    }
    const password = dialog.getByLabel('Пароль PLC');
    await password.fill('fixture-plc-password');
    await confirm.click();
    await expect(dialog).toBeHidden();
    await expect(main.getByRole('status')).toContainText('Ждём подключения');
    assert.deepEqual(addBodies, [
      ...modelArtDevices.map(({ ip, deviceId }) => ({ ip, deviceId })),
      { ip: device.ip, deviceId: device.deviceId },
      { ip: device.ip, deviceId: device.deviceId, username: 'admin', password: '' },
      {
        ip: device.ip,
        deviceId: device.deviceId,
        username: 'admin',
        password: 'fixture-plc-password',
      },
    ]);
    await expect(page.locator('[data-nav="new-devices"]')).toHaveClass(/active/);
    online.add(device.deviceId);
    await expect(page.locator('[data-nav="devices"]')).toHaveClass(/active/);
    await expect(main.locator(`[data-device-id="${device.deviceId}"]`)).toBeVisible();
    await page.unroute(overviewEndpoint, overview);
    await expect(main.locator(`[data-device-id="${device.deviceId}"]`)).toHaveCount(0);
    console.log(
      'FCPLCn new device browser flow passed: distinct board models, legacy fallback, local address, enrollment, and narrow layout.',
    );
  } finally {
    for (const endpoint of cameraEndpoints) await page.unroute(endpoint, emptyCameras);
    await page.unroute(scanEndpoint, scan);
    await page.unroute(addEndpoint, add);
    await page.unroute(overviewEndpoint, overview);
    if (viewport) await page.setViewportSize(viewport);
  }
}

module.exports = { checkNewDevices };
