/** @file Exercise the disk queue and its direct database fallback without a bot or broker. */
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { AlarmObservationRecorder } from '../server/telegram/alarm-recorder.js';
import { stopEngineAndAlarms } from '../server/cloud/alarm-publisher.js';
import { DurableQueue } from '../shared/durable-queue.js';

test('a failed spool scan cannot let a direct database write overtake an older record', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'fcplcn-spool-scan-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const record = join(directory, '0000000000000001.json');
  await mkdir(record);
  const queue = new DurableQueue<string>(directory, undefined, true);
  const entries: string[] = [];
  const drain = () =>
    queue.drain(async (entry) => {
      entries.push(entry);
    });
  await assert.rejects(drain(), /Повреждён файл очереди/);
  await rm(record, { recursive: true });
  await writeFile(record, JSON.stringify('first'));
  await queue.append('second');
  await drain();
  assert.deepEqual(entries, ['first', 'second']);
});

function gate() {
  let open!: () => void;
  const wait = new Promise<void>((resolve) => (open = resolve));
  return { wait, open };
}

test('maintenance drains every alarm accepted by the engine before the journal stops', async () => {
  const writing = gate();
  const release = gate();
  const saved: boolean[] = [];
  const recorder = new AlarmObservationRecorder({
    async observe(_source, active) {
      writing.open();
      await release.wait;
      saved.push(active.length > 0);
    },
    async forgetDevice() {},
  });
  let listening = true;
  const accepted: boolean[] = [];
  const receive = (alarm: boolean) => {
    if (!listening) return;
    accepted.push(alarm);
    void recorder.notifyHeatingAlarm('fcplcn-test', 'Дом', {
      bootId: 'live',
      uptimeMs: accepted.length * 1000,
      notify: true,
      alarm,
    });
  };
  receive(true);
  await writing.wait;
  const stop = stopEngineAndAlarms(
    {
      async stop() {
        // The last report in flight is delivered while the input is being detached.
        receive(false);
        listening = false;
      },
    },
    recorder,
  );
  release.open();
  await stop;
  assert.equal(listening, false);
  assert.deepEqual(accepted, [true, false]);
  assert.deepEqual(saved, accepted);
});

test('a failed transport shutdown still drains the alarm journal', async () => {
  const steps: string[] = [];
  await assert.rejects(
    stopEngineAndAlarms(
      {
        async stop() {
          steps.push('engine');
          throw new Error('transport failed');
        },
      },
      {
        async stop() {
          steps.push('journal');
        },
      },
    ),
    /transport failed/,
  );
  assert.deepEqual(steps, ['engine', 'journal']);
});

for (const failure of ['disk', 'drain', 'direct', 'forget', 'stop'] as const) {
  test('alarm disk queue preserves transition order during ' + failure, async (t) => {
    const directory = await mkdtemp(join(tmpdir(), 'fcplcn-alarm-order-'));
    t.after(() => rm(directory, { force: true, recursive: true }));
    const saved: (boolean | 'forgotten')[] = [];
    const release = gate(),
      draining = gate(),
      spooled = gate(),
      full = gate();
    let failAt = failure === 'drain' ? 1 : failure === 'direct' ? 2 : -1;
    const recorder = new AlarmObservationRecorder(
      {
        async observe(_source, active) {
          if (!saved.length) {
            draining.open();
            await release.wait;
          }
          if (saved.length === failAt) {
            failAt = -1;
            throw new Error('Temporary database failure');
          }
          saved.push(active.length > 0);
        },
        async forgetDevice() {
          saved.push('forgotten');
        },
      },
      { observationDirectory: directory },
    );
    const append = DurableQueue.prototype.append;
    let writes = 0;
    t.mock.method(
      DurableQueue.prototype,
      'append',
      async function (this: DurableQueue<unknown>, value: unknown) {
        if (++writes === 3 || (failure === 'direct' && writes > 3)) {
          full.open();
          throw new Error('Disk full');
        }
        await append.call(this, value);
        if (writes === 2) spooled.open();
      },
    );
    const report = (alarm: boolean) =>
      recorder.notifyPowerAlarm('fcplcn-test', 'Дом', {
        bootId: 'live',
        uptimeMs: 1000,
        enabled: true,
        items: [
          {
            id: 'mains',
            name: 'Ввод',
            notify: true,
            inputIds: ['in-0/1'],
            phasePresent: [!alarm],
            phaseAlarms: [alarm],
          },
        ],
      });

    // The first drain took a snapshot containing only the initial loss of power.
    const first = report(true);
    await draining.wait;
    const recovery = report(false);
    await spooled.wait;
    if (failure === 'forget' || failure === 'stop') {
      const finish =
        failure === 'forget' ? recorder.forgetDeviceAlarms('fcplcn-test') : recorder.stop();
      release.open();
      await Promise.all([first, recovery, finish]);
      if (failure === 'forget') await recorder.stop();
      assert.deepEqual(saved, failure === 'forget' ? [true, false, 'forgotten'] : [true, false]);
      return;
    }
    const second = report(true);
    await full.wait;
    const later = failure === 'disk' ? [] : [report(false), report(true)];
    release.open();
    await Promise.all([first, recovery, second, ...later]);
    await report(true);
    await recorder.stop();
    assert.equal(failAt, -1);
    assert.deepEqual(saved, later.length ? [true, false, true, false, true] : [true, false, true]);
  });
}
