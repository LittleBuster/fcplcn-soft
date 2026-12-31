/**
 * @file web-update.browser.cts
 * @brief Проверка диалога облака без доступа к установщику и рабочим учётным записям.
 */
'use strict';
import type { WebUpdate } from '../../hub/shared/web-update.ts';
const assert: typeof import('node:assert/strict') = require('node:assert/strict');
const path: typeof import('node:path') = require('node:path');
const { expect }: typeof import('@playwright/test') = require('@playwright/test');

/** @brief Verify update prompts, installation progress and reconnect using intercepted responses. */
async function checkCloudUpdate(
  browser: import('playwright-core').Browser,
  base: string,
  artifacts: string,
) {
  const page = await browser.newPage({
    viewport: { width: 1250, height: 850 },
    reducedMotion: 'reduce',
  });
  page.setDefaultTimeout(8000);
  const errors: (string | Error)[] = [];
  page.on('pageerror', (error) => errors.push(error));
  const session = {
    authenticated: true,
    setupRequired: false,
    csrfToken: 'update-test-token',
    product: { id: 'fcplcn', name: 'FCPLCn', fullName: 'Future City PLC Next' },
    user: {
      id: 'cloud-update-test',
      name: 'Администратор',
      username: 'admin',
      notificationsEnabled: false,
      totpEnabled: true,
      isAdmin: false,
    },
  };
  const offer = {
    status: 'available',
    repository: 'LittleBuster/fcplcn-soft',
    current: '81e03d97'.repeat(5),
    version: 'b9a4f730'.repeat(5),
    currentVersion: '0.1.52',
    availableVersion: '0.1.53',
  } satisfies WebUpdate;
  let update: WebUpdate = offer;
  let offline = false;
  let reads = 0;
  let checks = 0;
  const installs: Array<{ version: string; adminPassword: string; code: string }> = [];
  const dialog = page.locator('.hub-update-dialog[open]');
  const row = page.locator('.hub-update-row');
  const screenshot = async (name: string) => {
    await page.screenshot({ path: path.join(artifacts, 'fcplcn-cloud-' + name + '.png') });
    assert.equal(await dialog.evaluate((el) => el.scrollWidth <= el.clientWidth), true);
  };
  try {
    await page.route('**/api/v1/session', (route) => route.fulfill({ json: session }));
    await page.route('**/api/v1/homes', (route) => route.fulfill({ json: { homes: [] } }));
    await page.route('**/api/v1/system/update**', (route) => {
      const request = route.request();
      if (request.method() === 'POST') {
        assert.equal(request.headers()['x-fcplcn-csrf'], session.csrfToken);
        if (request.url().endsWith('/install')) {
          const body = request.postDataJSON();
          installs.push(body);
          if (body.code !== '011234')
            return route.fulfill({ status: 403, json: { error: 'Проверьте код подтверждения.' } });
          update = {
            ...offer,
            status: 'updating',
            job: 'cloud-update',
            progress: 64,
            message: 'Устанавливаем обновление…',
          };
        } else {
          assert.ok(request.url().endsWith('/check'));
          assert.deepEqual(request.postDataJSON(), {});
          checks++;
          update = {
            ...offer,
            status: 'current',
            current: offer.version,
            currentVersion: offer.availableVersion,
          };
        }
        return route.fulfill({ status: 202, json: update });
      }
      reads++;
      if (offline) return route.abort();
      return route.fulfill({ json: update });
    });
    await page.goto(base + '/#account');
    await expect(page.getByRole('heading', { name: 'Профиль и безопасность' })).toBeVisible();
    await expect(row).toHaveCount(0);
    assert.equal(reads, 0);
    session.user.isAdmin = true;
    update = { status: 'disabled', current: '', message: 'Сначала задайте пароль.' };
    await page.reload();
    await expect(row).toContainText('Сначала задайте пароль.');
    await expect(dialog).toHaveCount(0);
    update = offer;
    await page.goto(base + '/?update-test');
    await expect(dialog).toContainText('Доступна версия 0.1.53');
    await expect(dialog).toContainText('FCPLCn Облако · 0.1.52');
    await expect(dialog).not.toContainText(/81e03d97|b9a4f730/);
    await screenshot('offer');
    await page.setViewportSize({ width: 320, height: 680 });
    await screenshot('mobile');
    await dialog.getByText('Позже').click();
    await page.getByRole('button', { name: 'Профиль и безопасность' }).click();
    await expect(row).toContainText('Обновления облака · 0.1.52');
    await row.getByRole('button').click();
    await page.setViewportSize({ width: 1250, height: 850 });
    await dialog.getByLabel('Пароль администратора облака').fill('test-password');
    await dialog.getByText('Обновить и перезапустить').click();
    assert.equal(installs.length, 0);
    await dialog.getByLabel('Код из приложения').fill('123456');
    await dialog.getByText('Обновить и перезапустить').click();
    await expect(dialog.getByRole('alert')).toContainText('Проверьте код');
    await dialog.getByLabel('Пароль администратора облака').fill('test-password');
    await dialog.getByLabel('Код из приложения').fill('011234');
    await dialog.getByText('Обновить и перезапустить').click();
    await expect(dialog.locator('progress')).toHaveAttribute('value', '64');
    await screenshot('progress');
    offline = true;
    await expect(dialog).toContainText('Ожидаем подключения к облаку', { timeout: 8000 });
    offline = false;
    update = {
      ...update,
      status: 'done',
      current: offer.version,
      currentVersion: offer.availableVersion,
      progress: 100,
    };
    await page.waitForEvent('load', { timeout: 8000 });
    await expect(row).toContainText('Обновления облака · 0.1.53');
    await expect(dialog).toHaveCount(0);
    await row.getByRole('button').click();
    await expect(dialog).toContainText('Установлена последняя версия');
    assert.equal(checks, 1);
    assert.deepEqual(
      installs,
      ['123456', '011234'].map((code) => ({
        version: offer.version,
        adminPassword: 'test-password',
        code,
      })),
    );
    session.user.totpEnabled = false;
    update = { ...offer, version: 'a'.repeat(40) };
    await page.reload();
    await expect(dialog).toBeVisible();
    await expect(dialog.getByLabel('Код из приложения')).toHaveCount(0);
    assert.deepEqual(errors, []);
  } finally {
    await page.close();
  }
}

module.exports = { checkCloudUpdate };
