/**
 * @file renderer-selection.test.cts
 * @brief Exercise Flasher controls through simulated browser events and USB snapshots.
 */
import type { ListedPort, RunOptions, SerialState } from '../src/contracts.cjs';

const assert: typeof import('node:assert/strict') = require('node:assert/strict');
const fs: typeof import('node:fs') = require('node:fs');
const path: typeof import('node:path') = require('node:path');
const test: typeof import('node:test') = require('node:test');
const vm: typeof import('node:vm') = require('node:vm');

/** @brief Supply only the DOM operations used by the firmware selection panel. */
class Control {
  value = '';
  options = [];
  hidden = false;
  disabled = false;
  textContent = '';
  dataset: Record<string, string> = {};
  classList = { toggle() {} };
  handlers: Record<string, () => void | Promise<void>> = {};
  children = new Map<string, Control>();
  /** @brief Return a persistent element for each selector. */
  querySelector(selector: string): Control {
    if (!this.children.has(selector)) this.children.set(selector, new Control());
    return this.children.get(selector)!;
  }
  /** @brief Allow tests to await asynchronous click and change handlers. */
  addEventListener(type: string, handler: () => void | Promise<void>) {
    this.handlers[type] = handler;
  }
  replaceChildren() {}
  append() {}
  hasAttribute() {
    return false;
  }
  setAttribute() {}
  removeAttribute() {}
}

/** @brief Run the real renderer with a mutable enumeration and without opening physical ports. */
async function panel(portInvalid = false) {
  const first = { path: '/dev/ttyACM0', identity: 'A', serialNumber: 'A' };
  let ports: ListedPort[] = [first];
  const document = new Control();
  const field = (name: string) => document.querySelector(name);
  const modes = ['source', 'binary'].map((mode) => {
    const button = field(mode);
    button.dataset.mode = mode;
    return button;
  });
  Object.assign(document, {
    createElement: () => new Control(),
    querySelectorAll: (selector: string) => (selector === '[data-mode]' ? modes : []),
  });
  const runs: RunOptions[] = [];
  const opens: unknown[][] = [];
  let serialState!: (state: SerialState) => void;
  const fcplcn = {
    serialOpen: async (...args: unknown[]) => {
      opens.push(args);
    },
    serialClose: async () => {},
    ports: async () => ports,
    info: async () => ({
      source: '/project',
      sdkReady: true,
      nodeReady: false,
      flashReady: true,
      binaryReady: true,
      profiles: [{ id: 'universal', name: 'ПЛК', bundleReady: true, bundleSha256: 'a'.repeat(64) }],
    }),
    run: async (_action: string, options: RunOptions) => {
      runs.push(options);
      return portInvalid
        ? { ok: false, portInvalid, error: 'USB-порт изменился. Выберите плату заново.' }
        : { ok: true };
    },
    onOutput() {},
    onOperation() {},
    onSerialData() {},
    onSerialState(handler: typeof serialState) {
      serialState = handler;
    },
    onFlashed() {},
  };
  let scan!: () => Promise<void>;
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../.build/renderer/app.js'), 'utf8'), {
    document,
    window: { fcplcn },
    SerialTerminal: { attach: () => ({ setWritable() {} }) },
    setInterval(callback: typeof scan) {
      scan = callback;
    },
  });
  await new Promise<void>((resolve) => setImmediate(resolve));
  return {
    field,
    first,
    fcplcn,
    serialState,
    runs,
    opens,
    async refresh(next: ListedPort[]) {
      ports = next;
      await scan();
    },
  };
}

test('the monitor forwards the selected identity along with the USB path', async () => {
  const { field, first, opens } = await panel();
  await field('#connect').handlers.click();
  assert.equal(opens.length, 1);
  assert.equal(opens[0][0], first.path);
  assert.equal(opens[0][2], first.identity);
});

test('a pending manual open can be cancelled once and cannot overwrite a retry', async () => {
  const { field, first, fcplcn, serialState } = await panel();
  const connect = field('#connect');
  const open = Promise.withResolvers<void>();
  const close = Promise.withResolvers<void>();
  const state = { connected: false, connecting: true, port: first.path, baud: 115200 };
  let closes = 0;
  fcplcn.serialOpen = async () => {
    serialState(state);
    await open.promise;
  };
  fcplcn.serialClose = async () => {
    closes++;
    await close.promise;
    serialState({ connected: false, connecting: false, port: null, baud: null });
  };
  const opening = connect.handlers.click();
  assert.equal(connect.querySelector('span').textContent, 'Отменить');
  assert.equal(connect.disabled, false);
  const closing = connect.handlers.click();
  assert.equal(connect.disabled, true);
  await connect.handlers.click();
  assert.equal(closes, 1);
  close.resolve();
  await closing;
  assert.equal(field('#serial-status').textContent, 'Отключён');
  assert.equal(connect.disabled, false);

  fcplcn.serialOpen = async () => serialState({ ...state, connected: true, connecting: false });
  await connect.handlers.click();
  open.reject(new Error('Cancelled open'));
  await opening;
  assert.equal(connect.querySelector('span').textContent, 'Отключить');
  assert.equal(connect.disabled, false);
  assert.equal(field('#serial-status').dataset.level, 'ok');
});

test('a different controller on the same USB path needs explicit selection, even after another scan', async () => {
  const { field, first, refresh, runs } = await panel();
  await field('source').handlers.click();
  assert.equal(field('#port').value, first.identity);
  assert.equal(field('#flash').disabled, false);
  const replacement = { ...first, identity: 'B', serialNumber: 'B' };
  await refresh([replacement]);
  await refresh([replacement]);
  assert.equal(field('#port').value, '');
  assert.equal(field('#monitor-port').value, '');
  assert.equal(field('#flash').disabled, true);
  await field('#flash').handlers.click();
  assert.equal(runs.length, 0);
  field('#monitor-port').value = replacement.identity;
  await field('#monitor-port').handlers.change();
  assert.equal(field('#flash').disabled, false);
  await field('#flash').handlers.click();
  assert.equal(runs[0].port, first.path);
  assert.equal(runs[0].portIdentity, replacement.identity);
  assert.equal(runs[0].source, '/project');
  assert.equal(runs[0].bundleSha256, 'a'.repeat(64));
  await refresh([first, replacement]);
  assert.equal(field('#flash').disabled, true);
  await refresh([]);
  await refresh([first]);
  assert.equal(field('#flash').disabled, true);
});

test('a rejected CLI retry clears the selection even if the original port immediately reappears', async () => {
  const { field, first, refresh } = await panel(true);
  await field('source').handlers.click();
  await field('#flash').handlers.click();
  await refresh([first]);
  assert.equal(field('#port').value, '');
  assert.equal(field('#flash').disabled, true);
});

test('the Node.js warning applies to building TypeScript, leaving existing images available', async () => {
  const { field } = await panel();
  assert.equal(field('#tools-warning').hidden, true);
  await field('source').handlers.click();
  assert.match(field('#tools-warning').querySelector('strong').textContent, /Node.js 24/);
  assert.equal(field('#tools-warning').hidden, false);
  assert.equal(field('#prepare-tools').hidden, true);
  assert.equal(field('#build').disabled, true);
  assert.equal(field('#flash').disabled, false);
  await field('binary').handlers.click();
  assert.equal(field('#tools-warning').hidden, true);
});
