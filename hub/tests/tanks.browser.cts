/** @file The shared tank visual and monitoring command path on tablet, device and cloud-ready UI. */
'use strict';
import type { BrowserContext, Locator, Page, Route } from 'playwright-core';
import type { SimRecord as Fixture } from '../../firmware/simulator/model.ts';

const assert: typeof import('node:assert/strict') = require('node:assert/strict');
const path: typeof import('node:path') = require('node:path');
const { expect }: typeof import('@playwright/test') = require('@playwright/test');

/** @brief Check level sensors, output indicators and monitoring controls on hub tank tiles. */
async function checkTanks({
  page,
  context,
  base,
  artifacts,
  expectActivePalette,
}: {
  page: Page;
  context: BrowserContext;
  base: string;
  artifacts: string;
  expectActivePalette: (card: Locator, control: Locator) => Promise<void>;
}) {
  await page.locator('[data-pult-filter="tanks"]').click();
  const card = page
    .locator('.pult-controls:not(.departing) > [data-controller-kind="tanks"]')
    .first();
  await card.waitFor();
  await expect(card.locator('[data-tank-level]')).toHaveAttribute('data-tank-level', '50');
  const sensors = card.locator('[data-tank-sensor]');
  await expect(sensors).toHaveCount(2);
  await expect(sensors.first()).toHaveAttribute('data-state', 'wet');
  await expect(sensors.last()).toHaveAttribute('data-state', 'dry');
  const monitoringDot = card.locator('.pult-tile-state:not([data-tank-output]) .pult-state-dot');
  const activeDotColor = await monitoringDot.evaluate(
    (element) => getComputedStyle(element).backgroundColor,
  );
  assert.ok(activeDotColor && !['transparent', 'rgba(0, 0, 0, 0)'].includes(activeDotColor));
  const outputs = async (pumpState: string, valveState: string) => {
    for (const [id, label, state] of [
      ['pump', 'Насос', pumpState],
      ['valve', 'Кран', valveState],
    ] as const) {
      const row = card.locator(`[data-tank-output="${id}"]`);
      await expect(row).toHaveText(label);
      await expect(row).toHaveAttribute('data-output-state', state);
      const dotColor = await row
        .locator('.pult-state-dot')
        .evaluate((element) => getComputedStyle(element).backgroundColor);
      if (state === 'on')
        assert.equal(
          dotColor,
          activeDotColor,
          `${label}: confirmed ON matches the monitoring indicator`,
        );
      else assert.notEqual(dotColor, activeDotColor, `${label}: ${state} never looks active`);
    }
  };
  await outputs('on', 'on');
  assert.equal(await card.locator('.tank-levels').count(), 0, 'Pult omits individual level blocks');
  assert.equal(
    await card.locator('.tank-estimate').count(),
    0,
    'Pult omits the detailed estimate note',
  );
  await expect(card).toHaveAttribute('data-pult-state', 'on');
  await expect(card).toHaveClass(/pult-state-on/);
  await expect(card.locator('[data-tank-level] > ellipse')).toHaveCSS(
    'stroke',
    'rgb(131, 229, 193)',
  );
  await expect(card.locator('[data-tank-water] ellipse')).toHaveCSS('fill', 'rgb(138, 229, 255)');
  const paint = () =>
    card.evaluate((element) => {
      const style = getComputedStyle(element);
      return [style.backgroundImage, style.backgroundColor, style.borderColor];
    });
  const onPaint = await paint();
  const monitoring = card.locator('[data-tank-monitoring]');
  await expectActivePalette(card, monitoring.locator('.pult-tile-power'));
  const commandEndpoint = base + '/api/v1/devices/fcplcn-demo-utility/commands';
  let release;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let submitted: () => void;
  const intercepted = new Promise<void>((resolve) => {
    submitted = resolve;
  });
  const hold = async (route: Route) => {
    const { target, ...command } = route.request().postDataJSON();
    assert.ok(target.bootId && Number.isInteger(target.baseRevision));
    assert.deepEqual(command, {
      controller: 'tanks',
      itemId: 'tank-water',
      value: false,
    });
    submitted();
    await gate;
    await route.continue();
  };
  await page.route(commandEndpoint, hold);
  try {
    const confirmation = page.waitForResponse(
      (response) => response.url() === commandEndpoint && response.request().method() === 'POST',
    );
    await monitoring.click();
    await intercepted;
    await expect(monitoring).toHaveAttribute('aria-busy', 'true');
    await expect(monitoring).toHaveAttribute('aria-pressed', 'true');
    await expect(card).toHaveAttribute('data-pult-state', 'on');
    assert.deepEqual(await paint(), onPaint, 'Pending OFF does not invent a disabled tank color');
    await outputs('on', 'on');
    release!();
    const response = await confirmation;
    assert.equal(response.status(), 200);
    assert.equal((await response.json()).status, 'applied');
  } finally {
    release!();
    await page.unroute(commandEndpoint, hold);
  }
  await expect(monitoring).toHaveAttribute('aria-pressed', 'false');
  await expect(card).toHaveAttribute('data-pult-state', 'off');
  await expect(card).toHaveClass(/pult-state-off/);
  await expect(card).toHaveCSS('background-image', 'none');
  const offPaint = await paint();
  await expect(card.locator('[data-tank-level]')).toHaveAttribute('data-tank-level', 'unknown');
  const read = async () => {
    const reply = await context.request.get(base + '/api/v1/overview');
    assert.equal(reply.status(), 200);
    return reply.json();
  };
  const item = () =>
    read().then(
      (data) =>
        data.devices.find((d: Fixture) => d.id === 'fcplcn-demo-utility').controllers.tanks.data
          .items[0],
    );
  await expect
    .poll(async () => {
      const row = await item();
      return [row.enabled, row.pumpActual, row.valveActual];
    })
    .toEqual([false, false, false]);
  await outputs('off', 'off');
  await monitoring.click();
  await expect(monitoring).toHaveAttribute('aria-pressed', 'true');
  await expect(card).toHaveAttribute('data-pult-state', 'on');
  await expect.poll(paint).toEqual(onPaint);
  assert.notEqual(onPaint[2], offPaint[2], 'Confirmed monitoring changes the tank border');
  await expect(card.locator('[data-tank-level]')).toHaveAttribute('data-tank-level', '50');
  await outputs('on', 'on');

  const acquisitionMessage = 'Ожидается подтверждение датчиков уровня';
  const status = card.locator('.pult-tile-state:not([data-tank-output])');
  let level = 0,
    stale = false,
    issue: string | null = null;
  const endpoint = base + '/api/v1/overview';
  const projection = async (route: Route) => {
    const response = await route.fetch(),
      data = await response.json();
    const module = data.devices.find((d: Fixture) => d.id === 'fcplcn-demo-utility').controllers
      .tanks;
    module.fresh = !stale;
    Object.assign(module.data.items[0], {
      enabled: true,
      levelPct: issue ? null : level,
      available: !issue,
      levelsWet: issue ? [null, null] : [level >= 50, level === 100],
      pumpActual: issue ? false : level >= 50,
      valveActual: issue ? false : level < 100,
      error: issue,
    });
    await route.fulfill({ response, json: data });
  };
  await page.route(endpoint, projection);
  try {
    issue = acquisitionMessage;
    await page.getByRole('button', { name: 'Обновить состояния', exact: true }).click();
    await expect(status).toHaveText('Ожидаем датчики…');
    await expect(card).toHaveAttribute('data-pult-state', 'on');
    await expect(card.locator('[data-tank-level]')).toHaveAttribute('data-tank-level', 'unknown');
    await outputs('off', 'off');
    for (const fault of [
      acquisitionMessage + '; выключение реле не подтверждено',
      'Ошибка уровней: верхний датчик мокрый, нижний сухой',
    ]) {
      issue = fault;
      await page.getByRole('button', { name: 'Обновить состояния', exact: true }).click();
      await expect(status).toHaveText('Ошибка бака');
      await expect(card).toHaveAttribute('data-pult-state', 'error');
      await expect(card).toHaveCSS('background-image', 'none');
      await expect(status).toHaveAttribute('title', fault);
    }
    issue = null;
    for (const pct of [0, 50, 100]) {
      level = pct;
      await page.getByRole('button', { name: 'Обновить состояния', exact: true }).click();
      await expect(card.locator('[data-tank-level]')).toHaveAttribute(
        'data-tank-level',
        String(pct),
      );
      await expect(card).toHaveAttribute('data-pult-state', 'on');
      await expect(status).toHaveText('Мониторинг вкл.');
      assert.equal(await card.locator('[data-tank-water]').count(), pct ? 1 : 0);
      await outputs(pct === 0 ? 'off' : 'on', pct === 100 ? 'off' : 'on');
    }
    if (await page.locator('[data-action-notice]').count())
      await page.getByRole('button', { name: 'Закрыть уведомление', exact: true }).click();
    for (const [name, width, height] of [
      ['landscape', 1194, 834],
      ['portrait', 820, 1180],
      ['mobile', 390, 844],
    ] as const) {
      await page.setViewportSize({ width, height });
      // Separate categories keep the reference tile independent of the tank's row and page.
      await page.locator('[data-pult-filter="lights"]').click();
      const light = page
        .locator('.pult-controls:not(.departing) > [data-controller-kind="lights"]')
        .first();
      await expect(light).toBeVisible();
      const regular = await light.boundingBox();
      const icon = await light.locator('.pult-tile-icon .icon').boundingBox();
      await page.locator('[data-pult-filter="tanks"]').click();
      await expect(card).toBeVisible();
      await expect(card).toHaveCSS('height', '210px');
      const tankBox = await card.boundingBox();
      assert.ok(
        Math.abs(tankBox!.width - regular!.width) <= 2,
        `${name}: tank occupies one ordinary grid column`,
      );
      assert.ok(
        Math.abs(tankBox!.height - regular!.height) <= 2,
        `${name}: tank height matches an ordinary equipment row`,
      );
      assert.ok(
        await card.evaluate((tile) =>
          [tile, ...tile.children].every(
            (element) =>
              element.scrollHeight <= element.clientHeight + 1 &&
              element.scrollWidth <= element.clientWidth + 1,
          ),
        ),
        `${name}: tank readings, controls and footer fit inside the tile`,
      );
      assert.equal(await card.locator('.tank-levels,.tank-estimate').count(), 0);
      const diagram = await card.locator('[data-tank-level]').boundingBox();
      assert.equal(
        diagram!.width,
        icon!.width,
        `${name}: tank and light icons have the same width`,
      );
      assert.ok(
        diagram!.width <= 120 && diagram!.width < tankBox!.width * 0.55,
        `${name}: compact tank diagram leaves room for readings`,
      );
      await page.screenshot({
        path: path.join(artifacts, `hub-tanks-${name}.png`),
        fullPage: true,
      });
      await card.screenshot({
        path: path.join(artifacts, `hub-tank-compact-${name}.png`),
        animations: 'disabled',
      });
      assert.equal(
        await page.evaluate(() => document.documentElement.scrollWidth > innerWidth),
        false,
      );
      assert.ok((await monitoring.boundingBox())!.height >= 48);
    }
    stale = true;
    await page.getByRole('button', { name: 'Обновить состояния', exact: true }).click();
    await expect(card.locator('[data-tank-level]')).toHaveAttribute('data-tank-level', 'unknown');
    await expect(card.locator('[data-tank-sensor][data-state="unknown"]')).toHaveCount(2);
    await expect(monitoring).toBeDisabled();
    await expect(monitoring).toHaveAttribute('aria-pressed', 'mixed');
    await expect(card).toHaveAttribute('data-pult-state', 'unknown');
    await expect(card).toHaveClass(/pult-state-unknown/);
    await expect(card).toHaveCSS('border-top-style', 'dashed');
    assert.deepEqual((await paint()).slice(0, 2), offPaint.slice(0, 2));
    assert.equal(await card.locator('[data-tank-water]').count(), 0);
    await outputs('unknown', 'unknown');
  } finally {
    await page.unroute(endpoint, projection);
  }
  await page.getByRole('button', { name: 'Обновить состояния', exact: true }).click();
  await page.locator('[data-pult-filter="all"]').click();
  console.log(
    'Tank UI passed: acquisition waiting versus real faults, confirmed monitoring colors, pump/valve dots, compact 0/50/100 tiles, stale neutral state and tablet/mobile layout.',
  );
}
module.exports = { checkTanks };
