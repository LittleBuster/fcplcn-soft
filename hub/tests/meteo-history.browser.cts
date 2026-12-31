/** @file Exercise the history dialog with deterministic hourly readings. */
'use strict';
import type { Locator, Page, Route } from 'playwright-core';

const assert: typeof import('node:assert/strict') = require('node:assert/strict');
const { expect }: typeof import('@playwright/test') = require('@playwright/test');

/** @brief Exercise history periods, gaps in measurements and chart sizing. */
async function checkMeteoHistory({ page, base }: { page: Page; base: string }) {
  const endpoint = base + '/api/v1/devices/fcplcn-demo-living/meteo/temp-living/history?*';
  const requested: string[] = [];
  let empty = false;
  const respond = async (route: Route) => {
    const period = new URL(route.request().url()).searchParams.get('period');
    requested.push(period!);
    const count = period === 'week' ? 168 : 24;
    const points = Array.from({ length: count }, (_, i) => ({
      hour: new Date(Date.UTC(2026, 10, 24, i)).toISOString(),
      temperatureC: empty || i === 8 ? null : 19 + (i % 6) / 2,
      humidityPct: empty || i === 9 ? null : 45 + (i % 9),
    }));
    await route.fulfill({
      json: { deviceName: 'Гостиная', sensorName: 'Воздух в гостиной', period, points },
    });
  };
  const viewport = page.viewportSize();
  const button = page
    .locator('[data-controller-kind="meteo"][data-item-id="temp-living"]')
    .getByRole('button', { name: 'График' });
  const dialog = page.getByRole('dialog', { name: 'Воздух в гостиной' });
  async function checkTrace(series: Locator, pointCount: number, missingHour: number) {
    await expect(series.locator('circle')).toHaveCount(pointCount - 1);
    await expect
      .poll(() =>
        series.evaluate((figure, gapIndex) => {
          const segments = Array.from(figure.querySelectorAll('circle'), (point, index) => {
            const command = index === 0 || index === gapIndex ? 'M' : 'L';
            return `${command}${point.getAttribute('cx')} ${point.getAttribute('cy')}`;
          });
          return (
            figure.querySelector('.meteo-history-trace')?.getAttribute('d') === segments.join(' ')
          );
        }, missingHour),
      )
      .toBe(true);
  }
  async function checkWideLayout(size: { width: number; height: number }) {
    await page.setViewportSize(size);
    await expect
      .poll(
        () =>
          dialog.evaluate((element) => {
            const bounds = element.getBoundingClientRect();
            const plots = Array.from(element.querySelectorAll('[data-history-series] svg'));
            return {
              wide: bounds.width >= 900 && bounds.left >= 0 && bounds.right <= innerWidth,
              fits:
                element.scrollWidth <= element.clientWidth + 1 &&
                element.scrollHeight <= element.clientHeight + 1 &&
                bounds.top >= 0 &&
                bounds.bottom <= innerHeight,
              plotsFit:
                plots.length === 2 &&
                plots.every((plot) => {
                  const chart = plot.getBoundingClientRect();
                  return (
                    chart.width > 0 &&
                    chart.height > 0 &&
                    chart.left >= bounds.left &&
                    chart.right <= bounds.right &&
                    chart.top >= bounds.top &&
                    chart.bottom <= bounds.bottom
                  );
                }),
            };
          }),
        {
          message: `Temperature and humidity fit without vertical scrolling at ${size.width}×${size.height}`,
        },
      )
      .toEqual({ wide: true, fits: true, plotsFit: true });
  }
  await page.route(endpoint, respond);
  try {
    await button.click();
    await expect(dialog.getByRole('button', { name: '24 часа' })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    const temperature = dialog.locator('[data-history-series="temperatureC"]');
    const humidity = dialog.locator('[data-history-series="humidityPct"]');
    await expect(temperature.getByRole('img')).toBeVisible();
    await expect(humidity).toBeVisible();
    await checkWideLayout({ width: 1440, height: 900 });
    await checkWideLayout({ width: 1024, height: 768 });
    await checkTrace(temperature, 24, 8);
    await checkTrace(humidity, 24, 9);
    await expect(temperature.locator('[data-history-hour="2026-11-24T08:00:00.000Z"]')).toHaveCount(
      0,
    );
    await expect(humidity.locator('[data-history-hour="2026-11-24T09:00:00.000Z"]')).toHaveCount(0);

    await page.setViewportSize({ width: 360, height: 760 });
    await dialog.getByRole('button', { name: '7 дней' }).click();
    await expect(dialog.getByRole('button', { name: '7 дней' })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    await expect(temperature.getByRole('img')).toBeVisible();
    await checkTrace(temperature, 168, 8);
    await checkTrace(humidity, 168, 9);
    assert.deepEqual(requested, ['day', 'week']);
    assert.equal(
      await dialog.evaluate((element) => element.scrollWidth > element.clientWidth),
      false,
    );
    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);
    await expect(button).toBeFocused();

    empty = true;
    await button.click();
    await expect(dialog.getByRole('status')).toHaveText('За этот период показаний пока нет.');
    await expect(dialog.getByRole('img')).toHaveCount(0);
    await dialog.getByRole('button', { name: 'Закрыть' }).click();
    await expect(dialog).toHaveCount(0);
  } finally {
    await page.unroute(endpoint, respond);
    await page.setViewportSize(viewport!);
  }
}

module.exports = { checkMeteoHistory };
