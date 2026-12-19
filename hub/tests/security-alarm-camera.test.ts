/** @file The hub captures once at the real sensor edge and preserves text across failures. */
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, readFile, rm, utimes, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { AlarmObservationRecorder } from '../server/telegram/alarm-recorder.js';
import type { TelegramAlarm } from '../server/telegram/alerts.js';

const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xd9, 0xff, 0xd9]);
const target = { hubId: 'hub', installationId: 'installation', origin: 'https://cloud.example' };
const alarm = {
  enabled: true,
  armed: true,
  triggered: true,
  phase: 'alarm',
  alarmReason: 'Сработал датчик: Вход',
  items: [
    { id: 'outside', name: 'Ворота', latched: true },
    { id: 'entry', name: 'Вход', latched: true },
  ],
};

test('old spooled alarms and orphan photos expire even without new events', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'fcplcn-old-attachment-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const queue = join(directory, 'pending-telegram-alarms');
  const photos = join(directory, 'pending-security-photos');
  await Promise.all([mkdir(queue), mkdir(photos)]);
  const expired = new Date(Date.now() - 8 * 86400000);
  const staleFile = join(photos, randomUUID() + '.jpg');
  const recent = randomUUID() + '.jpg';
  await writeFile(staleFile, jpeg);
  await utimes(staleFile, expired, expired);
  await writeFile(join(photos, recent), jpeg);
  await writeFile(
    join(queue, '0000000000000001.json'),
    JSON.stringify({
      source: 'plc/security',
      at: expired.getTime(),
      events: [],
      audience: { tokenHash: '', chatIds: [] },
    }),
  );
  let published = false;
  const recorder = new AlarmObservationRecorder(
    {
      async observe() {
        published = true;
      },
      async forgetDevice() {},
    },
    { observationDirectory: directory },
  );
  await recorder.stop();
  assert.equal(published, false);
  assert.deepEqual(await readdir(queue), []);
  assert.deepEqual(await readdir(photos), [recent]);
});

test('security text spools while a single sensor-camera image is in flight and resumes after restart', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'fcplcn-security-attachment-'));
  t.after(() => rm(directory, { force: true, recursive: true }));
  const attempts: [string, string][] = [];
  let release!: () => void;
  const waiting = new Promise<void>((resolve) => {
    release = resolve;
  });
  const recorder = new AlarmObservationRecorder(
    {
      async observe() {
        throw new Error('Temporary database outage');
      },
      async forgetDevice() {},
    },
    {
      observationDirectory: directory,
      cloudNotificationTarget: () => target,
      async captureSecurityAttachment(deviceId, zoneId) {
        attempts.push([deviceId, zoneId]);
        await waiting;
        return jpeg;
      },
    },
  );
  const notified = recorder.notifySecurityAlarm('plc', 'Дом', alarm);
  try {
    const queue = join(directory, 'pending-telegram-alarms');
    let files: string[] = [];
    for (let count = 0; count < 50 && !files.length; count++) {
      files = await readdir(queue).catch(() => []);
      files = files.filter((name) => name.endsWith('.json'));
      if (!files.length) await delay(20);
    }
    assert.equal(files.length, 1);
    const saved = JSON.parse(await readFile(join(queue, files[0]), 'utf8'));
    assert.match(saved.events[0].message, /Тревога охраны/);
    assert.ok(saved.photoId);
    assert.equal(saved.events[0].jpeg, undefined);
  } finally {
    release();
    await notified;
    await recorder.stop();
  }
  assert.deepEqual(attempts, [['plc', 'entry']]);

  const replayed: TelegramAlarm[][] = [];
  const restarted = new AlarmObservationRecorder(
    {
      async observe(_source, alarms) {
        replayed.push(alarms);
      },
      async forgetDevice() {},
    },
    { observationDirectory: directory, cloudNotificationTarget: () => target },
  );
  await restarted.stop();
  assert.equal(replayed.length, 1);
  assert.equal(replayed[0][0].jpeg, jpeg.toString('base64'));
  assert.deepEqual(await readdir(join(directory, 'pending-security-photos')), []);
});

test('an unreachable bound camera leaves text intact and a relay fault never captures a different sensor', async () => {
  const received: TelegramAlarm[][] = [];
  const chosen: string[] = [];
  const recorder = new AlarmObservationRecorder(
    {
      async observe(_source, observed) {
        received.push(observed);
      },
      async forgetDevice() {},
    },
    {
      cloudNotificationTarget: () => target,
      async captureSecurityAttachment(_device, zoneId) {
        chosen.push(zoneId);
        throw new Error('Camera unavailable');
      },
    },
  );
  await Promise.all([
    recorder.notifySecurityAlarm('plc', 'Дом', { ...alarm, alarmZoneId: 'outside' }),
    recorder.notifySecurityAlarm('plc', 'Дом', { ...alarm, alarmZoneId: 'outside' }),
  ]);
  await recorder.notifySecurityAlarm('another-plc', 'Дом', {
    ...alarm,
    alarmReason: 'Нет подтверждения реле сирены',
  });
  assert.deepEqual(chosen, ['outside']);
  assert.equal(received.length, 2);
  assert.ok(
    received.every(([item]) => item.jpeg === undefined && /Тревога охраны/.test(item.message)),
  );
});
