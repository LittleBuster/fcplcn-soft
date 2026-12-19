'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { mkdtemp, readFile, readdir, rm, stat, writeFile } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { createLogin } = require('../login.cjs');
const { ClientError } = require('../cloud.cjs');

const identity = { origin: 'https://test.example:8443', username: 'test.account' };
const input = { ...identity, password: 'sample-password', remember: true };
const remembered = { ...identity, password: '', remember: true, useSaved: true };

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'home-login-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const file = join(directory, 'cloud-login.json');
  const calls = [];
  const cloud = {
    login: async (value) => {
      calls.push(value);
      return { homes: [] };
    },
  };
  // Stand in for a platform key store, without using the developer's keychain.
  const values = new Map();
  const storage = {
    isAsyncEncryptionAvailable: async () => true,
    encryptStringAsync: async (value) => {
      const handle = 'id-' + values.size;
      values.set(handle, value);
      return Buffer.from(handle);
    },
    decryptStringAsync: async (data) => ({ result: values.get(data.toString()) }),
  };
  const client = (options = {}) =>
    createLogin({ directory, storage, cloud, platform: 'darwin', ...options });
  return { directory, file, client, calls, cloud, storage, values };
}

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
