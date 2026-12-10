"""Keyboard selection for the installer, with a numbered fallback."""
from __future__ import annotations

import os
import select
import sys
import termios
import tty


def supports_arrows():
    return sys.stdin.isatty() and sys.stdout.isatty() and os.environ.get("TERM") not in (None, "", "dumb")


def heading(value):
    if sys.stdout.isatty() and os.environ.get("TERM") not in (None, "", "dumb") and "NO_COLOR" not in os.environ:
        return f"\033[1;36m{value}\033[0m"
    return value


def _read_key(fd):
    key = os.read(fd, 1)
    if key in (b"", b"\x04"):
        raise EOFError
    if key != b"\x1b" or not select.select([fd], [], [], 0.12)[0]:
        return key
    if os.read(fd, 1) not in (b"[", b"O"):
        return None
    # Consume the complete CSI or SS3 key so numeric modifiers are never shortcuts.
    while select.select([fd], [], [], 0.12)[0]:
        char = os.read(fd, 1)
        if not char:
            raise EOFError
        if b"@" <= char <= b"~":
            return {b"A": b"up", b"B": b"down"}.get(char)
    return None


def _draw_options(options, selected, replace=False):
    try:
        width = os.get_terminal_size(sys.stdout.fileno()).columns or 80
    except OSError:
        width = 80
    lines = []
    for index, (number, label, _) in enumerate(options):
        marker = "›" if index == selected else " "
        line = f"{marker} {number} — {label}"[:max(1, width - 1)]
        lines.append(f"\r\033[2K{heading(line) if index == selected else line}\n")
    prefix = f"\033[{len(options)}A" if replace else ""
    print(prefix + "".join(lines), end="", flush=True)


def _choose_with_arrows(choices, prompt, back):
    options = [(number, label, value) for number, (label, value) in choices.items()]
    options.append(("0", back, None))
    shortcuts = {number.encode(): index for index, (number, _, _) in enumerate(options)}
    fd = sys.stdin.fileno()
    original = termios.tcgetattr(fd)
    selected = 0
    try:
        tty.setcbreak(fd, termios.TCSANOW)
        print(f"{prompt} · ↑/↓ переключить · Enter выбрать · Esc {back.lower()}")
        _draw_options(options, selected)
        while True:
            key = _read_key(fd)
            if key in (b"\n", b"\r"):
                return options[selected][2]
            if key == b"\x1b":
                return None
            previous = selected
            if key == b"up":
                selected = (selected - 1) % len(options)
            elif key == b"down":
                selected = (selected + 1) % len(options)
            elif key in shortcuts:
                selected = shortcuts[key]
            if selected != previous:
                _draw_options(options, selected, replace=True)
    finally:
        termios.tcsetattr(fd, termios.TCSANOW, original)


def choose(title, choices, prompt, back):
    print(f"\n{heading(title)}")
    if supports_arrows():
        return _choose_with_arrows(choices, prompt, back)
    for number, (label, _) in choices.items():
        print(f"  {number} — {label}")
    print(f"  0 — {back}\n")
    while True:
        answer = input(f"{prompt} [0]: ").strip() or "0"
        if answer == "0":
            return None
        if answer in choices:
            return choices[answer][1]
        print("Введите номер пункта меню.", file=sys.stderr)
