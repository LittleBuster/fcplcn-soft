/** @file Isolated Telegram transport/runtime regressions; never contact the live Bot API. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, renameSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { TelegramBot } from '../server/telegram/bot.js';
import { TelegramStore } from '../server/telegram/store.js';
import { fixedDefinitions } from '../server/scenes/definition.js';
import type { TelegramAlarmDeliveryStore, TelegramAlarmResult } from '../server/telegram/alerts.js';
import {
  TelegramAPIError,
  TelegramClient,
  type TelegramReply,
  type TelegramTransport,
} from '../server/telegram/client.js';
import { TelegramMenu, type TelegramActions } from '../server/telegram/menu.js';
import type { CommandView, SceneRun } from '../shared/types.js';
import type { HeatingAlarmStatus } from '../src/engine-types.js';

const token = '123456:abcdefghijklmnopqrstuvwxyz_0123456789';
const stamp = Math.floor(Date.now() / 1000) * 1000;
const message = (id: number, text: string, chatId = 42, date = stamp / 1000) => ({
  update_id: id,
  message: {
    date,
    text,
    chat: { id: chatId, type: 'private' },
    from: {
      id: chatId,
      is_bot: false,
      first_name: 'Сергей',
      last_name: 'Иванов',
      username: 'sergey',
    },
  },
});
const until = async (check: () => boolean) => {
  const end = Date.now() + 3000;
  while (!check()) {
    if (Date.now() > end) throw new Error('Telegram test condition timed out');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
};
/** @brief Capture outgoing Telegram requests without contacting the external service. */
class Transport implements TelegramTransport {
  sent: { chatId: string; reply: TelegramReply }[] = [];
  polls: number[] = [];
  bootstrap: unknown[] = [];
  queued: unknown[][] = [];
  waiting: ((value: unknown[]) => void) | null = null;
  identityCalls = 0;
  conflict = false;
  identityError: Error | null = null;
  sendError: Error | null = null;
  /** @brief Return the test bot identity without contacting Telegram. */
  async identity() {
    this.identityCalls++;
    if (this.identityError) throw this.identityError;
    return { id: 123456, username: 'FCPLCn_test_bot', name: 'FCPLCn' };
  }
  /** @brief Return the configured test webhook state. */
  async webhook() {
    return this.conflict;
  }
  /** @brief Supply the pending Telegram updates for this poll. */
  async updates(offset: number, _timeout: number, signal: AbortSignal): Promise<unknown[]> {
    this.polls.push(offset);
    if (offset === -1) return this.bootstrap.splice(0);
    if (this.queued.length) return this.queued.shift()!;
    return new Promise((resolve) => {
      const done = (value: unknown[]) => {
        this.waiting = null;
        signal.removeEventListener('abort', cancel);
        resolve(value);
      };
      const cancel = () => done([]);
      this.waiting = done;
      signal.addEventListener('abort', cancel, { once: true });
      if (signal.aborted) cancel();
    });
  }
  /** @brief Queue an incoming message for the next test poll. */
  push(value: unknown) {
    if (this.waiting) this.waiting([value]);
    else this.queued.push([value]);
  }
  /** @brief Capture outgoing messages for assertions about delivery. */
  async send(chatId: string, reply: TelegramReply) {
    if (this.sendError) {
      const error = this.sendError;
      this.sendError = null;
      throw error;
    }
    this.sent.push({ chatId, reply });
  }
}
/** @brief Create an isolated Telegram bot fixture for this test. */
function fixture(alarms?: TelegramAlarmDeliveryStore) {
  const directory = mkdtempSync(join(tmpdir(), 'fcplcn-telegram-bot-'));
  const store = new TelegramStore(directory);
  store.update({ baseRevision: 1, enabled: true, token, chats: [{ chatId: '42', name: '' }] });
  const transport = new Transport();
  const calls: unknown[][] = [];
  const runs: SceneRun[] = [];
  const definitions = fixedDefinitions(false);
  let commandHook: (() => Promise<void>) | null = null;
  const device = {
    id: 'fcplcn-test',
    name: 'Дом',
    room: '',
    online: true,
    status: 'online' as const,
    bootId: 'boot-1',
    boardId: 'test',
    firmwareVersion: 'test',
    lastSeenAt: null,
    uptimeSec: 100,
    controllers: {
      sockets: {
        kind: 'sockets' as const,
        fresh: true,
        receivedAt: '',
        data: {
          revision: 1,
          enabled: true,
          items: [
            { id: 'one', name: 'Первая', actual: false, available: true },
            { id: 'two', name: 'Вторая', actual: false, available: true },
          ],
        },
      },
    },
  };
  const actions: TelegramActions = {
    snapshot: () => ({
      broker: { connected: true, error: null },
      commands: [],
      devices: [structuredClone(device)],
    }),
    scenes: () => ({ definitions, activeRun: null, runs }),
    async command(deviceId, kind, itemId, value) {
      calls.push([deviceId, kind, itemId, value]);
      if (commandHook) await commandHook();
      return {
        id: 'command',
        deviceId,
        controller: kind,
        itemId,
        value,
        sequence: 1,
        status: 'applied',
        createdAt: '',
        completedAt: '',
        error: null,
      } satisfies CommandView;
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
  const bot = new TelegramBot(store, actions, {
    ...(alarms && { alarms }),
    transportFactory: () => transport,
    now: () => stamp,
    backoffMs: 1,
    settleMs: 0,
  });
  const close = async () => {
    await bot.stop();
    rmSync(directory, { recursive: true, force: true });
  };
  const send = async (id: number, text: string, chat = 42) => {
    const count = transport.sent.length;
    transport.push(message(id, text, chat));
    await until(() => transport.sent.length > count);
    return transport.sent.at(-1)!.reply;
  };
  return {
    store,
    transport,
    calls,
    runs,
    definitions,
    async homeShortcut() {
      const reply = await new TelegramMenu(actions, 0).handle('42', '/start', () => true);
      return reply.reply_markup.keyboard![0][0];
    },
    bot,
    close,
    send,
    setHook: (hook: () => Promise<void>) => {
      commandHook = hook;
    },
  };
}

test('disabled configuration performs no network requests; token test never sends a message', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'fcplcn-telegram-disabled-'));
  const store = new TelegramStore(directory),
    transport = new Transport();
  const actions = {
    snapshot: () => ({ broker: { connected: false, error: null }, commands: [], devices: [] }),
    scenes: () => ({ definitions: [], runs: [], activeRun: null }),
    command: async () => {
      throw new Error('unexpected');
    },
    runScene: () => {
      throw new Error('unexpected');
    },
  };
  const bot = new TelegramBot(store, actions, { transportFactory: () => transport });
  try {
    bot.start();
    assert.equal(bot.snapshot().state, 'disabled');
    assert.equal(transport.identityCalls, 0);
    store.update({ baseRevision: 1, enabled: false, token, chats: [] });
    assert.equal((await bot.test()).botUsername, 'FCPLCn_test_bot');
    assert.equal(transport.sent.length, 0);
  } finally {
    await bot.stop();
    rmSync(directory, { recursive: true, force: true });
  }
});

test('security notifications require a full alarm and preserve the current chat keyboard', async () => {
  const f = fixture();
  const id = 'fcplcn-garage';
  const name = 'Гараж & вход';
  const alarm = {
    enabled: true,
    armed: true,
    triggered: true,
    phase: 'alarm',
    alarmReason: 'Истекла задержка входа',
    items: [
      { id: 'door', name: 'Дверь <гаража>', latched: true, available: false },
      { id: 'motion', name: 'Движение', available: true, active: true },
      { id: 'gate', name: 'Ворота', available: true, active: false },
    ],
  };
  try {
    f.bot.start();
    await until(() => f.bot.snapshot().state === 'running');
    await f.bot.notifySecurityAlarm(id, name, {
      ...alarm,
      phase: 'entry_delay',
      pendingEntry: true,
    });
    await f.bot.notifySecurityAlarm(id, name, { ...alarm, armed: false, phase: 'disarmed' });
    assert.equal(f.transport.sent.length, 0);

    await Promise.all([
      f.bot.notifySecurityAlarm(id, name, alarm),
      f.bot.notifySecurityAlarm(id, name, alarm),
    ]);
    assert.equal(f.transport.sent.length, 1);
    const [{ chatId, reply }] = f.transport.sent;
    assert.equal(chatId, '42');
    assert.equal(reply.parse_mode, 'HTML');
    assert.deepEqual(reply.reply_markup, {});
    assert.match(reply.text, /Тревога охраны/);
    assert.match(reply.text, /Гараж &amp; вход/);
    assert.match(reply.text, /Истекла задержка входа/);
    assert.match(reply.text, /Дверь &lt;гаража&gt;/);
    assert.match(reply.text, /Движение/);
    assert.doesNotMatch(reply.text, /Ворота/);

    await f.bot.notifyLeaks(id, name, { items: [{ id: 'alarm', latched: true }] });
    await f.bot.notifySecurityAlarm(id, name, { ...alarm, bootId: 'rebooted' });
    assert.equal(f.transport.sent.length, 2, 'leaks and ongoing security alarms are independent');
    await f.bot.notifySecurityAlarm(id, name, { ...alarm, armed: false, phase: 'disarmed' });
    await f.bot.notifySecurityAlarm(id, name, {
      ...alarm,
      alarmReason: 'Нет подтверждения реле сирены',
      items: [],
    });
    assert.equal(f.transport.sent.length, 3);
    assert.match(f.transport.sent.at(-1)!.reply.text, /Нет подтверждения реле сирены/);
  } finally {
    await f.close();
  }
});

test('Telegram distinguishes new latch cycles when the hub missed the local reset', async () => {
  const f = fixture();
  const report = async (alarmId?: string, additional = false, alarmRestored = false) => {
    const items = [{ id: 'door', name: 'Вход', latched: true }];
    if (additional) items.push({ id: 'gate', name: 'Ворота', latched: true });
    await f.bot.notifySecurityAlarm('fcplcn-test', 'Дом', {
      enabled: true,
      armed: true,
      triggered: true,
      phase: 'alarm',
      alarmId,
      alarmRestored,
      items,
    });
    await f.bot.notifyLeaks('fcplcn-test', 'Дом', {
      items: [
        {
          id: 'water',
          name: 'Кран',
          latched: true,
          alarmId,
          alarmRestored,
          closeSequence: additional ? 3 : 1,
          sensors: items,
        },
      ],
    });
  };
  try {
    f.bot.start();
    await until(() => f.bot.snapshot().state === 'running');
    await report('first');
    await report('first', true);
    assert.equal(f.transport.sent.length, 2, 'extra sensor and repeated close are not new alarms');
    await report('second');
    await report('second');
    assert.equal(f.transport.sent.length, 4, 'the same sensors triggered after a local reset');
    await report();
    assert.equal(f.transport.sent.length, 4, 'legacy reports without IDs preserve active latches');
    await report('reboot', false, true);
    await report('reboot', true, true);
    assert.equal(f.transport.sent.length, 6);
    const restored = f.transport.sent.slice(4).map(({ reply }) => reply.text);
    assert.match(restored[0], /Охрана/);
    assert.match(restored[1], /Кран/);
    for (const text of restored) {
      assert.match(text, /После перезапуска ПЛК тревога остаётся активной\. Проверьте датчики/);
      assert.doesNotMatch(text, /Обнаружена протечка|Тревога охраны/);
    }
    await report('third');
    assert.equal(f.transport.sent.length, 8);
  } finally {
    await f.close();
  }
});

test('Telegram retries a rejected security photo as text in the same leased delivery', async () => {
  const image = Buffer.from([0xff, 0xd8, 0xff, 0xd9, 0xff, 0xd9]);
  const results: TelegramAlarmResult[] = [];
  let claimed = false;
  const f = fixture({
    async claim() {
      if (claimed) return [];
      claimed = true;
      return [
        {
          eventId: 'incident',
          chatId: '42',
          lease: 'lease',
          message: '<b>Тревога &amp; вход</b>',
          jpeg: image,
          attempts: 1,
        },
      ];
    },
    async finish(_delivery, result) {
      results.push(result);
    },
  });
  const submissions: TelegramReply[] = [];
  const originalSend = f.transport.send.bind(f.transport);
  f.transport.send = async (chatId, reply) => {
    submissions.push(reply);
    if (reply.alarmPhoto) throw new TelegramAPIError('Rejected photo fixture', 400);
    await originalSend(chatId, reply);
  };
  try {
    f.bot.start();
    await until(() => results.length === 1);
    assert.deepEqual(results, ['delivered']);
    assert.deepEqual(submissions[0].alarmPhoto, { photo: image, caption: 'Тревога & вход' });
    assert.equal(submissions[1].alarmPhoto, undefined);
    assert.equal(submissions[1].text, '<b>Тревога &amp; вход</b>');
    assert.equal(f.transport.sent.length, 1);
  } finally {
    await f.close();
  }
});

test('Telegram retries a timed-out photo as text on the next lease before the next alarm', async () => {
  const results: TelegramAlarmResult[] = [];
  const alarm = {
    eventId: 'incident',
    chatId: '42',
    message: 'Охрана',
    jpeg: Buffer.from([0xff, 0xd8, 0xff, 0xd9, 0xff, 0xd9]),
  };
  let due = 1;
  const f = fixture({
    async claim() {
      if (results.length >= due) return [];
      if (results.length === 2)
        return [{ eventId: 'leak', chatId: '42', message: 'Протечка', lease: '3', attempts: 1 }];
      return [{ ...alarm, lease: String(due), attempts: results.length + 1 }];
    },
    async finish(_delivery, result) {
      results.push(result);
    },
  });
  const sent: string[] = [];
  f.transport.send = async (_chatId, reply) => {
    sent.push(reply.alarmPhoto ? 'photo' : reply.text);
    if (reply.alarmPhoto) throw new TelegramAPIError('Upload timed out');
  };
  try {
    f.bot.start();
    await until(() => results.length === 1);
    assert.deepEqual(results, [stamp + 30_000]);
    assert.deepEqual(sent, ['photo']);
    for (due = 2; due <= 3; due++) await f.bot.notifyLeaks('fcplcn-test', 'Дом', { items: [] });
    assert.deepEqual(results, [stamp + 30_000, 'delivered', 'delivered']);
    assert.deepEqual(sent, ['photo', 'Охрана', 'Протечка']);
  } finally {
    await f.close();
  }
});

test('Telegram reports boiler evidence, relay outcome and confirmed recovery once', async () => {
  const f = fixture();
  const protection = {
    targetC: 65,
    thresholdC: 55,
    recovered: false,
    restartEnabled: true,
    restartOutcome: 'pulsing' as const,
  };
  const alarm: HeatingAlarmStatus = {
    bootId: 'boiler-boot',
    uptimeMs: 10_000,
    alarm: true,
    notify: true,
    monitoring: {
      enabled: true,
      boilerAssigned: true,
      pumpAssigned: true,
      boilerActual: true,
      pumpActual: false,
      supplyTemperatureC: 42.5,
    },
    protection,
  };
  const report = (data: HeatingAlarmStatus) =>
    f.bot.notifyHeatingAlarm('fcplcn-boiler', 'Котельная', data);
  try {
    f.bot.start();
    await until(() => f.bot.snapshot().state === 'running');
    await report(alarm);
    await report(alarm);
    assert.equal(f.transport.sent.length, 1);
    assert.match(f.transport.sent[0].reply.text, /Температура подачи котла ниже порога.*42,5 °C/s);
    assert.match(f.transport.sent[0].reply.text, /Порог тревоги: 55 °C/);
    const restarted: HeatingAlarmStatus = {
      ...alarm,
      protection: { ...protection, restartOutcome: 'relay-cycle-confirmed' },
    };
    await report(restarted);
    await report(restarted);
    assert.equal(f.transport.sent.length, 2);
    assert.match(f.transport.sent[1].reply.text, /Результат автоперезапуска котла/);
    const recovered: HeatingAlarmStatus = {
      ...restarted,
      alarm: false,
      monitoring: { ...alarm.monitoring!, supplyTemperatureC: 66 },
      protection: { ...restarted.protection!, recovered: true },
    };
    await report(recovered);
    await report(recovered);
    assert.equal(f.transport.sent.length, 3);
    assert.match(f.transport.sent[2].reply.text, /Температура подачи котла восстановилась.*66 °C/s);
    await report({ ...alarm, protection: undefined });
    assert.equal(f.transport.sent.length, 4, 'legacy firmware still reports low temperature');
    await report({ ...alarm, alarm: false, protection: { ...protection, recovered: false } });
    assert.equal(f.transport.sent.length, 4, 'configuration changes are not thermal recovery');
  } finally {
    await f.close();
  }
});

test('Telegram announces PLC disconnection and fresh recovery once per outage', async () => {
  const f = fixture();
  const outage = {
    id: 'outage-1',
    deviceId: 'fcplcn-boiler',
    deviceName: 'Котельная',
    offlineAt: new Date(stamp - 85_000).toISOString(),
    onlineAt: null,
    reason: 'timeout' as const,
  };
  const closed = { ...outage, onlineAt: new Date(stamp - 2000).toISOString() };
  try {
    f.bot.start();
    await until(() => f.bot.snapshot().state === 'running');
    await f.bot.notifyConnection(closed);
    assert.equal(f.transport.sent.length, 0, 'only a recorded loss can produce a recovery');
    await f.bot.notifyConnection(outage);
    await f.bot.notifyConnection(outage);
    assert.equal(f.transport.sent.length, 1);
    assert.match(f.transport.sent[0].reply.text, /Потеряна связь с ПЛК.*Котельная/s);
    await f.bot.notifyConnection(closed);
    await f.bot.notifyConnection(closed);
    assert.equal(f.transport.sent.length, 2);
    assert.match(
      f.transport.sent[1].reply.text,
      /Связь с ПЛК восстановлена.*Без связи: 1 мин 23 с/s,
    );
  } finally {
    await f.close();
  }
});

test('power notifications report individual losses and recoveries, combining simultaneous changes', async () => {
  const f = fixture();
  const report = (
    phasePresent: (boolean | null)[],
    phaseAlarms = phasePresent.map((phase) => (phase === null ? null : !phase)),
    notify = true,
    inputIds = phasePresent.map((_, phase) => `in-0/${phase + 1}`),
  ) =>
    f.bot.notifyPowerAlarm('fcplcn-boiler', 'Котельная', {
      bootId: 'live',
      uptimeMs: 1000,
      enabled: true,
      items: [{ id: 'mains', name: 'Ввод <дом>', notify, inputIds, phasePresent, phaseAlarms }],
    });
  const messages = () => f.transport.sent.map(({ reply }) => reply.text);
  try {
    f.bot.start();
    await until(() => f.bot.snapshot().state === 'running');
    await report([false, true, true], [false, false, false]);
    await report([true, true, true]);
    assert.equal(messages().length, 0);
    await report([false, true, true]);
    assert.equal(messages().length, 1);
    assert.match(messages().at(-1)!, /Ввод &lt;дом&gt;.*Пропала фаза L1/s);
    await report([null, true, true]);
    await report([false, true, true]);
    assert.equal(messages().length, 1);
    await report([true, true, true]);
    await report([true, true, true]);
    assert.equal(messages().length, 2);
    assert.match(messages().at(-1)!, /Вернулась фаза L1/);

    await report([false, false, false]);
    assert.equal(messages().length, 3);
    assert.match(messages().at(-1)!, /Отключились все три фазы/);
    await report([false, true, false]);
    assert.equal(messages().length, 4);
    assert.match(messages().at(-1)!, /Вернулась фаза L2/);
    await report([false, false, false]);
    assert.equal(messages().length, 5);
    assert.match(messages().at(-1)!, /Пропала фаза L2/);
    await report([true, true, true]);
    assert.equal(messages().length, 6);
    assert.match(messages().at(-1)!, /Все три фазы восстановлены/);

    await report([false, true, true]);
    await report([true, true, true], [false, false, false], true, ['in-0/4', 'in-0/2', 'in-0/3']);
    await report([false, false, false], [true, true, true], false);
    assert.equal(messages().length, 7, 'rebinding and disabling cannot report a recovery');
    await report([false]);
    assert.equal(messages().length, 8);
    assert.match(messages().at(-1)!, /Питание отключено/);
    await report([true]);
    assert.equal(messages().length, 9);
    assert.match(messages().at(-1)!, /Питание восстановлено/);
  } finally {
    await f.close();
  }
});

test('private last-contact pairing is visible before authorization; groups and forged people cannot control', async () => {
  const f = fixture();
  try {
    f.bot.start();
    await until(() => f.bot.snapshot().state === 'running');
    const denied = await f.send(1, '/start', 99);
    assert.equal(denied.parse_mode, 'HTML');
    assert.match(denied.text, /<b>Ваш Chat ID:<\/b> <code>99<\/code>/);
    assert.doesNotMatch(denied.text, /Дом|Розетк/);
    assert.equal(denied.reply_markup.remove_keyboard, true);
    assert.equal(f.store.snapshot().lastContact?.chatId, '99');
    assert.equal(f.store.snapshot().lastContact?.username, 'sergey');
    assert.equal(f.store.allowed('99'), false);
    const home = await f.homeShortcut();
    const group = message(2, home);
    group.message.chat.type = 'group';
    f.transport.push(group);
    const forged = message(3, home);
    forged.message.from.id = 100;
    f.transport.push(forged);
    await until(() => f.store.cursor() === 3);
    assert.equal(f.runs.length, 0);
    assert.equal(f.store.snapshot().lastContact?.chatId, '99');
  } finally {
    await f.close();
  }
});

test('bootstrap drops pending actions, checkpoints precede live action, duplicate and stale updates never replay', async () => {
  const f = fixture();
  try {
    f.transport.bootstrap = [message(10, await f.homeShortcut())];
    f.bot.start();
    await until(() => f.bot.snapshot().state === 'running');
    assert.equal(f.runs.length, 0);
    assert.equal(f.store.cursor(), 10);
    const root = await f.send(11, '/start');
    const home = root.reply_markup.keyboard![0][0];
    await f.send(12, home);
    assert.equal(f.runs.length, 1);
    assert.equal(f.store.cursor(), 12);
    f.transport.push(message(12, home));
    f.transport.push(message(13, home, 42, stamp / 1000 - 31));
    f.transport.push(message(14, home, 42, stamp / 1000 + 1));
    await until(() => f.store.cursor() === 14);
    assert.equal(f.runs.length, 1);
    assert.equal(f.transport.sent.length, 2);
  } finally {
    await f.close();
  }
});

test('a lost keyboard update cannot retarget a second tap on the old scene shortcut', async () => {
  const f = fixture();
  try {
    f.bot.start();
    await until(() => f.bot.snapshot().state === 'running');
    const root = await f.send(1, '/start');
    const old = root.reply_markup.keyboard![0][2];
    f.definitions.find(({ id }) => id === 'prepare')!.revision++;
    f.transport.sendError = new TelegramAPIError('Нет связи с Telegram');
    f.transport.push(message(2, old));
    const refreshed = await f.send(3, old);
    assert.equal(f.runs.length, 0);
    const current = refreshed.reply_markup.keyboard![0][2];
    assert.notEqual(current, old);
    await f.send(4, current);
    assert.deepEqual(
      f.runs.map(({ sceneId }) => sceneId),
      ['prepare'],
    );
  } finally {
    await f.close();
  }
});

test('revoking access during a batch prevents the next channel and suppresses old-generation replies', async () => {
  const f = fixture();
  let release!: () => void;
  try {
    f.bot.start();
    await until(() => f.bot.snapshot().state === 'running');
    const root = await f.send(1, '/start');
    const device = await f.send(
      2,
      root.reply_markup.keyboard!.flat().find((label) => label.startsWith('🏡'))!,
    );
    const sockets = await f.send(
      3,
      device.reply_markup.keyboard!.flat().find((label) => label.includes('Розетки'))!,
    );
    f.setHook(
      () =>
        new Promise<void>((resolve) => {
          release = resolve;
        }),
    );
    f.transport.push(
      message(
        4,
        sockets.reply_markup.keyboard!.flat().find((label) => label.startsWith('🟢 Вкл все'))!,
      ),
    );
    await until(() => f.calls.length === 1);
    assert.equal(f.store.cursor(), 4, 'Durable checkpoint precedes the first physical callback');
    f.store.update({ baseRevision: 2, enabled: true, chats: [] });
    f.bot.reload();
    release();
    await until(() => f.bot.snapshot().state === 'running');
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(f.calls.length, 1);
    assert.equal(f.transport.sent.length, 3);
  } finally {
    if (release) release();
    await f.close();
  }
});

test('webhook and invalid-token conflicts fail stopped rather than competing with another bot process', async () => {
  const f = fixture();
  try {
    f.transport.conflict = true;
    f.bot.start();
    await until(() => f.bot.snapshot().state === 'error');
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(f.transport.identityCalls, 1);
    assert.match(f.bot.snapshot().error!, /вебхук/);
    f.transport.conflict = false;
    f.transport.identityError = new TelegramAPIError('Telegram отклонил токен бота', 401);
    f.bot.reload();
    await until(() => f.bot.snapshot().state === 'error');
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(f.transport.identityCalls, 2);
    assert.equal(f.transport.sent.length, 0);
  } finally {
    await f.close();
  }
});

test('network recovery discards a pending old command and rebases a weekly lower update-id epoch', async () => {
  const f = fixture();
  try {
    f.store.bootstrapCheckpoint(5000);
    const home = await f.homeShortcut();
    f.transport.bootstrap = [message(50, home)];
    f.bot.start();
    await until(() => f.bot.snapshot().state === 'running');
    assert.equal(f.store.cursor(), 50);
    assert.equal(f.runs.length, 0);
    const updates = f.transport.updates.bind(f.transport);
    let failed = false;
    f.transport.updates = async (offset, timeout, signal) => {
      if (offset === 52 && !failed) {
        failed = true;
        throw new TelegramAPIError('Нет связи с Telegram');
      }
      return updates(offset, timeout, signal);
    };
    f.transport.bootstrap = [message(52, home)];
    await f.send(51, '/start');
    await until(() => f.transport.polls.filter((offset) => offset === -1).length === 2);
    await until(() => f.bot.snapshot().state === 'running');
    assert.equal(f.runs.length, 0, 'A command pending during reconnect is not executed');
    assert.equal(f.store.cursor(), 52);
    await f.send(53, '/start');
    assert.equal(f.runs.length, 0);
  } finally {
    await f.close();
  }
});

test('a failed response leaves the rest of the Telegram batch and cursor intact', async () => {
  const f = fixture();
  try {
    f.store.update({
      baseRevision: 2,
      enabled: true,
      chats: [
        { chatId: '42', name: '' },
        { chatId: '43', name: '' },
      ],
    });
    f.transport.sendError = new TelegramAPIError('Слишком много запросов', 429);
    f.transport.queued.push([message(1, '/start'), message(2, '/start', 43)]);
    f.bot.start();
    await until(() => f.transport.sent.length === 1);
    assert.equal(f.transport.sent[0].chatId, '43');
    assert.equal(f.store.cursor(), 2);
    assert.equal(f.transport.polls.filter((offset) => offset === -1).length, 1);
  } finally {
    await f.close();
  }
});

test('HTTPS transport fixes the host, forbids redirects, uses native keyboard and redacts secret-bearing failures', async () => {
  const requests: { url: string; init: RequestInit }[] = [];
  const client = new TelegramClient(token, (async (url, init) => {
    requests.push({ url: String(url), init: init! });
    return new Response(
      JSON.stringify({
        ok: true,
        result: String(url).endsWith('/getMe')
          ? { id: 1, is_bot: true, first_name: 'FCPLCn', username: 'FCPLCn_bot' }
          : { message_id: 1 },
      }),
    );
  }) as typeof fetch);
  const signal = new AbortController().signal;
  await client.identity(signal);
  const html = `<b>${'&amp;'.repeat(1000)}</b>`;
  await client.send(
    '42',
    {
      text: html,
      parse_mode: 'HTML',
      reply_markup: { keyboard: [['🏠 Я дома']], resize_keyboard: true },
    },
    signal,
  );
  assert.ok(requests.every((request) => request.url.startsWith('https://api.telegram.org/bot')));
  assert.ok(requests.every((request) => request.init.redirect === 'error'));
  const message = JSON.parse(requests[1].init.body as string);
  assert.equal(message.text, html);
  assert.equal(message.parse_mode, 'HTML');
  assert.equal(message.reply_markup.keyboard[0][0], '🏠 Я дома');
  assert.deepEqual(message.link_preview_options, { is_disabled: true });
  const photo = Buffer.from([137, 80, 78, 71]);
  const replyMarkup = { keyboard: [['📈 24 часа', '📈 7 дней']], resize_keyboard: true };
  const caption = 'Метео <датчик> за 24 часа';
  await client.send(
    '42',
    { text: html, chart: { photo, caption }, reply_markup: replyMarkup },
    signal,
  );
  const photoRequest = requests[2];
  assert.match(photoRequest.url, /^https:\/\/api.telegram.org\/bot[^/]+\/sendPhoto$/);
  assert.equal(photoRequest.init.redirect, 'error');
  const upload = photoRequest.init.body;
  assert.ok(upload instanceof FormData);
  assert.equal(upload.get('chat_id'), '42');
  assert.equal(upload.get('caption'), caption);
  assert.equal(upload.get('parse_mode'), null);
  assert.deepEqual(JSON.parse(String(upload.get('reply_markup'))), replyMarkup);
  const file = upload.get('photo');
  assert.ok(file instanceof File);
  assert.equal(file.type, 'image/png');
  assert.deepEqual(Buffer.from(await file.arrayBuffer()), photo);
  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);
  await client.send(
    '42',
    { text: 'Тревога', alarmPhoto: { photo: jpeg, caption: 'Тревога' }, reply_markup: {} },
    signal,
  );
  const camera = (requests[3].init.body as FormData).get('photo');
  assert.ok(camera instanceof File);
  assert.equal(camera.type, 'image/jpeg');
  assert.equal(camera.name, 'camera.jpg');
  assert.deepEqual(Buffer.from(await camera.arrayBuffer()), jpeg);
  const cameraKeyboard = { keyboard: [['📷 Гараж', '⬅️ Назад']], is_persistent: true };
  await client.send(
    '42',
    {
      text: '<b>Камеры</b>',
      parse_mode: 'HTML',
      cameraPhoto: { photo: jpeg, caption: '📷 Гараж <ворота>' },
      reply_markup: cameraKeyboard,
    },
    signal,
  );
  const requestedPhoto = requests[4];
  assert.match(requestedPhoto.url, /^https:\/\/api.telegram.org\/bot[^/]+\/sendPhoto$/);
  const cameraUpload = requestedPhoto.init.body;
  assert.ok(cameraUpload instanceof FormData);
  assert.equal(cameraUpload.get('chat_id'), '42');
  assert.equal(cameraUpload.get('caption'), '📷 Гараж <ворота>');
  assert.equal(cameraUpload.get('parse_mode'), null);
  assert.deepEqual(JSON.parse(String(cameraUpload.get('reply_markup'))), cameraKeyboard);
  const uploadedJpeg = cameraUpload.get('photo');
  assert.ok(uploadedJpeg instanceof File);
  assert.equal(uploadedJpeg.type, 'image/jpeg');
  assert.deepEqual(Buffer.from(await uploadedJpeg.arrayBuffer()), jpeg);
  const failing = new TelegramClient(token, (async () => {
    throw new Error('Failed https://api.telegram.org/bot' + token);
  }) as typeof fetch);
  await assert.rejects(
    failing.identity(signal),
    (error: unknown) =>
      error instanceof Error && !error.message.includes(token) && /Нет связи/.test(error.message),
  );
  const rateLimited = new TelegramClient(
    token,
    (async () =>
      new Response(
        JSON.stringify({
          ok: false,
          error_code: 429,
          description: token,
          parameters: { retry_after: 999 },
        }),
        { status: 429 },
      )) as typeof fetch,
  );
  await assert.rejects(
    rateLimited.identity(signal),
    (error: unknown) =>
      error instanceof TelegramAPIError &&
      error.retryAfter === 60 &&
      !error.message.includes(token),
  );
});

test('a retired bootstrap cannot overwrite the replacement token replay cursor', async () => {
  const f = fixture();
  const rebase = f.store.bootstrapCheckpoint.bind(f.store);
  const rebases: number[] = [];
  f.store.bootstrapCheckpoint = (id) => {
    rebases.push(id);
    rebase(id);
  };
  const observe = f.store.observeContact.bind(f.store);
  let switched = false;
  f.store.observeContact = (contact) => {
    observe(contact);
    if (switched) return;
    switched = true;
    f.store.update({
      baseRevision: 2,
      enabled: true,
      token: token + 'new',
      chats: [{ chatId: '42', name: '' }],
    });
    f.bot.reload();
  };
  try {
    f.transport.bootstrap = [message(999, '/start')];
    f.bot.start();
    await until(() => switched && f.bot.snapshot().state === 'running');
    assert.equal(
      rebases.includes(999),
      false,
      'The invalidated bootstrap must not persist against a new token',
    );
    assert.equal(f.store.cursor(), 0);
    assert.equal(f.calls.length, 0);
  } finally {
    await f.close();
  }
});

test('failed durable checkpoint disables access before any command callback', async () => {
  const f = fixture();
  const directory = join(f.store.path, '..');
  const saved = directory + '-saved';
  let sabotaged = false;
  try {
    f.bot.start();
    await until(() => f.bot.snapshot().state === 'running');
    const root = await f.send(1, '/start');
    renameSync(directory, saved);
    writeFileSync(directory, 'not a directory');
    sabotaged = true;
    f.transport.push(message(2, root.reply_markup.keyboard![0][0]));
    await until(() => f.store.error !== null);
    assert.equal(f.bot.snapshot().state, 'error');
    assert.equal(f.store.allowed('42'), false);
    assert.equal(f.runs.length, 0);
  } finally {
    if (sabotaged) {
      unlinkSync(directory);
      renameSync(saved, directory);
    }
    await f.close();
  }
});

test('a token check cannot report success after the administrator replaces its saved credentials', async () => {
  const f = fixture();
  let release!: (value: { id: number; username: string; name: string }) => void;
  f.transport.identity = () =>
    new Promise((resolve) => {
      release = resolve;
    });
  try {
    const checked = f.bot.test();
    f.store.update({
      baseRevision: 2,
      enabled: true,
      token: token + 'new',
      chats: [{ chatId: '42', name: '' }],
    });
    release({ id: 1, username: 'retired_bot', name: 'Retired' });
    await assert.rejects(
      checked,
      (error: unknown) => error instanceof TelegramAPIError && error.code === 409,
    );
    assert.equal(f.transport.sent.length, 0);
  } finally {
    await f.close();
  }
});
