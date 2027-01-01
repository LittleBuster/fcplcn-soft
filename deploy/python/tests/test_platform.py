## @file test_platform.py
"""Exercise installer platform routing without touching the host or network.

The shell boundary runs in subprocesses with a temporary OS description and
command doubles. Package managers, privilege escalation and daemon mutations
are intercepted, so these checks are safe on a developer's Mac and in Linux CI.
"""

from __future__ import annotations

import fcntl
import json
import os
from pathlib import Path
import pty
import select
import shlex
import struct
import subprocess
import sys
import tempfile
import termios
import time
import unittest


ROOT = Path(__file__).resolve().parents[3]
PLATFORM = ROOT / "deploy" / "platform.sh"
INSTALLER = ROOT / "install.sh"
MANAGER = ROOT / "deploy" / "manage.sh"
ACTIONS = (("1", "install"), ("2", "update"), ("3", "remove"))


# Use the actual Python executable for the doubles: neither PATH nor the host's
# distribution should determine which interpreter runs a test command.
COMMAND_DOUBLE = r"""
import json
import os
from pathlib import Path
import sys

name = Path(sys.argv[0]).name
args = sys.argv[1:]
with open(os.environ["FCPLCN_TEST_CALLS"], "a", encoding="utf-8") as log:
    log.write(json.dumps([name, *args]) + "\n")

def docker_info():
    started = Path(os.environ["FCPLCN_TEST_DOCKER_STARTED"])
    if os.environ.get("FCPLCN_TEST_DOCKER_STOPPED") == "1" and not started.exists():
        sys.exit(1)
    print("FCPLCn test Docker is available")

if name == "uname":
    print(os.environ["FCPLCN_TEST_SYSTEM"] if "-s" in args
          else os.environ["FCPLCN_TEST_MACHINE"])
elif name == "getconf" and args == ["LONG_BIT"]:
    print(os.environ.get("FCPLCN_TEST_LONG_BIT", "64"))
elif name == "dpkg" and args == ["--print-architecture"]:
    print(os.environ["FCPLCN_TEST_DPKG_ARCH"])
elif name == "dpkg-query":
    if args[-1] == os.environ.get("FCPLCN_TEST_DOCKER_PACKAGE"):
        print("installed")
elif name == "apt-cache" and args[:1] == ["policy"]:
    package = args[1]
    candidates = json.loads(os.environ.get("FCPLCN_TEST_APT_CANDIDATES", "{}"))
    if package == "docker-compose-plugin" and Path(os.environ["FCPLCN_TEST_REPOSITORY"]).exists():
        candidates.setdefault(package, "5.8.1-1")
    print(f"  Candidate: {candidates.get(package, '(none)')}")
elif name == "root-command":
    # The privileged boundary is replaced wholesale for installation-path
    # checks. Repository contents are captured in the temporary test directory.
    if args and args[0] == "tee":
        Path(os.environ["FCPLCN_TEST_REPOSITORY"]).write_text(sys.stdin.read(), encoding="utf-8")
    installing = args[:2] in (["apt-get", "install"], ["pacman", "-S"])
    if installing and set(args[2:]) & {"python", "python3"}:
        Path(os.environ["FCPLCN_TEST_PYTHON_INSTALLED"]).touch()
    if installing and "git" in args[2:]:
        Path(os.environ["FCPLCN_TEST_GIT_INSTALLED"]).touch()
    if installing and set(args[2:]) & {"docker-compose", "docker-compose-v2", "docker-compose-plugin"}:
        Path(os.environ["FCPLCN_TEST_COMPOSE_INSTALLED"]).touch()
    if args[:3] == ["systemctl", "enable", "--now"] and args[-1] in ("docker", "docker.service"):
        Path(os.environ["FCPLCN_TEST_DOCKER_STARTED"]).touch()
    if args[:2] == ["docker", "info"]:
        docker_info()
elif name == "brew" and args == ["install", "python@3.12"]:
    Path(os.environ["FCPLCN_TEST_PYTHON_INSTALLED"]).touch()
elif name == "git" and args == ["--version"]:
    if (os.environ.get("FCPLCN_TEST_GIT_MISSING") == "1"
            and not Path(os.environ["FCPLCN_TEST_GIT_INSTALLED"]).exists()):
        sys.exit(1)
    print("git version 2.45.0")
elif name == "sw_vers":
    print("26.1")
elif name == "docker":
    if args[:3] == ["compose", "version", "--short"]:
        version = os.environ.get("FCPLCN_TEST_COMPOSE", "2.39.1")
        if version == "missing":
            if not Path(os.environ["FCPLCN_TEST_COMPOSE_INSTALLED"]).exists():
                sys.exit(1)
            version = "2.39.1"
        print(version)
    elif args[:2] == ["context", "show"]:
        print(os.environ.get("DOCKER_CONTEXT", "default"))
    elif args[:2] == ["context", "inspect"]:
        endpoint = os.environ.get("FCPLCN_TEST_ENDPOINT", "unix:///var/run/docker.sock")
        if "--format" in args or "-f" in args:
            print(endpoint)
        else:
            print(json.dumps([{"Name": "default", "Endpoints": {"docker": {"Host": endpoint}}}]))
    elif args[:1] == ["info"]:
        docker_info()
    elif args[:1] == ["version"]:
        print("FCPLCn test Docker is available")
    else:
        # Unexpected Docker commands are intercepted instead of reaching the
        # developer's real engine, including commands that create containers.
        sys.exit(93)
else:
    # Never install software, launch applications or invoke a real sudo prompt.
    sys.exit(92)
"""


class PlatformBoundaryTests(unittest.TestCase):
    """Check supported deployments and rejection before installation begins."""

    ## @brief Create a temporary OS release file and intercept host management commands.
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory(prefix="fcplcn platform tests ")
        self.addCleanup(self.temporary.cleanup)
        self.directory = Path(self.temporary.name)
        self.bin = self.directory / "bin"
        self.bin.mkdir()
        self.calls_file = self.directory / "calls.jsonl"
        self.release_file = self.directory / "os-release"
        self.home = self.directory / "home"
        self.home.mkdir()
        commands = (
            "uname",
            "getconf",
            "dpkg",
            "dpkg-query",
            "root-command",
            "docker",
            "sudo",
            "curl",
            "brew",
            "apt",
            "apt-get",
            "apt-cache",
            "pacman",
            "systemctl",
            "service",
            "hdiutil",
            "open",
            "sw_vers",
            "git",
            "openssl",
            "tar",
        )
        for name in commands:
            command = self.bin / name
            command.write_text(f"#!{sys.executable}\n" + COMMAND_DOUBLE, encoding="utf-8")
            command.chmod(0o755)

        self.environment = os.environ.copy()
        # An unrelated developer Docker context must not affect any test.
        for name in ("DOCKER_HOST", "DOCKER_CONTEXT", "DOCKER_TLS_VERIFY", "DOCKER_CERT_PATH"):
            self.environment.pop(name, None)
        self.environment.update(
            {
                "PATH": str(self.bin) + os.pathsep + os.environ.get("PATH", "/usr/bin:/bin"),
                "HOME": str(self.home),
                "FCPLCN_OS_RELEASE_FILE": str(self.release_file),
                "FCPLCN_TEST_CALLS": str(self.calls_file),
                "FCPLCN_TEST_SYSTEM": "Linux",
                "FCPLCN_TEST_MACHINE": "x86_64",
                "FCPLCN_TEST_DPKG_ARCH": "amd64",
                "FCPLCN_TEST_REPOSITORY": str(self.directory / "docker.sources"),
                "FCPLCN_TEST_COMPOSE_INSTALLED": str(self.directory / "compose-installed"),
                "FCPLCN_TEST_DOCKER_STARTED": str(self.directory / "docker-started"),
                "FCPLCN_TEST_ROOT_COMMAND": str(self.bin / "root-command"),
                "FCPLCN_TEST_PYTHON_INSTALLED": str(self.directory / "python-installed"),
                "FCPLCN_TEST_GIT_INSTALLED": str(self.directory / "git-installed"),
                "FCPLCN_PYTHON": sys.executable,
                "PYTHONDONTWRITEBYTECODE": "1",
            }
        )
        self.release('ID=debian\nVERSION_ID="13"\nVERSION_CODENAME=trixie\n')

    ## @brief Select the operating system description seen by the shell installer.
    def release(self, contents):
        self.release_file.write_text(contents, encoding="utf-8")

    ## @brief Read the recorded invocations of simulated host commands.
    def calls(self):
        if not self.calls_file.exists():
            return []
        return [json.loads(line) for line in self.calls_file.read_text().splitlines()]

    ## @brief Evaluate platform functions in a strict Bash subprocess.
    def shell(self, body):
        return subprocess.run(
            [
                "/bin/bash",
                "-c",
                "set -euo pipefail\nsource " + shlex.quote(str(PLATFORM)) + "\n" + body,
            ],
            cwd=self.directory,
            env=self.environment,
            text=True,
            capture_output=True,
            timeout=15,
        )

    ## @brief Invoke an installer script with the simulated host environment.
    def cli(self, script, *arguments):
        return subprocess.run(
            ["/bin/bash", str(script), *arguments],
            cwd=self.directory,
            env=self.environment,
            stdin=subprocess.DEVNULL,
            text=True,
            capture_output=True,
            timeout=15,
        )

    def terminal_cli(self, script, choices, *arguments):
        """Exercise the real interactive entry point using a terminal for stdin."""
        master, slave = pty.openpty()
        process = None
        try:
            command = ["/bin/bash", str(script), *arguments]
            process = subprocess.Popen(
                command,
                cwd=self.directory,
                env=self.environment,
                stdin=slave,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                text=True,
            )
            os.write(master, choices.encode("utf-8"))
            stdout, stderr = process.communicate(timeout=15)
            return subprocess.CompletedProcess(command, process.returncode, stdout, stderr)
        finally:
            if process is not None and process.poll() is None:
                process.kill()
                process.communicate()
            os.close(slave)
            os.close(master)

    def arrow_terminal_cli(self, replies, *arguments, color=False, columns=80, rows=24):
        """Drive the real menu only after each prompt renders in a full terminal."""
        master, slave = pty.openpty()
        process = None
        output = bytearray()
        try:
            fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", rows, columns, 0, 0))
            original_mode = termios.tcgetattr(slave)
            command = ["/bin/bash", str(INSTALLER), *arguments]
            environment = {**self.environment, "TERM": "xterm-256color", "COLORTERM": ""}
            if color:
                environment.pop("NO_COLOR", None)
            else:
                environment["NO_COLOR"] = "1"
            process = subprocess.Popen(
                command,
                cwd=self.directory,
                env=environment,
                stdin=slave,
                stdout=slave,
                stderr=slave,
            )

            ## @brief Append available terminal bytes within the prompt deadline.
            def read_output(timeout):
                if select.select([master], [], [], timeout)[0]:
                    output.extend(os.read(master, 4096))
                    return True
                return False

            consumed = 0
            for prompt, keys in replies:
                expected = prompt.encode("utf-8")
                deadline = time.monotonic() + 10
                while (index := output.find(expected, consumed)) < 0:
                    remaining = deadline - time.monotonic()
                    if remaining <= 0 or not read_output(remaining):
                        self.fail(
                            f"Menu prompt {prompt!r} did not render:\n{output.decode(errors='replace')}"
                        )
                consumed = index + len(expected)
                os.write(master, keys)

            deadline = time.monotonic() + 10
            while process.poll() is None:
                if time.monotonic() >= deadline:
                    self.fail(f"Installer did not exit:\n{output.decode(errors='replace')}")
                read_output(0.1)
            while read_output(0):
                pass
            restored_mode = termios.tcgetattr(slave)
            # Darwin can set the transient pending-input flag when returning to canonical mode.
            restored_mode[3] &= ~getattr(termios, "PENDIN", 0)
            original_mode[3] &= ~getattr(termios, "PENDIN", 0)
            self.assertEqual(restored_mode, original_mode, "Terminal mode was not restored")
            return subprocess.CompletedProcess(
                command, process.returncode, output.decode("utf-8"), ""
            )
        finally:
            if process is not None and process.poll() is None:
                process.kill()
                process.wait(timeout=5)
            os.close(slave)
            os.close(master)

    ## @brief Include the complete installer transcript on unexpected failure.
    def assert_success(self, result):
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)

    ## @brief Reject package, service or download commands during read-only checks.
    def assert_no_mutations(self):
        forbidden = {
            "sudo",
            "curl",
            "brew",
            "apt",
            "apt-get",
            "pacman",
            "systemctl",
            "service",
            "hdiutil",
            "open",
            "git",
        }
        self.assertFalse(
            [
                call
                for call in self.calls()
                if call[0] in forbidden and call != ["git", "--version"]
            ],
            self.calls(),
        )
        allowed_docker = (
            ("compose", "version"),
            ("context", "show"),
            ("context", "inspect"),
            ("info",),
            ("version",),
        )
        self.assertFalse(
            [
                call
                for call in self.calls()
                if call[0] == "docker"
                and not any(tuple(call[1 : 1 + len(prefix)]) == prefix for prefix in allowed_docker)
            ],
            self.calls(),
        )

    ## @brief Check that other platforms avoid the Debian package tools.
    def assert_no_debian_tools(self):
        tools = {"apt", "apt-get", "apt-cache", "dpkg", "dpkg-query"}
        self.assertFalse(
            [call for call in self.calls() if tools.intersection(call[:2])], self.calls()
        )

    ## @brief Read platform detection results from the actual shell functions.
    def detected(self):
        result = self.shell(
            "fcplcn_detect_platform\n"
            "printf 'FCPLCN_TEST_RESULT=%s|%s|%s|%s\\n' "
            '"$fcplcn_system" "$fcplcn_arch" "$fcplcn_os_base" "$fcplcn_os_codename"\n'
        )
        self.assert_success(result)
        line = next(
            line for line in result.stdout.splitlines() if line.startswith("FCPLCN_TEST_RESULT=")
        )
        return line.partition("=")[2].split("|")

    def test_sourcing_library_has_no_platform_checks_or_side_effects(self):
        self.environment["FCPLCN_TEST_SYSTEM"] = "Unsupported"
        result = self.shell(":")
        self.assert_success(result)
        self.assertEqual(self.calls(), [])

    def test_help_works_on_unsupported_host_without_dependencies(self):
        self.environment["FCPLCN_TEST_SYSTEM"] = "Windows_NT"
        for script in (INSTALLER, MANAGER):
            with self.subTest(script=script.name):
                result = self.cli(script, "--help")
                self.assert_success(result)
                self.assertIn("cloud", result.stdout)
                self.assertIn("hub", result.stdout)
        self.assertEqual(self.calls(), [])

    def test_unified_menu_dispatches_each_action_for_both_components(self):
        for operation, action in ACTIONS:
            for choice, role in (("1", "cloud"), ("2", "hub")):
                with self.subTest(role=role, action=action):
                    destination = self.directory / "deployment must not exist"
                    result = self.terminal_cli(
                        INSTALLER,
                        f"{operation}\n{choice}\n\n",
                        "--dry-run",
                        "--dir",
                        str(destination),
                    )
                    self.assert_success(result)
                    self.assertIn("1 — Установить", result.stdout)
                    self.assertIn("2 — Обновить", result.stdout)
                    self.assertIn("3 — Удалить", result.stdout)
                    self.assertIn("Выберите компонент", result.stdout)
                    if action in ("install", "update"):
                        self.assertIn("Выберите ветку [1]", result.stdout)
                        self.assertIn("Ветка: main", result.stdout)
                    else:
                        self.assertNotIn("Выберите ветку", result.stdout)
                    self.assertIn(f"FCPLCn {role}, действие {action}", result.stdout)
                    self.assertFalse(destination.exists())
        self.assert_no_mutations()

    def test_menu_exit_does_not_start_a_deployment(self):
        result = self.terminal_cli(INSTALLER, "0\n")
        self.assert_success(result)
        self.assertIn("0 — Выход", result.stdout)
        self.assert_no_mutations()

    def test_restore_zip_dispatches_to_hub_without_touching_data(self):
        destination = self.directory / "hub data"
        result = self.terminal_cli(INSTALLER, "5\n", "--dry-run", "--dir", str(destination))
        self.assert_success(result)
        self.assertIn("FCPLCn hub, действие restore-zip", result.stdout)
        self.assertFalse(destination.exists())
        self.assert_no_mutations()

    def test_change_address_menu_skips_component_and_branch(self):
        destination = self.directory / "cloud data"
        result = self.arrow_terminal_cli(
            (
                ("Выберите действие", b"6"),
                ("  › Изменить адрес облака", b"\r"),
            ),
            "--dry-run",
            "--dir",
            str(destination),
        )
        self.assert_success(result)
        self.assertIn("FCPLCn cloud, действие change-address", result.stdout)
        self.assertNotIn("Выберите компонент", result.stdout)
        self.assertNotIn("Выберите ветку", result.stdout)
        self.assertIn(str(destination), result.stdout)
        self.assertFalse(destination.exists())
        self.assert_no_mutations()

    def test_change_address_accepts_domain_and_ip_without_updating_cloud(self):
        for arguments, address in (
            (("change-address", "--domain", "New.Example.org"), "new.example.org"),
            (("change-address", "cloud", "--ip", "1.1.1.1"), "1.1.1.1"),
            (("cloud", "change-address", "--ip", "[2606:4700:0:0::1111]"), "2606:4700::1111"),
        ):
            with self.subTest(arguments=arguments):
                result = self.cli(INSTALLER, *arguments, "--yes", "--dry-run")
                self.assert_success(result)
                self.assertIn("FCPLCn cloud, действие change-address", result.stdout)
                self.assertIn(f"Новый адрес облака: {address}", result.stdout)
                self.assertNotIn("Ветка:", result.stdout)
        self.assert_no_mutations()

    def test_change_address_rejects_hub_and_incompatible_arguments(self):
        for arguments in (
            ("hub",),
            ("--branch", "main"),
            ("--https-port", "8443"),
            ("--domain", "example.org", "--ip", "1.1.1.1"),
            ("--domain", "https://example.org"),
            ("--ip", "192.168.1.1"),
        ):
            with self.subTest(arguments=arguments):
                result = self.cli(INSTALLER, "change-address", *arguments, "--dry-run")
                self.assertEqual(result.returncode, 2, result.stdout + result.stderr)
        self.assert_no_mutations()

    def test_change_address_never_creates_a_missing_installation(self):
        destination = self.directory / "missing cloud"
        result = self.cli(
            INSTALLER,
            "change-address",
            "--dir",
            str(destination),
            "--domain",
            "new.example.org",
            "--yes",
        )
        self.assertEqual(result.returncode, 1, result.stdout + result.stderr)
        self.assertIn("--dir", result.stderr)
        self.assertFalse(destination.exists())
        self.assert_no_mutations()

    def test_invalid_menu_choices_retry_before_dispatching(self):
        result = self.terminal_cli(INSTALLER, "wrong\n2\n2\n", "update", "--dry-run")
        self.assert_success(result)
        self.assertEqual(result.stderr.count("Введите номер пункта меню."), 1)
        self.assertIn("FCPLCn hub, действие update", result.stdout)
        self.assertIn("Ветка: develop", result.stdout)
        self.assert_no_mutations()

    def test_arrow_keys_select_update_and_hub_in_real_terminal(self):
        destination = self.directory / "deployment must not exist"
        result = self.arrow_terminal_cli(
            (
                ("Выберите действие", b"\x1b[B"),
                ("  › Обновить", b"\x1b[A"),
                ("  › Установить", b"\x1b[B"),
                ("  › Обновить", b"\r"),
                ("Выберите компонент", b"\x1bOB"),
                ("  › Хаб (hub)", b"\r"),
                ("  › main", b"\x1b[B"),
                ("  › develop", b"\r"),
            ),
            "--dry-run",
            "--dir",
            str(destination),
        )
        self.assert_success(result)
        self.assertIn("FCPLCn hub, действие update", result.stdout)
        self.assertIn("Ветка: develop", result.stdout)
        self.assertFalse(destination.exists())
        self.assert_no_mutations()

    def test_submenus_replace_the_previous_screen_in_both_directions(self):
        main, component, branch = "Выберите действие", "Выберите компонент", "Выберите ветку"
        result = self.arrow_terminal_cli(
            (
                (main, b"\x1b[B"),
                ("  › Обновить", b"\r"),
                (component, b"\r"),
                (branch, b"\x1b"),
                (component, b"\x1b"),
                (main, b"q"),
            ),
            "--dry-run",
            columns=120,
            rows=30,
        )
        self.assert_success(result)
        screens = [frame for frame in result.stdout.split("\x1b[H\x1b[2J") if "Выберите" in frame]
        expected = [main, component, branch, component, main]
        self.assertEqual(len(screens), len(expected))
        for screen, prompt in zip(screens, expected):
            self.assertIn(prompt, screen)
        self.assertEqual(result.stdout.count("\x1b[3J"), 1, "Only startup should clear scrollback")
        self.assert_no_mutations()

    def test_escape_from_branch_returns_to_components_and_enter_selects_main(self):
        result = self.arrow_terminal_cli(
            (
                ("Выберите действие", b"\r"),
                ("Выберите компонент", b"\r"),
                ("Выберите ветку", b"\x1b"),
                ("Выберите компонент", b"\x1b[B"),
                ("  › Хаб (hub)", b"\r"),
                ("  › main", b"\r"),
            ),
            "--dry-run",
        )
        self.assert_success(result)
        self.assertIn("FCPLCn hub, действие install", result.stdout)
        self.assertIn("Ветка: main", result.stdout)
        self.assert_no_mutations()

    def test_escape_returns_to_actions_and_q_quits_in_real_terminal(self):
        result = self.arrow_terminal_cli(
            (
                ("Выберите действие", b"\r"),
                ("Выберите компонент", b"\x1b"),
                ("Выберите действие", b"q"),
            ),
            "--dry-run",
        )
        self.assert_success(result)
        self.assertNotIn("Проверка без изменений", result.stdout)
        self.assert_no_mutations()

    def test_arrow_keys_open_firmware_menu_and_escape_returns_without_installing(self):
        result = self.arrow_terminal_cli(
            (
                ("Выберите действие", b"\x1b[B" * 3),
                ("  › Прошивка ПЛК", b"\r"),
                ("Выберите действие ПЛК", b"\x1b"),
                ("FCPLCn  /  Future City PLC Next", b"q"),
            )
        )
        self.assert_success(result)
        self.assertIn("Установить инструменты ПЛК", result.stdout)
        self.assertIn("Собрать прошивку", result.stdout)
        self.assertIn("Прошить контроллер по USB", result.stdout)
        self.assert_no_mutations()

    def test_terminal_menu_highlights_both_lines_of_the_selected_item(self):
        result = self.arrow_terminal_cli(
            (
                ("  › Установить", b"\x1b[B"),
                ("  › Обновить", b"q"),
            ),
            "--dry-run",
            color=True,
        )
        self.assert_success(result)
        self.assertTrue(result.stdout.startswith("\x1b[H\x1b[2J\x1b[3J"))
        self.assertIn("↑ ↓  выбор     Enter  открыть     Esc / Q", result.stdout)
        self.assertNotIn("1 — Установить", result.stdout)
        self.assertNotIn("2 — Обновить", result.stdout)
        highlighted_rows = self.highlighted_menu_rows(result.stdout)
        self.assertEqual(len(highlighted_rows), 4, result.stdout)
        for index, title in ((0, "  › Установить"), (2, "  › Обновить")):
            title_row, subtitle_row = highlighted_rows[index : index + 2]
            self.assertEqual(title_row.rstrip(), title)
            self.assertTrue(subtitle_row.strip())
            self.assertEqual(len(title_row), len(subtitle_row))
            self.assertGreater(len(title_row), 50)
        self.assert_no_mutations()

    def test_narrow_terminal_menu_keeps_one_line_per_item(self):
        result = self.arrow_terminal_cli(
            (("  › Установить", b"q"),), "--dry-run", color=True, columns=35
        )
        self.assert_success(result)
        highlighted_rows = self.highlighted_menu_rows(result.stdout)
        self.assertEqual(len(highlighted_rows), 1, result.stdout)
        self.assertEqual(highlighted_rows[0].rstrip(), "  › Установить")
        self.assertLess(len(highlighted_rows[0]), 35)
        self.assert_no_mutations()

    ## @brief Extract selected rows from the terminal's color sequences.
    @staticmethod
    def highlighted_menu_rows(output):
        selected = "\x1b[1;38;5;235;48;5;115m"
        reset = "\x1b[0m"
        return [
            line.split(selected, 1)[1].split(reset, 1)[0]
            for line in output.splitlines()
            if selected in line
        ]

    def test_missing_role_fails_safely_without_a_terminal(self):
        for action in ((), ("update",)):
            result = self.cli(INSTALLER, *action, "--dry-run")
            self.assertNotEqual(result.returncode, 0)
            self.assertIn(INSTALLER.name, result.stderr)
        self.assertEqual(self.calls(), [])

    def test_role_first_update_runs_through_the_unified_installer(self):
        result = self.cli(INSTALLER, "hub", "update", "--dry-run")
        self.assert_success(result)
        self.assertIn("FCPLCn hub, действие update", result.stdout)
        self.assertIn("Ветка: main", result.stdout)
        self.assert_no_mutations()

    def test_explicit_branch_skips_menu_with_and_without_role(self):
        results = (
            self.cli(INSTALLER, "update", "cloud", "--branch", "develop", "--dry-run"),
            self.terminal_cli(INSTALLER, "1\n", "update", "--branch=develop", "--dry-run"),
        )
        for result in results:
            self.assert_success(result)
            self.assertIn("FCPLCn cloud, действие update", result.stdout)
            self.assertIn("Ветка: develop", result.stdout)
            self.assertNotIn("Выберите ветку", result.stdout)
        self.assert_no_mutations()

    def test_legacy_explicit_install_syntax_is_supported(self):
        result = self.cli(INSTALLER, "hub", "install", "--dry-run")
        self.assert_success(result)
        self.assertIn("FCPLCn hub, действие install", result.stdout)
        self.assert_no_mutations()

    def test_management_command_uses_its_own_entry_point(self):
        result = self.cli(MANAGER, "cloud", "status", "--dry-run")
        self.assert_success(result)
        self.assertIn("FCPLCn cloud, действие status", result.stdout)
        self.assert_no_mutations()

    def test_unsupported_update_action_fails_before_bootstrap(self):
        result = self.cli(INSTALLER, "update", "hub", "install", "--dry-run")
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(self.calls(), [])

    def test_debian_13_uses_debian_repository_codename(self):
        system, architecture, base, codename = self.detected()
        self.assertEqual(system, "Linux")
        self.assertTrue(architecture)
        self.assertEqual((base, codename), ("debian", "trixie"))
        self.assert_no_mutations()

    def test_zero3_armbian_uses_arm64_and_the_debian_base_repository(self):
        # Orange Pi Zero 3 / Allwinner H618 uses a 64-bit Armbian userspace.
        self.environment.update(FCPLCN_TEST_MACHINE="aarch64", FCPLCN_TEST_DPKG_ARCH="arm64")
        self.release(
            'ID=armbian\nID_LIKE=debian\nPRETTY_NAME="Armbian Debian 13 on Orange Pi Zero 3"\nVERSION_ID="13"\nVERSION_CODENAME=trixie\n'
        )
        self.assertEqual(self.detected()[2:], ["debian", "trixie"])
        result = self.shell('fcplcn_bootstrap hub install 1\nprintf "%s" "$FCPLCN_PLATFORM"')
        self.assert_success(result)
        self.assertIn("linux/arm64", result.stdout)
        self.assert_no_mutations()

    def test_armbian_ubuntu_uses_ubuntu_codename(self):
        self.environment.update(FCPLCN_TEST_MACHINE="aarch64", FCPLCN_TEST_DPKG_ARCH="arm64")
        self.release(
            'ID=armbian\nID_LIKE="ubuntu debian"\nVERSION_ID="24.04"\nVERSION_CODENAME=noble\nUBUNTU_CODENAME=noble\n'
        )
        self.assertEqual(self.detected()[2:], ["ubuntu", "noble"])
        self.assert_no_mutations()

    def test_arch_uses_uname_for_supported_architectures(self):
        variants = (
            ("ID=arch", "x86_64", "amd64"),
            ("ID=archarm", "aarch64", "arm64"),
            ('ID=orange-pi\nID_LIKE="arch linux"', "aarch64", "arm64"),
            ("ID=opios", "aarch64", "arm64"),
        )
        for release, machine, architecture in variants:
            with self.subTest(release=release, machine=machine):
                # The dpkg double is deliberately present and reports a different architecture.
                self.release(release + "\n")
                self.environment.update(FCPLCN_TEST_MACHINE=machine, FCPLCN_TEST_DPKG_ARCH="armhf")
                result = self.shell("fcplcn_bootstrap hub install 1")
                self.assert_success(result)
                self.assertIn(f"linux/{architecture}", result.stdout)
                self.assertIn("pacman", result.stdout)
        self.assert_no_debian_tools()
        self.assert_no_mutations()

    def test_arch_linux_arm_installs_prerequisites_and_enables_docker(self):
        self.release("ID=archarm\nID_LIKE=arch\n")
        self.environment.update(
            FCPLCN_TEST_MACHINE="aarch64",
            FCPLCN_TEST_COMPOSE="missing",
            FCPLCN_TEST_DOCKER_STOPPED="1",
        )
        result = self.shell(r"""
command() {
    if [[ $# == 2 && $1 == -v && $2 == docker ]] && [ ! -f "$FCPLCN_TEST_COMPOSE_INSTALLED" ]; then
        return 1
    fi
    builtin command "$@"
}
fcplcn_find_python() { [ -f "$FCPLCN_TEST_COMPOSE_INSTALLED" ]; }
fcplcn_root_cmd() { "$FCPLCN_TEST_ROOT_COMMAND" "$@"; }
# Exercise the normal systemd path even on CI hosts without /run/systemd/system.
[() {
    if [[ $# == 3 && $1 == -d && $2 == /run/systemd/system ]]; then return 0; fi
    builtin [ "$@"
}
fcplcn_bootstrap hub install 0
""")
        self.assert_success(result)
        calls = self.calls()
        installs = [call for call in calls if call[:2] == ["root-command", "pacman"]]
        self.assertEqual(len(installs), 1, calls)
        self.assertEqual(
            set(installs[0][2:]),
            {
                "-S",
                "--needed",
                "--noconfirm",
                "ca-certificates",
                "curl",
                "git",
                "openssl",
                "python",
                "tar",
                "docker",
                "docker-compose",
                "docker-buildx",
            },
        )
        self.assertIn(["root-command", "systemctl", "enable", "--now", "docker"], calls)
        self.assertIn(["docker", "compose", "version", "--short"], calls)
        self.assert_no_debian_tools()

    def test_existing_arch_docker_installs_compose_without_restarting_engine(self):
        self.release("ID=archarm\nID_LIKE=arch\n")
        self.environment.update(FCPLCN_TEST_MACHINE="aarch64", FCPLCN_TEST_COMPOSE="missing")
        result = self.shell(r"""
fcplcn_find_python() { return 0; }
fcplcn_root_cmd() { "$FCPLCN_TEST_ROOT_COMMAND" "$@"; }
fcplcn_bootstrap hub install 0
""")
        self.assert_success(result)
        calls = self.calls()
        self.assertEqual(
            [call for call in calls if call[0] == "root-command"],
            [
                [
                    "root-command",
                    "pacman",
                    "-S",
                    "--needed",
                    "--noconfirm",
                    "docker-compose",
                    "docker-buildx",
                ]
            ],
            calls,
        )
        self.assertEqual(calls[-1], ["docker", "compose", "version", "--short"])
        self.assert_no_debian_tools()

    def test_arch_linux_arm_update_reuses_installed_dependencies(self):
        self.release("ID=archarm\nID_LIKE=arch\n")
        self.environment["FCPLCN_TEST_MACHINE"] = "aarch64"
        result = self.shell(r"""
fcplcn_find_python() { return 0; }
fcplcn_root_cmd() { "$FCPLCN_TEST_ROOT_COMMAND" "$@"; }
fcplcn_bootstrap hub update 0
""")
        self.assert_success(result)
        self.assertIn("linux/arm64", result.stdout)
        self.assertIn(["docker", "compose", "version", "--short"], self.calls())
        self.assertFalse([call for call in self.calls() if call[0] == "root-command"], self.calls())
        self.assert_no_debian_tools()
        self.assert_no_mutations()

    def test_32_bit_arch_linux_arm_is_rejected(self):
        self.release("ID=archarm\nID_LIKE=arch\n")
        variants = (("armv7l", "64", "armv7l"), ("aarch64", "32", "64-битная"))
        for machine, bits, error in variants:
            with self.subTest(machine=machine, bits=bits):
                self.environment.update(FCPLCN_TEST_MACHINE=machine, FCPLCN_TEST_LONG_BIT=bits)
                result = self.shell("fcplcn_bootstrap hub install 0")
                self.assertNotEqual(result.returncode, 0, result.stdout + result.stderr)
                self.assertIn(error, result.stderr)
        self.assert_no_debian_tools()
        self.assert_no_mutations()

    def test_clean_linux_install_selects_matching_signed_docker_repository(self):
        variants = (
            ("debian", "trixie", "amd64", "ID=debian\nVERSION_CODENAME=trixie\n"),
            (
                "ubuntu",
                "noble",
                "arm64",
                'ID=armbian\nID_LIKE="ubuntu debian"\nVERSION_CODENAME=noble\nUBUNTU_CODENAME=noble\n',
            ),
        )
        for base, codename, architecture, release in variants:
            with self.subTest(base=base, architecture=architecture):
                self.release(release)
                self.environment["FCPLCN_TEST_DPKG_ARCH"] = architecture
                self.calls_file.unlink(missing_ok=True)
                result = self.shell(r"""
fcplcn_detect_platform
# Model a clean host independently from the developer's installed tools.
command() {
    if [ "$#" = 2 ] && [ "$1" = -v ] && [ "$2" = docker ]; then return 1; fi
    builtin command "$@"
}
fcplcn_find_python() { return 1; }
fcplcn_root_cmd() { "$FCPLCN_TEST_ROOT_COMMAND" "$@"; }
fcplcn_linux_dependencies
""")
                self.assert_success(result)
                repository = Path(self.environment["FCPLCN_TEST_REPOSITORY"]).read_text()
                self.assertIn("URIs: https://download.docker.com/linux/" + base, repository)
                self.assertIn("Suites: " + codename, repository)
                self.assertIn("Architectures: " + architecture, repository)
                self.assertIn("Signed-By: /etc/apt/keyrings/docker.asc", repository)
                calls = self.calls()
                packages = [
                    call for call in calls if call[:3] == ["root-command", "apt-get", "install"]
                ]
                self.assertTrue(
                    any("python3" in call and "git" in call for call in packages), calls
                )
                self.assertTrue(
                    any(
                        "docker-ce" in call and "docker-compose-plugin" in call for call in packages
                    ),
                    calls,
                )
                self.assertTrue(
                    any(
                        call[:3]
                        in (
                            ["root-command", "service", "docker"],
                            ["root-command", "systemctl", "enable"],
                        )
                        for call in calls
                    ),
                    calls,
                )
                # Every privileged command was captured; no actual package
                # manager, downloader, daemon manager or sudo ran on this host.
                self.assert_no_mutations()

    def test_existing_docker_io_gets_compose_and_continues_bootstrap(self):
        variants = (
            ("debian", "trixie", "amd64", "docker-compose", "2.26.1-4", False),
            ("debian", "trixie", "amd64", "docker-compose", "2.26.1-4", True),
            ("debian", "trixie", "arm64", "docker-compose", "2.26.1-4", False),
            ("ubuntu", "resolute", "arm64", "docker-compose-v2", "2.40.3+ds1-0ubuntu1", False),
            ("debian", "bookworm", "arm64", "docker-compose-plugin", "1:1.29.2-3", False),
        )
        for base, codename, arch, package, candidate, missing_cli in variants:
            with self.subTest(codename=codename, arch=arch, missing_cli=missing_cli):
                identity = f"ID=armbian\nID_LIKE={base}" if arch == "arm64" else f"ID={base}"
                self.release(f"{identity}\nVERSION_CODENAME={codename}\n")
                needs_repo = package == "docker-compose-plugin"
                self.calls_file.unlink(missing_ok=True)
                for artifact in ("FCPLCN_TEST_COMPOSE_INSTALLED", "FCPLCN_TEST_REPOSITORY"):
                    Path(self.environment[artifact]).unlink(missing_ok=True)
                self.environment.update(
                    FCPLCN_TEST_DPKG_ARCH=arch,
                    FCPLCN_TEST_DOCKER_PACKAGE="docker.io",
                    FCPLCN_TEST_COMPOSE="missing",
                    FCPLCN_TEST_DOCKER_WITHOUT_CLI=str(int(missing_cli)),
                    FCPLCN_TEST_APT_CANDIDATES=json.dumps(
                        {
                            "docker-compose" if needs_repo else package: candidate,
                        }
                    ),
                )
                result = self.shell(r"""
command() {
    if [ "$#" = 2 ] && [ "$1" = -v ] && [ "$2" = docker ] &&
        [ "$FCPLCN_TEST_DOCKER_WITHOUT_CLI" = 1 ] && [ ! -f "$FCPLCN_TEST_COMPOSE_INSTALLED" ]; then
        return 1
    fi
    builtin command "$@"
}
fcplcn_find_python() { return 0; }
fcplcn_root_cmd() { "$FCPLCN_TEST_ROOT_COMMAND" "$@"; }
fcplcn_bootstrap hub install 0
""")
                self.assert_success(result)
                calls = self.calls()
                docker_packages = [
                    call
                    for call in calls
                    if call[:3] == ["root-command", "apt-get", "install"] and "python3" not in call
                ]
                expected = [
                    "root-command",
                    "apt-get",
                    "install",
                    "-y",
                    "--no-remove",
                    "--no-install-recommends",
                    package,
                ]
                if missing_cli:
                    expected.append("docker-cli")
                self.assertEqual(docker_packages, [expected], calls)
                self.assertEqual(calls[-1], ["docker", "compose", "version", "--short"])
                repository = Path(self.environment["FCPLCN_TEST_REPOSITORY"])
                self.assertEqual(repository.exists(), needs_repo)
                if needs_repo:
                    self.assertIn("Suites: bookworm", repository.read_text())

    def test_existing_docker_io_and_compatible_compose_skip_package_install(self):
        self.environment["FCPLCN_TEST_DOCKER_PACKAGE"] = "docker.io"
        result = self.shell(r"""
fcplcn_find_python() { return 0; }
fcplcn_root_cmd() { "$FCPLCN_TEST_ROOT_COMMAND" "$@"; }
fcplcn_bootstrap cloud install 0
""")
        self.assert_success(result)
        self.assertFalse(any(call[0] == "root-command" for call in self.calls()), self.calls())

    def test_macos_apple_silicon_dry_run_never_installs_or_opens_desktop(self):
        self.environment.update(FCPLCN_TEST_SYSTEM="Darwin", FCPLCN_TEST_MACHINE="arm64")
        result = self.shell("fcplcn_bootstrap hub install 1")
        self.assert_success(result)
        self.assert_no_mutations()
        self.assertFalse(any(call[0] == "dpkg" for call in self.calls()), self.calls())

    def test_linux_dry_run_never_installs_packages_or_starts_services(self):
        result = self.shell("fcplcn_bootstrap cloud install 1")
        self.assert_success(result)
        self.assert_no_mutations()

    def test_update_bootstrap_checks_existing_tools_without_installing_host_packages(self):
        for system, machine in (("Linux", "x86_64"), ("Darwin", "arm64")):
            with self.subTest(system=system):
                self.environment.update(FCPLCN_TEST_SYSTEM=system, FCPLCN_TEST_MACHINE=machine)
                result = self.shell("""
fcplcn_linux_dependencies() { return 99; }
fcplcn_macos_dependencies() { return 99; }
fcplcn_bootstrap hub update 0
""")
                self.assert_success(result)
        self.assert_no_mutations()

    def test_menu_bootstraps_only_python_with_each_platform_package_manager(self):
        for system, release, expected in (
            (
                "Linux",
                "ID=debian\nVERSION_CODENAME=trixie\n",
                ["root-command", "apt-get", "install", "-y", "ca-certificates", "python3"],
            ),
            (
                "Linux",
                "ID=arch\n",
                [
                    "root-command",
                    "pacman",
                    "-S",
                    "--needed",
                    "--noconfirm",
                    "ca-certificates",
                    "python",
                ],
            ),
            ("Darwin", "", ["brew", "install", "python@3.12"]),
        ):
            with self.subTest(system=system, release=release):
                self.release(release)
                self.environment["FCPLCN_TEST_SYSTEM"] = system
                Path(self.environment["FCPLCN_TEST_PYTHON_INSTALLED"]).unlink(missing_ok=True)
                self.calls_file.unlink(missing_ok=True)
                result = self.shell("""
fcplcn_find_python() { [ -f "$FCPLCN_TEST_PYTHON_INSTALLED" ]; }
fcplcn_root_cmd() { "$FCPLCN_TEST_ROOT_COMMAND" "$@"; }
fcplcn_macos_brew() { return 0; }
fcplcn_prepare_python
""")
                self.assert_success(result)
                calls = self.calls()
                self.assertIn(expected, calls)
                self.assertFalse(
                    any(call[0] == "docker" and call[1] != "context" for call in calls)
                )

    def test_menu_dry_run_without_python_never_installs_it(self):
        result = self.shell("fcplcn_find_python() { return 1; }; fcplcn_prepare_python 1")
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("Python 3.10+", result.stderr)
        self.assert_no_mutations()

    def test_plc_menu_python_preparation_ignores_remote_docker_context(self):
        self.environment.update(DOCKER_CONTEXT="remote", FCPLCN_TEST_ENDPOINT="ssh://remote-server")
        self.assert_success(
            self.shell("fcplcn_find_python() { return 0; }; fcplcn_prepare_python 0")
        )
        self.assertFalse(any(call[0] == "docker" for call in self.calls()))

    def test_update_installs_missing_python_and_git_without_replacing_docker(self):
        self.environment["FCPLCN_TEST_GIT_MISSING"] = "1"
        result = self.shell("""
fcplcn_find_python() { [ -f "$FCPLCN_TEST_PYTHON_INSTALLED" ]; }
fcplcn_root_cmd() { "$FCPLCN_TEST_ROOT_COMMAND" "$@"; }
fcplcn_bootstrap hub update 0
""")
        self.assert_success(result)
        self.assertEqual(
            [call for call in self.calls() if call[0] == "root-command"],
            [
                ["root-command", "apt-get", "update"],
                ["root-command", "apt-get", "install", "-y", "ca-certificates", "python3", "git"],
            ],
        )

    def test_cli_dry_run_does_not_create_a_deployment(self):
        before = sorted(str(path.relative_to(self.home)) for path in self.home.rglob("*"))
        state = self.directory / "deployment"
        for _, action in ACTIONS:
            for role in ("hub", "cloud"):
                with self.subTest(role=role, action=action):
                    result = self.cli(INSTALLER, action, role, "--dry-run", "--dir", str(state))
                    self.assert_success(result)
                    self.assertIn(f"FCPLCn {role}, действие {action}", result.stdout)
                    self.assertNotIn("Выберите пункт", result.stdout)
        self.assert_no_mutations()
        self.assertFalse(state.exists())
        after = sorted(str(path.relative_to(self.home)) for path in self.home.rglob("*"))
        self.assertEqual(after, before)

    def test_32_bit_arm_is_rejected_for_both_roles(self):
        # A 64-bit CPU with a 32-bit userspace is unsupported as well.
        for machine in ("armv7l", "aarch64"):
            self.environment.update(FCPLCN_TEST_MACHINE=machine, FCPLCN_TEST_DPKG_ARCH="armhf")
            for role in ("hub", "cloud"):
                with self.subTest(machine=machine, role=role):
                    result = self.shell("fcplcn_bootstrap " + role + " install 1")
                    self.assertNotEqual(result.returncode, 0, result.stdout + result.stderr)
                    self.assert_no_mutations()

    def test_unsupported_os_and_architecture_fail_before_mutating_host(self):
        for system, machine, dpkg_arch in (
            ("Windows_NT", "x86_64", "amd64"),
            ("Linux", "riscv64", "riscv64"),
        ):
            with self.subTest(system=system, machine=machine):
                self.environment.update(
                    FCPLCN_TEST_SYSTEM=system,
                    FCPLCN_TEST_MACHINE=machine,
                    FCPLCN_TEST_DPKG_ARCH=dpkg_arch,
                )
                result = self.shell("fcplcn_bootstrap hub install 1")
                self.assertNotEqual(result.returncode, 0, result.stdout + result.stderr)
                self.assert_no_mutations()

    def test_remote_docker_host_is_rejected(self):
        for endpoint in ("ssh://other-server", "tcp://192.0.2.10:2376"):
            with self.subTest(endpoint=endpoint):
                self.environment["DOCKER_HOST"] = endpoint
                result = self.shell("fcplcn_require_local_docker")
                self.assertNotEqual(result.returncode, 0, result.stdout + result.stderr)
                self.assert_no_mutations()

    def test_remote_named_docker_context_is_rejected(self):
        self.environment.update(DOCKER_CONTEXT="remote", FCPLCN_TEST_ENDPOINT="ssh://remote-server")
        result = self.shell("fcplcn_require_local_docker")
        self.assertNotEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assert_no_mutations()

    def test_explicit_context_takes_precedence_over_docker_host(self):
        # Docker's actual precedence must also govern the installer guard.
        self.environment.update(
            DOCKER_CONTEXT="remote",
            DOCKER_HOST="unix:///var/run/docker.sock",
            FCPLCN_TEST_ENDPOINT="ssh://remote-server",
        )
        result = self.shell("fcplcn_require_local_docker")
        self.assertNotEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assert_no_mutations()

    def test_local_docker_desktop_socket_is_allowed(self):
        self.environment["FCPLCN_TEST_ENDPOINT"] = "unix:///Users/test/.docker/run/docker.sock"
        result = self.shell("fcplcn_require_local_docker")
        self.assert_success(result)
        self.assert_no_mutations()

    def test_compose_must_support_health_wait_and_override_features(self):
        for version, accepted in (
            ("2.24.3", False),
            ("2.24.4", True),
            ("v2.39.1", True),
            ("3.0.0", True),
        ):
            with self.subTest(version=version):
                self.environment["FCPLCN_TEST_COMPOSE"] = version
                result = self.shell("fcplcn_check_compose")
                self.assertEqual(result.returncode == 0, accepted, result.stdout + result.stderr)
                self.assert_no_mutations()


if __name__ == "__main__":
    unittest.main()
