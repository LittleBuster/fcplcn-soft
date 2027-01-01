/**
 * @file layout.test.cts
 * @brief Dashboard layout and pagination tests.
 */
'use strict';
const { test }: typeof import('node:test') = require('node:test');
const assert: typeof import('node:assert/strict') = require('node:assert/strict');
const {
  moveTile,
  orderedTiles,
  pageWindow,
} = require('../../hub/web/src/features/pult/layout.mts');

const channels = (...ids: string[]) => ids.map((id) => ({ id }));
const devices = channels('a', 'b', 'c', 'd', 'e', 'f');
const ids = (list: { id: string }[]) => list.map(({ id }) => id);

test('default order follows discovery, missing channels keep their slots and new ones go last', () => {
  const order = ['d', 'gone', 'a', 'c'];
  assert.deepEqual(ids(orderedTiles(devices, order)), ['d', 'a', 'c', 'b', 'e', 'f']);
  const next = moveTile(order, devices, orderedTiles(devices, order), 4, 0);
  assert.deepEqual(next, ['e', 'gone', 'd', 'a', 'c', 'b', 'f']);
  assert.deepEqual(ids(orderedTiles([...devices, ...channels('gone')], next)), next);
  assert.deepEqual(order, ['d', 'gone', 'a', 'c']);
});
test('reordering a filtered page only changes visible slots', () => {
  const order = moveTile([], devices, channels('a', 'c', 'f'), 0, 2);
  assert.deepEqual(order, ['c', 'b', 'f', 'd', 'e', 'a']);
  assert.deepEqual(moveTile(order, devices, channels('c', 'f', 'a'), 2, 0), ids(devices));
  assert.equal(moveTile(order, devices, devices, -1, 2), null);
  assert.equal(moveTile(order, devices, devices, 2, 6), null);
  assert.equal(moveTile(order, devices, devices, 2, 2), null);
});
test('last page clamps after deletion, window changes keep the anchor visible', () => {
  assert.deepEqual(pageWindow(0, 8, 0), { page: 0, pages: 1, start: 0, end: 0 });
  assert.deepEqual(pageWindow(15, 8, 8), { page: 1, pages: 2, start: 8, end: 15 });
  assert.deepEqual(pageWindow(15, 3, 8), { page: 2, pages: 5, start: 6, end: 9 });
  assert.deepEqual(pageWindow(8, 8, 8), { page: 0, pages: 1, start: 0, end: 8 });
});
test('absent IDs are discarded first at the cloud limit', () => {
  const old = Array.from({ length: 2048 }, (_, i) => 'old' + i);
  assert.deepEqual(moveTile(old, devices, devices, 1, 0), ['b', 'a', 'c', 'd', 'e', 'f']);
});
