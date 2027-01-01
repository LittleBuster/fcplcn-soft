/**
 * @file serial.cts
 * @brief Exclusive serial sessions, live terminal input and USB device reconnection.
 */
'use strict';
import { errorMessage } from './errors.cjs';

import { once } from 'node:events';
import { StringDecoder } from 'node:string_decoder';
import { setTimeout as delay } from 'node:timers/promises';

import type { PortInfo, SerialState, Ending } from './contracts.cjs';
import type { EventEmitter } from 'node:events';

export type PortCallback = (error?: Error | null) => void;
export type PortOptions = {
  path: string;
  baudRate: number;
  autoOpen: false;
  lock: true;
  dataBits: 8;
  stopBits: 1;
  parity: 'none';
  hupcl: false;
  rtscts: false;
};
/** @brief Subset of the serial driver used by the monitor and its in-memory test double. */
interface Handle extends EventEmitter {
  isOpen: boolean;
  closing: boolean;
  open(callback: PortCallback): void;
  close(callback: PortCallback): void;
  set(options: { dtr: boolean; rts: boolean }, callback: PortCallback): void;
  write(data: Buffer, callback: PortCallback): void;
  drain(callback: PortCallback): void;
}
type Driver = { new (options: PortOptions): Handle; list(): Promise<PortInfo[]> };
type Request = { kind: 'manual' | 'reconnect'; controller: AbortController; signal: AbortSignal };
/** @brief Tie the decoder, write queue and cancellation signal to one physical open. */
interface Session {
  id: number;
  writeTail: Promise<void> | null;
  port: Handle;
  path: string;
  baud: number;
  decoder: StringDecoder;
  lifetime: AbortController;
  ready: boolean;
  closing: boolean;
  failure: Error | null;
}
const endings = Object.freeze({ none: '', lf: '\n', cr: '\r', crlf: '\r\n' });

/** @brief Adapt a serial driver callback to a promise, preserving native errors. */
function invoke(run: (done: PortCallback) => void) {
  return new Promise<void>((resolve, reject) => {
    run((error) => (error ? reject(error) : resolve()));
  });
}

/** @brief Reject unexpected paths and baud rates before opening a native handle. */
function checkPort(path: string, baud: number) {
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
/** @brief Normalize macOS tty and cu aliases for matching USB ports. */
function calloutPath(path: string) {
  return path.replace(/^\/dev\/tty\./, '/dev/cu.');
}

/** @brief Copy serial device metadata suitable for transmission to the renderer. */
function portInfo(port: PortInfo) {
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

/** @brief Check for conflicting device identifiers when both sides provide a value. */
function different(first?: string, second?: string) {
  return Boolean(first && second && String(first).toLowerCase() !== String(second).toLowerCase());
}

/** @brief Match a re-enumerated device using its serial number or physical location. */
function sameDevice(previous: PortInfo, port: PortInfo) {
  if (different(previous.vendorId, port.vendorId)) return false;
  if (previous.serialNumber && port.serialNumber) {
    return previous.serialNumber === port.serialNumber;
  }
  return (
    !different(previous.productId, port.productId) &&
    Boolean(previous.locationId && previous.locationId === port.locationId)
  );
}

/** @brief Resolve a unique matching device without reusing a reassigned port. */
function reconnectPort(previous: PortInfo, ports: PortInfo[]) {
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

/** @brief Stop waiting for the current I/O operation when a session closes. */
async function untilAborted(operation: Promise<void>, signal: AbortSignal) {
  let abort!: () => void;
  const cancelled = new Promise<never>((resolve, reject) => {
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

/** @brief Coordinate serial monitor ownership with the firmware writer. */
class SerialService {
  PortClass: Driver;
  onData: (data: string) => void;
  onState: (state: SerialState) => void;
  session: Session | null;
  nextSessionId: number;
  request: Request | null;
  operations: Promise<void>;
  state: SerialState;

  /** @brief Inject the native driver and notifications used by the Electron host. */
  constructor({
    onData = () => {},
    onState = () => {},
    PortClass = (require('serialport') as typeof import('serialport')).SerialPort,
  }: {
    onData?: (data: string) => void;
    onState?: (state: SerialState) => void;
    PortClass?: Driver;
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

  /** @brief Report whether the current monitor session is usable. */
  get connected() {
    return Boolean(this.session?.ready && this.session.port.isOpen);
  }

  /** @brief Enumerate ports, preferring macOS callout aliases and natural numeric ordering. */
  async list() {
    const ports = (await this.PortClass.list()).map(portInfo);
    const paths = new Set(ports.map(({ path }) => path));
    return ports
      .filter(({ path }) => calloutPath(path) === path || !paths.has(calloutPath(path)))
      .sort((a, b) => a.path.localeCompare(b.path, undefined, { numeric: true }));
  }

  /** @brief Replace an existing connection with an explicit user selection. */
  async open(path: string, baud: number, verifySelection?: () => Promise<void>) {
    checkPort(path, baud);
    const request = this.begin('manual');
    this.updateState({ port: path, baud, connecting: true });
    try {
      return await this.enqueue(async () => {
        request.signal.throwIfAborted();
        await this.closeSession();
        // A queued open can outlive the selected device while the old handle closes.
        request.signal.throwIfAborted();
        await verifySelection?.();
        return this.connect(path, baud, request);
      });
    } catch (error) {
      if (!request.signal.aborted)
        this.updateState({ port: path, baud, error: errorMessage(error) });
      throw error;
    } finally {
      if (this.request === request) this.request = null;
    }
  }

  /** @brief Cancel pending opens and wait for the operating system to release the port. */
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
        error: errorMessage(error),
      });
      throw error;
    }
  }

  /** @brief Queue input for the selected session and discard stale keystrokes after reconnect. */
  async send(
    text: string,
    ending: Ending = 'none',
    sessionId: number | null | undefined = this.session?.id,
  ) {
    if (typeof text !== 'string' || !Object.hasOwn(endings, ending)) {
      throw new Error('Некорректные данные для отправки.');
    }
    const session = this.session;
    if (
      !session ||
      !this.connected ||
      session.closing ||
      this.state.connecting ||
      session.id !== sessionId
    ) {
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

  /** @brief Write and drain bytes before allowing the next queued input to proceed. */
  async writeInput(session: Session, text: string) {
    const { signal } = session.lifetime;
    signal.throwIfAborted();
    if (session !== this.session || !session.port.isOpen) {
      throw new Error('Последовательный порт отключён.');
    }
    await untilAborted(
      invoke((done) => session.port.write(Buffer.from(text, 'utf8'), done)),
      signal,
    );
    signal.throwIfAborted();
    // SerialPort.drain queues until opening when called on a closed handle.
    // Never queue an input for delivery after reconnecting.
    if (!session.port.isOpen) throw new Error('Последовательный порт отключён.');
    await untilAborted(
      invoke((done) => session.port.drain(done)),
      signal,
    );
  }

  /** @brief Wait for the flashed device to reappear within the allowed time. */
  async reconnect(previousPort: PortInfo | string, baud: number, { timeoutMs = 12000 } = {}) {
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
      const details = lastError ? ' ' + errorMessage(lastError) : '';
      throw new Error('Не удалось восстановить подключение к последовательному порту.' + details);
    } catch (error) {
      if (!request.signal.aborted) {
        this.updateState({ port: previous.path, baud, error: errorMessage(error) });
      }
      throw error;
    } finally {
      if (this.request === request) this.request = null;
    }
  }

  /** @brief Interrupt automatic discovery without cancelling a manual connection. */
  cancelReconnect() {
    if (this.request?.kind !== 'reconnect') return;
    this.request.controller.abort();
    this.request = null;
    this.updateState({ port: this.state.port, baud: this.state.baud });
  }

  /** @brief Supersede an earlier connection attempt and issue a new cancellation signal. */
  begin(kind: Request['kind']) {
    this.request?.controller.abort();
    const controller = new AbortController();
    const request = { kind, controller, signal: controller.signal };
    this.request = request;
    return request;
  }

  /** @brief Serialize port changes and keep the queue usable after a failed transition. */
  enqueue<T>(operation: () => Promise<T>) {
    const pending = this.operations.then(operation);
    this.operations = pending.then(
      () => {},
      () => {},
    );
    return pending;
  }

  /** @brief Notify the renderer of the connection phase and current session identity. */
  updateState({ port = null, baud = null, connecting = false, error }: Partial<SerialState> = {}) {
    const sessionId = this.session && this.connected && !connecting ? this.session.id : null;
    this.state = {
      connected: this.connected,
      port,
      baud,
      connecting,
      sessionId,
      ...(error ? { error } : {}),
    };
    this.onState({ ...this.state });
    return { ...this.state };
  }

  /** @brief Claim the device and disable control lines before accepting terminal input. */
  async connect(path: string, baud: number, request: Request) {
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
    const session: Session = {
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
      await invoke((done) => port.open(done));
      request.signal.throwIfAborted();
      // Some UART drivers do not expose modem-control lines. When available, leave both
      // inactive, disable hangup-on-close and avoid any deliberate bootloader/reset pulse.
      try {
        await invoke((done) => port.set({ dtr: false, rts: false }, done));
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
        throw new Error(
          `${errorMessage(error)} Не удалось закрыть порт: ${errorMessage(closeError)}`,
        );
      }
      throw error;
    }
  }

  /** @brief Wait for an in-flight open or close before relinquishing the native handle. */
  async closeSession(session = this.session) {
    if (!session) return;
    session.closing = true;
    session.ready = false;
    session.lifetime.abort(new Error('Последовательный порт отключён.'));
    try {
      if (session.port.closing) await once(session.port, 'close');
      else if (session.port.isOpen) await invoke((done) => session.port.close(done));
    } finally {
      session.closing = false;
      // SerialPort reports isOpen=false as soon as its native close begins.
      // Keep the handle until that close has completed and the USB lock is gone.
      if (!session.port.closing && !session.port.isOpen) this.releaseSession(session);
    }
  }

  /** @brief Invalidate queued writes and detach the session after the port closes. */
  releaseSession(session: Session) {
    if (this.session !== session) return;
    this.session = null;
    const tail = session.decoder.end();
    if (tail) this.onData(tail);
  }

  /** @brief End a lost session and report the native error to the monitor. */
  disconnected(session: Session, error?: Error) {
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

export { SerialService };
