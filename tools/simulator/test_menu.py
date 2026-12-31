## @file test_menu.py
"""Terminal and lifecycle checks without Docker, Electron or connected devices."""

import fcntl
import os
from pathlib import Path
import pty
import re
import select
import shutil
import socket
import struct
import subprocess
import termios
import time
import unittest
from urllib.request import build_opener, ProxyHandler


ROOT = Path(__file__).resolve().parents[2]
COMMAND = ROOT / "simulate.sh"


## @brief Exercise menu selection and process cleanup without physical devices.
class SimulatorMenu(unittest.TestCase):
    def test_numeric_menu_and_back_have_no_escape_codes(self):
        proc = subprocess.run(
            [COMMAND],
            cwd=ROOT,
            input="6\n0\n0\n",
            capture_output=True,
            text=True,
            check=True,
            timeout=10,
        )
        self.assertIn("Короткий прогон", proc.stdout)
        self.assertEqual(proc.stdout.count("Выберите стенд"), 2)
        self.assertNotIn("\x1b", proc.stdout)

    def test_invalid_config_does_not_start_home(self):
        result = subprocess.run(
            [COMMAND, "two-homes", "--config", ROOT / "missing.json"],
            cwd=ROOT,
            capture_output=True,
            text=True,
            timeout=10,
        )
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("Файл не найден", result.stderr)
        self.assertNotIn("Открываю Home", result.stdout)

    @unittest.skipUnless(shutil.which("node"), "requires Node.js")
    def test_real_terminal_arrows_isolation_and_shutdown(self):
        # Occupy the default port to ensure we never attach to an existing PLC.
        with socket.socket() as other:
            try:
                other.bind(("127.0.0.1", 4174))
                other.listen()
            except OSError:
                pass
            master, slave = pty.openpty()
            self.addCleanup(os.close, master)
            self.addCleanup(os.close, slave)
            fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", 36, 90, 0, 0))
            env = dict(os.environ, TERM="xterm-256color", COLORTERM="truecolor")
            env.pop("NO_COLOR", None)
            proc = subprocess.Popen(
                [COMMAND], cwd=ROOT, stdin=slave, stdout=slave, stderr=slave, env=env
            )
            output = bytearray()

            ## @brief Wait for a specific menu prompt in the pseudo-terminal output.
            def until(text):
                end = time.monotonic() + 12
                while text.encode() not in output:
                    if not select.select([master], [], [], max(0, end - time.monotonic()))[0]:
                        self.fail(output.decode(errors="replace"))
                    output.extend(os.read(master, 8192))

            try:
                until("› FCPLCn Home")
                self.assertTrue(output.startswith(b"\x1b[H\x1b[2J\x1b[3J"))
                self.assertIn(b"\x1b[1;38;2;9;42;33;48;2;131;229;193m", output)
                os.write(master, b"\x1b[B\x1b[B")
                until("› ПЛК")
                os.write(master, b"\r")
                until("● ПЛК")
                url = re.search(rb"http://127\.0\.0\.1:(\d+)", output)
                self.assertIsNotNone(url)
                port = int(url[1])
                self.assertNotEqual(port, 4174)
                with build_opener(ProxyHandler({})).open(url[0].decode(), timeout=3) as response:
                    self.assertIn(b"FCPLCn", response.read())
                os.write(master, b"\x1b")
                self.assertEqual(proc.wait(timeout=10), 0)
                with socket.socket() as check:
                    self.assertNotEqual(check.connect_ex(("127.0.0.1", port)), 0)
                if other.getsockname()[1]:
                    with socket.create_connection(other.getsockname(), timeout=1):
                        pass
            finally:
                if proc.poll() is None:
                    proc.terminate()
                    proc.wait(timeout=15)


if __name__ == "__main__":
    unittest.main()
