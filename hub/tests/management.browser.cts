/** @file Verify the complete canonical PLC editor through the authenticated hub management path. */
'use strict';
import type {
  BrowserContext,
  FrameLocator,
  Locator,
  Page,
  Request,
  Response,
} from 'playwright-core';
import type { SimRecord as Fixture } from '../../firmware/simulator/model.ts';

const assert: typeof import('node:assert/strict') = require('node:assert/strict');
const fs: typeof import('node:fs/promises') = require('node:fs/promises');
const path: typeof import('node:path') = require('node:path');
const { expect }: typeof import('@playwright/test') = require('@playwright/test');

/** Switch modes and update the shared bus through the embedded network tab. */
async function checkEmbeddedRs485(
  frame: FrameLocator,
  read: (route: string) => Promise<Fixture>,
  response: (route: string, method?: string) => Promise<Response>,
  meteoId: string,
  lightId: string,
) {
  const route = '/controllers/meteo';
  const settings = (items: Fixture[]) =>
    items.map(({ id, name, portId, sensorType, address, modbus }: Fixture) => ({
      id,
      name,
      portId,
      sensorType,
      address,
      ...(modbus ? { modbus } : {}),
    }));
  const before = await read(route);
  assert.equal(before.ports.rs485, true);
  assert.ok(before.rs485);
  const originalBindings = settings(before.items);
  const changed = { baudRate: 19200, parity: 'odd', stopBits: 2 };
  const baudRate = frame.locator('#rs485-baud-rate');
  const parity = frame.locator('#rs485-parity');
  const stopBits = frame.locator('#rs485-stop-bits');

  await frame.locator('#tab-network').click();
  await frame.locator('#network-open-rs485').click();
  await expect(frame.locator('#rs485-form')).toBeVisible();
  await expect(baudRate).toHaveValue(String(before.rs485.baudRate));
  await expect(parity).toHaveValue(before.rs485.parity);
  await expect(stopBits).toHaveValue(String(before.rs485.stopBits));
  const diagnostics = '/network/rs485/diagnostics';
  await expect(frame.locator('#rs485-diagnostics-mode')).toHaveText('Активный режим CLIENT');
  await frame.locator('#rs485-probe-address').fill('7');
  await frame.locator('#rs485-probe-submit').click();
  await expect(frame.locator('#rs485-probe-result')).toContainText('217 · 0x00D9');
  assert.equal(
    (await read(diagnostics)).addresses.find((row: Fixture) => row.address === 7).replies,
    1,
  );

  async function saveSerial(serial: Fixture, previous: Fixture) {
    await baudRate.fill(String(serial.baudRate));
    await parity.selectOption(serial.parity);
    await stopBits.selectOption(String(serial.stopBits));
    const pending = response(route);
    await frame.locator('#rs485-save').click();
    const reply = await pending;
    assert.equal(reply.status(), 200, await reply.text());
    assert.deepEqual(reply.request().postDataJSON(), {
      baseRevision: previous.revision,
      expectedBootId: previous.expectedBootId,
      enabled: before.enabled,
      items: originalBindings,
      rs485: serial,
    });
    await expect(frame.locator('#rs485-save')).toBeDisabled();
    const saved = await read(route);
    assert.deepEqual(saved.rs485, serial);
    assert.equal(saved.enabled, before.enabled);
    assert.deepEqual(settings(saved.items), originalBindings);
    return saved;
  }

  const saved = await saveSerial(changed, before);
  await saveSerial(before.rs485, saved);

  const mode = frame.locator('#rs485-mode');
  const address = frame.locator('#rs485-address');
  const channels = frame.locator('#rs485-channels article[data-rs485-channel]');
  assert.deepEqual(before.rs485Server, { enabled: false, address: 1, channels: [] });
  await expect(mode).toHaveValue('client');
  await mode.selectOption('server');
  await address.fill('17');
  await frame.locator('#rs485-add-channel').click();
  await expect(channels.first().locator('.controller-visual svg')).toBeVisible();
  await expect(channels.first().getByLabel('Датчик')).toHaveValue('');
  await channels.first().getByLabel('Датчик').selectOption(meteoId);
  await channels.first().getByLabel('Показание').selectOption('humidity');
  await frame.locator('#rs485-add-channel').click();
  await channels.nth(1).getByLabel('Контроллер').selectOption('cpu');
  await expect(channels.nth(1).getByLabel('Датчик')).toHaveValue('cpu');
  await expect(channels.nth(1).getByLabel('Показание')).toHaveValue('temperature');
  await frame.locator('#rs485-add-channel').click();
  await channels.nth(2).getByLabel('Контроллер').selectOption('lights');
  await channels.nth(2).getByLabel('Объект').selectOption(lightId);
  await channels.nth(2).getByLabel('Показание').selectOption('actual');

  async function saveServer(expected: unknown) {
    const pending = response(route);
    await frame.locator('#rs485-save').click();
    const reply = await pending;
    assert.equal(reply.status(), 200, await reply.text());
    assert.deepEqual(reply.request().postDataJSON().rs485Server, expected);
    await expect(frame.locator('#rs485-save')).toBeDisabled();
    assert.deepEqual((await read(route)).rs485Server, expected);
  }

  const server = {
    enabled: true,
    address: 17,
    channels: [
      { channel: 1, meteoId, metric: 'humidity' },
      { channel: 2, source: 'cpu', metric: 'temperature' },
      { channel: 3, source: 'lights', itemId: lightId, metric: 'actual' },
    ],
  };
  await saveServer(server);
  await expect(frame.locator('#rs485-diagnostics-mode')).toHaveText('Активный режим SERVER');
  await expect(frame.locator('#rs485-probe-form')).toBeHidden();
  assert.equal((await read(diagnostics)).channels.length, 3);
  await mode.selectOption('client');
  await saveServer({ ...server, enabled: false });
  await mode.selectOption('server');
  await expect(channels.first().getByLabel('Датчик')).toHaveValue(meteoId);
  await expect(channels.nth(1).getByLabel('Контроллер')).toHaveValue('cpu');
  await expect(channels.nth(2).getByLabel('Объект')).toHaveValue(lightId);
  await channels.nth(2).getByRole('button', { name: 'Удалить канал' }).click();
  await channels.nth(1).getByRole('button', { name: 'Удалить канал' }).click();
  await channels.first().getByRole('button', { name: 'Удалить канал' }).click();
  await expect(channels).toHaveCount(0);
  await address.fill(String(before.rs485Server.address));
  await mode.selectOption('client');
  await saveServer(before.rs485Server);
}

/** @brief Create, bind, operate and remove all controller types without direct PLC HTTP access. */
async function checkManagement({
  page,
  context,
  base,
  artifacts,
  expectHttpError,
}: {
  page: Page;
  context: BrowserContext;
  base: string;
  artifacts: string;
  expectHttpError: (url: string, status: number) => () => void;
}) {
  const deviceId = 'fcplcn-demo-living';
  const service = `${base}/api/v1/devices/${deviceId}/service`;
  await page.locator('[data-nav="devices"]').click();
  await page.locator(`[data-device-id="${deviceId}"]`).click();
  await page.locator(`[data-plc-configure="${deviceId}"]`).click();
  assert.equal(
    await page.locator('.scene-cards .scene-card').count(),
    0,
    'PLC settings do not repeat overview quick scenes',
  );
  const frame = page.frameLocator('[data-plc-settings-frame]');
  async function holdConfirmation(control: Locator) {
    await control.evaluate((button) => {
      const host = window as Window & { fcplcnConfirm?: () => Promise<boolean> };
      host.fcplcnConfirm = () =>
        new Promise((resolve) => {
          delete host.fcplcnConfirm;
          button.addEventListener('approve', () => resolve(true), { once: true });
        });
    });
    await control.click();
  }
  await frame.locator('#app-view').waitFor({ state: 'visible' });
  assert.equal(
    await frame.locator('#logout').isVisible(),
    false,
    'Only the hub owns the login session',
  );
  const read = async (route: string) => {
    const response = await context.request.get(service + route);
    assert.equal(response.status(), 200, await response.text());
    return response.json();
  };
  const response = (route: string, method = 'POST') =>
    page.waitForResponse(
      (reply) => reply.url() === service + route && reply.request().method() === method,
    );
  const { expectedBootId } = await read('/controllers/sockets');
  assert.ok(typeof expectedBootId === 'string' && expectedBootId);
  async function checkControllerWrite(reply: Response) {
    assert.equal(reply.status(), 200, await reply.text());
    assert.equal(reply.request().postDataJSON().expectedBootId, expectedBootId, reply.url());
    assert.equal((await reply.json()).expectedBootId, expectedBootId, reply.url());
    return reply;
  }
  const kinds = ['sockets', 'lights', 'meteo', 'thermostats', 'security', 'tanks', 'buttons'];
  async function open(kind: string) {
    await frame.locator('#tab-controllers').click();
    for (const previous of kinds)
      if (await frame.locator(`#${previous}-back`).isVisible()) {
        await frame.locator(`#${previous}-back`).click();
        break;
      }
    await frame.locator(`#${kind}-open`).click();
    await expect(frame.locator(`#${kind}-enabled`)).toBeEnabled();
  }
  async function enable(kind: string) {
    const button = frame.locator(`#${kind}-enabled`);
    if ((await button.getAttribute('aria-pressed')) === 'false') {
      const pending = response(`/controllers/${kind}`);
      await button.click();
      await checkControllerWrite(await pending);
      await expect(button).toHaveAttribute('aria-pressed', 'true');
    }
  }
  async function save(kind: string) {
    const pending = response(`/controllers/${kind}`);
    await frame.locator(`#${kind}-save`).click();
    return checkControllerWrite(await pending);
  }
  const prefix = (kind: string) =>
    ({
      sockets: 'socket',
      lights: 'light',
      meteo: 'meteo',
      thermostats: 'thermostat',
      security: 'security',
      tanks: 'tank',
      buttons: 'button',
    })[kind];
  const row = (kind: string, id: string) => frame.locator(`[data-${prefix(kind)}-id="${id}"]`);
  const field = (kind: string, id: string, name: string) =>
    row(kind, id).locator(`[data-${prefix(kind)}-field="${name}"]`);
  async function add(kind: string, name: string) {
    await frame.locator(`#${kind}-add`).click();
    const card = frame.locator(`[data-${prefix(kind)}-id]`).last();
    const id = await card.getAttribute(`data-${prefix(kind)}-id`);
    await field(kind, id!, 'name').fill(name);
    return id;
  }

  await open('sockets');
  await enable('sockets');
  const socket = await add('sockets', 'Контактор через хаб');
  await field('sockets', socket!, 'relayId').selectOption('rly-0/13');
  await field('sockets', socket!, 'inputId').selectOption('in-0/10');
  await save('sockets');
  const toggle = row('sockets', socket!).locator('[data-socket-toggle]');
  const set = response('/controllers/sockets/state');
  await toggle.click();
  await checkControllerWrite(await set);
  await expect(toggle).toHaveAttribute('aria-pressed', 'true');
  assert.equal(
    (await read('/controllers/sockets')).items.find((item: Fixture) => item.id === socket).state,
    true,
  );

  // Home uses an asynchronous prompt. Let a poll observe a new boot at the same
  // revision while the prompt is open and use the relay state as a render barrier.
  const afterBoot = await read('/controllers');
  for (const [kind, snapshot] of Object.entries<Fixture>(afterBoot)) {
    if (!Number.isInteger(snapshot?.revision)) continue;
    assert.equal(snapshot.expectedBootId, expectedBootId, kind);
    snapshot.expectedBootId = 'demo-restarted';
  }
  afterBoot.sockets.items.find((item: Fixture) => item.id === socket).actual = false;
  const enabled = frame.locator('#sockets-enabled');
  await holdConfirmation(enabled);
  const aggregate = service + '/controllers';
  const writes: string[] = [];
  const observe = (request: Request) => {
    if (request.method() === 'POST' && request.url() === aggregate + '/sockets')
      writes.push(request.postData()!);
  };
  page.on('request', observe);
  await page.route(aggregate, (route) => route.fulfill({ json: afterBoot }));
  try {
    await expect(toggle).toHaveAttribute('aria-pressed', 'false');
    await enabled.dispatchEvent('approve');
    await expect(frame.locator('#sockets-notice')).toContainText('Настройки изменились');
    assert.deepEqual(writes, []);
    await expect(enabled).toHaveAttribute('aria-pressed', 'true');
  } finally {
    await page.unroute(aggregate);
    page.off('request', observe);
  }
  await expect(toggle).toHaveAttribute('aria-pressed', 'true');
  await field('sockets', socket!, 'name').fill('Контактор · изменён');
  await save('sockets');
  assert.equal(
    (await read('/controllers/sockets')).items.find((item: Fixture) => item.id === socket).name,
    'Контактор · изменён',
  );

  await open('lights');
  await enable('lights');
  const light = await add('lights', 'Свет через хаб');
  await expect(
    field('lights', light!, 'relayId').locator('option[value="rly-0/13"]'),
  ).toBeDisabled();
  await field('lights', light!, 'relayId').selectOption('rly-0/14');
  await field('lights', light!, 'inputId').selectOption('in-0/11');
  await save('lights');
  assert.equal(
    (await read('/controllers/lights')).items.find((item: Fixture) => item.id === light).relayId,
    'rly-0/14',
  );

  await open('meteo');
  await enable('meteo');
  const sensor = await add('meteo', 'Метео через хаб');
  await field('meteo', sensor!, 'sensorType').selectOption('dht22');
  await field('meteo', sensor!, 'portId').selectOption('sens-0/7');
  await save('meteo');
  const oneWire = await add('meteo', 'OneWire через хаб');
  await field('meteo', oneWire!, 'sensorType').selectOption('onewire');
  await field('meteo', oneWire!, 'portId').selectOption('sens-0/8');
  await row('meteo', oneWire!).locator('[data-meteo-scan]').click();
  await expect
    .poll(() => field('meteo', oneWire!, 'address').locator('option[value^="28"]').count())
    .toBeGreaterThan(0);
  const serial = await field('meteo', oneWire!, 'address')
    .locator('option[value^="28"]')
    .first()
    .getAttribute('value');
  await field('meteo', oneWire!, 'address').selectOption(serial);
  await save('meteo');
  assert.equal(
    (await read('/controllers/meteo')).items.find((item: Fixture) => item.id === oneWire).address,
    serial,
  );
  await checkEmbeddedRs485(frame, read, response, sensor!, light!);

  await open('buttons');
  const buttonsRoute = '/controllers/buttons';
  const previousButtons = await read(buttonsRoute);
  await enable('buttons');
  const buttonName = 'Кнопка света в гараже';
  const bindingId = await add('buttons', buttonName);
  const garageId = 'fcplcn-demo-garage';
  const buttonInput = 'in-0/13';
  const targetId = 'light-garage';
  const remoteTarget = `${garageId}/${targetId}`;
  await field('buttons', bindingId!, 'inputId').selectOption(buttonInput);
  await expect(field('buttons', bindingId!, 'targetDeviceId')).toHaveCount(0);
  await field('buttons', bindingId!, 'targetKind').selectOption('lights');
  const targetPicker = field('buttons', bindingId!, 'targetItemId');
  await expect(
    targetPicker.locator(`optgroup[label="На этом контроллере"] option[value="${light}"]`),
  ).toHaveText('Свет через хаб');
  await expect(
    targetPicker.locator(
      `optgroup[label="На других контроллерах"] option[value="${remoteTarget}"]`,
    ),
  ).toHaveText('Въездной свет · Гараж');
  await targetPicker.selectOption(remoteTarget);
  const expectedBinding = {
    id: bindingId,
    name: buttonName,
    inputId: buttonInput,
    targetDeviceId: garageId,
    targetKind: 'lights',
    targetItemId: targetId,
  };
  const savedButton = await save('buttons');
  assert.deepEqual(
    savedButton
      .request()
      .postDataJSON()
      .items.find(({ id }: Fixture) => id === bindingId),
    expectedBinding,
  );
  const actualButton = (await read(buttonsRoute)).items.find(({ id }: Fixture) => id === bindingId);
  const buttonFields = Object.keys(expectedBinding).map((key) => [key, actualButton?.[key]]);
  assert.deepEqual(Object.fromEntries(buttonFields), expectedBinding);
  await expect(targetPicker).toHaveValue(remoteTarget);

  if (previousButtons.enabled) {
    await row('buttons', bindingId!).locator('[data-button-remove]').click();
    await save('buttons');
  } else {
    // Disable the configured module itself so the PLC must release its reserved input.
    const enabled = frame.locator('#buttons-enabled');
    page.once('dialog', (dialog) => dialog.dismiss());
    await enabled.click();
    await expect(enabled).toHaveAttribute('aria-pressed', 'true');
    await expect(targetPicker).toHaveValue(remoteTarget);
    const owner = async () =>
      (await read('/controllers')).resources.find((port: Fixture) => port.id === buttonInput)
        ?.ownerController;
    assert.equal(await owner(), 'buttons');

    const pendingDisable = response(buttonsRoute);
    page.once('dialog', (dialog) => dialog.accept());
    await enabled.click();
    const disabled = await checkControllerWrite(await pendingDisable);
    assert.deepEqual(disabled.request().postDataJSON().items, []);
    await expect(enabled).toHaveAttribute('aria-pressed', 'false');
    await expect(row('buttons', bindingId!)).toHaveCount(0);
    assert.equal(await owner(), null);
  }
  const resetButtons = await read(buttonsRoute);
  assert.equal(resetButtons.enabled, previousButtons.enabled);
  assert.equal(
    resetButtons.items.some(({ id }: Fixture) => id === bindingId),
    false,
  );

  await open('thermostats');
  await enable('thermostats');
  const thermostat = await add('thermostats', 'Термостат через хаб');
  await field('thermostats', thermostat!, 'meteoId').selectOption(sensor);
  await field('thermostats', thermostat!, 'relayId').selectOption('rly-0/15');
  await field('thermostats', thermostat!, 'inputId').selectOption('in-0/12');
  await field('thermostats', thermostat!, 'mode').selectOption('cooling');
  await field('thermostats', thermostat!, 'setpointC').fill('24');
  await field('thermostats', thermostat!, 'hysteresisC').selectOption('2');
  const minOn = field('thermostats', thermostat!, 'minOnSeconds');
  const minOff = field('thermostats', thermostat!, 'minOffSeconds');
  await expect(minOn).toHaveValue('60');
  await expect(minOff).toHaveValue('60');
  await minOn.fill('0');
  await minOff.fill('180');
  await save('thermostats');
  const thermo = (await read('/controllers/thermostats')).items.find(
    (item: Fixture) => item.id === thermostat,
  );
  assert.equal(thermo.mode, 'cooling');
  assert.equal(thermo.setpointC, 24);
  assert.equal(thermo.hysteresisC, 2);
  assert.equal(thermo.minOnSeconds, 0);
  assert.equal(thermo.minOffSeconds, 180);
  assert.equal(thermo.meteoId, sensor);

  await open('tanks');
  await enable('tanks');
  const tank = await add('tanks', 'Бак через хаб');
  await expect(field('tanks', tank!, 'levelCount')).toHaveValue('2');
  await field('tanks', tank!, 'pumpRelayId').selectOption('rly-0/11');
  await field('tanks', tank!, 'valveRelayId').selectOption('rly-0/12');
  await row('tanks', tank!).locator('[data-tank-level-index="0"]').selectOption('in-0/14');
  await row('tanks', tank!).locator('[data-tank-level-index="1"]').selectOption('in-0/15');
  await field('tanks', tank!, 'fillLevel').selectOption('2');
  await save('tanks');
  assert.equal(
    (await read('/controllers/tanks')).items.find((item: Fixture) => item.id === tank).enabled,
    false,
  );
  const tankToggle = row('tanks', tank!).locator('[data-tank-enabled]');
  const tankEnabled = response('/controllers/tanks/enabled');
  await tankToggle.click();
  await checkControllerWrite(await tankEnabled);
  await expect
    .poll(async () => {
      const item = (await read('/controllers/tanks')).items.find(
        (item: Fixture) => item.id === tank,
      );
      return [item.enabled, item.levelPct, item.pumpActual, item.valveActual];
    })
    .toEqual([true, 0, false, true]);

  await require('./plc-notices.browser.cts').checkPLCNotices({
    page,
    service,
    tankId: tank,
    artifacts,
  });

  await open('security');
  const shield = frame.locator('[data-security-armed]');
  if ((await shield.getAttribute('aria-pressed')) === 'true') {
    const pending = response('/controllers/security/armed');
    await shield.click();
    await checkControllerWrite(await pending);
    await expect(shield).toHaveAttribute('aria-pressed', 'false');
  }
  await enable('security');
  await frame.locator('#security-siren').selectOption('rly-0/16');
  await frame.locator('#security-reader').selectOption('sens-0/6');
  await frame.locator('#security-exit-delay').fill('12');
  await frame.locator('#security-exit-delay').dispatchEvent('change');
  await frame.locator('#security-entry-delay').fill('7');
  await frame.locator('#security-entry-delay').dispatchEvent('change');
  const zone = await add('security', 'Вход через хаб');
  await field('security', zone!, 'inputId').selectOption('in-0/13');
  await field('security', zone!, 'sensorType').selectOption('reed');
  await field('security', zone!, 'entryDelay').check();
  await frame.locator('#security-key-scan').click();
  await expect
    .poll(() => frame.locator('#security-key-address option[value^="01"]').count())
    .toBeGreaterThan(0);
  const key = await frame
    .locator('#security-key-address option[value^="01"]')
    .first()
    .getAttribute('value');
  await frame.locator('#security-key-name').fill('Ключ через хаб');
  await frame.locator('#security-key-address').selectOption(key);
  await frame.locator('#security-key-add').click();
  await save('security');
  const guard = await read('/controllers/security');
  assert.equal(guard.readerPortId, 'sens-0/6');
  assert.equal(guard.exitDelaySeconds, 12);
  assert.equal(guard.entryDelaySeconds, 7);
  assert.ok(guard.keys.some((entry: Fixture) => entry.address === key));

  // Show the editor an armed snapshot from a different MQTT connection on the same boot.
  const stale = await read('/controllers');
  assert.ok(Number.isSafeInteger(guard.expectedConnectionGeneration));
  assert.equal(stale.security.expectedConnectionGeneration, guard.expectedConnectionGeneration);
  stale.security.expectedConnectionGeneration++;
  Object.assign(stale.security, { armed: true, phase: 'alarm', triggered: true });
  // The tile's reset prompt predates this reconnect. A refreshed editor must cancel it locally.
  await frame.locator('#security-back').click();
  const tile = frame.locator('#security-tile-enabled');
  await holdConfirmation(tile);
  await page.route(aggregate, (route) => route.fulfill({ json: stale }));
  const resets: Request[] = [];
  const observeReset = (request: Request) => {
    if (request.method() === 'POST' && request.url() === aggregate + '/security')
      resets.push(request);
  };
  page.on('request', observeReset);
  try {
    await expect(frame.locator('#security-tile-status')).toHaveText('Тревога');
    await tile.dispatchEvent('approve');
    await expect(frame.locator('#security-notice')).toContainText('Связь с ПЛК изменилась');
    assert.equal(resets.length, 0);
  } finally {
    page.off('request', observeReset);
  }
  // The detail pane still sees the wrong generation. The hub must refuse the delayed reset.
  await frame.locator('#security-open').click();
  const clearResetError = expectHttpError(service + '/controllers/security', 409);
  try {
    const reset = frame.locator('#security-enabled');
    await holdConfirmation(reset);
    const pending = response('/controllers/security');
    await reset.dispatchEvent('approve');
    const rejected = await pending;
    const body = rejected.request().postDataJSON();
    assert.equal(body.expectedConnectionGeneration, stale.security.expectedConnectionGeneration);
    assert.equal(body.enabled, false);
    assert.deepEqual(body.items, []);
    assert.equal(rejected.status(), 409);
    await expect(frame.locator('#security-notice')).toContainText('Связь с ПЛК изменилась');
    assert.deepEqual((await read('/controllers/security')).keys, guard.keys);
  } finally {
    clearResetError();
  }
  const clearExpected = expectHttpError(service + '/controllers/security/armed', 409);
  try {
    await expect(shield).toHaveAttribute('data-phase', 'alarm');
    const pending = response('/controllers/security/armed');
    await shield.click();
    const rejected = await pending;
    assert.deepEqual(rejected.request().postDataJSON(), {
      value: false,
      baseRevision: stale.security.revision,
      expectedBootId,
      expectedConnectionGeneration: stale.security.expectedConnectionGeneration,
    });
    assert.equal(rejected.status(), 409);
    await expect(frame.locator('#security-notice')).toContainText('Связь с ПЛК изменилась');
  } finally {
    clearExpected();
    await page.unroute(aggregate);
  }
  await expect(shield).toHaveAttribute('aria-pressed', 'false');

  await frame.locator('#tab-system').click();
  await expect(frame.locator('#hardware-board-id')).toBeEnabled();
  assert.equal(await frame.locator('#hardware-board-id').inputValue(), 'fcplcn-161608-1v0');
  await frame.locator('#device-name').fill('PLC · настроен через хаб');
  await frame.locator('#time-timezone').fill('UTC-7');
  await frame.locator('#time-ntp-enabled').check();
  await frame.locator('#time-ntp-server').fill('time.local');
  const systemSaved = response('/config');
  await frame.locator('#system-form button[type="submit"]').click();
  assert.equal((await systemSaved).status(), 200);
  assert.equal((await systemSaved).request().postDataJSON().expectedBootId, expectedBootId);
  const configuration = await read('/config');
  assert.equal(configuration.expectedBootId, expectedBootId);
  assert.equal(configuration.device.name, 'PLC · настроен через хаб');
  assert.equal(configuration.time.ntpServer, 'time.local');
  const downloadPromise = page.waitForEvent('download');
  await frame.locator('#config-backup-download').click();
  const download = await downloadPromise;
  const backupFile = path.join(artifacts, 'hub-plc-backup.json');
  await download.saveAs(backupFile);
  const backup = JSON.parse(await fs.readFile(backupFile, 'utf8'));
  assert.equal(backup.version, 24);
  const savedThermostat = backup.controllers.thermostats.items.find(
    (item: Fixture) => item.id === thermostat,
  );
  assert.equal(savedThermostat.minOnSeconds, 0);
  assert.equal(savedThermostat.minOffSeconds, 180);
  assert.equal(backup.config.device.name, 'PLC · настроен через хаб');
  assert.ok(backup.controllers.sockets.items.some((item: Fixture) => item.id === socket));
  assert.ok(backup.controllers.tanks.items.some((item: Fixture) => item.id === tank));
  await frame.locator('#config-backup-file').setInputFiles(backupFile);
  await frame.locator('#config-backup-preview').waitFor({ state: 'visible' });
  assert.equal(await frame.locator('#config-backup-profile-warning').isVisible(), false);
  await frame.locator('#config-backup-clear').click();

  await page.setViewportSize({ width: 390, height: 1000 });
  await page.screenshot({
    path: path.join(artifacts, 'hub-plc-settings-mobile.png'),
    fullPage: true,
    animations: 'disabled',
  });
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
  const childFrame = page.frames().find((entry) => entry.url().endsWith(`/plc/${deviceId}/`));
  assert.ok(childFrame);
  assert.equal(
    await childFrame.evaluate(() => document.documentElement.scrollWidth > innerWidth),
    false,
    'Embedded service UI has no horizontal scrolling',
  );
  await page.setViewportSize({ width: 1440, height: 1000 });

  // A hub status refresh must preserve the iframe and unsaved PLC form fields.
  await frame.locator('#device-name').fill('Черновик остаётся в PLC-редакторе');
  const before = childFrame;
  await page.getByRole('button', { name: 'Обновить', exact: true }).click();
  await expect(frame.locator('#device-name')).toHaveValue('Черновик остаётся в PLC-редакторе');
  assert.ok(page.frames().includes(before), 'Polling preserves the same editor frame');
  await frame.locator('#device-name').fill('PLC · настроен через хаб');

  // Delete in dependency order; saved removal releases its ports for other controllers.
  for (const [kind, id] of [
    ['tanks', tank],
    ['security', zone],
    ['thermostats', thermostat],
    ['meteo', oneWire],
    ['meteo', sensor],
    ['lights', light],
    ['sockets', socket],
  ] as const) {
    await open(kind!);
    if (kind === 'tanks') {
      const toggle = row(kind, id!).locator('[data-tank-enabled]');
      if ((await toggle.getAttribute('aria-pressed')) === 'true') {
        const pending = response('/controllers/tanks/enabled');
        await toggle.click();
        await checkControllerWrite(await pending);
      }
    }
    if (kind === 'security') {
      // Earlier scene checks can leave asynchronous whole-house security work.
      // Wait only for in-flight work, not for matching the whole-house intent:
      // configuring an already-online module never implicitly arms it. A legitimate
      // unknown/local-override status must still permit this explicit disarm.
      await expect
        .poll(
          async () => {
            const reply = await context.request.get(`${base}/api/v1/overview`);
            assert.equal(reply.status(), 200, await reply.text());
            const snapshot = await reply.json();
            const house = snapshot.houseSecurity;
            const guard = house?.devices.find((entry: Fixture) => entry.deviceId === deviceId);
            const device = snapshot.devices.find((entry: Fixture) => entry.id === deviceId);
            return {
              sceneIdle: !snapshot.scenes.activeRun,
              houseIdle: house?.busy === false,
              guardOnline: guard?.online === true,
              configured: guard?.configured === true && guard?.enabled === true,
              moduleFresh: device?.controllers.security?.fresh === true,
              commandSettled: Boolean(guard && guard.status !== 'pending'),
            };
          },
          {
            message: 'Security work is idle and PLC data is fresh before local disarming',
            timeout: 10000,
          },
        )
        .toEqual({
          sceneIdle: true,
          houseIdle: true,
          guardOnline: true,
          configured: true,
          moduleFresh: true,
          commandSettled: true,
        });
      // Explicitly disarm through the common coordinator before removing its zones.
      const disarm = await context.request.post(`${base}/api/v1/devices/${deviceId}/commands`, {
        data: { controller: 'security', itemId: 'alarm', value: false },
      });
      assert.equal(disarm.status(), 200, await disarm.text());
      assert.equal((await disarm.json()).status, 'applied');
      await expect.poll(async () => (await read('/controllers/security')).armed).toBe(false);
    }
    await row(kind!, id!)
      .locator(`[data-${prefix(kind!)}-remove]`)
      .click();
    await save(kind!);
    assert.equal(
      (await read(`/controllers/${kind}`)).items.some((item: Fixture) => item.id === id),
      false,
    );
  }
  await frame.locator('#tab-users').click();
  await frame.locator('#user-username').fill('hub-owner');
  await frame.locator('#user-current-password').fill('');
  const userSaved = response('/user');
  await frame.locator('#user-form button[type="submit"]').click();
  assert.equal((await userSaved).status(), 200);
  await frame.locator('#app-view').waitFor({ state: 'visible' });
  await expect.poll(async () => (await read('/config')).user.username).toBe('hub-owner');
  await expect(frame.locator('#login-form')).not.toBeVisible();
  await page.locator('[data-plc-settings-back]').click();
  console.log(
    'FCPLCn hub PLC settings checks passed: complete embedded service UI, controller CRUD/port ownership, OneWire/iButton scans, RS-485 serial settings, remote button bindings, thermostat parameters, security, system/profile, private backup, account change, preserved drafts and mobile layout.',
  );
}

module.exports = { checkManagement };
