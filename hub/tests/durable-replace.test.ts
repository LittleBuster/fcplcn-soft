/** @file Directory sync failure at each boundary of a settings replacement. */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  durableReplace,
  isUncertainReplacement,
  recoverReplacement,
} from '../server/durable-replace.js';
import { withReadOnlyCommit } from './storage-fault.js';

for (const [index, boundary] of ['prepare', 'publish', 'commit'].entries()) {
  test(
    `a failed ${boundary} sync restores the confirmed settings before retry`,
    { skip: process.platform === 'win32' },
    (t) => {
      const directory = fs.mkdtempSync(join(tmpdir(), 'fcplcn-rollback-'));
      t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
      const file = join(directory, 'mode.json');
      const confirmed = '{"armed":true}';
      const changed = '{"armed":false}';
      durableReplace(file, confirmed);
      const { fsyncSync } = fs;
      let step = 0;
      const sync = t.mock.method(fs, 'fsyncSync', (fd: number) => {
        if (fs.fstatSync(fd).isDirectory() && step++ === index)
          throw Object.assign(new Error('Directory sync failed'), { code: 'EIO' });
        fsyncSync(fd);
      });
      syncBuiltinESMExports();
      try {
        assert.throws(() => durableReplace(file, changed, { document: confirmed }), {
          code: 'EIO',
        });
      } finally {
        sync.mock.restore();
        syncBuiltinESMExports();
      }
      recoverReplacement(file);
      assert.equal(fs.readFileSync(file, 'utf8'), confirmed);
      assert.deepEqual(fs.readdirSync(directory), ['mode.json']);
      durableReplace(file, changed, { document: confirmed });
      recoverReplacement(file);
      assert.equal(fs.readFileSync(file, 'utf8'), changed);
    },
  );
}

for (const stage of ['before write', 'after write', 'during repair', 'repair sync'] as const) {
  test(
    `a failed commit and a failed rollback preserve readable JSON (${stage})`,
    { skip: process.platform === 'win32' },
    (t) => {
      const directory = fs.mkdtempSync(join(tmpdir(), 'fcplcn-rollback-'));
      t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
      const file = join(directory, 'mode.json');
      const confirmed = '{"mode":"Ушёл"}\n';
      durableReplace(file, confirmed);
      const { writeSync, renameSync, ftruncateSync, fsyncSync } = fs;
      let failed = false;
      let repairPending = stage === 'repair sync';
      const write = t.mock.method(fs, 'writeSync', (fd: number, data: string) => {
        if (data !== '\0') return writeSync(fd, data);
        if (stage !== 'before write') writeSync(fd, data);
        failed = true;
        throw Object.assign(new Error('Commit write failed'), { code: 'EIO' });
      });
      const truncate = t.mock.method(fs, 'ftruncateSync', (fd: number, size?: number) => {
        if (stage === 'during repair' || repairPending)
          throw Object.assign(new Error('Cannot remove the commit byte'), { code: 'EIO' });
        ftruncateSync(fd, size);
      });
      const sync = t.mock.method(fs, 'fsyncSync', (fd: number) => {
        if (failed && repairPending && fs.fstatSync(fd).isDirectory()) {
          repairPending = false;
          throw Object.assign(new Error('Cannot sync rollback'), { code: 'EIO' });
        }
        fsyncSync(fd);
      });
      const rename = t.mock.method(fs, 'renameSync', (from: fs.PathLike, to: fs.PathLike) => {
        if (failed && stage !== 'repair sync' && to === file)
          throw Object.assign(new Error('Rollback failed'), { code: 'EROFS' });
        renameSync(from, to);
      });
      syncBuiltinESMExports();
      try {
        assert.throws(() => durableReplace(file, '{"mode":"Дома"}', { document: confirmed }), {
          code: stage === 'during repair' || stage === 'repair sync' ? 'EIO' : 'EROFS',
        });
        if (stage === 'repair sync') {
          assert.equal(repairPending, false);
          assert.equal(fs.readFileSync(file, 'utf8'), confirmed);
        }
      } finally {
        rename.mock.restore();
        sync.mock.restore();
        truncate.mock.restore();
        write.mock.restore();
        syncBuiltinESMExports();
      }
      recoverReplacement(file);
      assert.equal(fs.readFileSync(file, 'utf8'), confirmed);
      assert.deepEqual(fs.readdirSync(directory), ['mode.json']);
    },
  );
}

for (const appended of [false, true]) {
  test(
    `a read-only disk after a failed commit distinguishes a visible byte (appended=${appended})`,
    { skip: process.platform === 'win32' },
    async (t) => {
      const directory = fs.mkdtempSync(join(tmpdir(), 'fcplcn-rollback-'));
      t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
      const file = join(directory, 'mode.json');
      const confirmed = '{"armed":true}';
      const changed = '{"armed":false}';
      durableReplace(file, confirmed);
      await withReadOnlyCommit(
        t,
        () => {
          assert.throws(
            () => durableReplace(file, changed, { document: confirmed }),
            (error) => {
              if (appended) {
                assert.ok(isUncertainReplacement(error));
                assert.equal(error.unknown, true);
                assert.equal(error.statusCode, 503);
              } else {
                assert.ok(!isUncertainReplacement(error));
                assert.equal((error as NodeJS.ErrnoException).code, 'EROFS');
              }
              return true;
            },
          );
        },
        appended,
      );
      recoverReplacement(file);
      assert.equal(fs.readFileSync(file, 'utf8'), appended ? changed : confirmed);
    },
  );
}

test(
  'a cleanup error after commit cannot roll back confirmed settings on a fresh process',
  { skip: process.platform === 'win32' },
  (t) => {
    const directory = fs.mkdtempSync(join(tmpdir(), 'fcplcn-rollback-'));
    t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
    const file = join(directory, 'mode.json');
    const confirmed = '{"armed":true}';
    const changed = '{"armed":false}';
    durableReplace(file, confirmed);
    const unlink = t.mock.method(fs, 'unlinkSync', () => {
      throw Object.assign(new Error('Cleanup failed'), { code: 'EIO' });
    });
    syncBuiltinESMExports();
    try {
      durableReplace(file, changed, { document: confirmed });
      assert.equal(unlink.mock.callCount(), 1);
    } finally {
      unlink.mock.restore();
      syncBuiltinESMExports();
    }
    const module = new URL('../server/durable-replace.js', import.meta.url);
    const recovery = spawnSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `import {recoverReplacement} from '${module}';
       recoverReplacement(process.argv[1]);`,
        file,
      ],
      { encoding: 'utf8' },
    );
    assert.equal(recovery.status, 0, recovery.stderr);
    assert.equal(fs.readFileSync(file, 'utf8'), changed);
    durableReplace(file, confirmed, { document: changed });
    recoverReplacement(file);
    assert.equal(fs.readFileSync(file, 'utf8'), confirmed);
    assert.deepEqual(fs.readdirSync(directory), ['mode.json']);
  },
);
