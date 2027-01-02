/**
 * @file activity-postgres.test.ts
 * @brief PostgreSQL journal retention and deletion scoped to a single PLC.
 */
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { ActivityJournal } from '../server/activity-journal.js';
import { connectionHistory, connectionHistoryRange } from '../server/connection-history.js';
import { HubDatabase } from '../server/database.js';
import type { DeviceOutage } from '../shared/activity.js';
import { HISTORY_PRUNE_INTERVAL_MS, HISTORY_WINDOW_MS } from '../shared/history-retention.js';
import type { CommandView } from '../shared/types.js';

const url = process.env.FCPLCN_HUB_TEST_DATABASE_URL;

test(
  'rejections during a database outage cannot displace an acknowledged or in-flight command',
  { skip: !url },
  async (t) => {
    const schema = 'activity_test_' + randomBytes(8).toString('hex');
    const admin = new HubDatabase(url!);
    const database = new HubDatabase(url!, { schema });
    await admin.query(`CREATE SCHEMA "${schema}"`);
    const journal = await ActivityJournal.open(database);
    t.after(async () => {
      await journal.close();
      await database.close();
      await admin.query(`DROP SCHEMA "${schema}" CASCADE`);
      await admin.close();
    });
    const command = (): CommandView => ({
      id: randomUUID(),
      deviceId: 'fcplcn-house',
      controller: 'lights',
      itemId: 'door',
      sequence: 1,
      value: true,
      status: 'pending',
      createdAt: new Date().toISOString(),
      completedAt: null,
      error: null,
    });
    const first = command();
    const last = command();
    await journal.commandStarted(first);
    await journal.commandStarted(last);
    const outage = t.mock.method(database, 'query', async () => {
      throw new Error('test database offline');
    });
    const completedAt = new Date().toISOString();
    await journal.commandFinished({ ...first, completedAt, status: 'applied' });
    for (let i = 0; i < 1024; i++) {
      const failed = command();
      await assert.rejects(journal.commandStarted(failed));
      await journal.commandFinished({ ...failed, completedAt, status: 'rejected' });
    }
    await journal.commandFinished({ ...last, completedAt, status: 'applied' });
    outage.mock.restore();
    await journal.close();
    const { rows } = await database.query(
      'SELECT entry FROM hub_command_journal WHERE id = ANY($1::uuid[])',
      [[first.id, last.id]],
    );
    assert.deepEqual(
      rows.map(({ entry }) => entry.status),
      ['applied', 'applied'],
    );
  },
);

test('PostgreSQL purges the selected PLC journal', { skip: !url }, async () => {
  if (!url) return;
  const schema = 'activity_test_' + randomBytes(8).toString('hex');
  const admin = new HubDatabase(url);
  const database = new HubDatabase(url, { schema });
  const at = new Date().toISOString();
  const command = (deviceId: string): CommandView => ({
    id: randomUUID(),
    deviceId,
    controller: 'lights',
    itemId: 'entrance',
    value: true,
    sequence: 1,
    status: 'applied',
    createdAt: at,
    completedAt: at,
    error: null,
  });
  const outage = (deviceId: string): DeviceOutage => ({
    id: randomUUID(),
    deviceId,
    deviceName: deviceId,
    offlineAt: at,
    onlineAt: null,
    reason: 'timeout',
  });
  const forgotten = command('fcplcn-garage');
  const retained = command('fcplcn-house');
  const retainedOutage = outage(retained.deviceId);
  let journal: ActivityJournal | undefined;
  try {
    await admin.query(`CREATE SCHEMA "${schema}"`);
    journal = await ActivityJournal.open(database);
    await journal.commandStarted(retained);
    journal.outageChanged(retainedOutage);
    await journal.commandStarted(command(forgotten.deviceId));
    const finalWrite = journal.commandFinished(forgotten);
    journal.outageChanged(outage(forgotten.deviceId));
    await journal.forgetDevice(forgotten.deviceId);
    await finalWrite;
    await journal.forgetDevice(forgotten.deviceId);
    await journal.close();

    journal = await ActivityJournal.open(database);
    assert.deepEqual(journal.commands, [retained]);
    assert.deepEqual(journal.outages, [retainedOutage]);
    const freshCommand = command(forgotten.deviceId);
    await journal.commandStarted(freshCommand);
    await journal.close();
    journal = await ActivityJournal.open(database);
    assert.deepEqual(
      journal.commands.filter(({ deviceId }) => deviceId === forgotten.deviceId),
      [freshCommand],
    );
  } finally {
    await journal?.close();
    await database.close();
    await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await admin.close();
  }
});

test(
  'PostgreSQL preserves PLC confirmations and closes a pre-restart outage',
  { skip: !url },
  async () => {
    if (!url) return;
    const schema = 'activity_test_' + randomBytes(8).toString('hex');
    const admin = new HubDatabase(url);
    const database = new HubDatabase(url, { schema });
    let journal: ActivityJournal | undefined;
    const now = Date.now() - 3_600_000;
    const iso = (delta: number) => new Date(now + delta).toISOString();
    const command: CommandView = {
      id: randomUUID(),
      deviceId: 'fcplcn-garage',
      deviceName: 'Гараж',
      controller: 'lights',
      itemId: 'entrance',
      value: true,
      sequence: 1,
      status: 'pending',
      actor: { source: 'telegram', name: 'Алексей', id: '12345' },
      sceneRunId: randomUUID(),
      createdAt: iso(0),
      completedAt: null,
      error: null,
    };
    const pending = { ...command, id: randomUUID(), sequence: 2 };
    const applied = {
      ...command,
      status: 'applied' as const,
      completedAt: iso(1000),
    };
    const outage: DeviceOutage = {
      id: randomUUID(),
      deviceId: command.deviceId,
      deviceName: 'Гараж',
      offlineAt: iso(300_000),
      onlineAt: null,
      reason: 'timeout',
    };
    try {
      await admin.query(`CREATE SCHEMA "${schema}"`);
      journal = await ActivityJournal.open(database);
      await journal.commandStarted(command);
      await journal.commandStarted(pending);
      await journal.commandFinished(applied);
      journal.outageChanged(outage);
      await journal.close();
      journal = await ActivityJournal.open(database);

      assert.deepEqual(
        journal.commands.find(({ id }) => id === command.id),
        applied,
      );
      const interrupted = journal.commands.find(({ id }) => id === pending.id);
      assert.equal(interrupted?.status, 'unknown');
      assert.ok(interrupted.completedAt);
      assert.deepEqual(interrupted.actor, pending.actor);
      assert.deepEqual(journal.outages, [outage]);

      const recovered = { ...outage, onlineAt: iso(900_000) };
      journal.outageChanged(recovered);
      await journal.close();
      // Delayed duplicate notifications cannot reopen a completed episode.
      journal.outageChanged(outage);
      await journal.close();
      journal = await ActivityJournal.open(database);
      assert.deepEqual(journal.outages, [recovered]);
      assert.equal(journal.commands.length, 2);
    } finally {
      await journal?.close();
      await database.close();
      await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      await admin.close();
    }
  },
);

test(
  'PostgreSQL connection history reads past the journal limit and across the time boundary',
  {
    skip: !url,
  },
  async () => {
    if (!url) return;
    const schema = 'activity_test_' + randomBytes(8).toString('hex');
    const admin = new HubDatabase(url);
    const database = new HubDatabase(url, { schema });
    const now = Date.now();
    const range = connectionHistoryRange('day', now);
    const from = Date.parse(range.from);
    const deviceId = 'fcplcn-garage';
    const record = (start: number, end: number | null, id = deviceId): DeviceOutage => ({
      id: randomUUID(),
      deviceId: id,
      deviceName: id,
      offlineAt: new Date(start).toISOString(),
      onlineAt: end === null ? null : new Date(end).toISOString(),
      reason: 'timeout',
    });
    const crossing = record(from - 600, from + 100);
    const atBoundary = record(from - 1000, from);
    const oldOpen = record(from - 800_000_000, null, 'fcplcn-open');
    const retired = record(from + 1000, from + 1500, 'fcplcn-retired');
    const distant = record(now + 60_000, null);
    const recent = Array.from({ length: 105 }, (_, i) =>
      record(now - 200_000 + i * 1000, now - 199_900 + i * 1000),
    );
    let journal: ActivityJournal | undefined;
    try {
      await admin.query(`CREATE SCHEMA "${schema}"`);
      journal = await ActivityJournal.open(database);
      for (const outage of [atBoundary, crossing, oldOpen, retired, distant, ...recent]) {
        journal.outageChanged(outage);
      }
      await journal.close();
      journal = await ActivityJournal.open(database);
      assert.equal(
        journal.outages.some(({ id }) => id === crossing.id),
        false,
      );
      assert.equal(
        journal.outages.some(({ id }) => id === retired.id),
        false,
      );
      const read = async (id: string | null) =>
        connectionHistory(id, range, await journal!.readConnectionOutages(id, range.from, range.to))
          .outages;
      assert.deepEqual(await read(deviceId), [crossing, ...recent]);
      assert.deepEqual(await read(oldOpen.deviceId), [oldOpen]);
      assert.deepEqual(await read(null), [oldOpen, crossing, retired, ...recent]);

      const restored = { ...oldOpen, onlineAt: new Date(now - 50).toISOString() };
      journal.outageChanged(restored);
      assert.deepEqual(await read(oldOpen.deviceId), [restored]);
      assert.deepEqual(await read(null), [restored, crossing, retired, ...recent]);
    } finally {
      await journal?.close();
      await database.close();
      await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      await admin.close();
    }
  },
);

test(
  'activity expires on startup and while idle without losing an open PLC outage',
  {
    skip: !url,
  },
  async (t) => {
    if (!url) return;
    const now = Date.now();
    t.mock.timers.enable({ apis: ['Date', 'setInterval'], now });
    const schema = 'activity_test_' + randomBytes(8).toString('hex');
    const admin = new HubDatabase(url);
    const database = new HubDatabase(url, { schema });
    const cutoff = now - HISTORY_WINDOW_MS;
    const at = (delta: number) => new Date(cutoff + delta).toISOString();
    const outage = (onlineAt: string | null): DeviceOutage => ({
      id: randomUUID(),
      deviceId: 'fcplcn-test',
      deviceName: 'Гараж',
      offlineAt: at(-3_600_000),
      onlineAt,
      reason: 'timeout',
    });
    const expired = outage(at(-1));
    const crossing = outage(at(1));
    const open = outage(null);
    const command: CommandView = {
      id: randomUUID(),
      deviceId: open.deviceId,
      controller: 'lights',
      itemId: 'entrance',
      value: true,
      sequence: 1,
      status: 'applied',
      createdAt: at(1),
      completedAt: at(2),
      error: null,
    };
    const old = { ...command, id: randomUUID(), createdAt: at(-2), completedAt: at(-1) };
    let journal: ActivityJournal | undefined;
    try {
      await admin.query(`CREATE SCHEMA "${schema}"`);
      journal = await ActivityJournal.open(database);
      await journal.close();
      for (const row of [expired, crossing, open]) {
        await database.query('INSERT INTO hub_device_outages VALUES ($1, $2, $3, $4)', [
          row.id,
          row.offlineAt,
          row.onlineAt,
          row,
        ]);
      }
      for (const row of [old, command]) {
        await database.query('INSERT INTO hub_command_journal VALUES ($1, $2, $3)', [
          row.id,
          row.createdAt,
          row,
        ]);
      }
      journal = await ActivityJournal.open(database);
      assert.deepEqual(journal.commands, [command]);
      assert.deepEqual(new Set(journal.outages), new Set([open, crossing]));
      await journal.commandFinished(old);
      assert.equal((await database.query('SELECT id FROM hub_command_journal')).rowCount, 1);
      assert.equal((await database.query('SELECT id FROM hub_device_outages')).rowCount, 2);
      t.mock.timers.tick(HISTORY_PRUNE_INTERVAL_MS);
      await journal.close();
      assert.equal((await database.query('SELECT id FROM hub_command_journal')).rowCount, 0);
      assert.deepEqual((await database.query('SELECT entry FROM hub_device_outages')).rows, [
        { entry: open },
      ]);
      journal = await ActivityJournal.open(database);
      journal.outageChanged({ ...open, onlineAt: at(1) });
      await journal.close();
      assert.equal((await database.query('SELECT id FROM hub_device_outages')).rowCount, 0);
    } finally {
      await journal?.close();
      await database.close();
      await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      await admin.close();
    }
  },
);
