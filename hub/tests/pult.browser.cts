/** @file Verify tablet controls against an isolated real demo hub. */
'use strict';
import type { Locator, Page, Route } from 'playwright-core';
import type { SimRecord as Fixture } from '../../firmware/simulator/model.ts';

const assert: typeof import('node:assert/strict') = require('node:assert/strict');
const fs: typeof import('node:fs/promises') = require('node:fs/promises');
const os: typeof import('node:os') = require('node:os');
const path: typeof import('node:path') = require('node:path');
const { pathToFileURL }: typeof import('node:url') = require('node:url');
const { chromium, expect }: typeof import('@playwright/test') = require('@playwright/test');

const amberIcon = 'rgb(242, 204, 132)';
const mint = 'rgb(131, 229, 193)';
const activeBorder = 'rgb(63, 107, 91)';

/** @brief Check the idle tile surface without an active highlight. */
async function expectNeutralTile(card: Locator) {
  await expect(card).toHaveCSS('background-image', 'none');
  await expect(card).toHaveCSS('background-color', 'rgb(25, 30, 36)');
}

/** @brief Check the enabled tile and power control against the active colour tokens. */
async function expectActivePalette(card: Locator, control: Locator) {
  await expectNeutralTile(card);
  await expect(card).toHaveCSS('border-top-color', activeBorder);
  await expect(control).toHaveCSS('background-color', mint);
}

/** @brief Check that disabling a tile removes the active surface and control styling. */
async function expectInactivePalette(card: Locator, control: Locator) {
  await expectNeutralTile(card);
  await expect(card).not.toHaveCSS('border-top-color', activeBorder);
  await expect(control).not.toHaveCSS('background-color', mint);
}

/** View the same rolling connection history without leaving the current Pult filter. */
async function checkConnectionHistory(page: Page) {
  const summary = page.getByRole('region', { name: 'Связь с устройствами', exact: true });
  const trigger = summary.getByRole('button', { name: 'Графики связи', exact: true });
  const dialog = page.getByRole('dialog', { name: 'Графики связи', exact: true });
  const controller = dialog.getByLabel('Контроллер', { exact: true });
  const fleet = dialog.locator('.fleet-connection-history');
  const chartHours = (chart: Fixture) =>
    chart.evaluate(
      ({ dataset }: Fixture) => (Date.parse(dataset.to) - Date.parse(dataset.from)) / 3_600_000,
    );
  const route = page.url();
  const viewport = page.viewportSize();

  await expect(trigger).toHaveAttribute('aria-haspopup', 'dialog');
  await expect(trigger).toHaveAttribute('title', 'Графики связи');
  await expect(trigger).toHaveText('');
  await expect(trigger.locator('svg[data-icon="activity"]')).toBeVisible();
  const card = await summary.boundingBox();
  const icon = await trigger.boundingBox();
  assert.ok(card && icon && icon.width >= 48 && icon.height >= 48, 'Chart icon has a touch target');
  assert.ok(
    icon.y >= card.y &&
      icon.y - card.y < 12 &&
      icon.x + icon.width <= card.x + card.width &&
      card.x + card.width - icon.x - icon.width < 12,
    'Chart icon is placed in the upper right corner of the device summary card',
  );
  await trigger.tap();
  await expect(dialog).toBeVisible();
  await expect(controller.locator('option:checked')).toHaveText('Все контроллеры');
  await expect(fleet.locator('[data-fleet-device="fcplcn-demo-garage"]')).toBeVisible();
  await expect.poll(() => chartHours(fleet)).toBe(24);
  await dialog.getByRole('button', { name: '7 дней', exact: true }).tap();
  await expect.poll(() => chartHours(fleet)).toBe(168);
  await controller.selectOption('fcplcn-demo-garage');
  const individual = dialog.getByRole('img', { name: 'График связи с PLC', exact: true });
  await expect(individual).toBeVisible();
  await expect.poll(() => chartHours(individual)).toBe(168);
  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();
  await expect(trigger).toBeFocused();

  try {
    await page.setViewportSize({ width: 390, height: 844 });
    await trigger.tap();
    await controller.selectOption({ label: 'Все контроллеры' });
    await expect(fleet).toBeVisible();
    assert.equal(
      await dialog.evaluate((element) => element.scrollWidth > element.clientWidth),
      false,
      'Connection history modal has no horizontal overflow on mobile',
    );
    await dialog.getByRole('button', { name: 'Закрыть', exact: true }).tap();
    await expect(dialog).toBeHidden();
    await expect(trigger).toBeFocused();
  } finally {
    await page.setViewportSize(viewport!);
  }

  assert.equal(page.url(), route);
  await expect(page.locator('[data-pult-filter="lights"]')).toHaveAttribute('aria-pressed', 'true');
}

/** Group zones from multiple PLCs and return to the current Pult equipment filter. */
async function checkSecuritySensors(page: Page, base: string) {
  const endpoint = `${base}/api/v1/overview`;
  const trigger = page.locator('[data-pult-security]');
  const dialog = page.getByRole('dialog', { name: 'Датчики охраны', exact: true });
  const filters = dialog.locator('[aria-label="Контроллеры охраны"]');
  const garageGroup = dialog.locator('[data-security-device="fcplcn-demo-garage"]');
  const livingGroup = dialog.locator('[data-security-device="fcplcn-demo-living"]');
  const windowStatus = livingGroup.locator('[data-item-id="zone-window"]');
  const originalUrl = page.url();
  let active = false;
  const addSecondSecurityModule = async (route: Route) => {
    const response = await route.fetch();
    const snapshot = await response.json();
    const garage = snapshot.devices.find(({ id }: Fixture) => id === 'fcplcn-demo-garage');
    const living = snapshot.devices.find(({ id }: Fixture) => id === 'fcplcn-demo-living');
    const source = garage.controllers.security;
    Object.assign(source.data, { phase: 'entry_delay', triggered: true, armed: true });
    living.controllers.security = {
      ...source,
      data: {
        ...source.data,
        phase: active ? 'alarm' : 'disarmed',
        armed: active,
        triggered: active,
        items: [
          {
            id: 'zone-window',
            name: 'Окно гостиной',
            sensorType: 'window',
            available: true,
            active,
          },
        ],
      },
    };
    await route.fulfill({ response, json: snapshot });
  };

  await page.route(endpoint, addSecondSecurityModule);
  try {
    await trigger.tap();
    await expect(dialog).toBeVisible();
    const all = filters.getByRole('button', { name: 'Все', exact: true });
    const garageFilter = filters.getByRole('button', { name: 'Гараж', exact: true });
    const livingFilter = filters.getByRole('button', { name: 'Гостиная', exact: true });
    await expect(filters.getByRole('button').first()).toHaveText('Все');
    for (const [kind, name, label] of [
      ['door', 'Входная дверь', 'Геркон двери'],
      ['window', 'Окно гаража', 'Геркон окна'],
      ['hatch', 'Люк гаража', 'Геркон люка'],
      ['motion', 'Движение в гараже', 'Датчик движения'],
    ] as const) {
      const card = garageGroup.locator(`[data-item-id="zone-${kind}"]`);
      await expect(card.getByRole('heading', { name, exact: true })).toBeVisible();
      await expect(card.getByText(label, { exact: true })).toBeVisible();
      await expect(card.locator(`svg[data-icon="${kind}"]`)).toBeVisible();
    }
    await expect(windowStatus.getByRole('heading', { name: 'Окно гостиной' })).toBeVisible();
    await expect(trigger.locator('strong')).toHaveText('Время на снятие');

    await livingFilter.tap();
    await expect(garageGroup).toBeHidden();
    await expect(windowStatus.locator('.equipment-state')).toHaveText('Норма');
    await expect(windowStatus).toHaveClass(/\bstate-normal\b/);
    active = true;
    await expect(windowStatus.locator('.equipment-state')).toHaveText('Сработка');
    await expect(trigger.locator('strong')).toHaveText('Тревога');
    await expect(windowStatus).toHaveClass(/\bstate-alarm\b/);
    await expect(windowStatus.locator('svg[data-icon="window"]')).toBeVisible();
    await expect(garageGroup).toBeHidden();

    await garageFilter.tap();
    await expect(garageGroup).toBeVisible();
    await expect(livingGroup).toBeHidden();
    await all.tap();
    await expect(garageGroup).toBeVisible();
    await expect(livingGroup).toBeVisible();
    await dialog.getByRole('button', { name: 'Назад', exact: true }).tap();
    await expect(dialog).toBeHidden();
    await expect(trigger).toBeFocused();
    await expect(page.locator('[data-pult-filter="lights"]')).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    assert.equal(page.url(), originalUrl);
  } finally {
    await page.unroute(endpoint, addSecondSecurityModule);
  }
}

/** Render authoritative thermostat snapshots without moving its autonomous loop into the browser. */
async function checkThermostat({
  page,
  base,
  artifacts,
}: {
  page: Page;
  base: string;
  artifacts: string;
}) {
  const endpoint = base + '/api/v1/overview';
  const tile = page.locator('[data-controller-kind="thermostats"][data-item-id="thermo-room"]');
  const caption = tile.locator('.pult-tile-state');
  const dot = caption.locator('.pult-state-dot');
  const reading = tile.locator('[data-pult-reading]');
  const setpoint = tile.locator('[data-pult-setpoint]');
  const cases = [
    { state: 'heating', caption: 'Нагрев', values: { actual: true } },
    {
      state: 'cooling',
      caption: 'Охлаждение',
      values: { mode: 'cooling', actual: true, temperatureC: 25.6 },
    },
    { state: 'holding', caption: 'Поддержание', values: { actual: false, temperatureC: 21 } },
    {
      state: 'waiting',
      caption: 'Ожидаем датчик',
      values: {
        sensorAvailable: false,
        available: false,
        actual: false,
        temperatureC: null,
        error: 'Температура Метео недоступна',
      },
    },
    { state: 'off', caption: 'Выключен', values: { enabled: false, actual: false } },
    {
      state: 'error',
      caption: 'Ошибка термостата',
      values: {
        available: false,
        actual: false,
        inhibited: true,
        error: 'Реле не подтвердило состояние; задан безопасный OFF',
      },
    },
    { state: 'unknown', caption: 'Нет свежих данных', values: {} },
  ];
  let current = cases[0];
  const projection = async (route: Route) => {
    const response = await route.fetch();
    const data = await response.json();
    const module = data.devices.find((device: Fixture) => device.id === 'fcplcn-demo-utility')
      .controllers.thermostats;
    module.data.enabled = true;
    module.fresh = current.state !== 'unknown';
    Object.assign(
      module.data.items.find((item: Fixture) => item.id === 'thermo-room'),
      {
        enabled: true,
        mode: 'heating',
        sensorAvailable: true,
        available: true,
        state: current.values.actual ?? true,
        actual: true,
        temperatureC: 19.4,
        setpointC: 21,
        error: null,
        inhibited: false,
        ...current.values,
      },
    );
    await route.fulfill({ response, json: data });
  };
  await page.locator('[data-pult-filter="thermostats"]').click();
  await page.route(endpoint, projection);
  try {
    const colors = new Map();
    for (const entry of cases) {
      current = entry;
      await page.getByRole('button', { name: 'Обновить состояния', exact: true }).click();
      await expect(dot).toHaveAttribute('data-thermostat-state', entry.state);
      await expect(caption).toHaveText(entry.caption);
      if (entry.state !== 'cooling') {
        const radiator = tile.locator('svg[data-icon="heating"]');
        const enabled = ['heating', 'holding'].includes(entry.state);
        const muted = 'rgb(161, 172, 185)';
        await expect(radiator.locator('rect')).toHaveCSS('stroke', enabled ? amberIcon : muted);
        await expect(radiator.locator('.heat-waves')).toHaveCSS(
          'stroke',
          entry.state === 'heating' ? amberIcon : muted,
        );
      }
      colors.set(
        entry.state,
        await dot.evaluate((element) => getComputedStyle(element).backgroundColor),
      );
      if (entry.state === 'heating') {
        await expect(tile.locator('svg[data-icon="heating"]')).toHaveCSS('color', amberIcon);
        await expect(reading).toContainText('19,4');
        await expect(setpoint).toContainText('21');
        await expect(tile).toContainText('Задано');
        const primary = await reading.boundingBox();
        const target = await setpoint.boundingBox();
        assert.ok(
          primary && target && target.y >= primary.y + primary.height - 1,
          'Setpoint sits below the current temperature',
        );
        const styles = await tile.evaluate((element) => {
          const current = getComputedStyle(element.querySelector('[data-pult-reading]')!);
          const target = getComputedStyle(element.querySelector('[data-pult-setpoint]')!);
          return {
            currentSize: parseFloat(current.fontSize),
            targetSize: parseFloat(target.fontSize),
            currentColor: current.color,
            targetColor: target.color,
          };
        });
        assert.ok(
          styles.targetSize < styles.currentSize,
          'Setpoint is smaller than the current reading',
        );
        assert.notEqual(
          styles.currentColor,
          styles.targetColor,
          'Target and current temperatures use distinct colors',
        );
      }
      if (entry.state === 'cooling') {
        const icon = tile.locator('svg[data-icon="cooling"]');
        await expect(icon).toBeVisible();
        await expect(icon).not.toHaveCSS('color', amberIcon);
      }
      if (entry.state === 'waiting') {
        await expect(reading).toContainText('—');
        await expect(tile).not.toHaveClass(/pult-state-error/);
      }
      if (entry.state === 'error') await expect(tile).toContainText(entry.values.error!);
      if (entry.state === 'unknown') {
        await expect(tile.locator('[data-pult-command]')).toBeDisabled();
        await expect(reading).toContainText('—');
        await expect(setpoint).toContainText('—');
      }
      if (artifacts)
        await tile.screenshot({
          path: path.join(artifacts, `hub-pult-thermostat-${entry.state}.png`),
          animations: 'disabled',
        });
    }
    const meanings = ['heating', 'cooling', 'holding', 'waiting', 'off', 'error'];
    assert.equal(
      new Set(meanings.map((state) => colors.get(state))).size,
      meanings.length,
      `Thermostat dots distinguish heating, cooling, holding, waiting, off and faults: ${JSON.stringify(Object.fromEntries(colors))}`,
    );
    console.log(
      'Pult thermostat passed: smaller stacked setpoint, semantic captions and distinct heating/cooling/holding/waiting/off/error dots, stale blocking.',
    );
  } finally {
    await page.unroute(endpoint, projection);
    await page.getByRole('button', { name: 'Обновить состояния', exact: true }).click();
    await page.locator('[data-pult-filter="all"]').click();
  }
}

/** @brief Verify that the tablet displays the expected measurement icons. */
async function checkMeteoIcons(page: Page, base: string) {
  await page.locator('[data-pult-filter="meteo"]').click();
  const floor = page.locator('[data-controller-kind="meteo"][data-item-id="temp-floor"]');
  const living = page.locator('[data-controller-kind="meteo"][data-item-id="temp-living"]');
  await expect(floor.locator('svg[data-icon="thermometer"]')).toBeVisible();
  await expect(living.locator('svg[data-icon="weather"]')).toBeVisible();
  const endpoint = base + '/api/v1/overview';
  const setThermistor = async (route: Route) => {
    const response = await route.fetch();
    const snapshot = await response.json();
    const device = snapshot.devices.find(({ id }: Fixture) => id === 'fcplcn-demo-living');
    const sensor = device.controllers.meteo.data.items.find(
      ({ id }: Fixture) => id === 'temp-floor',
    );
    sensor.sensorType = 'ntc10k';
    await route.fulfill({ response, json: snapshot });
  };
  await page.route(endpoint, setThermistor);
  try {
    await page.getByRole('button', { name: 'Обновить состояния', exact: true }).click();
    await expect(floor.locator('svg[data-icon="thermistor"]')).toBeVisible();
    await floor.getByRole('button', { name: 'Открыть контроллер Гостиная', exact: true }).click();
    await expect(floor.locator('svg.equipment-icon[data-icon="thermistor"]')).toBeVisible();
    await expect(floor.getByText('NTC-10K', { exact: true })).toBeVisible();
  } finally {
    await page.unroute(endpoint, setThermistor);
  }
  await page.locator('[data-nav="pult"]').click();
  await page.locator('[data-pult-filter="meteo"]').click();
  await page.getByRole('button', { name: 'Обновить состояния', exact: true }).click();
  await expect(floor.locator('svg[data-icon="thermometer"]')).toBeVisible();
}

/** @brief Exercise tablet controls, filters, wake recovery and per-user layout in a demo session. */
async function checkPult() {
  const root = path.resolve(__dirname, '..');
  const moduleAt = (file: string) => import(pathToFileURL(path.join(root, 'dist', file)).href);
  const { createEngine } = await moduleAt('src/engine.js');
  const { createHubServer } = await moduleAt('server/http.js');
  const { loadConfig, engineOptions } = await moduleAt('server/config.js');
  const { Scenes } = await moduleAt('server/scenes.js');
  const { SceneScheduler } = await moduleAt('server/scheduler.js');
  const { LabelStore } = await moduleAt('server/storage.js');
  const product = JSON.parse(await fs.readFile(path.join(root, '../config/product.json'), 'utf8'));
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'fcplcn-pult-'));
  const artifacts = path.join(root, '.artifacts');
  await fs.mkdir(artifacts, { recursive: true });
  const config = loadConfig(
    { FCPLCN_HUB_MODE: 'demo', FCPLCN_HUB_PASSWORD: '', FCPLCN_HUB_DATA_DIR: directory },
    [],
  );
  const labels = new LabelStore(directory);
  const engine = createEngine(
    engineOptions(config, product, {
      labels: labels.load(),
      onLabelsChanged: (value: unknown) => labels.save(value),
    }),
  );
  await engine.start();
  const scenes = new Scenes(engine, { directory, demo: true });
  const scheduler = new SceneScheduler(scenes, { directory });
  const server = createHubServer({
    config,
    engine,
    scenes,
    scheduler,
    product,
    webDir: path.join(root, 'dist/web'),
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({
    viewport: { width: 1194, height: 834 },
    hasTouch: true,
    isMobile: true,
  });
  const page = await context.newPage();
  page.setDefaultTimeout(12_000);
  const errors: (string | Error)[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  try {
    await page.goto(base + '/#pult');
    await page.getByRole('button', { name: 'Войти в хаб' }).click();
    await page.locator('[data-password-setup]').getByRole('button', { name: 'Позже' }).click();
    await page.locator('[data-pult]').waitFor();
    await page.locator('[data-pult-command]:not([disabled])').first().waitFor();
    assert.equal(
      await page.locator('.scene-run-button').count(),
      0,
      'No home/away/prepare scenarios on the pult',
    );
    assert.equal(
      await page.locator('.sidebar').isVisible(),
      false,
      'Tablet page has its own compact navigation',
    );
    assert.equal(await page.getByRole('heading', { name: 'Пульт.', exact: true }).count(), 1);
    await expect(page.locator('.pult-heading-icon > .icon')).toHaveCSS('color', mint);
    await expect(page.locator('.pult-summary-network .pult-summary-icon')).toHaveCSS('color', mint);

    const tiles = page.locator('[data-pult-tile]');
    const count = async () =>
      Number(await page.locator('[data-tile-count]').getAttribute('data-tile-count'));
    const total = await count();
    assert.ok(total > 3, 'All real demo equipment is discoverable without configuring the pult');
    const room = page.locator('[data-pult-room]:not([data-pult-room="all"])').first();
    await room.click();
    await expect.poll(count).toBeLessThan(total);
    await page.locator('[data-pult-room="all"]').click();
    await page.locator('[data-pult-filter="lights"]').click();
    assert.ok((await tiles.count()) > 0);
    assert.deepEqual(
      await tiles.evaluateAll((nodes) => [
        ...new Set(nodes.map((node) => node.dataset.controllerKind)),
      ]),
      ['lights'],
    );
    await checkConnectionHistory(page);
    await checkSecuritySensors(page, base);

    const tile = tiles.first();
    const key = await tile.getAttribute('data-pult-tile');
    const button = tile.locator('[data-pult-command]');
    const power = button.locator('.pult-tile-power');
    const original = await button.getAttribute('aria-pressed');
    assert.ok(['true', 'false'].includes(original!));
    async function expectLight(enabled: boolean) {
      if (!enabled) return expectInactivePalette(tile, power);
      await expectActivePalette(tile, power);
      await expect(tile.locator('svg[data-icon="light"]')).toHaveCSS('color', amberIcon);
      const state = tile.locator('.pult-tile-state');
      await expect(state).toHaveText('Включено');
      await expect(state).toHaveCSS('color', mint);
    }
    await expectLight(original === 'true');
    const beforeNotice = await tile.boundingBox();
    const beforeNoticeHeight = await page.evaluate(() => document.documentElement.scrollHeight);
    let unblock;
    const gate = new Promise<void>((resolve) => {
      unblock = resolve;
    });
    let intercepted: () => void;
    const submitted = new Promise<void>((resolve) => {
      intercepted = resolve;
    });
    let payload;
    const commandRoute = `${base}/api/v1/devices/*/commands`;
    await page.route(commandRoute, async (route) => {
      payload = route.request().postDataJSON();
      intercepted();
      await gate;
      await route.continue();
    });
    await button.tap();
    await submitted;
    await page.waitForFunction(
      (key) =>
        document
          .querySelector(`[data-pult-tile="${key}"] [data-pult-command]`)
          ?.getAttribute('aria-busy') === 'true',
      key,
    );
    assert.equal(
      await button.getAttribute('aria-pressed'),
      original,
      'Pending command does not invent the actual state',
    );
    assert.equal(await button.isDisabled(), true);
    assert.equal(payload!.value, original !== 'true', 'Pult submits an explicit new boolean state');
    await expectNeutralTile(tile);
    if (original === 'true') await expect(tile).toHaveCSS('border-top-color', activeBorder);
    else await expect(tile).not.toHaveCSS('border-top-color', activeBorder);
    unblock!();
    await page.waitForFunction(
      ({ key, original }) =>
        document
          .querySelector(`[data-pult-tile="${key}"] [data-pult-command]`)
          ?.getAttribute('aria-pressed') !== original,
      { key, original },
    );
    await expectLight(original === 'false');
    await page.locator('[data-action-notice]').waitFor();
    assert.deepEqual(await tile.boundingBox(), beforeNotice, 'Confirmation never shifts a tile');
    assert.equal(
      await page.evaluate(() => document.documentElement.scrollHeight),
      beforeNoticeHeight,
      'Confirmation never changes the page height',
    );
    await page.getByRole('button', { name: 'Закрыть уведомление' }).click();
    assert.deepEqual(await tile.boundingBox(), beforeNotice, 'Dismissing never shifts a tile');
    await page.unroute(commandRoute);

    // Old telemetry must remain visibly unknown and must never permit a click.
    const deviceId = await tile.getAttribute('data-device-id');
    const itemId = await tile.getAttribute('data-item-id');
    await page.route(`${base}/api/v1/overview`, async (route) => {
      const response = await route.fetch();
      const data = await response.json();
      const device = data.devices.find((entry: Fixture) => entry.id === deviceId);
      device.controllers.lights.fresh = false;
      device.controllers.lights.data.items.find((item: Fixture) => item.id === itemId).actual =
        true;
      await route.fulfill({ response, json: data });
    });
    await page.getByRole('button', { name: 'Обновить состояния', exact: true }).click();
    await page.waitForFunction(
      (key) =>
        document.querySelector(`[data-pult-tile="${key}"]`)?.getAttribute('data-pult-state') ===
        'unknown',
      key,
    );
    assert.equal(await button.isDisabled(), true);
    assert.equal(await button.getAttribute('aria-pressed'), 'mixed');
    await expectInactivePalette(tile, power);
    await page.unroute(`${base}/api/v1/overview`);
    await page.getByRole('button', { name: 'Обновить состояния', exact: true }).click();
    await page.locator(`[data-pult-tile="${key}"] [data-pult-command]:not([disabled])`).waitFor();

    await page.locator('[data-pult-filter="sockets"]').click();
    const outlet = page.locator('[data-pult-tile][data-item-id="socket-window"]');
    const outletButton = outlet.locator('[data-pult-command]');
    await expect(outletButton).toHaveAttribute('aria-pressed', 'false');
    const outletPower = outletButton.locator('.pult-tile-power');
    await expectInactivePalette(outlet, outletPower);
    for (const enabled of [true, false]) {
      const [result] = await Promise.all([
        page.waitForResponse(
          (response) =>
            response.url() === `${base}/api/v1/devices/fcplcn-demo-living/commands` &&
            response.request().method() === 'POST',
        ),
        outletButton.tap(),
      ]);
      assert.equal(result.status(), 200);
      assert.equal((await result.json()).status, 'applied');
      const { target, ...command } = result.request().postDataJSON();
      assert.deepEqual(command, {
        controller: 'sockets',
        itemId: 'socket-window',
        value: enabled,
      });
      assert.ok(target.bootId && Number.isInteger(target.baseRevision));
      await expect(outletButton).toHaveAttribute('aria-pressed', String(enabled));
      if (enabled) await expectActivePalette(outlet, outletPower);
      else await expectInactivePalette(outlet, outletPower);
    }
    await page.getByRole('button', { name: 'Закрыть уведомление' }).click();
    await page.locator('[data-pult-filter="all"]').click();

    await checkThermostat({ page, base, artifacts });
    await checkMeteoIcons(page, base);

    for (const [name, width, height] of [
      ['landscape', 1194, 834],
      ['small-landscape', 1024, 768],
      ['portrait', 820, 1180],
      ['mobile', 390, 844],
    ] as const) {
      await page.setViewportSize({ width, height });
      await page.locator('[data-pult-filter="all"]').click();
      await page.screenshot({
        path: path.join(artifacts, `hub-pult-${name}.png`),
        fullPage: true,
        animations: 'disabled',
      });
      assert.equal(
        await page.evaluate(() => document.documentElement.scrollWidth > innerWidth),
        false,
        `${name}: no page overflow`,
      );
      await page.locator('[data-pult-filter="meteo"]').click();
      await page.locator('[data-pult-room="Первый этаж"]').click();
      const livingMeteo = page.locator(
        '[data-pult-tile][data-controller-kind="meteo"][data-item-id="temp-living"]',
      );
      const floorMeteo = page.locator(
        '[data-pult-tile][data-controller-kind="meteo"][data-item-id="temp-floor"]',
      );
      await expect(livingMeteo.locator('.pult-tile-humidity')).toBeVisible();
      await expect(livingMeteo.getByRole('button', { name: 'График', exact: true })).toBeVisible();
      const livingBox = await livingMeteo.boundingBox();
      const floorBox = await floorMeteo.boundingBox();
      assert.ok(
        Math.abs(livingBox!.width - floorBox!.width) <= 1,
        `${name}: humidity fits in a regular tile`,
      );
      const small = await page
        .locator('.pult-page button, .pult-header-button')
        .evaluateAll((nodes) =>
          nodes
            .filter(
              (node) =>
                node.getBoundingClientRect().width > 0 &&
                node.getBoundingClientRect().height < 47.9,
            )
            .map((node) => node.textContent),
        );
      assert.deepEqual(small, [], `${name}: touch controls are at least 48px high`);
      await page.locator('[data-pult-room="all"]').click();
      await page.locator('[data-pult-filter="all"]').click();
    }
    const filterStrip = page.getByRole('navigation', { name: 'Оборудование пульта' });
    const categoryTrigger = page.getByRole('button', { name: 'Все категории оборудования' });
    const categoryDialog = page.getByRole('dialog', { name: 'Категории оборудования' });
    const stripBox = await filterStrip.boundingBox();
    assert.ok(stripBox!.height <= 54, 'Equipment filters stay in one row on mobile');
    await categoryTrigger.tap();
    await expect(
      categoryDialog.getByRole('button', { name: `Всё ${total}`, exact: true }),
    ).toHaveAttribute('aria-pressed', 'true');
    await categoryDialog.getByRole('button', { name: /^Отопление / }).tap();
    await expect(categoryDialog).toBeHidden();
    await expect(categoryTrigger).toBeFocused();
    const heatingFilter = page.locator('[data-pult-filter="heating"]');
    await expect(heatingFilter).toHaveAttribute('aria-pressed', 'true');
    await expect(heatingFilter).toBeInViewport({ ratio: 1 });
    await categoryTrigger.tap();
    await expect(categoryDialog).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(categoryDialog).toBeHidden();
    await expect(categoryTrigger).toBeFocused();
    await page.locator('[data-pult-filter="all"]').tap();
    await page.getByRole('button', { name: 'Панель хаба', exact: true }).click();
    await page.locator('[data-nav="overview"].active').waitFor();
    assert.equal(
      await page.locator('.scene-run-button').count(),
      3,
      'Original overview retains its quick scenarios',
    );
    await page.locator('[data-nav="pult"]').click();
    assert.equal(new URL(page.url()).hash, '#pult');
    await page.reload();
    await page.locator('[data-pult]').waitFor();
    assert.equal(
      await page.getByRole('button', { name: 'Войти в хаб' }).count(),
      0,
      'Reload retains login and pult route',
    );
    assert.deepEqual(errors, []);
    await require('./tanks.browser.cts').checkTanks({
      page,
      context,
      base,
      artifacts,
      expectActivePalette,
    });
    await require('./irrigation.browser.cts').checkIrrigation({ page, base, expectActivePalette });
    await require('./pult-settings.browser.cts').checkPultSettings({ page, context, base });
    await require('./pult-scenes.browser.cts').checkPultScenes({
      page,
      context,
      base,
    });
    await require('./pult-wake.browser.cts').checkPultWake({ browser, base });
    await require('./tile-pages.browser.cts').checkTilePages({ page, base, artifacts });
    assert.deepEqual(errors, []);
    console.log(
      'FCPLCn pult checks passed: deep link, room/type filters, security sensors, connection charts, confirmed commands, stale blocking, tablet layouts, wake recovery.',
    );
  } finally {
    scheduler.stop();
    await context.close();
    await browser.close();
    await scenes.stop();
    await engine.stop();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    await fs.rm(directory, { recursive: true, force: true });
  }
}

module.exports = { checkPult };
if (require.main === module)
  checkPult().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
