## @file progress.py
"""Console progress for the discrete stages of a deployment."""

from __future__ import annotations

from contextlib import contextmanager
import os
import sys
import threading
import time

from .console_style import interactive, paint, terminal_size, truncate


## @brief Keep progress output usable on limited encodings or a closed pipe.
def _write(line, stream, end="\n"):
    # A closed output pipe must not interrupt a deployment or its recovery path.
    try:
        print(line, end=end, file=stream, flush=True)
    except UnicodeEncodeError:
        encoding = stream.encoding or "ascii"
        try:
            print(
                line.encode(encoding, "replace").decode(encoding), end=end, file=stream, flush=True
            )
        except (OSError, ValueError):
            pass
    except (OSError, ValueError):
        pass


## @brief Track completed deployment steps for console and web status.
class DeploymentProgress:
    ## @brief Set the expected stage count and optional progress callback.
    def __init__(self, total, *, on_stage=None):
        self.total = total
        self.completed = 0
        self.on_stage = on_stage

    ## @brief Fit a completed-step counter and bar within the current terminal width.
    def _bar(self, stream):
        count = f"{self.completed}/{self.total}"
        width = max(1, terminal_size(stream).columns - 1)
        cells = max(0, min(20, width - len(count) - 4))
        if not cells:
            _write(paint(truncate(count, width), "accent", stream), stream)
            return
        done = cells * self.completed // self.total
        bar = paint("█" * done + "░" * (cells - done), "accent", stream)
        _write(f"  {bar}  {count}", stream)

    ## @brief Select the interactive display or a plain line for redirected logs.
    def _render(self, status, title, stream, elapsed=0):
        if not interactive(stream):
            filled = 18 * self.completed // self.total
            marker = {"running": ">", "done": "+", "failed": "!"}[status]
            bar = "=" * filled + "." * (18 - filled)
            _write(f"[{marker}] [{bar}] {self.completed}/{self.total}  {title}", stream)
        elif status == "running":
            _write("\n" + paint("  ━━ " + title, "accent", stream), stream)
            if self.completed == 0:
                self._bar(stream)
        else:
            self._result(title, status == "done", elapsed, stream)
            self._bar(stream)

    ## @brief Report the outcome and elapsed time of an interactive operation.
    @staticmethod
    def _result(title, success, elapsed, stream):
        symbol = paint("✓" if success else "✕", "success" if success else "error", stream)
        duration = paint(f"  ·  {elapsed:.1f} с", "muted", stream)
        _write(f"  {symbol} {title}{duration}", stream)

    ## @brief Time a stage and advance the completed count only after success.
    @contextmanager
    def stage(self, title):
        started = time.monotonic()
        if self.on_stage:
            self.on_stage(self.completed, self.total, title)
        self._render("running", title, sys.stdout)
        try:
            yield
        except BaseException:
            self._render(
                "failed", f"Сбой на этапе «{title}».", sys.stderr, time.monotonic() - started
            )
            raise
        else:
            self.completed += 1
            self._render("done", title, sys.stdout, time.monotonic() - started)

    @contextmanager
    def activity(self, title, *, animate=True):
        """Animate a quiet operation outside any prompt or streamed output."""
        stream = sys.stdout
        # Privileged Docker commands can prompt directly on the controlling terminal.
        if not animate or not interactive(stream) or os.environ.get("FCPLCN_DOCKER_SUDO") == "1":
            self.note(title)
            yield
            return

        started = time.monotonic()
        stop = threading.Event()
        drawn = False

        ## @brief Refresh the spinner and elapsed time until the operation ends.
        def display():
            nonlocal drawn
            frames = "⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏"
            index = 0
            while not stop.wait(0.10):
                duration = f"  {int(time.monotonic() - started)} с"
                width = max(1, terminal_size(stream).columns - 1)
                line = f"  {frames[index]} {truncate(title, width - len(duration) - 4)}{duration}"
                _write("\r\x1b[2K" + paint(truncate(line, width), "accent", stream), stream, end="")
                drawn = True
                index = (index + 1) % len(frames)

        worker = threading.Thread(target=display, daemon=True)
        success = False
        worker.start()
        try:
            yield
            success = True
        finally:
            stop.set()
            worker.join()
            if drawn:
                _write("\r\x1b[2K", stream, end="")
            self._result(
                title, success, time.monotonic() - started, stream if success else sys.stderr
            )

    ## @brief Write a diagnostic alongside progress without advancing the counter.
    @staticmethod
    def note(message):
        stream = sys.stdout
        if interactive(stream):
            _write("  " + paint("●", "accent", stream) + " " + message, stream)
        else:
            _write(f"    · {message}", stream)
