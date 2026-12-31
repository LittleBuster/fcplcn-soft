/** @file Проверяет подтверждение удаления PLC, восстановление после ошибки и повторный поиск. */
'use strict';
import type { Page, Route } from 'playwright-core';
import type { SimRecord as Fixture } from '../../firmware/simulator/model.ts';

const assert: typeof import('node:assert/strict') = require('node:assert/strict');
const { expect }: typeof import('@playwright/test') = require('@playwright/test');

/** @brief Verify that an unsuccessful unlink can be retried without losing the device. */
async function checkDeviceUnlink({
  page,
  base,
  expectHttpError,
}: {
  page: Page;
  base: string;
  expectHttpError: (url: string, status: number) => () => void;
}) {
  const deviceId = 'fcplcn-demo-garage';
  const endpoint = base + '/api/v1/devices/' + deviceId + '/unlink';
  const overviewEndpoint = base + '/api/v1/overview';
  const discoveryEndpoint = base + '/api/v1/plc-discovery/scan';
  const failure = 'PLC не подтвердил снятие привязки.';
  const requests: Fixture[] = [];
  const viewport = page.viewportSize();
  let removed = false;
  let replyToUnlink;
  const replyReady = new Promise<void>((resolve) => (replyToUnlink = resolve));
  const unlink = async (route: Route) => {
    assert.equal(route.request().method(), 'POST');
    requests.push(route.request().postDataJSON());
    if (requests.length === 1) {
      await route.fulfill({ status: 409, json: { error: failure } });
      return;
    }
    await replyReady;
    removed = true;
    await route.fulfill({ json: { ok: true, cleanupPending: true } });
  };
  const overview = async (route: Route) => {
    if (!removed) return route.continue();
    const response = await route.fetch();
    const snapshot = await response.json();
    snapshot.devices = snapshot.devices.filter((device: Fixture) => device.id !== deviceId);
    await route.fulfill({ response, json: snapshot });
  };
  const discovery = async (route: Route) =>
    route.fulfill({
      json: {
        address: '192.0.2.1',
        subnet: '192.0.2.0/24',
        devices: removed ? [{ deviceId, name: 'Гараж', ip: '192.0.2.42' }] : [],
      },
    });

  await page.route(endpoint, unlink);
  await page.route(overviewEndpoint, overview);
  await page.route(discoveryEndpoint, discovery);
  try {
    await page.setViewportSize({ width: 360, height: 780 });
    await page.locator('[data-nav="devices"]').click();
    await page.locator(`[data-device-id="${deviceId}"]`).click();
    const trigger = page.getByRole('button', { name: 'Удалить контроллер', exact: true });
    const dialog = page.getByRole('dialog', { name: /Удалить .* из хаба\?/ });
    const cancel = dialog.getByRole('button', { name: 'Отмена' });
    const confirm = dialog.getByRole('button', { name: 'Удалить из хаба' });
    await trigger.click();
    await expect(dialog).toBeVisible();
    await expect(cancel).toBeFocused();
    await cancel.click();
    await expect(dialog).toBeHidden();
    await expect(trigger).toBeFocused();
    assert.deepEqual(requests, []);

    await trigger.click();
    const clearExpected = expectHttpError(endpoint, 409);
    try {
      await confirm.click();
      await expect(dialog.getByRole('alert')).toHaveText(failure);
    } finally {
      clearExpected();
    }
    await expect(trigger).toBeVisible();
    await expect(confirm).toBeEnabled();

    await confirm.click();
    await expect(dialog.getByRole('button', { name: 'Удаляем…' })).toBeDisabled();
    await expect(cancel).toBeDisabled();
    assert.equal(
      await page.evaluate(() => document.documentElement.scrollWidth > innerWidth),
      false,
    );
    replyToUnlink!();
    await expect(page.locator('[data-nav="new-devices"]')).toHaveClass(/active/);
    await expect(dialog).toHaveCount(0);
    await expect(page.getByRole('article').filter({ hasText: deviceId })).toBeVisible();
    await expect(page.locator('[data-action-notice]')).toContainText(
      'Контроллер удалён из хаба. Хаб завершит очистку перед следующим добавлением.',
    );
    assert.deepEqual(requests, [{}, {}]);
    console.log('FCPLCn unlink browser passed: confirmation, retry and rediscovery on mobile.');
  } finally {
    replyToUnlink!();
    await page.unroute(endpoint, unlink);
    await page.unroute(overviewEndpoint, overview);
    await page.unroute(discoveryEndpoint, discovery);
    if (viewport) await page.setViewportSize(viewport);
  }
}

module.exports = { checkDeviceUnlink };
