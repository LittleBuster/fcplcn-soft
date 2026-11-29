/** @file Проверяет настройку индивидуального и общего доступа MQTT из локальной панели. */
'use strict';
const assert = require('node:assert/strict');
const { expect } = require('@playwright/test');

async function checkPlcMqtt({ page, base }) {
  const deviceId = 'fcplcn-001122334455';
  const endpoint = base + '/api/v1/plc-mqtt';
  const sharedEndpoint = endpoint + '/shared';
  const disableEndpoint = sharedEndpoint + '/disable';
  const requests = [];
  const sharedRequests = [];
  const viewport = page.viewportSize();
  const recordRequest = (request) => {
    if (request.method() !== 'POST') return;
    const url = request.url();
    if (url === endpoint) requests.push(request.postDataJSON());
    if (url === sharedEndpoint || url === disableEndpoint)
      sharedRequests.push(request.postDataJSON());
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
    await dialog.getByLabel('Идентификатор PLC').fill(deviceId);
    await dialog.getByRole('button', { name: 'Создать учётную запись' }).click();
    const password = dialog.getByLabel('Пароль MQTT', { exact: true });
    await expect(password).toHaveValue(/^[A-Za-z0-9_-]{24,}$/);
    const originalPassword = await password.inputValue();
    assert.deepEqual(requests, [{ deviceId, replace: false }]);

    await dialog.getByRole('button', { name: 'Закрыть', exact: true }).click();
    await expect(trigger).toBeFocused();
    await trigger.click();
    await expect(sharedMode).toHaveAttribute('aria-pressed', 'true');
    await individualMode.click();
    await dialog.getByRole('button', { name: deviceId, exact: true }).click();
    await expect(dialog.getByLabel('Идентификатор PLC')).toHaveValue(deviceId);
    await expect(password).toHaveCount(0);
    const replace = dialog.getByRole('button', { name: 'Сменить пароль' });
    page.once('dialog', (prompt) => prompt.dismiss());
    await replace.click();
    assert.equal(requests.length, 1);
    page.once('dialog', (prompt) => prompt.accept());
    await replace.click();
    await expect(password).toHaveValue(/^[A-Za-z0-9_-]{24,}$/);
    await expect(password).not.toHaveValue(originalPassword);
    assert.deepEqual(requests, [
      { deviceId, replace: false },
      { deviceId, replace: true },
    ]);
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
    await page.keyboard.press('Escape');
    await expect(dialog).toBeHidden();

    console.log(
      'FCPLCn PLC MQTT browser passed: live demo API, individual and shared accounts, password handling, port, and mobile layout.',
    );
  } finally {
    page.off('request', recordRequest);
    if (viewport) await page.setViewportSize(viewport);
  }
}

module.exports = { checkPlcMqtt };
