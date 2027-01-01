/**
 * @file serial.test.cts
 * @brief Tests for serial ownership, input ordering, cancellation and reconnection.
 */
'use strict';
import type { PortInfo, SerialState, FlasherApi } from '../src/contracts.cjs';
import type { PortCallback, PortOptions } from '../src/serial.cjs';
type MockOptions = Pick<PortOptions, 'path'> & Partial<PortOptions>;
type Controls = { dtr: boolean; rts: boolean };

const assert: typeof import('node:assert/strict') = require('node:assert/strict');
const { EventEmitter }: typeof import('node:events') = require('node:events');
const { readFileSync }: typeof import('node:fs') = require('node:fs');
const {
  setTimeout: delay,
}: typeof import('node:timers/promises') = require('node:timers/promises');
const test: typeof import('node:test') = require('node:test');
const { runInNewContext }: typeof import('node:vm') = require('node:vm');
const { SerialService }: typeof import('../src/serial.cjs') = require('../.build/src/serial.cjs');

/** @brief Simulate exclusive USB handles and record the service data and state changes. */
function fixture(ports: PortInfo[] = []) {
  const states: SerialState[] = [];
  const data: string[] = [];
  const handles: Port[] = [];
  const written: Buffer[] = [];

  /** @brief Model native serial open, close and drain timing without requiring a device. */
  class Port extends EventEmitter {
    options: MockOptions;
    closing: boolean;
    isOpen: boolean;
    holdWrite?: boolean;
    controlLines?: Controls;
    static ports = ports;
    static locked = new Set<string>();
    static openDelay = 0;
    static closeDelay = 0;
    /** @brief Expose the port list selected by the current test. */
    static async list() {
      return Port.ports;
    }

    /** @brief Track this handle and release its lock on the close event. */
    constructor(options: MockOptions) {
      super();
      this.options = options;
      this.isOpen = false;
      this.closing = false;
      this.on('close', () => Port.locked.delete(options.path));
      handles.push(this);
    }

    /** @brief Simulate native open latency and reject competing handles. */
    open(callback: PortCallback) {
      setTimeout(() => {
        if (Port.locked.has(this.options.path)) {
          callback(new Error('USB port is locked'));
          return;
        }
        Port.locked.add(this.options.path);
        this.isOpen = true;
        callback(null);
      }, Port.openDelay);
    }

    /** @brief Capture serial control line changes for assertions. */
    set(options: Controls, callback: PortCallback) {
      this.controlLines = options;
      callback(null);
    }

    /** @brief Defer the close event until the simulated native handle is released. */
    close(callback: PortCallback) {
      // Match SerialPortStream: isOpen becomes false before native close finishes.
      this.closing = true;
      this.isOpen = false;
      setTimeout(() => {
        this.closing = false;
        this.emit('close');
        callback?.(null);
      }, Port.closeDelay);
    }

    /** @brief Record outgoing bytes and optionally hold the write callback. */
    write(bytes: Buffer, callback: PortCallback) {
      written.push(bytes);
      if (!this.holdWrite) callback(null);
    }

    /** @brief Signal an empty transmit queue immediately. */
    drain(callback: PortCallback) {
      callback(null);
    }
  }

  const service = new SerialService({
    PortClass: Port,
    onData: (text) => data.push(text),
    onState: (state) => states.push(state),
  });
  return { service, Port, states, data, handles, written };
}

test('a queued monitor open checks the selection after releasing the prior USB handle', async () => {
  const { service, handles } = fixture();
  await service.open('/dev/ttyUSB0', 115200);
  await assert.rejects(
    service.open('/dev/ttyUSB0', 115200, async () => {
      assert.equal(handles[0].isOpen, false);
      assert.equal(handles[0].closing, false);
      throw new Error('USB changed');
    }),
    /USB changed/,
  );
  assert.equal(handles.length, 1);
  assert.equal(service.connected, false);
});

test('list prefers macOS callout names and includes generic serial devices', async () => {
  const { service } = fixture([
    { path: '/dev/tty.usbmodem2', serialNumber: 'A' },
    { path: '/dev/cu.usbmodem2', serialNumber: 'A' },
    { path: '/dev/ttyUSB10' },
    { path: '/dev/ttyUSB2' },
  ]);
  assert.deepEqual(
    (await service.list()).map(({ path }) => path),
    ['/dev/cu.usbmodem2', '/dev/ttyUSB2', '/dev/ttyUSB10'],
  );
});

test('monitoring decodes split UTF-8 bytes and sends the selected line ending', async () => {
  const { service, handles, data, written, states } = fixture();
  await service.open('/dev/cu.usbmodem1', 115200);
  const [port] = handles;
  assert.equal(service.connected, true);
  assert.equal(port.options.hupcl, false);
  assert.equal(port.options.rtscts, false);
  assert.deepEqual(port.controlLines, { dtr: false, rts: false });
  const bytes = Buffer.from('Я', 'utf8');
  port.emit('data', bytes.subarray(0, 1));
  assert.equal(data.length, 0);
  port.emit('data', bytes.subarray(1));
  assert.deepEqual(data, ['Я']);
  await service.send('ответ', 'crlf');
  assert.equal(written[0].toString(), 'ответ\r\n');
  await service.close();
  assert.equal(port.isOpen, false);
  assert.equal(states.at(-1)!.connected, false);
  await assert.rejects(service.send('x'), /не подключён/);
});

test('live input writes the first key immediately and serializes exact UTF-8 and control bytes', async () => {
  const { service, handles, written } = fixture();
  await service.open('/dev/cu.usbmodem1', 115200);
  const [port] = handles;
  const draining = Promise.withResolvers<PortCallback>();
  port.drain = (callback) => {
    if (written.length === 1) draining.resolve(callback);
    else callback(null);
  };
  const keys = [
    's',
    'h',
    'o',
    'w',
    ' ',
    '?',
    '\r',
    '\b',
    '\x7f',
    '\t',
    '\x1b[A',
    '\x1b[B',
    '\x03',
    '\x04',
    'Я',
    'ё',
    '🚀',
    'Дом 1\r\nКомната 2',
  ];
  const sends = keys.map((key) => service.send(key, 'none'));
  assert.deepEqual(written, [Buffer.from('s')]);
  const release = await draining.promise;
  assert.equal(written.length, 1, 'subsequent keys wait for the first drain');
  release(null);
  await Promise.all(sends);
  assert.deepEqual(
    written,
    keys.map((key) => Buffer.from(key, 'utf8')),
  );
  await service.close();
});

test('a failed live write drops pending characters and the trailing Enter', async () => {
  const { service, handles, written } = fixture();
  await service.open('/dev/ttyUSB0', 115200);
  const [port] = handles;
  const original = port.write;
  port.write = (bytes, callback) => {
    written.push(bytes);
    callback(new Error('write failed'));
  };
  const sends = ['r', 'e', 'boot', '\r'].map((key) => service.send(key, 'none'));
  await Promise.all(sends.map((send) => assert.rejects(send, /write failed/)));
  assert.deepEqual(written, [Buffer.from('r')]);
  port.write = original;
  await service.send('\x03');
  assert.deepEqual(written.at(-1), Buffer.from([3]));
  await service.close();
});

test('queued live keys are cancelled on close even when the same USB path reopens', async () => {
  const previous = { path: '/dev/ttyUSB0', serialNumber: 'PLC-A' };
  const { service, handles, written } = fixture([previous]);
  const first = await service.open(previous.path, 115200);
  handles[0].holdWrite = true;
  const sends = ['a', 'b', '\r'].map((key) => service.send(key, 'none'));
  const cancelled = Promise.all(sends.map((send) => assert.rejects(send, /отключён/)));
  const next = await service.reconnect(previous, 115200);
  await cancelled;
  assert.notEqual(first.sessionId, next.sessionId);
  await service.send('c', 'none', next.sessionId);
  assert.deepEqual(written, [Buffer.from('a'), Buffer.from('c')]);
  await service.close();
});

test('preload stamps keystrokes so delayed IPC cannot write to a replacement session', async () => {
  const { service, written } = fixture();
  const ipcRenderer = new EventEmitter() as import('node:events').EventEmitter & {
    invoke(channel: string, ...args: Parameters<typeof service.send>): Promise<void>;
  };
  let api!: FlasherApi;
  const contextBridge = {
    exposeInMainWorld: (_: string, value: FlasherApi) => {
      api = value;
    },
  };
  const deliver = Promise.withResolvers<void>();
  ipcRenderer.invoke = async (channel, ...args) => {
    assert.equal(channel, 'flasher:serial-send');
    await deliver.promise;
    return service.send(...args);
  };
  runInNewContext(readFileSync(require.resolve('../.build/src/preload.cjs'), 'utf8'), {
    exports: {},
    require: () => ({ contextBridge, ipcRenderer }),
  });
  service.onState = (state) => ipcRenderer.emit('flasher:serial-state', {}, state);
  await service.open('/dev/ttyUSB0', 115200);
  const old = api.serialSend('x', 'none');
  await service.open('/dev/ttyUSB0', 115200);
  deliver.resolve();
  await assert.rejects(old, /не подключён/);
  await api.serialSend('я', 'none');
  assert.deepEqual(written, [Buffer.from('я')]);
  await service.close();
});

test('a disconnect cancels an outstanding write without sending it on another port', async () => {
  const { service, handles, written, states } = fixture();
  await service.open('/dev/ttyUSB0', 115200);
  const [port] = handles;
  port.holdWrite = true;
  const sending = service.send('команда');
  port.isOpen = false;
  port.emit('close', new Error('device disconnected'));
  await assert.rejects(sending, /device disconnected/);
  assert.equal(service.connected, false);
  assert.match(states.at(-1)!.error!, /device disconnected/);
  await service.open('/dev/ttyUSB1', 115200);
  assert.equal(written.length, 1);
  await service.close();
});

test('closing for flashing waits for a pending native open and releases its handle', async () => {
  const { service, handles, Port } = fixture();
  Port.openDelay = 25;
  const opening = service.open('/dev/ttyUSB0', 115200);
  const rejected = assert.rejects(opening, { name: 'AbortError' });
  while (handles.length === 0) await delay(1);
  await service.close();
  await rejected;
  assert.equal(handles[0].isOpen, false);
  assert.equal(Port.locked.size, 0);
  assert.equal(service.connected, false);
});

test('repeated flash handoffs release the monitor lock before each exclusive open', async () => {
  const previous = { path: '/dev/ttyUSB0', serialNumber: 'PLC-A' };
  const { service, Port } = fixture([previous]);
  Port.closeDelay = 25;
  await service.open(previous.path, 115200);
  for (let attempt = 0; attempt < 2; attempt++) {
    await service.close();
    assert.equal(Port.locked.has(previous.path), false);
    const flasherPort = new Port({ path: previous.path });
    await new Promise<void>((resolve, reject) => {
      flasherPort.open((error) => (error ? reject(error) : resolve()));
    });
    await new Promise((resolve) => flasherPort.close(resolve));
    await service.reconnect(previous, 115200);
    assert.equal(service.connected, true);
  }
  await service.close();
  assert.equal(Port.locked.size, 0);
});

test('an error during automatic native close does not release the session early', async () => {
  const { service, Port, handles } = fixture();
  Port.closeDelay = 25;
  await service.open('/dev/ttyUSB0', 115200);
  const [port] = handles;
  const nativeClose = new Promise((resolve) => port.close(resolve));
  port.emit('error', new Error('device disconnected'));
  assert.equal(port.isOpen, false);
  assert.equal(Port.locked.size, 1);
  await service.close();
  assert.equal(Port.locked.size, 0);
  await nativeClose;
});

test('reconnect follows the matching USB identity and ignores a reassigned path', async () => {
  const previous = {
    path: '/dev/ttyACM0',
    serialNumber: 'PLC-A',
    vendorId: '303a',
    productId: '1001',
  };
  const { service, handles } = fixture([
    { ...previous, serialNumber: 'PLC-B' },
    { ...previous, path: '/dev/ttyACM1' },
  ]);
  const state = await service.reconnect(previous, 115200, { timeoutMs: 200 });
  assert.equal(state.port, '/dev/ttyACM1');
  assert.equal(handles[0].options.path, '/dev/ttyACM1');
  await service.close();
});

test('reconnect does not use a different pathname with ambiguous or missing identity', async () => {
  const previous = { path: '/dev/ttyUSB0', serialNumber: 'same', vendorId: '10c4' };
  const { service, handles, Port } = fixture([
    { ...previous, path: '/dev/ttyUSB1' },
    { ...previous, path: '/dev/ttyUSB2' },
  ]);
  await assert.rejects(service.reconnect(previous, 115200, { timeoutMs: 10 }), /Не удалось/);
  Port.ports = [{ path: '/dev/ttyUSB1', vendorId: previous.vendorId }];
  await assert.rejects(
    service.reconnect({ path: previous.path, vendorId: previous.vendorId }, 115200, {
      timeoutMs: 10,
    }),
    /Не удалось/,
  );
  assert.equal(handles.length, 0);
});

test('manual closing cancels reconnection before a returning USB device can be opened', async () => {
  const { service, handles, Port } = fixture();
  const reconnecting = service.reconnect('/dev/ttyACM0', 115200);
  const rejected = assert.rejects(reconnecting, { name: 'AbortError' });
  await service.close();
  Port.ports = [{ path: '/dev/ttyACM0' }];
  await rejected;
  assert.equal(handles.length, 0);
});
