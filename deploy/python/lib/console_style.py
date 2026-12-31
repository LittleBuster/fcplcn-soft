## @file console_style.py
"""Display primitives for the installer's terminal menus and progress."""

from __future__ import annotations

import os
import shutil
import sys
import unicodedata


PALETTE = {
    "accent": "\x1b[38;5;122m",
    "muted": "\x1b[90m",
    "success": "\x1b[38;5;115m",
    "error": "\x1b[91m",
    "bold": "\x1b[1m",
    "selected": "\x1b[1;38;5;235;48;5;115m",
}
TRUECOLOR = {
    **PALETTE,
    "accent": "\x1b[38;2;131;229;193m",
    "success": "\x1b[38;2;166;239;215m",
    "selected": "\x1b[1;38;2;9;42;33;48;2;131;229;193m",
}
RESET = "\x1b[0m"


## @brief Check whether both input and output support interactive terminal controls.
def interactive(stream):
    try:
        return (
            stream.isatty()
            and sys.stdin.isatty()
            and os.environ.get("TERM") not in (None, "", "dumb")
        )
    except (OSError, ValueError):
        return False


## @brief Apply a terminal palette while respecting redirected output and NO_COLOR.
def paint(text, style, stream):
    if interactive(stream) and "NO_COLOR" not in os.environ:
        colors = TRUECOLOR if os.environ.get("COLORTERM") in ("truecolor", "24bit") else PALETTE
        return colors[style] + text + RESET
    return text


## @brief Read the output device dimensions with a fallback for detached streams.
def terminal_size(stream):
    try:
        size = os.get_terminal_size(stream.fileno())
        if size.columns > 0 and size.lines > 0:
            return size
    except (AttributeError, OSError, ValueError):
        pass
    return shutil.get_terminal_size((80, 24))


## @brief Count terminal columns for a combining, normal or wide character.
def _cells(char):
    if unicodedata.combining(char):
        return 0
    return 2 if unicodedata.east_asian_width(char) in ("W", "F") else 1


## @brief Measure text in terminal columns for menu alignment.
def display_width(text):
    return sum(map(_cells, text))


## @brief Remove control characters and fit a single line including its ellipsis.
def truncate(text, width):
    text = "".join(
        char
        for char in text.replace("\n", " ").replace("\t", " ")
        if unicodedata.category(char) not in ("Cc", "Cf", "Cs")
    )
    if width <= 0:
        return ""
    if display_width(text) <= width:
        return text
    result = []
    remaining = width - 1
    for char in text:
        remaining -= _cells(char)
        if remaining < 0:
            break
        result.append(char)
    return "".join(result) + "…"
