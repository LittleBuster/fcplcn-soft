'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { setTimeout: delay } = require('node:timers/promises');
const test = require('node:test');
const { SerialService } = require('../src/serial.cjs');

function fixture(ports = []) {
  const states = [];
  const data = [];
  const handles = [];
  const written = [];

  class Port extends EventEmitter {
    static ports = ports;
    static locked = new Set();
    static openDelay = 0;
    static closeDelay = 0;
    static async list() {
      return Port.ports;
    }

    constructor(options) {
      super();
      this.options = options;
      this.isOpen = false;
      this.closing = false;
      this.on('close', () => Port.locked.delete(options.path));
      handles.push(this);
    }

    open(callback) {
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

    set(options, callback) {
      this.controlLines = options;
      callback(null);
    }

    close(callback) {
      // Match SerialPortStream: isOpen becomes false before native close finishes.
      this.closing = true;
      this.isOpen = false;
      setTimeout(() => {
        this.closing = false;
        this.emit('close');
        callback?.(null);
      }, Port.closeDelay);
    }

    write(bytes, callback) {
      written.push(bytes);
      if (!this.holdWrite) callback(null);
    }

    drain(callback) {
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
  assert.equal(states.at(-1).connected, false);
  await assert.rejects(service.send('x'), /не подключён/);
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
  assert.match(states.at(-1).error, /device disconnected/);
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
    await new Promise((resolve, reject) => {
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
