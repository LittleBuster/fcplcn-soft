/**
 * @file main-flash.test.cts
 * @brief Electron IPC and application lifecycle tests without a physical controller.
 */
'use strict';
import type {
  Action,
  BinaryInfo,
  FirmwareImage,
  Info,
  ListedPort,
  Operation,
  PortInfo,
  Progress,
  ProgressHandler,
  RunOptions,
  Result,
  UpdateResult,
  UpdateInfo,
  UpdateProgress,
} from '../src/contracts.cjs';
type Gate<T> = { started: PromiseWithResolvers<void>; release: PromiseWithResolvers<T> };
type WriteOptions = RunOptions & { binary?: FirmwareImage };
type WindowSize = { width: number; height: number };
type WindowOptions = WindowSize & Electron.BrowserWindowConstructorOptions;
type MenuItems = Electron.MenuItemConstructorOptions[] | null;
type FilePicker = Required<Pick<Electron.OpenDialogOptions, 'properties' | 'filters'>>;
type FixtureOptions = {
  serialDriver?: typeof import('../src/serial.cjs').SerialService;
  workArea?: Electron.Rectangle;
  outerSize?: WindowSize;
  closeResponse?: number;
  chooseFile?: (settings: FilePicker) => Electron.OpenDialogReturnValue;
  readBinary?: (filename: string) => Promise<{ sha256: string }>;
  listPorts?: () => PortInfo[];
  userData?: string;
  rename?: typeof fs.rename;
};
type DownloadOptions = { signal: AbortSignal };
type Updates = {
  offer: typeof offer;
  download?: (update: typeof offer, options: DownloadOptions) => Promise<string | void>;
};
type Message =
  | { channel: 'flasher:output'; value: string }
  | { channel: 'flasher:progress'; value: Progress }
  | { channel: 'flasher:operation'; value: Operation }
  | { channel: 'flasher:update-progress'; value: UpdateProgress }
  | { channel: 'flasher:flashed'; value: { port: string; monitorBaud: number } };
type Replies = {
  info: Info;
  ports: ListedPort[];
  binary: BinaryInfo | null;
  run: Result;
  'update-check': UpdateInfo;
  'update-start': UpdateResult;
  'update-cancel': void;
  'serial-close': void;
  'serial-open': void;
  'serial-send': void;
  source: Info | null;
  stop: void;
};
type IpcHandler = (...args: unknown[]) => unknown;

const assert: typeof import('node:assert/strict') = require('node:assert/strict');
const { EventEmitter }: typeof import('node:events') = require('node:events');
const { readFileSync }: typeof import('node:fs') = require('node:fs');
const fs: typeof import('node:fs/promises') = require('node:fs/promises');
const { tmpdir }: typeof import('node:os') = require('node:os');
const path: typeof import('node:path') = require('node:path');
const test: typeof import('node:test') = require('node:test');
const vm: typeof import('node:vm') = require('node:vm');

const port = { path: '/dev/ttyACM0', serialNumber: 'test-plc' };
const usb = {
  port: port.path,
  portIdentity: JSON.stringify(port),
  baud: 460800,
  monitorBaud: 115200,
};
const options = {
  profile: 'universal',
  source: path.resolve(__dirname, '../..'),
  bundleSha256: 'b'.repeat(64),
  ...usb,
};
const retryMessage = 'FCPLCn: Запись на 460800 бод не удалась. Повторяю на 115200 бод.';

// Exercise the real Electron IPC handlers without accessing a physical PLC.
/** @brief Execute the compiled main process with isolated window, serial and firmware services. */
async function fixture(
  platform: NodeJS.Platform = process.platform,
  updates: Updates | null = null,
  {
    workArea = { x: 0, y: 25, width: 1440, height: 900 },
    outerSize,
    closeResponse = 0,
    chooseFile,
    readBinary,
    listPorts = () => [port],
    serialDriver,
    userData,
    rename = fs.rename,
  }: FixtureOptions = {},
) {
  const handlers = new Map<string, IpcHandler>();
  const calls: string[] = [];
  const flashed: WriteOptions[] = [];
  const events: Message[] = [];
  const { promise: windowReady, resolve: ready } = Promise.withResolvers<BrowserWindow>();
  const { promise: quit, resolve: didQuit } = Promise.withResolvers<void>();
  const cursor = { x: workArea.x + 30, y: workArea.y + 20 };
  let closeGate: Gate<void> | undefined;
  let retryGate: Gate<Result> | undefined;
  let cleanGate: Gate<Result> | undefined;
  let requestedMonitorBaud: number | undefined;
  let connected = false;
  let applicationMenu: MenuItems = null;

  class SerialService {
    /** @brief Expose one simulated USB port to the main process. */
    async list() {
      return listPorts();
    }
    /** @brief Mark the monitor connected before a flash request. */
    async open(path: string, _baud: number, verifySelection: () => Promise<PortInfo>) {
      assert.equal((await verifySelection()).path, path);
      connected = true;
    }
    /** @brief Accept cancellation without scheduling a mock reconnect. */
    cancelReconnect() {}
    /** @brief Delay release until the test allows the monitor to close. */
    async close() {
      calls.push('close-start');
      closeGate?.started.resolve();
      if (closeGate) await closeGate.release.promise;
      connected = false;
      calls.push('close-complete');
    }
    /** @brief Verify that the monitor reopens with its original port and baud rate. */
    async reconnect(previous: typeof port, baud: number) {
      assert.equal(previous.path, port.path);
      assert.equal(baud, requestedMonitorBaud);
      calls.push('reconnect');
      connected = true;
    }
    /** @brief Record attempts to send terminal data during a flash. */
    async send() {
      calls.push('send');
    }
  }

  class FirmwareService {
    onOutput: (line: string) => void;
    onProgress: ProgressHandler;
    source: string;
    verifyPort: (path?: string, identity?: string) => Promise<PortInfo>;
    /** @brief Capture log and progress callbacks for simulated firmware operations. */
    constructor({
      onOutput,
      onProgress,
      sourceDir,
      verifyPort,
    }: {
      onOutput: (line: string) => void;
      onProgress: ProgressHandler;
      sourceDir: string;
      verifyPort: (path?: string, identity?: string) => Promise<PortInfo>;
    }) {
      this.onOutput = onOutput;
      this.onProgress = onProgress;
      this.source = sourceDir;
      this.verifyPort = verifyPort;
    }
    /** @brief Report the selected source while the IPC handler reads actual product metadata. */
    async info() {
      return { source: this.source, profiles: [{ id: 'universal', name: 'Универсальная' }] };
    }
    /** @brief Model stale source and bundle errors before releasing the monitor. */
    async verifyBundle(selection: RunOptions) {
      if (selection.source !== this.source || selection.bundleSha256 !== options.bundleSha256)
        throw new Error('Проект изменился.');
    }
    /** @brief Assert exclusive USB access across writes and lower-speed retries. */
    async execute(action: Action, settings: WriteOptions) {
      if (action === 'clean') {
        assert.equal(settings.profile, 'universal');
        calls.push('clean');
        assert.ok(cleanGate);
        cleanGate.started.resolve();
        return cleanGate.release.promise;
      }
      assert.equal(action, 'flash');
      assert.equal(settings.port, port.path);
      assert.equal(connected, false, 'monitor must release the port before writing');
      await this.verifyPort(settings.port, settings.portIdentity);
      calls.push('flash');
      flashed.push(settings);
      if (settings.binary)
        this.onProgress({ action: 'flash', label: 'Запись приложения', percent: 58 });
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
    /** @brief Wait for cleanup or interrupt a pending retry. */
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
    settings: WindowOptions;
    bounds: WindowSize;
    shownBounds?: WindowSize;
    destroyed = false;
    webContents: {
      mainFrame: object;
      send(channel: string, value: unknown): void;
      setWindowOpenHandler(): void;
      on(): void;
    };
    /** @brief Create a mock window that records messages sent to the renderer. */
    constructor(settings: WindowOptions) {
      super();
      this.settings = settings;
      this.bounds = outerSize || { width: settings.width, height: settings.height };
      this.webContents = {
        mainFrame: {},
        send(channel, value) {
          events.push({ channel, value } as Message);
        },
        setWindowOpenHandler() {},
        on() {},
      };
      ready(this);
    }
    /** @brief Report whether a close event destroyed the window. */
    isDestroyed() {
      return Boolean(this.destroyed);
    }
    /** @brief Return the simulated outer window dimensions. */
    getBounds() {
      return this.bounds;
    }
    /** @brief Save a copy of the bounds requested by the main process. */
    setBounds(bounds: Electron.Rectangle) {
      this.bounds = { ...bounds };
    }
    /** @brief Record window geometry at the moment it becomes visible. */
    show() {
      this.shownBounds = this.bounds;
    }
    /** @brief Honor close cancellation before notifying the application. */
    close() {
      if (this.destroyed) return;
      let blocked = false;
      this.emit('close', {
        preventDefault() {
          blocked = true;
        },
      });
      if (blocked) return;
      this.destroyed = true;
      this.emit('closed');
      electron.app.emit('window-all-closed');
    }
    /** @brief Skip navigation so IPC tests run without a renderer. */
    loadFile() {}
  }

  const electron = {
    app: Object.assign(new EventEmitter(), {
      requestSingleInstanceLock: () => true,
      isPackaged: Boolean(updates),
      getVersion: () => '0.2.3',
      whenReady: () => Promise.resolve(),
      getPath: () => userData || '/unused',
      quit() {
        calls.push('quit');
        didQuit();
      },
    }),
    screen: {
      getCursorScreenPoint() {
        return cursor;
      },
      getDisplayNearestPoint(point: Electron.Point) {
        assert.equal(point, cursor);
        return { workArea };
      },
    },
    BrowserWindow,
    Menu: {
      setApplicationMenu(menu: MenuItems) {
        applicationMenu = menu;
      },
      buildFromTemplate(template: MenuItems) {
        return template;
      },
    },
    ipcMain: { handle: (name: string, handler: IpcHandler) => handlers.set(name, handler) },
    dialog: {
      showOpenDialog: async (_: BrowserWindow, settings: FilePicker) => {
        assert.ok(chooseFile);
        return chooseFile(settings);
      },
      showErrorBox: (_: string, error: string) => assert.fail(error),
      async showMessageBox() {
        calls.push('confirm-close');
        return { response: closeResponse };
      },
    },
  };
  const mocks: Record<string, unknown> = {
    electron,
    './errors.cjs': require('../.build/src/errors.cjs'),
    './firmware.cjs': { FirmwareService },
    './binary.cjs': { readBinary },
    './serial.cjs': { SerialService: serialDriver ?? SerialService },
    './project.cjs': {
      checkProject: async (source: string) => source,
      bundledProject: async () => '/unused',
    },
    './update-release.cjs': {
      createElectronFetch: () => undefined,
      findUpdate: async () => {
        calls.push('check-update');
        return updates?.offer;
      },
      downloadUpdate: async (update: typeof offer, settings: DownloadOptions) => {
        calls.push('download-update');
        assert.ok(updates?.download);
        return updates.download(update, settings);
      },
    },
    './update-install.cjs': {
      prepareUpdateInstall: async () => {
        calls.push('prepare-update');
        return {
          launch: async () => {
            calls.push('launch-updater');
          },
          cleanup: async () => {
            calls.push('cleanup-updater');
          },
        };
      },
    },
    'node:fs/promises': userData
      ? { ...fs, rename }
      : {
          readFile: async () => {
            throw new Error('No preferences');
          },
          mkdtemp: async () => '/unused/fcplcn-update-fixture',
          rm: async () => {
            calls.push('cleanup-download');
          },
        },
  };
  const filename = path.resolve(__dirname, '../.build/src/main.cjs');
  vm.runInNewContext(
    readFileSync(filename, 'utf8'),
    {
      exports: {},
      require: (name: string) => mocks[name] || require(name),
      __dirname: path.dirname(filename),
      process: { ...process, platform, env: { ...process.env } },
      Buffer,
      AbortController,
    },
    { filename },
  );
  const window = await windowReady;
  const event = { sender: window.webContents, senderFrame: window.webContents.mainFrame };
  return {
    calls,
    flashed,
    events,
    app: electron.app,
    window,
    quit,
    menu: applicationMenu as MenuItems,
    settings: window.settings,
    invoke<K extends keyof Replies>(name: K, ...args: unknown[]): Promise<Replies[K]> {
      const handler = handlers.get(`flasher:${name}`);
      assert.ok(handler);
      return handler(event, ...args) as Promise<Replies[K]>;
    },
    delayClose() {
      closeGate = {
        started: Promise.withResolvers<void>(),
        release: Promise.withResolvers<void>(),
      };
      return closeGate;
    },
    delayRetry() {
      retryGate = {
        started: Promise.withResolvers<void>(),
        release: Promise.withResolvers<Result>(),
      };
      return retryGate;
    },
    delayClean() {
      cleanGate = {
        started: Promise.withResolvers<void>(),
        release: Promise.withResolvers<Result>(),
      };
      return cleanGate;
    },
  };
}

test('switches projects only after valid metadata and atomic preference replacement', async (t) => {
  const userData = await fs.mkdtemp(path.join(tmpdir(), 'fcplcn-flasher-project-'));
  t.after(() => fs.rm(userData, { recursive: true, force: true }));
  const old = path.join(userData, 'old');
  const next = path.join(userData, 'next');
  const product = JSON.stringify({
    name: 'FCPLCn',
    fullName: 'Future City PLC Next',
    id: 'fcplcn',
  });
  const preference = path.join(userData, 'source.json');
  const metadata = path.join(next, 'config/product.json');
  for (const root of [old, next]) await fs.mkdir(path.join(root, 'config'), { recursive: true });
  await fs.writeFile(path.join(old, 'config/product.json'), product);
  await fs.writeFile(preference, JSON.stringify({ source: old }));
  let canSave = false;
  const { invoke } = await fixture(undefined, null, {
    userData,
    chooseFile: () => ({ canceled: false, filePaths: [next] }),
    async rename(from, to) {
      if (!canSave) throw new Error('ENOSPC');
      return fs.rename(from, to);
    },
  });
  /** @brief Check both the running service and the next startup selection. */
  async function checkActive(source: string) {
    assert.equal((await invoke('info')).source, source);
    assert.equal(JSON.parse(await fs.readFile(preference, 'utf8')).source, source);
    assert.deepEqual((await fs.readdir(userData)).sort(), ['next', 'old', 'source.json']);
  }
  await checkActive(old);
  await fs.writeFile(metadata, '{');
  await assert.rejects(invoke('source'), { name: 'SyntaxError' });
  await checkActive(old);
  await fs.writeFile(metadata, '{}');
  await assert.rejects(invoke('source'), /product.json/);
  await checkActive(old);
  await fs.writeFile(metadata, product);
  await assert.rejects(invoke('source'), /ENOSPC/);
  await checkActive(old);
  canSave = true;
  assert.equal((await invoke('source'))?.source, next);
  await checkActive(next);
  const stale = await invoke('run', 'flash', { ...options, source: old });
  assert.match(stale.error!, /Проект изменился/);
});

test('duplicate USB paths prevent a write even when the first identity matches', async () => {
  const { invoke, calls } = await fixture(undefined, null, {
    listPorts: () => [port, { ...port, serialNumber: 'other' }],
  });
  const result = await invoke('run', 'flash', options);
  assert.equal(result.portInvalid, true);
  assert.deepEqual(calls, []);
});

test('a replaced USB device blocks source and binary flashes before monitor release', async () => {
  let device: PortInfo = { ...port, vendorId: '303a', productId: '1001' };
  const { invoke, calls } = await fixture(undefined, null, {
    listPorts: () => [device],
    chooseFile: () => ({ canceled: false, filePaths: ['/firmware.bin'] }),
    readBinary: async () => ({ sha256: 'a'.repeat(64) }),
  });
  const [{ identity }] = await invoke('ports');
  const selection = await invoke('binary');
  for (const change of [
    { serialNumber: 'other' },
    { serialNumber: undefined },
    { productId: '1002' },
  ]) {
    device = { ...JSON.parse(identity), ...change };
    for (const settings of [options, { ...usb, binaryId: selection!.sha256 }]) {
      const result = await invoke('run', 'flash', { ...settings, portIdentity: identity });
      assert.match(result.error!, /Выберите плату заново/);
      assert.equal(result.portInvalid, true);
    }
  }
  assert.deepEqual(calls, []);
});

test('opening the monitor requires the unique USB identity selected before the click', async () => {
  let devices: PortInfo[] = [port];
  const { invoke } = await fixture(undefined, null, { listPorts: () => devices });
  const [{ path, identity }] = await invoke('ports');
  devices = [{ ...port, serialNumber: 'another-plc' }];
  await assert.rejects(invoke('serial-open', path, 115200, identity), /Выберите плату заново/);
  devices = [port, ...devices];
  await assert.rejects(invoke('serial-open', path, 115200, identity), /Выберите плату заново/);
  devices = [port];
  await assert.rejects(invoke('serial-open', path, 115200), /Выберите плату заново/);
  await invoke('serial-open', path, 115200, identity);
});

test('a USB identity change during monitor release blocks the writer', async () => {
  let device = port;
  const { invoke, calls, delayClose } = await fixture(undefined, null, {
    listPorts: () => [device],
  });
  const gate = delayClose();
  const running = invoke('run', 'flash', options);
  await gate.started.promise;
  device = { ...port, serialNumber: 'different-device' };
  gate.release.resolve();
  assert.match((await running).error!, /Выберите плату заново/);
  assert.deepEqual(calls, ['close-start', 'close-complete']);
});

test('binary selection exposes metadata only and reopens the selected file before releasing the monitor', async () => {
  const file = '/private/FCPLCn-full.bin';
  const metadata = {
    name: 'FCPLCn-full.bin',
    kind: 'full',
    version: '1.0.0',
    size: 1024,
    sha256: 'a'.repeat(64),
  };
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
  await invoke('serial-open', port.path, options.monitorBaud, usb.portIdentity);
  const selection = await invoke('binary');
  assert.ok(selection);
  assert.deepEqual({ ...selection }, metadata);
  cancelled = true;
  assert.equal(await invoke('binary'), null);
  const result = await invoke('run', 'flash', {
    ...usb,
    binaryId: selection.sha256,
    file: '/other.bin',
  });
  assert.equal(result.ok, true);
  assert.deepEqual(calls, ['read', 'read', 'close-start', 'close-complete', 'flash', 'reconnect']);
  assert.deepEqual({ ...flashed[0] }, { ...usb, binary: writes });
  assert.equal((await invoke('run', 'flash', options)).ok, true);
  assert.equal(flashed[1].profile, options.profile);
  assert.equal(flashed[1].binary, undefined);
  const progress = events.filter((event) => event.channel === 'flasher:progress');
  assert.deepEqual(
    progress.map(({ value }) => value.percent),
    [0, 58],
  );
  assert.ok(
    events.indexOf(progress[1]) < events.findIndex(({ channel }) => channel === 'flasher:flashed'),
  );
});

for (const heldScan of [1, 2]) {
  test(`cancel and quit interrupts USB verification ${heldScan} before flashing`, async () => {
    const {
      SerialService,
    }: typeof import('../src/serial.cjs') = require('../.build/src/serial.cjs');
    const { SerialPortMock }: typeof import('serialport') = require('serialport');
    const searching = Promise.withResolvers<void>();
    const devices = Promise.withResolvers<PortInfo[]>();
    let scans = 0;
    const Driver: typeof SerialService.prototype.PortClass = SerialPortMock;
    class Port extends Driver {
      static async list() {
        if (++scans !== heldScan) return [port];
        searching.resolve();
        return devices.promise;
      }
    }
    class Serial extends SerialService {
      constructor() {
        super({ PortClass: Port });
      }
    }
    const { invoke, window, flashed, quit } = await fixture(undefined, null, {
      serialDriver: Serial,
      closeResponse: 1,
    });
    const result = invoke('run', 'flash', options);
    await searching.promise;
    window.close();
    try {
      await Promise.race([quit, new Promise((resolve) => setTimeout(resolve, 300))]);
      assert.ok(window.isDestroyed());
      assert.equal((await result).code, 130);
    } finally {
      devices.resolve([port]);
      await result;
    }
    assert.equal(flashed.length, 0);
  });
}

test('closing after a successful flash interrupts a stalled USB search and preserves success', async () => {
  const { SerialService }: typeof import('../src/serial.cjs') = require('../.build/src/serial.cjs');
  const { SerialPortMock }: typeof import('serialport') = require('serialport');
  const searching = Promise.withResolvers<void>();
  const devices = Promise.withResolvers<PortInfo[]>();
  let scans = 0;
  class Serial extends SerialService {
    constructor() {
      super({ PortClass: SerialPortMock });
    }
    async list() {
      if (++scans <= 2) return [port];
      searching.resolve();
      return devices.promise;
    }
  }
  const { invoke, window, events, quit } = await fixture(undefined, null, {
    serialDriver: Serial,
    closeResponse: 1,
  });
  const result = invoke('run', 'flash', options);
  await searching.promise;
  window.close();
  try {
    await Promise.race([quit, new Promise((resolve) => setTimeout(resolve, 300))]);
    assert.ok(window.isDestroyed());
    const flashed = await result;
    assert.equal(flashed.ok, true);
    assert.ok(flashed.monitorError);
    assert.equal(events.filter((e) => e.channel === 'flasher:flashed').length, 1);
  } finally {
    devices.resolve([]);
  }
});

test('unselected, injected, changed or invalid binary files never release the USB port', async () => {
  const binaryId = 'a'.repeat(64);
  const settings = { port: port.path, baud: options.baud, binaryId };
  let sha256: string | null = binaryId;
  const { calls, invoke } = await fixture(undefined, null, {
    chooseFile: () => ({ canceled: false, filePaths: ['/firmware.bin'] }),
    async readBinary() {
      if (!sha256) throw new Error('Файл повреждён');
      return { sha256 };
    },
  });
  await invoke('serial-open', port.path, options.monitorBaud, usb.portIdentity);
  assert.match((await invoke('run', 'flash', settings)).error!, /выберите/i);
  await assert.rejects(invoke('run', 'flash', { ...options, binary: {} }), /источник/);
  await assert.rejects(invoke('run', 'flash', { ...options, binaryId }), /источник/);
  await assert.rejects(invoke('run', 'build', settings), /источник/);
  await invoke('binary');
  sha256 = 'b'.repeat(64);
  const changed = await invoke('run', 'flash', settings);
  assert.match(changed.error!, /изменился/);
  assert.equal(changed.binaryInvalid, true);
  assert.match((await invoke('run', 'flash', settings)).error!, /выберите/i);
  await invoke('binary');
  sha256 = null;
  await assert.rejects(invoke('binary'), /повреждён/);
  assert.match((await invoke('run', 'flash', settings)).error!, /выберите/i);
  assert.deepEqual(calls, []);
});

test('repeat flashing closes the monitor before writing and reconnects only after success', async () => {
  const { calls, invoke, delayClose } = await fixture();
  await invoke('serial-open', port.path, options.monitorBaud, usb.portIdentity);
  for (let attempt = 0; attempt < 2; attempt++) {
    const gate = delayClose();
    const running = invoke('run', 'flash', options);
    await gate.started.promise;
    assert.equal(calls.at(-1), 'close-start');
    assert.throws(() => invoke('serial-send', 'command', 'lf'), /во время записи/);
    await assert.rejects(
      invoke('serial-open', port.path, 115200, usb.portIdentity),
      /текущей операции/,
    );
    gate.release.resolve();
    assert.equal((await running).ok, true);
    assert.deepEqual(calls.splice(0), ['close-start', 'close-complete', 'flash', 'reconnect']);
  }
});

test('a monitor close failure prevents starting esptool', async () => {
  const { calls, invoke, delayClose } = await fixture();
  await invoke('serial-open', port.path, options.monitorBaud, usb.portIdentity);
  const gate = delayClose();
  const running = invoke('run', 'flash', options);
  await gate.started.promise;
  gate.release.reject(new Error('USB busy'));
  const result = await running;
  assert.equal(result.ok, false);
  assert.match(result.error!, /Не удалось освободить USB-порт: USB busy/);
  assert.deepEqual(calls, ['close-start']);
});

test('a lower-baud retry leaves the monitor closed and emits its journal entry before the successful handoff', async () => {
  const { calls, events, invoke, delayRetry } = await fixture();
  const settings = { ...options, monitorBaud: 230400 };
  await invoke('serial-open', port.path, settings.monitorBaud, usb.portIdentity);
  const gate = delayRetry();
  const running = invoke('run', 'flash', settings);
  await gate.started.promise;

  assert.deepEqual(calls, ['close-start', 'close-complete', 'flash', 'retry']);
  assert.ok(
    events.some(
      ({ channel, value }) => channel === 'flasher:output' && value.includes(retryMessage),
    ),
  );
  assert.ok(!events.some(({ channel }) => channel === 'flasher:flashed'));
  assert.throws(() => invoke('serial-send', 'command', 'lf'), /во время записи/);
  assert.throws(() => invoke('serial-close'), /текущую операцию/);
  await assert.rejects(
    invoke('serial-open', port.path, 115200, usb.portIdentity),
    /текущей операции/,
  );

  gate.release.resolve({ ok: true, code: 0 });
  assert.equal((await running).ok, true);
  assert.deepEqual(calls, ['close-start', 'close-complete', 'flash', 'retry', 'reconnect']);
  const handoffs = events.filter((event) => event.channel === 'flasher:flashed');
  assert.equal(handoffs.length, 1);
  assert.equal(handoffs[0].value.monitorBaud, settings.monitorBaud);
  assert.equal(settings.baud, 460800);
});

for (const cancelled of [false, true]) {
  test(`a ${cancelled ? 'cancelled' : 'failed'} lower-baud retry never starts the monitor`, async () => {
    const { calls, events, invoke, delayRetry } = await fixture();
    await invoke('serial-open', port.path, options.monitorBaud, usb.portIdentity);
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
    await invoke('serial-open', port.path, options.monitorBaud, usb.portIdentity);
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
  for (const platform of ['darwin', 'linux'] as const) {
    const { menu, settings } = await fixture(platform);
    assert.ok(menu);
    assert.deepEqual(
      Array.from(menu, ({ role }) => role),
      platform === 'darwin' ? ['appMenu', 'editMenu', 'windowMenu'] : ['editMenu', 'windowMenu'],
    );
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
    workArea,
    outerSize: { width: 700, height: 621 },
  });
  assert.equal(settings.minWidth, workArea.width);
  assert.equal(settings.minHeight, workArea.height);
  window.emit('ready-to-show');
  assert.deepEqual(window.shownBounds, workArea);
});

test('the macOS close button quits after serial release, including a concurrent Cmd+Q', async () => {
  const { calls, window, invoke, delayClose, app, quit } = await fixture('darwin');
  await invoke('serial-open', port.path, 115200, usb.portIdentity);
  const gate = delayClose();
  window.close();
  await gate.started.promise;
  assert.deepEqual(calls, ['close-start']);
  let blocked = false;
  app.emit('will-quit', {
    preventDefault() {
      blocked = true;
    },
  });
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
  const { calls, window, invoke, delayRetry, quit } = await fixture('darwin', null, {
    closeResponse: 1,
  });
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
  assert.deepEqual(
    events
      .filter((event) => event.channel === 'flasher:operation')
      .map(({ value }) => `${value.action}:${value.running}`),
    ['clean:true', 'clean:false'],
  );
  await invoke('serial-open', port.path, options.monitorBaud, usb.portIdentity);
});

const offer = {
  version: '0.2.4',
  asset: { size: 1024 },
  releaseUrl: 'https://github.com/LittleBuster/fcplcn-soft/releases/tag/flasher-v0.2.4',
};

test('close during an update waits for the partial download to be cleaned up', async () => {
  const started = Promise.withResolvers<void>();
  const { calls, window, invoke, quit } = await fixture('darwin', {
    offer,
    download: async (_, { signal }) => {
      started.resolve();
      await new Promise((_, reject) =>
        signal.addEventListener('abort', () => reject(signal.reason), { once: true }),
      );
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
  const started = Promise.withResolvers<void>();
  const { calls, invoke } = await fixture(process.platform, {
    offer,
    download: async (_, { signal }) => {
      started.resolve();
      await new Promise((_, reject) =>
        signal.addEventListener('abort', () => reject(signal.reason), { once: true }),
      );
    },
  });
  await invoke('update-check');
  const running = invoke('update-start');
  await started.promise;
  await assert.rejects(invoke('run', 'build', options), /обновления приложения/);
  await assert.rejects(
    invoke('serial-open', port.path, 115200, usb.portIdentity),
    /обновления приложения/,
  );
  assert.throws(() => invoke('serial-send', 'command', 'lf'), /обновления приложения/);
  await invoke('update-cancel');
  assert.equal((await running).cancelled, true);
  assert.deepEqual(calls, ['check-update', 'download-update', 'cleanup-download']);
  await invoke('serial-open', port.path, 115200, usb.portIdentity);
});

test('successful update closes the monitor before handing off to the detached installer', async () => {
  const { calls, invoke } = await fixture(process.platform, {
    offer,
    download: async () => '/unused/update',
  });
  await invoke('serial-open', port.path, 115200, usb.portIdentity);
  await invoke('update-check');
  assert.equal((await invoke('update-start')).ok, true);
  assert.deepEqual(calls, [
    'check-update',
    'download-update',
    'prepare-update',
    'close-start',
    'close-complete',
    'launch-updater',
    'quit',
  ]);
});
