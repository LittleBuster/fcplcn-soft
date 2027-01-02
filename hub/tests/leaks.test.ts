/** @file Leak management is explicit and remote observers receive verified valve feedback. */
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { cloudPermitted, cloudRoute } from '../shared/cloud.js';
import { leakStatus, validLeakTelemetry, valveCommand } from '../shared/leaks.js';
import { projectPublicDevice } from '../shared/public-device.js';
import { serviceRoute } from '../src/protocol/management.js';
import { TelegramBot } from '../server/telegram/bot.js';
import { TelegramMenu, type TelegramActions } from '../server/telegram/menu.js';
import { TelegramStore } from '../server/telegram/store.js';
import type { TelegramReply } from '../server/telegram/client.js';
import { HubControl } from '../server/control.js';
import { dispatchHubRoute } from '../server/control-routes.js';
import { Scenes } from '../server/scenes.js';
import type { HubEngine } from '../src/engine-types.js';
import type { DeviceView } from '../shared/types.js';

const sensor = { id: 'floor', name: 'Под <краном>', contact: 'no', inputId: 'in-0/1', wet: false };
const zone = {
  id: 'hall',
  name: 'Прихожая',
  relayId: 'rly-0/1',
  available: true,
  latched: false,
  valveOpen: false,
  error: null,
  sensors: [sensor],
};
const id = 'fcplcn-main';
const service = '/controllers/leaks/valve';
const cloudPath = `/devices/${id}/service${service}`;

/** @brief Create an isolated leak protection fixture for this test. */
function fixture() {
  const item = structuredClone(zone);
  const device: DeviceView = {
    id,
    name: 'Дом',
    room: '',
    firmwareVersion: '',
    boardId: '',
    bootId: 'boot',
    status: 'online',
    online: true,
    lastSeenAt: null,
    uptimeSec: 1,
    management: { version: 1, supported: true, busy: false, sequence: 0 },
    controllers: {
      leaks: {
        kind: 'leaks',
        receivedAt: '',
        fresh: true,
        data: { enabled: true, revision: 1, items: [item] },
      },
    },
  };
  const calls: unknown[] = [];
  const actions: TelegramActions = {
    snapshot: () => ({ broker: { connected: true, error: null }, devices: [device], commands: [] }),
    scenes: () => ({ definitions: [], activeRun: null, runs: [] }),
    command() {
      throw new Error('Leaks are never sent through generic SET');
    },
    runScene() {
      throw new Error('No scenes for leaks');
    },
    async service(deviceId, method, path, body) {
      calls.push({ deviceId, method, path, body });
      return {
        status: 200,
        data: {
          ok: true,
          revision: device.controllers.leaks!.data.revision,
          items: [{ id: zone.id, valveOpen: body?.open }],
        },
      };
    },
  };
  return { device, item, calls, actions };
}

test('leak reads are public and valve operations require the explicit, scoped route', () => {
  const operator = { userId: 'operator', role: 'operator' as const };
  assert.equal(cloudPermitted(operator, 'POST', cloudPath, { id: zone.id, open: false }), true);
  assert.equal(cloudPermitted(operator, 'POST', cloudPath, { id: zone.id, open: true }), false);
  assert.equal(
    cloudPermitted({ userId: 'viewer', role: 'viewer' }, 'POST', cloudPath, { open: false }),
    false,
  );
  assert.equal(serviceRoute('POST', service), true);
  assert.equal(serviceRoute('GET', service), false);
  assert.equal(cloudRoute('POST', cloudPath + '/reset'), false);
  assert.equal(validLeakTelemetry(zone), true);
  assert.equal(validLeakTelemetry({ ...zone, sensors: [sensor, sensor] }), false);
  assert.equal(validLeakTelemetry({ ...zone, valveOpen: 'closed' }), false);

  const { device, item } = fixture();
  item.latched = true;
  Object.assign(item, { closeSequence: 0 });
  assert.equal(
    leakStatus(item, true, true).canOpen,
    true,
    'dry after a latched event allows manual reset',
  );
  item.sensors = [{ ...sensor, wet: true, token: 'private' } as typeof sensor];
  assert.equal(leakStatus(item, true, true).canOpen, false);
  assert.equal(leakStatus(item, false, true).canOpen, false);
  const projected = projectPublicDevice(device).controllers.leaks!.data.items;
  assert.deepEqual(projected, [
    { ...zone, latched: true, closeSequence: 0, sensors: [{ ...sensor, wet: true }] },
  ]);
});

test('emergency close bypasses busy commands but all valve actions respect the displayed boot', async (t) => {
  const { actions, device } = fixture();
  const calls: unknown[] = [];
  let releaseCommand!: () => void;
  const commandDone = new Promise<void>((resolve) => {
    releaseCommand = resolve;
  });
  const engine: HubEngine = {
    snapshot: actions.snapshot,
    async start() {},
    async stop() {},
    rename() {},
    async command(deviceId, controller, itemId, value) {
      await commandDone;
      return {
        id: 'command',
        deviceId,
        controller,
        itemId,
        value,
        sequence: 1,
        status: 'applied',
        createdAt: '',
        completedAt: '',
        error: null,
      };
    },
    async service(_deviceId, _method, _path, body) {
      calls.push(body);
      return {
        schemaVersion: 1,
        requestId: 'request',
        bootId: 'boot',
        sequence: 1,
        status: 200,
        data: { ok: true },
      };
    },
  };
  const control = new HubControl({
    engine,
    scenes: new Scenes(engine),
    mode: 'demo',
    product: { id: 'fcplcn', name: 'FCPLCn', fullName: 'Future City PLC Next' },
  });
  t.after(() => control.close());
  const ordinary = control.command(id, 'sockets', 'relay', true);
  try {
    await assert.rejects(
      control.service(id, 'POST', service, { id: zone.id, open: true, baseRevision: 1 }),
      /текущей команды/,
    );
    const close = valveCommand(zone.id, false, 1, device.bootId, 0);
    device.controllers.leaks!.data.revision = 2;
    await dispatchHubRoute(control, 'POST', cloudPath, close);
    assert.deepEqual(calls, [{ id: zone.id, open: false }]);
  } finally {
    releaseCommand();
    await ordinary;
  }
  const body = { id: zone.id, open: true, baseRevision: 1, closeSequence: 0 };
  const captured = [true, false].flatMap((open) =>
    [0, undefined].map((sequence) => valveCommand(zone.id, open, 1, device.bootId, sequence)),
  );
  // A stale overview can refer to an SD zone while NVS owns the same ID and revision.
  device.bootId = 'boot2';
  device.controllers.leaks!.data.revision = 1;
  for (const command of captured) {
    await assert.rejects(dispatchHubRoute(control, 'POST', cloudPath, command), {
      statusCode: 409,
    });
  }
  assert.deepEqual(calls, [{ id: zone.id, open: false }]);
  await dispatchHubRoute(control, 'POST', cloudPath, { ...body, expectedBootId: device.bootId });
  assert.deepEqual(calls.at(-1), body);
});

test('the embedded PLC editor binds leak state to the verified reply boot, including after writes', async (t) => {
  const { actions } = fixture();
  const leaks = Object.freeze({ revision: 1, items: [{ ...zone, closeSequence: 0 }] });
  const controllers = Object.freeze({ leaks, lights: { enabled: true } });
  let bootId = 'boot-at-reply';
  let data: Record<string, unknown> = controllers;
  const engine: HubEngine = {
    snapshot: actions.snapshot,
    async start() {},
    async stop() {},
    rename() {},
    async command() {
      throw new Error('Unexpected SET');
    },
    async service() {
      return { schemaVersion: 1, requestId: 'reply', bootId, sequence: 1, status: 200, data };
    },
  };
  const control = new HubControl({
    engine,
    scenes: new Scenes(engine),
    mode: 'demo',
    product: { id: 'fcplcn', name: 'FCPLCn', fullName: 'Future City PLC Next' },
  });
  t.after(() => control.close());
  const bound = { ...leaks, expectedBootId: bootId };
  const all = await control.service(id, 'GET', '/controllers');
  assert.deepEqual(all.data, { ...controllers, leaks: bound });
  data = leaks;
  for (const method of ['GET', 'POST'] as const) {
    const single = await control.service(id, method, '/controllers/leaks');
    assert.deepEqual(single.data, bound);
  }
  const closed = await control.service(id, 'POST', service, { id: zone.id, open: false });
  assert.deepEqual(closed.data, bound);
  assert.ok(!Object.hasOwn(leaks, 'expectedBootId'));
  data = { items: [zone] };
  assert.deepEqual((await control.service(id, 'GET', '/controllers/leaks')).data, data);
  bootId = '';
  data = controllers;
  assert.deepEqual((await control.service(id, 'GET', '/controllers')).data, controllers);
});

test('Telegram requires a separate confirmation and rechecks the sensors and wiring revision', async () => {
  const { actions, calls, device: plc, item } = fixture();
  const menu = new TelegramMenu(actions, 0);
  const allowed = () => true;
  const open = (label: string) => menu.handle('42', label, allowed);
  const button = (reply: TelegramReply, text: string) => {
    const value = reply.reply_markup.keyboard?.flat().find((label) => label.includes(text));
    assert.ok(value, text);
    return value;
  };
  const home = await open('/start');
  const device = await open(button(home, 'Дом'));
  const module = await open(button(device, 'Защита от протечек'));
  const detail = await open(button(module, 'Прихожая'));
  const confirmation = await open(button(detail, 'Открыть воду'));
  assert.deepEqual(calls, []);
  item.sensors[0].wet = true;
  const rejected = await open(button(confirmation, 'Подтвердить открытие'));
  assert.match(rejected.text, /Открытие заблокировано/);
  assert.deepEqual(calls, []);
  item.sensors[0].wet = false;
  const refreshed = await open('🔄 Обновить');
  const obsolete = await open(button(refreshed, 'Открыть воду'));
  plc.controllers.leaks!.data.revision = 2;
  assert.match(
    (await open(button(obsolete, 'Подтвердить открытие'))).text,
    /Настройки зоны изменились/,
  );
  assert.deepEqual(calls, []);
  const updated = await open('🔄 Обновить');
  const pending = await open(button(updated, 'Открыть воду'));
  plc.controllers.leaks!.data.revision = 3;
  const changed = await open('🔄 Обновить');
  assert.ok(
    !changed.reply_markup.keyboard?.flat().some((key) => key.includes('Подтвердить открытие')),
  );
  await open(button(pending, 'Подтвердить открытие'));
  assert.deepEqual(calls, []);
  Object.assign(item, { closeSequence: 0, latched: true });
  const firstAlarm = await open('🔄 Обновить');
  const previous = await open(button(firstAlarm, 'Открыть воду'));
  Object.assign(item, { closeSequence: 1 });
  const stale = await open(button(previous, 'Подтвердить открытие'));
  assert.deepEqual(calls, []);
  const ready = await open(button(stale, 'Открыть воду'));
  assert.notEqual(button(ready, 'Подтвердить открытие'), button(previous, 'Подтвердить открытие'));
  const opened = await open(button(ready, 'Подтвердить открытие'));
  assert.match(opened.text, /PLC подтвердил включение реле крана/);
  assert.deepEqual(calls, [
    {
      deviceId: id,
      method: 'POST',
      path: service,
      body: { id: zone.id, open: true, baseRevision: 3, closeSequence: 1, expectedBootId: 'boot' },
    },
  ]);

  actions.service = async () => ({ status: 200, data: { ok: true, items: [] } });
  const failed = await open(button(opened, 'Перекрыть воду'));
  assert.match(failed.text, /PLC не подтвердил состояние реле крана/);
  assert.doesNotMatch(failed.text, /PLC подтвердил отключение/);
});

test('Telegram retries a failed alarm delivery without repeating a successful one or replacing keyboards', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'fcplcn-leak-alert-test-'));
  const { actions } = fixture();
  const store = new TelegramStore(dir);
  store.update({
    baseRevision: 1,
    enabled: true,
    token: '123:abcdefghijklmnopqrstuvwxyz',
    chats: [
      { chatId: '42', name: 'Дом' },
      { chatId: '43', name: 'Дача' },
    ],
  });
  const messages: { chat: string; reply: TelegramReply }[] = [];
  let now = Date.now();
  let attempts = 0;
  const bot = new TelegramBot(store, actions, {
    now: () => now,
    transportFactory: () => ({
      async identity() {
        return { id: 1, username: 'test_bot', name: 'test' };
      },
      async webhook() {
        return false;
      },
      async updates(offset, _timeout, signal) {
        if (offset < 0 || signal.aborted) return [];
        return new Promise((resolve) =>
          signal.addEventListener('abort', () => resolve([]), { once: true }),
        );
      },
      async send(chat, reply) {
        if (chat === '43' && ++attempts === 1) throw new Error('temporary transport failure');
        messages.push({ chat, reply });
      },
    }),
  });
  try {
    bot.start();
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(bot.snapshot().state, 'running');
    const latched = { ...zone, latched: true, sensors: [{ ...sensor, wet: true }] };
    await bot.notifyLeaks(id, 'ПЛК', { items: [latched] });
    await bot.notifyLeaks(id, 'ПЛК', { items: [latched] });
    assert.equal(messages.length, 1);
    assert.equal(messages[0].chat, '42');
    assert.match(messages[0].reply.text, /Под &lt;краном&gt;/);
    assert.deepEqual(messages[0].reply.reply_markup, {});
    assert.equal(attempts, 1);
    now += 30_000;
    await Promise.all([
      bot.notifyLeaks(id, 'ПЛК', { items: [latched] }),
      bot.notifyLeaks(id, 'ПЛК', { items: [latched] }),
    ]);
    assert.deepEqual(
      messages.map(({ chat }) => chat),
      ['42', '43'],
    );
    assert.equal(attempts, 2);
    await bot.notifyLeaks(id, 'ПЛК', { items: [zone] });
    await bot.notifyLeaks(id, 'ПЛК', { items: [latched] });
    assert.equal(messages.length, 4);
  } finally {
    await bot.stop();
    await rm(dir, { recursive: true, force: true });
  }
});
