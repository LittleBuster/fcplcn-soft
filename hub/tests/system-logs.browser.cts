/** @file Shared server log viewer in both admin panels. No production log files required. */
'use strict';
import type { Browser } from 'playwright-core';

const assert: typeof import('node:assert/strict') = require('node:assert/strict');

// Use the caller's Playwright instance. Hub and cloud have separate installations.
/** @brief Verify log filtering and display in the selected service's browser panel. */
async function checkSystemLogs(
  browser: Browser,
  base: string,
  service: string,
  expect: typeof import('@playwright/test').expect,
) {
  const page = await browser.newPage({ viewport: { width: 1200, height: 900 } });
  page.setDefaultTimeout(6000);
  const errors: (string | Error)[] = [];
  page.on('pageerror', (error) => errors.push(error));
  const cloud = service === 'cloud';
  const session = {
    authenticated: cloud,
    requiresLogin: true,
    setupRequired: false,
    product: require('../../config/product.json'),
    user: { id: 'tester', name: 'Test', notificationsEnabled: false, isAdmin: false },
  };
  const latest = '2026-12-19';
  const previous = '2026-12-18';
  const source = '[2026-12-19][08:34:12][INFO][SYSTEM] <b>Текст</b>\n';
  const files = [
    { date: latest, size: 150000 },
    { date: previous, size: 94 },
  ];
  const panel = page.locator('.system-logs');
  const preview = panel.locator('pre');
  const select = panel.getByRole('combobox');
  let reads = 0;
  try {
    await page.route('**/api/v1/**', (route) => {
      const url = new URL(route.request().url());
      const path = url.pathname.slice('/api/v1/'.length);
      if (path === 'session') return route.fulfill({ json: session });
      if (path === 'homes') return route.fulfill({ json: { homes: [] } });
      if (path === 'overview')
        return route.fulfill({
          json: { devices: [], broker: { connected: false }, scenes: { runs: [] } },
        });
      if (path === 'system/update')
        return route.fulfill({ json: { status: 'disabled', current: '' } });
      if (path === 'system/backup') return route.fulfill({ json: { busy: false } });
      if (!path.startsWith('system/logs')) return route.fulfill({ status: 404 });
      reads++;
      if (path === 'system/logs') return route.fulfill({ json: { files } });
      if (path === 'system/logs/' + previous)
        return route.fulfill({ contentType: 'text/plain', body: 'Предыдущий день' });
      if (path === 'system/logs/' + latest)
        return route.fulfill({ contentType: 'text/plain; charset=utf-8', body: source.repeat(50) });
      return route.fulfill({ status: 404 });
    });
    await page.goto(base + (cloud ? '/#account' : '/#system/backup'));
    await expect(
      page.getByText(cloud ? 'Профиль и безопасность' : 'Войти в хаб', { exact: true }),
    ).toBeVisible();
    await expect(panel).toHaveCount(0);
    session.user.isAdmin = session.authenticated = true;
    await page.reload();
    await expect(panel).toBeVisible();
    assert.equal(reads, 0);
    await panel.locator('summary').click();
    await expect(preview).toContainText('<b>Текст</b>');
    await expect(preview.locator('b')).toHaveCount(0);
    await expect(panel).toContainText('128 КиБ');
    await expect(select).toHaveValue(latest);
    // Chromium sends native downloads directly to the network, bypassing page.route.
    const download = panel.getByRole('link', { name: 'Скачать' });
    await expect(download).toHaveAttribute('href', '/api/v1/system/logs/' + latest + '?download=1');
    await expect(download).toHaveAttribute('download', latest + '.log');
    await page.setViewportSize({ width: 320, height: 730 });
    assert.equal(
      await panel.evaluate((element) => element.scrollWidth <= element.clientWidth),
      true,
    );
    await select.selectOption(previous);
    await expect(preview).toHaveText('Предыдущий день');
    await expect(download).toHaveAttribute(
      'href',
      '/api/v1/system/logs/' + previous + '?download=1',
    );
    files.pop();
    await panel.getByRole('button', { name: 'Обновить' }).click();
    await expect(select).toHaveValue(latest);
    await expect(preview).toContainText('Текст');
    await panel.locator('summary').click();
    await expect(preview).toHaveCount(0);
    files.length = 0;
    await panel.locator('summary').click();
    await expect(panel).toContainText('Записей пока нет.');
    await expect(panel.getByRole('link')).toHaveCount(0);
    assert.deepEqual(errors, []);
  } finally {
    await page.close();
  }
}
module.exports = { checkSystemLogs };
