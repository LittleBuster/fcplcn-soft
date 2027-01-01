/**
 * @file history-routes.test.ts
 * @brief Graph endpoint classification and period query validation.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { readHubHistory, type HistoryReaders } from '../server/history-query.js';
import type { ConnectionFleetHistory, DeviceOutage } from '../shared/activity.js';
import {
  historyPeriodFromQuery,
  historyRoute,
  type HistoryRoute,
} from '../shared/history-routes.js';

const deviceId = 'fcplcn-test';
const root = `/devices/${deviceId}`;

test('one history classifier validates all graph paths and the single optional period', () => {
  const paths: [string, HistoryRoute][] = [
    [`${root}/meteo/room-1/history`, { kind: 'meteo', deviceId, itemId: 'room-1' }],
    [`${root}/thermostats/floor-1/history`, { kind: 'thermostats', deviceId, itemId: 'floor-1' }],
    [`${root}/heating/history`, { kind: 'heating', deviceId }],
    [`${root}/runtime/history`, { kind: 'runtime', deviceId }],
    [`${root}/connection-history`, { kind: 'connection', deviceId }],
    ['/devices/connection-history', { kind: 'connection', deviceId: null }],
  ];
  for (const [path, route] of paths) {
    assert.deepEqual(historyRoute(path), route);
    for (const suffix of ['/', '/extra', '?period=week', '\n'])
      assert.equal(historyRoute(path + suffix), undefined);
  }
  assert.equal(historyRoute('/devices/bad-id/heating/history'), undefined);
  assert.equal(historyRoute(`${root}/meteo/roof%2Froom/history`), undefined);
  assert.equal(historyPeriodFromQuery(new URLSearchParams()), 'day');
  assert.equal(historyPeriodFromQuery(new URLSearchParams('period=week')), 'week');
  for (const query of ['period=month', 'period=', 'period=week&period=week', 'name=room'])
    assert.equal(historyPeriodFromQuery(new URLSearchParams(query)), undefined);
});

test('every history excludes forgotten PLCs before and after archive reads', async () => {
  let forgotten = false;
  const snapshot = () => ({ broker: { connected: false, error: null }, devices: [], commands: [] });
  const engine = { snapshot, isDeviceForgotten: (id: string) => forgotten && id === deviceId };
  const now = new Date().toISOString();
  const outage = {
    id: 'outage',
    deviceId,
    deviceName: 'Котельная',
    offlineAt: now,
    onlineAt: null,
    reason: 'timeout',
  } satisfies DeviceOutage;
  let reads = 0;
  const readers: HistoryReaders = {
    async runtimeHistory(_, period) {
      reads++;
      forgotten = true;
      return { from: now, to: now, period, outputs: [] };
    },
    async meteoHistory(_, __, period) {
      reads++;
      forgotten = true;
      return { deviceName: 'Котельная', sensorName: 'Подача', period, points: [] };
    },
    async thermostatHistory(_, __, period) {
      reads++;
      forgotten = true;
      return {
        deviceName: 'Котельная',
        thermostatName: 'Пол',
        from: now,
        to: now,
        period,
        points: [],
        intervals: [],
      };
    },
    async heatingHistory(_, period) {
      reads++;
      forgotten = true;
      return {
        deviceName: 'Котельная',
        from: now,
        to: now,
        period,
        sampleIntervalMs: 300_000,
        circuits: [],
        points: [],
        intervals: [],
      };
    },
    async connectionOutages() {
      reads++;
      forgotten = true;
      return [outage];
    },
  };
  const routes: HistoryRoute[] = [
    { kind: 'meteo', deviceId, itemId: 'supply' },
    { kind: 'thermostats', deviceId, itemId: 'floor' },
    { kind: 'heating', deviceId },
    { kind: 'runtime', deviceId },
    { kind: 'connection', deviceId },
  ];
  for (const route of routes) {
    forgotten = false;
    assert.equal((await readHubHistory(engine, readers, route, 'week')).status, 404);
    assert.equal((await readHubHistory(engine, readers, route, 'week')).status, 404);
  }
  assert.equal(reads, 5);
  const fleet = await readHubHistory(
    engine,
    readers,
    { kind: 'connection', deviceId: null },
    'week',
  );
  assert.equal(fleet.status, 200);
  const data = fleet.data as ConnectionFleetHistory;
  assert.deepEqual(data.outages, []);
  assert.deepEqual(data.devices, []);
});
