/** @file The panel approves an exact main build through the local host's one-time mailbox. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, rm, rmdir, utimes, writeFile } from 'node:fs/promises';
import { setTimeout as wait } from 'node:timers/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type { AddressInfo } from 'node:net';
import { loadConfig } from '../server/config.js';
import { createHubServer } from '../server/http.js';

const current = 'a'.repeat(40);
const version = 'b'.repeat(40);
const password = 'testing-hub-web';
const nonce = '1'.repeat(32);
const next = '2'.repeat(32);
test('only a local authenticated admin can approve a matching offer, one job at a time', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'fcplcn-hub-update-'));
  const config = loadConfig(
    {
      FCPLCN_HUB_DATA_DIR: dir,
      FCPLCN_HUB_UPDATE_DIR: dir,
      FCPLCN_HUB_PASSWORD: password,
      FCPLCN_HUB_RELEASE: current,
      FCPLCN_HUB_VERSION: '0.1.52',
    },
    [],
  );
  const requests = join(dir, 'requests');
  const status = join(dir, 'status', 'state.json');
  await mkdir(join(dir, 'status'));
  await mkdir(requests);
  const server = createHubServer({
    webDir: dir,
    config,
    product: { id: 'fcplcn', name: 'FCPLCn', fullName: 'Future City PLC Next' },
    engine: {
      async start() {},
      async stop() {},
      rename() {},
      snapshot: () => ({ broker: { connected: true, error: null }, commands: [], devices: [] }),
      async command() {
        throw Error('unexpected command');
      },
    },
  });
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(dir, { recursive: true, force: true });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  const endpoint = base + '/api/v1/system/update';
  let cookie = '';
  const post = (path: string, data: unknown, origin = base) =>
    fetch(endpoint + path, {
      method: 'POST',
      headers: { origin, cookie, 'content-type': 'application/json' },
      body: JSON.stringify(data),
    });
  const get = async () =>
    (await (await fetch(endpoint, { headers: { cookie } })).json()) as Record<string, unknown>;
  const approve = { version, adminPassword: password };
  assert.equal((await post('/install', approve)).status, 401);
  const login = await fetch(base + '/api/v1/auth/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: 'admin', password }),
  });
  cookie = login.headers.get('set-cookie')!.split(';')[0];
  assert.equal((await get()).status, 'disabled');
  const offer = {
    current,
    version,
    availableVersion: '0.1.53',
    status: 'available',
    nonce,
    private: 'never shared',
  };
  await writeFile(status, JSON.stringify(offer));
  await utimes(status, 1, 1);
  assert.equal((await get()).status, 'disabled');
  await writeFile(status, JSON.stringify({ ...offer, status: 'done' }));
  assert.equal((await get()).status, 'disabled');
  await writeFile(status, JSON.stringify({ ...offer, role: 'cloud' }));
  assert.equal((await get()).status, 'disabled');
  await writeFile(status, JSON.stringify({ ...offer, role: 'hub' }));
  assert.equal((await get()).status, 'available');
  await writeFile(status, JSON.stringify(offer));
  assert.deepEqual(await get(), {
    current,
    version,
    currentVersion: '0.1.52',
    availableVersion: '0.1.53',
    status: 'available',
  });
  assert.equal((await post('/install', approve, 'https://other.invalid')).status, 403);
  assert.equal((await post('/install', { ...approve, adminPassword: 'wrong' })).status, 403);
  assert.equal((await post('/install', { ...approve, version: 'other' })).status, 409);
  assert.deepEqual(await readdir(requests), []);
  async function signal(name: string) {
    for (let i = 0; i < 100 && !(await readdir(requests)).length; i++) await wait(10);
    assert.deepEqual(await readdir(requests), [name]);
    await rmdir(join(requests, name));
  }
  const check = post('/check', {});
  await signal('check-' + nonce);
  await writeFile(status, JSON.stringify({ ...offer, nonce: next }));
  assert.equal((await check).status, 202);
  assert.equal((await post('/check', {})).status, 429);
  const install = post('/install', approve);
  await signal('install-' + next);
  await writeFile(
    status,
    JSON.stringify({ ...offer, nonce, job: next, status: 'updating', progress: 20 }),
  );
  const answer = await install;
  assert.equal(answer.status, 202);
  assert.deepEqual(await answer.json(), {
    current,
    version,
    currentVersion: '0.1.52',
    availableVersion: '0.1.53',
    status: 'updating',
    progress: 20,
    job: next,
  });
  assert.equal((await post('/install', approve)).status, 409);
  assert.deepEqual(await readdir(requests), []);
});
