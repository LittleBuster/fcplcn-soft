/** @file Tablet scene tiles against an isolated demo hub and its real scene journal. */
'use strict';
import type { BrowserContext, Page } from 'playwright-core';
import type { SimRecord as Fixture } from '../../firmware/simulator/model.ts';

const assert: typeof import('node:assert/strict') = require('node:assert/strict');
const { expect }: typeof import('@playwright/test') = require('@playwright/test');
const { checkBuiltinAppearance } = require('./scenes.browser.cts');

/** @brief Verify scene execution and persisted schedule and appearance settings. */
async function checkPultScenes({
  page,
  context,
  base,
}: {
  page: Page;
  context: BrowserContext;
  base: string;
}) {
  const endpoint = base + '/api/v1/scenes';
  const action = {
    id: 'evening-light',
    deviceId: 'fcplcn-demo-living',
    controller: 'lights',
    itemId: 'light-evening',
    value: true,
  };
  const schedule = { enabled: true, days: [2, 4], time: '19:25', timeZone: 'UTC' };
  async function create(name: string, schedule: Fixture, appearance?: Fixture) {
    const response = await context.request.post(endpoint, {
      data: { name, description: '', actions: [action], schedule, appearance },
    });
    assert.equal(response.status(), 201, await response.text());
    return response.json();
  }
  async function snapshot() {
    const response = await context.request.get(endpoint);
    assert.equal(response.status(), 200, await response.text());
    return response.json();
  }

  // Older versions of the scene editor stored a disabled schedule object for instant scenes.
  const manual = await create('Вечерний свет вручную', { ...schedule, enabled: false });
  const timed = await create('Вечерний свет по времени', schedule, {
    color: 'violet',
    icon: 'moon',
  });
  const initial = await snapshot();
  const instantCount = initial.definitions.filter(
    (scene: Fixture) => !scene.schedule?.enabled,
  ).length;
  const scheduledCount = initial.definitions.length - instantCount;
  const instantFilter = page.locator('[data-pult-scene-filter="instant"]');
  const scheduledFilter = page.locator('[data-pult-scene-filter="scheduled"]');
  const instantGroup = page.locator('[data-pult-scene-group="instant"]');
  const scheduledGroup = page.locator('[data-pult-scene-group="scheduled"]');
  const manualSelector = `[data-pult-scene="${manual.id}"]`;
  const timedSelector = `[data-pult-scene="${timed.id}"]`;
  const run = instantGroup.locator(manualSelector);
  const toggle = scheduledGroup.locator(timedSelector);
  const manualCard = instantGroup
    .locator('.scene-card')
    .filter({ has: page.locator(manualSelector) });
  const timedCard = scheduledGroup
    .locator('.scene-card')
    .filter({ has: page.locator(timedSelector) });
  const scheduleSwitch = toggle.locator('.pult-scene-switch');
  const timedEndpoint = endpoint + '/' + timed.id + '/schedule';

  await page.goto(base + '/#pult');
  await page.locator('[data-pult-tab="scenes"]').tap();
  await expect(page).toHaveURL(base + '/#pult/scenes');
  await expect(instantFilter).toHaveAttribute('aria-pressed', 'true');
  await expect(scheduledFilter).toHaveAttribute('aria-pressed', 'false');
  await expect(instantFilter).toHaveText(new RegExp(`Мгновенные\\s*${instantCount}$`));
  await expect(scheduledFilter).toHaveText(new RegExp(`По расписанию\\s*${scheduledCount}$`));
  await expect(run).toBeVisible();
  await expect(scheduledGroup).toBeHidden();
  await expect(instantGroup.locator(timedSelector)).toHaveCount(0);
  await expect(run).not.toHaveAttribute('aria-pressed', /.+/);
  await expect(manualCard).toHaveCSS('background-image', /linear-gradient/);
  await expect(manualCard).toHaveAttribute('data-scene-color', 'blue');
  await checkBuiltinAppearance(instantGroup);
  const topNav = await page.getByRole('navigation', { name: 'Разделы пульта' }).boundingBox();
  const instantBox = await instantFilter.boundingBox();
  const scheduledBox = await scheduledFilter.boundingBox();
  const firstTile = await instantGroup.locator('[data-pult-scene]').first().boundingBox();
  assert.ok(
    Math.min(instantBox!.y, scheduledBox!.y) >= topNav!.y + topNav!.height &&
      firstTile!.y >=
        Math.max(instantBox!.y + instantBox!.height, scheduledBox!.y + scheduledBox!.height),
    'Scene filters sit below the room navigation and above the tiles',
  );
  assert.equal(
    await page.evaluate(() => document.documentElement.scrollWidth > innerWidth),
    false,
    'Scene tiles and the room tabs fit the mobile viewport',
  );

  await manualCard.locator('[data-pult-scene-edit]').tap();
  const editor = page.locator(`[data-scene-editor="${manual.id}"]`);
  await expect(editor).toBeVisible();
  await editor.locator('[data-scene-color-option="rose"]').click();
  await editor.locator('[data-scene-icon-option="coffee"]').click();
  await editor.locator('[data-scene-save]').click();
  await expect(editor).toBeHidden();
  await expect(manualCard).toHaveAttribute('data-scene-color', 'rose');
  await expect(manualCard.locator('.scene-art [data-icon="coffee"]')).toBeVisible();
  assert.deepEqual(
    (await snapshot()).definitions.find((scene: Fixture) => scene.id === manual.id).appearance,
    {
      color: 'rose',
      icon: 'coffee',
    },
  );

  const [started] = await Promise.all([
    page.waitForResponse(
      (response) =>
        response.url() === endpoint + '/' + manual.id + '/run' &&
        response.request().method() === 'POST',
    ),
    run.tap(),
  ]);
  assert.equal(started.status(), 202, await started.text());
  assert.deepEqual(started.request().postDataJSON(), { baseRevision: manual.revision + 1 });
  const accepted = await started.json();
  assert.equal(accepted.trigger, 'manual');
  await expect
    .poll(
      async () =>
        (await snapshot()).runs.find((entry: Fixture) => entry.id === accepted.id)?.status,
    )
    .toBe('completed');

  await scheduledFilter.tap();
  await expect(page).toHaveURL(base + '/#pult/scenes/scheduled');
  await expect(scheduledFilter).toHaveAttribute('aria-pressed', 'true');
  await expect(instantFilter).toHaveAttribute('aria-pressed', 'false');
  await expect(instantGroup).toBeHidden();
  await expect(scheduledGroup.locator(manualSelector)).toHaveCount(0);
  await expect(toggle).toHaveAttribute('aria-pressed', 'true');
  await expect(timedCard).toHaveAttribute('data-scene-color', 'violet');
  await expect(timedCard.locator('.scene-art [data-icon="moon"]')).toBeVisible();
  const timedFill = await timedCard.evaluate(
    (element) => getComputedStyle(element).backgroundImage,
  );
  // Both ends stay violet when the schedule is toggled.
  assert.match(timedFill, /linear-gradient\(.*rgb\(53, 44, 76\).*rgb\(37, 33, 55\)/);
  const enabledSwitchColor = await scheduleSwitch.evaluate(
    (element) => getComputedStyle(element).backgroundColor,
  );
  async function pressSchedule(status = 200) {
    const [response] = await Promise.all([
      page.waitForResponse(
        (response) => response.url() === timedEndpoint && response.request().method() === 'PUT',
      ),
      toggle.tap(),
    ]);
    assert.equal(response.status(), status, await response.text());
  }

  await pressSchedule();
  await expect(toggle).toHaveAttribute('aria-pressed', 'false');
  await expect(timedCard).toHaveCSS('background-image', timedFill);
  assert.notEqual(
    await scheduleSwitch.evaluate((element) => getComputedStyle(element).backgroundColor),
    enabledSwitchColor,
  );
  const paused = (await snapshot()).definitions.find((entry: Fixture) => entry.id === timed.id);
  assert.deepEqual(paused.schedule, { ...schedule, paused: true });
  assert.deepEqual(paused.actions, timed.actions);
  assert.deepEqual(paused.appearance, timed.appearance);
  await page.reload();
  await expect(page).toHaveURL(base + '/#pult/scenes/scheduled');
  await expect(scheduledFilter).toHaveAttribute('aria-pressed', 'true');
  await expect(scheduledFilter).toHaveText(new RegExp(`По расписанию\\s*${scheduledCount}$`));
  await expect(instantGroup).toBeHidden();
  await expect(toggle).toHaveAttribute('aria-pressed', 'false');
  await expect(timedCard).toHaveCSS('background-image', timedFill);

  await page.route(
    timedEndpoint,
    (route) =>
      route.fulfill({ status: 503, json: { error: 'Проверка ошибки сохранения расписания' } }),
    { times: 1 },
  );
  await pressSchedule(503);
  await expect(page.getByRole('alert')).toContainText('Проверка ошибки сохранения расписания');
  await expect(toggle).toHaveAttribute('aria-pressed', 'false');
  await expect(timedCard).toHaveCSS('background-image', timedFill);
  await pressSchedule();
  await expect(toggle).toHaveAttribute('aria-pressed', 'true');
  await expect(scheduleSwitch).toHaveCSS('background-color', enabledSwitchColor);
  const final = await snapshot();
  const saved = final.definitions.find((entry: Fixture) => entry.id === timed.id);
  assert.equal(Boolean(saved.schedule.paused), false);
  assert.deepEqual(saved.schedule.days, schedule.days);
  assert.equal(saved.schedule.time, schedule.time);
  assert.equal(saved.schedule.timeZone, schedule.timeZone);
  assert.deepEqual(saved.actions, timed.actions);
  assert.deepEqual(
    final.runs.map((entry: Fixture) => entry.id),
    [accepted.id, ...initial.runs.map((entry: Fixture) => entry.id)],
    'Only tapping the instant tile executes a scene',
  );
  await instantFilter.tap();
  await expect(page).toHaveURL(base + '/#pult/scenes');
  await expect(run).toBeVisible();
  await expect(manualCard).toHaveAttribute('data-scene-color', 'rose');
  await expect(scheduledGroup).toBeHidden();

  const [awayStarted] = await Promise.all([
    page.waitForResponse(
      (response) =>
        response.url() === endpoint + '/away/run' && response.request().method() === 'POST',
    ),
    instantGroup.locator('[data-pult-scene="away"]').tap(),
  ]);
  assert.equal(awayStarted.status(), 202, await awayStarted.text());
  const away = await awayStarted.json();
  const awayResult = page.locator(`[data-scene-current] [data-scene-run-id="${away.id}"]`);
  const details = awayResult.locator('details');
  await details.locator('summary').tap();
  const water = details.locator('[data-scene-result-id="water:fcplcn-demo-utility:leak-boiler"]');
  await expect(water).toBeVisible();
  await expect(water).toContainText('Закрыть кран · Ввод воды в котельной');
  await expect(water).toHaveAttribute('data-result-status', 'applied');
  await awayResult.locator('[data-scene-dismiss]').tap();
  await expect(awayResult).toBeHidden();

  await page.locator('[data-pult-room="all"]').tap();
  await expect(page).toHaveURL(base + '/#pult');
  await expect(page.locator('[data-pult-tile]').first()).toBeVisible();
}

module.exports = { checkPultScenes };
