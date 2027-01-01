/** @file Reply keyboards preserve identity, honest freshness and explicit no-retry PLC actions. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { formatTelegramMessage } from '../shared/telegram-format.js';
import type { DeviceMonitoringView } from '../shared/monitoring.js';
import type { EngineSnapshot } from '../src/engine-types.js';
import type { CommandView, SceneRun } from '../shared/types.js';
import { TelegramMenu, type TelegramActions } from '../server/telegram/menu.js';
import type { TelegramReply } from '../server/telegram/client.js';

const buttons = (reply: TelegramReply) => reply.reply_markup.keyboard!.flat();
/** @brief Create an isolated telegram menu fixture for this test. */
function fixture() {
  const snapshot: EngineSnapshot = {
    broker: { connected: true, error: null },
    commands: [],
    devices: [
      {
        id: 'fcplcn-one',
        name: 'Дом',
        room: '',
        boardId: 'board',
        firmwareVersion: 'test',
        online: true,
        status: 'online',
        bootId: 'boot-1',
        lastSeenAt: null,
        uptimeSec: 100,
        controllers: {
          sockets: {
            kind: 'sockets',
            fresh: true,
            receivedAt: '',
            data: {
              enabled: true,
              items: [
                { id: 'one', name: 'Розетка', actual: false, available: true },
                { id: 'two', name: 'Розетка', actual: false, available: true },
                { id: 'three', name: 'Контактор', actual: false, available: true },
              ],
            },
          },
          thermostats: {
            kind: 'thermostats',
            fresh: true,
            receivedAt: '',
            data: {
              enabled: true,
              items: [
                {
                  id: 'heat',
                  name: 'Котёл',
                  enabled: false,
                  actual: false,
                  available: false,
                  temperatureC: 99,
                  setpointC: 22,
                  hysteresisC: 1,
                  mode: 'heating',
                },
              ],
            },
          },
          security: {
            kind: 'security',
            fresh: true,
            receivedAt: '',
            data: {
              enabled: true,
              armed: false,
              readyToArm: true,
              phase: 'disarmed',
              items: [
                { id: 'door', name: 'Дверь', active: false, available: false, sensorType: 'reed' },
              ],
            },
          },
        },
      },
    ],
  };
  const calls: unknown[][] = [],
    runs: SceneRun[] = [];
  let result: CommandView['status'] = 'applied';
  const actions: TelegramActions = {
    snapshot: () => structuredClone(snapshot),
    scenes: () => ({ definitions: [], activeRun: null, runs }),
    async command(deviceId, kind, itemId, value) {
      calls.push([deviceId, kind, itemId, value]);
      if (result === 'applied' && kind === 'sockets') {
        const items = snapshot.devices[0].controllers.sockets!.data.items as Record<
          string,
          unknown
        >[];
        items.find((item) => item.id === itemId)!.actual = value;
      }
      return {
        id: 'command',
        deviceId,
        controller: kind,
        itemId,
        value,
        sequence: calls.length,
        status: result,
        createdAt: '',
        completedAt: '',
        error: null,
      };
    },
    runScene(id) {
      const run: SceneRun = {
        id,
        sceneId: id,
        name: id,
        status: 'completed',
        startedAt: '',
        completedAt: '',
        results: [],
      };
      runs.unshift(run);
      return run;
    },
  };
  return {
    snapshot,
    actions,
    calls,
    runs,
    setResult: (value: CommandView['status']) => {
      result = value;
    },
    menu: new TelegramMenu(actions, 0),
  };
}

/** @brief Build the device's socket entries for menu navigation tests. */
async function sockets(menu: TelegramMenu, chat = '42') {
  const root = await menu.handle(chat, '/start', () => true);
  const device = await menu.handle(
    chat,
    buttons(root).find((label) => label.startsWith('🏡'))!,
    () => true,
  );
  return menu.handle(
    chat,
    buttons(device).find((label) => label.includes('Розетки'))!,
    () => true,
  );
}

const cameraId = (index: number) =>
  `01234567-1234-4234-8234-${index.toString(16).padStart(12, '0')}`;
const cameraJpeg = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);

test('Telegram paginates camera names and binds snapshot buttons to the selected camera ID', async () => {
  const f = fixture();
  const press = (label: string, chat = '42') => f.menu.handle(chat, label, () => true);
  assert.ok(!buttons(await press('/start')).includes('📷 Камеры'));

  const name = 'Вход <двор>';
  const duplicate = { id: cameraId(1), name };
  const selected = { id: cameraId(2), name };
  let catalog = [
    duplicate,
    selected,
    ...Array.from({ length: 13 }, (_, index) => ({
      id: cameraId(index + 3),
      name: `Камера ${String(index + 1).padStart(2, '0')}`,
    })),
  ];
  const captured: string[] = [];
  f.actions.cameras = async () => catalog;
  f.actions.cameraSnapshot = async (id) => {
    captured.push(id);
    return cameraJpeg;
  };

  assert.ok(buttons(await press('/start')).includes('📷 Камеры'));
  const first = await press('📷 Камеры');
  assert.match(first.text, /Страница 1\/2/);
  assert.equal(buttons(first).filter((label) => /^📷 (?:Вход|Камера \d)/.test(label)).length, 12);
  const second = await press('Следующие ▶️');
  assert.match(second.text, /Страница 2\/2/);
  assert.ok(buttons(second).some((label) => label.startsWith('📷 Камера 13')));
  const returned = await press('◀️ Предыдущие');
  const choices = buttons(returned).filter((label) => label.startsWith('📷 ' + name));
  assert.equal(choices.length, 2);
  assert.notEqual(choices[0], choices[1]);
  assert.equal(captured.length, 0, 'Browsing does not take a snapshot');
  assert.equal((await press(choices[1], '99')).cameraPhoto, undefined);
  assert.equal(captured.length, 0, 'A menu button belongs to the chat that opened it');

  const reply = await press(choices[1]);
  assert.deepEqual(captured, [selected.id]);
  assert.deepEqual(reply.cameraPhoto, { photo: cameraJpeg, caption: '📷 ' + name });
  assert.ok(buttons(reply).includes(choices[1]), 'A new press can request a fresh frame');

  catalog = [{ id: cameraId(20), name }, ...catalog.slice(1)];
  const refreshed = await press('🔄 Обновить');
  assert.ok(!buttons(refreshed).includes(choices[0]));
  assert.equal((await press(choices[0])).cameraPhoto, undefined);
  assert.deepEqual(captured, [selected.id], 'The old button cannot select the replacement camera');
  assert.ok(buttons(await press('⬅️ Назад')).includes('📷 Камеры'));
});

test('Telegram keeps camera navigation usable when the list or snapshot is unavailable', async () => {
  const f = fixture();
  const name = 'Гараж';
  const id = cameraId(1);
  const secret = 'fixture-camera-password';
  let catalog: { id: string; name: string }[] | undefined;
  let allowed = true;
  let failSnapshot = true;
  const captured: string[] = [];
  const press = (label: string) => f.menu.handle('42', label, () => allowed);
  f.actions.cameras = async () => {
    if (!catalog) throw new Error(secret);
    return catalog;
  };
  f.actions.cameraSnapshot = async (id) => {
    captured.push(id);
    if (failSnapshot) throw new Error(secret);
    allowed = false;
    return cameraJpeg;
  };

  await press('/start');
  const offline = await press('📷 Камеры');
  assert.match(offline.text, /Не удалось получить список камер/);
  assert.ok(!offline.text.includes(secret));
  catalog = [];
  const empty = await press('🔄 Обновить');
  assert.match(empty.text, /Камеры пока не добавлены/);
  catalog = [{ id, name }];
  const available = await press('🔄 Обновить');
  const button = buttons(available).find((label) => label.startsWith('📷 ' + name));
  assert.ok(button);

  allowed = false;
  assert.equal((await press(button)).cameraPhoto, undefined);
  assert.equal(captured.length, 0);
  allowed = true;
  await press('/start');
  assert.ok(buttons(await press('📷 Камеры')).includes(button));
  const failed = await press(button);
  assert.equal(failed.cameraPhoto, undefined);
  assert.match(failed.text, /Не удалось получить снимок/);
  assert.ok(!failed.text.includes(secret));
  assert.ok(buttons(failed).includes(button));

  failSnapshot = false;
  const revoked = await press(button);
  assert.equal(revoked.cameraPhoto, undefined);
  assert.deepEqual(captured, [id, id], 'An in-flight frame is discarded after revocation');
});

test('Telegram exposes read-only phase, boiler, pump and floor readings on each PLC', async () => {
  const f = fixture();
  const device = f.snapshot.devices[0];
  const monitoring: Required<DeviceMonitoringView> = {
    power: {
      enabled: true,
      fresh: true,
      items: [
        { id: 'mains', name: 'Ввод <дом>', phasePresent: [true, false, null] },
        { id: 'garage', name: 'Гараж', phasePresent: [true] },
      ],
    },
    heating: {
      enabled: true,
      fresh: true,
      boilerAssigned: true,
      pumpAssigned: true,
      boilerActual: true,
      pumpActual: false,
      supplyTemperatureC: 52.3,
      returnTemperatureC: 44,
      pumpSupplyTemperatureC: 35,
      pumpReturnTemperatureC: null,
      floorTemperatures: [{ id: 'kitchen', name: 'Кухня', temperatureC: 22.8 }],
    },
  };
  device.monitoring = monitoring;
  const press = (label: string) => f.menu.handle('42', label, () => true);
  const home = await press('/start');
  const controllers = await press(buttons(home).find((label) => label.startsWith('🏡'))!);
  assert.ok(buttons(controllers).includes('⚡ Электричество'));
  assert.ok(buttons(controllers).includes('♨️ Отопление'));
  const power = await press('⚡ Электричество');
  assert.match(power.text, /Ввод &lt;дом&gt;/);
  assert.match(power.text, /L1: есть · L2: нет · L3: нет данных/);
  assert.match(power.text, /Гараж<\/b>\nПитание: есть/);

  monitoring.power.enabled = false;
  const disabled = await press('🔄 Обновить');
  assert.match(disabled.text, /модуль выключен/);
  assert.doesNotMatch(disabled.text, /L1: есть/);
  await press('⬅️ Назад');
  const heating = await press('♨️ Отопление');
  assert.match(heating.text, /Котёл: реле включено/);
  assert.match(heating.text, /Насос тёплого пола: реле выключено/);
  assert.match(heating.text, /Подача: 52,3 °C · Обратка: 44 °C/);
  assert.match(heating.text, /Подача: 35 °C · Обратка: —/);
  assert.match(heating.text, /Кухня: 22,8 °C/);

  monitoring.heating.fresh = false;
  const stale = await press('🔄 Обновить');
  assert.match(stale.text, /данные устарели/);
  assert.doesNotMatch(stale.text, /52,3|22,8|реле включено/);
  assert.deepEqual(f.calls, []);
});

test('boiler protection details use read-only management and discard a replaced PLC connection', async () => {
  const f = fixture();
  const device = f.snapshot.devices[0];
  device.monitoring = {
    heating: {
      enabled: true,
      fresh: true,
      boilerAssigned: true,
      pumpAssigned: true,
      boilerActual: null,
      pumpActual: null,
    },
  };
  device.management = { version: 1, sequence: 0, supported: true, busy: false };
  device.connectionGeneration = 10;
  const serviceCalls: unknown[][] = [];
  let reconnect = false;
  f.actions.service = async (...args) => {
    serviceCalls.push(args);
    if (reconnect) device.connectionGeneration = 11;
    return {
      status: 200,
      data: {
        enabled: true,
        boilerProtectionState: 'power-off',
        boilerProtectionAlarm: false,
        boilerProtectionRestartState: 'attempted',
        boilerProtectionRestartOutcome: 'relay-cycle-confirmed',
        boilerProtection: { targetC: 55, deltaC: 5, restart: true, notify: true },
        supplyTemperatureC: 42,
      },
    };
  };
  const press = (label: string) => f.menu.handle('42', label, () => true);
  const home = await press('/start');
  await press(buttons(home).find((label) => label.startsWith('🏡'))!);
  const heating = await press('♨️ Отопление');
  assert.ok(buttons(heating).includes('🛡 Защита котла'));
  const protection = await press('🛡 Защита котла');
  assert.match(protection.text, /нет питания на линии котла/);
  assert.match(protection.text, /Температура подачи: 42 °C/);
  assert.match(protection.text, /Порог тревоги: 50 °C/);
  assert.match(protection.text, /Результат перезапуска: переключение реле подтверждено/);
  assert.deepEqual(serviceCalls, [['fcplcn-one', 'GET', '/controllers/heating']]);

  reconnect = true;
  const stale = await press('🔄 Обновить');
  assert.match(stale.text, /Нет свежих данных о защите котла/);
  assert.doesNotMatch(stale.text, /42 °C|50 °C/);
  assert.deepEqual(f.calls, []);
  const back = await press('⬅️ Назад');
  assert.ok(buttons(back).includes('🛡 Защита котла'));
});

test('menu formats Telegram headings and escapes configured device names', async () => {
  const f = fixture();
  f.snapshot.devices[0].name = '<b>Гараж & сад</b>';
  const home = await f.menu.handle('42', '/start', () => true);
  assert.equal(home.parse_mode, 'HTML');
  assert.match(home.text, /^<b>🏡 FCPLCn · Умный дом<\/b>/);
  assert.match(home.text, /<b>Устройства:<\/b>/);
  assert.match(home.text, /&lt;b&gt;Гараж &amp; сад&lt;\/b&gt;/);

  const deviceButton = buttons(home).find((label) => label.startsWith('🏡'))!;
  assert.match(deviceButton, /<b>Гараж & сад<\/b>/);
  const device = await f.menu.handle('42', deviceButton, () => true);
  assert.match(device.text, /<b>🏡 &lt;b&gt;Гараж &amp; сад&lt;\/b&gt;<\/b>/);
});

test('Telegram details and notices format independently of escaped content', () => {
  const result = formatTelegramMessage(
    ['🌤 Метео', 'Порт: a<&>', '⚠️ Датчик <1> не отвечает.', 'Страница 1/2'],
    '✅ Сохранено <b> &',
  );
  assert.equal(
    result,
    [
      '<blockquote>✅ Сохранено &lt;b&gt; &amp;</blockquote>',
      '<b>🌤 Метео</b>',
      '<b>Порт:</b> <code>a&lt;&amp;&gt;</code>',
      '<blockquote>⚠️ Датчик &lt;1&gt; не отвечает.</blockquote>',
      '<i>Страница 1/2</i>',
    ].join('\n'),
  );
});

test('Telegram HTML limits visible content without breaking entities, tags or emoji', () => {
  const longName = '&'.repeat(3998) + '🌡abc';
  const result = formatTelegramMessage([longName, 'Следующая строка']);
  assert.equal(result, `<b>${'&amp;'.repeat(3998)}…</b>`);
});

test('meteo history opens both periods for the selected sensor even with stale telemetry', async () => {
  const f = fixture();
  const plc = f.snapshot.devices[0];
  plc.controllers.meteo = {
    kind: 'meteo',
    receivedAt: '',
    fresh: false,
    data: { enabled: true, items: [{ id: 'air', name: 'Воздух' }] },
  };
  const chart = { photo: Buffer.from([137, 80, 78, 71]), caption: 'Показания за 24 часа' };
  const requests: string[][] = [];
  let granted = true;
  const permitted = () => granted;
  f.actions.meteoChart = async (...args) => {
    requests.push(args);
    if (requests.length > 2) granted = false;
    return args[2] === 'day' ? chart : null;
  };

  let reply = await f.menu.handle('42', '/start', permitted);
  for (const label of ['🏡', 'Метео', 'Воздух']) {
    reply = await f.menu.handle(
      '42',
      buttons(reply).find((button) => button.includes(label))!,
      permitted,
    );
  }
  const day = buttons(reply).find((button) => button.startsWith('📈 24 часа'))!;
  const week = buttons(reply).find((button) => button.startsWith('📈 7 дней'))!;
  assert.ok(day && week);
  const unauthorized = await f.menu.handle('42', day, () => false);
  assert.equal(unauthorized.chart, undefined);
  assert.deepEqual(requests, []);

  const dayResult = await f.menu.handle('42', day, permitted);
  assert.deepEqual(dayResult.chart, chart);
  assert.deepEqual(dayResult.reply_markup, reply.reply_markup);
  const weekResult = await f.menu.handle('42', week, permitted);
  assert.match(weekResult.text, /За этот период ещё нет показаний/);
  assert.equal(weekResult.chart, undefined);
  assert.deepEqual(requests, [
    [plc.id, 'air', 'day'],
    [plc.id, 'air', 'week'],
  ]);
  const revoked = await f.menu.handle('42', day, permitted);
  assert.equal(revoked.chart, undefined);
  assert.match(revoked.text, /доступ отозван/);
});

test('tank reply menu reports discrete level and toggles monitoring rather than either automatic output', async () => {
  const f = fixture();
  f.snapshot.devices[0].controllers.tanks = {
    kind: 'tanks',
    fresh: true,
    receivedAt: '',
    data: {
      enabled: true,
      items: [
        {
          id: 'water',
          name: 'Бак с водой',
          enabled: true,
          available: true,
          levelPct: 0,
          levelsWet: [false, false],
          fillLevel: 2,
          pumpActual: false,
          valveActual: true,
        },
        {
          id: 'reserve',
          name: 'Запасной бак',
          enabled: false,
          available: true,
          levelPct: 100,
          pumpActual: false,
          valveActual: false,
        },
      ],
    },
  };
  let reply = await f.menu.handle('42', '/start', () => true);
  reply = await f.menu.handle(
    '42',
    buttons(reply).find((label) => label.startsWith('🏡'))!,
    () => true,
  );
  reply = await f.menu.handle(
    '42',
    buttons(reply).find((label) => label.includes('Баки'))!,
    () => true,
  );
  assert.ok(
    reply.text.includes(
      [
        '<b>🛢 Бак с водой</b>',
        '<b>Мониторинг:</b> включён',
        '<b>Уровень:</b> 0 %',
        '<b>Насос:</b> выключен',
        '<b>Кран:</b> открыт',
        '',
        '<b>🛢 Запасной бак</b>',
        '<b>Мониторинг:</b> выключен',
        '<b>Уровень:</b> нет данных',
      ].join('\n'),
    ),
  );
  assert.doesNotMatch(reply.text, /100 %/);
  reply = await f.menu.handle(
    '42',
    buttons(reply).find((label) => label.includes('Бак с водой'))!,
    () => true,
  );
  const enable = buttons(reply).find((label) => label.startsWith('⚪ Выключить мониторинг'));
  assert.ok(enable);
  await f.menu.handle('42', enable, () => true);
  assert.deepEqual(f.calls, [['fcplcn-one', 'tanks', 'water', false]]);
  assert.equal(f.snapshot.devices[0].controllers.tanks.data.items instanceof Array, true);
});

test('irrigation reply buttons toggle tankless schedules even when a shared valve is already open', async () => {
  const f = fixture();
  f.snapshot.devices[0].controllers.irrigation = {
    kind: 'irrigation',
    fresh: true,
    receivedAt: '',
    data: {
      enabled: true,
      items: [
        {
          id: 'garden',
          name: 'Газон',
          enabled: true,
          actual: false,
          valveActual: true,
          tankId: '',
          waterAvailable: null,
          days: [1, 5],
          startTime: '06:30',
          durationMinutes: 12,
        },
      ],
    },
  };
  let reply = await f.menu.handle('42', '/start', () => true);
  for (const label of ['🏡', 'Полив', 'Газон']) {
    reply = await f.menu.handle(
      '42',
      buttons(reply).find((button) => button.includes(label))!,
      () => true,
    );
  }
  assert.match(reply.text, /Ожидает старта/);
  assert.match(
    reply.text,
    /Дни полива:<\/b> Пн, Пт\n<b>Время старта:<\/b> 06:30\n<b>Длительность:<\/b> 12 мин/,
  );
  await f.menu.handle(
    '42',
    buttons(reply).find((label) => label.startsWith('⚪ Выключить правило'))!,
    () => true,
  );
  assert.deepEqual(f.calls, [['fcplcn-one', 'irrigation', 'garden', false]]);
});

test('native reply keyboard starts with three hot scenes and navigates unique duplicate-name channels', async () => {
  const f = fixture();
  const root = await f.menu.handle('42', '/start', () => true);
  assert.deepEqual(root.reply_markup.keyboard![0], ['🏠 Я дома', '🚪 Ушел', '🚗 Готовлюсь']);
  assert.equal('inline_keyboard' in root.reply_markup, false);
  assert.equal(root.reply_markup.is_persistent, true);
  const list = await sockets(f.menu);
  const keyboard = list.reply_markup.keyboard!;
  assert.deepEqual(keyboard.at(-3), ['ℹ️ Подробности каналов']);
  assert.ok(keyboard.at(-4)?.some((label) => label.includes('Контактор')));
  assert.ok(keyboard.at(-2)?.[0].startsWith('⬅️ Назад'));
  const details = await f.menu.handle('42', 'ℹ️ Подробности каналов', () => true);
  assert.deepEqual(details.reply_markup.keyboard!.at(-3), ['⚡ Быстрое управление']);
  await f.menu.handle('42', '⚡ Быстрое управление', () => true);
  const candidates = buttons(list).filter((label) => label.includes('Розетка'));
  assert.equal(candidates.length, 2);
  assert.notEqual(candidates[0], candidates[1]);
  const changed = await f.menu.handle('42', candidates[0], () => true);
  assert.deepEqual(f.calls, [['fcplcn-one', 'sockets', 'one', true]]);
  assert.match(changed.text, /PLC подтвердил/);
  await f.menu.handle('42', candidates[0], () => true);
  assert.equal(f.calls.length, 1, 'An old OFF keyboard label cannot toggle the confirmed ON again');
  assert.ok(changed.text.length < 4096);
});

test('stale boot, revoked authorization and unknown text never actuate', async () => {
  const f = fixture();
  const list = await sockets(f.menu);
  const label = buttons(list).find((value) => value.includes('Розетка'))!;
  f.snapshot.devices[0].bootId = 'boot-2';
  assert.match((await f.menu.handle('42', label, () => true)).text, /Нет свежей связи/);
  assert.equal(f.calls.length, 0);
  const refreshed = await f.menu.handle('42', '🔄 Обновить', () => true);
  await f.menu.handle(
    '42',
    buttons(refreshed).find((value) => value.includes('Розетка'))!,
    () => false,
  );
  await f.menu.handle('42', 'включить реле 1', () => true);
  assert.equal(f.calls.length, 0);
});

test('unknown batch outcome stops later channels and reports unprocessed targets', async () => {
  const f = fixture();
  const list = await sockets(f.menu);
  f.setResult('unknown');
  const result = await f.menu.handle(
    '42',
    buttons(list).find((label) => label.startsWith('🟢 Вкл все'))!,
    () => true,
  );
  assert.equal(f.calls.length, 1);
  assert.match(result.text, /неподтверждённая команда/);
  assert.match(result.text, /Не отправлено: 2/);
});

test('removing or reordering equally named channels cannot retarget an old reply button', async () => {
  const f = fixture();
  const list = await sockets(f.menu);
  const old = buttons(list).filter((label) => label.includes('Розетка'))[0];
  const module = f.snapshot.devices[0].controllers.sockets!.data;
  module.items = (module.items as Record<string, unknown>[])
    .filter((item) => item.id !== 'one')
    .reverse();
  const current = await f.menu.handle('42', '🔄 Обновить', () => true);
  assert.equal(buttons(current).includes(old), false);
  await f.menu.handle('42', old, () => true);
  assert.equal(f.calls.length, 0);
  await f.menu.handle(
    '42',
    buttons(current).find((label) => label.includes('Розетка'))!,
    () => true,
  );
  assert.deepEqual(f.calls, [['fcplcn-one', 'sockets', 'two', true]]);
});

test('unavailable security zones and stale thermostat temperatures never appear healthy', async () => {
  const f = fixture();
  let root = await f.menu.handle('42', '/start', () => true);
  const enter = buttons(root).find((value) => value.startsWith('🏡'))!;
  let device = await f.menu.handle('42', enter, () => true);
  const zones = await f.menu.handle(
    '42',
    buttons(device).find((value) => value.includes('Охрана'))!,
    () => true,
  );
  assert.match(zones.text, /<b>⚫ Дверь<\/b>\n<b>Состояние:<\/b> недоступно/);
  assert.doesNotMatch(zones.text, /Состояние:<\/b> норма/);
  root = await f.menu.handle('42', '/start', () => true);
  device = await f.menu.handle(
    '42',
    buttons(root).find((value) => value.startsWith('🏡'))!,
    () => true,
  );
  const thermostats = await f.menu.handle(
    '42',
    buttons(device).find((value) => value.includes('Термостаты'))!,
    () => true,
  );
  assert.match(thermostats.text, /нет показаний/);
  assert.doesNotMatch(thermostats.text, /99/);
  const detail = await f.menu.handle(
    '42',
    buttons(thermostats).find((value) => value.includes('Котёл'))!,
    () => true,
  );
  assert.match(detail.text, /22/);
  await f.menu.handle(
    '42',
    buttons(detail).find((label) => label.startsWith('🟢 Включить'))!,
    () => true,
  );
  assert.deepEqual(
    f.calls,
    [['fcplcn-one', 'thermostats', 'heat', true]],
    'A configured but disabled thermostat can be enabled without a fabricated fresh reading',
  );
});

test('keyboards are chat scoped and pagination keeps large fleets bounded', async () => {
  const f = fixture();
  const template = f.snapshot.devices[0];
  f.snapshot.devices = Array.from({ length: 100 }, (_, index) => ({
    ...structuredClone(template),
    id: 'fcplcn-' + index,
    name: 'Дом ' + index,
  }));
  const root = await f.menu.handle('42', '/start', () => true);
  const deviceRows = root.reply_markup.keyboard!.filter((row) =>
    row.some((label) => label.startsWith('🏡')),
  );
  assert.equal(deviceRows.length, 12);
  deviceRows.forEach((row, index) => {
    assert.equal(row.length, 1);
    assert.match(row[0], new RegExp(`^🏡 Дом ${index} · `));
  });
  assert.ok(root.text.length < 4096);
  const next = await f.menu.handle('42', 'Следующие ▶️', () => true);
  assert.match(next.text, /Страница 2/);
  const other = await f.menu.handle('99', 'Следующие ▶️', () => true);
  assert.match(other.text, /актуальные кнопки/);
});
