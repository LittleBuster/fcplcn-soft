## @file test_progress.py
# @brief Check progress output in interactive terminals and redirected logs.
from contextlib import redirect_stderr, redirect_stdout
from io import StringIO
import os
from pathlib import Path
import sys
import threading
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from lib.progress import DeploymentProgress


## @brief Capture terminal output and notify the test when the first spinner frame appears.
class Terminal(StringIO):
    ## @brief Create a synchronization event for the background animation.
    def __init__(self):
        super().__init__()
        self.frame = threading.Event()

    ## @brief Enable the interactive rendering path on the memory stream.
    def isatty(self):
        return True

    ## @brief Save the output and signal the arrival of the first frame.
    def write(self, text):
        size = super().write(text)
        if "⠋" in text:
            self.frame.set()
        return size


## @brief Check bar advancement, animation cleanup and prompt compatibility.
class DeploymentProgressTests(unittest.TestCase):
    def test_terminal_bar_advances_only_on_success_and_colors_status(self):
        terminal = Terminal()
        progress = DeploymentProgress(2)
        with (
            patch.dict(os.environ, {"TERM": "xterm-256color"}, clear=True),
            patch.object(sys, "stdin", terminal),
            patch("lib.progress.terminal_size", return_value=os.terminal_size((80, 24))),
            redirect_stdout(terminal),
            redirect_stderr(terminal),
        ):
            with progress.stage("Подготовка"):
                progress.note("Версия исходников")
            with self.assertRaises(RuntimeError):
                with progress.stage("Запуск"):
                    raise RuntimeError("Контейнер не запустился")

        output = terminal.getvalue()
        self.assertIn("━━ Подготовка", output)
        self.assertIn("\x1b[38;5;115m✓\x1b[0m Подготовка", output)
        self.assertIn("\x1b[91m✕\x1b[0m Сбой на этапе «Запуск».", output)
        self.assertIn(f"{'░' * 20}\x1b[0m  0/2", output)
        self.assertIn(f"{'█' * 10}{'░' * 10}\x1b[0m  1/2", output)
        self.assertNotIn("  2/2", output)

    def test_activity_clears_the_animation_before_reporting_an_error(self):
        terminal = Terminal()
        progress = DeploymentProgress(1)
        with (
            patch.dict(os.environ, {"TERM": "xterm-256color", "NO_COLOR": "1"}, clear=True),
            patch.object(sys, "stdin", terminal),
            patch("lib.progress.terminal_size", return_value=os.terminal_size((80, 24))),
            redirect_stdout(terminal),
            redirect_stderr(terminal),
        ):
            with self.assertRaises(ValueError):
                with progress.activity("Архивирую том"):
                    self.assertTrue(terminal.frame.wait(2), "spinner did not run")
                    raise ValueError("нет доступа")
            print("Следующая операция")

        output = terminal.getvalue()
        self.assertIn("\r\x1b[2K  ⠋ Архивирую том", output)
        self.assertIn("\r\x1b[2K  ✕ Архивирую том", output)
        self.assertRegex(output, r"Архивирую том  ·  \d+\.\d с\nСледующая операция\n\Z")

    def test_redirected_output_and_sudo_prompt_use_plain_activity(self):
        progress = DeploymentProgress(1)
        for output, variables, expected in (
            (StringIO(), {"TERM": "xterm"}, "    · Подготовка\n"),
            (Terminal(), {"TERM": "dumb"}, "    · Подготовка\n"),
            (
                Terminal(),
                {"TERM": "xterm", "FCPLCN_DOCKER_SUDO": "1", "NO_COLOR": "1"},
                "  ● Подготовка\n",
            ),
        ):
            with (
                self.subTest(variables=variables),
                patch.dict(os.environ, variables, clear=True),
                patch.object(sys, "stdin", Terminal()),
                redirect_stdout(output),
            ):
                with progress.activity("Подготовка"):
                    pass
            self.assertEqual(output.getvalue(), expected)


if __name__ == "__main__":
    unittest.main()
