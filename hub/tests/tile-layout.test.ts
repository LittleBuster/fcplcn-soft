/** @file Local dashboards share an order without exposing panel settings to the cloud uplink. */
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { loadConfig } from '../server/config.js';
import { createHubServer } from '../server/http.js';
import { TileLayoutStore, tileLayoutBytes } from '../server/pult-settings.js';
import { cloudRoute } from '../shared/cloud.js';

const endpoint = '/api/v1/tile-layout';
const light = 'fcplcn-B16/lights/lamp-1';
const heat = 'fcplcn-s3/heating/automation';
const empty = { order: [], revision: 0 };
const password = 'local-test-only';

/** @brief Create an isolated tile layout fixture for this test. */
async function fixture(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'fcplcn-local-layout-'));
  const config = loadConfig({ FCPLCN_HUB_DATA_DIR: dir, FCPLCN_HUB_PASSWORD: password }, [
    '--demo',
  ]);
  let commands = 0;
  const server = createHubServer({
    config,
    webDir: dir,
    product: { id: 'fcplcn', name: 'FCPLCn', fullName: 'Future City PLC Next' },
    engine: {
      async start() {},
      async stop() {},
      rename() {},
      snapshot: () => ({ broker: { connected: false, error: null }, commands: [], devices: [] }),
      async command() {
        commands++;
        throw Error('Unexpected PLC command');
      },
    },
  });
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>((done) => server.close(() => done()));
    await rm(dir, { recursive: true, force: true });
    assert.equal(commands, 0);
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const base = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  const call = (cookie = '', body?: unknown, origin = base) =>
    fetch(base + endpoint, {
      method: body === undefined ? 'GET' : 'PATCH',
      headers: { origin, cookie, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
  const login = async () => {
    const response = await fetch(base + '/api/v1/auth/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password }),
    });
    assert.equal(response.status, 200);
    return response.headers.get('set-cookie')!.split(';')[0];
  };
  return { dir, call, login };
}

test('only authenticated local sessions can read and rearrange tiles, even offline', async (t) => {
  const f = await fixture(t);
  assert.equal((await f.call()).status, 401);
  assert.equal((await f.call('', empty)).status, 401);
  assert(!cloudRoute('GET', '/tile-layout'));
  assert(!cloudRoute('PATCH', '/tile-layout'));
  const a = await f.login();
  const b = await f.login();
  assert.equal((await f.call(a, empty, 'https://other.invalid')).status, 403);
  assert.deepEqual(await (await f.call(b)).json(), empty);
  const orders = [
    [light, heat],
    [heat, light],
  ];
  const replies = await Promise.all([
    f.call(a, { order: orders[0], revision: 0 }),
    f.call(b, { order: orders[1], revision: 0 }),
  ]);
  assert.deepEqual(replies.map((response) => response.status).sort(), [200, 409]);
  const winner = replies[0].status === 200 ? 0 : 1;
  const saved = { order: orders[winner], revision: 1 };
  assert.deepEqual(await replies[winner].json(), saved);
  assert.deepEqual(await (await f.call(b)).json(), saved);
  assert.deepEqual(new TileLayoutStore(f.dir).load(), saved);
  assert.equal((await stat(join(f.dir, 'tile-layout.json'))).mode & 0o777, 0o600);
  assert.deepEqual(await (await f.call(a, { order: [], revision: 1 })).json(), {
    order: [],
    revision: 2,
  });
});

test('a tile order is bounded, unique and cannot replace malformed or linked settings', async (t) => {
  const f = await fixture(t);
  const cookie = await f.login();
  const order = Array.from(
    { length: 2048 },
    (_, i) => 'fcplcn-' + 'A'.repeat(96) + '/thermostats/' + String(i).padStart(32, '_'),
  );
  for (const invalid of [
    {},
    { ...empty, userId: 'other' },
    { order: [light, light], revision: 0 },
    { order: [...order, light], revision: 0 },
    ...[-1, 0.1, 2147483647, '0', null].map((revision) => ({ order: [], revision })),
    ...[1, light + '/extra', order[0] + '0', 'fcplcn-x/cameras/1', 'x/power/y'].map((key) => ({
      order: [key],
      revision: 0,
    })),
  ])
    assert.equal((await f.call(cookie, invalid)).status, 400);
  assert.equal(
    (await f.call(cookie, { ...empty, order: ['x'.repeat(tileLayoutBytes)] })).status,
    413,
  );
  assert.deepEqual(await (await f.call(cookie, { order, revision: 0 })).json(), {
    order,
    revision: 1,
  });
  const file = join(f.dir, 'tile-layout.json');
  const damaged = JSON.stringify({ version: 1, revision: 0, order: [light, light] });
  await writeFile(file, damaged);
  assert.equal((await f.call(cookie, empty)).status, 500);
  assert.equal(await readFile(file, 'utf8'), damaged);
  await rm(file);
  await symlink(join(f.dir, 'credentials.json'), file);
  assert.equal((await f.call(cookie)).status, 500);
  assert.equal((await f.call(cookie, empty)).status, 500);
});
