/** @file Verify local and remote physical button bindings through the PLC's web service. */
'use strict';
import type { Browser } from 'playwright-core';
import type { SimRecord as Fixture } from '../../simulator/model.ts';

const assert: typeof import('node:assert/strict') = require('node:assert/strict');
const fs: typeof import('node:fs') = require('node:fs');
const os: typeof import('node:os') = require('node:os');
const path: typeof import('node:path') = require('node:path');
const { setTimeout }: typeof import('node:timers/promises') = require('node:timers/promises');

/** @brief Check local and remote button targets, contact edges and backup compatibility. */
async function checkButtons({
  browser,
  createMock,
}: {
  browser: Browser;
  createMock: import('../../simulator/service.cts').CreateMock;
}) {
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'fcplcn-buttons-ui-'));
  const statePath = path.join(temporary, 'controllers.json');
  const mock = createMock({ interactive: true, statePath });
  const buttons = mock.controllers.modules.buttons;
  const remoteTargets = [
    {
      deviceId: 'fcplcn-other',
      name: 'Другой PLC',
      kind: 'lights',
      itemId: 'local',
      itemName: 'Свет у ворот',
    },
    {
      deviceId: 'fcplcn-other',
      name: 'Другой PLC',
      kind: 'tanks',
      itemId: 'tank',
      itemName: 'Бак',
    },
  ];
  const remotePresses: Fixture[] = [];
  mock.controllers.setRemoteButtonTargets(remoteTargets);
  mock.controllers.setButtonPressHandler((item: Fixture) => remotePresses.push(item));
  const context = await browser.newContext({ viewport: { width: 1280, height: 1000 } });
  const page = await context.newPage();
  const errors: (string | Error)[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await new Promise<void>((resolve) => mock.server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(mock.server.address() as import('node:net').AddressInfo).port}`;
  const route = '/api/v1/controllers/buttons';
  const post = (url: string, data?: unknown) => context.request.post(base + url, { data });
  const card = (id: string) => page.locator(`[data-button-id="${id}"]`);
  const field = (row: Fixture, key: string) => row.locator(`[data-button-field="${key}"]`);
  const press = async (id: string, pressed: boolean) =>
    assert.equal((await post('/__simulator/input', { id, pressed })).status(), 200);

  /** @brief Create a button entry in the open editor. */
  async function add(name: string, input: string, kind: string, target: string) {
    await page.locator('#buttons-add').click();
    const last = page.locator('[data-button-id]').last();
    await field(last, 'name').fill(name);
    await field(last, 'inputId').selectOption(input);
    await field(last, 'targetKind').selectOption(kind);
    await field(last, 'targetItemId').selectOption(target);
    return last.getAttribute('data-button-id');
  }

  /** @brief Submit the edited button settings for validation and persistence. */
  async function save(selector: string) {
    const pending = page.waitForResponse(
      (response) => response.url().endsWith(route) && response.request().method() === 'POST',
    );
    await page.locator(selector).click();
    const result = await pending;
    assert.equal(result.status(), 200, await result.text());
    return result.request().postDataJSON();
  }

  try {
    await page.goto(base);
    await page.locator('#login-form button').click();
    await page.locator('#app-view').waitFor({ state: 'visible' });
    assert.equal(
      (
        await post('/api/v1/controllers/lights', {
          baseRevision: 1,
          enabled: true,
          items: [{ id: 'local', name: 'Локальный свет', relayId: 'rly-0/1', inputId: 'in-0/3' }],
        })
      ).status(),
      200,
    );
    await page.locator('#tab-controllers').click();
    await save('#buttons-tile-enabled');
    await page.locator('#buttons-open').click();
    const local = await add('Свет у двери', 'in-0/1', 'lights', 'local');
    const localPicker = field(card(local!), 'targetItemId');
    assert.equal(await field(card(local!), 'targetDeviceId').count(), 0);
    assert.equal(
      await localPicker
        .locator('optgroup[label="На этом контроллере"] option[value="local"]')
        .textContent(),
      'Локальный свет',
    );
    const remoteLight = 'fcplcn-other/local';
    assert.equal(
      await localPicker
        .locator(`optgroup[label="На других контроллерах"] option[value="${remoteLight}"]`)
        .textContent(),
      'Свет у ворот · Другой PLC',
    );
    const remoteTank = 'fcplcn-other/tank';
    const remote = await add('Бак в гараже', 'in-0/2', 'lights', remoteLight);
    await field(card(remote!), 'targetKind').selectOption('tanks');
    const remotePicker = field(card(remote!), 'targetItemId');
    assert.equal(await remotePicker.inputValue(), '', 'Changing kind clears the chosen device');
    assert.equal(await remotePicker.locator(`option[value="${remoteLight}"]`).count(), 0);
    await remotePicker.selectOption(remoteTank);
    assert.ok(await card(remote!).locator('option[value="in-0/3"]').isDisabled());
    const request = await save('#buttons-save');
    const configuration = buttons.exportSettings();
    assert.equal(configuration.enabled, true);
    assert.deepEqual(request.items, [
      {
        id: local,
        name: 'Свет у двери',
        inputId: 'in-0/1',
        targetDeviceId: '',
        targetKind: 'lights',
        targetItemId: 'local',
      },
      {
        id: remote,
        name: 'Бак в гараже',
        inputId: 'in-0/2',
        targetDeviceId: 'fcplcn-other',
        targetKind: 'tanks',
        targetItemId: 'tank',
      },
    ]);
    assert.deepEqual(configuration.items, request.items);
    const resources = mock.controllers.resources();
    assert.equal(resources.find(({ id }: Fixture) => id === 'in-0/1').ownerController, 'buttons');

    await page.locator('[data-simulator-input="in-0/1"]').click();
    await press('in-0/2', true);
    await page.waitForFunction(async () => {
      const reply = await fetch('/api/v1/controllers/lights');
      return reply.ok && (await reply.json()).items[0].actual === true;
    });
    await setTimeout(400);
    assert.equal(mock.lights.snapshot().items[0].actual, true);
    assert.equal(remotePresses.length, 1);
    assert.equal(remotePresses[0].id, remote);
    assert.ok(buttons.snapshot().items.every(({ pressed }: Fixture) => pressed === true));
    await press('in-0/1', false);
    await press('in-0/2', false);
    await setTimeout(135);

    mock.controllers.setRemoteButtonTargets([]);
    await page.waitForFunction(
      (id) =>
        document
          .querySelector(
            `[data-button-id="${id}"] [data-button-field="targetItemId"] option:checked`,
          )
          ?.textContent.includes('недоступно'),
      remote,
    );
    assert.equal(await remotePicker.inputValue(), remoteTank);
    assert.deepEqual(buttons.exportSettings(), configuration);
    await press('in-0/1', true);
    await page.waitForFunction(async () => {
      const reply = await fetch('/api/v1/controllers/lights');
      return reply.ok && (await reply.json()).items[0].actual === false;
    });
    await press('in-0/1', false);

    const duplicate = await post(route, {
      baseRevision: buttons.snapshot().revision,
      enabled: true,
      items: [...configuration.items, { ...configuration.items[0], id: 'duplicate' }],
    });
    assert.equal(duplicate.status(), 409);
    const persisted = createMock({ statePath });
    try {
      assert.deepEqual(persisted.controllers.modules.buttons.exportSettings(), configuration);
      assert.equal(
        persisted.controllers.modules.buttons
          .snapshot()
          .items.find(({ id }: Fixture) => id === local).pressed,
        false,
      );
    } finally {
      persisted.controllers.close();
    }

    const backup = await (await context.request.get(base + '/api/v1/config/backup')).json();
    assert.equal(backup.version, 12);
    assert.deepEqual(backup.controllers.buttons, configuration);
    assert.equal(
      (
        await post('/api/v1/config/restore', {
          baseRevision: mock.config.revision,
          document: backup,
        })
      ).status(),
      200,
    );
    assert.deepEqual(errors, []);
    console.log(
      'FCPLCn buttons browser check passed: local/remote target selectors, held-contact suppression, owned inputs, disappeared targets, persisted settings and backup.',
    );
  } finally {
    await context.close();
    mock.server.closeAllConnections();
    await new Promise((resolve) => mock.server.close(resolve));
    fs.rmSync(temporary, { recursive: true, force: true });
  }
}

module.exports = { checkButtons };
