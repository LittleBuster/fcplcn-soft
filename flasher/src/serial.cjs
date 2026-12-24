'use strict';

const { once } = require('node:events');
const { StringDecoder } = require('node:string_decoder');
const { setTimeout: delay } = require('node:timers/promises');

const endings = Object.freeze({ none: '', lf: '\n', cr: '\r', crlf: '\r\n' });

function invoke(port, method, ...args) {
  return new Promise((resolve, reject) => {
    port[method](...args, (error) => (error ? reject(error) : resolve()));
  });
}

function checkPort(path, baud) {
  if (
    typeof path !== 'string' ||
    !/^(?:\/dev\/(?:[A-Za-z0-9._+:-]+\/)*[A-Za-z0-9._+:-]+|COM[1-9][0-9]*)$/.test(path) ||
    path.split('/').some((part) => part === '.' || part === '..')
  ) {
    throw new Error('Выберите локальный последовательный порт.');
  }
  if (!Number.isSafeInteger(baud) || baud <= 0) {
    throw new Error('Укажите корректную скорость последовательного порта.');
  }
}

// macOS exposes two device nodes for some UARTs. Prefer the non-blocking callout node.
function calloutPath(path) {
  return path.replace(/^\/dev\/tty\./, '/dev/cu.');
}

function portInfo(port) {
  const { path, manufacturer, serialNumber, vendorId, productId, locationId, pnpId } = port;
  return {
    path,
    manufacturer,
    serialNumber,
    vendorId,
    productId,
    locationId,
    pnpId,
    description: port.description || port.friendlyName || manufacturer,
  };
}

function different(first, second) {
  return Boolean(first && second && String(first).toLowerCase() !== String(second).toLowerCase());
}

function sameDevice(previous, port) {
  if (different(previous.vendorId, port.vendorId)) return false;
  if (previous.serialNumber && port.serialNumber) {
    return previous.serialNumber === port.serialNumber;
  }
  return (
    !different(previous.productId, port.productId) &&
    Boolean(previous.locationId && previous.locationId === port.locationId)
  );
}

function reconnectPort(previous, ports) {
  const original = ports.find((port) => calloutPath(port.path) === calloutPath(previous.path));
  // The old path can be reassigned to a different USB device. Check known identifiers
  // before using it, and require a unique serial number or USB location for another path.
  if (original) {
    if (previous.serialNumber || previous.locationId) {
      if (sameDevice(previous, original)) return original;
    } else if (
      !different(previous.vendorId, original.vendorId) &&
      !different(previous.productId, original.productId)
    ) {
      return original;
    }
  }
  const candidates = ports.filter((port) => sameDevice(previous, port));
  return candidates.length === 1 ? candidates[0] : null;
}

async function untilAborted(operation, signal) {
  let abort;
  const cancelled = new Promise((resolve, reject) => {
    abort = () => reject(signal.reason);
    if (signal.aborted) abort();
    else signal.addEventListener('abort', abort, { once: true });
  });
  try {
    return await Promise.race([operation, cancelled]);
  } finally {
    signal.removeEventListener('abort', abort);
  }
}

class SerialService {
  constructor({
    onData = () => {},
    onState = () => {},
    PortClass = require('serialport').SerialPort,
  } = {}) {
    this.PortClass = PortClass;
    this.onData = onData;
    this.onState = onState;
    this.session = null;
    this.nextSessionId = 0;
    this.request = null;
    this.operations = Promise.resolve();
    this.state = { connected: false, port: null, baud: null, connecting: false };
  }

  get connected() {
    return Boolean(this.session?.ready && this.session.port.isOpen);
  }

  async list() {
    const ports = (await this.PortClass.list()).map(portInfo);
    const paths = new Set(ports.map(({ path }) => path));
    return ports
      .filter(({ path }) => calloutPath(path) === path || !paths.has(calloutPath(path)))
      .sort((a, b) => a.path.localeCompare(b.path, undefined, { numeric: true }));
  }

  async open(path, baud) {
    checkPort(path, baud);
    const request = this.begin('manual');
    this.updateState({ port: path, baud, connecting: true });
    try {
      return await this.enqueue(async () => {
        request.signal.throwIfAborted();
        await this.closeSession();
        return this.connect(path, baud, request);
      });
    } catch (error) {
      if (!request.signal.aborted) this.updateState({ port: path, baud, error: error.message });
      throw error;
    } finally {
      if (this.request === request) this.request = null;
    }
  }

  async close() {
    this.request?.controller.abort();
    this.request = null;
    try {
      await this.enqueue(() => this.closeSession());
      return this.updateState({});
    } catch (error) {
      this.updateState({
        port: this.session?.path || null,
        baud: this.session?.baud || null,
        error: error.message,
      });
      throw error;
    }
  }

  async send(text, ending = 'none', sessionId = this.session?.id) {
    if (typeof text !== 'string' || !Object.hasOwn(endings, ending)) {
      throw new Error('Некорректные данные для отправки.');
    }
    const session = this.session;
    if (!this.connected || session.closing || this.state.connecting || session.id !== sessionId) {
      throw new Error('Последовательный порт не подключён.');
    }
    // Keep the queue on the handle. Drop pending input on failure so a trailing
    // Enter can't execute a truncated command.
    const write = () => this.writeInput(session, text + endings[ending]);
    const pending = session.writeTail ? session.writeTail.then(write) : write();
    session.writeTail = pending;
    try {
      await pending;
    } finally {
      if (session.writeTail === pending) session.writeTail = null;
    }
  }

  async writeInput(session, text) {
    const { signal } = session.lifetime;
    signal.throwIfAborted();
    if (session !== this.session || !session.port.isOpen) {
      throw new Error('Последовательный порт отключён.');
    }
    await untilAborted(invoke(session.port, 'write', Buffer.from(text, 'utf8')), signal);
    signal.throwIfAborted();
    // SerialPort.drain queues until opening when called on a closed handle.
    // Never queue an input for delivery after reconnecting.
    if (!session.port.isOpen) throw new Error('Последовательный порт отключён.');
    await untilAborted(invoke(session.port, 'drain'), signal);
  }

  async reconnect(previousPort, baud, { timeoutMs = 12000 } = {}) {
    const previous = typeof previousPort === 'string' ? { path: previousPort } : previousPort;
    checkPort(previous?.path, baud);
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) {
      throw new Error('Некорректное время ожидания последовательного порта.');
    }
    const request = this.begin('reconnect');
    this.updateState({ port: previous.path, baud, connecting: true });
    const deadline = Date.now() + timeoutMs;
    let lastError;
    try {
      await this.enqueue(() => this.closeSession());
      while (Date.now() < deadline) {
        request.signal.throwIfAborted();
        try {
          const port = reconnectPort(previous, await this.list());
          request.signal.throwIfAborted();
          if (port) {
            return await this.enqueue(() => this.connect(port.path, baud, request));
          }
        } catch (error) {
          request.signal.throwIfAborted();
          lastError = error;
        }
        await delay(Math.min(200, Math.max(0, deadline - Date.now())), undefined, {
          signal: request.signal,
        });
      }
      request.signal.throwIfAborted();
      const details = lastError ? ' ' + lastError.message : '';
      throw new Error('Не удалось восстановить подключение к последовательному порту.' + details);
    } catch (error) {
      if (!request.signal.aborted) {
        this.updateState({ port: previous.path, baud, error: error.message });
      }
      throw error;
    } finally {
      if (this.request === request) this.request = null;
    }
  }

  cancelReconnect() {
    if (this.request?.kind !== 'reconnect') return;
    this.request.controller.abort();
    this.request = null;
    this.updateState({ port: this.state.port, baud: this.state.baud });
  }

  begin(kind) {
    this.request?.controller.abort();
    const controller = new AbortController();
    const request = { kind, controller, signal: controller.signal };
    this.request = request;
    return request;
  }

  enqueue(operation) {
    const pending = this.operations.then(operation);
    this.operations = pending.catch(() => {});
    return pending;
  }

  updateState({ port = null, baud = null, connecting = false, error } = {}) {
    const sessionId = this.connected && !connecting ? this.session.id : null;
    this.state = {
      connected: this.connected, port, baud, connecting, sessionId, ...(error ? { error } : {}),
    };
    this.onState({ ...this.state });
    return { ...this.state };
  }

  async connect(path, baud, request) {
    request.signal.throwIfAborted();
    // A previous attempt can fail to close. Never open a second handle in that case.
    await this.closeSession();
    request.signal.throwIfAborted();
    const port = new this.PortClass({
      path,
      baudRate: baud,
      autoOpen: false,
      lock: true,
      dataBits: 8,
      stopBits: 1,
      parity: 'none',
      hupcl: false,
      rtscts: false,
    });
    const session = {
      id: ++this.nextSessionId,
      writeTail: null,
      port,
      path,
      baud,
      decoder: new StringDecoder('utf8'),
      lifetime: new AbortController(),
      ready: false,
      closing: false,
      failure: null,
    };
    this.session = session;
    port.on('data', (chunk) => {
      if (this.session !== session || session.closing || request.signal.aborted) return;
      const text = session.decoder.write(chunk);
      if (text) this.onData(text);
    });
    port.on('error', (error) => this.disconnected(session, error));
    port.on('close', (error) => {
      if (!session.closing) this.disconnected(session, error);
    });

    try {
      await invoke(port, 'open');
      request.signal.throwIfAborted();
      // Some UART drivers do not expose modem-control lines. When available, leave both
      // inactive, disable hangup-on-close and avoid any deliberate bootloader/reset pulse.
      try {
        await invoke(port, 'set', { dtr: false, rts: false });
      } catch {
        // The data interface can still work without modem-control support.
      }
      request.signal.throwIfAborted();
      if (session.failure || !port.isOpen) {
        throw session.failure || new Error('Последовательный порт отключён.');
      }
      session.ready = true;
      return this.updateState({ port: path, baud });
    } catch (error) {
      try {
        await this.closeSession(session);
      } catch (closeError) {
        throw new Error(`${error.message} Не удалось закрыть порт: ${closeError.message}`);
      }
      throw error;
    }
  }

  async closeSession(session = this.session) {
    if (!session) return;
    session.closing = true;
    session.ready = false;
    session.lifetime.abort(new Error('Последовательный порт отключён.'));
    try {
      if (session.port.closing) await once(session.port, 'close');
      else if (session.port.isOpen) await invoke(session.port, 'close');
    } finally {
      session.closing = false;
      // SerialPort reports isOpen=false as soon as its native close begins.
      // Keep the handle until that close has completed and the USB lock is gone.
      if (!session.port.closing && !session.port.isOpen) this.releaseSession(session);
    }
  }

  releaseSession(session) {
    if (this.session !== session) return;
    this.session = null;
    const tail = session.decoder.end();
    if (tail) this.onData(tail);
  }

  disconnected(session, error) {
    if (this.session !== session || session.closing) return;
    session.failure = error || new Error('Последовательный порт отключён.');
    session.lifetime.abort(session.failure);
    if (!session.ready) return;
    session.ready = false;
    if (session.port.isOpen || session.port.closing) {
      void this.enqueue(() => this.closeSession(session)).catch(() => {});
    } else {
      this.releaseSession(session);
    }
    this.updateState({ port: session.path, baud: session.baud, error: session.failure.message });
  }
}

module.exports = { SerialService };
