/** @file Verify RS-485 client bindings, server channel cards and thermostat sources. */
'use strict';
import type { Browser, Page } from 'playwright-core';
import type { SimRecord as Fixture } from '../../simulator/model.ts';

const assert: typeof import('node:assert/strict') = require('node:assert/strict');
const fs: typeof import('node:fs') = require('node:fs');
const os: typeof import('node:os') = require('node:os');
const path: typeof import('node:path') = require('node:path');
const {
  setTimeout: delay,
}: typeof import('node:timers/promises') = require('node:timers/promises');
const { eepromBoardId, kinconyBoardId } = require('../../simulator/board_profiles_mock.cts');

const controllerKinds = [
  'sockets',
  'lights',
  'thermostats',
  'security',
  'tanks',
  'irrigation',
  'buttons',
  'leaks',
];

/** Verify selection and live register values from every configured controller type. */
async function checkControllerReadings({
  browser,
  createMock,
}: {
  browser: Browser;
  createMock: import('../../simulator/service.cts').CreateMock;
}) {
  const mock = createMock({ interactive: true });
  const context = await browser.newContext();
  const page = await context.newPage();
  const errors: (string | Error)[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await new Promise<void>((resolve) => mock.server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(mock.server.address() as import('node:net').AddressInfo).port}`;
  const api = base + '/api/v1';
  const modules = mock.controllers.modules;

  /** @brief Bind the requested sensor or controller settings for this virtual device. */
  async function configure(kind: string, items: Fixture[], other = {}) {
    const result = await modules[kind].save({
      baseRevision: modules[kind].snapshot().revision,
      enabled: true,
      items,
      ...other,
    });
    assert.equal(result.status, 200, `${kind}: ${JSON.stringify(result.data)}`);
  }

  try {
    await configure('sockets', [{ id: 'relay', name: 'Розетка', relayId: 'rly-0/1', inputId: '' }]);
    assert.equal((await mock.sockets.state({ id: 'relay', value: true })).status, 200);
    await configure('lights', [
      { id: 'lamp', name: 'Светильник', relayId: 'rly-0/2', inputId: '' },
    ]);
    await configure('meteo', [
      {
        id: 'air',
        name: 'Датчик воздуха',
        portId: mock.meteo.snapshot().ports.sensors[0],
        sensorType: 'dht22',
        address: '',
      },
    ]);
    await configure('thermostats', [
      {
        id: 'heat',
        name: 'Отопление',
        relayId: 'rly-0/3',
        inputId: '',
        meteoId: 'air',
        mode: 'heating',
        setpointC: 21.5,
        hysteresisC: 1,
      },
    ]);
    await configure(
      'security',
      [{ id: 'door', name: 'Дверь', inputId: 'in-0/1', sensorType: 'reed', entryDelay: false }],
      { sirenRelayId: '', readerPortId: '', entryDelaySeconds: 15, exitDelaySeconds: 30, keys: [] },
    );
    await configure('tanks', [
      {
        id: 'tank',
        name: 'Бак',
        pumpRelayId: '',
        valveRelayId: '',
        levelInputs: ['in-0/2', 'in-0/3'],
        fillLevel: 2,
      },
    ]);
    await configure('irrigation', [
      {
        id: 'garden',
        name: 'Полив',
        relayId: 'rly-0/4',
        tankId: '',
        days: [1, 3, 7],
        startTime: '07:25',
        durationMinutes: 45,
      },
    ]);
    await configure('buttons', [
      {
        id: 'switch',
        name: 'Кнопка',
        inputId: 'in-0/4',
        targetDeviceId: '',
        targetKind: 'lights',
        targetItemId: 'lamp',
      },
    ]);
    await configure('leaks', [
      {
        id: 'bathroom',
        name: 'Ванная',
        relayId: 'rly-0/5',
        sensors: [{ id: 'floor', name: 'Пол', inputId: 'in-0/5', contact: 'no' }],
      },
    ]);

    await page.goto(base);
    await page.locator('#login-form button').click();
    await page.locator('#network-open-rs485').click();
    await page.locator('#rs485-mode').selectOption('server');

    const catalogue = mock.meteo.snapshot().rs485Objects;
    assert.deepEqual(Object.keys(catalogue).sort(), [...controllerKinds].sort());
    assert.deepEqual(catalogue.tanks, [{ id: 'tank', name: 'Бак', levelCount: 2 }]);
    assert.deepEqual(catalogue.leaks, [
      { id: 'bathroom', name: 'Ванная' },
      { id: 'bathroom/floor', name: 'Ванная · Пол' },
    ]);
    assert.equal(mock.meteo.snapshot().ports.rs485ControllerSources, true);
    assert.equal('rs485Objects' in mock.controllers.snapshot().meteo, false);

    const add = page.locator('#rs485-add-channel');
    const rows = page.locator('#rs485-channels article[data-rs485-channel]');
    const selections: [string, string, string, number][] = [
      ['sockets', 'relay', 'actual', 1],
      ['lights', 'lamp', 'state', 0],
      ['thermostats', 'heat', 'setpointC', 215],
      ['thermostats', 'heat', 'holdRemainingMinutes', 0],
      ['security', '', 'phase', 0],
      ['security', 'door', 'entryDelay', 0],
      ['tanks', 'tank', 'fillLevel', 2],
      ['irrigation', 'garden', 'daysMask', 69],
      ['irrigation', 'garden', 'startMinute', 445],
      ['buttons', 'switch', 'pressed', 0],
      ['leaks', 'bathroom', 'valveOpen', 0],
      ['leaks', 'bathroom/floor', 'wet', 0],
    ];
    for (const [index, [source, itemId, metric]] of selections.entries()) {
      await add.click();
      assert.equal(await rows.count(), index + 1, errors.join('\n'));
      const row = rows.last();
      await row.getByLabel('Контроллер').selectOption(source);
      await row.getByLabel('Объект').selectOption(itemId);
      if (source === 'tanks')
        assert.equal(
          await row.getByLabel('Показание').locator('option[value="level3Wet"]').count(),
          0,
        );
      await row.getByLabel('Показание').selectOption(metric);
    }
    const saved = page.waitForResponse(
      (response) =>
        response.url() === api + '/controllers/meteo' && response.request().method() === 'POST',
    );
    await page.locator('#rs485-save').click();
    const reply = await saved;
    assert.equal(reply.status(), 200, await reply.text());
    const expectedChannels = selections.map(([source, itemId, metric], index) => ({
      channel: index + 1,
      source,
      itemId,
      metric,
    }));
    assert.deepEqual((await reply.json()).rs485Server.channels, expectedChannels);
    const read = () => {
      const driveRelay = mock.hardware.driveRelay;
      try {
        mock.hardware.driveRelay = () =>
          assert.fail('A Modbus register read must not drive relays');
        return mock.controllers.modbusServerRegisters({
          address: 1,
          register: 0,
          count: selections.length,
        });
      } finally {
        mock.hardware.driveRelay = driveRelay;
      }
    };
    assert.deepEqual(
      read(),
      selections.map((entry) => entry[3]),
    );
    const backup = await (await context.request.get(api + '/config/backup')).json();
    assert.equal(backup.version, 15);
    assert.deepEqual(backup.controllers.meteo.rs485Server.channels, expectedChannels);
    assert.equal(mock.controllers.validateRestore(backup.controllers), '');

    await configure('sockets', []);
    assert.deepEqual(mock.meteo.snapshot().rs485Server.channels, expectedChannels);
    assert.equal(read()[0], 0x8000, 'Removed controller objects are no longer readable');
    assert.deepEqual(mock.meteo.snapshot().rs485Objects.sockets, []);
    const restored = await context.request.post(api + '/config/restore', {
      data: { baseRevision: mock.config.revision, document: backup },
    });
    assert.equal(restored.status(), 200, await restored.text());
    for (let attempt = 0; mock.restorePending && attempt < 150; ++attempt) await delay(20);
    assert.equal(mock.restorePending, false);
    assert.deepEqual(mock.meteo.snapshot().rs485Server.channels, expectedChannels);
    assert.deepEqual(
      read(),
      selections.map((entry) => entry[3]),
    );
    assert.deepEqual(errors, []);
  } finally {
    await context.close();
    mock.server.closeAllConnections();
    await new Promise((resolve) => mock.server.close(resolve));
  }
}

/** @brief Exercise the predefined register mapping between simulated PLCs. */
async function checkFcplcnPreset({
  browser,
  createMock,
}: {
  browser: Browser;
  createMock: import('../../simulator/service.cts').CreateMock;
}) {
  const mock = createMock({ boardId: kinconyBoardId, interactive: true });
  const context = await browser.newContext();
  const page = await context.newPage();
  await new Promise<void>((resolve) => mock.server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(mock.server.address() as import('node:net').AddressInfo).port}`;
  const meteo = base + '/api/v1/controllers/meteo';
  const card = page.locator('#meteo-items [data-meteo-id]').first();

  /** @brief Submit the edited modbus settings for validation and persistence. */
  async function save(button: string) {
    const waiting = page.waitForResponse(
      (response) => response.url() === meteo && response.request().method() === 'POST',
    );
    await page.locator(button).click();
    const result = await waiting;
    assert.equal(result.status(), 200, await result.text());
    return result.request().postDataJSON().items[0]?.modbus;
  }

  try {
    await page.goto(base);
    await page.locator('#login-form button').click();
    await page.locator('#app-view').waitFor();
    await page.locator('#tab-controllers').click();
    await save('#meteo-tile-enabled');
    await page.locator('#meteo-open').click();
    await page.locator('#meteo-add').click();
    await card.locator('[data-meteo-field="name"]').fill('Гараж');
    await card.locator('[data-meteo-field="source"]').selectOption('rs485');
    const type = card.locator('[data-meteo-modbus-sensor-model]');
    await type.selectOption({ label: 'FCPLCn SERVER' });
    await card.getByLabel('Адрес ПЛК на шине').fill('7');
    const temperature = card.getByLabel('Канал температуры');
    const humidity = card.getByLabel('Канал влажности');
    await temperature.selectOption('1');
    await humidity.selectOption('2');
    assert.equal(await temperature.locator('option[value="32"]').count(), 1);
    assert.equal(await card.locator('[data-meteo-modbus-mapping]').isVisible(), false);
    assert.equal(await card.locator('[data-meteo-modbus-field="channel"]').isVisible(), false);
    const saved = await save('#meteo-save');
    assert.deepEqual(saved, {
      address: 7,
      channel: 1,
      function: 4,
      temperatureRegister: 0,
      temperatureScale: 0.1,
      humidityRegister: 1,
      humidityScale: 0.1,
      sensorModel: 'fcplcn',
    });
    await card.locator('[data-meteo-temperature]').getByText('21.7 °C').waitFor();
    await card.locator('[data-meteo-humidity]').getByText('40.6 %').waitFor();

    const backup = await (await context.request.get(base + '/api/v1/config/backup')).json();
    assert.equal(backup.version, 15);
    assert.equal(backup.controllers.meteo.rs485Server, undefined);
    assert.deepEqual(backup.controllers.meteo.items[0].modbus, saved);
    assert.equal(mock.controllers.validateRestore(backup.controllers), '');
    const invalid = await context.request.post(meteo, {
      data: {
        baseRevision: mock.meteo.snapshot().revision,
        enabled: true,
        items: backup.controllers.meteo.items.map((item: Fixture) => ({
          ...item,
          modbus: { ...item.modbus, temperatureScale: 0.001 },
        })),
      },
    });
    assert.equal(invalid.status(), 400);

    // The virtual server emits 0x8000 at register 4 to signal an unavailable reading.
    await humidity.selectOption('5');
    assert.equal((await save('#meteo-save')).humidityRegister, 4);
    await card.locator('[data-meteo-temperature]').getByText('21.7 °C').waitFor();
    await card.locator('[data-meteo-humidity]').getByText('Нет данных').waitFor();
    await temperature.selectOption('5');
    await humidity.selectOption('');
    const unavailable = await save('#meteo-save');
    assert.equal(unavailable.temperatureRegister, 4);
    assert.equal(unavailable.humidityRegister, null);
    await card.getByText('Регистр температуры Modbus недоступен').waitFor();
    assert.equal(mock.meteo.snapshot().items[0].available, false);
    assert.equal(mock.meteo.snapshot().items[0].temperatureC, null);
    assert.equal(await card.locator('.meteo-humidity').isVisible(), false);
    console.log(
      'FCPLCn SERVER preset passed: channel selectors, readings, unavailable values and v15 backup.',
    );
  } finally {
    await context.close();
    mock.server.closeAllConnections();
    await new Promise((resolve) => mock.server.close(resolve));
  }
}

/** @brief Verify the supported remote control actions across the virtual RS-485 bus. */
async function checkControlChannels({
  browser,
  createMock,
}: {
  browser: Browser;
  createMock: import('../../simulator/service.cts').CreateMock;
}) {
  const receiver = createMock({ interactive: true, boardId: kinconyBoardId });
  let connected = true;
  const client = createMock({
    interactive: true,
    exchangeRs485Coil: (request) =>
      connected
        ? receiver.controllers.modbusCoil(request)
        : { status: 503, data: { error: 'Устройство Modbus не ответило' } },
  });
  const devices = [receiver, client];
  const contexts = await Promise.all(devices.map(() => browser.newContext()));
  await Promise.all(
    devices.map(
      (mock) => new Promise<void>((resolve) => mock.server.listen(0, '127.0.0.1', resolve)),
    ),
  );
  const urls = devices.map(
    (mock) => `http://127.0.0.1:${(mock.server.address() as import('node:net').AddressInfo).port}`,
  );
  const [serverPage, clientPage] = await Promise.all(contexts.map((context) => context.newPage()));
  const [serverUrl, clientUrl] = urls;
  const targets = [
    { controller: 'lights', itemId: 'entry-light', action: 'toggle', value: true },
    { controller: 'sockets', itemId: 'socket', action: 'on', value: true },
    { controller: 'thermostats', itemId: 'heat', action: 'off', value: false },
    { controller: 'tanks', itemId: 'cistern', action: 'on', value: true },
    { controller: 'irrigation', itemId: 'garden', action: 'toggle', value: true },
  ];
  const api = (url: string, route: string) => url + '/api/v1' + route;
  const controls = targets.map(({ controller, itemId }, index) => ({
    channel: index + 1,
    controller,
    itemId,
  }));
  /** @brief Bind the requested sensor or controller settings for this virtual device. */
  async function configure(kind: string, items: Fixture[]) {
    const module = receiver.controllers.modules[kind];
    const result = await module.save({
      baseRevision: module.snapshot().revision,
      enabled: true,
      items,
    });
    assert.equal(result.status, 200, `${kind}: ${JSON.stringify(result.data)}`);
  }
  /** @brief Submit the edited modbus settings for validation and persistence. */
  async function save(page: Page, selector: string, url: string) {
    const pending = page.waitForResponse(
      (response) => response.url() === url && response.request().method() === 'POST',
    );
    await page.locator(selector).click();
    const response = await pending;
    assert.equal(response.status(), 200, await response.text());
    return response.json();
  }
  /** @brief Read the latest published value of a configured controller channel. */
  function observed({ controller, itemId }: Fixture) {
    const item = receiver.controllers.modules[controller]
      .snapshot()
      .items.find(({ id }: Fixture) => id === itemId);
    return ['lights', 'sockets'].includes(controller) ? item.actual : item.enabled;
  }
  /** @brief Generate a button contact on the selected simulated channel. */
  async function press(index: number) {
    const id = `in-0/${index + 1}`;
    assert.equal(client.controllers.simulateInput({ id, pressed: true }).status, 200);
    await delay(110);
    assert.equal(client.controllers.simulateInput({ id, pressed: false }).status, 200);
  }
  try {
    await configure('lights', [
      { id: 'entry-light', name: 'Фонарь', relayId: 'rly-0/1', inputId: '' },
    ]);
    await configure('sockets', [
      { id: 'socket', name: 'Розетка', relayId: 'rly-0/2', inputId: '' },
    ]);
    await configure('meteo', [
      {
        id: 'air',
        name: 'Воздух',
        portId: receiver.meteo.snapshot().ports.sensors[0],
        sensorType: 'dht22',
        address: '',
      },
    ]);
    await configure('thermostats', [
      {
        id: 'heat',
        name: 'Нагрев',
        relayId: 'rly-0/3',
        inputId: '',
        meteoId: 'air',
        mode: 'heating',
        setpointC: 21,
        hysteresisC: 1,
      },
    ]);
    assert.equal((await receiver.thermostats.enabled({ id: 'heat', value: true })).status, 200);
    await configure('tanks', [
      {
        id: 'cistern',
        name: 'Бак',
        pumpRelayId: '',
        valveRelayId: '',
        levelInputs: ['in-0/1', 'in-0/2'],
        fillLevel: 2,
      },
    ]);
    await configure('irrigation', [
      {
        id: 'garden',
        name: 'Полив',
        relayId: 'rly-0/4',
        tankId: '',
        days: [1, 3],
        startTime: '07:25',
        durationMinutes: 45,
      },
    ]);
    for (const [page, url] of [
      [serverPage, serverUrl],
      [clientPage, clientUrl],
    ] as const) {
      await page.goto(url);
      await page.locator('#login-form button').click();
      await page.locator('#app-view').waitFor({ state: 'visible' });
    }

    await serverPage.locator('#network-open-rs485').click();
    await serverPage.locator('#rs485-mode').selectOption('server');
    await serverPage.locator('#rs485-address').fill('7');
    for (const { controller, itemId } of controls) {
      await serverPage.locator('#rs485-add-control').click();
      const card = serverPage.locator('[data-rs485-control]').last();
      await card.locator('[data-rs485-control-controller]').selectOption(controller);
      await card.locator('[data-rs485-control-item]').selectOption(itemId);
    }
    const server = await save(serverPage, '#rs485-save', api(serverUrl, '/controllers/meteo'));
    assert.deepEqual(server.rs485Server.controls, controls);
    assert.deepEqual(server.rs485Server.channels, []);

    await clientPage.locator('#tab-controllers').click();
    await save(clientPage, '#buttons-tile-enabled', api(clientUrl, '/controllers/buttons'));
    await clientPage.locator('#buttons-open').click();
    for (const [index, { action }] of targets.entries()) {
      await clientPage.locator('#buttons-add').click();
      const button = clientPage.locator('article[data-button-id]').last();
      const field = (name: string) => button.locator(`[data-button-field="${name}"]`);
      await field('name').fill(`Кнопка ${index + 1}`);
      await field('inputId').selectOption(`in-0/${index + 1}`);
      await field('targetKind').selectOption('rs485');
      await field('rs485Address').fill('7');
      await field('rs485Channel').fill(String(index + 1));
      await field('rs485Action').selectOption(action);
    }
    const buttons = await save(clientPage, '#buttons-save', api(clientUrl, '/controllers/buttons'));
    assert.deepEqual(
      buttons.items.map(({ rs485 }: Fixture) => rs485),
      targets.map(({ action }, index) => ({ address: 7, channel: index + 1, action })),
    );
    for (const [index, target] of targets.entries()) {
      await press(index);
      assert.equal(observed(target), target.value, target.controller);
    }
    connected = false;
    await press(0);
    connected = true;
    await delay(450);
    assert.equal(observed(targets[0]), true, 'An offline press is not replayed');
    await press(0);
    assert.equal(observed(targets[0]), false, 'A new press toggles the freshly read state');

    for (const [index, url] of urls.entries()) {
      const response = await contexts[index].request.get(api(url, '/config/backup'));
      assert.equal(response.status(), 200);
      const document = await response.json();
      assert.equal(document.version, 16);
      if (index === 0) assert.deepEqual(document.controllers.meteo.rs485Server.controls, controls);
      else assert.equal(document.controllers.buttons.items.length, targets.length);
      const page = [serverPage, clientPage][index];
      await page.locator('#tab-system').click();
      await page.locator('#config-backup-file').setInputFiles({
        name: 'rs485-control-backup.json',
        mimeType: 'application/json',
        buffer: Buffer.from(JSON.stringify(document)),
      });
      await page.locator('#config-backup-preview').waitFor({ state: 'visible' });
    }
    console.log(
      'FCPLCn RS-485 controls passed: five target types, all actions, direct virtual bus, no replay, and v16 backup.',
    );
  } finally {
    await Promise.all(contexts.map((context) => context.close()));
    await Promise.all(
      devices.map((mock) => {
        mock.server.closeAllConnections();
        return new Promise((resolve) => mock.server.close(resolve));
      }),
    );
  }
}

/** @brief Exercise serial modes, sensor channels and diagnostics against simulated devices. */
async function checkModbus({
  browser,
  createMock,
  artifacts,
}: {
  browser: Browser;
  createMock: import('../../simulator/service.cts').CreateMock;
  artifacts: string;
}) {
  await checkControlChannels({ browser, createMock });
  await checkControllerReadings({ browser, createMock });
  await checkFcplcnPreset({ browser, createMock });
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'fcplcn-modbus-ui-'));
  const statePath = path.join(temporary, 'controllers.json');
  const mock = createMock({ interactive: true, statePath });
  const context = await browser.newContext({ viewport: { width: 1280, height: 1000 } });
  const page = await context.newPage();
  const errors: (string | Error)[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await new Promise<void>((resolve) => mock.server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(mock.server.address() as import('node:net').AddressInfo).port}`;
  const meteo = '/api/v1/controllers/meteo';
  const post = (route: string, data?: unknown) => context.request.post(base + route, { data });
  const role = page.locator('#rs485-mode');
  const channels = page.locator('#rs485-channels-section');
  const addServerChannel = channels.locator('#rs485-add-channel');
  const mappings = channels.locator('#rs485-channels article[data-rs485-channel]');
  const cpuChannel = { channel: 1, source: 'cpu', metric: 'temperature' };
  const diagnosticsMode = page.locator('#rs485-diagnostics-mode');
  const probeForm = page.locator('#rs485-probe-form');
  const probeResult = page.locator('#rs485-probe-result');
  const probeRoute = '/api/v1/network/rs485/probe';
  const addressStats = (address: number) =>
    page
      .locator('#rs485-diagnostics-addresses tbody tr')
      .filter({ has: page.getByRole('rowheader', { name: String(address), exact: true }) });

  /** @brief Submit the edited modbus settings for validation and persistence. */
  async function save(selector: string, route: string) {
    const waiting = page.waitForResponse(
      (response) => response.url() === base + route && response.request().method() === 'POST',
    );
    await page.locator(selector).click();
    const result = await waiting;
    assert.equal(result.status(), 200, await result.text());
    return result.request().postDataJSON();
  }

  /** @brief Add a Modbus sensor with an optional humidity register. */
  async function addChannel(
    name: string,
    channel: number,
    register: number,
    humidity: number | null = null,
  ) {
    const card = page.locator('#meteo-items [data-meteo-id]').last();
    const existing = (await card.count()) ? await card.getAttribute('data-meteo-id') : null;
    await page.locator('#meteo-add').click();
    await page.waitForFunction((id) => {
      const items = document.querySelectorAll<HTMLElement>('#meteo-items [data-meteo-id]');
      return items.length > 0 && items[items.length - 1].dataset.meteoId !== id;
    }, existing);
    await card.locator('[data-meteo-field="name"]').fill(name);
    await card.locator('[data-meteo-field="source"]').selectOption('rs485');
    const field = (name: string) => card.locator(`[data-meteo-modbus-field="${name}"]`);
    await field('address').fill('7');
    await field('channel').fill(String(channel));
    await card.locator('[data-meteo-modbus-mapping] summary').click();
    await field('temperatureRegister').fill(String(register));
    if (humidity !== null) await field('humidityRegister').fill(String(humidity));
    return card.getAttribute('data-meteo-id');
  }

  /** @brief Bind a thermostat to the selected source and valve output. */
  async function addThermostat(name: string, sourceId: string, relay: string) {
    await page.locator('#thermostats-add').click();
    const card = page.locator('#thermostats-items [data-thermostat-id]').last();
    const field = (name: string) => card.locator(`[data-thermostat-field="${name}"]`);
    await field('name').fill(name);
    await field('meteoId').selectOption(sourceId);
    await field('relayId').selectOption(relay);
  }

  try {
    await page.goto(base);
    await page.locator('#login-form button').click();
    await page.locator('#app-view').waitFor({ state: 'visible' });

    const empty = mock.meteo.snapshot();
    assert.deepEqual(empty.items, []);
    assert.equal(empty.ports.rs485CpuTemperature, true);
    await page.locator('#network-open-rs485').click();
    await diagnosticsMode.getByText('Активный режим CLIENT', { exact: true }).waitFor();
    await probeForm.getByLabel('Адрес модуля').fill('7');
    await probeForm.getByLabel('Регистр (с нуля)').fill('0');
    await page.locator('#rs485-probe-submit').click();
    await probeResult.getByText('Адрес 7, регистр 0: 217 · 0x00D9', { exact: true }).waitFor();
    assert.deepEqual((await addressStats(7).locator('td').allTextContents()).slice(1), [
      '1',
      '0',
      '0',
      '0',
      '0',
    ]);
    assert.equal(
      (await post(probeRoute, { address: 7, function: 6, register: 0 })).status(),
      400,
      'Diagnostics only permits read functions',
    );
    await probeForm.getByLabel('Адрес модуля').fill('247');
    await page.locator('#rs485-probe-submit').click();
    await probeResult.getByText('Устройство Modbus не ответило', { exact: true }).waitFor();
    assert.deepEqual((await addressStats(247).locator('td').allTextContents()).slice(1), [
      '0',
      '1',
      '0',
      '0',
      '0',
    ]);
    await role.selectOption('server');
    assert.equal(await diagnosticsMode.textContent(), 'Активный режим CLIENT');
    await channels.waitFor({ state: 'visible' });
    assert.equal(await addServerChannel.isEnabled(), true);
    await addServerChannel.click();
    const draft = mappings.first();
    await draft.locator('.controller-visual svg').waitFor({ state: 'visible' });
    const unassigned = draft.getByLabel('Датчик', { exact: true });
    assert.equal(await unassigned.inputValue(), '');
    assert.notEqual(await unassigned.getAttribute('required'), null);
    await page.locator('#rs485-save').click();
    await page
      .locator('#action-toast')
      .getByText('Выберите датчик для каждого добавленного канала.', { exact: false })
      .waitFor();
    await draft.getByRole('button', { name: 'Удалить канал' }).click();
    assert.equal(await mappings.count(), 0);
    assert.equal(mock.meteo.snapshot().revision, empty.revision);
    assert.deepEqual(mock.meteo.snapshot().rs485Server, empty.rs485Server);
    page.once('dialog', (dialog) => dialog.accept());
    await page.locator('#reload-config').click();
    await page
      .locator('#action-toast')
      .getByText('Сохранённые параметры RS-485 загружены.')
      .waitFor();
    assert.equal(await role.inputValue(), 'client');
    assert.equal(await channels.isVisible(), false);

    await role.selectOption('server');
    await addServerChannel.click();
    assert.deepEqual(
      await draft
        .getByLabel('Контроллер')
        .locator('option')
        .evaluateAll((options) =>
          options.map((option) => (option as HTMLOptionElement).value).sort(),
        ),
      ['meteo', 'cpu', ...controllerKinds].sort(),
    );
    await draft.getByLabel('Контроллер').selectOption('cpu');
    assert.deepEqual(await draft.getByLabel('Датчик').locator('option').allTextContents(), [
      'Встроенный датчик',
    ]);
    assert.deepEqual(await draft.getByLabel('Показание').locator('option').allTextContents(), [
      'Температура',
    ]);
    const cpuServer = await save('#rs485-save', meteo);
    assert.equal(cpuServer.enabled, false, 'The CPU register works with Meteo disabled');
    assert.deepEqual(cpuServer.rs485Server.channels, [cpuChannel]);
    mock.setChipTemperature(-12.4);
    const status = await (await context.request.get(base + '/api/v1/status')).json();
    const [word] = mock.controllers.modbusServerRegisters({ address: 1, register: 0, count: 1 });
    const temperature = (word - 0x10000) / 10;
    assert.equal(temperature, -12.4);
    assert.equal(status.system.chipTemperatureC, temperature);
    await diagnosticsMode.getByText('Активный режим SERVER', { exact: true }).waitFor();
    const channelValues = page.locator('#rs485-diagnostics-channels tbody');
    await channelValues.getByText(`${word} · 0x${word.toString(16).toUpperCase()}`).waitFor();
    assert.equal(await probeForm.isVisible(), false);
    assert.equal(await page.locator('#rs485-diagnostics-addresses').isVisible(), false);
    assert.equal((await post(probeRoute, { address: 7, function: 4, register: 0 })).status(), 409);
    mock.setChipTemperature(null);
    assert.deepEqual(
      mock.controllers.modbusServerRegisters({ address: 1, register: 0, count: 1 }),
      [0x8000],
    );
    await channelValues.getByText('Нет данных (0x8000)', { exact: true }).waitFor();
    mock.setChipTemperature();
    const cpuRevision = mock.meteo.snapshot().revision;
    const coldCpuSettings = {
      baseRevision: cpuRevision,
      enabled: false,
      items: [],
      rs485Server: cpuServer.rs485Server,
    };
    for (const invalid of [
      { ...cpuChannel, metric: 'humidity' },
      { ...cpuChannel, meteoId: 'foreign-measurement' },
    ]) {
      const response = await post(meteo, {
        ...coldCpuSettings,
        rs485Server: { ...cpuServer.rs485Server, channels: [invalid] },
      });
      assert.equal(response.status(), 400);
      assert.equal(mock.meteo.snapshot().revision, cpuRevision);
    }
    await page.locator('#rs485-address').fill('19');
    await addServerChannel.click();
    assert.equal(await mappings.nth(1).getByLabel('Датчик', { exact: true }).inputValue(), '');
    await role.selectOption('client');
    const clientWithDraft = await save('#rs485-save', meteo);
    const savedClient = { ...cpuServer.rs485Server, enabled: false };
    assert.deepEqual(clientWithDraft.rs485Server, savedClient);
    assert.deepEqual(mock.meteo.snapshot().rs485Server, savedClient);
    await diagnosticsMode.getByText('Активный режим CLIENT', { exact: true }).waitFor();
    await role.selectOption('server');
    assert.equal(await mappings.count(), 1);
    assert.equal(await page.locator('#rs485-address').inputValue(), '1');
    await draft.getByRole('button', { name: 'Удалить канал' }).click();
    await role.selectOption('client');
    await save('#rs485-save', meteo);
    assert.deepEqual(mock.meteo.snapshot().rs485Server, empty.rs485Server);
    await diagnosticsMode.getByText('Активный режим CLIENT', { exact: true }).waitFor();
    assert.equal(await probeForm.isVisible(), true);
    assert.equal(await channelValues.isVisible(), false);
    await page.locator('#panel-rs485 [data-network-back]').click();

    await page.locator('#tab-controllers').click();
    await save('#meteo-tile-enabled', meteo);
    await page.locator('#meteo-open').click();
    const first = await addChannel('Теплица', 1, 0, 1);
    const second = await addChannel('Подача', 2, 2);
    const saved = await save('#meteo-save', meteo);
    assert.deepEqual(
      saved.items.map(({ modbus }: Fixture) => [modbus.address, modbus.channel]),
      [
        [7, 1],
        [7, 2],
      ],
    );
    assert.ok(
      saved.items.every(
        ({ portId, sensorType }: Fixture) => portId === 'rs485' && sensorType === 'modbus_rtu',
      ),
    );

    await page.waitForFunction(
      (ids) =>
        ids.every((id) => {
          const node = document.querySelector<HTMLElement>(
            `[data-meteo-id="${id}"] [data-meteo-visual]`,
          );
          return node?.dataset.state === 'on';
        }),
      [first, second],
    );
    const items = mock.meteo.snapshot().items;
    assert.ok(Math.abs(items[0].temperatureC - 21.7) < 0.00001);
    assert.ok(Math.abs(items[1].temperatureC - 22.9) < 0.00001);
    assert.ok(Math.abs(items[0].humidityPct - 40.6) < 0.00001);
    assert.equal(items[1].humidityPct, null);
    assert.ok(
      items.every(({ ageMs, sampledAtUptimeMs }: Fixture) => ageMs >= 0 && sampledAtUptimeMs >= 0),
    );
    mock.setMeteoFault('rs485', 'Устройство Modbus не ответило');
    assert.ok(
      mock.meteo
        .snapshot()
        .items.every(({ available, temperatureC }: Fixture) => !available && temperatureC === null),
    );
    mock.setMeteoFault('rs485', '');

    await page.locator('#meteo-back').click();
    await save('#thermostats-tile-enabled', '/api/v1/controllers/thermostats');
    await page.locator('#thermostats-open').click();
    await addThermostat('Нагрев теплицы', first!, 'rly-0/1');
    await addThermostat('Нагрев подачи', second!, 'rly-0/2');
    await save('#thermostats-save', '/api/v1/controllers/thermostats');
    const thermostats = mock.thermostats.exportSettings().items;
    assert.deepEqual(
      thermostats.map(({ meteoId }: Fixture) => meteoId),
      [first, second],
    );
    for (const { id } of thermostats)
      assert.equal(
        (await post('/api/v1/controllers/thermostats/enabled', { id, value: true })).status(),
        200,
      );
    await page.waitForFunction(async () => {
      const response = await fetch('/api/v1/controllers/thermostats');
      if (!response.ok) return false;
      const { items } = await response.json();
      return (
        items.length === 2 &&
        items.every(
          ({ sensorAvailable, temperatureC }: Fixture, index: number) =>
            sensorAvailable && Math.abs(temperatureC - [21.7, 22.9][index]) < 0.00001,
        )
      );
    });

    await page.locator('#tab-network').click();
    await page.locator('#network-open-rs485').click();
    assert.equal(await page.locator('#rs485-baud-rate').inputValue(), '9600');
    const baud = page.locator('#rs485-baud-rate');
    if ((await baud.evaluate((node) => node.tagName)) === 'SELECT')
      await baud.selectOption('19200');
    else await baud.fill('19200');
    await page.locator('#rs485-parity').selectOption('none');
    await page.locator('#rs485-stop-bits').selectOption('2');
    const serial = await save('#rs485-save', meteo);
    assert.deepEqual(serial.rs485, { baudRate: 19200, parity: 'none', stopBits: 2 });
    assert.deepEqual(mock.meteo.exportSettings(), {
      enabled: true,
      items: saved.items,
      rs485: serial.rs485,
    });

    const snapshot = mock.meteo.snapshot();
    const duplicate = await post(meteo, {
      baseRevision: snapshot.revision,
      enabled: true,
      items: saved.items.map((item: Fixture, index: number) =>
        index === 0 ? item : { ...item, modbus: { ...item.modbus, channel: 1 } },
      ),
    });
    assert.equal(duplicate.status(), 400);
    assert.equal(mock.meteo.snapshot().revision, snapshot.revision);
    const mode = await post(meteo, {
      baseRevision: snapshot.revision,
      enabled: snapshot.enabled,
      items: saved.items,
    });
    assert.equal(mode.status(), 200);
    assert.deepEqual(
      mock.meteo.snapshot().rs485,
      serial.rs485,
      'Omitted UART settings are preserved',
    );

    const backupResponse = await context.request.get(base + '/api/v1/config/backup');
    assert.equal(backupResponse.status(), 200);
    const backup = await backupResponse.json();
    assert.equal(backup.version, 11);
    assert.deepEqual(backup.controllers.meteo, mock.meteo.exportSettings());
    assert.equal(mock.controllers.validateRestore(backup.controllers), '');

    const reopened = createMock({ statePath });
    const legacy = createMock({ boardId: eepromBoardId });
    try {
      assert.deepEqual(reopened.meteo.exportSettings(), mock.meteo.exportSettings());
      assert.deepEqual(reopened.thermostats.exportSettings(), mock.thermostats.exportSettings());
      assert.equal(legacy.meteo.snapshot().ports.rs485, false);
      const rejected = await legacy.meteo.save({
        baseRevision: 1,
        enabled: true,
        items: saved.items,
      });
      assert.equal(rejected.status, 400);
    } finally {
      reopened.controllers.close();
      legacy.controllers.close();
    }

    if (artifacts) {
      fs.mkdirSync(artifacts, { recursive: true });
      await page.screenshot({ path: path.join(artifacts, 'rs485-settings.png'), fullPage: true });
    }

    await page.locator('#tab-controllers').click();
    if (await page.locator('#thermostats-back').isVisible())
      await page.locator('#thermostats-back').click();
    await page.locator('#meteo-open').click();
    const ntc = page.locator(`#meteo-items [data-meteo-id="${second}"]`);
    await ntc.locator('[data-meteo-status]').getByText('Данные получены').waitFor();
    const ntcHumidity = ntc.locator('[data-meteo-modbus-field="humidityRegister"]');
    if (!(await ntcHumidity.isVisible()))
      await ntc.locator('[data-meteo-modbus-mapping] summary').click();
    await ntcHumidity.fill('3');
    await ntc.locator('[data-meteo-modbus-sensor-model]').selectOption('ntc10k');
    assert.equal(await ntcHumidity.isVisible(), false);
    await page.locator('#meteo-add').click();
    const local = page.locator('#meteo-items [data-meteo-id]').last();
    await local.locator('[data-meteo-field="name"]').fill('Воздух в доме');
    const localId = await local.getAttribute('data-meteo-id');
    const ntcSave = await save('#meteo-save', meteo);
    const savedNtc = ntcSave.items.find(({ id }: Fixture) => id === second).modbus;
    assert.equal(savedNtc.sensorModel, 'ntc10k');
    assert.equal(savedNtc.humidityRegister, null);
    assert.equal(
      mock.meteo.snapshot().items.find(({ id }: Fixture) => id === second).sensorModel,
      'ntc10k',
    );
    const ntcBackup = await (await context.request.get(base + '/api/v1/config/backup')).json();
    assert.equal(ntcBackup.version, 15);
    assert.equal(ntcBackup.controllers.meteo.rs485Server, undefined);
    assert.equal(mock.controllers.validateRestore(ntcBackup.controllers), '');

    await page.locator('#tab-network').click();
    const open = page.locator('#network-open-rs485');
    if (await open.isVisible()) await open.click();
    assert.equal(await role.inputValue(), 'client');
    await role.selectOption('server');
    await page.locator('#rs485-address').fill('19');
    await addServerChannel.click();
    await addServerChannel.click();
    assert.deepEqual(await mappings.first().locator('label').allTextContents(), [
      'Канал',
      'Контроллер',
      'Датчик',
      'Показание',
    ]);
    assert.deepEqual(
      await mappings
        .first()
        .getByLabel('Датчик')
        .locator('option[value]:not([value=""])')
        .allTextContents(),
      ['Воздух в доме'],
    );
    for (const card of await mappings.all()) {
      assert.equal(await card.getByLabel('Датчик').inputValue(), '');
      await card.getByLabel('Датчик').selectOption(localId);
    }
    await mappings.nth(1).getByLabel('Канал', { exact: true }).fill('3');
    await mappings.nth(1).getByLabel('Показание').selectOption('humidity');
    await addServerChannel.click();
    await mappings.nth(2).getByLabel('Канал', { exact: true }).fill('4');
    await mappings.nth(2).getByLabel('Контроллер').selectOption('cpu');
    const mixedCpuChannel = { ...cpuChannel, channel: 4 };
    const server = await save('#rs485-save', meteo);
    assert.deepEqual(server.rs485Server, {
      enabled: true,
      address: 19,
      channels: [
        { channel: 1, meteoId: localId, metric: 'temperature' },
        { channel: 3, meteoId: localId, metric: 'humidity' },
        mixedCpuChannel,
      ],
    });
    const afterSwitch = mock.meteo.snapshot();
    assert.equal(afterSwitch.items.find(({ id }: Fixture) => id === first).available, false);
    assert.equal(afterSwitch.items.find(({ id }: Fixture) => id === localId).available, true);
    assert.deepEqual(
      mock.controllers.modbusServerRegisters({ address: 19, register: 0, count: 3 }),
      [
        Math.round(afterSwitch.items.find(({ id }: Fixture) => id === localId).temperatureC * 10),
        0x8000,
        455,
      ],
    );
    assert.equal(
      mock.controllers.modbusServerRegisters({ address: 1, register: 0, count: 3 }),
      null,
    );

    if (artifacts)
      await page.screenshot({
        path: path.join(artifacts, 'rs485-server-settings.png'),
        fullPage: true,
      });
    await role.selectOption('client');
    const client = await save('#rs485-save', meteo);
    assert.deepEqual(client.rs485Server, { ...server.rs485Server, enabled: false });
    assert.equal(
      mock.controllers.modbusServerRegisters({ address: 19, register: 0, count: 3 }),
      null,
    );
    const serverBackup = await (await context.request.get(base + '/api/v1/config/backup')).json();
    assert.equal(serverBackup.version, 15);
    assert.deepEqual(serverBackup.controllers.meteo.rs485Server, client.rs485Server);
    const reopenedServer = createMock({ statePath });
    try {
      assert.deepEqual(reopenedServer.meteo.snapshot().rs485Server, client.rs485Server);
    } finally {
      reopenedServer.controllers.close();
    }

    await role.selectOption('server');
    assert.equal(await mappings.count(), 3);
    await page.locator('#rs485-address').fill('20');
    const concurrent = await mock.meteo.save({
      baseRevision: mock.meteo.snapshot().revision,
      ...mock.meteo.exportSettings(),
      rs485Server: { ...client.rs485Server, address: 21 },
    });
    assert.equal(concurrent.status, 200);
    await page.locator('#rs485-save').click();
    await page
      .locator('#action-toast')
      .getByText('Настройки RS-485 изменились.', { exact: false })
      .waitFor();
    assert.equal(
      mock.meteo.snapshot().rs485Server.address,
      21,
      'A stale draft cannot overwrite remote settings',
    );
    assert.equal(await page.locator('#rs485-address').inputValue(), '20');
    page.once('dialog', (dialog) => dialog.accept());
    await page.locator('#reload-config').click();
    await page
      .locator('#action-toast')
      .getByText('Сохранённые параметры RS-485 загружены.')
      .waitFor();
    assert.equal(await role.inputValue(), 'client');

    const pruning = await mock.meteo.save({
      baseRevision: mock.meteo.snapshot().revision,
      enabled: true,
      items: ntcSave.items.filter(({ id }: Fixture) => id !== localId),
    });
    assert.equal(pruning.status, 200);
    assert.deepEqual(mock.meteo.snapshot().rs485Server.channels, [mixedCpuChannel]);
    assert.equal(
      (
        await post('/api/v1/config/restore', {
          baseRevision: mock.config.revision,
          document: serverBackup,
        })
      ).status(),
      200,
      'The v15 backup is accepted by the restore API',
    );
    // Let the mock reboot and authenticate again before exercising the earlier backup format.
    for (let attempt = 0; mock.restorePending && attempt < 150; ++attempt) await delay(20);
    assert.equal(mock.restorePending, false);
    assert.deepEqual(mock.meteo.snapshot().rs485Server, client.rs485Server);
    await page.goto(base);
    await page.locator('#login-form button').click();
    await page.locator('#app-view').waitFor({ state: 'visible' });
    assert.equal(
      (
        await post('/api/v1/config/restore', {
          baseRevision: mock.config.revision,
          document: backup,
        })
      ).status(),
      200,
      'The v11 backup is accepted by the restore API',
    );
    assert.deepEqual(errors, []);
    console.log(
      'FCPLCn RS-485 browser check passed: CLIENT bindings, NTC-10K, read-only diagnostics, SERVER register values, controller sources, concurrent edits, persistence, portable backups and board capability.',
    );
  } finally {
    await context.close();
    mock.server.closeAllConnections();
    await new Promise((resolve) => mock.server.close(resolve));
    fs.rmSync(temporary, { recursive: true, force: true });
  }
}

module.exports = { checkModbus };
