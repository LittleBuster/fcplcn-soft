/**
 * @file tile-pages.browser.cts
 * @brief Tablet page order, grip-only dragging and touch navigation in the hub.
 */
/** Exercise the real demo's layout endpoint without sending a command to any PLC. */
'use strict';
import type { Locator, Page } from 'playwright-core';
import type { SimRecord as Fixture } from '../../firmware/simulator/model.ts';

const assert: typeof import('node:assert/strict') = require('node:assert/strict');
const path: typeof import('node:path') = require('node:path');
const { expect }: typeof import('@playwright/test') = require('@playwright/test');

/** @brief Exercise keyboard, drag and touch navigation while preserving the operator's custom order. */
async function checkTilePages({
  page,
  base,
  artifacts,
}: {
  page: Page;
  base: string;
  artifacts: string;
}) {
  const request = page.context().request;
  const endpoint = base + '/api/v1/tile-layout';
  const read = async () => (await request.get(endpoint)).json();
  const commands: Fixture[] = [];
  const writes: Fixture[] = [];
  const record = (request: Fixture) => {
    if (request.url().endsWith('/commands')) commands.push(request.url());
    if (request.method() === 'PATCH' && request.url() === endpoint)
      writes.push(request.postDataJSON());
  };
  page.on('request', record);
  // The factory demo has no assigned boiler. Supply a monitored circuit for this fixture.
  await page.route(base + '/api/v1/overview', async (route) => {
    const response = await route.fetch();
    const snapshot = await response.json();
    const garage = snapshot.devices.find((d: Fixture) => d.id === 'fcplcn-demo-garage');
    Object.assign(garage.monitoring.heating, {
      enabled: true,
      fresh: true,
      boilerAssigned: true,
      pumpAssigned: true,
      boilerActual: true,
      pumpActual: true,
      supplyTemperatureC: 62.1,
      returnTemperatureC: 48.6,
      pumpSupplyTemperatureC: 34.8,
      pumpReturnTemperatureC: 29.2,
      floorTemperatures: [
        { id: 'floor-1', name: 'Кухня', temperatureC: 24.8 },
        { id: 'floor-2', name: 'Гостиная', temperatureC: 26.4 },
      ],
    });
    await route.fulfill({ response, json: snapshot });
  });
  const window = page.locator('.tile-window');
  const grid = window.locator('.pult-controls:not(.departing)');
  const slot = (n: number) => grid.locator(`[data-slot="${n}"]`);
  const grip = (n: number) => slot(n).locator('.tile-grip');
  const channel = (n: number) => slot(n).getAttribute('data-pult-tile');
  const center = async (locator: Locator): Promise<[number, number]> => {
    const box = await locator.boundingBox();
    return [box!.x + box!.width / 2, box!.y + box!.height / 2];
  };
  const pageNumber = async (n: number) => {
    await expect(window).toHaveAttribute('data-page', String(n));
    await expect(window.locator('.departing')).toHaveCount(0);
  };
  const ready = async () =>
    expect(page.locator('[data-layout-ready]')).toHaveAttribute('data-layout-ready', 'true');
  try {
    await page.setViewportSize({ width: 1344, height: 886 });
    await page.goto(base + '/#pult');
    await page.reload();
    await ready();
    await pageNumber(1);
    await expect(grid.locator('[data-slot]')).toHaveCount(8);
    const heating = grid.locator('[data-controller-kind="heating"]');
    await expect(heating).toBeVisible();
    assert.equal((await heating.boundingBox())!.height, 210);
    await expect(heating.locator('[data-boiler-temperature="supply"]')).toContainText('62,1');
    await expect(heating.locator('[data-pump-temperature="return"]')).toContainText('29,2');
    await page.mouse.move(1, 1);
    await page.screenshot({ path: path.join(artifacts, 'hub-pult-pages.png') });
    await heating.locator('[data-pult-floor-temperatures]').click();
    await expect(page.locator('dialog[open] [data-floor-circuit]')).toHaveCount(2);
    await page.keyboard.press('Escape');
    await page.mouse.move(1, 1);

    const first = await channel(0);
    const gripOpacity = () =>
      grip(0).evaluate((element) => getComputedStyle(element, '::before').opacity);
    await expect.poll(gripOpacity).toBe('0');
    // A movement starting on the card itself must never pick it up.
    await page.mouse.move(...(await center(slot(0))));
    await expect.poll(gripOpacity).toBe('0');
    await page.mouse.down();
    await page.mouse.move(...(await center(slot(2))), { steps: 6 });
    await expect(window).not.toHaveClass(/reordering/);
    await expect(page.locator('.drag-label')).toHaveCount(0);
    await page.mouse.up();
    assert.equal(writes.length, 0);
    assert.deepEqual(commands, []);

    const from = await center(grip(0));
    await page.mouse.move(...from);
    await expect.poll(gripOpacity).toBe('1');
    await page.mouse.down();
    await page.mouse.move(...(await center(slot(2))), { steps: 6 });
    await expect(slot(2)).toHaveClass(/drop-target/);
    await expect.poll(gripOpacity).toBe('1');
    await page.keyboard.press('Escape');
    await expect.poll(gripOpacity).toBe('0');
    await page.mouse.move(...from);
    await page.mouse.up();
    assert.equal(writes.length, 0);
    const box = await grid.boundingBox();
    await page.mouse.down();
    await page.mouse.move(box!.x + box!.width - 10, box!.y + 65, { steps: 10 });
    await pageNumber(2);
    await page.mouse.move(...(await center(slot(9))), { steps: 6 });
    await expect(slot(9)).toHaveClass(/drop-target/);
    await page.screenshot({ path: path.join(artifacts, 'hub-pult-drag.png') });
    await page.mouse.up();
    await expect.poll(async () => (await read()).order[9]).toBe(first);
    assert.equal(writes.length, 1);
    assert.ok(writes[0].order.includes('fcplcn-demo-garage/heating/automation'));
    await page.reload();
    await ready();
    await pageNumber(2);
    assert.equal(await channel(9), first);
    await page.mouse.move(box!.x + 65, box!.y + 65);
    await page.mouse.wheel(0, -95);
    await pageNumber(1);
    await page.keyboard.press('ArrowRight');
    await pageNumber(2);
    await page.locator('[data-page-index="0"]').click();
    await pageNumber(1);

    // Reorder only the visible subset. Non-light channels stay at the same indexes.
    await page.locator('[data-pult-filter="lights"]').click();
    const light = await channel(0);
    await slot(0).press('Alt+ArrowRight');
    await expect.poll(async () => (await read()).revision).toBe(writes[0].revision + 2);
    const updated = await read();
    assert.equal(updated.order.filter((id: string) => id.includes('/lights/'))[1], light);
    writes[0].order.forEach((id: string, i: number) => {
      if (!id.includes('/lights/')) assert.equal(updated.order[i], id);
    });
    await page.locator('[data-pult-filter="all"]').click();
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(grid.locator('[data-slot]')).toHaveCount(2);
    const touch = await page.context().newCDPSession(page);
    const send = (type: 'Start' | 'Move' | 'End', x = 0, y = 0) =>
      touch.send('Input.dispatchTouchEvent', {
        type: type === 'Start' ? 'touchStart' : type === 'Move' ? 'touchMove' : 'touchEnd',
        touchPoints: type === 'End' ? [] : [{ x: Math.round(x), y: Math.round(y) }],
      });
    try {
      const [x, y] = await center(slot(0));
      const [a, b] = await center(slot(1));
      // Even after the old long-press delay, a slight movement must not start a drag.
      await send('Start', x, y);
      // The next live refresh used to dim the held tile before any movement.
      await page.waitForResponse(base + '/api/v1/overview');
      await page.waitForTimeout(410);
      await expect(slot(0)).not.toHaveClass(/picked-up/);
      await send('Move', x - 20, y);
      await expect(window).not.toHaveClass(/reordering/);
      await expect(page.locator('.drag-label')).toHaveCount(0);
      await send('End');
      await pageNumber(1);
      assert.equal(writes.length, 2);
      assert.deepEqual(commands, []);

      await send('Start', x, y);
      await send('Move', x - 115, y);
      await send('End');
      await pageNumber(2);
      const before = await channel(2);
      const [gx, gy] = await center(grip(2));
      await send('Start', gx, gy);
      await send('Move', gx, gy + 20);
      await send('Move', a, b);
      await expect(slot(3)).toHaveClass(/drop-target/);
      await send('End');
      await expect.poll(async () => (await read()).order[3]).toBe(before);
    } finally {
      await touch.detach();
    }
    assert.equal(writes.length, 3);
    assert.deepEqual(commands, []);
    console.log(
      'Pult pages passed: heating, keyboard, grip-only drag, long press, swipe, filtered order, reload and zero commands.',
    );
  } finally {
    page.off('request', record);
    await page.unroute(base + '/api/v1/overview');
  }
}
module.exports = { checkTilePages };
