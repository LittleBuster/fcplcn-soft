/** @file Проверяет смену пароля PLC и настройку общего доступа MQTT. */
'use strict';
import type { Page } from 'playwright-core';
import type { SimRecord as Fixture } from '../../firmware/simulator/model.ts';

const assert: typeof import('node:assert/strict') = require('node:assert/strict');
const { expect }: typeof import('@playwright/test') = require('@playwright/test');

/** @brief Check enrollment instructions and account rotation in the embedded editor. */
async function checkPlcMqtt({ page, base }: { page: Page; base: string }) {
  const deviceId = 'fcplcn-001122334455';
  const endpoint = base + '/api/v1/plc-mqtt';
  const discoveryEndpoint = base + '/api/v1/plc-discovery/';
  const sharedEndpoint = endpoint + '/shared';
  const disableEndpoint = sharedEndpoint + '/disable';
  const requests: Fixture[] = [];
  const sharedRequests: Fixture[] = [];
  const discoveryRequests: Fixture[] = [];
  const viewport = page.viewportSize();
  const recordRequest = (request: Fixture) => {
    if (request.method() !== 'POST') return;
    const url = request.url();
    if (url === endpoint) requests.push(request.postDataJSON());
    if (url === sharedEndpoint || url === disableEndpoint)
      sharedRequests.push(request.postDataJSON());
    if (url.startsWith(discoveryEndpoint)) discoveryRequests.push(url);
  };
  page.on('request', recordRequest);
  try {
    await page.setViewportSize({ width: 360, height: 780 });
    await page.locator('[data-nav="devices"]').click();
    const trigger = page.getByRole('button', { name: 'Доступ MQTT', exact: true });
    await trigger.click();
    const dialog = page.getByRole('dialog', { name: 'Доступ PLC к MQTT' });
    const sharedMode = dialog.getByRole('button', { name: 'Общий доступ', exact: true });
    const individualMode = dialog.getByRole('button', { name: 'Отдельные учётные записи' });
    await expect(sharedMode).toHaveAttribute('aria-pressed', 'true');
    await expect(dialog.getByLabel('Общий логин', { exact: true })).toHaveValue('');
    await expect(dialog.getByLabel('Общий пароль', { exact: true })).toHaveValue('');
    assert.deepEqual(sharedRequests, []);
    await expect(
      dialog.getByText('Учётные данные сохраняются в демо.', { exact: false }),
    ).toBeVisible();
    await expect(dialog.getByText('18883', { exact: true })).toBeVisible();
    assert.equal(
      await dialog.evaluate((element) => element.scrollWidth > element.clientWidth),
      false,
    );
    await individualMode.click();
    const password = dialog.getByLabel('Пароль MQTT', { exact: true });
    const replace = dialog.getByRole('button', { name: 'Сменить пароль', exact: true });
    await expect(
      dialog.getByText('Отдельных учётных записей пока нет.', { exact: true }),
    ).toBeVisible();
    await expect(dialog.getByText(/Добавляйте PLC в разделе «Новые устройства»/)).toBeVisible();
    await expect(dialog.getByRole('button', { name: 'Найти PLC', exact: true })).toHaveCount(0);
    await expect(dialog.getByRole('combobox', { name: 'Контроллер в сети' })).toHaveCount(0);
    await expect(dialog.getByLabel('Идентификатор PLC')).toHaveCount(0);
    await expect(dialog.getByRole('button', { name: 'Создать учётную запись' })).toHaveCount(0);
    await expect(replace).toHaveCount(0);
    await expect(password).toHaveCount(0);
    assert.deepEqual(requests, []);
    assert.equal(
      await dialog.evaluate((element) => element.scrollWidth > element.clientWidth),
      false,
    );

    await dialog.getByRole('button', { name: 'Закрыть', exact: true }).click();
    await expect(trigger).toBeFocused();
    const seeded = await page.request.post(endpoint, {
      headers: { Origin: base },
      data: { deviceId, replace: false },
    });
    assert.equal(seeded.status(), 200);
    const { password: originalPassword } = await seeded.json();
    assert.ok(/^[A-Za-z0-9_-]{24,}$/.test(originalPassword));

    await trigger.click();
    await expect(sharedMode).toHaveAttribute('aria-pressed', 'true');
    await individualMode.click();
    const account = dialog.getByRole('button', { name: deviceId, exact: true });
    await account.click();
    await expect(account).toHaveAttribute('aria-pressed', 'true');
    await expect(password).toHaveCount(0);
    page.once('dialog', (prompt) => prompt.dismiss());
    await replace.click();
    assert.deepEqual(requests, []);
    page.once('dialog', (prompt) => prompt.accept());
    await replace.click();
    await expect(password).toHaveValue(/^[A-Za-z0-9_-]{24,}$/);
    await expect(password).not.toHaveValue(originalPassword);
    assert.deepEqual(requests, [{ deviceId, replace: true }]);
    await page.keyboard.press('Escape');
    await expect(dialog).toBeHidden();

    await trigger.click();
    await expect(sharedMode).toHaveAttribute('aria-pressed', 'true');
    await expect(dialog.getByText('Общий доступ выключен.', { exact: true })).toBeVisible();
    assert.equal(
      await dialog.evaluate((element) => element.scrollWidth > element.clientWidth),
      false,
    );
    const login = dialog.getByLabel('Общий логин', { exact: true });
    const sharedPassword = dialog.getByLabel('Общий пароль', { exact: true });
    const enable = dialog.getByRole('button', { name: 'Включить общий доступ' });
    await login.fill('plc-home');
    await sharedPassword.fill('short');
    await expect(enable).toBeDisabled();
    await sharedPassword.fill('home-mqtt-password');
    await expect(sharedPassword).toHaveAttribute('type', 'password');
    await dialog.getByRole('button', { name: 'Показать пароль' }).click();
    await expect(sharedPassword).toHaveAttribute('type', 'text');
    await enable.click();
    await expect(dialog.getByText('Учётные данные сохранены.', { exact: true })).toBeVisible();
    const newPassword = dialog.getByLabel('Новый общий пароль', { exact: true });
    await expect(newPassword).toHaveValue('');
    await expect(newPassword).toHaveAttribute('type', 'password');
    assert.deepEqual(sharedRequests, [{ username: 'plc-home', password: 'home-mqtt-password' }]);
    await dialog.getByRole('button', { name: 'Закрыть', exact: true }).click();
    await trigger.click();
    await expect(login).toHaveValue('plc-home');
    await expect(newPassword).toHaveValue('');
    await newPassword.fill('replacement-password');
    page.once('dialog', (prompt) => prompt.accept());
    await dialog.getByRole('button', { name: 'Сохранить общий доступ' }).click();
    await expect(newPassword).toHaveValue('');
    const disable = dialog.getByRole('button', { name: 'Выключить общий доступ' });
    page.once('dialog', (prompt) => prompt.dismiss());
    await disable.click();
    assert.equal(sharedRequests.length, 2);
    page.once('dialog', (prompt) => prompt.accept());
    await disable.click();
    await expect(dialog.getByText('Общий доступ выключен.', { exact: true })).toBeVisible();
    assert.deepEqual(sharedRequests, [
      { username: 'plc-home', password: 'home-mqtt-password' },
      { username: 'plc-home', password: 'replacement-password' },
      {},
    ]);
    await individualMode.click();
    await expect(dialog.getByRole('button', { name: deviceId, exact: true })).toBeVisible();
    await expect(password).toHaveCount(0);
    await page.keyboard.press('Escape');
    await expect(dialog).toBeHidden();
    assert.deepEqual(discoveryRequests, []);

    console.log(
      'FCPLCn PLC MQTT browser passed: enrollment guidance, existing account rotation, shared access, and mobile layout.',
    );
  } finally {
    page.off('request', recordRequest);
    if (viewport) await page.setViewportSize(viewport);
  }
}

module.exports = { checkPlcMqtt };
