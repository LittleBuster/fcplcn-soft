/**
 * @file archive-playback.test.cts
 * @brief Archive loading and video synchronization tests.
 */
'use strict';

const test: typeof import('node:test') = require('node:test');
const assert: typeof import('node:assert/strict') = require('node:assert/strict');
const { setImmediate }: typeof import('node:timers/promises') = require('node:timers/promises');
const { loadArchives, playbackPlan, synchronize } = require('../tiles/cameras-playback.ts');

const cameras = Array.from({ length: 9 }, (_, i) => ({ key: 'home:' + i, home: 'home' }));
const intervals = (...pairs: [number, number][]) =>
  pairs.map(([startAt, endAt]) => ({ startAt, endAt }));

test('all nine archive listings finish within a per-home limit, even with one busy response', async () => {
  const active: Record<string, number> = { home: 0, office: 0 };
  const peaks: Record<string, number> = { ...active };
  const attempts: Record<string, number> = {};
  const selected = [...cameras, { key: 'office:0', home: 'office' }];
  const tracks = await loadArchives(
    selected,
    new AbortController().signal,
    async ({ key, home }: { key: string; home: string }) => {
      attempts[key] = (attempts[key] || 0) + 1;
      peaks[home] = Math.max(peaks[home], ++active[home]);
      await setImmediate();
      active[home]--;
      if (key === 'home:0' && attempts[key] === 1) throw { status: 429 };
      if (key === 'office:0') throw Object.assign(new Error('Нет доступа'), { status: 403 });
      return { intervals: intervals([10, 100]) };
    },
  );
  assert.deepEqual(peaks, { home: 3, office: 1 });
  assert.equal(attempts['home:0'], 2);
  assert.equal(attempts['office:0'], 1);
  assert.equal(tracks['office:0'].error, 'Нет доступа');
  for (const { key } of cameras) assert.deepEqual(tracks[key].intervals, intervals([10, 100]));
});

test('changing date cancels both queued requests and a pending retry', async () => {
  const controller = new AbortController();
  let attempts = 0;
  const loading = loadArchives(cameras, controller.signal, async () => {
    attempts++;
    throw { status: 429 };
  });
  await setImmediate();
  controller.abort();
  assert.deepEqual(await loading, {});
  assert.equal(attempts, 3);
});

test('archive cameras join and leave on their own intervals while ongoing streams keep their origin', () => {
  const tracks = {
    a: { intervals: intervals([1000, 10000], [10000, 30000]) },
    b: { intervals: intervals([5500, 8000], [12000, 20000]) },
  };
  const first = playbackPlan(tracks, 2000);
  assert.deepEqual([...first.streams.keys()], ['a']);
  assert.equal(playbackPlan(tracks, 5000, first), first);
  const joined = playbackPlan(tracks, 5620, first);
  assert.equal(joined.streams.get('a').at, 2000);
  assert.equal(joined.streams.get('b').at, 5620);
  const gap = playbackPlan(tracks, 8000, joined);
  assert.deepEqual([...gap.streams.keys()], ['a']);
  assert.equal(playbackPlan(tracks, 10000, gap), gap);
  const resumed = playbackPlan(tracks, 12100, gap);
  assert.equal(resumed.streams.get('a').at, 2000);
  assert.equal(resumed.streams.get('b').at, 12100);
  // A busy renderer may miss a complete gap between ticks.
  assert.deepEqual(playbackPlan(tracks, 12100, joined), resumed);
});

test('ended HLS sessions resume at the next fragment and skip only shared gaps', () => {
  const tracks = {
    a: { intervals: intervals([1000, 5000], [5000, 12000]) },
    b: { intervals: intervals([2000, 15000], [22000, 25000]) },
  };
  const first = playbackPlan(tracks, 2500);
  const next = playbackPlan(tracks, 4960, first, new Set(['a']));
  assert.equal(next.streams.get('a').at, 5000);
  assert.equal(next.streams.get('b').at, 2500);
  const skipped = playbackPlan(tracks, 15000, next);
  assert.equal(skipped.at, 22000);
  assert.deepEqual([...skipped.streams.keys()], ['b']);
  assert.equal(playbackPlan(tracks, 25000, skipped), undefined);
  assert.equal(playbackPlan(tracks, 16000), undefined); // Never move an explicit user seek.
});

test('synchronization accounts for different first keyframes and seeks only buffered media', () => {
  const at = (origin: number, currentTime: number, end = 20) => ({
    origin,
    video: {
      currentTime,
      playbackRate: 1,
      buffered: { length: 1, start: () => 0, end: () => end },
    },
  });
  const a = at(1000, 11);
  const b = at(3000, 9);
  const c = at(10000, 1);
  const d = at(9000, 1, 2);
  assert.equal(synchronize([a, b, c, d], 11000), 12000);
  assert.equal(a.video.currentTime, 11);
  assert.equal(b.video.currentTime, 9);
  assert.equal(c.video.currentTime, 2);
  assert.equal(d.video.currentTime, 1);
  assert.equal(d.video.playbackRate, 1.05);
});
