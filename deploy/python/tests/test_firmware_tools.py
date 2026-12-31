## @file test_firmware_tools.py
"""Verify ESP32-S3 tooling installation without modifying the host."""

from __future__ import annotations

from contextlib import redirect_stderr, redirect_stdout
from io import StringIO
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch


sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from lib import firmware_tools
from lib.common import DeploymentError


## @brief Model package, Git and SDK commands and retain the sequence for assertions.
class FixtureRunner:
    ## @brief Initialize simulated dependency availability and invocation history.
    def __init__(self):
        self.calls = []
        self.packages = set(firmware_tools._APT_PACKAGES)
        self.formulas = set(firmware_tools._BREW_FORMULAS)
        self.sdk_installed = False
        self.esptool_installed = False
        self.git_head = firmware_tools._SDK_REVISION
        self.build_environment = None
        self.sdk_submodules = ""

    ## @brief Record a tool invocation and synthesize the configured host response.
    def run(self, arguments, **options):
        command = tuple(str(arg) for arg in arguments)
        executable = Path(command[0]).name
        self.calls.append(command)
        output, status = "", 0
        if command == ("dpkg", "--print-architecture"):
            output = "arm64"
        elif executable == "dpkg-query":
            output = "\n".join(f"{package} installed" for package in self.packages)
        elif executable == "brew" and command[1] == "list":
            output = "\n".join(f"{formula} 1.0" for formula in self.formulas)
        elif command[:2] == ("git", "clone"):
            checkout = Path(command[-1])
            checkout.mkdir()
            for name in ("install.sh", "export.sh"):
                (checkout / name).touch()
        elif executable == "git" and "rev-parse" in command:
            output = self.git_head
        elif executable == "git" and "status" in command:
            output = self.sdk_submodules
        elif executable == "git" and "update" in command:
            self.sdk_submodules = self.sdk_submodules.replace("\n-", "\n ")
        elif executable == "bash" and firmware_tools._SDK_CHECK in command:
            status = 0 if self.sdk_installed else 1
            output = "cmake version 3.25.0\nESP-IDF v6.1"
            self.build_environment = options["env"].copy()
        elif executable == "bash" and command[-1] == "esp32s3":
            self.sdk_installed = True
        elif command[1:3] == ("-m", "venv"):
            venv_python = Path(command[-1]) / "bin/python"
            venv_python.parent.mkdir(parents=True)
            venv_python.touch()
        elif command[1:3] == ("-m", "pip") and "install" in command:
            if "--no-index" in command:
                status = 0 if self.esptool_installed else 1
            else:
                self.esptool_installed = True
        if status and options.get("check", True):
            raise DeploymentError(f"Unexpected failure: {command}")
        return subprocess.CompletedProcess(command, status, stdout=output.encode(), stderr=b"")

    ## @brief Return decoded stdout from a simulated installer command.
    def output(self, arguments, **options):
        return self.run(arguments, **options).stdout.decode()


## @brief Check reuse and repair of toolchains on supported development hosts.
class FirmwareToolsTests(unittest.TestCase):
    ## @brief Create an isolated project and SDK tree for the simulated host.
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        root = Path(temporary.name).resolve()
        self.source = root / "исходники FCPLCn"
        self.sdk = root / "esp" / "esp-idf"
        self.release = root / "os-release"
        self.release.write_text('ID=armbian\nID_LIKE="debian ubuntu"\n', encoding="utf-8")
        for file in ("firmware/CMakeLists.txt", "tools/esp/requirements.lock.txt"):
            path = self.source / file
            path.parent.mkdir(parents=True, exist_ok=True)
            path.touch()
        self.runner = FixtureRunner()
        patches = (
            patch.object(firmware_tools, "Runner", return_value=self.runner),
            patch.object(firmware_tools.os, "geteuid", return_value=1000),
            patch.object(firmware_tools.platform, "system", return_value="Linux"),
            patch.object(firmware_tools.platform, "machine", return_value="aarch64"),
            patch.object(
                firmware_tools.shutil, "which", side_effect=lambda name, **_: f"/usr/bin/{name}"
            ),
            patch.dict(
                os.environ,
                {"ESP_IDF_SDK_DIR": str(self.sdk), "FCPLCN_OS_RELEASE_FILE": str(self.release)},
            ),
        )
        for mock in patches:
            mock.start()
            self.addCleanup(mock.stop)

    def test_linux_installs_only_missing_packages_and_reuses_all_tools(self):
        self.runner.packages.remove("ninja-build")
        with redirect_stdout(StringIO()):
            firmware_tools.install_tools(self.source)
        self.assertIn(
            (
                "sudo",
                "apt-get",
                "install",
                "-y",
                "--no-remove",
                "--no-install-recommends",
                "ninja-build",
            ),
            self.runner.calls,
        )
        clone = next(call for call in self.runner.calls if call[:2] == ("git", "clone"))
        self.assertIn("v6.1", clone)
        self.assertIn("--no-recurse-submodules", clone)
        self.assertTrue((self.sdk / "export.sh").is_file())
        self.assertIn(("/bin/bash", str(self.sdk / "install.sh"), "esp32s3"), self.runner.calls)
        self.assertIn((str(self.source / "tools/esp/esptool"), "version"), self.runner.calls)
        self.assertTrue(self.runner.esptool_installed)
        self.assertFalse(any("docker" in call[0] for call in self.runner.calls))

        self.runner.packages.add("ninja-build")
        self.runner.calls.clear()
        with redirect_stdout(StringIO()):
            firmware_tools.install_tools(self.source)
        for call in self.runner.calls:
            self.assertNotEqual(call[0], "sudo")
            self.assertNotEqual(call[:2], ("git", "clone"))
            if "install" in call:
                self.assertIn("--no-index", call)
            self.assertNotIn(str(self.sdk / "install.sh"), call)
        self.assertEqual(self.runner.build_environment["ESP_IDF_SDK_DIR"], str(self.sdk))

    def test_macos_uses_architecture_specific_homebrew(self):
        self.runner.formulas.remove("cmake")
        with patch.object(firmware_tools.platform, "system", return_value="Darwin"):
            for machine, prefix in (("arm64", "/opt/homebrew"), ("x86_64", "/usr/local")):
                with (
                    self.subTest(machine=machine),
                    patch.object(firmware_tools.platform, "machine", return_value=machine),
                    redirect_stdout(StringIO()),
                ):
                    firmware_tools.install_tools(self.source)
                    self.assertTrue(
                        self.runner.build_environment["PATH"].startswith(
                            f"{prefix}/opt/python@3.12/libexec/bin:{prefix}/bin:"
                        )
                    )
        self.assertIn(("/usr/bin/brew", "install", "cmake"), self.runner.calls)
        self.assertFalse(any(call[0] == "sudo" for call in self.runner.calls))

    def test_rejects_an_existing_sdk_at_a_different_revision_without_replacing_it(self):
        self.sdk.mkdir(parents=True)
        existing_file = self.sdk / "my-settings"
        existing_file.write_text("custom", encoding="utf-8")
        self.runner.git_head = "a" * 40
        with (
            redirect_stdout(StringIO()),
            redirect_stderr(StringIO()),
            self.assertRaisesRegex(DeploymentError, "ESP_IDF_SDK_DIR"),
        ):
            firmware_tools.install_tools(self.source)
        self.assertEqual(existing_file.read_text(encoding="utf-8"), "custom")
        self.assertFalse(any(call[:2] == ("git", "clone") for call in self.runner.calls))

    def test_existing_sdk_initializes_only_missing_submodules(self):
        self.sdk.mkdir(parents=True)
        for name in ("install.sh", "export.sh"):
            (self.sdk / name).touch()
        self.runner.sdk_submodules = (
            f"+{'a' * 40} components/local-change (heads/custom)\n"
            f"-{'b' * 40} components/missing\n"
            f" {'c' * 40} components/vendor (heads/main)\n"
            f"-{'d' * 40} components/vendor/nested\n"
        )
        with redirect_stdout(StringIO()):
            firmware_tools.install_tools(self.source)
        updates = [call for call in self.runner.calls if call[0] == "git" and "update" in call]
        self.assertEqual(
            updates,
            [
                (
                    "git",
                    "-C",
                    str(self.sdk),
                    "submodule",
                    "update",
                    "--init",
                    "--recursive",
                    "--checkout",
                    "--",
                    "components/missing",
                ),
                (
                    "git",
                    "-C",
                    str(self.sdk / "components/vendor"),
                    "submodule",
                    "update",
                    "--init",
                    "--recursive",
                    "--checkout",
                    "--",
                    "nested",
                ),
            ],
        )

    def test_existing_sdk_with_conflicted_submodule_is_preserved(self):
        self.sdk.mkdir(parents=True)
        for name in ("install.sh", "export.sh"):
            (self.sdk / name).touch()
        self.runner.sdk_submodules = (
            f"-{'a' * 40} components/missing\nU{'b' * 40} components/conflict\n"
        )
        with redirect_stdout(StringIO()), redirect_stderr(StringIO()):
            with self.assertRaisesRegex(DeploymentError, "конфликты"):
                firmware_tools.install_tools(self.source)
        self.assertFalse(any("update" in call for call in self.runner.calls))

    def test_filesystem_failure_is_reported_as_deployment_error(self):
        error = PermissionError(13, "Permission denied", str(self.sdk))
        with patch.object(firmware_tools, "_prepare_sdk", side_effect=error):
            with redirect_stdout(StringIO()), redirect_stderr(StringIO()):
                with self.assertRaisesRegex(DeploymentError, "Permission denied"):
                    firmware_tools.install_tools(self.source)

    def test_refuses_root_before_running_commands(self):
        with (
            patch.object(firmware_tools.os, "geteuid", return_value=0),
            redirect_stdout(StringIO()),
            redirect_stderr(StringIO()),
        ):
            with self.assertRaisesRegex(DeploymentError, "обычного пользователя"):
                firmware_tools.install_tools(self.source)
        self.assertEqual(self.runner.calls, [])


if __name__ == "__main__":
    unittest.main()
