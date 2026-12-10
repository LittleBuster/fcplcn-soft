"""Console progress for the discrete stages of a deployment."""
from __future__ import annotations

from contextlib import contextmanager
import os
import sys


def _write(line, stream):
    # A closed output pipe must not interrupt a deployment or its recovery path.
    try:
        print(line, file=stream, flush=True)
    except (OSError, ValueError):
        pass


class DeploymentProgress:
    def __init__(self, total):
        self.total = total
        self.completed = 0

    def _render(self, status, title, stream):
        width = 18
        filled = width * self.completed // self.total
        marker, color = {"running": (">", 36), "done": ("+", 32), "failed": ("!", 31)}[status]
        marker = f"[{marker}]"
        if not stream.closed and stream.isatty() and os.environ.get("TERM") != "dumb" and "NO_COLOR" not in os.environ:
            marker = f"\033[1;{color}m{marker}\033[0m"
        bar = "=" * filled + "." * (width - filled)
        _write(f"{marker} [{bar}] {self.completed}/{self.total}  {title}", stream)

    @contextmanager
    def stage(self, title):
        self._render("running", title, sys.stdout)
        try:
            yield
        except BaseException:
            self._render("failed", f"Сбой на этапе «{title}».", sys.stderr)
            raise
        else:
            self.completed += 1
            self._render("done", title, sys.stdout)

    @staticmethod
    def note(message):
        _write(f"    · {message}", sys.stdout)
