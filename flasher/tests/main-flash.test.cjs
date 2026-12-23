'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const port = { path: '/dev/ttyACM0', serialNumber: 'test-plc' };
const options = { profile: 'universal', port: port.path, baud: 460800, monitorBaud: 115200 };
const retryMessage = 'FCPLCn: Запись на 460800 бод не удалась. Повторяю на 115200 бод.';

// Exercise the real Electron IPC handlers without accessing a physical PLC.
async function fixture(platform = process.platform, updates = null, {
  workArea = { x: 0, y: 25, width: 1440, height: 900 },
  outerSize,
  closeResponse = 0,
  chooseFile,
  readBinary,
} = {}) {
  const handlers = new Map();
  const calls = [];
  const flashed = [];
  const events = [];
  const { promise: windowReady, resolve: ready } = Promise.withResolvers();
  const { promise: quit, resolve: didQuit } = Promise.withResolvers();
  const cursor = { x: workArea.x + 30, y: workArea.y + 20 };
  let closeGate;
  let retryGate;
  let cleanGate;
  let requestedMonitorBaud;
  let connected = false;
  let applicationMenu;

  class SerialService {
    async list() { return [port]; }
    async open() { connected = true; }
    cancelReconnect() {}
    async close() {
      calls.push('close-start');
      closeGate?.started.resolve();
      if (closeGate) await closeGate.release.promise;
      connected = false;
      calls.push('close-complete');
    }
    async reconnect(previous, baud) {
      assert.equal(previous.path, port.path);
      assert.equal(baud, requestedMonitorBaud);
      calls.push('reconnect');
      connected = true;
    }
    async send() { calls.push('send'); }
  }

  class FirmwareService {
    constructor({ onOutput, onProgress }) {
      this.onOutput = onOutput;
      this.onProgress = onProgress;
    }
    async execute(action, settings) {
      if (action === 'clean') {
        assert.equal(settings.profile, 'universal');
        calls.push('clean');
        cleanGate.started.resolve();
        return cleanGate.release.promise;
      }
      assert.equal(action, 'flash');
      assert.equal(settings.port, port.path);
      assert.equal(connected, false, 'monitor must release the port before writing');
      calls.push('flash');
      flashed.push(settings);
      if (settings.binary) this.onProgress({ action: 'flash', label: 'Запись приложения', percent: 58 });
      assert.equal(settings.baud, 460800);
      requestedMonitorBaud = settings.monitorBaud;
      if (!retryGate) return { ok: true, code: 0 };
      // The lower-speed retry runs in the same backend process and invocation.
      this.onOutput(`${retryMessage}\n`);
      calls.push('retry');
      retryGate.started.resolve();
      const result = await retryGate.release.promise;
      assert.equal(connected, false, 'monitor must stay disconnected for the entire retry');
      return result;
    }
    async stop() {
      if (cleanGate) {
        calls.push('wait-clean');
        await cleanGate.release.promise;
        return;
      }
      retryGate?.release.resolve({ ok: false, code: 130, error: 'Операция прервана.' });
    }
  }

  class BrowserWindow extends EventEmitter {
    constructor(settings) {
      super();
      this.settings = settings;
      this.bounds = outerSize || { width: settings.width, height: settings.height };
      this.webContents = {
        mainFrame: {},
        send(channel, value) { events.push({ channel, value }); },
        setWindowOpenHandler() {}, on() {},
      };
      ready(this);
    }
    isDestroyed() { return Boolean(this.destroyed); }
    getBounds() { return this.bounds; }
    setBounds(bounds) { this.bounds = { ...bounds }; }
    show() { this.shownBounds = this.bounds; }
    close() {
      if (this.destroyed) return;
      let blocked = false;
      this.emit('close', { preventDefault() { blocked = true; } });
      if (blocked) return;
      this.destroyed = true;
      this.emit('closed');
      electron.app.emit('window-all-closed');
    }
    loadFile() {}
  }

  const electron = {
    app: Object.assign(new EventEmitter(), {
      requestSingleInstanceLock: () => true,
      isPackaged: Boolean(updates),
      getVersion: () => '0.2.3',
      whenReady: () => Promise.resolve(),
      getPath: () => '/unused',
      quit() { calls.push('quit'); didQuit(); },
    }),
    screen: {
      getCursorScreenPoint() { return cursor; },
      getDisplayNearestPoint(point) { assert.equal(point, cursor); return { workArea }; },
    },
    BrowserWindow,
    Menu: { setApplicationMenu(menu) { applicationMenu = menu; }, buildFromTemplate(template) { return template; } },
    ipcMain: { handle: (name, handler) => handlers.set(name, handler) },
    dialog: {
      showOpenDialog: async (_, settings) => chooseFile(settings),
      showErrorBox: (_, error) => assert.fail(error),
      async showMessageBox() { calls.push('confirm-close'); return { response: closeResponse }; },
    },
  };
  const mocks = {
    electron,
    './firmware.cjs': { FirmwareService },
    './binary.cjs': { readBinary },
    './serial.cjs': { SerialService },
    './project.cjs': { checkProject: async (source) => source, bundledProject: async () => '/unused' },
    './update-release.cjs': {
      createElectronFetch: () => undefined,
      findUpdate: async () => { calls.push('check-update'); return updates?.offer; },
      downloadUpdate: async (update, settings) => {
        calls.push('download-update');
        return updates.download(update, settings);
      },
    },
    './update-install.cjs': {
      prepareUpdateInstall: async () => {
        calls.push('prepare-update');
        return {
          launch: async () => { calls.push('launch-updater'); },
          cleanup: async () => { calls.push('cleanup-updater'); },
        };
      },
    },
    'node:fs/promises': {
      readFile: async () => { throw new Error('No preferences'); },
      mkdtemp: async () => '/unused/fcplcn-update-fixture',
      rm: async () => { calls.push('cleanup-download'); },
    },
  };
  const filename = path.resolve(__dirname, '../src/main.cjs');
  vm.runInNewContext(readFileSync(filename, 'utf8'), {
    require: (name) => mocks[name] || require(name),
    __dirname: path.dirname(filename),
    process: { ...process, platform, env: { ...process.env } }, Buffer, AbortController,
  }, { filename });
  const window = await windowReady;
  const event = { sender: window.webContents, senderFrame: window.webContents.mainFrame };
  return {
    calls,
    flashed,
    events,
    app: electron.app,
    window,
    quit,
    menu: applicationMenu,
    settings: window.settings,
    invoke: (name, ...args) => handlers.get(`flasher:${name}`)(event, ...args),
    delayClose() {
      closeGate = { started: Promise.withResolvers(), release: Promise.withResolvers() };
      return closeGate;
    },
    delayRetry() {
      retryGate = { started: Promise.withResolvers(), release: Promise.withResolvers() };
      return retryGate;
    },
    delayClean() {
      cleanGate = { started: Promise.withResolvers(), release: Promise.withResolvers() };
      return cleanGate;
    },
  };
}

test('binary selection exposes metadata only and reopens the selected file before releasing the monitor', async () => {
  const file = '/private/FCPLCn-full.bin';
  const metadata = { name: 'FCPLCn-full.bin', kind: 'full', version: '1.0.0', size: 1024, sha256: 'a'.repeat(64) };
  const writes = { ...metadata, segments: [{ offset: '0x0', data: Buffer.alloc(1024) }] };
  let cancelled = false;
  const { calls, events, flashed, invoke } = await fixture(undefined, null, {
    chooseFile(settings) {
      assert.equal(settings.properties.join(), 'openFile');
      assert.equal(settings.filters[0].extensions.join(), 'bin');
      return { canceled: cancelled, filePaths: cancelled ? [] : [file] };
    },
    async readBinary(selected) {
      assert.equal(selected, file);
      calls.push('read');
      return calls.length === 1 ? { ...metadata } : writes;
    },
  });
  await invoke('serial-open', port.path, options.monitorBaud);
  const selection = await invoke('binary');
  assert.deepEqual({ ...selection }, metadata);
  cancelled = true;
  assert.equal(await invoke('binary'), null);
  const { profile, ...usb } = options;
  const result = await invoke('run', 'flash', { ...usb, binaryId: selection.sha256, file: '/other.bin' });
  assert.equal(result.ok, true);
  assert.deepEqual(calls, ['read', 'read', 'close-start', 'close-complete', 'flash', 'reconnect']);
  assert.deepEqual({ ...flashed[0] }, { ...usb, binary: writes });
  assert.equal((await invoke('run', 'flash', options)).ok, true);
  assert.equal(flashed[1].profile, profile);
  assert.equal(flashed[1].binary, undefined);
  const progress = events.filter(({ channel }) => channel === 'flasher:progress');
  assert.deepEqual(progress.map(({ value }) => value.percent), [0, 58]);
  assert.ok(events.indexOf(progress[1]) < events.findIndex(({ channel }) => channel === 'flasher:flashed'));
});

test('unselected, injected, changed or invalid binary files never release the USB port', async () => {
  const binaryId = 'a'.repeat(64);
  const settings = { port: port.path, baud: options.baud, binaryId };
  let sha256 = binaryId;
  const { calls, invoke } = await fixture(undefined, null, {
    chooseFile: () => ({ canceled: false, filePaths: ['/firmware.bin'] }),
    async readBinary() {
      if (!sha256) throw new Error('Файл повреждён');
      return { sha256 };
    },
  });
  await invoke('serial-open', port.path, options.monitorBaud);
  assert.match((await invoke('run', 'flash', settings)).error, /выберите/i);
  await assert.rejects(invoke('run', 'flash', { ...options, binary: {} }), /источник/);
  await assert.rejects(invoke('run', 'flash', { ...options, binaryId }), /источник/);
  await assert.rejects(invoke('run', 'build', settings), /источник/);
  await invoke('binary');
  sha256 = 'b'.repeat(64);
  const changed = await invoke('run', 'flash', settings);
  assert.match(changed.error, /изменился/);
  assert.equal(changed.binaryInvalid, true);
  assert.match((await invoke('run', 'flash', settings)).error, /выберите/i);
  await invoke('binary');
  sha256 = null;
  await assert.rejects(invoke('binary'), /повреждён/);
  assert.match((await invoke('run', 'flash', settings)).error, /выберите/i);
  assert.deepEqual(calls, []);
});

test('repeat flashing closes the monitor before writing and reconnects only after success', async () => {
  const { calls, invoke, delayClose } = await fixture();
  await invoke('serial-open', port.path, options.monitorBaud);
  for (let attempt = 0; attempt < 2; attempt++) {
    const gate = delayClose();
    const running = invoke('run', 'flash', options);
    await gate.started.promise;
    assert.equal(calls.at(-1), 'close-start');
    assert.throws(() => invoke('serial-send', 'command', 'lf'), /во время записи/);
    await assert.rejects(invoke('serial-open', port.path, 115200), /текущей операции/);
    gate.release.resolve();
    assert.equal((await running).ok, true);
    assert.deepEqual(calls.splice(0), ['close-start', 'close-complete', 'flash', 'reconnect']);
  }
});

test('a monitor close failure prevents starting esptool', async () => {
  const { calls, invoke, delayClose } = await fixture();
  await invoke('serial-open', port.path, options.monitorBaud);
  const gate = delayClose();
  const running = invoke('run', 'flash', options);
  await gate.started.promise;
  gate.release.reject(new Error('USB busy'));
  const result = await running;
  assert.equal(result.ok, false);
  assert.match(result.error, /Не удалось освободить USB-порт: USB busy/);
  assert.deepEqual(calls, ['close-start']);
});

test('a lower-baud retry leaves the monitor closed and emits its journal entry before the successful handoff', async () => {
  const { calls, events, invoke, delayRetry } = await fixture();
  const settings = { ...options, monitorBaud: 230400 };
  await invoke('serial-open', port.path, settings.monitorBaud);
  const gate = delayRetry();
  const running = invoke('run', 'flash', settings);
  await gate.started.promise;

  assert.deepEqual(calls, ['close-start', 'close-complete', 'flash', 'retry']);
  assert.ok(events.some(({ channel, value }) => channel === 'flasher:output' && value.includes(retryMessage)));
  assert.ok(!events.some(({ channel }) => channel === 'flasher:flashed'));
  assert.throws(() => invoke('serial-send', 'command', 'lf'), /во время записи/);
  assert.throws(() => invoke('serial-close'), /текущую операцию/);
  await assert.rejects(invoke('serial-open', port.path, 115200), /текущей операции/);

  gate.release.resolve({ ok: true, code: 0 });
  assert.equal((await running).ok, true);
  assert.deepEqual(calls, ['close-start', 'close-complete', 'flash', 'retry', 'reconnect']);
  const handoffs = events.filter(({ channel }) => channel === 'flasher:flashed');
  assert.equal(handoffs.length, 1);
  assert.equal(handoffs[0].value.monitorBaud, settings.monitorBaud);
  assert.equal(settings.baud, 460800);
});

for (const cancelled of [false, true]) {
  test(`a ${cancelled ? 'cancelled' : 'failed'} lower-baud retry never starts the monitor`, async () => {
    const { calls, events, invoke, delayRetry } = await fixture();
    await invoke('serial-open', port.path, options.monitorBaud);
    const gate = delayRetry();
    const running = invoke('run', 'flash', options);
    await gate.started.promise;

    if (cancelled) await invoke('stop');
    else gate.release.resolve({ ok: false, code: 1, error: 'Retry failed' });
    const result = await running;
    assert.equal(result.ok, false);
    assert.equal(result.code, cancelled ? 130 : 1);
    assert.deepEqual(calls, ['close-start', 'close-complete', 'flash', 'retry']);
    assert.ok(!events.some(({ channel }) => channel === 'flasher:flashed'));
    await invoke('serial-open', port.path, options.monitorBaud);
  });
}

test('Windows has no native menu strip and requests the full renderer content size', async () => {
  const { menu, settings } = await fixture('win32');
  assert.equal(menu, null);
  assert.equal(settings.useContentSize, true);
  assert.equal(settings.width, 994);
  assert.equal(settings.height, 840);
});

test('macOS and Linux retain their existing native menu and window dimensions', async () => {
  for (const platform of ['darwin', 'linux']) {
    const { menu, settings } = await fixture(platform);
    assert.deepEqual(Array.from(menu, ({ role }) => role), platform === 'darwin'
      ? ['appMenu', 'editMenu', 'windowMenu'] : ['editMenu', 'windowMenu']);
    assert.equal(settings.useContentSize, false);
    assert.equal(settings.width, 994);
    assert.equal(settings.height, 840);
  }
});

test('Flasher centers the native frame in the cursor display work area before showing', async () => {
  const { window } = await fixture('darwin', null, {
    workArea: { x: -1580, y: 121, width: 1520, height: 980 },
    outerSize: { width: 1000, height: 862 },
  });
  window.emit('ready-to-show');
  assert.deepEqual(window.shownBounds, { x: -1320, y: 180, width: 1000, height: 862 });
});

test('a small work area constrains both the minimum size and the full window frame', async () => {
  const workArea = { x: 1400, y: -560, width: 640, height: 504 };
  const { window, settings } = await fixture('darwin', null, {
    workArea, outerSize: { width: 700, height: 621 },
  });
  assert.equal(settings.minWidth, workArea.width);
  assert.equal(settings.minHeight, workArea.height);
  window.emit('ready-to-show');
  assert.deepEqual(window.shownBounds, workArea);
});

test('the macOS close button quits after serial release, including a concurrent Cmd+Q', async () => {
  const { calls, window, invoke, delayClose, app, quit } = await fixture('darwin');
  await invoke('serial-open', port.path, 115200);
  const gate = delayClose();
  window.close();
  await gate.started.promise;
  assert.deepEqual(calls, ['close-start']);
  let blocked = false;
  app.emit('will-quit', { preventDefault() { blocked = true; } });
  assert.equal(blocked, true);
  gate.release.resolve();
  await quit;
  assert.deepEqual(calls, ['close-start', 'close-complete', 'quit']);
});

test('closing during a flash leaves the window and operation intact without confirmation', async () => {
  const { calls, window, invoke, delayRetry } = await fixture('darwin');
  const gate = delayRetry();
  const running = invoke('run', 'flash', options);
  await gate.started.promise;
  window.close();
  assert.equal(calls.at(-1), 'confirm-close');
  gate.release.resolve({ ok: true, code: 0 });
  assert.equal((await running).ok, true);
  assert.equal(window.isDestroyed(), false);
  assert.equal(calls.at(-1), 'reconnect');
});

test('confirmed close during a flash waits for cancellation before quitting', async () => {
  const { calls, window, invoke, delayRetry, quit } = await fixture('darwin', null, { closeResponse: 1 });
  const gate = delayRetry();
  const running = invoke('run', 'flash', options);
  await gate.started.promise;
  window.close();
  assert.equal((await running).code, 130);
  await quit;
  assert.deepEqual(calls.slice(-4), ['confirm-close', 'close-start', 'close-complete', 'quit']);
});


test('clean IPC keeps build, flash and project switching locked until cleanup completes', async () => {
  const { calls, events, invoke, delayClean } = await fixture();
  const gate = delayClean();
  const running = invoke('run', 'clean', { profile: 'universal' });
  await gate.started.promise;
  for (const action of ['build', 'flash', 'tools'])
    await assert.rejects(invoke('run', action, options), /текущей операции/);
  await assert.rejects(invoke('source'), /текущей операции/);
  const waiting = invoke('stop');
  gate.release.resolve({ ok: true, code: 0 });
  assert.equal((await running).ok, true);
  await waiting;
  assert.deepEqual(calls, ['clean', 'wait-clean']);
  assert.deepEqual(events.filter(({ channel }) => channel === 'flasher:operation')
    .map(({ value }) => `${value.action}:${value.running}`), ['clean:true', 'clean:false']);
  await invoke('serial-open', port.path, options.monitorBaud);
});

const offer = { version: '0.2.4', asset: { size: 1024 }, releaseUrl: 'https://github.com/LittleBuster/fcplcn-soft/releases/tag/flasher-v0.2.4' };

test('close during an update waits for the partial download to be cleaned up', async () => {
  const started = Promise.withResolvers();
  const { calls, window, invoke, quit } = await fixture('darwin', {
    offer,
    download: async (_, { signal }) => {
      started.resolve();
      await new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
    },
  });
  await invoke('update-check');
  const running = invoke('update-start');
  await started.promise;
  window.close();
  assert.equal((await running).cancelled, true);
  await quit;
  assert.deepEqual(calls.slice(-4), ['cleanup-download', 'close-start', 'close-complete', 'quit']);
});

test('release checks are harmless during a firmware operation; update installation waits for it', async () => {
  const { calls, invoke, delayClean } = await fixture(process.platform, { offer });
  const gate = delayClean();
  const running = invoke('run', 'clean', { profile: 'universal' });
  await gate.started.promise;
  const result = await invoke('update-check');
  assert.equal(result.currentVersion, '0.2.3');
  assert.equal(result.version, offer.version);
  assert.equal(result.available, true);
  await assert.rejects(invoke('update-start'), /текущей операции/);
  gate.release.resolve({ ok: true, code: 0 });
  await running;
  assert.deepEqual(calls, ['clean', 'check-update']);
});

test('cancelled updates release locks and remove temporary downloads', async () => {
  const started = Promise.withResolvers();
  const { calls, invoke } = await fixture(process.platform, {
    offer,
    download: async (_, { signal }) => {
      started.resolve();
      await new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
    },
  });
  await invoke('update-check');
  const running = invoke('update-start');
  await started.promise;
  await assert.rejects(invoke('run', 'build', options), /обновления приложения/);
  await assert.rejects(invoke('serial-open', port.path, 115200), /обновления приложения/);
  assert.throws(() => invoke('serial-send', 'command', 'lf'), /обновления приложения/);
  await invoke('update-cancel');
  assert.equal((await running).cancelled, true);
  assert.deepEqual(calls, ['check-update', 'download-update', 'cleanup-download']);
  await invoke('serial-open', port.path, 115200);
});

test('successful update closes the monitor before handing off to the detached installer', async () => {
  const { calls, invoke } = await fixture(process.platform, {
    offer,
    download: async () => '/unused/update',
  });
  await invoke('serial-open', port.path, 115200);
  await invoke('update-check');
  assert.equal((await invoke('update-start')).ok, true);
  assert.deepEqual(calls, ['check-update', 'download-update', 'prepare-update', 'close-start', 'close-complete', 'launch-updater', 'quit']);
});
