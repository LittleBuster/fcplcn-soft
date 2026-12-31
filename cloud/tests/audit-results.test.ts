/**
 * @file audit-results.test.ts
 * @brief Persistence and recovery of pending cloud command audit outcomes.
 */
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { CloudAuditResults } from '../server/storage/audit-results.js';

test('confirmed command outcomes survive a database outage and process restart', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'fcplcn-cloud-audit-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const received: string[][] = [];
  let online = false;
  const journal = {
    async finishAudit(id: string, outcome: string) {
      if (!online) throw new Error('Temporary PostgreSQL outage');
      received.push([id, outcome]);
    },
  };
  const before = new CloudAuditResults(directory, journal);
  await assert.rejects(before.record('one', 'confirmed'), /outage/);
  await assert.rejects(before.record('two', 'rejected'), /outage/);
  assert.deepEqual(received, []);

  online = true;
  const after = new CloudAuditResults(directory, journal);
  await Promise.all([after.flush(), after.record('three', 'accepted')]);
  await after.flush();
  assert.deepEqual(received, [
    ['one', 'confirmed'],
    ['two', 'rejected'],
    ['three', 'accepted'],
  ]);
});
