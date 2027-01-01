/**
 * @file insights.test.cts
 * @brief History and CSV normalization tests.
 */
'use strict';
const { test }: typeof import('node:test') = require('node:test');
const assert: typeof import('node:assert/strict') = require('node:assert/strict');
const { report, records, spans } = require('../renderer/reports.mts');
const { csv } = require('../reports.cts');
const at = (t: number) => new Date(t * 1000).toISOString();
const range = { from: at(10), to: at(110) };

test('report intervals clip both ends, merge duplicates and preserve holes', () => {
  const entry = (a: number, b: number, value: boolean | null = true) => ({
    from: at(a),
    to: at(b),
    value,
  });
  assert.deepEqual(
    spans(
      [
        entry(40, 100, false),
        entry(90, 120, false),
        entry(8, 28),
        entry(12, 30),
        entry(30, 40, null),
        entry(80, 60),
      ],
      10000,
      110000,
    ),
    [
      { start: 10000, end: 30000, value: true },
      { start: 40000, end: 110000, value: false },
    ],
  );
});
test('phase outages exclude missing readings and show each phase separately', () => {
  const r = report(
    {
      ...range,
      intervals: [
        { from: at(10), to: at(40), phases: [true, false, null] },
        { from: at(40), to: at(120), phases: [true, null, false] },
      ],
    },
    { controller: 'power', name: 'Щит', phasePresent: [true, true, true] },
  );
  assert.deepEqual(
    r.lanes.map((l: { active: number; observed: number }) => [l.active, l.observed]),
    [
      [0, 100000],
      [30000, 30000],
      [70000, 70000],
    ],
  );
  assert.equal(records(r).length, 3);
  assert.match(csv(records(r)), /Щит · L2.*Нет питания/);
});
test('a continuing outage counts only once and has no invented recovery', () => {
  const r = report(
    {
      ...range,
      devices: [{ id: 'one', name: 'Контроллер' }],
      outages: [
        { deviceId: 'one', offlineAt: at(0), onlineAt: at(12) },
        { deviceId: 'one', offlineAt: at(88), onlineAt: null },
        { deviceId: 'two', offlineAt: at(0), onlineAt: null },
      ],
    },
    { controller: 'connection' },
  );
  assert.equal(r.lanes[0].active, 24000);
  assert.equal(records(r)[0][4], 24);
});
test('runtime totals export counts and seconds without assuming full coverage', () => {
  const device = { controller: 'runtime', deviceName: 'ПЛК' };
  const output = { kind: 'tanks', name: 'Бак', onMs: 1500, observedMs: 6000, starts: 2 };
  const r = report({ ...range, outputs: [output] }, device);
  assert.deepEqual(
    records(r).map((row: unknown[]) => row[4]),
    [1.5, 6, 2],
  );
  assert.match(records(r)[0][0], /ПЛК · Насос бака · Бак/);
  assert.throws(() => report({ ...range, outputs: [{ ...output, onMs: 6001 }] }, device));
});
test('CSV preserves real numeric cells and neutralizes spreadsheet formulas in labels', () => {
  const text = csv([['  =1+1', 'a";b', '@unsafe', '\n-7', -2.5]]);
  assert.ok(text.includes('"\'  =1+1";"a"";b";"\'@unsafe";"\' -7";-2.5'));
  assert.throws(() => csv([[{}]]));
  assert.throws(() => csv([['a', 'b', 'c', 'd', Infinity]]));
});
