'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { join, resolve } = require('node:path');
const { tmpdir } = require('node:os');
const { mkdtempSync, rmSync } = require('node:fs');
const { desktopEntry, preferences, createShell } = require('../shell.cjs');

test('startup escapes literal executable names and preferences have a closed schema', () => {
  const line = desktopEntry(resolve('Home "x" %U $App.AppImage'), 'Home');
  assert.match(line, /%%U/);
  assert.ok(line.includes('\\\\$App'));
  assert.throws(() => desktopEntry(resolve('Home\nExec=anything'), 'Home'));
  assert.throws(() => preferences({ background: 'yes' }));
  const options = {
    background: false,
    startup: false,
    notifications: true,
    camera: false,
    sound: 'chime',
  };
  assert.deepEqual(preferences({ ...options, extra: 123 }), options);
  assert.throws(() => preferences({ ...options, sound: 'unknown' }));
});

test('native alerts and monitors respect session, settings, lost privileges and logout', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'fcplcn-shell-'));
  t.after(() => rmSync(dir, { force: true, recursive: true }));
  const app = Object.assign(new EventEmitter(), { getPath: () => dir, isPackaged: false });
  const events = [],
    windows = [],
    notes = [];
  let incoming,
    stopped = 0,
    full = false;
  class Tray extends EventEmitter {
    setToolTip() {}
    setContextMenu() {}
    destroy() {}
  }
  class Notification extends EventEmitter {
    static isSupported() {
      return true;
    }
    constructor(options) {
      super();
      this.options = options;
    }
    show() {
      notes.push(this);
    }
    close() {
      this.closed = true;
      this.emit('close');
    }
  }
  const owner = () => ({
    isDestroyed: () => false,
    webContents: { send: (_, event) => events.push(event) },
  });
  const electron = {
    app,
    Tray,
    Notification,
    Menu: { buildFromTemplate: () => ({}) },
    nativeImage: {
      createFromPath: () => ({ resize() {} }),
      createFromDataURL: (url) => ({ url, isEmpty: () => false }),
    },
  };
  const monitors = {
    prune() {},
    open(input) {
      if (full) throw Error('limit');
      windows.push(input);
    },
  };
  const session = {
    user: { notificationsEnabled: true },
    homes: [{ id: 'one' }],
    abort: new AbortController(),
    passwordPrompt: true,
  };
  const cloud = {
    session,
    subscribeNotifications(fn) {
      incoming = fn;
      return () => stopped++;
    },
  };
  const shell = createShell({ electron, title: 'Home', root: dir, cloud, monitors, owner });
  shell.sync();
  assert.equal(incoming, undefined);
  session.passwordPrompt = false;
  shell.sync();
  assert.equal(shell.shouldHide(), false);
  assert.throws(() => shell.save({ ...shell.get(), startup: true }));
  shell.save({ ...shell.get(), camera: true, sound: 'pulse', background: true });
  assert.equal(shell.shouldHide(), true);
  const event = {
    homeId: 'one',
    kind: 'security',
    cameraId: 'front',
    homeName: 'Дача',
    message: 'Охрана',
    photo: 'data:image/jpeg;base64,xyz',
  };
  incoming({ ...event, homeId: 'two' });
  assert.equal(notes.length, 0);
  incoming(event);
  assert.equal(notes[0].options.icon.url, event.photo);
  assert.equal(notes[0].options.silent, true);
  assert.deepEqual(windows, [{ homeId: 'one', cameraId: 'front' }]);
  incoming({ ...event, recovered: true });
  assert.equal(windows.length, 1);
  full = true;
  incoming(event);
  assert.equal(notes.length, 3);
  assert.equal(events.at(-1).type, 'inbox');
  shell.save({ ...shell.get(), notifications: false });
  incoming(event);
  assert.equal(events.at(-1).sound, 'silent');
  assert.equal(notes.length, 3);
  session.homes = [];
  shell.sync();
  assert.ok(notes.every((note) => note.closed));
  const before = events.length;
  notes[0].emit('click');
  session.abort.abort();
  incoming(event);
  assert.equal(events.length, before);
  assert.equal(stopped, 1);
  app.emit('before-quit');
  assert.equal(shell.shouldHide(), false);
  app.emit('will-quit');
});
