/**
 * @file terminal.ts
 * @brief Live serial input and bounded, editable display of the controller echo.
 */
'use strict';

// The PLC owns editing and echo. Never put transmitted bytes (including passwords)
// into the DOM, a local history, or the copied transcript.
type TerminalWrite = (bytes: string, ending: 'none') => Promise<void> | void;
/** @brief DOM controls and callbacks needed by a terminal attachment. */
interface TerminalOptions {
  surface: HTMLElement;
  ending: HTMLSelectElement;
  autoscroll: Pick<HTMLInputElement, 'checked'>;
  clearButton: Pick<HTMLButtonElement, 'disabled'>;
  copyButton: Pick<HTMLButtonElement, 'disabled'>;
  write: TerminalWrite;
  onError: (error: unknown) => void;
  onDrain: () => void;
}
const SerialTerminal = (() => {
  const endings: Record<string, string> = { lf: '\n', cr: '\r', crlf: '\r\n' };
  const limit = 500000;

  /** @brief Translate keyboard events to UART bytes while preserving native copy shortcuts. */
  function keyBytes(event: Partial<KeyboardEvent>, ending: string, selected = false) {
    const { key, code, ctrlKey, metaKey, altKey, shiftKey } = event;
    if (event.isComposing || metaKey) return '';
    if (ctrlKey && !event.getModifierState?.('AltGraph')) {
      if (altKey || shiftKey) return '';
      if (code === 'KeyC' || key === 'c') return selected ? '' : '\x03';
      if (code === 'KeyD' || key === 'd') return '\x04';
      return '';
    }
    if (!altKey) {
      if (key === 'Enter') return endings[ending] || '\n';
      if (key === 'Backspace') return '\x7f';
      if (key === 'Tab' && !shiftKey) return '\t';
      if (key === 'ArrowUp' && !shiftKey) return '\x1b[A';
      if (key === 'ArrowDown' && !shiftKey) return '\x1b[B';
    }
    return key && [...key].length === 1 ? key : '';
  }

  // Serial packets may split CRLF, escape sequences and the PLC's backspace-space-backspace.
  // Keep the text node stable so new output does not destroy a user's selection.
  /** @brief Apply terminal editing to received text across arbitrary USB packet boundaries. */
  class Transcript {
    text: string;
    stable: number;
    trimmed: number;
    cr = false;
    escape = '';

    /** @brief Initialize an empty transcript and stream decoder state. */
    constructor() {
      this.text = '';
      this.stable = 0;
      this.trimmed = 0;
      this.resetStream();
    }

    /** @brief Clear control sequence state when changing serial sessions. */
    resetStream() {
      this.cr = false;
      this.escape = '';
    }

    /** @brief Interpret received characters, line endings and backspace erasures. */
    append(chunk: string) {
      let tail = '';
      let end = this.text.length;
      for (const ch of chunk) {
        const skip = this.cr && ch === '\n';
        this.cr = ch === '\r';
        if (skip) continue;
        if (this.escape === 'osc') {
          if (ch === '\x07') this.escape = '';
          if (ch === '\x1b') this.escape = 'osc-end';
        } else if (this.escape === 'osc-end') {
          this.escape = ch === '\\' ? '' : 'osc';
        } else if (this.escape === 'esc') {
          this.escape = ch === '[' ? 'csi' : ch === ']' ? 'osc' : '';
        } else if (this.escape === 'csi') {
          if (ch >= '@' && ch <= '~') this.escape = '';
        } else if (ch === '\x1b') {
          this.escape = 'esc';
        } else if (ch === '\b' || ch === '\x7f') {
          const value = tail || this.text;
          const offset = tail ? tail.length : end;
          if (!offset || value[offset - 1] === '\n') continue;
          const before = offset - ((value.codePointAt(offset - 2) ?? 0) > 0xffff ? 2 : 1);
          if (tail) tail = tail.slice(0, before);
          else end = before;
        } else if (ch === '\r' || ch === '\n') {
          tail += '\n';
        } else if (ch === '\t' || ch >= ' ') {
          tail += ch;
        }
      }
      this.stable = Math.min(this.stable, end);
      this.text = this.text.slice(0, end) + tail;
      if (this.text.length > limit) {
        const start = this.text.length - limit;
        const line = this.text.indexOf('\n', start);
        const drop =
          line >= 0 ? line + 1 : start + Number((this.text.codePointAt(start - 1) ?? 0) > 0xffff);
        this.trimmed += Math.min(this.stable, drop);
        this.stable = Math.max(0, this.stable - drop);
        this.text = this.text.slice(drop);
      }
    }

    /** @brief Apply the changed transcript suffix to a text node. */
    draw(node: Pick<Text, 'length' | 'deleteData' | 'appendData'>) {
      if (this.trimmed) node.deleteData(0, this.trimmed);
      if (node.length > this.stable) node.deleteData(this.stable, node.length - this.stable);
      if (this.text.length > this.stable) node.appendData(this.text.slice(this.stable));
      this.stable = this.text.length;
      this.trimmed = 0;
    }
  }

  /** @brief Route live keyboard and paste events to a writable serial session. */
  function attach({
    surface,
    ending,
    autoscroll,
    clearButton,
    copyButton,
    write,
    onError,
    onDrain,
  }: TerminalOptions) {
    const owner = surface.ownerDocument;
    const output = owner.createTextNode('');
    surface.replaceChildren(output);
    surface.toggleAttribute('data-empty', true);
    let transcript = new Transcript();
    let writable = false;
    let generation = 0;
    let pending = 0;
    let follow = true;
    let frame: number | null = null;

    /** @brief Check for an active text selection inside the transcript. */
    function selected() {
      const selection = owner.getSelection();
      return !!selection && !selection.isCollapsed && selection.containsNode(surface, true);
    }

    /** @brief Paint the current transcript while respecting selection and manual scrolling. */
    function draw() {
      frame = null;
      transcript.draw(output);
      clearButton.disabled = copyButton.disabled = !transcript.text;
      surface.toggleAttribute('data-empty', !transcript.text);
      if (follow && autoscroll.checked && !selected()) surface.scrollTop = surface.scrollHeight;
    }

    /** @brief Coalesce terminal redraws into one animation frame. */
    function schedule() {
      if (frame === null) frame = owner.defaultView!.requestAnimationFrame(draw);
    }

    /** @brief Focus terminal input without scrolling unrelated controls. */
    function focus() {
      if (writable) surface.focus({ preventScroll: true });
    }

    // Invoke immediately on every key. The serial service orders writes and binds them to
    // the open port. A late completion must not affect a subsequent connection.
    /** @brief Send bytes with no local echo and ignore completion from an old session. */
    async function send(bytes: string) {
      const current = generation;
      pending++;
      try {
        await write(bytes, 'none');
      } catch (error) {
        if (generation === current) onError(error);
      } finally {
        if (generation === current && --pending === 0) onDrain();
      }
    }

    surface.addEventListener('keydown', (event) => {
      if ((event.ctrlKey || event.metaKey) && (event.code === 'KeyA' || event.key === 'a')) {
        event.preventDefault();
        owner.getSelection()?.selectAllChildren(surface);
        return;
      }
      if (!writable) return;
      const bytes = keyBytes(event, ending.value, selected());
      if (!bytes) return;
      event.preventDefault();
      void send(bytes);
    });

    surface.addEventListener('paste', (event) => {
      if (!writable) return;
      event.preventDefault();
      const text = event.clipboardData?.getData('text/plain');
      if (text) void send(text.replace(/\r\n?|\n/g, endings[ending.value] || '\n'));
    });

    surface.addEventListener('scroll', () => {
      follow = surface.scrollHeight - surface.scrollTop - surface.clientHeight < 28;
    });
    ending.addEventListener('change', focus);

    return {
      get sending() {
        return pending > 0;
      },
      setWritable(enabled: boolean, visible: boolean) {
        if (writable === enabled) return;
        writable = enabled;
        generation++;
        pending = 0;
        transcript.resetStream();
        surface.setAttribute('aria-readonly', String(!enabled));
        if (enabled && visible) focus();
        schedule();
      },
      focus,
      append(text: string) {
        if (typeof text !== 'string' || !text) return;
        transcript.append(text);
        schedule();
      },
      clear() {
        transcript = new Transcript();
        follow = true;
        schedule();
        focus();
      },
      follow() {
        follow = true;
        schedule();
      },
      text: () => transcript.text,
    };
  }

  return { attach, keyBytes, Transcript };
})();

if (typeof module !== 'undefined') module.exports = SerialTerminal;
