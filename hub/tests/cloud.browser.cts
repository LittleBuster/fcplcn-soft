/** @file Local pairing UI presentation; TLS claim and MQTT transport have independent real tests. */
'use strict';
import type { Page, Route } from 'playwright-core';
import type { SimRecord as Fixture } from '../../firmware/simulator/model.ts';

const assert: typeof import('node:assert/strict') = require('node:assert/strict');
const path: typeof import('node:path') = require('node:path');
const { expect }: typeof import('@playwright/test') = require('@playwright/test');

/** @brief Exercise pairing, endpoint normalization and explicit disconnect with a local API fixture. */
async function checkCloudSettings({
  page,
  base,
  artifacts,
  expectHttpError,
}: {
  page: Page;
  base: string;
  artifacts: string;
  expectHttpError: (url: string, status: number) => () => void;
}) {
  const endpoint = base + '/api/v1/cloud';
  const model: Fixture = {
    config: {
      revision: 1,
      enabled: false,
      url: '',
      paired: false,
      hubId: '',
      homeId: '',
      name: '',
    },
    status: { state: 'disabled', error: null, lastConnectedAt: null, lastPublishedAt: null },
  };
  const saves: Fixture[] = [];
  const expectedUrls = [
    'https://192.0.2.10',
    'https://[2001:db8::10]:10443',
    'https://cloud.example.test:8443',
  ];
  const route = async (request: Route) => {
    const url = request.request().url(),
      method = request.request().method();
    if (method === 'POST') {
      const body = request.request().postDataJSON();
      saves.push({ url, body });
      if (url === endpoint + '/pair') {
        assert.equal(body.url, expectedUrls.shift());
        assert.equal(body.code, 'ABCD-1234-EFGH-5678');
        model.config = {
          revision: 2,
          enabled: true,
          paired: true,
          url: body.url,
          name: body.name,
          hubId: 'hub-test',
          homeId: 'home-test',
        };
        model.status.state = 'connecting';
      } else if (url === endpoint + '/disconnect') {
        if (body.baseRevision !== model.config.revision || body.hubId !== model.config.hubId)
          return request.fulfill({ status: 409, json: { error: 'Привязка изменилась.' } });
        model.config = {
          revision: model.config.revision + 1,
          enabled: false,
          paired: false,
          url: '',
          name: '',
          hubId: '',
          homeId: '',
        };
        model.status = {
          state: 'disabled',
          error: null,
          lastConnectedAt: null,
          lastPublishedAt: null,
        };
      } else {
        assert.equal(body.baseRevision, model.config.revision);
        model.config.revision++;
        model.config.enabled = body.enabled;
        model.status.state = body.enabled ? 'connecting' : 'disabled';
      }
    }
    await request.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(model),
    });
  };
  await page.route(endpoint, route);
  await page.route(endpoint + '/*', route);
  try {
    await page.locator('[data-nav="cloud"]').click();
    const panel = page.locator('[data-cloud-settings]');
    await expect(panel.getByRole('heading', { name: 'Привязать хаб' })).toBeVisible();
    assert.equal(await page.locator('.scene-cards .scene-card').count(), 0);
    const address = panel.getByLabel('Адрес облака', { exact: true });
    const port = panel.getByLabel('Порт HTTPS', { exact: true });
    const code = panel.getByLabel('Код привязки', { exact: true });
    const pair = panel.getByRole('button', { name: 'Привязать к облаку' });
    const disconnect = async () => {
      page.once('dialog', (dialog) => dialog.accept());
      await panel.getByRole('button', { name: 'Удалить привязку' }).click();
      await expect(panel.getByText('Не настроена', { exact: true })).toBeVisible();
    };
    await expect(port).toHaveValue('443');
    await address.fill('192.0.2.10');
    await panel.getByLabel('Название хаба', { exact: true }).fill('Домашний хаб');
    await code.fill('ABCD-1234-EFGH-5678');
    await page.waitForTimeout(2200);
    await expect(panel.getByLabel('Название хаба', { exact: true })).toHaveValue('Домашний хаб');
    await pair.click();
    await expect(panel.locator('.cloud-state')).toContainText('Подключаемся');
    await expect(code).toHaveValue('');
    model.status = {
      state: 'online',
      error: null,
      lastConnectedAt: new Date().toISOString(),
      lastPublishedAt: new Date().toISOString(),
    };
    await expect(panel.locator('.cloud-state')).toContainText('На связи', { timeout: 6000 });
    await page.screenshot({ path: path.join(artifacts, 'hub-cloud-desktop.png'), fullPage: true });
    await page.setViewportSize({ width: 390, height: 900 });
    await page.screenshot({ path: path.join(artifacts, 'hub-cloud-mobile.png'), fullPage: true });
    assert.equal(
      await page.evaluate(() => document.documentElement.scrollWidth > innerWidth),
      false,
    );
    await panel.getByRole('button', { name: 'Выключить подключение' }).click();
    await expect(panel.locator('.cloud-state')).toContainText('Облако выключено');
    await disconnect();
    assert.equal(saves.length, 3);
    assert.equal(
      saves.filter((entry) => entry.url.endsWith('/pair')).length,
      1,
      'A pairing request is never retried by polling',
    );

    await expect(port).toHaveValue('443');
    await address.fill('2001:db8::10');
    await port.fill('10443');
    await code.fill('ABCD-1234-EFGH-5678');
    await pair.click();
    await expect(panel.getByText('Хаб зарегистрирован')).toBeVisible();
    await page.locator('[data-nav="overview"]').click();
    await page.locator('[data-nav="cloud"]').click();
    await expect(address).toHaveValue('[2001:db8::10]');
    await expect(port).toHaveValue('10443');
    await disconnect();

    await address.fill('https://cloud.example.test:8443');
    await code.fill('ABCD-1234-EFGH-5678');
    await expect(address).toHaveValue('cloud.example.test');
    await expect(port).toHaveValue('8443');
    await pair.click();
    await expect(panel.getByText('Хаб зарегистрирован')).toBeVisible();
    assert.deepEqual(expectedUrls, []);
    // A second operator replaces the link while the first confirmation is open.
    const confirmed = { baseRevision: model.config.revision, hubId: model.config.hubId };
    page.once('dialog', async (dialog) => {
      model.config = {
        ...model.config,
        revision: model.config.revision + 2,
        hubId: 'hub-other',
        homeId: 'home-other',
        name: 'Другой дом',
      };
      await dialog.accept();
    });
    const clearExpected = expectHttpError(endpoint + '/disconnect', 409);
    try {
      const count = saves.length;
      await panel.getByRole('button', { name: 'Удалить привязку' }).click();
      await expect(panel.getByText('Другой дом', { exact: true })).toBeVisible();
      await expect(panel.getByRole('alert')).toContainText('Привязка изменилась.');
      assert.equal(saves.length, count + 1, 'a stale unlink must not be retried');
      assert.deepEqual(saves.at(-1)?.body, confirmed);
      assert.equal(model.config.paired, true);
    } finally {
      clearExpected();
    }
    await disconnect();

    console.log(
      'FCPLCn local cloud settings browser passed: default HTTPS port, IPv6, pasted URL, explicit pairing, draft preservation, live status, disable/unpair and mobile layout.',
    );
  } finally {
    // Leave the polling view before removing its local API fixture.
    await page.locator('[data-nav="overview"]').click();
    await expect(page.locator('[data-cloud-settings]')).toBeHidden();
    await page.unroute(endpoint, route);
    await page.unroute(endpoint + '/*', route);
    await page.setViewportSize({ width: 1440, height: 1000 });
  }
}
module.exports = { checkCloudSettings };
