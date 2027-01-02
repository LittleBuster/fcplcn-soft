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
const fs: typeof import('node:fs') = require('node:fs');
const { tmpdir }: typeof import('node:os') = require('node:os');
const path: typeof import('node:path') = require('node:path');
const {
  setTimeout: delay,
}: typeof import('node:timers/promises') = require('node:timers/promises');
const test: typeof import('node:test') = require('node:test');
const { runInNewContext }: typeof import('node:vm') = require('node:vm');
const { SerialService }: typeof import('../src/serial.cjs') = require('../.build/src/serial.cjs');

/** @brief Simulate exclusive USB handles and record the service data and state changes. */
function fixture(ports: PortInfo[] = [], timeoutMs?: number, inputFile?: string) {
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
    inputFile,
    timeoutMs,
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

test('a failed drain blocks a later Enter until Ctrl+C has itself drained', async () => {
  const { service, handles, written } = fixture();
  await service.open('/dev/ttyUSB0', 115200);
  const [port] = handles;
  await service.send('address ');
  const drain = port.drain;
  port.drain = (done) => done(new Error('drain failed'));
  const sends = [service.send('1'), service.send('2')];
  await Promise.all(sends.map((pending) => assert.rejects(pending, /drain failed/)));
  assert.equal(service.connected, true);
  await assert.rejects(service.send('\r'), /Ctrl\+C/);
  await assert.rejects(service.send('\x03', 'cr'), /Ctrl\+C/);
  await assert.rejects(service.send('\x03'), /drain failed/);
  await assert.rejects(service.send('show'), /Ctrl\+C/);
  port.drain = drain;
  await service.send('\x03');
  await service.send('show', 'cr');
  assert.equal(Buffer.concat(written).toString(), 'address 1\x03\x03show\r');
  await service.close();
});

test('a later write failure on the same handle requires a new cancellation', async () => {
  const { service, handles } = fixture();
  await service.open('/dev/ttyUSB0', 115200);
  const [port] = handles;
  const drain = port.drain;
  for (let attempt = 0; attempt < 2; attempt++) {
    port.drain = (done) => done(new Error('drain failed'));
    await assert.rejects(service.send('REBOOT'), /drain failed/);
    port.drain = drain;
    await assert.rejects(service.send('\r'), /Ctrl\+C/);
    await service.send('\x03');
  }
  await service.close();
});

test('a driver failure between drained keys cannot submit the unfinished line on reopen', async () => {
  for (const event of ['error', 'close']) {
    const { service, handles, written } = fixture();
    const path = '/dev/ttyACM0';
    await service.open(path, 115200);
    await service.send('storage nvs');
    // A read failure can close the OS handle without resetting the PLC's USB console.
    if (event === 'close') handles[0].isOpen = false;
    handles[0].emit(event, new Error('read failed'));
    await service.open(path, 115200);
    await assert.rejects(service.send('', 'cr'), /Ctrl\+C/);
    await service.send('\x03');
    await service.send('show', 'cr');
    assert.equal(Buffer.concat(written).toString(), 'storage nvs\x03show\r');
    await service.close();
  }
});

test('a fresh Flasher cannot submit a previous process’s unfinished confirmation', async (t) => {
  const directory = fs.mkdtempSync(path.join(tmpdir(), 'fcplcn-serial-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const file = path.join(directory, 'pending.json');
  const board = { path: '/dev/ttyACM0', serialNumber: 'PLC-A' };
  const moved = { ...board, path: '/dev/ttyACM1' };
  const other = { ...board, serialNumber: 'PLC-B' };
  const first = fixture([], undefined, file);
  await first.service.open(board.path, 115200, async () => board);
  await first.service.send('REBOOT');
  await first.service.close();
  const next = fixture([other, moved], undefined, file);
  await next.service.open(other.path, 115200, async () => other);
  await next.service.send('show\r');
  await next.service.reconnect(board, 115200);
  await assert.rejects(next.service.send('\r'), /Ctrl\+C/);
  assert.equal(Buffer.concat(next.written).toString(), 'show\r');
  assert.doesNotMatch(readFileSync(file, 'utf8'), /REBOOT|show/);
  next.handles[1].drain = (done) => done(new Error('drain failed'));
  await assert.rejects(next.service.send('\x03'), /drain failed/);
  await next.service.close();
  const retry = fixture([], undefined, file);
  await retry.service.open(board.path, 115200, async () => board);
  await assert.rejects(retry.service.send('\r'), /Ctrl\+C/);
  await retry.service.send('\x03');
  await retry.service.close();
  const clean = fixture([], undefined, file);
  await clean.service.open(board.path, 115200, async () => board);
  await clean.service.send('\r');
  await clean.service.close();
});

test('a process crash during a paste leaves a marker before the first byte is written', async (t) => {
  const directory = fs.mkdtempSync(path.join(tmpdir(), 'fcplcn-serial-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const file = path.join(directory, 'pending.json');
  const first = fixture([], undefined, file);
  await first.service.open('/dev/cu.usbmodem1', 115200);
  first.handles[0].holdWrite = true;
  const interrupted = first.service.send('show\rsecret\r');
  assert.equal(first.written.length, 1);
  assert.doesNotMatch(readFileSync(file, 'utf8'), /show|secret/);
  // Start with just the persisted file, without any native close or drain callback.
  const next = fixture([], undefined, file);
  await next.service.open('/dev/tty.usbmodem1', 115200);
  await assert.rejects(next.service.send('\r'), /Ctrl\+C/);
  assert.equal(next.written.length, 0);
  const cancelled = assert.rejects(interrupted, /отключён/);
  await first.service.close();
  await cancelled;
  await next.service.send('\x03');
  await next.service.close();
});

test('input fails closed on unreadable state or a failed marker write and recovers on retry', async (t) => {
  const directory = fs.mkdtempSync(path.join(tmpdir(), 'fcplcn-serial-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const file = path.join(directory, 'pending.json');
  const { service, written } = fixture([], undefined, file);
  await service.open('COM2', 115200);
  fs.writeFileSync(file, '[');
  await assert.rejects(service.send('\r'), /проверить/);
  fs.writeFileSync(file, '[]');
  fs.mkdirSync(file + '.tmp');
  await assert.rejects(service.send('text'), /сохранить/);
  assert.equal(written.length, 0);
  fs.rmdirSync(file + '.tmp');
  await service.send('t');
  fs.mkdirSync(file + '.tmp');
  await service.send('ext'); // No disk write between line boundaries.
  await assert.rejects(service.send('\x03'), /сохранить/);
  await assert.rejects(service.send('\r'), /Ctrl\+C/);
  assert.equal(Buffer.concat(written).toString(), 'text\x03');
  await service.close();
  fs.rmdirSync(file + '.tmp');
  const next = fixture([], undefined, file);
  await next.service.open('COM2', 115200);
  await assert.rejects(next.service.send('\r'), /Ctrl\+C/);
  await next.service.send('\x03');
  await next.service.send('show\r');
  await next.service.close();
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), []);
});

test('native null metadata keeps the path marker readable on the next launch', async (t) => {
  const directory = fs.mkdtempSync(path.join(tmpdir(), 'fcplcn-serial-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const file = path.join(directory, 'pending.json');
  const device = JSON.parse('{"path":"COM3","serialNumber":null,"locationId":null,"productId":0}');
  const first = fixture([device], undefined, file);
  await first.service.open(device.path, 115200, async () => (await first.service.list())[0]);
  await first.service.send('abc');
  await first.service.close();
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), [{ path: 'COM3' }]);
  const next = fixture([], undefined, file);
  await next.service.open(device.path, 115200);
  await assert.rejects(next.service.send('\r'), /Ctrl\+C/);
  await next.service.send('\x03');
  await next.service.close();
});

test('manual reopen protects a pasted suffix, completion and recalled history', async () => {
  const { service } = fixture();
  for (const input of ['show\r\nstorage nvs', 'st\t\b\b\b', '\x1b[A\x7f\x7f\x7f']) {
    await service.open('/dev/cu.usbmodem1', 115200);
    await service.send(input);
    await service.close();
    await service.open('/dev/tty.usbmodem1', 115200);
    await assert.rejects(service.send('\n'), /Ctrl\+C/);
    await service.send('\x03');
  }
  await service.close();
});

test('reopening after a completed, cancelled or fully erased line allows normal input', async () => {
  const { service } = fixture();
  const path = '/dev/ttyACM0';
  await service.open(path, 115200);
  for (const input of ['st\t\r', '\x1b[A\n', 'show\r\n', 'abc\x03', 'abc\x04', 'Я🙂\x7f\b']) {
    await service.send(input);
    await service.open(path, 115200);
    await service.send('', 'cr');
  }
  await service.close();
});

test('opening a monitor alias cannot submit a partial line after a failed drain', async () => {
  const { service, handles, written } = fixture();
  await service.open('/dev/cu.usbmodem1', 115200);
  handles[0].drain = (done) => done(new Error('drain failed'));
  await assert.rejects(service.send('storage sd '), /drain failed/);
  await service.close();
  await service.open('/dev/tty.usbmodem1', 115200);
  await assert.rejects(service.send('', 'cr'), /Ctrl\+C/);
  handles[1].drain = (done) => done(new Error('cancel failed'));
  await assert.rejects(service.send('\x03'), /cancel failed/);
  await service.open('/dev/cu.usbmodem1', 115200);
  await assert.rejects(service.send('show'), /Ctrl\+C/);
  await service.send('\x03');
  await service.open('/dev/tty.usbmodem1', 115200);
  await service.send('show', 'cr');
  assert.equal(Buffer.concat(written).toString(), 'storage sd \x03\x03show\r');
  await service.close();
});

test('cancelling on a second USB port with the same serial cannot submit the first PLC’s line', async (t) => {
  const directory = fs.mkdtempSync(path.join(tmpdir(), 'fcplcn-serial-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const file = path.join(directory, 'pending.json');
  const a = { path: '/dev/ttyUSB0', locationId: '1-1', vendorId: '10c4', serialNumber: 'same' };
  const b = { ...a, path: '/dev/ttyUSB1', locationId: '1-2' };
  const { service, written } = fixture([a, b], undefined, file);
  await service.open(a.path, 115200, async () => a);
  await service.send('REBOOT');
  await service.close();
  await service.open(b.path, 115200, async () => b);
  await service.send('\x03');
  await service.send('show\r');
  await service.open(a.path, 115200, async () => a);
  await assert.rejects(service.send('\r'), /Ctrl\+C/);
  assert.equal(Buffer.concat(written).toString(), 'REBOOT\x03show\r');
  await service.close();
  const next = fixture([a, b], undefined, file);
  await next.service.open(a.path, 115200, async () => a);
  await assert.rejects(next.service.send('\r'), /Ctrl\+C/);
  await next.service.send('\x03');
  await next.service.send('show\r');
  assert.equal(Buffer.concat(next.written).toString(), '\x03show\r');
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), []);
  await next.service.close();
});

test('duplicate serials without USB locations keep the other port’s marker', async () => {
  const a = { path: '/dev/ttyUSB0', serialNumber: 'same' };
  const b = { ...a, path: '/dev/ttyUSB1' };
  const { service, written } = fixture([a, b]);
  await service.open(a.path, 115200, async () => a);
  await service.send('REBOOT');
  await service.open(b.path, 115200, async () => b);
  await service.send('\x03');
  await service.send('show\r');
  await service.open(a.path, 115200, async () => a);
  await assert.rejects(service.send('\r'), /Ctrl\+C/);
  assert.equal(Buffer.concat(written).toString(), 'REBOOT\x03show\r');
  await service.close();
});

test('a partial port list cannot assign another console’s unfinished line to the only visible serial', async (t) => {
  const directory = fs.mkdtempSync(path.join(tmpdir(), 'fcplcn-serial-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const file = path.join(directory, 'pending.json');
  const a = { path: '/dev/ttyUSB0', serialNumber: 'same' };
  const b = { ...a, path: '/dev/ttyUSB1' };
  const { service, Port, written } = fixture([a, b], undefined, file);
  await service.open(a.path, 115200, async () => a);
  await service.send('REBOOT');
  await service.open(b.path, 115200, async () => b);
  Port.ports = [b];
  await service.send('\x03');
  await service.send('show\r');
  Port.ports = [a, b];
  await service.open(a.path, 115200, async () => a);
  await assert.rejects(service.send('\r'), /Ctrl\+C/);
  assert.equal(Buffer.concat(written).toString(), 'REBOOT\x03show\r');
  await service.close();
  const next = fixture([a, b], undefined, file);
  await next.service.open(a.path, 115200, async () => a);
  await assert.rejects(next.service.send('\r'), /Ctrl\+C/);
  await next.service.send('\x03');
  await next.service.send('show\r');
  await next.service.close();
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), []);
});

test('a renumbered console can cancel at the original location after a USB mode change', async () => {
  const a = { path: '/dev/ttyUSB0', locationId: '1-1', serialNumber: 'same', productId: '1001' };
  const b = { ...a, path: '/dev/ttyUSB1', locationId: '1-2' };
  const moved = { ...a, path: '/dev/ttyUSB2', productId: '1002' };
  const { service, Port } = fixture([a, b]);
  await service.open(a.path, 115200, async () => a);
  await service.send('REBOOT');
  Port.ports = [b, moved];
  await service.open(moved.path, 115200, async () => moved);
  await assert.rejects(service.send('\r'), /Ctrl\+C/);
  await service.send('\x03');
  await service.open(a.path, 115200, async () => a);
  await service.send('show\r');
  await service.close();
});

test('a failed line follows the verified board without blocking another board on its path', async () => {
  const previous = { path: '/dev/ttyACM0', serialNumber: 'PLC-A', locationId: '1-1' };
  const replacement = { ...previous, serialNumber: 'PLC-B' };
  const moved = { ...previous, path: '/dev/ttyACM1' };
  const { service, handles, written } = fixture([replacement, moved]);
  await service.open(previous.path, 115200, async () => previous);
  handles[0].drain = (done) => done(new Error('drain failed'));
  await assert.rejects(service.send('address 1'), /drain failed/);
  await service.open(replacement.path, 115200, async () => replacement);
  await service.send('show', 'cr');
  await service.reconnect(previous, 115200);
  await assert.rejects(service.send('\r'), /Ctrl\+C/);
  await service.send('\x03');
  await service.open(previous.path, 115200, async () => previous);
  await service.send('show', 'cr');
  assert.equal(Buffer.concat(written).toString(), 'address 1show\r\x03show\r');
  await service.close();
});

test('closing during a write drops queued keys and blocks fresh input on reconnect', async () => {
  const previous = { path: '/dev/ttyUSB0', serialNumber: 'PLC-A' };
  const { service, handles, written } = fixture([previous]);
  const first = await service.open(previous.path, 115200);
  handles[0].holdWrite = true;
  const sends = ['a', 'b', '\r'].map((key) => service.send(key, 'none'));
  const cancelled = Promise.all(sends.map((send) => assert.rejects(send, /отключён/)));
  const next = await service.reconnect(previous, 115200);
  await cancelled;
  assert.notEqual(first.sessionId, next.sessionId);
  await assert.rejects(service.send('\r', 'none', next.sessionId), /Ctrl\+C/);
  await service.send('\x03', 'none', next.sessionId);
  await service.send('c', 'none', next.sessionId);
  assert.deepEqual(written, [Buffer.from('a'), Buffer.from('\x03'), Buffer.from('c')]);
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

test('closing cancels a stalled manual check without opening a device on a late answer', async () => {
  const { service, handles } = fixture();
  const started = Promise.withResolvers<void>();
  const check = Promise.withResolvers<PortInfo>();
  const opening = service.open('/dev/ttyUSB0', 115200, () => {
    started.resolve();
    return check.promise;
  });
  const aborted = assert.rejects(opening, { name: 'AbortError' });
  await started.promise;
  const closing = service.close();
  try {
    assert.ok(await Promise.race([closing, delay(300)]));
  } finally {
    check.resolve({ path: '/dev/ttyUSB0' });
    await Promise.all([closing, aborted]);
  }
  assert.equal(handles.length, 0);
  await service.open('/dev/ttyUSB0', 115200);
  await service.close();
});

test('a stalled manual USB scan times out and can be retried', async () => {
  const { service, Port } = fixture([], 30);
  const check = Promise.withResolvers<PortInfo[]>();
  Port.list = () => check.promise;
  try {
    await assert.rejects(Promise.race([service.list(), delay(300)]), /USB/);
  } finally {
    check.resolve([]);
  }
  assert.deepEqual(await service.list(), []);
});

test('manual open and close deadlines preserve ownership until the native callbacks finish', async () => {
  const { service, Port, states } = fixture([], 30);
  const gate = Promise.withResolvers<void>();
  const open = Port.prototype.open;
  Port.prototype.open = function (callback) {
    void gate.promise.then(() => open.call(this, callback));
  };
  try {
    await assert.rejects(Promise.race([service.open('/dev/ttyUSB0', 115200), delay(300)]), /USB/);
    assert.equal(service.state.connecting, false);
    await assert.rejects(Promise.race([service.close(), delay(300)]), /USB/);
  } finally {
    gate.resolve();
  }
  await service.operations;
  assert.equal(Port.locked.size, 0);
  assert.ok(states.every((state) => !state.connected));
  await service.open('/dev/ttyUSB0', 115200);
  const close = Port.prototype.close;
  const release = Promise.withResolvers<void>();
  Port.prototype.close = function (callback) {
    void release.promise.then(() => close.call(this, callback));
  };
  try {
    await assert.rejects(Promise.race([service.close(), delay(300)]), /USB/);
    assert.equal(Port.locked.size, 1);
    assert.equal(service.connected, false);
  } finally {
    release.resolve();
  }
  await service.operations;
  assert.equal(Port.locked.size, 0);
  await service.open('/dev/ttyUSB0', 115200);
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

test('reconnect follows the original USB location when duplicate serials swap paths', async () => {
  const a = { path: '/dev/ttyUSB0', serialNumber: 'same', vendorId: '10c4', locationId: '1-1' };
  const b = { ...a, locationId: '1-2' };
  const moved = { ...a, path: '/dev/ttyUSB1' };
  const { service, handles, Port } = fixture([b, moved]);
  const state = await service.reconnect(a, 115200, { timeoutMs: 200 });
  assert.equal(state.port, moved.path);
  assert.equal(handles[0].options.path, moved.path);
  await service.close();
  for (const other of [b, { ...b, locationId: undefined }]) {
    Port.ports = [other];
    await assert.rejects(service.reconnect(a, 115200, { timeoutMs: 20 }), /Не удалось/);
  }
  assert.equal(handles.length, 1);
});

test('a known duplicate serial without location cannot reclaim a reused path after flashing', async () => {
  const a = { path: '/dev/ttyUSB0', serialNumber: 'same', vendorId: '10c4' };
  const b = { ...a, path: '/dev/ttyUSB1' };
  const { service, handles, Port } = fixture([a, b]);
  await service.list();
  for (const snapshot of [[a, b], [a], [b]]) {
    Port.ports = snapshot;
    await assert.rejects(service.reconnect(a, 115200, { timeoutMs: 20 }), /Не удалось/);
  }
  assert.equal(handles.length, 0);
  await service.open(b.path, 115200, async () => b);
  assert.equal(handles[0].options.path, b.path);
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

test('reconnect deadline includes discovery and ignores a late enumeration', async () => {
  const previous = { path: '/dev/ttyUSB0' };
  const { service, handles, Port } = fixture();
  const listing = Promise.withResolvers<PortInfo[]>();
  Port.list = () => listing.promise;
  try {
    await assert.rejects(
      Promise.race([service.reconnect(previous, 115200, { timeoutMs: 20 }), delay(300)]),
      /Не удалось/,
    );
    assert.equal(service.state.connecting, false);
  } finally {
    listing.resolve([previous]);
  }
  await service.close();
  assert.equal(handles.length, 0);
});

test('reconnect deadline excludes late opens from the terminal and releases their lock', async () => {
  const previous = { path: '/dev/ttyUSB0' };
  const { service, handles, states, Port } = fixture([previous]);
  const open = Port.prototype.open;
  const gate = Promise.withResolvers<void>();
  Port.prototype.open = function (callback) {
    void gate.promise.then(() => open.call(this, callback));
  };
  try {
    await assert.rejects(
      Promise.race([service.reconnect(previous, 115200, { timeoutMs: 20 }), delay(300)]),
      /Не удалось/,
    );
    assert.equal(handles.length, 1);
    assert.equal(service.state.connecting, false);
    await assert.rejects(service.close(), /Драйвер/);
  } finally {
    gate.resolve();
  }
  await service.operations;
  assert.equal(Port.locked.size, 0);
  assert.equal(
    states.some((s) => s.connected),
    false,
  );
  await service.open(previous.path, 115200);
  await service.close();
});

test('a late native open that failed to close can be released by a second close', async () => {
  const previous = { path: '/dev/ttyUSB0' };
  const { service, Port } = fixture([previous]);
  Port.openDelay = 50;
  const close = Port.prototype.close;
  Port.prototype.close = (callback) => callback(new Error('close failed'));
  await assert.rejects(service.reconnect(previous, 115200, { timeoutMs: 20 }), /Не удалось/);
  await service.operations;
  assert.equal(Port.locked.size, 1);
  Port.prototype.close = close;
  await service.close();
  assert.equal(Port.locked.size, 0);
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
