/**
 * @file system-monitor.browser.cts
 * @brief Browser scenarios for live, historic and unavailable host metrics.
 */
/** Shared dashboard against a simulated host, including missing and stale samples. */
'use strict';
import type { Route } from 'playwright-core';

const assert: typeof import('node:assert/strict') = require('node:assert/strict');
const path: typeof import('node:path') = require('node:path');

/** @brief Generate period-specific host counters with a deliberate gap in the chart. */
function report(period: string, stale: boolean) {
  const now = Date.now();
  const intervalMs = { live: 2000, hour: 15000, day: 300000, week: 1800000 }[period]!;
  const count = { live: 30, hour: 240, day: 288, week: 336 }[period]!;
  const points = [];
  for (let i = 1; i <= count; i++) {
    if (i >= 84 && i < 89) continue;
    const wave = Math.sin(i / 13) + 0.6 * Math.sin(i / 4.2);
    const busy = Math.max(0, Math.sin(i / 17 - 0.4)) ** 4;
    points.push({
      at: now - (count - i) * intervalMs - (stale ? (period === 'live' ? 8500 : 65000) : 1000),
      cpuPercent: 23 + 5 * wave + busy * 27 + (i % 19 === 2 ? 18 : (i * 43) % 9),
      memoryPercent: 47 + i / 27 + 2.4 * wave + busy * 6,
      diskPercent: 50 + i / 14,
      readBps: (2 + 0.7 * wave + 12 * busy + ((i * 11) % 17) / 8) * 1048576,
      writeBps: (21 + wave * 2 + 3 * busy + ((i * 13) % 17) / 4) * 1048576,
    });
  }
  const last = points.at(-1);
  const memoryTotal = 8 * 1024 ** 3;
  const diskTotal = 512 * 1024 ** 3;
  const current = {
    ...last,
    system: 'linux',
    cores: 8,
    memoryTotal,
    diskTotal,
    memoryAvailable: Math.round(memoryTotal * (1 - last!.memoryPercent / 100)),
    diskAvailable: Math.round(diskTotal * (1 - last!.diskPercent / 100)),
  };
  return { now, intervalMs, period, points, current };
}

/** @brief Exercise live and historical metrics, missing data and delayed requests. */
async function checkSystemMonitor(
  browser: import('playwright-core').Browser,
  base: string,
  service: string,
  expect: typeof import('@playwright/test').expect,
  artifacts: string,
) {
  const cloud = service === 'cloud';
  const page = await browser.newPage({ viewport: { width: 1440, height: 955 } });
  page.setDefaultTimeout(6000);
  const session = {
    authenticated: cloud,
    requiresLogin: true,
    setupRequired: false,
    product: require('../../config/product.json'),
    user: { id: 'tester', name: 'Администратор', notificationsEnabled: false, isAdmin: false },
  };
  const requests: string[] = [];
  let hostUnavailable = false;
  let warmingUp = true;
  let staleLive = false;
  let holdNext = false;
  let held!: Route;
  const monitor = page.locator('.system-monitor');
  const home = { id: 'ab9ca85f-f02a-428c-9671-1004851adde1', name: 'Дача', canConfigure: true };
  const setHidden = (hidden: boolean) =>
    page.evaluate((hidden) => {
      Object.defineProperty(document, 'hidden', { value: hidden, configurable: true });
      document.dispatchEvent(new Event('visibilitychange'));
    }, hidden);
  try {
    await page.clock.install();
    await page.route('**/api/v1/**', (route) => {
      const url = new URL(route.request().url());
      const endpoint = url.pathname.slice('/api/v1/'.length);
      if (endpoint === 'session') return route.fulfill({ json: session });
      if (endpoint === 'homes')
        return route.fulfill({ json: { homes: session.user.isAdmin ? [home] : [] } });
      if (endpoint === 'homes/' + home.id)
        return route.fulfill({ json: { home, hubs: [], members: [] } });
      if (endpoint === 'overview')
        return route.fulfill({
          json: { devices: [], broker: { connected: true }, scenes: { runs: [] } },
        });
      if (endpoint === 'system/update')
        return route.fulfill({ json: { status: 'disabled', current: '' } });
      if (endpoint.endsWith('system/metrics')) {
        const period = url.searchParams.get('period');
        requests.push(endpoint + url.search);
        if (holdNext) {
          holdNext = false;
          held = route;
          return;
        }
        if (hostUnavailable)
          return route.fulfill({
            json: { ...report(period!, false), current: null, points: [], hostUnavailable },
          });
        if (warmingUp) return route.fulfill({ json: { ...report(period!, false), points: [] } });
        return route.fulfill({
          json: report(period!, period === 'week' || (period === 'live' && staleLive)),
        });
      }
      return route.fulfill({ status: 404 });
    });
    const url = base + (cloud ? '/#monitoring' : '/#system/monitoring');
    await page.goto(url);
    await expect(
      cloud ? page.locator('.account-actions') : page.getByText('Войти в хаб', { exact: true }),
    ).toBeVisible();
    await expect(monitor).toHaveCount(0);
    assert.equal(requests.length, 0);
    // Load the new session in a fresh document. A hash-only navigation lets the
    // previous viewer redirect away from the admin page before the reload.
    await page.goto('about:blank');
    session.user.isAdmin = session.authenticated = true;
    await page.goto(url);
    await expect(monitor.locator('.monitor-card')).toHaveCount(4);
    assert.equal(requests.at(-1), 'system/metrics?period=live');
    await expect(monitor.getByRole('button', { name: 'Сейчас' })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    // The last regular snapshot may seed the numbers but must not seed a live curve.
    await expect(monitor.locator('.monitor-number').first()).toContainText('%');
    await expect(monitor.locator('.monitor-line')).toHaveCount(0);
    await expect(monitor.locator('.monitor-status')).toHaveAttribute('data-live', 'false');
    warmingUp = false;
    await page.clock.fastForward(2050);
    await expect(monitor.locator('.monitor-status')).toHaveAttribute('data-live', 'true');
    if (cloud) {
      await monitor.getByLabel('Источник данных').selectOption(home.id);
      await expect
        .poll(() => requests.at(-1))
        .toBe('homes/' + home.id + '/hub/system/metrics?period=live');
    }
    const cpu = monitor.getByRole('slider', { name: 'Процессор' });
    const status = monitor.locator('.monitor-status');
    await expect(status).toHaveAttribute('data-live', 'true');
    await expect(cpu.locator('text').first()).toHaveText(/^\d\d:\d\d:\d\d$/);
    for (const key of ['readBps', 'writeBps']) {
      const series = monitor.locator(`.monitor-io [data-resource="${key}"] .monitor-line`);
      await expect(series).toHaveCSS('stroke-dasharray', 'none');
      const sample = monitor.locator(`.monitor-speeds [data-resource="${key}"]`);
      assert.equal(
        await sample.evaluate((el) => getComputedStyle(el, '::before').borderTopStyle),
        'solid',
      );
    }
    await page.screenshot({ path: path.join(artifacts, service + '-monitoring-live.png') });

    // Slow replies must not cause parallel polls. Hiding the page stops the live feed.
    holdNext = true;
    await page.clock.fastForward(2050);
    await expect.poll(() => Boolean(held)).toBe(true);
    const before = requests.length;
    await page.clock.fastForward(2100);
    assert.equal(requests.length, before);
    await setHidden(true);
    await held.abort().catch(() => {});
    await page.clock.fastForward(9000);
    assert.equal(requests.length, before);
    await setHidden(false);
    await expect.poll(() => requests.length).toBeGreaterThan(before);
    await expect(status).toHaveAttribute('data-live', 'true');
    staleLive = true;
    await page.clock.fastForward(2050);
    await expect(status).toContainText('Данные устарели');
    await expect(monitor.locator('.monitor-number').first()).toHaveText('—');
    staleLive = false;
    await page.clock.fastForward(2050);
    await expect(status).toHaveAttribute('data-live', 'true');

    await monitor.getByRole('button', { name: 'Час', exact: true }).click();
    await expect.poll(() => requests.at(-1)).toMatch(/period=hour$/);
    await expect(cpu.locator('.monitor-line')).toHaveAttribute('d', /^M.+M/);
    const after = requests.length;
    await page.clock.fastForward(4100);
    assert.equal(requests.length, after);
    await cpu.press('ArrowLeft');
    await expect(monitor.locator('.monitor-tooltip')).toHaveCount(4);
    await cpu.press('Escape');
    await expect(monitor.locator('.monitor-tooltip')).toHaveCount(0);
    await cpu.blur();
    await page.screenshot({ path: path.join(artifacts, service + '-monitoring.png') });
    await monitor.getByRole('button', { name: 'Сутки' }).click();
    await expect.poll(() => requests.at(-1)).toMatch(/period=day$/);
    await monitor.getByRole('button', { name: 'Неделя' }).click();
    await expect(monitor.locator('.monitor-status')).toContainText('Данные устарели');
    await expect(monitor.locator('.monitor-number').first()).toHaveText('—');
    await expect(cpu).toBeVisible();
    await page.setViewportSize({ width: 320, height: 730 });
    await expect.poll(() => monitor.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
    hostUnavailable = true;
    await monitor.getByRole('button', { name: 'Час', exact: true }).click();
    await expect(monitor.locator('.monitor-message')).toContainText('службу веб-обновлений');
    await expect(monitor.locator('.monitor-card')).toHaveCount(0);
    hostUnavailable = false;
    await monitor.getByRole('button', { name: 'Сутки' }).click();
    await expect(monitor.locator('.monitor-card')).toHaveCount(4);
    await monitor.getByRole('button', { name: 'Сейчас' }).click();
    await expect(status).toHaveAttribute('data-live', 'true');
    await expect.poll(() => monitor.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
    await page.screenshot({
      path: path.join(artifacts, service + '-monitoring-live-mobile.png'),
      fullPage: true,
    });
  } finally {
    await page.close();
  }
}
module.exports = { checkSystemMonitor };
