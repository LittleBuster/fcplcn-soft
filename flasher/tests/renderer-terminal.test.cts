/**
 * @file renderer-terminal.test.cts
 * @brief Keyboard translation, remote echo and autoscroll tests for the terminal renderer.
 */
'use strict';
export type {};

const test: typeof import('node:test') = require('node:test');
const assert: typeof import('node:assert/strict') = require('node:assert/strict');
const {
  attach,
  keyBytes,
  Transcript,
}: typeof SerialTerminal = require('../.build/renderer/terminal.js');

/** @brief In-memory implementation of the text operations required by the transcript. */
class TextNode {
  data = '';
  get length() {
    return this.data.length;
  }
  /** @brief Append terminal output to the simulated DOM text node. */
  appendData(chunk: string) {
    this.data += chunk;
  }
  /** @brief Remove a range of text using DOM character offsets. */
  deleteData(start: number, length: number) {
    this.data = this.data.slice(0, start) + this.data.slice(start + length);
  }
}

/** @brief Attach the renderer to synthetic DOM controls and a simulated UART writer. */
function terminal(write: TerminalWrite) {
  let draw!: () => void;
  const selection = {
    isCollapsed: true,
    containsNode: () => true,
    selectAllChildren() {
      this.isCollapsed = false;
    },
  };
  const output = new TextNode();
  const surface = Object.assign(new EventTarget(), {
    ownerDocument: {
      createTextNode: () => output,
      getSelection: () => selection,
      defaultView: {
        requestAnimationFrame(fn: () => void) {
          draw = fn;
          return 1;
        },
      },
    },
    replaceChildren(node: TextNode) {
      assert.equal(node, output);
    },
    toggleAttribute() {},
    setAttribute(name: string, value: string) {
      Reflect.set(this, name, value);
    },
    focused: false,
    focus() {
      this.focused = true;
    },
    scrollTop: 0,
    scrollHeight: 500,
    clientHeight: 100,
  });
  const errors: string[] = [];
  const ending = Object.assign(new EventTarget(), { value: 'lf' });
  const autoscroll = { checked: true };
  const view = attach({
    surface: surface as unknown as HTMLElement,
    ending: ending as unknown as HTMLSelectElement,
    autoscroll,
    clearButton: { disabled: false },
    copyButton: { disabled: false },
    write,
    onError: (error) => errors.push(error instanceof Error ? error.message : String(error)),
    onDrain() {},
  });
  /** @brief Deliver a cancellable input event and report whether it was handled. */
  function dispatch(type: string, data: object) {
    const event = Object.assign(new Event(type, { cancelable: true }), data);
    surface.dispatchEvent(event);
    return event.defaultPrevented;
  }
  return {
    surface,
    output,
    errors,
    ending,
    autoscroll,
    view,
    paint: () => draw(),
    press: (key: string, modifiers?: Partial<KeyboardEvent>) =>
      dispatch('keydown', { key, ...modifiers }),
    paste: (text: string) => dispatch('paste', { clipboardData: { getData: () => text } }),
  };
}

test('live input uses the wire bytes for navigation, editing and Unicode', () => {
  for (const [key, expected] of [
    ['Ж', 'Ж'],
    ['💡', '💡'],
    [' ', ' '],
    ['?', '?'],
    ['Tab', '\t'],
    ['Backspace', '\x7f'],
    ['ArrowUp', '\x1b[A'],
    ['ArrowDown', '\x1b[B'],
  ])
    assert.equal(keyBytes({ key }, 'lf'), expected);
  assert.equal(keyBytes({ key: 'Tab', shiftKey: true }, 'lf'), '');
  assert.equal(keyBytes({ key: 'c', ctrlKey: true }, 'lf'), '\x03');
  assert.equal(keyBytes({ key: 'в', code: 'KeyD', ctrlKey: true }, 'lf'), '\x04');
  assert.equal(keyBytes({ key: 'v', metaKey: true }, 'lf'), '');
  assert.equal(keyBytes({ key: 'Enter' }, 'lf'), '\n');
  assert.equal(keyBytes({ key: 'Enter' }, 'cr'), '\r');
  assert.equal(keyBytes({ key: 'Enter' }, 'crlf'), '\r\n');
});

test('typing is immediate, without local echo, even while a previous drain is pending', async () => {
  const calls: string[][] = [];
  const gate = Promise.withResolvers<void>();
  const ui = terminal((text, ending) => {
    calls.push([text, ending]);
    return gate.promise;
  });
  assert.equal(ui.press('x'), false);
  assert.equal(ui.paste('ignored'), false);
  ui.view.setWritable(true, true);
  assert.equal(ui.surface.focused, true);
  for (const key of 'пароль') assert.equal(ui.press(key), true);
  ui.press('Enter');
  ui.ending.value = 'crlf';
  assert.equal(ui.paste('show wifi\nshow clock\r\n'), true);
  assert.deepEqual(
    calls,
    [...'пароль', '\n', 'show wifi\r\nshow clock\r\n'].map((s) => [s, 'none']),
  );
  assert.equal(ui.view.sending, true);
  ui.paint();
  assert.equal(ui.output.data, '');
  gate.resolve();
  await gate.promise;
  assert.equal(ui.view.sending, false);
});

test('disconnect discards late failures, blocks writes and never replays keys', async () => {
  const old = Promise.withResolvers<void>();
  const calls: string[] = [];
  const ui = terminal((text) => {
    calls.push(text);
    return calls.length === 1 ? old.promise : Promise.resolve();
  });
  ui.view.setWritable(true, true);
  ui.press('a');
  ui.view.setWritable(false, true);
  ui.press('b');
  ui.view.setWritable(true, true);
  ui.press('c');
  old.reject(new Error('old session'));
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(calls, ['a', 'c']);
  assert.deepEqual(ui.errors, []);
  assert.equal(ui.view.sending, false);
});

test('echo editing works across frames, packet boundaries, ANSI sequences and CRLF', () => {
  const transcript = new Transcript();
  const node = new TextNode();
  const packets = [
    'ПЛК# Ля',
    '\b',
    ' ',
    '\b',
    'а💡',
    '\b \b',
    '\r',
    '\n',
    '\x1b[3',
    '2mOK\x1b[0m\r\n',
  ];
  for (const packet of packets) {
    transcript.append(packet);
    transcript.draw(node);
    assert.equal(node.data, transcript.text);
  }
  assert.equal(String(node.data), 'ПЛК# Ла\nOK\n');
  transcript.append('\b \bA\b \bБ');
  transcript.draw(node);
  assert.equal(String(node.data), 'ПЛК# Ла\nOK\nБ');
  transcript.append('x'.repeat(499990) + '\nEnd');
  transcript.append('y'.repeat(30));
  transcript.draw(node);
  assert.equal(node.data, transcript.text);
  assert.ok(node.length <= 500000 && node.data.endsWith('End' + 'y'.repeat(30)));
});

test('selection preserves native copy, autoscroll observes selection and manual scrolling', () => {
  const calls: string[] = [];
  const ui = terminal((text) => {
    calls.push(text);
  });
  ui.view.setWritable(true, true);
  ui.view.append('first');
  ui.paint();
  assert.equal(ui.surface.scrollTop, 500);
  assert.equal(ui.press('a', { metaKey: true }), true);
  assert.equal(ui.press('c', { ctrlKey: true }), false);
  assert.equal(ui.press('c', { metaKey: true }), false);
  assert.deepEqual(calls, []);
  ui.surface.scrollHeight = 600;
  ui.view.append(' second');
  ui.paint();
  assert.equal(ui.surface.scrollTop, 500);
  assert.equal(ui.output.data, 'first second');
  ui.surface.ownerDocument.getSelection().isCollapsed = true;
  ui.surface.scrollTop = 100;
  ui.surface.dispatchEvent(new Event('scroll'));
  ui.view.append(' third');
  ui.paint();
  assert.equal(ui.surface.scrollTop, 100);
  ui.view.follow();
  ui.paint();
  assert.equal(ui.surface.scrollTop, 600);
  ui.autoscroll.checked = false;
  ui.surface.scrollHeight = 710;
  ui.view.append(' fourth');
  ui.paint();
  assert.equal(ui.surface.scrollTop, 600);
});
