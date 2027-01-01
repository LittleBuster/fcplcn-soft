/** @file Exercise the local admin dialog against a controlled update restart, without touching Docker. */
'use strict';
import type { Browser } from 'playwright-core';
const assert: typeof import('node:assert/strict') = require('node:assert/strict');
const path: typeof import('node:path') = require('node:path');
const { expect }: typeof import('@playwright/test') = require('@playwright/test');

/** @brief Verify update availability, progress and recovery from interrupted polling. */
async function checkHubUpdate(browser: Browser, base: string, artifacts: string) {
  const page = await browser.newPage({
    viewport: { width: 1250, height: 850 },
    reducedMotion: 'reduce',
  });
  const errors: (string | Error)[] = [];
  page.on('pageerror', (error) => errors.push(error));
  const offer = {
    repository: 'LittleBuster/fcplcn-soft',
    current: '64ea1c28'.repeat(5),
    currentVersion: '0.1.52',
    version: 'b720ec8a'.repeat(5),
    availableVersion: '0.1.53',
    status: 'available',
  };
  let update: Partial<typeof offer> & { job?: unknown; progress?: unknown; message?: string } =
    offer;
  let offline = false;
  let reads = 0;
  let checks = 0;
  const installs: string[] = [];
  const dialog = page.locator('.hub-update-dialog[open]');
  const row = page.locator('.hub-update-row');
  const screenshot = async (name: string) => {
    await page.screenshot({ path: path.join(artifacts, 'hub-update-' + name + '.png') });
    assert.equal(await dialog.evaluate((el) => el.scrollWidth <= el.clientWidth), true);
  };
  try {
    await page.route('**/api/v1/system/backup', (route) =>
      route.fulfill({ json: { busy: false, recordingsPath: 'hub-recordings' } }),
    );
    await page.route('**/api/v1/system/update**', (route) => {
      const request = route.request();
      if (request.url().endsWith('/install')) {
        const body = request.postDataJSON();
        installs.push(body);
        if (body.adminPassword !== 'test-admin')
          return route.fulfill({
            status: 403,
            json: { error: 'Проверьте пароль администратора хаба.' },
          });
        update = {
          ...offer,
          status: 'updating',
          job: 'test',
          message: 'Скачиваем обновление…',
          progress: 64,
        };
      } else if (request.url().endsWith('/check')) {
        checks++;
        update = {
          ...offer,
          status: 'current',
          current: offer.version,
          currentVersion: offer.availableVersion,
        };
      } else {
        reads++;
        if (offline) return route.abort();
      }
      return route.fulfill({ json: update });
    });
    await page.goto(base);
    await page.getByRole('button', { name: 'Войти в хаб' }).waitFor();
    assert.equal(reads, 0);
    const login = await page.request.post(base + '/api/v1/auth/login', {
      data: { username: 'admin', password: '' },
    });
    assert.equal(login.status(), 200);
    await page.goto(base + '/?update-test#pult');
    await page.locator('.pult-page').waitFor();
    assert.equal(reads, 0);
    await page.goto(base + '/#system/backup');
    await expect(dialog).toContainText('Доступна версия 0.1.53');
    await expect(dialog).toContainText('FCPLCn Хаб · 0.1.52');
    await expect(dialog).not.toContainText(/64ea1c28|b720ec8a/);
    await expect(dialog.getByRole('link')).toHaveAttribute(
      'href',
      'https://github.com/LittleBuster/fcplcn-soft/commit/' + offer.version,
    );
    await screenshot('available');
    await page.setViewportSize({ width: 320, height: 680 });
    await screenshot('mobile');
    await dialog.getByText('Позже').click();
    await page.reload();
    await expect(row).toContainText('Доступна версия 0.1.53');
    await expect(row).toContainText('Обновления хаба · 0.1.52');
    await expect(dialog).toHaveCount(0);
    await row.getByRole('button').click();
    await page.setViewportSize({ width: 1250, height: 850 });
    await dialog.getByLabel('Пароль администратора хаба').fill('wrong');
    await dialog.getByText('Обновить и перезапустить').click();
    await expect(dialog.getByRole('alert')).toContainText('Проверьте пароль');
    await dialog.getByLabel('Пароль администратора хаба').fill('test-admin');
    await dialog.getByText('Обновить и перезапустить').click();
    await expect(dialog.getByRole('progressbar')).toHaveAttribute('value', '64');
    await expect(dialog.getByRole('heading')).toHaveText('Обновления');
    await expect(dialog).toContainText('FCPLCn Хаб · 0.1.52');
    await expect(dialog.getByRole('status')).toHaveText('Скачиваем обновление…');
    await expect(dialog.locator('.hub-update-meter span')).toHaveText('64%');
    await expect(dialog.locator('button, input, a')).toHaveCount(0);
    await screenshot('progress');
    await page.setViewportSize({ width: 320, height: 680 });
    await screenshot('progress-mobile');
    await page.setViewportSize({ width: 1250, height: 850 });
    await page.keyboard.press('Escape');
    await expect(dialog).toBeVisible();
    offline = true;
    await expect(dialog).toContainText('Ожидаем подключения', { timeout: 8000 });
    offline = false;
    update = {
      ...update,
      current: offer.version,
      currentVersion: offer.availableVersion,
      status: 'done',
      progress: 100,
    };
    await page.waitForEvent('load', { timeout: 8000 });
    await expect(row).toContainText('Хаб обновлён');
    await expect(row).toContainText('Обновления хаба · 0.1.53');
    await expect(dialog).toHaveCount(0);
    assert.deepEqual(installs, [
      { version: offer.version, adminPassword: 'wrong' },
      { version: offer.version, adminPassword: 'test-admin' },
    ]);
    await row.getByRole('button').click();
    await expect(dialog).toContainText('Установлена последняя версия');
    assert.equal(checks, 1);
    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);
    // A long maintenance window must not submit another install, even if the
    // tab misses "done" and the service has already returned to "current".
    update = { ...offer, status: 'updating', job: 'second', progress: 85 };
    await page.reload();
    await expect(dialog.locator('progress')).toHaveAttribute('value', '85');
    offline = true;
    const wake = () => page.evaluate(() => window.dispatchEvent(new Event('online')));
    await wake();
    await expect(dialog).toContainText('Ожидаем подключения');
    await page.clock.setFixedTime(new Date(Date.now() + 21 * 60_000));
    await wake();
    await expect(dialog).toContainText('Проверьте журнал');
    offline = false;
    update = {
      ...offer,
      current: offer.version,
      currentVersion: offer.availableVersion,
      status: 'current',
    };
    await Promise.all([
      page.waitForEvent('load', { timeout: 8000 }),
      dialog.getByText('Подключиться снова').click(),
    ]);
    await expect(row).toContainText('Установлена последняя версия');
    assert.equal(installs.length, 2);
    assert.equal(checks, 1);
    update = { status: 'available', current: offer.current, version: 'f809a531'.repeat(5) };
    await page.reload();
    await expect(dialog).toContainText('Доступно обновление хаба');
    await expect(dialog).not.toContainText(/64ea1c28|f809a531/);
    await expect(row).not.toContainText(/64ea1c28|f809a531/);
    update = { status: 'disabled', current: '', message: 'Служба недоступна.' };
    await page.reload();
    await expect(row).toContainText('Служба недоступна.');
    await expect(dialog).toHaveCount(0);
    assert.deepEqual(errors, []);
  } finally {
    await page.close();
  }
}

module.exports = { checkHubUpdate };
