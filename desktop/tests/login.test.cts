/**
 * @file login.test.cts
 * @brief Credential storage and session restoration tests.
 */
'use strict';
import type { WireObject } from '../model.js';

const assert: typeof import('node:assert/strict') = require('node:assert/strict');
const { test }: typeof import('node:test') = require('node:test');
const {
  mkdtemp,
  readFile,
  readdir,
  rm,
  stat,
  writeFile,
}: typeof import('node:fs/promises') = require('node:fs/promises');
const { tmpdir }: typeof import('node:os') = require('node:os');
const { join }: typeof import('node:path') = require('node:path');
const { createLogin } = require('../login.cts');
const { ClientError, HomeCloud } = require('../cloud.cts');

const identity = { origin: 'https://test.example:8443', username: 'test.account' };
const input = { ...identity, password: 'sample-password', remember: true };
const remembered = { ...identity, password: '', remember: true, useSaved: true };

/** @brief Prepare isolated test state and controlled service responses. */
async function fixture(t: import('node:test').TestContext) {
  const directory = await mkdtemp(join(tmpdir(), 'home-login-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const file = join(directory, 'cloud-login.json');
  const calls: WireObject[] = [];
  const cloud: WireObject = {
    login: async (value: WireObject) => {
      calls.push(value);
      return { homes: [] };
    },
  };
  // Stand in for a platform key store, without using the developer's keychain.
  const values = new Map();
  const storage: WireObject = {
    isAsyncEncryptionAvailable: async () => true,
    encryptStringAsync: async (value: string) => {
      const handle = 'id-' + values.size;
      values.set(handle, value);
      return Buffer.from(handle);
    },
    decryptStringAsync: async (data: Buffer) => ({ result: values.get(data.toString()) }),
  };
  const client = (options = {}) =>
    createLogin({ directory, storage, cloud, platform: 'darwin', ...options });
  return { directory, file, client, calls, cloud, storage, values };
}

test('enrollment replaces old credentials only after successful creation of a new account', async (t) => {
  const { client, cloud } = await fixture(t);
  const current = client();
  await current.login(input);
  cloud.enroll = async () => {
    throw Error('rejected');
  };
  await assert.rejects(current.enroll({ origin: identity.origin }));
  assert.equal((await current.hint()).saved, true);
  cloud.enroll = async () => ({ homes: [] });
  await current.enroll({ origin: identity.origin, existing: true });
  assert.equal((await current.hint()).saved, true);
  const origin = 'https://new.example.test';
  await current.enroll({ origin, mode: 'setup', password: input.password });
  assert.deepEqual(await client().hint(), {
    origin,
    remember: false,
    saved: false,
    username: undefined,
  });
});

test('a restart restores a login without leaking the password, session or one-time code', async (t) => {
  const { directory, file, client, calls, values } = await fixture(t);
  await writeFile(join(directory, 'cloud-origin.txt'), 'https://previous.example');
  assert.equal((await client().hint()).origin, 'https://previous.example');
  await client().login({ ...input, totp: '654321', session: 'test-cookie' });
  assert.deepEqual(JSON.parse(values.get('id-0')), { ...identity, password: input.password });
  const data = await readFile(file, 'utf8');
  for (const secret of [identity.username, input.password, '654321', 'test-cookie'])
    assert.ok(!data.includes(secret));
  if (process.platform !== 'win32') assert.equal((await stat(file)).mode & 0o777, 0o600);
  assert.deepEqual(await client().hint(), { ...identity, saved: true, remember: true });
  await client().login({ ...remembered, totp: '123456' });
  assert.deepEqual(calls.at(-1), { ...identity, password: input.password, totp: '123456' });
  await client().forget();
  assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), {
    origin: identity.origin,
    remember: false,
  });
  assert.equal((await client().hint()).saved, false);
  await assert.rejects(client().login(remembered), { code: 'PASSWORD_REQUIRED' });
});

test('saved passwords stay bound to the exact HTTPS origin, port and account', async (t) => {
  const { client, calls, file } = await fixture(t);
  await client().login(input);
  for (const change of [
    { origin: 'https://other.example' },
    { origin: 'https://test.example' },
    { username: 'other' },
  ])
    await assert.rejects(client().login({ ...remembered, ...change }), {
      code: 'PASSWORD_REQUIRED',
    });
  const record = JSON.parse(await readFile(file, 'utf8'));
  await writeFile(file, JSON.stringify({ ...record, origin: 'https://other.example' }));
  await assert.rejects(client().login({ ...remembered, origin: 'https://other.example' }), {
    code: 'PASSWORD_REQUIRED',
  });
  assert.equal(calls.length, 1);
});

test('only successful authentication can replace a remembered password', async (t) => {
  const { client, cloud, values } = await fixture(t);
  await client().login(input);
  const login = cloud.login;
  for (const code of ['INVALID_LOGIN', 'TOTP_REQUIRED']) {
    cloud.login = async () => {
      throw new ClientError('Rejected', code);
    };
    await assert.rejects(client().login({ ...input, password: 'wrong' }), { code });
  }
  assert.equal(values.size, 1);
  cloud.login = login;
  await client().login({ ...remembered, remember: false });
  assert.equal((await client().hint()).remember, false);
  await assert.rejects(client().login(remembered), { code: 'PASSWORD_REQUIRED' });
});

test('a locked keychain or insecure Linux backend cannot cause plaintext storage', async (t) => {
  const { client, storage, file, values } = await fixture(t);
  for (const platform of ['darwin', 'linux', 'win32']) {
    storage.isAsyncEncryptionAvailable = async () => platform === 'linux';
    storage.getSelectedStorageBackend = () => 'basic_text';
    const result = await client({ platform }).login(input);
    assert.match(result.warning, /хранилище/);
    assert.deepEqual(result.homes, []);
    assert.equal(values.size, 0);
    assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), {
      origin: identity.origin,
      remember: true,
    });
  }
});

test('preview never loads, saves or clears real credentials', async (t) => {
  const { client, directory } = await fixture(t);
  const demo = client({ preview: true });
  await demo.login(input);
  assert.deepEqual(await readdir(directory), []);
  await client().login(input);
  assert.equal((await demo.hint()).saved, false);
  await demo.forget();
  assert.equal((await client().hint()).saved, true);
});

/** @brief Simulate cloud sessions across application restarts. */
async function sessions(t: import('node:test').TestContext) {
  const store = await fixture(t);
  const cookie = '__Host-fcplcn_cloud=' + 'a'.repeat(43);
  const csrfToken = 'x'.repeat(43);
  const user = {
    id: '60cce89e-bfef-4185-99d1-ae8bd68f6464',
    username: identity.username,
    isAdmin: true,
    totpEnabled: true,
  };
  const session = {
    status: 200,
    cookies: [cookie + '; Path=/; HttpOnly; SameSite=Strict; Max-Age=86400; Secure'],
    data: { authenticated: true, user, csrfToken },
  };
  const homes = [{ id: '2aca7b01-d99a-42e5-b65a-a72462bebe70', role: 'owner', name: 'Дом' }];
  const routes: Record<string, unknown> = {
    'POST /auth/login': session,
    'GET /session': session,
    'GET /homes': { status: 200, data: { homes } },
    'POST /auth/logout': { status: 200, data: { ok: true } },
  };
  const calls: WireObject[] = [];
  function start(options?: WireObject) {
    const cloud = new HomeCloud(async (url: URL, request: WireObject) => {
      const path = request.method + ' ' + url.pathname.replace(/^\/api\/v1/, '');
      calls.push({ ...request, path, origin: url.origin });
      if (!routes[path]) throw Error('Offline');
      return structuredClone(await routes[path]);
    });
    const client = store.client({ cloud, ...options });
    return { client, cloud };
  }
  const paths = () => calls.map((entry) => entry.path);
  return { ...store, start, cookie, csrfToken, routes, calls, paths, user, homes };
}

test('only an opted-in encrypted ticket resumes the server session with current permissions', async (t) => {
  const { start, file, calls, paths, cookie, csrfToken, user, homes } = await sessions(t);
  const first = start();
  await first.client.login({ ...input, totp: '654321', restore: true });
  assert.equal((await first.client.hint()).restore, true);
  await first.client.close();
  assert.equal(first.cloud.session, undefined);
  assert.equal(await start({ preview: true }).client.restore(), null);
  user.isAdmin = false;
  homes[0].role = 'viewer';
  const next = start();
  const result = await next.client.restore();
  assert.equal(result.user.isAdmin, false);
  assert.equal(result.user.totpEnabled, true);
  assert.equal(result.homes[0].role, 'viewer');
  assert.deepEqual(paths(), ['POST /auth/login', 'GET /homes', 'GET /session', 'GET /homes']);
  for (const request of calls.slice(2)) {
    assert.equal(request.origin, identity.origin);
    assert.equal(request.headers.Cookie, cookie);
    assert.equal(request.body, undefined);
  }
  const disk = await readFile(file, 'utf8');
  const visible = JSON.stringify([result, await next.client.hint()]);
  for (const secret of [cookie, csrfToken, input.password, '654321']) {
    assert.ok(!disk.includes(secret));
    assert.ok(!visible.includes(secret));
  }
  await Promise.all([next.cloud.logout(), next.client.forget()]);
  assert.equal(calls.at(-1)!.path, 'POST /auth/logout');
  assert.equal(calls.at(-1)!.headers['X-FCPLCN-CSRF'], csrfToken);
  assert.equal(await start().client.restore(), null);
  assert.equal((await start().client.hint()).saved, false);
});

test('the profile can enable and disable session restore without changing the saved password', async (t) => {
  const { start, paths } = await sessions(t);
  const first = start();
  await first.client.login(input);
  await first.client.close();
  assert.equal(paths().at(-1), 'POST /auth/logout');
  const second = start();
  assert.equal(await second.client.restore(), null);
  await second.client.login(remembered);
  assert.equal(await second.client.setRestore(true), true);
  await second.client.close();
  const third = start();
  assert.ok(await third.client.restore());
  assert.equal(await third.client.setRestore(false), false);
  await third.client.close();
  assert.equal(paths().at(-1), 'POST /auth/logout');
  const fourth = start();
  assert.equal(await fourth.client.restore(), null);
  assert.deepEqual(await fourth.client.hint(), {
    ...identity,
    saved: true,
    remember: true,
    restore: false,
  });
  await fourth.client.login({ ...remembered, remember: false, restore: true });
  await assert.rejects(fourth.client.setRestore(true), /Запомнить/);
  await fourth.client.close();
  assert.equal(await start().client.restore(), null);
});

test('an expired or mismatched session is dropped without replaying password or second factor', async (t) => {
  const { start, routes, paths, user, csrfToken } = await sessions(t);
  for (const reply of [
    { status: 401 },
    { status: 200, data: { authenticated: false } },
    { status: 200, data: { authenticated: true, user, csrfToken: 'y'.repeat(43) } },
    {
      status: 200,
      data: {
        authenticated: true,
        user: { ...user, id: '624b02a0-cb80-40eb-accb-188c9041bb41' },
        csrfToken,
      },
    },
  ]) {
    const first = start();
    await first.client.login({ ...input, restore: true });
    await first.client.close();
    routes['GET /session'] = reply;
    const offset = paths().length;
    const next = start();
    assert.equal(await next.client.restore(), null);
    assert.equal(next.cloud.session, undefined);
    assert.equal((await next.client.hint()).saved, true);
    assert.equal(await start().client.restore(), null);
    assert.deepEqual(paths().slice(offset), ['GET /session']);
  }
});

test('a session check needs the original secure origin and tolerates temporary outages', async (t) => {
  const { start, routes, file, paths } = await sessions(t);
  const first = start();
  await first.client.login({ ...input, restore: true });
  await first.client.close();
  const record = JSON.parse(await readFile(file, 'utf8'));
  await writeFile(file, JSON.stringify({ ...record, origin: 'https://other.example' }));
  assert.equal(await start().client.restore(), null);
  assert.deepEqual(paths(), ['POST /auth/login', 'GET /homes']);
  await writeFile(file, JSON.stringify(record));
  const homes = routes['GET /homes'];
  delete routes['GET /homes'];
  const retry = start();
  await assert.rejects(retry.client.restore(), /подключиться/);
  assert.equal(retry.cloud.session, undefined);
  routes['GET /homes'] = homes;
  assert.ok(await retry.client.restore());
  assert.deepEqual(paths().slice(2), ['GET /session', 'GET /homes', 'GET /session', 'GET /homes']);
  routes['GET /session'] = { status: 200, data: { authenticated: false } };
  await assert.rejects(retry.cloud.refreshAccount(), { code: 'SESSION_EXPIRED' });
  await retry.client.close();
  const count = paths().length;
  assert.equal(await start().client.restore(), null);
  assert.equal(paths().length, count);
});

test('changing credentials revokes resumption and quits with the fresh cookie', async (t) => {
  const { start, routes, user, calls } = await sessions(t);
  const { client, cloud } = start();
  await client.login({ ...input, restore: true });
  const cookie = '__Host-fcplcn_cloud=' + 'b'.repeat(43);
  routes['POST /auth/account'] = {
    status: 200,
    cookies: [cookie + '; Path=/; HttpOnly; SameSite=Strict; Max-Age=86400; Secure'],
    data: { authenticated: true, user: { ...user, username: 'other' }, csrfToken: 'y'.repeat(43) },
  };
  await cloud.portal(
    undefined,
    'cloud',
    '/auth/account',
    'POST',
    { username: 'other' },
    undefined,
    {
      forget: client.forget,
    },
  );
  assert.equal((await client.hint()).saved, false);
  await client.close();
  assert.equal(calls.at(-1)!.path, 'POST /auth/logout');
  assert.equal(calls.at(-1)!.headers.Cookie, cookie);
  assert.equal(await start().client.restore(), null);
});

test('a concurrent forget cannot resume a ticket loaded from the keychain late', async (t) => {
  const { start, paths, storage } = await sessions(t);
  const first = start();
  await first.client.login({ ...input, restore: true });
  await first.client.close();
  const next = start();
  const pending = Promise.withResolvers<void>();
  const read = Promise.withResolvers<void>();
  const original = storage.decryptStringAsync;
  storage.decryptStringAsync = async (data: Buffer) => {
    read.resolve();
    await pending.promise;
    return original(data);
  };
  const restore = next.client.restore();
  await read.promise;
  await next.client.forget();
  pending.resolve();
  assert.equal(await restore, null);
  assert.equal(next.cloud.session, undefined);
  assert.deepEqual(paths(), ['POST /auth/login', 'GET /homes']);
});
