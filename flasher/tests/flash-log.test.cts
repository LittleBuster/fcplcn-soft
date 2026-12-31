/**
 * @file flash-log.test.cts
 * @brief Tests for esptool segment progress, fragmented output and retries.
 */
'use strict';
export type {};

const assert: typeof import('node:assert/strict') = require('node:assert/strict');
const test: typeof import('node:test') = require('node:test');
const {
  FlashLogParser,
}: typeof import('../src/flash-log.cjs') = require('../.build/src/flash-log.cjs');

/** @brief Create a flash parser and collect reported progress events. */
function fixture(appSize: number, full = false) {
  const segments = [
    { offset: '0x0', size: 16384 },
    { offset: '0x8000', size: 3072 },
    { offset: '0xf000', size: 8192 },
    { offset: '0x20000', size: appSize },
  ];
  const updates: import('../src/contracts.cjs').Progress[] = [];
  const parser = new FlashLogParser(
    full ? segments : segments.slice(2),
    { baud: 460800, retry: false },
    (event) => updates.push(event),
  );
  parser.start();
  return { parser, updates };
}

test('esptool 5.6 pipe output counts actual bytes across the four files, excluding gaps', () => {
  const { parser, updates } = fixture(1020000, true);
  const beforeApp = 16384 + 3072 + 8192;
  const total = beforeApp + 1020000;
  assert.deepEqual(updates[0], {
    action: 'flash',
    phase: 'flash',
    label: 'Подключение к ПЛК',
    percent: 0,
    completed: 0,
    total,
    baud: 460800,
    retry: false,
  });
  parser.accept(
    'Flash will be erased from 0x00000000 to 0x00003fff...\n' +
      'Writing at 0x00004000 ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━ 100.0% 9.91kB/9.91kB [0s]\n' +
      'Wrote 16384 bytes (10148 compressed) at 0x00000000 in 0.4 seconds.\n' +
      'Verifying written data...\nHash of data verified.\n' +
      'Wrote 3072 bytes at 0x00008000 in 0.1 seconds.\n' +
      'Writing at 0x00011000 ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━ 100.0% 31B/31B [0s]\n' +
      'Flash will be erased from 0x00020000 to 0x00119fff...\n',
  );
  assert.deepEqual(
    updates.slice(1).map(({ label, completed }) => [label, completed]),
    [
      ['Запись загрузчика', 0],
      ['Запись загрузчика', 16384],
      ['Проверка записи', 16384],
      ['Запись таблицы разделов', 16384 + 3072],
      ['Запись данных OTA', beforeApp],
      ['Запись приложения', beforeApp],
    ],
  );
  // The compressed byte percentage is different from the progress on the chip.
  parser.accept(
    'Writing at 0x0003e848 ━━━━━━━╸                        25.3% 250.00kB/987.54kB [0s] \n',
  );
  assert.equal(updates.at(-1)!.completed, beforeApp + 125000);
  assert.equal(updates.at(-1)!.percent, Math.floor(((beforeApp + 125000) * 100) / total));
  parser.accept(
    'Writing at 0x00119060 ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━ 100.0% 987.54kB/987.54kB [0s] \n' +
      'Wrote 1020000 bytes (1011240 compressed) at 0x00020000 in 8.3 seconds (1091.5 kbit/s).\n' +
      'Verifying written data...\nHash of data verified.\nHard resetting via RTS pin...',
  );
  parser.finish();
  assert.equal(updates.at(-1)!.label, 'Перезагрузка ПЛК');
  assert.equal(updates.at(-1)!.completed, total);
  assert.equal(updates.at(-1)!.percent, 99);
  assert.ok(updates.every(({ percent }) => percent !== undefined && percent >= 0 && percent < 100));
});

test('app progress handles split streams, CR redraws, padding and retransmitted blocks', () => {
  const { parser, updates } = fixture(16385);
  parser.accept('Writing at 0x00011');
  parser.accept('Connecting...', 'stderr');
  parser.accept('000 100.0%\r\n\x1b[2');
  parser.accept('KWriting at 0x00022000 33.3%\r');
  assert.equal(updates.at(-1)!.completed, 8192 + 8192);
  parser.accept('done\n', 'stderr');
  parser.accept('Writing at 0x00021000 20%\nWriting at 0x00009999 100%\n');
  parser.accept('Writing at 0x99999999 100%\nLost connection, retrying...\n');
  parser.accept('Writing at 0x00024004 100%\rVerifying writ', 'stderr');
  parser.accept('ten data...', 'stderr');
  parser.finish();
  assert.deepEqual(
    updates.map(({ completed }) => completed),
    [0, 8192, 16384, 24577, 24577],
  );
  assert.equal(updates.at(-1)!.label, 'Проверка записи');
  assert.equal(updates.at(-1)!.percent, 99);
});
