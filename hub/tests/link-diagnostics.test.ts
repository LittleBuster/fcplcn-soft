/**
 * @file link-diagnostics.test.ts
 * @brief Transport error classification and redaction of broker details.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LinkDiagnostics, mqttErrorCode } from '../shared/node/link-diagnostics.js';
import { startLogging, stopLogging } from '../shared/node/service-log.js';

test('transport diagnostics expose known codes but no broker addresses or raw errors', () => {
  const secret = 'mqtts://hub:private@host';
  for (const code of ['ENOTFOUND', 'EAI_AGAIN', 'ECONNRESET', 'CERT_HAS_EXPIRED'])
    assert.equal(mqttErrorCode(Object.assign(new Error(secret), { code })), code);
  assert.equal(mqttErrorCode({ code: 135 }), 'MQTT_135');
  assert.equal(mqttErrorCode(new Error('Keepalive timeout')), 'KEEPALIVE_TIMEOUT');
  for (const value of [undefined, secret, new Error(secret), { code: secret }, { code: 123456 }])
    assert.equal(mqttErrorCode(value), 'UNKNOWN');
});

test('connection warnings use the existing journal, throttle repeats and include runtime load', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'fcplcn-link-'));
  const diagnostics = new LinkDiagnostics('CLOUD');
  t.after(async () => {
    diagnostics.stop();
    await stopLogging();
    await rm(root, { recursive: true, force: true });
  });
  startLogging(root);
  diagnostics.start();
  for (let n = 0; n < 100; n++) diagnostics.warn('send', 'Ошибка отправки');
  diagnostics.warn('access', 'Медленный ответ', 'DATABASE');
  diagnostics.info('Канал восстановлен');
  await stopLogging();
  const files = await readdir(join(root, 'logs'));
  const text = (
    await Promise.all(files.map((name) => readFile(join(root, 'logs', name), 'utf8')))
  ).join('');
  assert.equal(text.match(/Ошибка отправки/g)?.length, 1);
  assert.match(text, /\[WARN\]\[DATABASE\] Медленный ответ/);
  assert.match(text, /\[INFO\]\[CLOUD\] Канал восстановлен/);
  assert.match(text, /CPU процесса .* RSS .* задержка цикла/);
});
