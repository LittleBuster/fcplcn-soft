/**
 * @file monitor-grid.test.cts
 * @brief Camera layout and monitor window tests.
 */
'use strict';
import type { WireObject } from '../model.js';

const test: typeof import('node:test') = require('node:test');
const assert: typeof import('node:assert/strict') = require('node:assert/strict');
const {
  assign,
  cameraKey,
  commonTime,
  hasRecording,
  readGrid,
  storageKey,
} = require('../tiles/cameras-model.ts');

const context = {
  userId: 'owner',
  origin: 'https://cloud.example.test',
  screenId: 1,
  homeId: 'home',
  homes: [{ id: 'home' }, { id: 'office' }],
};

test('mixed layouts isolate accounts, homes, clouds and windows; alarm camera wins over saved grid', () => {
  for (const change of [
    { userId: 'other' },
    { origin: 'https://other.example.test' },
    { screenId: 2 },
    { homeId: 'office' },
  ]) {
    assert.notEqual(storageKey(context), storageKey({ ...context, ...change }));
  }
  const raw = JSON.stringify({ layout: '9', cameras: ['home:one', 'office:two'] });
  assert.deepEqual(readGrid(raw, { ...context, cameraId: 'three' }), {
    layout: '1',
    cameras: ['home:three'],
  });
  assert.equal(readGrid('broken', context), null);
  assert.equal(readGrid('{"layout":"__proto__","cameras":[]}', context), null);
});

test('same camera ID in different homes is independent. A revoked home cannot be restored', () => {
  const first = cameraKey('home', 'same-id');
  const second = cameraKey('office', 'same-id');
  const settings = { layout: '4', cameras: [first, second] };
  const raw = JSON.stringify({ ...settings, cameras: [first, second, first, 'unavailable:one'] });
  assert.deepEqual(readGrid(raw, context).cameras, [first, second, '', '']);
  assert.deepEqual(readGrid(raw, { ...context, homes: [{ id: 'home' }] }).cameras, [
    first,
    '',
    '',
    '',
  ]);
  assert.deepEqual(assign(settings, 1, first).cameras, [second, first]);
  assert.deepEqual(settings.cameras, [first, second]);
});

test('the archive suggests the latest common interval and never crosses missing fragments', () => {
  const intervals = (...pairs: [number, number][]) =>
    pairs.map(([startAt, endAt]) => ({ startAt, endAt }));
  const first = intervals([1000, 100000], [100000, 199500], [500000, 750000]);
  const second = intervals([70100, 104500], [140100, 181000], [800000, 950000]);
  assert.equal(commonTime([first, second, []]), 151000);
  assert.equal(commonTime([[], []]), undefined);
  assert.equal(commonTime([intervals([10, 50])]), undefined);
  assert.equal(hasRecording(first, 199499), true);
  assert.equal(hasRecording(first, 199500), false);
  assert.equal(hasRecording(first, 200000), false);
});

test('independent windows can move to another display; revocation and logout close only affected views', async () => {
  const { createMonitors, monitorOperation } = require('../windows.cts');
  const { EventEmitter }: typeof import('node:events') = require('node:events');
  const { pathToFileURL }: typeof import('node:url') = require('node:url');
  const views: Monitor[] = [];
  /** @brief Model camera monitor placement across the simulated displays. */
  class Monitor extends EventEmitter {
    bounds: Electron.Rectangle;
    closed?: boolean;
    webContents: WireObject;
    /** @brief Register a monitor at the origin and use its position in the view list as its ID. */
    constructor({ width, height }: Electron.Size) {
      super();
      this.bounds = { x: 0, y: 0, width, height };
      this.webContents = Object.assign(new EventEmitter(), {
        id: views.push(this),
        setWindowOpenHandler() {},
      });
    }
    /** @brief Return the last rectangle assigned by the layout manager. */
    getBounds() {
      return this.bounds;
    }
    /** @brief Reuse the current bounds because the mock stays in windowed mode. */
    getNormalBounds() {
      return this.bounds;
    }
    /** @brief Store the requested monitor position and size for later assertions. */
    setBounds(bounds: Electron.Rectangle) {
      this.bounds = bounds;
    }
    /** @brief Keep the mock outside full-screen mode. */
    isFullScreen() {
      return false;
    }
    /** @brief Model a resizable window that is never maximized. */
    isMaximized() {
      return false;
    }
    /** @brief Report whether this monitor is no longer available for reuse. */
    isDestroyed() {
      return !!this.closed;
    }
    /** @brief Notify the monitor manager that this view has closed. */
    destroy() {
      this.closed = true;
      this.emit('closed');
    }
    /** @brief Accept a visibility request without creating a native window. */
    show() {}
    /** @brief Expose the local monitor page as a file URL on the simulated main frame. */
    async loadFile(file: string) {
      this.webContents.mainFrame = { url: pathToFileURL(file).href };
    }
  }
  const screens = [
    { id: 1, workArea: { x: 0, y: 0, width: 1920, height: 1080 } },
    { id: 2, workArea: { x: -1024, y: 0, width: 1024, height: 768 } },
  ];
  const screen = {
    getAllDisplays: () => screens,
    getDisplayNearestPoint: () => screens[0],
    getCursorScreenPoint: () => ({ x: 0, y: 0 }),
    getDisplayMatching: ({ x }: Electron.Rectangle) => screens[Number(x < 0)],
  };
  const session = {
    user: { id: context.userId },
    homes: context.homes,
    origin: context.origin,
    abort: new AbortController(),
  };
  const monitor = createMonitors({
    BrowserWindow: Monitor,
    screen,
    cloud: { session },
    root: __dirname,
    title: 'test',
  });
  const cameraId = 'c0ffee00-0000-4000-8000-000000000001';
  await monitor.open({ homeId: 'home' });
  await monitor.open({ homeId: 'office', cameraId });
  assert.throws(() => monitor.open({ homeId: 'unauthorized' }));
  const [first, second] = views.map((view) => view.webContents);
  assert.equal(monitor.context(first).screenId, 1);
  assert.equal(monitor.context(second).screenId, 2);
  assert.equal(monitor.context(second).cameraId, cameraId);
  monitor.move(first, 2);
  assert.equal(monitor.context(first).displayId, 2);
  assert.equal(monitor.context(second).displayId, 1);
  assert.ok(views[0].bounds.width <= 1024 && views[0].bounds.height <= 768);
  assert.throws(() => monitor.move(first, 3));
  assert.equal(
    monitorOperation('/cameras/' + cameraId + '/stream', 'POST', { archiveAt: 1200 }),
    true,
  );
  assert.equal(monitorOperation('/cameras/' + cameraId, 'DELETE', {}), false);
  assert.equal(monitorOperation('/cameras', 'POST', {}), false);
  session.homes = [{ id: 'home' }];
  monitor.prune();
  assert.ok(monitor.trusted(first));
  assert.ok(!monitor.trusted(second));
  assert.ok(views[1].isDestroyed());
  assert.throws(() => monitor.context(second));
  session.abort.abort();
  assert.ok(views[0].isDestroyed());
});
