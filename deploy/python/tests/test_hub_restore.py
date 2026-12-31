## @file test_hub_restore.py
"""Verify the ZIP handoff and service lifecycle without a live installation."""

import contextlib
import hashlib
import io
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from lib.common import DeploymentError
from lib.docker import HUB_RECORDINGS_OVERRIDE
from lib.hub_restore import RECORDINGS, _external_directory, restore_hub_zip


## @brief Model hub container state and recording mounts for portable restore scenarios.
class Hub:
    uses_hub_database = True
    project = "test"
    running = "broker\ndb\nhub"
    failure = None

    ## @brief Initialize a temporary installation and a record of service commands.
    def __init__(self, state):
        self.state = state
        self.commands = []
        self.requests = []

    ## @brief Emulate the Compose query for running and restarting services.
    def output(self, command):
        assert command == ["ps", "--services", "--status", "running", "--status", "restarting"]
        return self.running

    ## @brief Return the hub's default recording volume in Compose format.
    def resolved_config(self):
        mounts = [{"type": "volume", "source": "hub-recordings", "target": RECORDINGS}]
        return {"services": {"hub": {"volumes": mounts}}}

    ## @brief Capture the restore sequence and check temporary override files.
    def compose(self, command, **options):
        if command[0] == "-f":
            assert Path(command[1]).is_file()
            command = command[2:]
        self.commands.append(command)
        if command[0] == "up" and command[-1] == "hub" and self.failure == "start":
            self.failure = None
            raise DeploymentError("Ошибка запуска")
        if command[0] != "run":
            return
        assert command[:-1] == [
            "run",
            "--rm",
            "--no-deps",
            "-T",
            "hub",
            "node",
            "dist/server/backup/cli.js",
        ]
        action = command[-1]
        if action == self.failure:
            return subprocess.CompletedProcess(
                command, 1, b"", "secret-log\nFCPLCn: Неверный пароль".encode()
            )
        stream = options["stdin"]
        request = json.loads(stream.readline())
        digest = hashlib.sha256(stream.read()).hexdigest()
        self.requests.append((request, digest))
        if action == "preview":
            response = {
                "sha256": digest,
                "plcs": 2,
                "cameras": 1,
                "screens": 1,
                "scenes": 4,
                "requiredBytes": 1234567,
                "mqttHost": "hub.local",
                "mqttPort": 1883,
                "recordingsPath": "test",
                "version": "1.2.3",
                "createdAt": "2026-03-03",
                "cloud": True,
            }
        elif action == "restore" and request["sha256"] == digest:
            response = {"ok": True}
        else:
            return subprocess.CompletedProcess(command, 1, b"", "FCPLCn: ZIP изменился".encode())
        return subprocess.CompletedProcess(command, 0, json.dumps(response).encode(), b"")


## @brief Exercise the ZIP handoff and recovery from interrupted service transitions.
class HubRestoreTests(unittest.TestCase):
    ## @brief Provide a disposable archive and hub state for each transfer.
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.stack = Hub(Path(directory.name) / "hub")
        (self.stack.state / "runtime").mkdir(parents=True)
        self.storage = Path(directory.name) / "камеры"
        self.storage.mkdir()
        self.marker = self.storage / ".fcplcn-recordings"
        self.marker.touch()
        self.override = self.stack.state / HUB_RECORDINGS_OVERRIDE
        self.archive = Path(directory.name) / "копия хаба.zip"
        self.archive.write_bytes(b"PK\x03\x04\x00\xff\n" * 100000)
        self.log = io.StringIO()

    ## @brief Supply test credentials and operator answers to the restore flow.
    def restore(self, answers=("да", "ВОССТАНОВИТЬ"), storage="keep"):
        with (
            patch("lib.hub_restore.getpass.getpass", side_effect=["secret-zip", "secret-hub"]),
            patch("lib.hub_restore.choose", return_value=storage),
            patch("builtins.input", side_effect=answers),
            contextlib.redirect_stdout(self.log),
            contextlib.redirect_stderr(self.log),
        ):
            restore_hub_zip(self.stack, self.archive)

    def test_transfer_sends_passwords_only_on_stdin_and_confirms_preview_digest(self):
        self.restore()
        self.assertNotIn("secret", self.log.getvalue() + str(self.stack.commands))
        self.assertIn("ПЛК 2", self.log.getvalue())
        self.assertIn("4/4", self.log.getvalue())
        (preview, digest), (restore, next_digest) = self.stack.requests
        self.assertEqual(digest, hashlib.sha256(self.archive.read_bytes()).hexdigest())
        self.assertEqual(next_digest, digest)
        self.assertEqual(
            preview,
            {
                "password": "secret-zip",
                "adminPassword": "secret-hub",
                "confirm": False,
                "enableRecordings": False,
            },
        )
        self.assertEqual(
            restore, {**preview, "confirm": True, "enableRecordings": True, "sha256": digest}
        )
        self.assertEqual(self.stack.commands[0], ["stop", "--timeout", "60", "hub"])
        self.assertEqual(self.stack.commands[1][-2:], ["db", "broker"])
        self.assertEqual(self.stack.commands[-1][-1], "hub")

    def test_external_disk_keeps_files_and_recreates_hub_with_bind_mount(self):
        self.restore((str(self.storage), "да", "ВОССТАНОВИТЬ"), "disk")
        service = json.loads(self.override.read_text())["services"]["hub"]
        self.assertEqual(
            service["volumes"],
            [
                {
                    "type": "bind",
                    "target": RECORDINGS,
                    "source": str(self.storage.resolve()),
                    "bind": {"create_host_path": False},
                }
            ],
        )
        self.assertIn("--force-recreate", self.stack.commands[-1])
        self.assertEqual(list(self.storage.iterdir()), [self.marker])

    def test_storage_changes_rolled_back_on_cancel_restore_or_start_failure(self):
        previous = {"services": {"hub": {"volumes": []}}}
        self.override.write_text(json.dumps(previous))
        for failure in ("cancel", "restore", "start"):
            with self.subTest(failure=failure):
                self.stack.failure = failure
                if failure == "cancel":
                    self.restore((str(self.storage), "нет", ""), "disk")
                else:
                    with self.assertRaises(DeploymentError):
                        self.restore((str(self.storage), "нет", "ВОССТАНОВИТЬ"), "disk")
                self.assertEqual(json.loads(self.override.read_text()), previous)
                self.assertEqual(self.stack.commands[-1][-1], "hub")
                self.assertEqual(list(self.storage.iterdir()), [self.marker])

    def test_no_service_directories_sockets_missing_disks_or_symlink_markers(self):
        for path in (
            self.stack.state,
            self.stack.state / "runtime",
            Path("/"),
            Path("/var/run"),
            Path(__file__).parent,
            self.storage / "missing",
        ):
            with self.subTest(path=path), self.assertRaises(DeploymentError):
                _external_directory(self.stack, str(path))
        self.assertFalse((self.storage / "missing").exists())
        (self.storage / "docker.sock").touch()
        with self.assertRaises(DeploymentError):
            _external_directory(self.stack, str(self.storage))
        (self.storage / "docker.sock").unlink()
        self.marker.unlink()
        with self.assertRaises(DeploymentError):
            _external_directory(self.stack, str(self.storage))
        self.marker.symlink_to(self.archive)
        with self.assertRaises(DeploymentError):
            _external_directory(self.stack, str(self.storage))

    def test_cancel_does_not_send_restore_and_restarts_hub(self):
        self.restore(("", "нет"))
        self.assertEqual(len(self.stack.requests), 1)
        self.assertEqual(self.stack.commands[-1][0], "up")
        self.assertEqual(self.stack.commands[-1][-1], "hub")

    def test_early_failure_or_rejected_restore_restarts_hub_and_hides_docker_log(self):
        for operation in ("preview", "restore"):
            with self.subTest(operation=operation):
                self.stack.failure = operation
                with self.assertRaisesRegex(DeploymentError, "^Неверный пароль$"):
                    self.restore()
                self.assertNotIn("secret", self.log.getvalue())
                self.assertEqual(self.stack.commands[-1][0], "up")
                self.assertEqual(self.stack.commands[-1][-1], "hub")

    def test_stopped_hub_remains_stopped_after_cancel(self):
        self.stack.running = "broker"
        self.restore(("", ""))
        self.assertEqual(self.stack.commands[-1], ["stop", "--timeout", "60", "db"])

    def test_changed_archive_between_requests_is_rejected(self):
        ## @brief Replace the archive during confirmation to simulate a changed backup.
        def answer(prompt):
            if "ВОССТАНОВИТЬ" in prompt:
                self.archive.write_bytes(b"changed")
                return "ВОССТАНОВИТЬ"
            return ""

        with self.assertRaisesRegex(DeploymentError, "ZIP изменился"):
            self.restore(answer)
        self.assertEqual(self.stack.commands[-1][-1], "hub")


if __name__ == "__main__":
    unittest.main()
