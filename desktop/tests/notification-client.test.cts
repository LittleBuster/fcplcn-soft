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
      const before = url.searchParams.get('before');
      if (before) state.beforePage?.(before);
      const offset = before
        ? state.notifications.findIndex((row: WireObject) => row.id === before) + 1
        : 0;
      // The cloud joins the boundary to the user's current receipts.
      if (before && !offset) return ok({ unread: 0, notifications: [] });
      if (before && state.failNextPage) {
        state.failNextPage = false;
        return { status: 503 };
      }
      const notifications = state.notifications.slice(offset, offset + 80);
      return ok({
        unread: state.notifications.filter((row: WireObject) => !row.read).length,
        notifications,
        ...(offset + 80 < state.notifications.length && { nextBefore: notifications.at(-1).id }),
      });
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

test('Home recovers unread alarms beyond the first page without replaying old alerts', async (t) => {
  const since = 1_800_000_000_000_000;
  const f = await fixture(t, since);
  const alarm = f.notify({ kind: 'leak', receivedUs: since + 1 });
  f.notifications.push(
    ...Array.from({ length: 80 }, () => f.notify({ receivedUs: since + 2, read: true })),
    alarm,
    f.notify({ receivedUs: since - 1 }),
  );
  f.failNextPage = true;
  f.start();
  await until(() => f.reads >= 2 && f.counts.length > 0);
  f.wake();
  await until(() => f.received.length > 0);
  assert.deepEqual(
    f.received.map((row) => row.id),
    [alarm.id],
  );
  const path = '/notifications?before=' + f.notifications[79].id;
  const page = await f.api.portal(null, 'cloud', path);
  assert.equal(page.notifications[0].id, alarm.id);
  await assert.rejects(f.api.portal(null, 'cloud', path + '?before=bad'), { code: 'FORBIDDEN' });
  const newer = f.notify({ kind: 'security', receivedUs: since + 3 });
  f.notifications.unshift(
    ...Array.from({ length: 80 }, () => f.notify({ receivedUs: since + 4, read: true })),
    newer,
  );
  f.wake();
  await until(() => f.received.length > 1);
  assert.deepEqual(
    f.received.map((row) => row.id),
    [alarm.id, newer.id],
  );
});

test('a pruned alarm photo on page two does not suppress the authorized text or replay alerts', async (t) => {
  const since = 1_800_000_000_000_000;
  const f = await fixture(t, since);
  const alarm = f.notify({ hasPhoto: true, receivedUs: since + 1 });
  const other = f.notify({ receivedUs: since + 2 });
  f.notifications.push(
    other,
    ...Array.from({ length: 79 }, () => f.notify({ read: true, receivedUs: since + 2 })),
    alarm,
  );
  f.jpeg = () => {
    alarm.hasPhoto = false;
    return { status: 404 };
  };
  f.start();
  await until(() => !alarm.hasPhoto && f.received.length >= 1);
  f.wake();
  await until(() => f.received.length >= 2);
  assert.deepEqual(
    f.received.map((row) => row.id),
    [other.id, alarm.id],
  );
  assert.equal(f.received[1].photo, undefined);
});

test('revoking a different home between pages preserves the remaining alarms', async (t) => {
  const since = 1_800_000_000_000_000;
  const f = await fixture(t, since);
  const other = { ...f.homes[0], id: randomUUID() };
  f.homes.push(other);
  await f.api.homes();
  f.start();
  await until(() => f.reads >= 2);
  const first = f.notify({ receivedUs: since + 1 });
  const second = f.notify({ receivedUs: since + 2 });
  const boundary = f.notify({ homeId: other.id, receivedUs: since + 3 });
  f.notifications.push(
    ...Array.from({ length: 79 }, () => f.notify({ read: true, receivedUs: since + 4 })),
    boundary,
    second,
    first,
  );
  f.beforePage = (id: string) => {
    if (id === boundary.id) f.notifications.splice(79, 1);
  };
  f.wake();
  await until(() => f.received.length >= 2);
  f.wake();
  await until(() => f.counts.length >= 5);
  assert.deepEqual(
    f.received.map((row) => row.id),
    [first.id, second.id],
  );
});

test('a changing cursor cannot loop or discard a pending photo receipt check', async (t) => {
  const since = 1_800_000_000_000_000;
  const f = await fixture(t, since);
  f.start();
  await until(() => f.reads >= 2);
  const alarm = f.notify({ hasPhoto: true, receivedUs: since + 1 });
  f.notifications.push(
    ...Array.from({ length: 82 }, () => f.notify({ read: true, receivedUs: since + 2 })),
    alarm,
  );
  let lost = 0;
  f.jpeg = () => {
    f.beforePage = () => {
      if (++lost <= 3) f.notifications.splice(79, 1);
    };
    return { status: 404 };
  };
  f.wake();
  await until(() => lost >= 2);
  assert.equal(lost, 2);
  assert.equal(f.received.length, 0);
  f.beforePage = undefined;
  f.wake();
  await until(() => f.received.length >= 1);
  assert.deepEqual(
    f.received.map((row) => row.id),
    [alarm.id],
  );
  assert.equal(f.received[0].photo, undefined);
});

test('a changing unread count cannot hide a photo receipt displaced to page three', async (t) => {
  const since = 1_800_000_000_000_000;
  const f = await fixture(t, since);
  f.start();
  await until(() => f.reads >= 2);
  const alarm = f.notify({ hasPhoto: true, receivedUs: since + 1 });
  const late = f.notify({ receivedUs: since + 2 });
  f.notifications.push(
    ...Array.from({ length: 159 }, () => f.notify({ read: true, receivedUs: since + 3 })),
    alarm,
  );
  f.jpeg = () => {
    f.beforePage = () => {
      // Page one reported one unread alarm. Page two now ends on another unread row.
      f.beforePage = undefined;
      f.notifications.splice(159, 0, late);
    };
    return { status: 404 };
  };
  f.wake();
  await until(() => f.received.some((event) => event.id === late.id));
  f.wake();
  await until(() => f.counts.length >= 5);
  assert.deepEqual(f.received.map((row) => row.id).sort(), [alarm.id, late.id].sort());
  assert.equal(f.received.find((row) => row.id === alarm.id)?.photo, undefined);
});

test('a late commit behind two full pages of seen receipts rings only once', async (t) => {
  const since = 1_800_000_000_000_000;
  const f = await fixture(t, since);
  const alarm = f.notify({ receivedUs: since + 1 });
  const newer = f.notify({ receivedUs: since + 3 });
  f.notifications.push(
    newer,
    ...Array.from({ length: 159 }, () => f.notify({ receivedUs: since + 2, read: true })),
  );
  f.start();
  await until(() => f.reads >= 2 && f.received.length === 1);
  f.notifications.push(alarm, f.notify({ receivedUs: since - 1 }));
  f.wake();
  await until(() => f.received.length >= 2);
  f.wake();
  await until(() => f.counts.length >= 4);
  assert.deepEqual(
    f.received.map((row) => row.id),
    [newer.id, alarm.id],
  );
});

test('polling a long inbox only overlaps one page and never replays older alarms', async (t) => {
  const since = 1_800_000_000_000_000;
  const f = await fixture(t, since);
  f.notifications.push(...Array.from({ length: 600 }, () => f.notify({ receivedUs: since + 1 })));
  f.start();
  await until(() => f.received.length >= 600 && f.counts.length >= 2);
  const before = f.reads;
  f.wake();
  await until(() => f.reads >= before + 2);
  assert.equal(f.reads - before, 2);
  assert.equal(f.received.length, 600);
  assert.equal(new Set(f.received.map((row) => row.id)).size, 600);
  const delayed = f.notify({ receivedUs: since });
  f.notifications.push(delayed);
  f.wake();
  await until(() => f.received.length >= 601);
  assert.equal(f.received.length, 601);
  assert.equal(f.received.at(-1)?.id, delayed.id);
  assert.equal(new Set(f.received.map((row) => row.id)).size, 601);
});

test('a new unread item between pages cannot displace the final alarm', async (t) => {
  const since = 1_800_000_000_000_000;
  const f = await fixture(t, since);
  f.start();
  await until(() => f.reads >= 2);
  const alarm = f.notify({ receivedUs: since + 1 });
  const late = f.notify({ receivedUs: since + 2 });
  f.notifications.push(
    ...Array.from({ length: 159 }, () => f.notify({ read: true, receivedUs: since + 3 })),
    alarm,
  );
  f.beforePage = () => {
    f.beforePage = undefined;
    f.notifications.splice(159, 0, late);
  };
  f.wake();
  await until(() => f.received.length >= 1);
  f.wake();
  await until(() => f.counts.length >= 4);
  assert.deepEqual(f.received.map((row) => row.id).sort(), [alarm.id, late.id].sort());
});

test('periodic reconciliation finds a deep arrival even when the unread count stays equal', async (t) => {
  const since = 1_800_000_000_000_000;
  const f = await fixture(t, since);
  const first = f.notify({ receivedUs: since + 2 });
  f.notifications.push(
    ...Array.from({ length: 160 }, () => f.notify({ read: true, receivedUs: since + 3 })),
    first,
  );
  f.start();
  await until(() => f.received.length >= 1 && f.reads >= 5);
  first.read = true;
  const late = f.notify({ receivedUs: since + 1 });
  f.notifications.push(late);
  const clock = Date.now;
  t.mock.method(Date, 'now', () => clock() + 300_001);
  f.wake();
  await until(() => f.received.length >= 2);
  assert.deepEqual(
    f.received.map((row) => row.id),
    [first.id, late.id],
  );
});

test('a revoked receipt suppresses the alarm text after photo retrieval fails', async (t) => {
  const since = 1_800_000_000_000_000;
  const f = await fixture(t, since);
  f.notifications.push(f.notify({ hasPhoto: true, receivedUs: since + 1 }));
  f.jpeg = () => {
    f.notifications.length = 0;
    return { status: 404 };
  };
  f.start();
  await until(() => f.counts.includes(0));
  f.wake();
  await until(() => f.counts.filter((count) => count === 0).length >= 2);
  assert.equal(f.received.length, 0);
});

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
  assert.equal(f.counts.at(-1), 3);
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
