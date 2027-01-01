/** @file Reuse the history readers and exercise Telegram history navigation and PNG generation. */
import assert from 'node:assert/strict';
import test from 'node:test';
import type { HeatingHistory } from '../shared/heating-history.js';
import type { HistoryPeriod } from '../shared/history-routes.js';
import type { ThermostatHistory } from '../shared/thermostat-history.js';
import type { EngineSnapshot } from '../src/engine-types.js';
import { readHubHistory } from '../server/history-query.js';
import {
  createTelegramHistoryChart,
  type TelegramHistoryRoute,
} from '../server/telegram/history.js';
import { heatingChartSvg, thermostatChartSvg } from '../server/telegram/history-chart.js';
import { TelegramMenu, type TelegramActions } from '../server/telegram/menu.js';
import type { TelegramReply } from '../server/telegram/client.js';

const deviceId = 'fcplcn-heat';
const from = '2026-12-01T00:00:00.000Z';
const middle = '2026-12-01T12:00:00.000Z';
const to = '2026-12-02T00:00:00.000Z';
const heating: HeatingHistory = {
  deviceName: 'Котельная',
  period: 'day',
  from,
  to,
  sampleIntervalMs: 300_000,
  circuits: [{ id: 'floor', name: 'Кухня' }],
  points: [
    {
      at: middle,
      boilerSupplyC: 43,
      boilerReturnC: 40,
      pumpSupplyC: 36,
      pumpReturnC: 29,
      floor: [{ id: 'floor', temperatureC: 25 }],
    },
  ],
  intervals: [{ from, to: middle, boilerOn: null, pumpOn: true, alarmOn: false }],
};
const thermostat: ThermostatHistory = {
  deviceName: 'Котельная',
  thermostatName: 'Контур <1>',
  period: 'day',
  from,
  to,
  points: [
    { at: from, temperatureC: 20 },
    { at: middle, temperatureC: null },
    { at: to, temperatureC: 22 },
  ],
  intervals: [{ from, to: middle, setpointC: 23, relayOn: true }],
};

/** @brief Return the current device state for assertions about the telegram history flow. */
function snapshot(): EngineSnapshot {
  return {
    broker: { connected: false, error: null },
    devices: [
      {
        id: deviceId,
        name: 'Котельная',
        room: '',
        boardId: 'test',
        firmwareVersion: 'test',
        bootId: 'boot',
        online: false,
        status: 'offline',
        lastSeenAt: null,
        uptimeSec: null,
        controllers: {
          thermostats: {
            kind: 'thermostats',
            fresh: false,
            receivedAt: from,
            data: { enabled: true, items: [{ id: 'heat', name: 'Контур' }] },
          },
        },
        monitoring: {
          heating: {
            fresh: false,
            enabled: true,
            boilerAssigned: true,
            pumpAssigned: true,
            boilerActual: null,
            pumpActual: null,
          },
        },
      },
    ],
    commands: [],
  };
}

test('Telegram history uses shared readers and renders weather-compatible PNG photos', async () => {
  const engine = { snapshot };
  const readers = {
    heatingHistory: async () => heating,
    thermostatHistory: async () => thermostat,
  };
  const chart = createTelegramHistoryChart(
    (route, period) => readHubHistory(engine, readers, route, period),
    snapshot,
  );
  for (const [route, caption] of [
    [{ kind: 'heating', deviceId }, /Отопление · Котельная/],
    [{ kind: 'thermostats', deviceId, itemId: 'heat' }, /Контур <1>/],
    [{ kind: 'connection', deviceId }, /Связь · Котельная/],
    [{ kind: 'connection', deviceId: null }, /Связь · все ПЛК/],
  ] satisfies [TelegramHistoryRoute, RegExp][]) {
    const result = await chart(route, 'day');
    assert.ok(result);
    assert.match(result.caption, caption);
    assert.equal(result.photo.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
  }
  assert.equal(await chart({ kind: 'connection', deviceId: 'fcplcn-missing' }, 'week'), null);
  const forgotten = createTelegramHistoryChart(
    (route, period) =>
      readHubHistory({ ...engine, isDeviceForgotten: () => true }, readers, route, period),
    snapshot,
  );
  assert.equal(await forgotten({ kind: 'heating', deviceId }, 'day'), null);
});

test('Telegram temperature traces break across missing observations and include heating panels', () => {
  const svg = thermostatChartSvg(thermostat)!;
  assert.match(svg, /Контур &lt;1&gt;/);
  assert.match(svg, /M202\.0 [\d.]+ M898\.0 [\d.]+/);
  assert.match(svg, /Работа реле/);
  assert.equal(thermostatChartSvg({ ...thermostat, points: [], intervals: [] }), null);
  const graph = heatingChartSvg(heating)!;
  assert.match(graph, /Разница подачи и обратки/);
  assert.match(graph, /Тёплый пол · все контуры/);
  assert.match(graph, /Работа оборудования/);
});

test('Telegram opens both periods for each archive independently of live PLC status', async () => {
  const requests: { route: TelegramHistoryRoute; period: HistoryPeriod }[] = [];
  let allowed = true;
  const permitted = () => allowed;
  const actions: TelegramActions = {
    snapshot,
    scenes: () => ({ definitions: [], activeRun: null, runs: [] }),
    command() {
      throw new Error('History is read-only');
    },
    runScene() {
      throw new Error('History never runs a scene');
    },
    async historyChart(route, period) {
      requests.push({ route, period });
      if (requests.length === 5) allowed = false;
      return { photo: Buffer.from([1]), caption: 'График' };
    },
  };
  const menu = new TelegramMenu(actions, 0);
  const open = async (reply: TelegramReply, label: string) => {
    const button = reply.reply_markup.keyboard?.flat().find((entry) => entry.includes(label));
    assert.ok(button, label);
    return menu.handle('42', button, permitted);
  };

  let reply = await menu.handle('42', '/start', permitted);
  assert.ok((await open(reply, 'Связь · 7 дней')).chart);
  const device = await open(reply, 'Котельная');
  assert.ok((await open(device, 'Связь · 24 часа')).chart);
  reply = await open(device, 'Отопление');
  assert.ok((await open(reply, '24 часа')).chart);
  reply = await open(await open(await open(reply, 'Назад'), 'Термостаты'), 'Контур');
  assert.ok((await open(reply, '7 дней')).chart);
  const revoked = await open(reply, '24 часа');
  assert.equal(revoked.chart, undefined);
  assert.match(revoked.text, /доступ отозван/);
  assert.deepEqual(requests, [
    { route: { kind: 'connection', deviceId: null }, period: 'week' },
    { route: { kind: 'connection', deviceId }, period: 'day' },
    { route: { kind: 'heating', deviceId }, period: 'day' },
    { route: { kind: 'thermostats', deviceId, itemId: 'heat' }, period: 'week' },
    { route: { kind: 'thermostats', deviceId, itemId: 'heat' }, period: 'day' },
  ]);
});
