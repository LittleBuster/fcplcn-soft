/**
 * @file browser.cts
 * @brief Verify the built hub web panel against its real server and isolated virtual PLCs.
 */
'use strict';
import type { SimRecord as Fixture } from '../../firmware/simulator/model.ts';

const assert: typeof import('node:assert/strict') = require('node:assert/strict');
const fs: typeof import('node:fs/promises') = require('node:fs/promises');
const path: typeof import('node:path') = require('node:path');
const os: typeof import('node:os') = require('node:os');
const { pathToFileURL }: typeof import('node:url') = require('node:url');
const { chromium, expect }: typeof import('@playwright/test') = require('@playwright/test');

/** @brief Launch the isolated hub, exercise its dashboard and release all test resources. */
async function run() {
  if (process.env.FCPLCN_HUB_BROWSER_SECURITY_ONLY === '1')
    return require('./house-security.browser.cts').checkLocalHouseSecurity();
  const root = path.resolve(__dirname, '..');
  const { createEngine } = await import(pathToFileURL(path.join(root, 'dist/src/engine.js')).href);
  const { createHubServer } = await import(
    pathToFileURL(path.join(root, 'dist/server/http.js')).href
  );
  const { loadConfig, engineOptions } = await import(
    pathToFileURL(path.join(root, 'dist/server/config.js')).href
  );
  const { LabelStore } = await import(
    pathToFileURL(path.join(root, 'dist/server/storage.js')).href
  );
  const { Scenes } = await import(pathToFileURL(path.join(root, 'dist/server/scenes.js')).href);
  const { SceneScheduler } = await import(
    pathToFileURL(path.join(root, 'dist/server/scheduler.js')).href
  );
  const { ThermostatHistoryStore } = await import(
    pathToFileURL(path.join(root, 'dist/server/thermostat-history.js')).href
  );
  const product = JSON.parse(await fs.readFile(path.join(root, '../config/product.json'), 'utf8'));
  const source = await fs.readFile(path.join(root, 'web/index.html'), 'utf8');
  const title = `${product.name} · Хаб — ${product.fullName}`;
  assert.ok(source.includes(`<title>${title}</title>`), 'Hub title is readable before Vite runs');
  assert.doesNotMatch(source, /__PRODUCT_\w+__/);
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'fcplcn-hub-browser-'));
  const artifacts = path.join(root, '.artifacts');
  await fs.mkdir(artifacts, { recursive: true });
  const config = loadConfig(
    {
      FCPLCN_HUB_MODE: 'demo',
      FCPLCN_HUB_PASSWORD: '',
      FCPLCN_HUB_DATA_DIR: directory,
      FCPLCN_HUB_MQTT_PUBLISHED_PORT: '18883',
    },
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
  const thermalHistory = await ThermostatHistoryStore.open(undefined, { demo: true });
  thermalHistory.observe(engine.snapshot());
  const scenes = new Scenes(engine, { directory, demo: true });
  const scheduler = new SceneScheduler(scenes, { directory });
  scheduler.start();
  let controls: { close: () => Promise<void> } | undefined;
  const server = createHubServer({
    config,
    engine,
    scenes,
    scheduler,
    product,
    onControlReady: (value: { close: () => Promise<void> }) => {
      controls = value;
    },
    thermostatHistory: (deviceId: string, thermostatId: string, period: string) =>
      thermalHistory.query(deviceId, thermostatId, period),
    webDir: path.join(root, 'dist/web'),
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
  const page = await context.newPage();
  page.setDefaultTimeout(10_000);
  const errors: (string | Error)[] = [],
    external: string[] = [],
    expectedHttpErrors = new Set<{ url: string; status: number; remaining: number }>();
  const expectHttpError = (url: string, status: number) => {
    const expected = { url, status, remaining: 1 };
    expectedHttpErrors.add(expected);
    return () => expectedHttpErrors.delete(expected);
  };
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('console', (message) => {
    if (message.type() !== 'error') return;
    for (const expected of expectedHttpErrors) {
      if (
        expected.remaining &&
        message.location().url === expected.url &&
        message
          .text()
          .startsWith(
            `Failed to load resource: the server responded with a status of ${expected.status} (`,
          )
      ) {
        expected.remaining--;
        return;
      }
    }
    errors.push(`${message.text()} ${message.location().url}`);
  });
  page.on('request', (request) => {
    if (!request.url().startsWith(base) && !request.url().startsWith('data:image/jpeg;base64,'))
      external.push(request.url());
  });
  const overview = () => context.request.get(base + '/api/v1/overview').then((r) => r.json());
  async function screenshot(name: string) {
    await page.screenshot({
      path: path.join(artifacts, name + '.png'),
      fullPage: true,
      animations: 'disabled',
    });
    assert.equal(
      await page.evaluate(() => document.documentElement.scrollWidth > innerWidth),
      false,
      name + ': no horizontal scrolling',
    );
  }
  async function command(button: import('playwright-core').Locator, target: boolean) {
    const response = page.waitForResponse(
      (r) => r.url().endsWith('/commands') && r.request().method() === 'POST',
    );
    await button.click();
    const result = await response;
    assert.equal(result.status(), 200);
    assert.equal((await result.json()).status, 'applied');
    await page.waitForFunction(
      ({ itemId, target }) =>
        document
          .querySelector(`[data-item-id="${itemId}"] button[aria-pressed]`)
          ?.getAttribute('aria-pressed') === String(target),
      { itemId: await button.locator('..').getAttribute('data-item-id'), target },
    );
  }
  try {
    await require('./web-update.browser.cts').checkHubUpdate(browser, base, artifacts);
    await require('./system-monitor.browser.cts').checkSystemMonitor(
      browser,
      base,
      'hub',
      expect,
      artifacts,
    );
    await require('./system-logs.browser.cts').checkSystemLogs(browser, base, 'hub', expect);
    await page.goto(base);
    await expect(page).toHaveTitle(title);
    await page.getByLabel('Логин', { exact: true }).fill('admin');
    await page.getByLabel('Пароль', { exact: true }).fill(config.password);
    await page.getByRole('button', { name: 'Войти в хаб' }).click();
    const passwordSetup = page.locator('[data-password-setup]');
    await expect(
      passwordSetup.getByRole('heading', { name: 'Задайте пароль для хаба' }),
    ).toBeVisible();
    await expect(passwordSetup.getByLabel('Новый пароль', { exact: true })).toHaveAttribute(
      'required',
      '',
    );
    await passwordSetup.getByRole('button', { name: 'Позже' }).click();
    await page.waitForSelector('[data-device-id="fcplcn-demo-living"]');
    assert.equal(await page.locator('[data-device-id]').count(), 3);
    assert.equal(await page.locator('.board-art').count(), 3);
    const refresh = page.locator('.refresh-button');
    await expect(refresh).toHaveCSS('background-color', 'rgb(36, 43, 51)');
    await expect(refresh.locator('.icon')).toHaveCSS('color', 'rgb(131, 229, 193)');
    await refresh.hover();
    await expect(refresh).toHaveCSS('border-top-color', 'rgb(131, 229, 193)');
    await expect(refresh).toHaveCSS('background-color', 'rgb(41, 50, 58)');
    await expect(
      page
        .getByRole('navigation', { name: 'Главное меню' })
        .getByRole('button', { name: 'Telegram' }),
    ).toHaveCount(0);
    await page.locator('[data-nav="cameras"]').click();
    const camerasBrowser = require('./cameras.browser.cts');
    const cameraId = await camerasBrowser.checkCameraPage({
      page,
      scope: page,
      expect,
      prefix: '/api/v1/cameras',
      screenshot: (kind = 'photo') => screenshot(`hub-camera-${kind}`),
    });
    await page.locator('[data-nav="pult"]').click();
    await page.locator('[data-pult-tab="cameras"]').click();
    await expect(
      page.locator(
        `[data-pult-cameras] [data-camera-card="${cameraId}"] [data-camera-thumbnail] img`,
      ),
    ).toBeVisible();
    await expect(page.locator('[data-pult-cameras] [data-camera-settings]')).toHaveCount(0);
    if (process.env.FCPLCN_TEST_HLS_PLAYBACK === '1')
      await camerasBrowser.checkCameraPlayback({
        page,
        scope: page,
        expect,
        id: cameraId,
        prefix: '/api/v1/cameras',
      });
    await page.getByRole('button', { name: 'Панель хаба', exact: true }).click();
    await page.locator('[data-nav="cameras"]').click();
    await camerasBrowser.checkCameraMonitor({
      page,
      expect,
      id: cameraId,
      prefix: '/api/v1/cameras',
      screenshot: () => screenshot('hub-camera-monitor'),
    });
    await page.locator('[data-nav="overview"]').click();
    await camerasBrowser.checkSecurityCamera({
      page,
      scope: page,
      expect,
      id: cameraId,
      prefix: '/api/v1/cameras',
    });
    await page.locator('[data-nav="pult"]').click();
    await camerasBrowser.checkPultSecurityCamera({
      page,
      scope: page,
      expect,
      id: cameraId,
      prefix: '/api/v1/cameras',
    });
    if (process.env.FCPLCN_HUB_BROWSER_CAMERAS_ONLY === '1') {
      assert.deepEqual(errors, []);
      assert.deepEqual(external, []);
      console.log(
        'FCPLCn hub cameras passed: snapshots, local monitor, Pult and security binding.',
      );
      return;
    }
    await page.getByRole('button', { name: 'Панель хаба', exact: true }).click();
    await page.locator('[data-nav="overview"]').click();
    await require('./illustration.browser.cts').checkIllustration({
      page,
      artifacts,
      persisted: () => new LabelStore(directory).load(),
      request: (route: string, body?: unknown, method = body === undefined ? 'GET' : 'PATCH') =>
        context.request.fetch(base + '/api/v1' + route, {
          method,
          headers: {
            Origin: base,
            ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
          },
          ...(body === undefined ? {} : { data: body }),
        }),
    });
    if (process.env.FCPLCN_HUB_BROWSER_ILLUSTRATION_ONLY === '1') {
      assert.deepEqual(errors, []);
      assert.deepEqual(external, []);
      return;
    }
    await screenshot('hub-overview-desktop');
    await page.getByRole('textbox', { name: 'Найти контроллер' }).fill('Гараж');
    assert.equal(await page.locator('[data-device-id]').count(), 1);
    await page.getByRole('textbox', { name: 'Найти контроллер' }).fill('');
    await page.locator('[data-device-id="fcplcn-demo-living"]').click();
    const light = page.locator('[data-item-id="light-main"] button');
    await command(light, false);
    await command(light, true);
    await command(page.locator('[data-item-id="socket-window"] button'), true);
    await command(page.locator('[data-item-id="thermo-floor"] button[aria-pressed]'), false);
    assert.ok((await page.locator('[data-controller-kind="meteo"] .reading').count()) >= 2);
    await require('./meteo-history.browser.cts').checkMeteoHistory({ page, base });
    await require('./thermostat-history.browser.cts').checkThermostatHistory({
      page,
      base,
      screenshot,
    });
    await screenshot('hub-controller-desktop');
    await page.getByRole('button', { name: 'Имя и помещение' }).click();
    await page.getByLabel('Название', { exact: true }).fill('Гостиная · проверено');
    await page.getByLabel('Помещение', { exact: true }).fill('Первый этаж');
    const saved = page.waitForResponse((r) => r.request().method() === 'PATCH');
    await page.getByRole('button', { name: 'Сохранить', exact: true }).click();
    assert.equal((await saved).status(), 200);
    assert.equal(labels.load()['fcplcn-demo-living'].name, 'Гостиная · проверено');
    await page.locator('[data-nav="overview"]').click();
    await page.locator('[data-device-id="fcplcn-demo-garage"]').click();
    const shield = page.locator('[data-security-action]');
    assert.equal(await shield.locator('[data-icon="alarm"]').count(), 1);
    const door = page.locator('[data-item-id="zone-door"]');
    assert.equal(await door.locator('[data-icon="door"]').count(), 1);
    assert.match((await door.getAttribute('class'))!, /state-alarm/);
    await screenshot('hub-security-desktop');
    await page.setViewportSize({ width: 390, height: 900 });
    await screenshot('hub-security-mobile');
    await shield.click();
    await page.waitForFunction(
      () =>
        document.querySelector('[data-security-action]')?.getAttribute('aria-pressed') === 'false',
    );
    assert.equal(
      (await overview()).devices.find((d: Fixture) => d.id === 'fcplcn-demo-garage').controllers
        .security.data.triggered,
      false,
    );
    await expect(door).toHaveClass(/\bstate-normal\b/);
    await expect(door.locator('.equipment-state')).toHaveText('Норма');
    await expect(door).toHaveCSS('border-top-color', 'rgb(87, 155, 128)');
    const overviewUrl = base + '/api/v1/overview';
    let armed = false;
    let observation: { available: boolean; active: boolean | null; latched?: boolean } = {
      available: true,
      active: true,
    };
    const updateDoor = async (route: import('playwright-core').Route) => {
      const response = await route.fetch();
      const snapshot = await response.json();
      const guard = snapshot.devices.find(({ id }: Fixture) => id === 'fcplcn-demo-garage')
        .controllers.security.data;
      guard.armed = armed;
      guard.phase = armed ? 'armed' : 'disarmed';
      Object.assign(
        guard.items.find(({ id }: Fixture) => id === 'zone-door'),
        observation,
      );
      await route.fulfill({ response, json: snapshot });
    };
    await page.route(overviewUrl, updateDoor);
    try {
      await expect(door).toHaveClass(/\bstate-alarm\b/);
      await expect(door.locator('.equipment-state')).toHaveText('Сработка');
      await expect(door).toHaveCSS('border-top-color', 'rgb(175, 88, 108)');
      await expect(shield).toHaveAttribute('aria-pressed', 'false');
      observation = { available: false, active: null };
      await expect(door).toHaveClass(/\bstate-unknown\b/);
      await expect(door.locator('.equipment-state')).toHaveText('Нет данных входа');
      await expect(door).toHaveCSS('border-top-color', 'rgb(53, 61, 70)');
      observation = { available: true, active: false };
      await expect(door).toHaveClass(/\bstate-normal\b/);
      await expect(door.locator('.equipment-state')).toHaveText('Норма');
      armed = true;
      observation = { available: true, active: true, latched: true };
      await expect(door.locator('.equipment-state')).toHaveText('Сработка');
      await expect(shield).toHaveAttribute('aria-pressed', 'true');
      observation = { available: true, active: false, latched: true };
      await expect(door.locator('.equipment-state')).toHaveText('Сработал ранее');
      await expect(door).toHaveClass(/\bstate-alarm\b/);
      await expect(door).toHaveCSS('border-top-color', 'rgb(175, 88, 108)');
      armed = false;
      await expect(door.locator('.equipment-state')).toHaveText('Норма');
      await expect(door).toHaveClass(/\bstate-normal\b/);
      await expect(shield).toHaveAttribute('aria-pressed', 'false');
    } finally {
      await page.unroute(overviewUrl, updateDoor);
    }
    await page.locator('[data-nav="activity"]').click();
    assert.ok((await page.locator('.command-row').count()) >= 5);
    await screenshot('hub-journal-mobile');
    await require('./activity.browser.cts').checkActivity({ page, base, screenshot });
    await page.setViewportSize({ width: 360, height: 800 });
    await page.locator('[data-nav="overview"]').click();
    await screenshot('hub-overview-narrow');
    await require('./scenes.browser.cts').checkScenes({
      page,
      context,
      base,
      engine,
      artifacts,
      directory,
    });
    const restoredScenes = new Scenes(engine, { directory, demo: true });
    assert.deepEqual(restoredScenes.snapshot().definitions, scenes.snapshot().definitions);
    // Install the cloud fixture before navigating, including the first polling request.
    await require('./cloud.browser.cts').checkCloudSettings({
      page,
      base,
      artifacts,
      expectHttpError,
    });
    await require('./plc-mqtt.browser.cts').checkPlcMqtt({ page, base });
    await require('./new-devices.browser.cts').checkNewDevices({ page, base, expectHttpError });
    await require('./device-unlink.browser.cts').checkDeviceUnlink({ page, base, expectHttpError });
    await require('./management.browser.cts').checkManagement({
      page,
      context,
      base,
      artifacts,
      expectHttpError,
    });
    await require('./firmware.browser.cts').checkHubFirmware({
      page,
      context,
      base,
      artifacts,
      expectHttpError,
    });
    await page.locator('[data-nav="overview"]').click();
    await page.locator('[data-device-id="fcplcn-demo-living"]').click();
    await engine.stop();
    await page.waitForFunction(
      () =>
        document.querySelector<HTMLButtonElement>('[data-item-id="light-main"] button')
          ?.disabled === true,
    );
    await screenshot('hub-connection-lost-mobile');
    await require('./scenes.browser.cts').checkOfflineScene({
      page,
      context,
      base,
      engine,
      artifacts,
    });
    await page.setViewportSize({ width: 390, height: 844 });
    await page.locator('[data-nav="account"]').click();
    await page.locator('[data-account-settings]').waitFor();
    const account = page.locator('[data-account-settings]');
    await account.getByLabel('Логин', { exact: true }).fill('owner');
    await account.getByLabel('Текущий пароль', { exact: true }).fill('');
    await account.getByLabel('Изменить пароль', { exact: true }).check();
    await account.getByLabel('Новый пароль', { exact: true }).fill('fcplcn-owner-check');
    await account.getByLabel('Повторите новый пароль', { exact: true }).fill('fcplcn-owner-check');
    await screenshot('hub-account-mobile');
    await account.getByRole('button', { name: 'Сохранить учётную запись' }).click();
    await page.getByRole('button', { name: 'Войти в хаб' }).waitFor();
    assert.equal(await page.getByLabel('Логин', { exact: true }).inputValue(), 'owner');
    assert.equal((await context.request.get(base + '/api/v1/overview')).status(), 401);
    await page.getByLabel('Пароль', { exact: true }).fill('fcplcn-owner-check');
    await page.getByRole('button', { name: 'Войти в хаб' }).click();
    await page.locator('[data-nav="account"]').click();
    await account.getByLabel('Логин', { exact: true }).waitFor();
    await account.getByLabel('Текущий пароль', { exact: true }).fill('fcplcn-owner-check');
    await account.getByLabel('Изменить пароль', { exact: true }).check();
    await account.getByRole('button', { name: 'Сохранить учётную запись' }).click();
    await page.getByRole('button', { name: 'Войти в хаб' }).waitFor();
    await page.getByRole('button', { name: 'Войти в хаб' }).click();
    await page.getByRole('button', { name: 'Выйти', exact: true }).waitFor();
    await expect(passwordSetup).toHaveCount(0);
    await page.getByRole('button', { name: 'Выйти', exact: true }).click();
    await page.getByRole('button', { name: 'Войти в хаб' }).waitFor();
    assert.equal(
      (await context.request.get(base + '/api/v1/overview')).status(),
      401,
      'Logout revokes the server session',
    );
    const freshBrowser = await browser.newContext({ viewport: { width: 390, height: 844 } });
    try {
      const firstLogin = await freshBrowser.newPage();
      await firstLogin.goto(base);
      await firstLogin.getByLabel('Логин', { exact: true }).fill('owner');
      await firstLogin.getByRole('button', { name: 'Войти в хаб' }).click();
      const setup = firstLogin.locator('[data-password-setup]');
      await setup.getByLabel('Новый пароль', { exact: true }).fill('fcplcn-first-login-check');
      await setup
        .getByLabel('Повторите новый пароль', { exact: true })
        .fill('fcplcn-first-login-check');
      await setup.getByRole('button', { name: 'Задать пароль' }).click();
      await expect(firstLogin.getByLabel('Логин', { exact: true })).toHaveValue('owner');
      await firstLogin.getByLabel('Пароль', { exact: true }).fill('fcplcn-first-login-check');
      await firstLogin.getByRole('button', { name: 'Войти в хаб' }).click();
      await expect(firstLogin.getByRole('button', { name: 'Выйти', exact: true })).toBeVisible();
      await firstLogin.reload();
      await expect(firstLogin.getByRole('button', { name: 'Выйти', exact: true })).toBeVisible();
      await expect(setup).toHaveCount(0);
    } finally {
      await freshBrowser.close();
    }
    assert.deepEqual(external, [], 'No fonts, images, scripts or telemetry from outside the hub');
    assert.deepEqual(errors, []);
    await require('./house-security.browser.cts').checkLocalHouseSecurity();
    await require('./pult.browser.cts').checkPult();
    console.log(
      'FCPLCn hub browser checks passed: default admin/empty login, account editing and empty-password restore, login/logout, PLC discovery, confirmed control, native SVGs, persisted names, journal, loss of connection and responsive layout.',
    );
    console.log(`Screenshots: ${artifacts}`);
  } finally {
    scheduler.stop();
    await context.close();
    await browser.close();
    await scenes.stop();
    await engine.stop();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    await controls?.close();
    await thermalHistory.close();
    await fs.rm(directory, { recursive: true, force: true });
  }
}
run().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
