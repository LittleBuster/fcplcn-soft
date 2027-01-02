/**
 * @file controllers_checks.cts
 * @brief Exercise controller drafts, exclusive port ownership, conflicts, and confirmed state.
 */
'use strict';
import type { Browser } from 'playwright-core';
import type { SimRecord as Fixture } from '../../simulator/model.ts';

const assert: typeof import('node:assert/strict') = require('node:assert/strict');
const fs: typeof import('node:fs') = require('node:fs');
const os: typeof import('node:os') = require('node:os');
const path: typeof import('node:path') = require('node:path');
const { mock: testMock }: typeof import('node:test') = require('node:test');
const { eepromBoardId, legacyBoardId } = require('../../simulator/board_profiles_mock.cts');

/** @brief Check both electrical samples and the simulator panel on active-HIGH inputs. */
async function checkActiveHighButtons(
  createMock: import('../../simulator/service.cts').CreateMock,
) {
  const mock = createMock({ boardId: eepromBoardId });
  const { controllers, hardware } = mock;
  const inputIds = ['in-0/1', 'in-0/2', 'in-0/3'];
  const checkContacts = (pressed: boolean) => {
    for (const id of inputIds) {
      const channel = hardware.snapshot().inputs.find((row: Fixture) => row.id === id);
      assert.equal(channel?.value, pressed, `${id} electrical level`);
      assert.equal(channel?.active, pressed, `${id} contact`);
      const button = controllers.simulatedInputs().find((row: Fixture) => row.id === id);
      assert.equal(button?.pressed, pressed, `${id} panel`);
    }
  };
  const checkOutputs = (on: boolean) => {
    assert.equal(mock.lights.snapshot().items[0].actual, on);
    assert.equal(mock.sockets.snapshot().items[0].actual, on);
    assert.equal(mock.thermostats.snapshot().items[0].enabled, on);
  };
  try {
    const save = async (module: Fixture, item: Fixture) => {
      const result = await module.save({ baseRevision: 1, enabled: true, items: [item] });
      assert.equal(result.status, 200, result.data.error);
    };
    await save(mock.lights, { id: 'lamp', name: 'Lamp', inputId: inputIds[0], relayId: 'rly-0/1' });
    await save(mock.sockets, {
      id: 'plug',
      name: 'Plug',
      inputId: inputIds[1],
      relayId: 'rly-0/2',
    });
    await save(mock.meteo, {
      id: 'room',
      name: 'Room',
      portId: 'sens-0/1',
      sensorType: 'dht22',
      address: '',
    });
    await save(mock.thermostats, {
      id: 'heat',
      name: 'Heat',
      inputId: inputIds[2],
      relayId: 'rly-0/3',
      meteoId: 'room',
      mode: 'heating',
      setpointC: 22,
      hysteresisC: 1,
    });
    checkContacts(false);
    checkOutputs(false);
    const now = Date.now();
    mock.setHardwareInputs(Array(8).fill(true));
    controllers.tick(now);
    controllers.tick(now + 25);
    checkOutputs(false);
    controllers.tick(now + 50);
    checkContacts(true);
    checkOutputs(true);
    mock.setHardwareInputs(Array(8).fill(false));
    for (const offset of [400, 425, 450]) controllers.tick(now + offset);
    checkContacts(false);
    checkOutputs(true);
    for (const id of inputIds)
      assert.equal(controllers.simulateInput({ id, pressed: true }).status, 200);
    checkContacts(true);
    controllers.tick(now + 500);
    controllers.tick(now + 525);
    checkOutputs(false);
    for (const id of inputIds)
      assert.equal(controllers.simulateInput({ id, pressed: false }).status, 200);
    checkContacts(false);
    checkOutputs(false);
  } finally {
    controllers.close();
  }
}

/** @brief A rejected button press must not become a saved or deferred switch command. */
async function checkSwitchButtons(
  createMock: import('../../simulator/service.cts').CreateMock,
  statePath: string,
) {
  const mock = createMock({ statePath });
  const kinds = ['lights', 'sockets'] as const;
  const sample = (released: boolean, start: number) => {
    mock.setHardwareInputs(Array(16).fill(released));
    for (const offset of [0, 25, 50]) mock.controllers.tick(start + offset);
  };
  const check = (expected: boolean) => {
    const saved = JSON.parse(fs.readFileSync(statePath, 'utf8')).controllers;
    for (const kind of kinds) {
      const { state, actual } = mock[kind].snapshot().items[0];
      assert.equal(actual, expected, `${kind} relay`);
      assert.equal(state, expected, `${kind} confirmed state`);
      assert.equal(saved[kind].items[0].state, expected, `${kind} saved state`);
    }
  };
  try {
    mock.setHardwareInputs(Array(16).fill(true));
    for (const [i, kind] of kinds.entries()) {
      const inputId = `in-0/${i + 1}`,
        relayId = `rly-0/${i + 1}`;
      const result = await mock[kind].save({
        baseRevision: 1,
        enabled: true,
        items: [{ id: kind, name: kind, inputId, relayId }],
      });
      assert.equal(result.status, 200);
    }
    // Reopen the actual disk image. A virtual reboot alone may reuse the in-memory copy.
    const permissions = testMock.method(fs, 'chmodSync', () => {
      throw Object.assign(new Error('Cannot prepare state file'), { code: 'EIO' });
    });
    try {
      assert.equal((await mock.lights.state({ id: 'lights', value: true })).status, 503);
    } finally {
      permissions.mock.restore();
    }
    const reopened = createMock({ statePath });
    try {
      assert.equal(
        reopened.lights.snapshot().items[0].actual,
        false,
        'Rejected ON must not survive restart',
      );
      check(false);
    } finally {
      reopened.controllers.close();
    }
    let now = Date.now();
    for (const previous of [false, true]) {
      mock.setHardwareFaults({ relayWrite: 'Write failed' });
      sample(false, now);
      check(previous);
      for (const kind of kinds) assert.equal(mock[kind].snapshot().items[0].error, 'Write failed');
      mock.setHardwareFaults({ relayWrite: '' });
      sample(false, now + 400);
      check(previous);
      sample(true, now + 500);
      // Re-arming after a failed write must not carry LOW samples into a short glitch.
      mock.setHardwareInputs(Array(16).fill(false));
      mock.controllers.tick(now + 560);
      check(previous);
      mock.setHardwareInputs(Array(16).fill(true));
      mock.controllers.tick(now + 580);
      mock.controllers.reboot();
      check(previous);
      sample(false, now + 600);
      check(!previous);
      sample(true, now + 1000);
      now += 1100;
    }
    // A release observed during an unrelated I/O wait separates two short pulses.
    mock.setHardwareInputs(Array(16).fill(false));
    mock.controllers.tick(now);
    mock.controllers.tick(now + 25);
    mock.setLightsFaults({ stateDelayMs: 100 });
    const pending = mock.lights.state({ id: 'lights', value: false });
    await Promise.resolve();
    mock.setHardwareInputs(Array(16).fill(true));
    mock.controllers.tick(now + 50);
    assert.equal((await pending).status, 200);
    mock.setHardwareInputs(Array(16).fill(false));
    mock.controllers.tick(now + 100);
    check(false);
    mock.controllers.tick(now + 125);
    check(false);
    mock.controllers.tick(now + 150);
    check(true);
  } finally {
    mock.controllers.close();
  }
}

/** @brief Verify relay and input ownership across the socket and lighting editors. */
async function checkControllers({
  browser,
  createMock,
  artifacts,
}: {
  browser: Browser;
  createMock: import('../../simulator/service.cts').CreateMock;
  artifacts: string;
}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'fcplcn-controllers-ui-'));
  const mock = createMock({ interactive: true, statePath: path.join(directory, 'state.json') });
  mock.setHardwareInputs(Array(16).fill(true));
  const context = await browser.newContext({ viewport: { width: 1280, height: 1000 } });
  const page = await context.newPage();
  page.setDefaultTimeout(10000);
  page.on('dialog', (dialog) => dialog.accept());
  const errors: (string | Error)[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await new Promise<void>((resolve) => mock.server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${(mock.server.address() as import('node:net').AddressInfo).port}`;
  const singular = (module: string) => (module === 'sockets' ? 'socket' : 'light');
  const card = (module: string, id: string) =>
    page.locator(`#${module}-items [data-${singular(module)}-id="${id}"]`);
  const field = (module: string, id: string, name: string) =>
    card(module, id).locator(`[data-${singular(module)}-field="${name}"]`);
  const waitPost = (module: string, state = false) =>
    page.waitForResponse(
      (response) =>
        response.url().endsWith(`/api/v1/controllers/${module}${state ? '/state' : ''}`) &&
        response.request().method() === 'POST',
    );
  /** @brief Navigate to the selected controller editor. */
  async function open(module: string) {
    for (const id of ['sockets', 'lights'])
      if (await page.locator(`#${id}-view`).isVisible()) await page.locator(`#${id}-back`).click();
    await page.locator(`#${module}-open`).click();
    await page.locator(`#${module}-view`).waitFor({ state: 'visible' });
  }
  /** @brief Create a controller entry in the open editor. */
  async function add(module: string, name: string, relayId: string, inputId = '') {
    await page.locator(`#${module}-add`).click();
    const node = page.locator(`#${module}-items [data-${singular(module)}-id]`).last();
    const id = (await node.getAttribute(`data-${singular(module)}-id`))!;
    await field(module, id!, 'name').fill(name);
    await field(module, id!, 'relayId').selectOption(relayId);
    if (inputId) await field(module, id!, 'inputId').selectOption(inputId);
    return id;
  }
  /** @brief Submit the edited controller settings for validation and persistence. */
  async function save(module: string, status = 200) {
    const response = waitPost(module);
    await page.locator(`#${module}-save`).click();
    assert.equal((await response).status(), status);
  }
  /** @brief Apply an explicit state command to the selected simulated item. */
  async function state(module: string, id: string, value: unknown) {
    const response = waitPost(module, true);
    await card(module, id)
      .locator(`[data-${singular(module)}-toggle]`)
      .click();
    assert.equal((await response).status(), 200);
    await page.waitForFunction(
      ({ module, selector, id, value }) =>
        document
          .querySelector(`#${module}-items [data-${selector}-toggle="${id}"]`)
          ?.getAttribute('aria-pressed') === String(value),
      { module, selector: singular(module), id, value },
    );
  }
  /** @brief Check that an occupied port remains visible and identifies its current owner. */
  async function blocked(
    module: string,
    id: string,
    name: string,
    port: string,
    expected: unknown,
    owner = '',
  ) {
    const option = field(module, id, name).locator(`option[value="${port}"]`);
    await page.waitForFunction(
      ({ module, selector, id, name, port, expected }) =>
        document.querySelector<HTMLOptionElement>(
          `#${module}-items [data-${selector}-id="${id}"] [data-${selector}-field="${name}"] option[value="${port}"]`,
        )?.disabled === expected,
      { module, selector: singular(module), id, name, port, expected },
    );
    assert.equal(
      await option.evaluate((node) => (node as HTMLOptionElement).hidden),
      false,
      'Occupied options remain visible',
    );
    if (owner) assert.match((await option.textContent())!, new RegExp(owner));
  }
  try {
    await checkSwitchButtons(createMock, path.join(directory, 'buttons.json'));
    await checkActiveHighButtons(createMock);
    await page.goto(url);
    await page.locator('#login-form button').click();
    await page.locator('#app-view').waitFor({ state: 'visible' });
    await page.locator('#tab-controllers').click();
    await page.locator('.module-off #lights-open').waitFor();
    const pictures = await page.locator('[data-controller-id]').evaluateAll((tiles) =>
      tiles.map((tile) => {
        const id = tile.dataset.controllerId;
        const svg = tile.querySelector<SVGSVGElement>('.tile-icon')!;
        const heading = document.getElementById(id + '-page-title')!;
        return {
          id,
          tileIcon: svg.querySelector('use')!.getAttribute('href'),
          headingIcon: heading.querySelector('use')!.getAttribute('href'),
          drawn: svg.getBBox()!.width > 0 && svg.getBBox()!.height > 0,
        };
      }),
    );
    assert.equal(pictures.length, 11);
    for (const { id, tileIcon, headingIcon, drawn } of pictures) {
      assert.ok(drawn, `Visible artwork for ${id}`);
      assert.equal(tileIcon, headingIcon, `Shared tile and heading artwork for ${id}`);
    }
    assert.equal(new Set(pictures.map(({ tileIcon }) => tileIcon)).size, pictures.length);
    // Reload each editor exactly as a browser refresh would, without re-opening its tile.
    let loginDuringReload = false;
    await page.route(
      '**/api/v1/config',
      async (route) => {
        loginDuringReload = await page.locator('#login-view').isVisible();
        await route.continue();
      },
      { times: 1 },
    );
    for (const { id } of pictures) {
      await page.locator(`#${id}-open`).click();
      await page.reload();
      await page.locator('#app-view').waitFor();
      assert.equal(await page.locator(`#${id}-view`).isVisible(), true, `Reload ${id}`);
      await page.locator(`#${id}-revision`).filter({ hasText: 'Конфигурация' }).waitFor();
      assert.equal(await page.locator('#controllers-list-view').isVisible(), false);
      await page.locator(`#${id}-back`).click();
    }
    assert.equal(loginDuringReload, false, 'An active session does not flash the login form');
    await page.reload();
    await page.locator('#controllers-list-view').waitFor();
    await page.locator('#tab-hub').click();
    await page.reload();
    await page.locator('#panel-hub').waitFor();
    await page.locator('#tab-controllers').click();
    await page.locator('.module-off #lights-open').waitFor();
    const lamp = page.locator('#lights-open .tile-icon');
    const lampOff = await lamp.evaluate((icon) => getComputedStyle(icon).color);
    const initial = await (await context.request.get(`${url}/api/v1/controllers`)).json();
    assert.equal(initial.resources.length, 40);
    assert.equal(
      initial.resources.every(
        (resource: Fixture) => resource.ownerController === null && !resource.conflict,
      ),
      true,
    );
    const enableLight = waitPost('lights');
    await page.locator('#lights-tile-enabled').click();
    assert.equal((await enableLight).status(), 200);
    await page.locator('.module-on #lights-open').waitFor();
    assert.notEqual(await lamp.evaluate((icon) => getComputedStyle(icon).color), lampOff);
    assert.equal(
      await lamp.evaluate((icon) => getComputedStyle(icon).getPropertyValue('--lamp-rays')),
      '1',
    );
    assert.equal(
      await page.locator('#controllers-list-view').isVisible(),
      true,
      'Light module switch does not navigate',
    );
    await open('lights');
    const light = await add('lights', 'Основной свет', 'rly-0/5', 'in-0/5');
    await save('lights');
    const lightVisual = card('lights', light).locator('[data-light-toggle]');
    assert.equal(
      await card('lights', light).evaluate((node) =>
        node.firstElementChild!.matches('[data-light-toggle]'),
      ),
      true,
      'Light SVG control precedes all settings',
    );
    assert.equal(await lightVisual.locator('use').getAttribute('href'), '#visual-light');
    assert.equal(await lightVisual.getAttribute('data-tone'), 'light');
    const lightRevision = mock.lights.snapshot().revision;
    const lightOn = waitPost('lights', true);
    await lightVisual.locator('svg').click();
    assert.equal((await lightOn).status(), 200);
    await page.waitForFunction(
      (id) =>
        document.querySelector(`[data-light-toggle="${id}"]`)?.getAttribute('aria-pressed') ===
        'true',
      light,
    );
    assert.equal(await lightVisual.getAttribute('data-state'), 'on');
    assert.equal(mock.lights.snapshot().revision, lightRevision);
    const now = Date.now() + 1000,
      levels = Array(16).fill(true);
    levels[4] = false;
    mock.setHardwareInputs(levels);
    mock.controllers.tick(now);
    assert.equal(mock.lights.snapshot().items[0].state, true, 'One LOW sample is rejected');
    mock.controllers.tick(now + 20);
    assert.equal(mock.lights.snapshot().items[0].state, true, 'Two LOW samples are not enough');
    mock.controllers.tick(now + 40);
    assert.equal(
      mock.lights.snapshot().items[0].state,
      false,
      'Three LOW samples confirm one press',
    );
    mock.controllers.tick(now + 10000);
    assert.equal(mock.lights.snapshot().items[0].state, false, 'Held LOW never repeats');
    levels[4] = true;
    mock.setHardwareInputs(levels);
    mock.controllers.tick(now + 10001);
    mock.controllers.tick(now + 10051);
    assert.equal(
      mock.lights.snapshot().items[0].state,
      false,
      'Light button release does not toggle',
    );
    levels[4] = false;
    mock.setHardwareInputs(levels);
    mock.controllers.tick(now + 10052);
    assert.equal(mock.lights.snapshot().items[0].state, false, 'A new press needs fresh samples');
    mock.controllers.tick(now + 10072);
    assert.equal(
      mock.lights.snapshot().items[0].state,
      false,
      'Two fresh samples are insufficient',
    );
    mock.controllers.tick(now + 10092);
    assert.equal(mock.lights.snapshot().items[0].state, true);
    mock.setHardwareInputs(Array(16).fill(true));
    mock.controllers.reboot();
    await blocked('lights', light, 'relayId', 'rly-0/5', false);
    await blocked('lights', light, 'inputId', 'in-0/5', false);

    await open('sockets');
    const socket = await add('sockets', 'Розетка A', 'rly-0/1', 'in-0/1');
    assert.equal(
      await field('sockets', socket, 'relayId').locator('option[value^="rly-"]').count(),
      16,
    );
    assert.equal(await field('sockets', socket, 'inputId').locator('option').count(), 17);
    await blocked('sockets', socket, 'relayId', 'rly-0/5', true, 'Основной свет');
    await blocked('sockets', socket, 'inputId', 'in-0/5', true, 'Основной свет');
    await save('sockets'); // Disabled sockets still reserve both ports.
    await open('lights');
    const temporary = await add('lights', 'Второй свет', 'rly-0/6', 'in-0/6');
    await blocked('lights', temporary, 'relayId', 'rly-0/1', true, 'Розетка A');
    await blocked('lights', temporary, 'inputId', 'in-0/1', true, 'Розетка A');
    await blocked('lights', temporary, 'inputId', 'in-0/5', true, 'Основной свет');
    // A saved external claim can overtake an unsaved selection. Keep that
    // selection/draft visible, but gray it and allow choosing another port.
    const socketBeforeExternal = mock.sockets.snapshot();
    const savedSocketItems = socketBeforeExternal.items.map(
      ({ id, name, relayId, inputId }: Fixture) => ({
        id,
        name,
        relayId,
        inputId,
      }),
    );
    const externalClaim = await context.request.post(`${url}/api/v1/controllers/sockets`, {
      data: {
        baseRevision: socketBeforeExternal.revision,
        enabled: socketBeforeExternal.enabled,
        items: [
          ...savedSocketItems,
          { id: 'external-owner', name: 'Другой редактор', relayId: 'rly-0/6', inputId: 'in-0/6' },
        ],
      },
    });
    assert.equal(externalClaim.status(), 200);
    await blocked('lights', temporary, 'relayId', 'rly-0/6', true, 'Другой редактор');
    await blocked('lights', temporary, 'inputId', 'in-0/6', true, 'Другой редактор');
    assert.equal(await field('lights', temporary, 'relayId').inputValue(), 'rly-0/6');
    assert.equal(await field('lights', temporary, 'inputId').inputValue(), 'in-0/6');
    assert.equal(await field('lights', temporary, 'name').inputValue(), 'Второй свет');
    assert.equal(await field('lights', temporary, 'relayId').isEnabled(), true);
    assert.equal(await field('lights', temporary, 'inputId').isEnabled(), true);
    const beforeRejectedDraft = mock.lights.exportSettings();
    await page.locator('#lights-save').click();
    await page
      .locator('#action-toast')
      .getByText(/Порт.*(?:занят|назначен)/)
      .waitFor();
    assert.deepEqual(
      mock.lights.exportSettings(),
      beforeRejectedDraft,
      'A stale draft never steals the newly saved owner',
    );
    await blocked('lights', light, 'relayId', 'rly-0/5', false);
    await field('lights', temporary, 'relayId').selectOption('rly-0/4');
    await field('lights', temporary, 'inputId').selectOption('in-0/4');
    assert.equal(
      (
        await context.request.post(`${url}/api/v1/controllers/sockets`, {
          data: {
            baseRevision: mock.sockets.snapshot().revision,
            enabled: socketBeforeExternal.enabled,
            items: savedSocketItems,
          },
        })
      ).status(),
      200,
    );
    await blocked('lights', temporary, 'relayId', 'rly-0/6', false);
    await open('sockets');
    const draft = await add('sockets', 'Черновик B', 'rly-0/2', 'in-0/2');
    await field('sockets', socket, 'relayId').selectOption('rly-0/3');
    await field('sockets', socket, 'inputId').selectOption('in-0/3');
    await open('lights');
    for (const [port, owner] of [
      ['rly-0/1', 'Розетка A'],
      ['rly-0/2', 'Черновик B'],
      ['rly-0/3', 'Розетка A'],
    ])
      await blocked('lights', temporary, 'relayId', port, true, owner);
    await blocked('lights', temporary, 'inputId', 'in-0/2', true, 'Черновик B');
    await open('sockets');
    await save('sockets');
    await open('lights');
    await blocked('lights', temporary, 'relayId', 'rly-0/1', false);
    await blocked('lights', temporary, 'inputId', 'in-0/1', false);
    await field('lights', temporary, 'relayId').selectOption('rly-0/1');
    await field('lights', temporary, 'inputId').selectOption('in-0/1');
    await save('lights');
    await card('lights', temporary).locator('[data-light-remove]').click();
    await open('sockets');
    await blocked('sockets', draft, 'relayId', 'rly-0/1', true, 'Второй свет');
    await open('lights');
    mock.setLightsFaults({ save: 'Test light save failure' });
    await save('lights', 503);
    mock.setLightsFaults({ save: '' });
    assert.equal(
      mock.controllers.resources().find((resource: Fixture) => resource.id === 'rly-0/1')
        .ownerController,
      'lights',
    );
    await save('lights');
    await open('sockets');
    await blocked('sockets', draft, 'relayId', 'rly-0/1', false);
    await open('lights');
    await field('lights', light, 'relayId').selectOption('rly-0/7');
    await field('lights', light, 'inputId').selectOption('in-0/7');
    await save('lights');
    assert.equal(mock.hardware.snapshot().relays[4].value, false);
    assert.equal(mock.hardware.snapshot().relays[6].value, false, 'Retarget starts OFF');
    await state('lights', light, true);
    assert.equal(mock.hardware.snapshot().relays[6].value, true);
    await page.locator('#lights-back').click();
    const disable = waitPost('lights');
    await page.locator('#lights-tile-enabled').click();
    assert.equal((await disable).status(), 200);
    assert.deepEqual(mock.lights.exportSettings(), { enabled: false, items: [] });
    assert.equal(mock.hardware.snapshot().relays[6].value, false, 'Reset turns the old light OFF');
    await open('sockets');
    await blocked('sockets', draft, 'relayId', 'rly-0/7', false);
    await blocked('sockets', draft, 'inputId', 'in-0/7', false);
    await open('lights');
    const reenable = waitPost('lights');
    await page.locator('#lights-enabled').click();
    assert.equal((await reenable).status(), 200);
    assert.deepEqual(mock.lights.exportSettings(), { enabled: true, items: [] });
    const newLight = await add('lights', 'Основной свет', 'rly-0/7', 'in-0/7');
    await save('lights');
    assert.equal(mock.lights.snapshot().items[0].state, false);
    await state('lights', newLight, true);
    await page.waitForTimeout(300); // Capture the confirmed switch after its CSS transition.
    fs.mkdirSync(artifacts, { recursive: true });
    await page.screenshot({ path: path.join(artifacts, 'lights-desktop.png'), fullPage: true });
    await page.locator('#lights-back').click();
    await page.screenshot({
      path: path.join(artifacts, 'controllers-desktop.png'),
      fullPage: true,
    });
    await page.setViewportSize({ width: 390, height: 900 });
    await page.screenshot({ path: path.join(artifacts, 'controllers-mobile.png'), fullPage: true });
    assert.equal(
      await page.evaluate(() => document.documentElement.scrollWidth > innerWidth),
      false,
      'Controller tiles mobile overflow',
    );
    await page.locator('#lights-open').click();
    await page.waitForTimeout(300);
    await page.screenshot({ path: path.join(artifacts, 'lights-mobile.png'), fullPage: true });
    assert.equal(
      await page.evaluate(() => document.documentElement.scrollWidth > innerWidth),
      false,
      'Lights mobile overflow',
    );

    const beforeRace = mock.controllers.snapshot();
    const editable = (items: Fixture[]) =>
      items.map(({ id, name, relayId, inputId }: Fixture) => ({ id, name, relayId, inputId }));
    const results = await Promise.all(
      ['sockets', 'lights'].map((id) =>
        context.request.post(`${url}/api/v1/controllers/${id}`, {
          data: {
            baseRevision: beforeRace[id].revision,
            enabled: beforeRace[id].enabled,
            items: [
              ...editable(beforeRace[id].items),
              { id: `race-${id}`, name: `Race ${id}`, relayId: 'rly-0/8', inputId: 'in-0/8' },
            ],
          },
        }),
      ),
    );
    assert.deepEqual(results.map((response) => response.status()).sort(), [200, 409]);
    const afterRace = await (await context.request.get(`${url}/api/v1/controllers`)).json();
    assert.equal(
      afterRace.resources.some((resource: Fixture) => resource.conflict),
      false,
      'Concurrent claims are serialized',
    );
    assert.equal(
      afterRace.resources.find((resource: Fixture) => resource.id === 'sens-0/1').ownerController,
      null,
    );
    await context.request.post(`${url}/api/v1/reboot`, { data: {} });
    await page.waitForTimeout(1150);
    assert.equal(
      mock.lights.snapshot().items.find((item: Fixture) => item.id === newLight).state,
      true,
    );
    assert.equal(mock.hardware.snapshot().relays[6].value, true, 'Light ON restores across reboot');

    const legacyPath = path.join(directory, 'legacy-shared.json');
    const legacyData = {
      version: 1,
      sockets: {
        boardId: legacyBoardId,
        revision: 3,
        enabled: true,
        items: [
          { id: 'old-a', name: 'Legacy A', relayId: 'rly-0/10', inputId: 'in-0/10', state: true },
          { id: 'old-b', name: 'Legacy B', relayId: 'rly-0/11', inputId: 'in-0/10', state: false },
        ],
      },
    };
    fs.writeFileSync(legacyPath, JSON.stringify(legacyData));
    const legacy = createMock({ statePath: legacyPath });
    try {
      assert.deepEqual(legacy.sockets.exportSettings().items, legacyData.sockets.items);
      assert.deepEqual(legacy.lights.exportSettings(), { enabled: false, items: [] });
      assert.equal(
        legacy.controllers.resources().find((resource: Fixture) => resource.id === 'in-0/10')
          .conflict,
        true,
      );
      assert.ok(legacy.sockets.snapshot().error);
      legacy.setHardwareInputs(Array(16).fill(false));
      legacy.controllers.tick(Date.now() + 10000);
      assert.deepEqual(
        legacy.sockets.exportSettings().items.map((item: Fixture) => item.state),
        [true, false],
        'Legacy duplicate button is paused',
      );
      assert.equal(
        (await legacy.lights.save({ baseRevision: 1, enabled: true, items: [] })).status,
        409,
      );
      await new Promise<void>((resolve) => legacy.server.listen(0, '127.0.0.1', resolve));
      await page.goto(
        `http://127.0.0.1:${(legacy.server.address() as import('node:net').AddressInfo).port}`,
      );
      await page.locator('#login-form button').click();
      await page.locator('#app-view').waitFor({ state: 'visible' });
      await page.locator('#tab-controllers').click();
      await open('sockets');
      await page.locator('#sockets-resource-warning').waitFor({ state: 'visible' });
      await blocked('sockets', 'old-a', 'inputId', 'in-0/10', true, 'Legacy B');
      await blocked('sockets', 'old-b', 'inputId', 'in-0/10', true, 'Legacy A');
      assert.equal(await field('sockets', 'old-a', 'inputId').inputValue(), 'in-0/10');
      assert.equal(await field('sockets', 'old-b', 'inputId').inputValue(), 'in-0/10');
      assert.equal(
        await field('sockets', 'old-b', 'inputId').isEnabled(),
        true,
        'Conflicting legacy selection can be repaired',
      );
      await field('sockets', 'old-b', 'inputId').selectOption('in-0/11');
      await save('sockets');
      assert.equal(
        legacy.controllers.resources().some((resource: Fixture) => resource.conflict),
        false,
      );
      assert.equal(legacy.sockets.snapshot().items[0].state, true);
      await blocked('sockets', 'old-a', 'inputId', 'in-0/10', false);
    } finally {
      legacy.server.closeAllConnections();
      await new Promise((resolve) => legacy.server.close(resolve));
      legacy.controllers.close();
    }
    assert.deepEqual(errors, []);
    console.log(
      'FCPLCn controllers browser checks passed: Light controls/buttons/restore, 40 exclusive resources, visible owner options, saved/draft/disabled claims, release after commit, failed saves, editor race409, legacy shared-input preservation.',
    );
  } finally {
    await context.close();
    mock.server.closeAllConnections();
    await new Promise((resolve) => mock.server.close(resolve));
    fs.rmSync(directory, { recursive: true, force: true });
  }
}
module.exports = { checkControllers, checkSwitchButtons };
