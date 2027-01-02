/**
 * @file home-check.cts
 * @brief End-to-end account and dashboard tests with a local HTTPS fixture.
 */
'use strict';
import type { WireObject } from '../model.js';
// A separate Electron profile and loopback server. No real credentials or devices.
const assert: typeof import('node:assert/strict') = require('node:assert/strict');
const { randomUUID }: typeof import('node:crypto') = require('node:crypto');
const { execFileSync }: typeof import('node:child_process') = require('node:child_process');
const { join }: typeof import('node:path') = require('node:path');
const { tmpdir }: typeof import('node:os') = require('node:os');
const fs: typeof import('node:fs/promises') = require('node:fs/promises');
const https: typeof import('node:https') = require('node:https');
const { _electron, expect }: typeof import('@playwright/test') = require('@playwright/test');
const root = join(__dirname, '..');

/** @brief Launch an isolated Electron session and release test resources on exit. */
async function run() {
  const dir = await fs.mkdtemp(join(tmpdir(), 'fcplcn-home-smoke-'));
  const homes: WireObject[] = ['Дом у озера', 'Дача', 'Офис'].map((name, i) => ({
    id: randomUUID(),
    name,
    illustration: ['house', 'dacha', 'office'][i],
    role: 'owner',
    canConfigure: true,
  }));
  const user: WireObject = {
    id: randomUUID(),
    username: 'admin',
    name: 'Александр',
    isAdmin: true,
    notificationsEnabled: true,
  };
  const errors: string[] = [];
  let visibleHomes: typeof homes = [];
  const credentials: WireObject[] = [];
  const otherAdmin = { ...user, id: randomUUID(), username: 'office', name: 'Администратор офиса' };
  const metrics: string[] = [];
  let hubCpu = 64;
  let app, server: import('node:https').Server | undefined;
  try {
    execFileSync(
      'openssl',
      [
        'req',
        '-new',
        '-x509',
        '-nodes',
        '-newkey',
        'rsa:2048',
        '-days',
        '1',
        '-subj',
        '/CN=localhost',
        '-addext',
        'subjectAltName=IP:127.0.0.1',
        '-keyout',
        'key.pem',
        '-out',
        'cert.pem',
      ],
      { cwd: dir, stdio: 'ignore' },
    );
    const cert = await fs.readFile(join(dir, 'cert.pem'), 'utf8'),
      key = await fs.readFile(join(dir, 'key.pem'));
    const cookie = '__Host-fcplcn_cloud=' + 'c'.repeat(43),
      csrfToken = 'a'.repeat(43);
    const commands: [string, string, boolean][] = [];
    const valveCommands: WireObject[] = [];
    const socketReply = Promise.withResolvers<void>();
    const controllers: Record<string, WireObject> = {
      lights: {
        fresh: true,
        data: {
          revision: 1,
          enabled: true,
          items: [{ id: 'hall', name: 'Бра', enabled: true, available: true, actual: true }],
        },
      },
      thermostats: {
        fresh: true,
        data: {
          enabled: true,
          items: [
            {
              id: 'floor',
              name: 'Тёплый пол',
              enabled: true,
              sensorAvailable: true,
              actual: true,
              temperatureC: 24,
              setpointC: 25,
            },
          ],
        },
      },
      meteo: {
        fresh: true,
        data: {
          enabled: true,
          items: [
            { id: 'window', name: 'Гостиная', temperatureC: 22, humidityPct: 47, available: true },
            { id: 'garden', name: 'Улица', temperatureC: -12.5, humidityPct: 82, available: true },
          ],
        },
      },
      security: { fresh: true, data: { enabled: true, armed: true, items: [] } },
      leaks: {
        fresh: true,
        data: {
          revision: 1,
          enabled: true,
          items: [
            {
              id: 'tap',
              name: 'Кухня',
              relayId: 'rly-0/2',
              available: true,
              latched: false,
              valveOpen: true,
              error: null,
              sensors: [
                { id: 'sink', name: 'Под мойкой', inputId: 'in-0/1', contact: 'no', wet: false },
                { id: 'wash', name: 'Посудомойка', inputId: 'in-0/2', contact: 'no', wet: false },
              ],
            },
          ],
        },
      },
    };
    const id = 'fcplcn-1';
    const device = {
      id,
      bootId: 'test-boot',
      name: 'Первый этаж',
      room: 'Гостиная',
      online: true,
      status: 'online',
      controllers,
      monitoring: {
        power: {
          enabled: true,
          fresh: true,
          items: [{ id: 'line', name: 'Ввод', phasePresent: [true, true, true] }],
        },
        heating: {
          enabled: true,
          fresh: true,
          boilerAssigned: true,
          boilerActual: true,
          pumpAssigned: true,
          pumpActual: false,
        },
      },
    };
    let pult: {
      revision: number;
      temperatureSource: WireObject | null;
      secondaryTemperatureSource?: WireObject;
    } = { revision: 1, temperatureSource: null };
    const meteoHistory: string[] = [];
    const thermostatHistory: string[] = [];
    const airHistoryReply = Promise.withResolvers<void>();
    let delayedHistory: PromiseWithResolvers<void> | undefined;
    const guard = {
      deviceId: id,
      name: device.name,
      configured: true,
      enabled: true,
      online: true,
      actualArmed: true,
      status: 'confirmed',
    };
    const houseSecurity = { desiredArmed: true, devices: [guard] };
    let officeOnline = false;
    const avatars = new Map();
    let activePassword = '',
      created = false,
      joined = false;
    server = https.createServer({ cert, key }, async (req, res) => {
      const { pathname, searchParams } = new URL(req.url!, 'https://localhost');
      const json = (data: unknown) =>
        res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(data));
      const session = { authenticated: true, user, csrfToken };
      let text = '';
      for await (const part of req) text += part;
      if (pathname.endsWith('/invites/' + 'i'.repeat(43)))
        return json({ role: 'operator', homeName: 'Дача' });
      if (
        [
          '/api/v1/auth/setup',
          '/api/v1/auth/login',
          '/api/v1/auth/account',
          '/api/v1/invites/accept',
        ].includes(pathname)
      ) {
        const payload = JSON.parse(text);
        if (pathname.endsWith('login')) {
          assert.equal(payload.username, 'admin');
          if (payload.password !== activePassword) {
            res.writeHead(401, { 'Content-Type': 'application/json' }).end('{}');
            return;
          }
        }
        if (pathname.endsWith('account')) {
          credentials.push(payload);
          if (payload.currentPassword !== activePassword) {
            res.writeHead(403, { 'Content-Type': 'application/json' }).end('{}');
            return;
          }
          activePassword = payload.password;
        }
        if (pathname.endsWith('setup')) created = payload.setupKey === 'test-key';
        if (pathname.endsWith('accept')) joined = payload.token === 'i'.repeat(43);
        res.setHeader('Set-Cookie', cookie + '; Secure; HttpOnly; Path=/');
        return json({ ...session, homeId: homes[1].id });
      }
      if (req.headers.cookie !== cookie) errors.push('No cookie on ' + pathname);
      if (pathname.endsWith('/session')) return json(session);
      if (pathname.endsWith('/avatar')) {
        const target: WireObject | null =
          [user, otherAdmin].find(
            (row) => pathname === '/api/v1/admin/users/' + row.id + '/avatar',
          ) ?? (pathname === '/api/v1/auth/avatar' ? user : null);
        assert.ok(target);
        if (req.method === 'POST') {
          assert.equal(req.headers['x-fcplcn-csrf'], csrfToken);
          const { avatar } = JSON.parse(text);
          if (avatar === null) {
            delete target.avatarVersion;
            avatars.delete(target.id);
          } else {
            assert.ok(Buffer.from(avatar, 'base64').length <= 48 * 1024);
            target.avatarVersion = randomUUID();
            avatars.set(target.id, avatar);
          }
        }
        return json({ avatar: avatars.get(target.id) ?? null });
      }
      if (pathname.endsWith('/homes')) return json({ homes: visibleHomes });
      if (pathname.endsWith('/admin/users'))
        return json({
          users: [otherAdmin, user].map((row) => ({ ...row, homeIds: [homes[0].id] })),
          homes,
        });
      if (pathname.endsWith('/system/metrics')) {
        metrics.push(req.url!);
        const period = searchParams.get('period');
        const now = Date.now();
        const current = {
          at: now,
          system: 'linux',
          cores: 4,
          cpuPercent: pathname.includes(homes[1].id) ? hubCpu : 31,
          memoryPercent: 50,
          memoryTotal: 8 * 2 ** 30,
          memoryAvailable: 4 * 2 ** 30,
          diskPercent: 25,
          diskTotal: 100 * 2 ** 30,
          diskAvailable: 75 * 2 ** 30,
          readBps: 6 * 2 ** 20,
          writeBps: 24 * 2 ** 20,
        };
        const [intervalMs, intervals] = {
          live: [2000, 30],
          hour: [15000, 240],
          day: [300000, 288],
          week: [1800000, 336],
        }[period as 'live' | 'hour' | 'day' | 'week'];
        const points = Array.from({ length: intervals }, (_, i) => ({
          ...current,
          at: now - (intervals - i) * intervalMs,
          cpuPercent: current.cpuPercent + 8 * Math.sin(i / 8) + (i % 7) + (i % 13 === 1 ? 12 : 0),
          memoryPercent: 46 + (4 * i) / intervals + 2 * Math.sin(i / 11),
          diskPercent: period === 'live' ? current.diskPercent : 18 + (7 * i) / intervals,
          readBps: current.readBps * (1 + Math.sin(i / 9)) + (i % 5) * 2 ** 19,
          writeBps: current.writeBps * (1 + Math.cos(i / 12) / 9) + (i % 7) * 2 ** 19,
        }));
        points.push(current);
        return json({ period, now, current, intervalMs, points });
      }
      if (pathname.endsWith('/notifications/stream')) {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        return res.write(': hello\n\n');
      }
      if (pathname.endsWith('/notifications')) return json({ notifications: [], unread: 0 });
      if (pathname.endsWith('/tile-layout')) return json({ revision: 0, order: [] });
      if (req.method === 'POST' && pathname.endsWith('/service/controllers/leaks/valve')) {
        valveCommands.push(JSON.parse(text));
        return json({ ok: true, items: [{ id: 'tap', valveOpen: false }] });
      }
      if (
        req.method === 'POST' &&
        pathname === `/api/v1/homes/${homes[0].id}/hub/devices/${id}/commands`
      ) {
        const { controller, itemId, value } = JSON.parse(text);
        commands.push([controller, itemId, value]);
        if (controller === 'sockets') await socketReply.promise;
        const item = controllers[controller]?.data.items.find(
          (row: WireObject) => row.id === itemId,
        );
        if (!item) return json({ status: 'rejected' });
        if (controller === 'lights' || controller === 'sockets') item.actual = value;
        else item.enabled = value;
        return json({ status: 'applied', deviceId: id, controller, itemId, value });
      }
      if (pathname.endsWith('/pult/settings')) {
        if (req.method === 'PUT') {
          const { baseRevision, temperatureSource, secondaryTemperatureSource } = JSON.parse(text);
          if (
            !pathname.includes(homes[0].id) ||
            baseRevision !== pult.revision ||
            temperatureSource?.deviceId !== id ||
            temperatureSource?.itemId !== 'window' ||
            secondaryTemperatureSource?.deviceId !== id ||
            secondaryTemperatureSource?.itemId !== 'garden'
          )
            errors.push('Incorrect temperature source or revision');
          pult = {
            revision: pult.revision + 1,
            temperatureSource: {
              ...temperatureSource,
              deviceName: device.name,
              itemName: 'Гостиная',
            },
            secondaryTemperatureSource: {
              ...secondaryTemperatureSource,
              deviceName: device.name,
              itemName: 'Улица',
            },
          };
        }
        return json(pult);
      }
      if (pathname.endsWith('/overview'))
        return json({
          ...(pathname.includes(homes[0].id) && { pult, houseSecurity }),
          cloud: { online: officeOnline || !pathname.includes(homes[2].id) },
          broker: { connected: true },
          devices: [device],
          scenes: { definitions: [], runs: [] },
        });
      const period = searchParams.get('period');
      const n = period === 'day' ? 24 : 168,
        end = Date.now();
      const at = (i: number) => new Date(end - (n - i) * 3600000).toISOString();
      const history = { period, from: at(0), to: at(n) };
      if (pathname.endsWith('/runtime/history'))
        return json({
          ...history,
          outputs: [
            {
              kind: 'lights',
              id: 'hall',
              name: 'Бра',
              onMs: 7200000,
              observedMs: 14400000,
              starts: 3,
            },
          ],
        });
      if (pathname.endsWith('/connection-history'))
        return json({
          ...history,
          devices: [device],
          outages: [{ deviceId: id, offlineAt: at(9), onlineAt: at(11) }],
        });
      if (pathname.endsWith('/history')) {
        if (pathname.includes('/meteo/')) meteoHistory.push(pathname.split('/').at(-2)!);
        if (pathname.includes('/thermostats/')) {
          const zone = pathname.split('/').at(-2)!;
          const firstAirRequest = zone === 'air' && !thermostatHistory.includes(zone);
          thermostatHistory.push(zone);
          if (firstAirRequest) {
            await airHistoryReply.promise;
            return res.writeHead(503, { 'Content-Type': 'application/json' }).end('{}');
          }
          if (delayedHistory) await delayedHistory.promise;
        }
        const points = Array.from({ length: n + 1 }, (_, i) => ({
          at: at(i),
          hour: at(i),
          temperatureC: pathname.includes('meteo') ? 22 + Math.cos(i / 3) : 24 + Math.sin(i / 2),
          humidityPct: null,
          boilerSupplyC: 55 + Math.sin(i),
          floor: [],
        }));
        const intervals = [
          {
            from: at(1),
            to: at(10),
            boilerOn: true,
            pumpOn: false,
            phases: [true, true, true],
            relayOn: true,
          },
          {
            from: at(10),
            to: at(12),
            boilerOn: false,
            pumpOn: true,
            phases: [true, false, null],
            relayOn: false,
          },
        ];
        return json({ ...history, points, intervals, sampleIntervalMs: 3600000, circuits: [] });
      }
      return json({ ok: true });
    });
    await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
    const origin = 'https://127.0.0.1:' + (server.address() as import('node:net').AddressInfo).port;
    const args = process.env.HOME_TEST_EXECUTABLE
      ? ['--user-data-dir=' + dir]
      : ['.', '--user-data-dir=' + dir];
    app = await _electron.launch({
      executablePath: process.env.HOME_TEST_EXECUTABLE || require('electron'),
      args,
      cwd: root,
    });
    const p = await app.firstWindow();
    p.setDefaultTimeout(7500);
    if (process.env.HOME_TEST_EXECUTABLE) {
      // A packaged build can offer a newer release during the smoke test.
      const later = p.locator('#updates[open] [data-update="close"]').filter({ hasText: 'Позже' });
      await p.addLocatorHandler(later, () => later.click());
    }
    p.on('pageerror', (e) => errors.push(e.message));
    await app.evaluate(
      ({ app }, { dir, cert }) => {
        app.setPath('downloads', dir);
        process.getBuiltinModule('tls').setDefaultCACertificates([cert]);
      },
      { dir, cert },
    );
    const shot = async (label: string) => {
      await p.screenshot({
        path: join(root, '.artifacts', 'home-' + label + '.png'),
        scale: 'css',
      });
    };
    const action = (name: string) => p.locator('[data-action="' + name + '"]').click();
    const field = (name: string, value: string) =>
      p.locator('dialog[open] [name="' + name + '"]').fill(value);
    const submit = () => p.locator('dialog[open] [type=submit]').click();
    const logout = async () => {
      await action('profile');
      await action('logout');
      await p.locator('#login').waitFor();
    };
    const remember = p.locator('#login [name=remember]');
    const restore = p.locator('#login [name=restore]');
    await remember.uncheck();
    await expect(restore).toBeDisabled();
    await expect(restore).not.toBeChecked();
    await remember.check();
    await expect(restore).toBeEnabled();
    await expect(restore).toBeChecked();
    await p.locator('#login [name=origin]').fill(origin);
    await expect(p.locator('#login [name=username]')).toHaveValue('admin');
    await expect(p.locator('#login [name=password]')).toHaveValue('');
    await shot('first-login');
    await p.locator('#login [type=submit]').click();
    await expect(p.getByRole('dialog', { name: 'Установите пароль' })).toBeVisible();
    await shot('initial-password');
    await p.keyboard.press('Escape');
    await expect(p.locator('#login [type=submit]')).toBeEnabled();
    await expect(p.locator('#login [name=username]')).toHaveValue('admin');
    await p.locator('#login [type=submit]').click();
    await expect(p.getByRole('dialog', { name: 'Установите пароль' })).toBeVisible();
    await field('password', 'sampleSecret1');
    await field('repeat', 'sampleSecret2');
    await submit();
    await expect(p.locator('dialog[open] [role=alert]')).toHaveText('Пароли не совпадают.');
    assert.equal(credentials.length, 0);
    await field('repeat', 'sampleSecret1');
    await submit();
    await expect(p.getByText('Нет доступных домов')).toBeVisible();
    assert.deepEqual(credentials, [{ currentPassword: '', password: 'sampleSecret1' }]);
    const photo = p.locator('[data-action=profile] .avatar img');
    const editor = p.locator('#dialog [data-profile-avatar]');
    const sample = {
      name: 'profile.png',
      mimeType: 'image/png',
      buffer: await p.locator('.top .brand img').screenshot(),
    };
    await action('profile');
    await editor.locator('input[type=file]').setInputFiles(sample);
    await expect(editor.locator('.avatar-editor-preview img')).toHaveJSProperty(
      'naturalWidth',
      256,
    );
    await editor.locator('[data-avatar-cancel]').click();
    assert.equal(avatars.size, 0);
    await editor.locator('input[type=file]').setInputFiles(sample);
    await editor.locator('[data-avatar-save]').click();
    await expect(photo).toHaveJSProperty('naturalWidth', 256);
    await shot('profile-avatar');
    await p.keyboard.press('Escape');
    await logout();
    visibleHomes = homes;
    await remember.uncheck();
    await p.locator('#login [name=origin]').fill(origin);
    await p.locator('#login [type=submit]').click();
    await expect(p.locator('#login [role=alert]')).toContainText('Проверьте логин');
    await expect(p.getByRole('dialog', { name: 'Установите пароль' })).toHaveCount(0);
    await p.locator('#login [name=password]').fill('sampleSecret1');
    await p.locator('#login [type=submit]').click();
    await expect(p.locator('.object-state.mint')).toHaveCount(2);
    await expect(photo).toHaveAttribute('src', 'data:image/jpeg;base64,' + avatars.get(user.id));
    const office = p.locator(`[data-object="${homes[2].id}"]`);
    await expect(office.locator('.object-state')).toHaveText('Нет связи');
    await expect(office.locator('img')).toHaveCSS('filter', 'grayscale(1)');
    await expect(p.locator('.object-image:has(.mint) img').first()).toHaveCSS('filter', 'none');
    await shot('objects');
    officeOnline = true;
    await action('refresh');
    await expect(office.locator('img')).toHaveCSS('filter', 'none');
    officeOnline = false;
    await action('refresh');
    await expect(office.locator('img')).toHaveCSS('filter', 'grayscale(1)');
    await office.click();
    await expect(p.locator('.hero .house')).toHaveCSS('filter', 'grayscale(1)');
    await action('homes');
    await expect(p.getByRole('heading', { name: 'Мои дома' })).toBeVisible();
    await expect(p.locator('#dialog')).not.toBeVisible();
    await expect(p.locator('.objects-grid .object-card')).toHaveCount(homes.length);
    await expect(office.locator('img')).toHaveCSS('filter', 'grayscale(1)');
    await p.locator(`[data-object="${homes[0].id}"]`).click();
    await expect(p.locator('.hero .house')).toHaveCSS('filter', 'none');
    const reading = p.locator('[data-pult-temperature=primary] [data-pult-temperature-value]');
    const outside = p.locator('[data-pult-temperature=secondary] [data-pult-temperature-value]');
    const shield = p.locator('.hero [data-action=security]');
    await expect(shield).toContainText('Под охраной');
    await expect(reading).toHaveText('Не выбран');
    await expect(outside).toHaveText('Не выбран');
    await p.locator('[data-action=temperature][data-slot=secondary]').click();
    await p.locator('[data-pult-temperature-device]').selectOption(id);
    await p.locator('[data-pult-temperature-sensor]').selectOption('window');
    await p.locator('[data-pult-temperature-device-secondary]').selectOption(id);
    await p.locator('[data-pult-temperature-sensor-secondary]').selectOption('garden');
    await shot('temperature');
    await p.locator('[data-pult-temperature-save]').click();
    await expect(reading).toContainText('22,0');
    await expect(outside).toContainText('-12,5');
    const humidity = p.locator('.hero [data-pult-temperature-humidity]');
    await expect(humidity).toHaveText(['47 %', '82 %']);
    await expect(humidity.first()).toHaveCSS('color', 'rgb(119, 197, 250)');
    assert.equal(pult.revision, 2);
    await expect(p.locator('#toast')).toBeHidden();
    await shot('two-temperatures');
    const [windowWidth, windowHeight] = await app.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows()[0].getContentSize(),
    );
    for (const [width, height] of [
      [1040, 710],
      [windowWidth, windowHeight],
    ]) {
      await app.evaluate(
        ({ BrowserWindow }, size) =>
          BrowserWindow.getAllWindows()[0].setContentSize(size[0], size[1]),
        [width, height],
      );
      await expect.poll(() => p.evaluate(() => window.innerWidth)).toBe(width);
      await expect
        .poll(() =>
          humidity.evaluateAll((rows) =>
            rows.map((row) => {
              const value = row
                .parentElement!.querySelector('[data-pult-temperature-value]')!
                .getBoundingClientRect();
              const box = row.getBoundingClientRect();
              return (
                box.top >= value.bottom &&
                box.bottom <= row.closest('.hero')!.getBoundingClientRect().bottom
              );
            }),
          ),
        )
        .toEqual([true, true]);
      await expect
        .poll(() =>
          p
            .locator('.temperature-heading button span')
            .evaluateAll((labels) => labels.map((label) => label.scrollWidth <= label.clientWidth)),
        )
        .toEqual([true, true]);
      if (width === 1040) await shot('two-temperatures-narrow');
    }
    const [living, garden] = controllers.meteo.data.items;
    delete garden.humidityPct;
    await action('refresh');
    await expect(humidity).toHaveText(['47 %']);
    await expect(outside).toContainText('-12,5');
    await shot('temperature-one-humidity');
    living.humidityPct = null;
    garden.humidityPct = 0;
    await action('refresh');
    await expect(humidity).toHaveText(['0 %']);
    await expect(
      p.locator('[data-pult-temperature=secondary] [data-pult-temperature-humidity]'),
    ).toHaveText('0 %');
    living.humidityPct = 47;
    garden.humidityPct = 82;
    for (const [slot, sensor] of [
      ['primary', 'window'],
      ['secondary', 'garden'],
    ]) {
      await p.locator(`[data-action=temperature-chart][data-slot=${slot}]`).click();
      await expect(p.locator('.meteo-history-dialog .meteo-history-caption')).toBeVisible();
      await expect.poll(() => meteoHistory.at(-1)).toBe(sensor);
      await p.locator('.meteo-history-dialog button').first().click();
    }
    const resume = () => p.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
    Object.assign(device, { management: { supported: true, busy: false } });
    await resume();
    // A live dashboard must not leave the detail dialog reporting a dry, open valve.
    await p.locator('[data-filter="Контроль"]').click();
    await p.locator('.pult-kind-leaks .pult-tile-source').click();
    const details = p.locator('#dialog[open]');
    const leak = controllers.leaks.data.items[0];
    await expect(details).toContainText('Сухо');
    await expect(details).toContainText('Открыт');
    const closeValve = details.locator('[data-valve=close]');
    await expect(closeValve).toBeEnabled();
    await closeValve.focus();
    leak.sensors[0].wet = true;
    leak.valveOpen = false;
    await resume();
    await expect(p.locator('.pult-kind-leaks')).toContainText('Обнаружена протечка');
    await expect(details).toContainText('Протечка');
    await expect(details).toContainText('Закрыт');
    await expect(closeValve).toBeFocused();
    const openValve = details.locator('[data-valve=open]');
    await expect(openValve).toBeDisabled();
    // The alarm dialog looks identical after reboot. Use humidity to observe the new poll.
    device.bootId = 'boot-after-leak';
    living.humidityPct = 48;
    await resume();
    await expect(humidity).toHaveText(['48 %', '82 %']);
    await expect(closeValve).toBeFocused();
    await closeValve.click();
    await expect(p.locator('#toast')).toHaveText('Вода перекрыта');
    assert.deepEqual(valveCommands, [{ id: 'tap', open: false, expectedBootId: device.bootId }]);
    living.humidityPct = 47;
    await p.locator('.pult-kind-leaks .pult-tile-source').click();
    await expect(details).toContainText('Протечка');
    leak.sensors[0].wet = false;
    await resume();
    await expect(openValve).toBeEnabled();
    controllers.leaks.fresh = false;
    await resume();
    await expect(details).toContainText('Нет связи');
    await expect(details).not.toContainText('Закрыт');
    await expect(openValve).toBeDisabled();
    await expect(closeValve).toBeDisabled();
    controllers.leaks.fresh = true;
    controllers.leaks.data.items = [];
    await resume();
    await expect(details).toHaveCount(0);
    leak.sensors[0].wet = false;
    leak.valveOpen = true;
    controllers.leaks.data.items = [leak];
    await p.locator('[data-filter="Все"]').click();
    await action('refresh');
    await expect(p.locator('.toolbar h2 b')).toHaveText('8');
    // A room rename and removal of the final light invalidate both active filters.
    await p.locator('#room').selectOption(device.room);
    await p.locator('[data-filter="Свет"]').click();
    await expect(p.locator('.toolbar h2 b')).toHaveText('1');
    const lights = controllers.lights.data.items;
    controllers.lights.data.items = [];
    device.room = 'Зал';
    await resume();
    await expect(p.locator('#room option[value="Зал"]')).toHaveCount(1);
    await expect(p.locator('#room')).toHaveValue('');
    await expect(p.locator('.toolbar h2 b')).toHaveText('7');
    await expect(p.locator('[data-filter="Все"]')).toHaveAttribute('aria-pressed', 'true');
    controllers.lights.data.items = lights;
    device.room = 'Гостиная';
    await resume();
    await expect(p.locator('.toolbar h2 b')).toHaveText('8');
    const roomPicker = await p.locator('#room').elementHandle();
    houseSecurity.desiredArmed = false;
    guard.status = 'pending';
    controllers.meteo.data.items[0].temperatureC = 23.5;
    await expect(reading).toContainText('23,5', { timeout: 4500 });
    await expect(shield).toContainText('Проверьте охрану');
    assert.ok(await roomPicker.evaluate((el) => el.isConnected));
    controllers.meteo.fresh = false;
    await expect(reading).toHaveText('Нет свежих данных', { timeout: 4500 });
    await expect(humidity).toHaveCount(0);
    controllers.meteo.fresh = true;
    controllers.meteo.data.items[0].temperatureC = 22;
    await p.locator('nav [data-tab=objects]').click();
    await expect(p.locator('.object-state.mint')).toHaveCount(2);
    const lake = p.locator(`[data-object="${homes[0].id}"]`);
    await expect(lake).toContainText('Проверить');
    await expect(lake.locator('.object-temperature')).toHaveText(['Гостиная', 'Улица']);
    await expect(lake).toContainText('-12,5 °C');
    guard.status = 'confirmed';
    guard.actualArmed = controllers.security.data.armed = false;
    await action('refresh');
    await expect(lake).toContainText('Снята');
    for (const width of [1040, 1150, 1191, 1230, 1301, 1344, 1480, 1531, 1600, 1661, 1740]) {
      await app.evaluate(
        ({ BrowserWindow }, w) => BrowserWindow.getAllWindows()[0].setContentSize(w, 780),
        width,
      );
      await expect
        .poll(() =>
          p.evaluate(() => {
            const header = document.querySelector('.top .wrap');
            return header!.scrollWidth - header!.clientWidth;
          }),
        )
        .toBeLessThan(3);
    }
    await app.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows()[0].setContentSize(1344, 825),
    );
    await p.locator('nav [data-tab=admin]').click();
    const ownCard = p.locator('[data-admin-user="' + user.id + '"]');
    await expect(ownCard.locator('.person-avatar img')).toBeVisible();
    const otherCard = p.locator('[data-admin-user="' + otherAdmin.id + '"]');
    await otherCard.locator('.person-avatar').click();
    await otherCard.locator('input[type=file]').setInputFiles(sample);
    await otherCard.locator('[data-avatar-save]').click();
    await expect(otherCard.locator('.person-avatar img')).toBeVisible();
    assert.equal(avatars.size, 2);
    await otherCard.locator('.person-avatar').click();
    const change = p.getByRole('button', { name: 'Изменить пароль', exact: true });
    await expect(change).toHaveCount(1);
    await expect(ownCard.locator('[aria-haspopup=dialog]')).toBeVisible();
    const draft = ownCard.getByLabel('Получать уведомления в облаке');
    await draft.uncheck();
    await change.click();
    const passwordForm = p.locator('dialog.admin-password');
    await expect(passwordForm.locator('[name=code]')).toHaveCount(0);
    await shot('admin-password');
    await passwordForm.locator('[name=currentPassword]').fill('wrong');
    await p.keyboard.press('Escape');
    await expect(change).toBeFocused();
    await change.click();
    await expect(passwordForm.locator('[name=currentPassword]')).toHaveValue('');
    await passwordForm.locator('[name=currentPassword]').fill('wrong');
    await passwordForm.locator('[name=password]').fill('sampleSecret2');
    await passwordForm.locator('[name=repeatPassword]').fill('sampleSecret3');
    await passwordForm.locator('[type=submit]').click();
    await expect(passwordForm.getByRole('alert')).toHaveText('Пароли не совпадают.');
    assert.equal(credentials.length, 1);
    await passwordForm.locator('[name=repeatPassword]').fill('sampleSecret2');
    await passwordForm.locator('[type=submit]').click();
    await expect(passwordForm.getByRole('alert')).toContainText('текущий пароль');
    await passwordForm.locator('[name=currentPassword]').fill('sampleSecret1');
    await passwordForm.locator('[type=submit]').click();
    await expect(passwordForm).toHaveCount(0);
    await expect(p.locator('.notice.success')).toContainText('Пароль изменён');
    assert.equal(credentials.length, 3);
    assert.deepEqual(credentials.at(-1), {
      currentPassword: 'sampleSecret1',
      password: 'sampleSecret2',
    });
    await expect(draft).not.toBeChecked();
    const monitor = p.locator('[data-admin-section=monitoring]');
    await expect(monitor).toBeVisible();
    assert.equal(metrics.length, 0);
    await monitor.click();
    const cpu = p.locator('.system-monitor [data-resource=cpuPercent] .monitor-number');
    await expect(cpu).toContainText('31');
    assert.equal(metrics.at(-1), '/api/v1/system/metrics?period=live');
    await expect(p.getByRole('button', { name: 'Сейчас', exact: true })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    await p.getByLabel('Источник данных').selectOption(homes[1].id);
    await expect(cpu).toContainText('64');
    const hubMetrics = '/api/v1/homes/' + homes[1].id + '/hub/system/metrics?period=';
    assert.equal(metrics.at(-1), hubMetrics + 'live');
    hubCpu = 57;
    await expect(cpu).toContainText('57', { timeout: 4500 });
    await expect(p.locator('.monitor-io [data-resource=writeBps] .monitor-line')).toHaveCSS(
      'stroke-dasharray',
      'none',
    );
    await shot('monitoring');
    await p.getByRole('button', { name: 'Неделя', exact: true }).click();
    await expect.poll(() => metrics.at(-1)).toBe(hubMetrics + 'week');
    await expect(cpu).toContainText('57');
    await p.locator('nav [data-tab=analytics]').click();
    await expect(p.locator('.plot-legend span')).toHaveCount(3);
    await shot('analytics');
    await p.locator('[data-period=week]').click();
    await expect(p.locator('.plot-legend span')).toHaveCount(3);
    for (const [category, count] of [
      ['runtime', 3],
      ['heating', 2],
      ['connection', 1],
      ['power', 3],
    ] as const) {
      await p.locator('[data-category=' + category + ']').click();
      await expect(p.locator('.report-lane')).toHaveCount(count);
      if (category === 'runtime') {
        await expect(p.locator('.report-total')).toContainText('Включений · 3');
        await expect(p.locator('.report-total')).toContainText('50,0 %');
        await shot('runtime');
      }
    }
    await expect(p.locator('.report-lane').nth(1)).toContainText('2 ч');
    await action('export');
    await expect
      .poll(async () => (await fs.readdir(dir)).some((f) => f.endsWith('.csv')))
      .toBe(true);
    await action('profile');
    await editor.locator('[data-avatar-remove]').click();
    await editor.locator('[data-avatar-save]').click();
    await expect(photo).toHaveCount(0);
    assert.deepEqual([...avatars.keys()], [otherAdmin.id]);
    await action('settings');
    await expect(p.locator('dialog[open] [name=restore]')).toBeDisabled();
    await p.locator('select[name=sound]').selectOption('pulse');
    await shot('preferences');
    await submit();
    await expect
      .poll(() => p.evaluate(async () => (await window.homeCloud.settings()).sound))
      .toBe('pulse');
    await action('profile');
    await action('invite');
    await field('link', origin + '/?invite=' + 'i'.repeat(43));
    await submit();
    await p.getByText('Принять приглашение', { exact: true }).last().click();
    await expect(p.locator('.overview')).toBeVisible();
    const radiator = p.locator('.pult-kind-thermostats [data-icon="heating"]');
    const amber = 'rgb(242, 204, 132)';
    const muted = 'rgb(161, 172, 185)';
    await expect(radiator.locator('rect')).toHaveCSS('stroke', amber);
    await expect(radiator.locator('.heat-waves')).toHaveCSS('stroke', amber);
    // The PLC requested OFF, but the relay still reports ON.
    controllers.thermostats.data.items[0].state = false;
    await action('refresh');
    await expect(p.locator('.pult-kind-thermostats .pult-tile-state')).toHaveText(
      'Ошибка термостата',
    );
    await expect(radiator.locator('rect')).toHaveCSS('stroke', muted);
    await expect(radiator.locator('.heat-waves')).toHaveCSS('stroke', muted);
    assert.ok(joined);
    await logout();
    await action('setup');
    await field('origin', origin);
    await field('setupKey', 'test-key');
    await field('name', user.name);
    await field('email', 'user@example.org');
    await field('password', 'sampleSecret1');
    await field('repeat', 'sampleSecret1');
    await submit();
    await expect(p.locator('.object-state.mint')).toHaveCount(2);
    assert.ok(created);
    visibleHomes = homes.slice(0, 1);
    await action('refresh');
    await expect(p.locator('.object-card')).toHaveCount(1);
    await lake.click();
    await expect(p.locator('.choose-home')).toHaveText(homes[0].name);
    await action('homes');
    await expect(p.getByRole('heading', { name: 'Мои дома' })).toBeVisible();
    await expect(p.locator('.object-card')).toHaveCount(1);
    await expect(p.locator('#dialog')).not.toBeVisible();
    await action('refresh');
    await expect(lake.locator('.object-state')).toHaveText('На связи');
    await shot('single-object');
    for (const [kind, name] of [
      ['sockets', 'Телевизор'],
      ['tanks', 'Бак'],
      ['irrigation', 'Газон'],
    ]) {
      controllers[kind] = {
        fresh: true,
        data: {
          revision: 1,
          enabled: true,
          items: [{ id: kind, name, enabled: true, available: true, actual: false }],
        },
      };
    }
    Object.assign(controllers.tanks.data.items[0], {
      levelPct: 67,
      levelsWet: [true, true, false],
    });
    Object.assign(controllers.irrigation.data.items[0], { tankId: '', waterAvailable: null });
    // Regulation stays enabled while the heating relay is idle.
    controllers.thermostats.data.items[0].actual = false;
    await lake.click();
    await expect(p.locator('.overview')).toBeVisible();
    // Use the signed-in cloud path. Preview mode already skips the confirmation dialog.
    for (const [category, kind, itemId, value] of [
      ['Розетки', 'sockets', 'sockets', true],
      ['Свет', 'lights', 'hall', false],
      ['Климат', 'thermostats', 'floor', false],
      ['Вода', 'tanks', 'tanks', false],
      ['Вода', 'irrigation', 'irrigation', false],
    ] as const) {
      await p.locator(`[data-filter="${category}"]`).click();
      const toggle = p.locator(`[data-controller-kind="${kind}"] [data-pult-command]`);
      const dashboard = await p.evaluateHandle(() => [
        ...document.querySelectorAll('.top, .overview, #room, .devices, .devices .pult-tile'),
      ]);
      if (kind === 'tanks') {
        const tank = toggle.locator('.tank-cylinder');
        await expect(tank).toHaveCSS('width', '60px');
        await expect(tank).toHaveCSS('height', '60px');
        await expect(tank.locator('[data-tank-sensor][data-state="wet"]')).toHaveCount(2);
        await expect(tank.locator('[data-tank-sensor="2"]')).toHaveAttribute('data-state', 'dry');
      }
      if (kind === 'irrigation') {
        await expect(toggle.locator('.irrigation-symbol')).toHaveCSS('width', '60px');
        await expect(toggle.locator('.irrigation-symbol')).toHaveCSS('height', '60px');
        const water = toggle.locator('.irrigation-symbol path[stroke]');
        await expect(water).toHaveCSS('stroke', 'rgb(119, 197, 250)');
        await expect(water).toHaveAttribute('d', /M12 15v-3/);
        await shot('irrigation');
      }
      if (kind === 'thermostats') {
        const power = toggle.locator('.pult-tile-power');
        await expect(power).toHaveCSS('background-color', 'rgb(131, 229, 193)');
        await expect(toggle.locator('.pult-tile-state')).toContainText('Поддержание');
        await expect(radiator.locator('rect')).toHaveCSS('stroke', amber);
        await expect(radiator.locator('.heat-waves')).toHaveCSS('stroke', muted);
        await p.locator('.pult-kind-thermostats .pult-tile-source').click();
        const detail = p.locator('#dialog .big-symbol [data-icon="underfloor"]');
        await expect(detail.locator('path').first()).toHaveCSS('stroke', 'rgb(255, 204, 128)');
        await expect(detail.locator('.heat-waves')).toHaveCSS('stroke', muted);
        await p.keyboard.press('Escape');
        await expect(toggle.locator('[data-pult-reading]')).toContainText('24');
        await expect(toggle.locator('[data-pult-setpoint]')).toContainText('25');
        await power.click();
        await expect(power).not.toHaveCSS('background-color', 'rgb(131, 229, 193)');
        await expect(radiator.locator('rect')).toHaveCSS('stroke', muted);
        await expect(radiator.locator('.heat-waves')).toHaveCSS('stroke', muted);
      } else await toggle.click();
      if (kind === 'sockets') {
        // Hold the response so even a single frame of dashboard dimming is detectable.
        try {
          await expect(toggle).toHaveAttribute('aria-busy', 'true');
          await expect(p.locator('#app')).toHaveCSS('opacity', '1');
        } finally {
          socketReply.resolve();
        }
      }
      await expect(p.locator('#dialog')).toBeHidden();
      await expect(toggle).toHaveAttribute('aria-pressed', String(value));
      if (kind === 'irrigation') {
        const sprinkler = toggle.locator('.irrigation-symbol');
        const color = await sprinkler.evaluate((el) => getComputedStyle(el).color);
        await expect(sprinkler.locator('path[stroke]')).toHaveCSS('stroke', color);
      }
      if (kind === 'tanks')
        await expect(toggle.locator('[data-tank-sensor][data-state="unknown"]')).toHaveCount(3);
      assert.ok(await dashboard.evaluate((nodes) => nodes.every((node) => node.isConnected)), kind);
      await dashboard.dispose();
      assert.deepEqual(commands.splice(0), [[kind, itemId, value]]);
    }
    await expect(p.locator('#toast')).toHaveText('Состояние изменено');
    // Resume without forcing a history reload, well inside the normal one-minute cache lifetime.
    const zones = controllers.thermostats.data;
    const floor = zones.items[0];
    zones.revision = 1;
    await p.locator('nav [data-tab=thermo]').click();
    await expect(p.locator('[data-zone$="/floor"]')).toHaveAttribute('aria-pressed', 'true');
    await expect(p.locator('.climate-status')).toHaveText('Выключен');
    await expect(p.locator('.climate-icon path').first()).toHaveCSS('stroke', muted);
    await expect(p.locator('.climate-icon .heat-waves')).toHaveCSS('stroke', muted);
    await expect(p.locator('.climate-plot')).toBeVisible();
    await expect(p.locator('.climate-adjust strong')).toHaveText('25 °C');
    assert.equal(thermostatHistory.at(-1), 'floor');
    const air = {
      ...floor,
      id: 'air',
      name: 'Воздух',
      setpointC: 20,
      enabled: true,
      relayId: 'rly-0/3',
    };
    zones.items = [air];
    await resume();
    // The displayed setpoint and its controls must switch together before history arrives.
    try {
      await expect.poll(() => thermostatHistory.at(-1)).toBe('air');
      await expect(p.locator('[data-zone$="/air"]')).toHaveAttribute('aria-pressed', 'true');
      await expect(p.locator('.climate-icon rect')).toHaveCSS('stroke', 'rgb(255, 204, 128)');
      await expect(p.locator('.climate-icon .heat-waves')).toHaveCSS('stroke', muted);
      await expect(p.locator('.climate-plot')).toHaveCount(0);
      await expect(p.locator('.climate-adjust strong')).toHaveText('20 °C');
      await p.locator('[data-adjust="1"]').click();
      await expect(p.locator('#dialog p')).toContainText('Воздух');
      await expect(p.locator('#dialog .stepper strong')).toHaveText('21 °C');
      await p.locator('#dialog [data-step="-1"]').click();
      await expect(p.locator('#dialog .stepper strong')).toHaveText('20 °C');
      await p.keyboard.press('Escape');
    } finally {
      airHistoryReply.resolve();
    }
    await expect(p.getByText('История недоступна')).toBeVisible();
    await expect(p.locator('.climate-adjust strong')).toHaveText('20 °C');
    zones.items = [];
    await resume();
    await expect(p.getByText('В этом доме нет термостатов')).toBeVisible();
    const count = thermostatHistory.length;
    zones.items = [air];
    await resume();
    await expect(p.locator('[data-zone$="/air"]')).toHaveAttribute('aria-pressed', 'true');
    await expect(p.locator('.climate-plot')).toBeVisible();
    assert.equal(thermostatHistory.length, count + 1);
    // The label, zone ID and setpoint are unchanged. Only the displayed command binding is old.
    for (const step of [1, -1]) {
      if (step === 1) {
        zones.revision++;
        air.relayId = 'rly-0/4';
      } else device.bootId = 'another-boot';
      const before = thermostatHistory.length;
      delayedHistory = Promise.withResolvers<void>();
      try {
        await action('refresh');
        await expect.poll(() => thermostatHistory.length).toBe(before + 1);
        const button = p.locator(`[data-adjust="${step}"]`);
        await button.click();
        await expect(p.locator('#dialog[open]')).toHaveCount(0);
        await expect(p.locator('#toast')).toContainText('Настройки термостата изменились');
        // The rejected click refreshes the controls even if history is still unavailable.
        await button.click();
        await expect(p.locator('#dialog .stepper strong')).toHaveText(`${20 + step} °C`);
        await p.keyboard.press('Escape');
      } finally {
        delayedHistory.resolve();
        delayedHistory = undefined;
      }
    }
    await logout();
    assert.deepEqual(errors, []);
    console.log(
      'Home setup, account, invitation, settings, overview, device toggles, thermostat history, live temperature, monitoring, reports and CSV passed.',
    );
  } finally {
    await app?.close();
    server?.close();
    server?.closeAllConnections();
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 3 });
  }
}
/** @brief Launch an isolated Electron session and release test resources on exit. */
run().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
