/**
 * @file service-log.test.ts
 * @brief Recovery and retention of local service log files.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  stat,
  symlink,
  writeFile,
  utimes,
  truncate,
} from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { ServiceLog, dailyBytes, listLogs, readLog } from '../shared/node/service-log.js';
import { DurableQueue } from '../shared/durable-queue.js';
import { cleanInterruptedWrites } from '../server/interrupted-writes.js';

test('only stale hub staging files are reclaimed after a crash', async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), 'fcplcn-interrupted-'));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const stale = [
    'devices.json.' + randomUUID() + '.tmp',
    'scheduler.json.777.' + randomUUID() + '.tmp',
    'pult.json.next-0123456789ab',
    '.passwords.' + 'a'.repeat(24),
  ];
  const keep = [
    'sessions.json',
    'my.json.' + randomUUID() + '.tmp',
    'notes.tmp',
    'camera-monitor.json.' + randomUUID() + '.tmp',
  ];
  const old = new Date(Date.now() - 7200_000);
  for (const name of [...stale, ...keep]) {
    const path = join(dataDir, name);
    await writeFile(path, 'test');
    if (name !== keep.at(-1)) await utimes(path, old, old);
  }
  await cleanInterruptedWrites({ dataDir, mode: 'demo' });
  assert.deepEqual((await readdir(dataDir)).sort(), keep.sort());
});

test('daily logging keeps only seven UTC dates after a year of activity and while idle', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'fcplcn-rotation-'));
  let now = Date.parse('2026-01-01T23:59:59Z');
  const log = new ServiceLog(root, () => now);
  const day = 86_400_000;
  t.after(async () => {
    await log.close();
    await rm(root, { force: true, recursive: true });
  });
  await log.flush();
  await writeFile(join(log.directory, 'notes.txt'), 'preserve');
  await writeFile(join(log.directory, '.rotating'), 'unfinished rotation');
  for (let i = 0; i < 365; ++i) {
    log.write('INFO', 'MQTT', 'На связи\nПЛК');
    if (i < 364) now += day;
    await log.flush();
  }
  assert.equal((await listLogs(log.directory, now)).length, 7);
  assert.equal((await readdir(log.directory)).length, 8);
  assert.equal(
    await readFile(join(log.directory, '2026-12-31.log'), 'utf8'),
    '[2026-12-31][23:59:59][INFO][MQTT] На связи ПЛК\n',
  );
  now += 8 * day;
  await log.flush();
  assert.deepEqual(await readdir(log.directory), ['notes.txt']);
});

test('a full daily file is compacted without breaking a reader or truncating a UTF-8 line', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'fcplcn-log-max-'));
  const now = Date.parse('2026-01-01T01:02:03Z');
  const writer = new ServiceLog(root, () => now);
  t.after(async () => {
    await writer.close();
    await rm(root, { force: true, recursive: true });
  });
  await writer.flush();
  const path = join(writer.directory, '2026-01-01.log');
  const content = Buffer.from('Запись\n'.repeat(Math.floor(dailyBytes / 13)));
  await writeFile(path, content);
  const opened = await readLog(writer.directory, '2026-01-01', now);
  assert.ok(opened);
  try {
    writer.write('WARN', 'DATABASE', 'Последнее сообщение');
    await writer.flush();
    const text = await readFile(path, 'utf8');
    assert.ok(Buffer.byteLength(text) <= dailyBytes);
    assert.ok(text.startsWith('Запись\n'));
    assert.ok(text.endsWith('[WARN][DATABASE] Последнее сообщение\n'));
    assert.equal((await opened.file.stat()).size, content.length);
  } finally {
    await opened.file.close();
  }
});

test('journal skips unrelated entries and refuses symbolic links and path components', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'fcplcn-logs-links-'));
  const directory = join(root, 'logs');
  const now = Date.parse('2026-12-20T01:02:03Z');
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(directory);
  const target = join(root, 'sensitive.json');
  await writeFile(target, 'private');
  await symlink(target, join(directory, '2026-12-20.log'));
  assert.deepEqual(await listLogs(directory, now), []);
  assert.equal(await readLog(directory, '../sensitive.json', now), undefined);
  await assert.rejects(readLog(directory, '2026-12-20', now));
  const writer = new ServiceLog(root, () => now);
  writer.write('ERROR', 'HUB', 'Test');
  await writer.close();
  assert.equal(await readFile(target, 'utf8'), 'private');
});

test('a burst of messages cannot grow the pending log indefinitely, shutdown flushes pending entries', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'fcplcn-logs-burst-'));
  const now = Date.parse('2026-12-20T01:02:03Z');
  t.after(() => rm(root, { recursive: true, force: true }));
  const writer = new ServiceLog(root, () => now);
  for (let i = 0; i < 10000; i++) writer.write('WARN', 'HTTP', 'Сбой');
  await writer.close();
  const text = await readFile(join(writer.directory, '2026-12-20.log'), 'utf8');
  assert.match(text, /\[LOGGER\].*9488\n$/);
  assert.equal(text.trim().split('\n').length, 513);
});

test('spool discards expired and interrupted files, limits writes and preserves pending order', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'fcplcn-queue-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const expired = join(root, '0000000000000001.json');
  await writeFile(expired, 'obsolete');
  const old = new Date(Date.now() - 8 * 86400000);
  await utimes(expired, old, old);
  await writeFile(join(root, '.new-' + randomUUID()), 'interrupted');
  await writeFile(join(root, 'keep.txt'), 'keep');
  const pending = join(root, '0000000000000002.json');
  await writeFile(pending, '1');
  const queue = new DurableQueue<number>(root);
  await queue.append(2);
  await assert.rejects(
    queue.drain(async () => {
      throw Error('offline');
    }),
  );
  assert.equal((await readdir(root)).length, 3);
  const got: number[] = [];
  await queue.drain(async (value) => {
    got.push(value);
  });
  assert.deepEqual(got, [1, 2]);
  assert.deepEqual(await readdir(root), ['keep.txt']);
  await writeFile(pending, '');
  await truncate(pending, 32 * 1024 * 1024);
  await assert.rejects(new DurableQueue<number>(root).append(3), /лимит/);
  assert.equal((await stat(pending)).size, 32 * 1024 * 1024);
});
