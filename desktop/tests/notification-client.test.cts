/**
 * @file notification-client.test.cts
 * @brief Event stream recovery and notification delivery tests.
 */
'use strict';
import type { WireObject } from '../model.js';

const { test }: typeof import('node:test') = require('node:test');
const assert: typeof import('node:assert/strict') = require('node:assert/strict');
const { randomUUID }: typeof import('node:crypto') = require('node:crypto');
const {
  setTimeout: delay,
}: typeof import('node:timers/promises') = require('node:timers/promises');
const { HomeCloud } = require('../cloud.cts');

const origin = 'https://cloud.example.test';
const cookie = (letter: string) => '__Host-fcplcn_cloud=' + letter.repeat(43);
const ok = (data: WireObject) => ({ status: 200, data });
const jpeg = Buffer.from([255, 216, 255, 1, 255, 217]).toString('base64');

/** @brief Wait for a notification condition with a bounded deadline. */
async function until(test: () => unknown) {
  const end = Date.now() + 3000;
  while (!test()) {
    if (Date.now() > end) throw new Error('Expected notification condition');
    await delay(5);
  }
}

/** @brief Prepare isolated test state and controlled service responses. */
async function fixture(t: import('node:test').TestContext, notificationSinceUs?: number) {
  const account = { username: 'name', id: randomUUID(), notificationsEnabled: true };
  const home = { id: randomUUID(), role: 'viewer', name: 'Дом' };
  const state: WireObject = {
    account,
    homes: [home],
    cookies: [],
    reads: 0,
    jpeg: () => ok({ jpeg }),
    notifications: [],
    notify: (patch = {}) => ({
      id: randomUUID(),
      homeId: home.id,
      homeName: home.name,
      at: new Date().toISOString(),
      read: false,
      message: 'Тревога',
      kind: 'security',
      ...patch,
    }),
  };
  let letter = 'a';
  const session = () => ({
    ...ok({ authenticated: true, user: account, csrfToken: 'x'.repeat(43), notificationSinceUs }),
    cookies: [cookie(letter) + '; Path=/; Secure; HttpOnly; SameSite=Strict'],
  });
  const api = new HomeCloud(async (url: URL, request: WireObject) => {
    assert.equal(url.origin, origin);
    const path = url.pathname.slice('/api/v1'.length);
    if (path === '/auth/login') return session();
    assert.equal(request.headers.Cookie, cookie(letter));
    if (path === '/session') return session();
    if (path === '/homes') return ok({ homes: state.homes });
    if (path === '/auth/logout') return ok({});
    if (path === '/auth/account') {
      letter = 'b';
      return session();
    }
    assert.equal(request.method, 'GET');
    if (path === '/notifications/stream') {
      assert.equal(request.headers.Accept, 'text/event-stream');
      state.cookies.push(request.headers.Cookie);
      if (state.unavailable) return new Response(null, { status: 404 });
      const stream = new ReadableStream({
        start(controller) {
          state.signal = request.signal;
          request.signal.addEventListener('abort', () => controller.error(new Error('Closed')), {
            once: true,
          });
          state.close = () => controller.close();
          state.wake = () => {
            controller.enqueue(Buffer.from(': keepalive\n\ndata: chan'));
            controller.enqueue(Buffer.from('ged\r\n\r\n'));
          };
        },
      });
      return new Response(stream, {
        headers: { 'Content-Type': 'text/event-stream; charset=utf-8' },
      });
    }
    if (path === '/notifications') {
      state.reads++;
      if (state.reads <= state.unavailableUntil) return { status: 503 };
      if (state.expired) return { status: 401 };
      return ok({ unread: state.notifications.length, notifications: state.notifications.slice() });
    }
    if (/^\/notifications\/[\da-f-]+\/photo$/.test(path)) return state.jpeg();
    throw new Error('Unknown route ' + path);
  });
  await api.login({ origin, username: account.username, password: 'test' });
  t.after(() => api.logout());
  const received: WireObject[] = [],
    counts: number[] = [];
  state.start = () =>
    api.subscribeNotifications(
      (event: WireObject) => received.push(event),
      () => (state.sessionLost = true),
      (n: number) => counts.push(n),
    );
  return Object.assign(state, { api, received, counts });
}

test('alerts received after login survive failed initial reads without ringing old history', async (t) => {
  const since = 1_800_000_000_000_000;
  const f = await fixture(t, since);
  f.unavailableUntil = 2;
  f.notifications.push(f.notify({ receivedUs: since - 1 }));
  const stop = f.start();
  await until(() => f.reads === 2);
  // The hub clock is behind the cloud. Only the server receipt time belongs to this session.
  const alarm = f.notify({ kind: 'leak', at: '2020-01-01T00:00:00.000Z', receivedUs: since + 1 });
  f.notifications.unshift(f.notify({ receivedUs: since + 2, read: true }), alarm);
  f.wake();
  await until(() => f.received.length);
  assert.deepEqual(
    f.received.map((row) => row.id),
    [alarm.id],
  );
  f.wake();
  await until(() => f.counts.length >= 2);
  stop();
  f.start();
  await until(() => f.counts.length >= 4);
  assert.equal(f.received.length, 1);
});

test('an older cloud can recover new alarms by event time after an initial outage', async (t) => {
  const f = await fixture(t);
  f.unavailableUntil = 2;
  f.notifications.push(f.notify({ at: '2020-01-01T00:00:00.000Z' }));
  f.start();
  await until(() => f.reads === 2);
  f.notifications.unshift(f.notify({ kind: 'leak' }));
  f.wake();
  await until(() => f.received.length);
  assert.deepEqual(
    f.received.map((row) => row.kind),
    ['leak'],
  );
});

test('live Home alerts use the signed-in inbox, suppress history and duplicates, and rotate cookies', async (t) => {
  const f = await fixture(t);
  f.notifications.push(f.notify());
  const stop = f.start();
  await until(() => f.reads >= 2);
  assert.deepEqual([...f.received], []);
  const cameraId = randomUUID();
  const alarm = f.notify({
    cameraId,
    hasPhoto: true,
    deviceId: 'fcplcn-1',
    authorization: 'secret',
  });
  f.notifications.unshift(alarm, f.notify({ read: true }), f.notify({ homeId: randomUUID() }));
  f.wake();
  await until(() => f.received.length);
  const { read, authorization, hasPhoto, ...delivery } = alarm;
  assert.deepEqual([...f.received], [{ ...delivery, photo: 'data:image/jpeg;base64,' + jpeg }]);
  assert.equal(f.counts.at(-1), 4);
  const photo = '/notifications/' + alarm.id + '/photo';
  assert.deepEqual(await f.api.portal(null, 'cloud', photo), { jpeg });
  await assert.rejects(f.api.portal(null, 'cloud', photo, 'POST', {}), { code: 'FORBIDDEN' });
  await assert.rejects(f.api.portal(null, 'cloud', '/notifications/stream'), { code: 'FORBIDDEN' });
  const before = f.signal;
  await f.api.portal(null, 'cloud', '/auth/account', 'POST', {});
  assert.equal(before.aborted, true);
  assert.deepEqual(f.cookies, [cookie('a'), cookie('b')]);
  f.notifications.unshift(f.notify({ kind: 'offline', recovered: true, cameraId }));
  f.wake();
  await until(() => f.received.length === 2);
  assert.equal(f.received[1].recovered, true);
  assert.equal(f.received[1].cameraId, undefined);
  stop();
  assert.equal(f.signal.aborted, true);
  assert.equal(f.sessionLost, undefined);
});

test('a late photo cannot expose a revoked home and an expired session closes the stream', async (t) => {
  const f = await fixture(t);
  f.start();
  await until(() => f.reads >= 2);
  let finish: (data: WireObject) => void;
  f.jpeg = () =>
    new Promise((resolve) => {
      finish = resolve;
    });
  f.notifications.unshift(f.notify({ hasPhoto: true }));
  f.wake();
  await until(() => finish);
  f.homes = [];
  await f.api.refreshAccount();
  finish!(ok({ jpeg }));
  f.expired = true;
  f.wake();
  await until(() => f.sessionLost);
  assert.equal(f.signal.aborted, true);
  assert.equal(f.api.session, undefined);
  assert.deepEqual([...f.received], []);
});

test('reconnect reconciles missed incidents and sign-out stops live delivery', async (t) => {
  const f = await fixture(t);
  f.start();
  await until(() => f.reads >= 2);
  f.close();
  f.notifications.unshift(f.notify({ kind: 'power' }), f.notify({ kind: 'leak' }));
  await until(() => f.received.length === 2);
  assert.equal(f.cookies.length, 2);
  assert.deepEqual(
    f.received.map((x) => x.kind),
    ['leak', 'power'],
  );
  await f.api.logout();
  assert.equal(f.signal.aborted, true);
  assert.equal(f.sessionLost, undefined);
});

test('older servers keep falling back to inbox reads while alerts are enabled', async (t) => {
  const f = await fixture(t);
  t.mock.timers.enable({ apis: ['setInterval'] });
  f.unavailable = true;
  const stop = f.start();
  await until(() => f.counts.length);
  f.notifications.unshift(f.notify({ kind: 'power' }));
  t.mock.timers.tick(30001);
  await until(() => f.received.length);
  assert.equal(f.received[0].kind, 'power');
  f.account.notificationsEnabled = false;
  await f.api.refreshAccount();
  const reads = f.reads;
  t.mock.timers.tick(30001);
  assert.equal(f.reads, reads);
  stop();
});
