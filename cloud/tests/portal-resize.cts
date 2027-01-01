/**
 * @file portal-resize.cts
 * @brief Regression for intrinsic iframe height: repeated growth, shrink and nested PLC layout.
 */
'use strict';
import type { Page } from 'playwright-core';

const assert: typeof import('node:assert/strict') = require('node:assert/strict');
const path: typeof import('node:path') = require('node:path');
const fs: typeof import('node:fs/promises') = require('node:fs/promises');
const { chromium, expect }: typeof import('@playwright/test') = require('@playwright/test');

/** @brief Check that the hub iframe tracks changes without stretching the embedded PLC. */
async function checkPortalResize({
  page,
  artifacts,
  deviceId,
}: {
  page: Page;
  artifacts?: string;
  deviceId?: string;
}) {
  const initialViewport = page.viewportSize();
  const portal = page.frameLocator('[data-hub-portal]');
  const measure = () =>
    page.evaluate(() => {
      const frame = document.querySelector<HTMLIFrameElement>('[data-hub-portal]');
      const root = frame?.contentDocument?.querySelector('#app');
      if (!frame || !root) return null;
      const nested = root.querySelector('[data-plc-settings-frame]');
      return {
        frame: frame.getBoundingClientRect().height,
        content: Math.max(root.scrollHeight, root.getBoundingClientRect().height),
        outer: document.documentElement.scrollHeight,
        nested: nested?.getBoundingClientRect().height || 0,
      };
    });
  /** @brief Add or remove a known amount of vertical space inside the hub page. */
  async function probe(height: number) {
    await page.evaluate((height) => {
      const doc = document.querySelector<HTMLIFrameElement>('[data-hub-portal]')?.contentDocument;
      if (!doc) throw new Error('The hub frame is not ready');
      doc.querySelector('[data-resize-probe]')?.remove();
      if (!height) return;
      const element = doc.createElement('div');
      element.dataset.resizeProbe = '';
      element.style.cssText = `height:${height}px;min-height:${height}px;flex:none`;
      doc.querySelector('.main-content')!.append(element);
    }, height);
  }
  /** @brief Record post-layout samples and reject clipping or accumulating scroll height. */
  async function stable(name: string) {
    await page.waitForTimeout(180);
    type Sample = NonNullable<Awaited<ReturnType<typeof measure>>>;
    const samples: Sample[] = [];
    for (let i = 0; i < 8; i++) {
      await page.waitForTimeout(100);
      const current = await measure();
      assert.ok(current, name + ': portal content is available');
      samples.push(current);
    }
    const spread = (key: keyof Sample) =>
      Math.max(...samples.map((row) => row[key])) - Math.min(...samples.map((row) => row[key]));
    assert.ok(
      spread('frame') <= 3,
      name + ': iframe height stabilizes, samples=' + JSON.stringify(samples),
    );
    assert.ok(spread('outer') <= 3, name + ': page stops growing without content changes');
    const last = samples.at(-1);
    assert.ok(last);
    assert.ok(last.frame >= last.content - 2, name + ': content is not clipped');
    assert.ok(
      last.frame <= Math.max(850, last.content) + 3,
      name + ': no accumulating empty space',
    );
    return last;
  }
  /** @brief Repeat growth and shrink cycles and verify the original height returns. */
  async function roundTrips(name: string, count: number, nested = false) {
    const start = await stable(name + ' baseline');
    for (let i = 0; i < count; i++) {
      await probe(900);
      await expect.poll(async () => (await measure())!.frame).toBeGreaterThan(start.frame + 700);
      if (nested)
        assert.ok(
          Math.abs((await measure())!.nested - start.nested) <= 2,
          name + ': nested PLC frame does not grow with its parent viewport',
        );
      await probe(0);
      await expect.poll(async () => (await measure())!.frame).toBeLessThanOrEqual(start.frame + 3);
    }
    const end = await stable(name + ' after ' + count + ' grow/shrink cycles');
    assert.ok(
      Math.abs(end.frame - start.frame) <= 3,
      name + ': original content height is restored',
    );
  }
  try {
    await page.locator('[data-cloud-nav="control"]').click();
    await portal.locator('.app-shell').waitFor();
    for (const [name, viewport] of [
      ['desktop', { width: 1440, height: 1000 }],
      ['mobile', { width: 390, height: 900 }],
    ] as const) {
      await page.setViewportSize(viewport);
      await portal.locator('[data-nav="overview"]').click();
      await portal.locator('[data-device-id]').first().waitFor();
      const natural = await stable(name + ' initial overview');
      await page.locator('[data-hub-portal]').evaluate((frame) => {
        frame.style.height = '3000px';
      });
      await portal.locator('[data-nav="devices"]').click();
      await portal.locator('[data-device-id]').first().waitFor();
      await portal.locator('[data-nav="overview"]').click();
      await expect
        .poll(async () => (await measure())!.frame)
        .toBeLessThanOrEqual(natural.frame + 3);
      await roundTrips(name + ' overview', 6);
      const tile = deviceId
        ? portal.locator(`[data-device-id="${deviceId}"]`)
        : portal.locator('[data-device-id]').first();
      const selectedId = await tile.getAttribute('data-device-id');
      await tile.click();
      await stable(name + ' device');
      await portal.locator(`[data-plc-configure="${selectedId}"]`).click();
      const plc = portal.frameLocator('[data-plc-settings-frame]');
      await plc.locator('#app-view').waitFor({ state: 'visible' });
      await plc.locator('#tab-system').click();
      await roundTrips(name + ' nested PLC', 2, true);
      if (artifacts) {
        await fs.mkdir(artifacts, { recursive: true });
        await page.screenshot({
          path: path.join(artifacts, 'cloud-portal-resize-' + name + '.png'),
          fullPage: true,
        });
      }
      await portal.locator('[data-plc-settings-back]').click();
      await portal.locator('[data-nav="overview"]').click();
      await stable(name + ' return to overview');
      assert.equal(
        await page.evaluate(() => document.documentElement.scrollWidth > innerWidth),
        false,
        name + ': no horizontal overflow',
      );
    }
    console.log(
      'FCPLCn portal resize passed: stable heights across 6 grow/shrink cycles per viewport, desktop/mobile navigation and nested PLC frame isolation.',
    );
  } finally {
    await probe(0).catch(() => {});
    if (initialViewport) await page.setViewportSize(initialViewport);
  }
}

/** @brief Check an explicit local preview without saving any settings. */
async function standalone() {
  const base = process.env.FCPLCN_CLOUD_RESIZE_BASE;
  assert.ok(base, 'Set FCPLCN_CLOUD_RESIZE_BASE to the local cloud preview URL');
  const url = new URL(base);
  assert.ok(
    ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname),
    'Standalone resize checks are restricted to local preview',
  );
  const browser = await chromium.launch({ headless: true });
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
  try {
    await page.goto(url.origin);
    await page
      .getByLabel('Логин', { exact: true })
      .fill(process.env.FCPLCN_CLOUD_RESIZE_USERNAME || 'admin');
    await page
      .getByLabel('Пароль', { exact: true })
      .fill(process.env.FCPLCN_CLOUD_RESIZE_PASSWORD || '');
    await page.getByRole('button', { name: 'Войти', exact: true }).click();
    const later = page.getByRole('button', { name: 'Позже', exact: true });
    const control = page.locator('[data-cloud-nav="control"]');
    await expect(later.or(control).first()).toBeVisible();
    if (await later.isVisible()) await later.click();
    await checkPortalResize({ page, artifacts: path.resolve(__dirname, '../.artifacts') });
  } finally {
    await browser.close();
  }
}

module.exports = { checkPortalResize };
if (require.main === module)
  standalone().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
