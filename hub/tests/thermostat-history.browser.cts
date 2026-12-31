/** @file Exercise the demo thermostat history through the real hub API and both card layouts. */
'use strict';
import type { Page } from 'playwright-core';
import type { SimRecord as Fixture } from '../../firmware/simulator/model.ts';

const assert: typeof import('node:assert/strict') = require('node:assert/strict');
const { expect }: typeof import('@playwright/test') = require('@playwright/test');

/** @brief Correlate chart points and relay intervals with the history API without issuing commands. */
async function checkThermostatHistory({
  page,
  base,
  screenshot,
}: {
  page: Page;
  base: string;
  screenshot: (name: string) => Promise<unknown>;
}) {
  const floor = '/api/v1/devices/fcplcn-demo-living/thermostats/thermo-floor/history';
  const heating = '/api/v1/devices/fcplcn-demo-utility/thermostats/thermo-room/history';
  const trigger = (item: string) =>
    page
      .locator(`[data-controller-kind="thermostats"][data-item-id="${item}"]`)
      .getByRole('button', { name: 'График', exact: true });
  const viewport = page.viewportSize();
  const chartName = 'История температуры и работы реле';
  let commands = 0;
  const countCommands = (request: Fixture) => {
    if (request.method() === 'POST' && request.url().endsWith('/commands')) commands++;
  };

  async function checkPeriod(
    dialog: Fixture,
    route: string,
    period: string,
    action: () => Promise<unknown>,
  ) {
    const response = page.waitForResponse(
      (row) => row.url() === `${base}${route}?period=${period}` && row.request().method() === 'GET',
    );
    await action();
    const result = await response;
    assert.equal(result.status(), 200);
    const history = await result.json();
    assert.equal(history.period, period);
    assert.equal(
      Date.parse(history.to) - Date.parse(history.from),
      (period === 'week' ? 168 : 24) * 3_600_000,
    );
    await expect(
      dialog.getByRole('button', { name: period === 'week' ? '7 дней' : '24 часа', exact: true }),
    ).toHaveAttribute('aria-pressed', 'true');
    const chart = dialog.getByRole('img', { name: chartName, exact: true });
    await expect(chart).toBeVisible();
    await expect(chart).toHaveAttribute('data-from', history.from);
    await expect(chart).toHaveAttribute('data-to', history.to);
    const actual = chart.locator('path[data-thermostat-actual]');
    const target = chart.locator('path[data-thermostat-setpoint]');
    await expect(actual).toHaveAttribute('d', /^M.+M/s);
    await expect(target).toHaveAttribute('d', /^M.+H/s);
    assert.notEqual(await actual.getAttribute('d'), await target.getAttribute('d'));
    const samples = history.points.filter((point: Fixture) => point.temperatureC !== null);
    const marks = chart.locator('circle[data-thermostat-point]');
    await expect(marks).toHaveCount(samples.length);
    assert.deepEqual(
      await marks.evaluateAll((nodes: Fixture[]) =>
        nodes.map((node: Fixture) => node.dataset.thermostatPoint),
      ),
      samples.map((point: Fixture) => point.at),
      'Only real temperature samples get chart markers',
    );
    await expect(chart.getByText('Реле', { exact: true })).toBeVisible();
    const intervals = chart.locator('rect[data-thermostat-relay][data-from][data-to]');
    for (const state of ['on', 'off', 'unknown'])
      await expect(
        intervals.and(chart.locator(`[data-thermostat-relay="${state}"]`)).first(),
      ).toBeVisible();
    assert.deepEqual(
      await intervals.evaluateAll((nodes: Fixture[]) =>
        nodes.map((node: Fixture) => ({
          from: node.dataset.from,
          to: node.dataset.to,
          relayOn:
            node.dataset.thermostatRelay === 'unknown'
              ? null
              : node.dataset.thermostatRelay === 'on',
        })),
      ),
      history.intervals.map(({ from, to, relayOn }: Fixture) => ({ from, to, relayOn })),
      'The relay track uses the recorded time intervals and preserves outages',
    );
    return history;
  }

  page.on('request', countCommands);
  try {
    assert.equal((await page.request.get(base + floor + '?period=month')).status(), 400);
    assert.equal(
      (await page.request.get(base + floor.replace('thermo-floor', 'missing-thermostat'))).status(),
      404,
    );

    const deviceButton = trigger('thermo-floor');
    const deviceDialog = page.getByRole('dialog', { name: 'Тёплый пол', exact: true });
    await expect(deviceButton).toHaveAttribute('aria-haspopup', 'dialog');
    const day = await checkPeriod(deviceDialog, floor, 'day', () => deviceButton.click());
    const week = await checkPeriod(deviceDialog, floor, 'week', () =>
      deviceDialog.getByRole('button', { name: '7 дней', exact: true }).click(),
    );
    assert.ok(Date.parse(week.from) < Date.parse(day.from), 'Week includes earlier observations');
    await page.keyboard.press('Escape');
    await expect(deviceDialog).toBeHidden();
    await expect(deviceButton).toBeFocused();

    await page.setViewportSize({ width: 1024, height: 768 });
    await page.locator('[data-nav="pult"]').click();
    await page.locator('[data-pult-filter="thermostats"]').click();
    const pultButton = trigger('thermo-room');
    const pultDialog = page.getByRole('dialog', { name: 'Отопление котельной', exact: true });
    await checkPeriod(pultDialog, heating, 'day', () => pultButton.click());
    assert.equal(
      await pultDialog.evaluate((element) => element.scrollWidth > element.clientWidth),
      false,
      'The chart fits the iPad dialog without horizontal scrolling',
    );
    await screenshot('hub-thermostat-history-ipad');
    await pultDialog.getByRole('button', { name: 'Закрыть', exact: true }).click();
    await expect(pultDialog).toBeHidden();
    await expect(pultButton).toBeFocused();
    await expect(page.locator('[data-pult-filter="thermostats"]')).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    assert.equal(commands, 0, 'Reading history must not toggle the thermostat');
    await page.getByRole('button', { name: 'Панель хаба', exact: true }).click();
    await expect(page.locator('[data-pult]')).toHaveCount(0);
    await page.locator('[data-device-id="fcplcn-demo-living"]').click();
    await expect(deviceButton).toBeVisible();
    console.log('FCPLCn thermostat history browser checks passed on device page and Pult.');
  } finally {
    page.off('request', countCommands);
    await page.setViewportSize(viewport!);
  }
}

module.exports = { checkThermostatHistory };
