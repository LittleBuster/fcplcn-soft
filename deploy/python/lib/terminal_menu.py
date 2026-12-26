"""Keyboard selection for the installer and simulator, with a numbered fallback."""
from __future__ import annotations

import os
import select
import sys
if os.name != "nt":
    import termios
    import tty

from .console_style import display_width, interactive, paint, terminal_size, truncate


def _read_key(fd):
    key = os.read(fd, 1)
    if key in (b"", b"\x04"):
        raise EOFError
    if key != b"\x1b" or not select.select([fd], [], [], 0.12)[0]:
        return key
    if os.read(fd, 1) not in (b"[", b"O"):
        return None
    # Consume modifiers with the escape sequence, keeping the next key in stdin.
    parameters = b""
    while select.select([fd], [], [], 0.12)[0]:
        char = os.read(fd, 1)
        if not char:
            raise EOFError
        if b"@" <= char <= b"~":
            if char == b"~":
                return {b"1": b"home", b"4": b"end"}.get(parameters)
            return {b"A": b"up", b"B": b"down", b"H": b"home", b"F": b"end"}.get(char)
        if len(parameters) < 12:
            parameters += char
    return None


def _menu_lines(options, selected, title, prompt, back, size):
    width = max(1, min(76, size.columns - 2))
    # Keep descriptions in a standard 24-row terminal by dropping spacer rows first.
    compact = size.lines < 6 + 2 * len(options) or width < 42
    spaced = size.lines >= 6 + 3 * len(options)

    def row(text, style=None, fill=False):
        text = truncate(text, width)
        if fill:
            text += " " * (width - display_width(text))
        return paint(text, style, sys.stdout) if style else text

    lines = [row(f"  {title}", "bold"), row(f"  {prompt}", "muted"), ""]
    for index, (_, label, detail, _) in enumerate(options):
        active = index == selected
        prefix = "  › " if active else "    "
        lines.append(row(prefix + label, "selected" if active else None, active))
        if not compact:
            lines.append(row("    " + detail, "selected" if active else "muted", active))
            if spaced:
                lines.append("")
    lines.extend(("", row(f"  ↑ ↓  выбор     Enter  открыть     Esc / Q  {back.lower()}", "muted")))
    return lines


def _choose_with_arrows(title, choices, prompt, back, back_detail):
    fd = sys.stdin.fileno()
    original = termios.tcgetattr(fd)
    selected = 0
    rendered = 0
    dimensions = None
    previous = None
    try:
        tty.setcbreak(fd, termios.TCSANOW)
        print("\n\x1b[?25l", end="", flush=True)
        while True:
            items = choices() if callable(choices) else choices
            options = [(number, *item) for number, item in items.items()]
            options.append(("0", back, back_detail, None))
            shortcuts = {number.encode(): index for index, (number, _, _, _) in enumerate(options)}
            selected = min(selected, len(options) - 1)
            size = terminal_size(sys.stdout)
            if dimensions is not None and size != dimensions:
                # Resizing can reflow previous rows, so start a fresh frame.
                print()
                rendered = 0
                previous = None
            dimensions = size
            lines = _menu_lines(options, selected, title, prompt, back, size)
            if lines != previous:
                if rendered:
                    print(f"\x1b[{rendered}A", end="")
                print("".join(f"\r\x1b[2K{line}\n" for line in lines), end="", flush=True)
                rendered = len(lines) if len(lines) < size.lines else 0
                previous = lines
            # Refresh running simulations without redrawing an unchanged menu.
            if callable(choices) and not select.select([fd], [], [], 1)[0]:
                continue
            key = _read_key(fd)
            if key in (b"\n", b"\r"):
                return options[selected][3]
            if key in (b"\x1b", b"q", b"Q"):
                return None
            if key == b"up":
                selected = (selected - 1) % len(options)
            elif key in (b"down", b"\t"):
                selected = (selected + 1) % len(options)
            elif key == b"home":
                selected = 0
            elif key == b"end":
                selected = len(options) - 1
            elif key in shortcuts:
                selected = shortcuts[key]
    finally:
        try:
            termios.tcsetattr(fd, termios.TCSANOW, original)
        finally:
            print("\x1b[?25h", flush=True)


def choose(title, choices, prompt, back, back_detail, *, number_default="0"):
    if os.name != "nt" and interactive(sys.stdout):
        return _choose_with_arrows(title, choices, prompt, back, back_detail)
    if callable(choices):
        choices = choices()
    print(f"\n{title}")
    for number, (label, _, _) in choices.items():
        print(f"  {number} — {label}")
    print(f"  0 — {back}\n")
    while True:
        answer = input(f"{prompt} [{number_default}]: ").strip() or number_default
        if answer in ("0", "q", "Q"):
            return None
        if answer in choices:
            return choices[answer][2]
        print("Введите номер пункта меню.", file=sys.stderr)
