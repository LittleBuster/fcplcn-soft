/** @file Explicit tablet temperature source, durable choices and unavailable-data behavior. */
'use strict';
import type { BrowserContext, Locator, Page, Route } from 'playwright-core';
import type { SimRecord as Fixture } from '../../firmware/simulator/model.ts';

const assert: typeof import('node:assert/strict') = require('node:assert/strict');
const { expect }: typeof import('@playwright/test') = require('@playwright/test');

/** Exercise the real settings API while observing its effect on the tablet summary. */
async function checkPultSettings({
  page,
  context,
  base,
}: {
  page: Page;
  context: BrowserContext;
  base: string;
}) {
  const endpoint = base + '/api/v1/pult/settings';
  const overviewEndpoint = base + '/api/v1/overview';
  const card = page.locator('[data-pult-temperature]');
  const reading = card.locator('[data-pult-temperature-value]');
  const humidity = '[data-pult-temperature-humidity]';
  const historyButton = card.getByRole('button', { name: 'График', exact: true });
  const editor = page.locator('[data-pult-temperature-settings]');
  const deviceField = editor.locator('[data-pult-temperature-device]');
  const sensorField = editor.locator('[data-pult-temperature-sensor]');
  const secondDevice = editor.locator('[data-pult-temperature-device-secondary]');
  const secondSensor = editor.locator('[data-pult-temperature-sensor-secondary]');
  const readSettings = async () => {
    const response = await context.request.get(endpoint);
    assert.equal(response.status(), 200, await response.text());
    return response.json();
  };
  const overview = await context.request.get(overviewEndpoint);
  assert.equal(overview.status(), 200, await overview.text());
  const snapshot = await overview.json();
  const candidates = snapshot.devices.flatMap((device: Fixture) =>
    (device.controllers.meteo?.data.items || [])
      .filter((item: Fixture) => item.available && typeof item.temperatureC === 'number')
      .map((item: Fixture) => ({ device, item })),
  );
  const primary =
    candidates.find((entry: Fixture) => entry.device.id === 'fcplcn-demo-living') || candidates[0];
  const alternate = candidates.find((entry: Fixture) => entry.device.id !== primary?.device.id);
  assert.ok(primary && alternate, 'The demo supplies independent sources for selection checks');
  const isSource = (view: Fixture, candidate: Fixture) => {
    assert.equal(view.temperatureSource?.deviceId, candidate.device.id);
    assert.equal(view.temperatureSource?.itemId, candidate.item.id);
  };
  async function open() {
    await page.locator('[data-pult-temperature-configure]').click();
    await editor.waitFor();
    await expect(deviceField).toBeEnabled();
  }
  async function choose(candidate: Fixture) {
    await deviceField.selectOption(candidate.device.id);
    await sensorField.selectOption(candidate.item.id);
  }
  async function save(status = 200) {
    const pending = page.waitForResponse(
      (response) => response.url() === endpoint && response.request().method() === 'PUT',
    );
    await editor.locator('[data-pult-temperature-save]').click();
    const response = await pending;
    assert.equal(response.status(), status, await response.text());
    return response.json();
  }
  async function refresh() {
    const pending = page.waitForResponse(
      (response) => response.url() === overviewEndpoint && response.request().method() === 'GET',
    );
    await page.getByRole('button', { name: 'Обновить состояния', exact: true }).click();
    assert.equal((await pending).status(), 200);
  }
  async function expectSelected(candidate: Fixture) {
    await expect(card).toContainText(candidate.device.name);
    await expect(card).toContainText(candidate.item.name);
  }
  async function expectHumidity(scope: Locator, percent: number) {
    const value = scope.locator(humidity);
    await expect(value).toHaveText(`${percent} %`);
    await expect(value).toBeVisible();
    const temperatureBox = await scope.locator('[data-pult-temperature-value]').boundingBox();
    const humidityBox = await value.boundingBox();
    assert.ok(
      temperatureBox &&
        humidityBox &&
        humidityBox.y >= temperatureBox.y + temperatureBox.height - 1,
      'Humidity is beneath its own temperature',
    );
  }
  async function expectHistory(candidate: Fixture, button = historyButton) {
    const routePattern = `${base}/api/v1/devices/*/meteo/*/history?*`;
    const respond = (route: Route) =>
      route.fulfill({
        json: {
          deviceName: candidate.device.name,
          sensorName: candidate.item.name,
          period: 'day',
          points: Array.from({ length: 24 }, (_, index) => ({
            hour: new Date(Date.UTC(2026, 10, 24, index)).toISOString(),
            temperatureC: 19 + index / 10,
            humidityPct: null,
          })),
        },
      });
    await page.route(routePattern, respond);
    try {
      await expect(button).toBeVisible();
      await expect(button.locator('svg[data-icon="activity"]')).toBeVisible();
      if (button === historyButton) {
        await expect(button).toHaveText('');
        await expect(button).toHaveCSS('position', 'absolute');
        await expect(reading).toHaveCSS('font-size', readingFontSize);
      }
      const target = await button.boundingBox();
      assert.ok(
        target && target.width >= 44 && target.height >= 44,
        'Graph icon retains a touch target',
      );
      const request = page.waitForRequest((value) => /\/meteo\/[^/]+\/history\?/.test(value.url()));
      await button.click();
      const url = new URL((await request).url());
      assert.equal(
        url.pathname,
        `/api/v1/devices/${encodeURIComponent(candidate.device.id)}/meteo/${encodeURIComponent(candidate.item.id)}/history`,
      );
      assert.equal(url.searchParams.get('period'), 'day');
      const dialog = page.getByRole('dialog', { name: candidate.item.name, exact: true });
      await expect(dialog.getByRole('img')).toBeVisible();
      await dialog.getByRole('button', { name: 'Закрыть', exact: true }).click();
      await expect(dialog).toHaveCount(0);
    } finally {
      await page.unroute(routePattern, respond);
    }
  }

  assert.equal((await readSettings()).temperatureSource, null);
  await expect(reading).toHaveText('—');
  await expect(card.locator(humidity)).toHaveCount(0);
  const readingFontSize = await reading.evaluate((element) => getComputedStyle(element).fontSize);
  await expect(historyButton).toHaveCount(0);
  await open();
  await choose(primary);
  await refresh();
  await expect(deviceField).toHaveValue(primary.device.id);
  await expect(sensorField).toHaveValue(primary.item.id);

  // A read already in flight before saving must not roll the accepted source back.
  let releaseOld;
  const oldGate = new Promise<void>((resolve) => {
    releaseOld = resolve;
  });
  let oldSnapshot!: Fixture;
  let pendingOld = Promise.resolve();
  const oldOverview = (route: Route) => {
    if (oldSnapshot) return route.continue();
    pendingOld = (async () => {
      const response = await route.fetch();
      oldSnapshot = await response.json();
      await oldGate;
      await route.fulfill({ response, json: oldSnapshot });
    })();
    return pendingOld;
  };
  await page.route(overviewEndpoint, oldOverview);
  try {
    await page.getByRole('button', { name: 'Обновить состояния', exact: true }).click();
    await expect.poll(() => Boolean(oldSnapshot)).toBe(true);
    assert.equal(oldSnapshot.pult.temperatureSource, null);
    isSource(await save(), primary);
    await editor.waitFor({ state: 'hidden' });
    await expectSelected(primary);
    await expectHistory(primary);
    releaseOld!();
    await pendingOld;
    await expect(
      page.getByRole('button', { name: 'Обновить состояния', exact: true }),
    ).toBeEnabled();
    await expectSelected(primary);
    await expect(reading).not.toHaveText('—');
  } finally {
    releaseOld!();
    await page.unroute(overviewEndpoint, oldOverview);
    await pendingOld;
  }
  await page.reload();
  await card.waitFor();
  await expectSelected(primary);
  isSource(await readSettings(), primary);

  // Polling and cancellation never turn a temporary draft into a saved choice.
  await open();
  await choose(alternate);
  await refresh();
  await expect(deviceField).toHaveValue(alternate.device.id);
  await expect(sensorField).toHaveValue(alternate.item.id);
  await editor.locator('[data-pult-temperature-cancel]').click();
  await editor.waitFor({ state: 'hidden' });
  isSource(await readSettings(), primary);
  await expectSelected(primary);

  // Another panel wins by revision; a stale editor must not silently overwrite it.
  await open();
  await choose(alternate);
  const current = await readSettings();
  const concurrent = await context.request.put(endpoint, {
    data: { baseRevision: current.revision, temperatureSource: null },
  });
  assert.equal(concurrent.status(), 200, await concurrent.text());
  await save(409);
  await expect(editor.getByRole('alert')).toBeVisible();
  await expect(deviceField).toHaveValue(alternate.device.id);
  await expect(sensorField).toHaveValue(alternate.item.id);
  assert.equal((await readSettings()).temperatureSource, null);
  await expect(editor.locator('[data-pult-temperature-save]')).toBeDisabled();
  await editor.locator('[data-pult-temperature-reload]').click();
  await expect(deviceField).toHaveValue('');
  await expect(editor.locator('[data-pult-temperature-save]')).toBeEnabled();
  await choose(primary);
  isSource(await save(), primary);
  await editor.waitFor({ state: 'hidden' });

  // A replacement hub can restore the same ZIP with a smaller revision than the
  // previous installation. Keep the tab (and its last successful save) open.
  const restored = {
    revision: 1,
    temperatureSource: {
      deviceId: alternate.device.id,
      itemId: alternate.item.id,
      deviceName: alternate.device.name,
      itemName: alternate.item.name,
    },
  };
  const resume = Promise.withResolvers<void>();
  let hold = false;
  const replacement = async (route: Route) => {
    if (!hold) return route.fulfill({ json: { ...snapshot, pult: restored } });
    await resume.promise;
    await route.continue();
  };
  await page.route(overviewEndpoint, replacement);
  try {
    await refresh();
    await expectSelected(alternate);
    // The settings endpoint may already belong to another replacement while
    // the overview is still showing an older installation's high revision.
    restored.revision = 100;
    await refresh();
    await expect(
      page.getByRole('button', { name: 'Обновить состояния', exact: true }),
    ).toBeEnabled();
    hold = true;
    await open();
    await choose(primary);
    const saved = await save();
    assert.ok(saved.revision < restored.revision);
    await editor.waitFor({ state: 'hidden' });
    await expectSelected(primary);
  } finally {
    resume.resolve();
    await page.unroute(overviewEndpoint, replacement);
  }

  // A delayed PUT response must not undo the newer choice already visible in a poll.
  await open();
  await choose(alternate);
  const delayed = Promise.withResolvers<void>();
  const committed = Promise.withResolvers<number>();
  const delaySave = async (route: Route) => {
    const response = await route.fetch();
    committed.resolve((await response.json()).revision);
    await delayed.promise;
    await route.fulfill({ response });
  };
  await page.route(endpoint, delaySave);
  try {
    const pending = save();
    const newer = await context.request.put(endpoint, {
      data: {
        baseRevision: await committed.promise,
        temperatureSource: { deviceId: primary.device.id, itemId: primary.item.id },
      },
    });
    assert.equal(newer.status(), 200, await newer.text());
    await refresh();
    await expect(
      page.getByRole('button', { name: 'Обновить состояния', exact: true }),
    ).toBeEnabled();
    delayed.resolve();
    isSource(await pending, alternate);
    await editor.waitFor({ state: 'hidden' });
    assert.ok((await card.innerText()).includes(primary.item.name));
  } finally {
    delayed.resolve();
    await page.unroute(endpoint, delaySave);
  }
  await refresh();
  await expectSelected(primary);

  let projection = 'both';
  const projectReadings = async (route: Route) => {
    const response = await route.fetch();
    const data = await response.json();
    const device = data.devices.find((entry: Fixture) => entry.id === primary.device.id);
    // Distinct readings, independent of the demo's sensor types or current humidity.
    const other = data.devices.find((entry: Fixture) => entry.id === alternate.device.id);
    const firstItem = device.controllers.meteo.data.items.find(
      (item: Fixture) => item.id === primary.item.id,
    );
    const secondItem = other.controllers.meteo.data.items.find(
      (item: Fixture) => item.id === alternate.item.id,
    );
    firstItem.humidityPct = projection === 'second-only' ? null : 47;
    secondItem.humidityPct = projection === 'second-only' ? 0 : 82;
    if (projection === 'first-only') delete secondItem.humidityPct;
    if (projection === 'missing-device') {
      data.devices = data.devices.filter((entry: Fixture) => entry.id !== primary.device.id);
    } else if (projection === 'offline') {
      device.online = false;
      device.status = 'offline';
    } else if (projection === 'missing') {
      device.controllers.meteo.data.items = device.controllers.meteo.data.items.filter(
        (item: Fixture) => item.id !== primary.item.id,
      );
    } else if (projection === 'stale') device.controllers.meteo.fresh = false;
    await route.fulfill({ response, json: data });
  };
  await page.route(overviewEndpoint, projectReadings);
  try {
    await refresh();
    await expectHumidity(card, 47);
    for (const state of ['stale', 'offline', 'missing', 'missing-device']) {
      projection = state;
      await refresh();
      await expect(reading).toHaveText('—');
      await expect(card.locator(humidity)).toHaveCount(0);
      await expectSelected(primary);
      isSource(await readSettings(), primary);
    }
    await expectHistory(primary);
  } finally {
    await page.unroute(overviewEndpoint, projectReadings);
  }
  await refresh();
  await expect(reading).not.toHaveText('—');
  await expectSelected(primary);

  // Both sources share one revision. A stale PLC must not hide a second fresh reading.
  await open();
  await secondDevice.selectOption(primary.device.id);
  await secondSensor.selectOption(primary.item.id);
  await expect(editor.getByRole('alert')).toContainText('Этот датчик уже выбран');
  await expect(editor.locator('[data-pult-temperature-save]')).toBeDisabled();
  await secondDevice.selectOption(alternate.device.id);
  await secondSensor.selectOption(alternate.item.id);
  await refresh();
  await expect(secondSensor).toHaveValue(alternate.item.id);
  const pair = await save();
  isSource(pair, primary);
  assert.equal(pair.secondaryTemperatureSource.deviceId, alternate.device.id);
  assert.equal(pair.secondaryTemperatureSource.itemId, alternate.item.id);
  await editor.waitFor({ state: 'hidden' });
  await page.reload();
  const charts = card.locator('.pult-temperature-reading');
  await expect(charts).toHaveCount(2);
  await expectHistory(primary, charts.first());
  await expectHistory(alternate, charts.last());
  const viewport = page.viewportSize();
  projection = 'both';
  await page.route(overviewEndpoint, projectReadings);
  try {
    await refresh();
    await page.setViewportSize({ width: 390, height: 844 });
    await expectHumidity(charts.first(), 47);
    await expectHumidity(charts.last(), 82);
    await expect.poll(() => card.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
    await page.setViewportSize(viewport!);
    projection = 'first-only';
    await refresh();
    await expectHumidity(charts.first(), 47);
    await expect(charts.last().locator(humidity)).toHaveCount(0);
    await expect(reading.last()).not.toHaveText('—');
    projection = 'second-only';
    await refresh();
    await expect(charts.first().locator(humidity)).toHaveCount(0);
    await expect(reading.first()).not.toHaveText('—');
    await expectHumidity(charts.last(), 0);
    projection = 'missing-device';
    await refresh();
    await expect(reading.first()).toHaveText('—');
    await expect(reading.last()).not.toHaveText('—');
    await expect(charts.first().locator(humidity)).toHaveCount(0);
    await expectHumidity(charts.last(), 82);
    await open();
    await expect(deviceField).toHaveValue(primary.device.id);
    await expect(secondDevice).toHaveValue(alternate.device.id);
    await deviceField.selectOption('');
    const onlySecond = await save();
    assert.equal(onlySecond.temperatureSource, null);
    assert.equal(onlySecond.secondaryTemperatureSource.deviceId, alternate.device.id);
    await editor.waitFor({ state: 'hidden' });
    await expectSelected(alternate);
    await expectHumidity(card, 82);
  } finally {
    await page.unroute(overviewEndpoint, projectReadings);
  }

  await open();
  await secondDevice.selectOption('');
  const cleared = await save();
  assert.equal(cleared.temperatureSource, null);
  assert.equal(cleared.secondaryTemperatureSource ?? null, null);
  await editor.waitFor({ state: 'hidden' });
  await expect(reading).toHaveText('—');
  await expect(card.locator(humidity)).toHaveCount(0);
  await expect(historyButton).toHaveCount(0);
  assert.equal((await readSettings()).temperatureSource, null);
  console.log(
    'FCPLCn pult settings passed: two sources, per-sensor humidity and graphs, reload, preserved/cancelled drafts, CAS conflict, stale/offline/missing source and clearing without fallback.',
  );
}

module.exports = { checkPultSettings };
