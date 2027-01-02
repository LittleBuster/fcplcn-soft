## @file test_firmware_operations.py
# @brief Test profile selection and verified firmware writes without a connected PLC.
import hashlib
import json
import os
import sys
import unittest
from contextlib import ExitStack, redirect_stderr, redirect_stdout
from io import StringIO
from pathlib import Path
from subprocess import CompletedProcess
from tempfile import TemporaryDirectory
from types import SimpleNamespace
from unittest.mock import MagicMock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from lib.common import DeploymentError
from lib.firmware_operations import build_firmware, flash_firmware


## @brief Check staged firmware segments, USB arguments and cancellation behavior.
class FirmwareOperationsTests(unittest.TestCase):
    ## @brief Assemble a synthetic ESP32-S3 bundle and intercept all tool invocations.
    def setUp(self):
        temporary = TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.source = Path(temporary.name).resolve()
        self.bundle = self.source / "firmware/dist/universal"
        self.bundle.mkdir(parents=True)
        python = self.source / "tools/esp/.venv/bin/python"
        python.parent.mkdir(parents=True)
        python.touch(mode=0o700)
        (self.source / "config").mkdir()
        self.write_json(self.source / "config/product.json", {"name": "FCPLCn"})
        self.segments = {
            "bootloader": ("0x0", "bootloader/bootloader.bin"),
            "partition-table": ("0x8000", "partition_table/partition-table.bin"),
            "otadata": ("0xf000", "ota_data_initial.bin"),
            "app": ("0x20000", "FCPLCn.bin"),
        }
        self.profile = {
            "schemaVersion": 1,
            "product": "FCPLCn",
            "target": "esp32s3",
            "bootBoardId": "",
            "boardProfileMode": "setup",
        }
        self.manifest = {
            **{
                key: {"offset": offset, "file": name, "encrypted": "false"}
                for key, (offset, name) in self.segments.items()
            },
            "flash_files": dict(self.segments.values()),
            "extra_esptool_args": {"chip": "esp32s3"},
            "write_flash_args": [
                "--flash-mode",
                "dio",
                "--flash-size",
                "16MB",
                "--flash-freq",
                "80m",
            ],
        }
        for key, (_, name) in self.segments.items():
            path = self.bundle / name
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(key.encode())
        (self.bundle / "FCPLCn-full.bin").write_bytes(b"merged image")
        self.write_package_metadata()
        self.output = StringIO()
        stack = ExitStack()
        self.addCleanup(stack.close)
        self.runner = stack.enter_context(patch("lib.firmware_operations.Runner")).return_value
        self.runner.run.return_value = CompletedProcess([], 0)
        self.board = {"device": "/dev/ttyUSB0", "vid": 0x303A, "pid": 0x1001, "serial": "A"}
        self.runner.output.return_value = json.dumps([self.board])
        self.tty = stack.enter_context(
            patch("lib.firmware_operations.sys.stdin.isatty", return_value=False)
        )
        stack.enter_context(patch.dict(os.environ, {"TERM": "dumb"}, clear=True))
        stack.enter_context(redirect_stdout(self.output))
        stack.enter_context(redirect_stderr(StringIO()))

    ## @brief Serialize a fixture manifest as UTF-8.
    @staticmethod
    def write_json(path, value):
        path.write_text(json.dumps(value), encoding="utf-8")

    ## @brief Refresh the profile, flash manifest and checksums for the staged files.
    def write_package_metadata(self):
        self.write_json(self.bundle / "firmware-profile.json", self.profile)
        self.write_json(self.bundle / "flasher_args.json", self.manifest)
        lines = []
        for path in sorted(self.bundle.rglob("*")):
            if path.name != "SHA256SUMS" and path.is_file():
                lines.append(
                    f"{hashlib.sha256(path.read_bytes()).hexdigest()}  "
                    f"{path.relative_to(self.bundle).as_posix()}\n"
                )
        (self.bundle / "SHA256SUMS").write_text("".join(lines), encoding="ascii")

    def test_build_defaults_to_universal_and_clears_an_inherited_profile(self):
        with patch.dict(os.environ, {"FCPLCN_BOARD_PROFILE": "kincony-b8"}):
            build_firmware(self.source, None)
        arguments, keyword = self.runner.run.call_args
        self.assertEqual(arguments[0], [self.source / "tools/firmware/build-base"])
        self.assertEqual(keyword["env"]["FCPLCN_BOARD_PROFILE"], "")
        self.assertIn(str(self.bundle), self.output.getvalue())

    def test_build_uses_profile_selection_in_a_terminal(self):
        self.tty.return_value = True
        with patch("lib.firmware_operations.choose", return_value="kincony-b8") as choose:
            build_firmware(self.source, None)
        self.assertIn("kincony-b8", {entry[2] for entry in choose.call_args.args[1].values()})
        self.assertEqual(
            self.runner.run.call_args.kwargs["env"]["FCPLCN_BOARD_PROFILE"], "kincony-b8"
        )

    def test_windows_build_uses_native_idf_and_verified_profile_packaging(self):
        sdk = self.source / "sdk/tools/idf.py"
        sdk.parent.mkdir(parents=True)
        sdk.touch()
        for profile in ("universal", "waveshare-lcd-4", "kincony-b16"):
            with self.subTest(profile=profile):
                self.runner.run.reset_mock()
                build = self.source / "build" / profile
                with (
                    patch("lib.firmware_operations.platform.system", return_value="Windows"),
                    patch.dict(
                        os.environ,
                        {
                            "ESP_IDF_SDK_DIR": str(sdk.parent.parent),
                            "FCPLCN_BASE_BUILD_DIR": str(build),
                        },
                    ),
                ):
                    build_firmware(self.source, profile)
                compile_call, merge_call, package_call = self.runner.run.call_args_list
                command = [sys.executable, sdk, "-C", self.source / "firmware", "-B", build]
                fixed_profile = "" if profile == "universal" else profile
                options = [f"-DFCPLCN_BOOT_BOARD_ID={fixed_profile}"]
                if profile in ("universal", "waveshare-lcd-4"):
                    options += [f"-DSDKCONFIG={(build / 'sdkconfig').as_posix()}"]
                self.assertEqual(
                    compile_call.args[0],
                    [
                        sys.executable,
                        self.source / "firmware/tools/build_with_retry.py",
                        *command,
                        *options,
                        "build",
                    ],
                )
                self.assertEqual(
                    merge_call.args[0], [*command, "merge-bin", "-o", "FCPLCn-full.bin"]
                )
                mode = ["--setup"] if not fixed_profile else ["--board-id", profile]
                self.assertEqual(
                    package_call.args[0],
                    [
                        sys.executable,
                        self.source / "firmware/tools/package.py",
                        build,
                        self.bundle.with_name(profile),
                        *mode,
                    ],
                )
                self.assertTrue(
                    all(
                        call.kwargs["env"]["FCPLCN_BOARD_PROFILE"] == fixed_profile
                        for call in self.runner.run.call_args_list
                    )
                )

    def test_windows_flash_uses_local_virtual_environment_and_com_with_checked_segments(self):
        python = self.source / "tools/esp/.venv/Scripts/python.exe"
        python.parent.mkdir(parents=True)
        python.touch(mode=0o700)
        self.runner.output.return_value = json.dumps([dict(self.board, device="COM12")])
        with patch("lib.firmware_operations.platform.system", return_value="Windows"):
            flash_firmware(self.source, "universal", "COM12", True, baud=921600)
        arguments = self.runner.run.call_args.args[0]
        self.assertEqual(
            arguments[:9],
            [python, "-m", "esptool", "--chip", "esp32s3", "--port", "COM12", "--baud", "921600"],
        )
        self.assertNotIn("--erase-all", arguments)
        self.assertNotIn("--force", arguments)
        self.assertIn("write-flash", arguments)

    def test_write_only_supported_segments_after_confirmation(self):
        self.tty.return_value = True
        staged = []

        ## @brief Model a concurrent rebuild while the operator confirms the write.
        def mutate_after_verification(_):
            (self.bundle / "FCPLCn.bin").write_bytes(b"another build")
            return "да"

        ## @brief Check the USB write arguments and segment pairs without opening a device.
        def write(arguments, **_):
            self.assertEqual(
                arguments[1:8],
                ["-m", "esptool", "--chip", "esp32s3", "--port", "/dev/ttyUSB0", "--before"],
            )
            self.assertNotIn("--erase-all", arguments)
            self.assertNotIn("--force", arguments)
            segment_arguments = arguments[arguments.index("write-flash") + 7 :]
            write_pairs = list(zip(segment_arguments[::2], segment_arguments[1::2]))
            self.assertEqual(
                [offset for offset, _ in write_pairs],
                [offset for offset, _ in self.segments.values()],
            )
            for (key, (_, name)), (_, file) in zip(self.segments.items(), write_pairs):
                self.assertEqual(file.read_bytes(), key.encode())
                self.assertFalse(file.is_relative_to(self.bundle))
                self.assertTrue(str(file).endswith(name))
                staged.append(file)
            return CompletedProcess(arguments, 0)

        self.runner.run.side_effect = write
        with patch("builtins.input", side_effect=mutate_after_verification):
            flash_firmware(self.source, "universal", "/dev/ttyUSB0", False)
        self.assertEqual(len(staged), 4)
        self.assertTrue(all(not path.exists() for path in staged))
        self.assertIn("перезапустит ПЛК", self.output.getvalue())
        self.assertEqual(self.runner.output.call_count, 2)

    def test_non_interactive_write_requires_profile_and_explicit_consent(self):
        for profile, yes, message in ((None, True, "--profile"), ("universal", False, "--yes")):
            with (
                self.subTest(profile=profile, yes=yes),
                self.assertRaisesRegex(DeploymentError, message),
            ):
                flash_firmware(self.source, profile, "/dev/ttyUSB0", yes)
        self.runner.run.assert_not_called()
        self.runner.output.assert_not_called()

    def test_explicit_flash_baud_is_passed_to_esptool(self):
        flash_firmware(self.source, "universal", "/dev/ttyUSB0", True, baud=460800)
        arguments = self.runner.run.call_args.args[0]
        self.assertEqual(
            arguments[arguments.index("--port") + 1 : arguments.index("--before")],
            ["/dev/ttyUSB0", "--baud", "460800"],
        )
        self.runner.run.assert_called_once()
        self.assertNotIn("Повторяю", self.output.getvalue())

    def test_republished_bundle_requires_flasher_to_refresh_its_selection(self):
        manifest = self.bundle / "SHA256SUMS"
        os.environ["FCPLCN_FLASH_BUNDLE_SHA256"] = hashlib.sha256(manifest.read_bytes()).hexdigest()
        (self.bundle / "FCPLCn.bin").write_bytes(b"another build for this profile")
        self.write_package_metadata()
        with self.assertRaisesRegex(DeploymentError, "Комплект прошивки изменился"):
            flash_firmware(self.source, "universal", "/dev/ttyUSB0", True)
        self.runner.run.assert_not_called()
        self.runner.output.assert_not_called()

        os.environ["FCPLCN_FLASH_BUNDLE_SHA256"] = hashlib.sha256(manifest.read_bytes()).hexdigest()
        flash_firmware(self.source, "universal", "/dev/ttyUSB0", True)
        self.runner.run.assert_called_once()

    def test_flasher_selection_must_match_before_first_write(self):
        os.environ["FCPLCN_FLASH_PORT_IDENTITY"] = json.dumps(
            {"path": "/dev/ttyUSB0", "serialNumber": "A", "vendorId": "303a", "productId": "1001"}
        )
        for ports in (
            [],
            [self.board, self.board],
            [dict(self.board, serial="B")],
            [dict(self.board, serial=None)],
            [dict(self.board, vid=0x10C4)],
            [dict(self.board, pid=0x1002)],
            [dict(self.board, device="/dev/ttyUSB1")],
        ):
            with (
                self.subTest(ports=ports),
                self.assertRaisesRegex(DeploymentError, "Выберите плату"),
            ):
                self.runner.output.return_value = json.dumps(ports)
                flash_firmware(self.source, "universal", "/dev/ttyUSB0", True, baud=115200)
        self.runner.run.assert_not_called()

    def test_malformed_or_wrong_flasher_selection_never_falls_back_to_port_path(self):
        for identity in (
            "",
            "[]",
            '{"path":"/dev/ttyUSB1"}',
            '{"path":"/dev/ttyUSB0","vendorId":"?"}',
        ):
            with (
                self.subTest(identity=identity),
                self.assertRaisesRegex(DeploymentError, "Выберите плату"),
            ):
                os.environ["FCPLCN_FLASH_PORT_IDENTITY"] = identity
                flash_firmware(self.source, "universal", "/dev/ttyUSB0", True)
        self.runner.run.assert_not_called()

    def test_macos_callout_and_dialin_names_match_one_selected_usb_board(self):
        os.environ["FCPLCN_FLASH_PORT_IDENTITY"] = json.dumps(
            {
                "path": "/dev/tty.usbmodem1",
                "locationId": "01120000",
                "vendorId": "303A",
                "productId": "0001",
            }
        )
        board = dict(self.board, device="/dev/cu.usbmodem1", location="1-1.2", pid=1, serial=None)
        self.runner.output.side_effect = [
            json.dumps([board]),
            json.dumps([dict(board, location="1-1.3")]),
        ]
        self.runner.run.return_value = CompletedProcess([], 2)
        with self.assertRaisesRegex(DeploymentError, "Выберите плату"):
            flash_firmware(self.source, "universal", "/dev/cu.usbmodem1", True, baud=460800)
        self.runner.run.assert_called_once()

    def test_macos_reused_serial_does_not_override_selected_usb_location(self):
        device = "/dev/cu.usbserial-A"
        os.environ["FCPLCN_FLASH_PORT_IDENTITY"] = json.dumps(
            {
                "path": device,
                "locationId": "81120000",
                "vendorId": "303A",
                "productId": "1001",
                "serialNumber": "A",
            }
        )
        for location in ("129-1.3", None):
            with self.subTest(location=location):
                self.runner.output.return_value = json.dumps(
                    [dict(self.board, device=device, location=location)]
                )
                with self.assertRaisesRegex(DeploymentError, "Выберите плату"):
                    flash_firmware(self.source, "universal", device, True, baud=115200)
                self.runner.run.assert_not_called()
        self.runner.output.return_value = json.dumps(
            [dict(self.board, device=device, location="129-1.2")]
        )
        flash_firmware(self.source, "universal", device, True, baud=115200)
        self.runner.run.assert_called_once()

    def test_reassigned_port_stops_flasher_and_standalone_retries(self):
        for selection in (None, {"path": "/dev/ttyUSB0", "serialNumber": "A"}):
            with self.subTest(selection=selection):
                if selection:
                    os.environ["FCPLCN_FLASH_PORT_IDENTITY"] = json.dumps(selection)
                self.runner.run.reset_mock()
                self.runner.output.return_value = json.dumps([self.board])

                ## @brief Reassign the port between esptool attempts.
                def replace_board(*args, **kwargs):
                    self.runner.output.return_value = json.dumps([dict(self.board, serial="B")])
                    return CompletedProcess([], 2)

                self.runner.run.side_effect = replace_board
                with self.assertRaisesRegex(DeploymentError, "Выберите плату"):
                    flash_firmware(self.source, "universal", "/dev/ttyUSB0", True, baud=460800)
                self.runner.run.assert_called_once()
        self.assertNotIn("Повторяю", self.output.getvalue())

    def test_automatic_selection_detects_a_swap_during_confirmation(self):
        self.tty.return_value = True
        self.runner.output.side_effect = [
            json.dumps([self.board]),
            json.dumps([dict(self.board, serial="B")]),
        ]
        with (
            patch("builtins.input", return_value="да"),
            self.assertRaisesRegex(DeploymentError, "Выберите плату"),
        ):
            flash_firmware(self.source, "universal", None, False)
        self.runner.run.assert_not_called()

    def test_retry_rejects_new_usb_metadata_even_when_no_serial_was_known(self):
        board = dict(self.board, serial=None, location="1-2")
        for selected in (False, True):
            for key, value in (
                ("serial", "PLC-B"),
                ("vid", 0x303A),
                ("pid", 1),
                ("location", "1-2"),
            ):
                with self.subTest(flasher=selected, changed=key):
                    if selected:
                        os.environ["FCPLCN_FLASH_PORT_IDENTITY"] = json.dumps(
                            {"path": board["device"]}
                        )
                    original = dict(board, **{key: None})
                    changed = dict(original, **{key: value})
                    scans = [original, changed] if selected else [original, original, changed]
                    self.runner.output.side_effect = [json.dumps([scan]) for scan in scans]
                    self.runner.run.reset_mock()
                    self.runner.run.side_effect = [CompletedProcess([], 2), CompletedProcess([], 0)]
                    with self.assertRaisesRegex(DeploymentError, "Выберите плату"):
                        flash_firmware(self.source, "universal", board["device"], True, baud=460800)
                    self.runner.run.assert_called_once()
        self.assertNotIn("Повторяю", self.output.getvalue())

    def test_windows_instance_id_is_verified_as_a_live_com_mapping_on_each_attempt(self):
        pnp = r"USB\VID_1A86&PID_7523\5&11653D88&0&2"
        selection = {
            "path": "COM3",
            "vendorId": "1A86",
            "productId": "7523",
            "serialNumber": "5&11653D88&0&2",
            "pnpId": pnp,
        }
        os.environ["FCPLCN_FLASH_PORT_IDENTITY"] = json.dumps(selection)
        board = dict(self.board, device="COM3", vid=0x1A86, pid=0x7523, serial="", location="1-2")
        registry = MagicMock()
        dll = MagicMock()
        locate = dll.cfgmgr32.CM_Locate_DevNodeW
        locate.return_value = 0
        with (
            patch.dict(sys.modules, {"winreg": registry}),
            patch("ctypes.windll", dll, create=True),
            patch("sys.platform", "win32"),
        ):
            # Node exposes a generated USB instance suffix. pyserial has no hardware serial.
            self.runner.output.side_effect = [
                json.dumps([board]),
                json.dumps([dict(board, serial=None)]),
            ]
            self.runner.run.side_effect = [CompletedProcess([], 2), CompletedProcess([], 0)]
            registry.QueryValueEx.return_value = ("COM3", 1)
            flash_firmware(self.source, "universal", "COM3", True, baud=460800)
            self.assertEqual(self.runner.run.call_count, 2)
            self.assertEqual(locate.call_count, 2)
            self.assertIn(pnp, registry.OpenKey.call_args.args[1])

            self.runner.run.reset_mock()
            self.runner.output.side_effect = None
            self.runner.output.return_value = json.dumps([board])
            self.runner.run.side_effect = [CompletedProcess([], 2), CompletedProcess([], 0)]
            registry.QueryValueEx.side_effect = [("COM3", 1), ("COM4", 1)]
            with self.assertRaisesRegex(DeploymentError, "Выберите плату"):
                flash_firmware(self.source, "universal", "COM3", True, baud=460800)
            self.runner.run.assert_called_once()

            self.runner.run.reset_mock()
            locate.return_value = 1  # Unplugged device, stale registry entry.
            registry.QueryValueEx.side_effect = None
            with self.assertRaisesRegex(DeploymentError, "Выберите плату"):
                flash_firmware(self.source, "universal", "COM3", True)
            locate.return_value = 0
            for other in (dict(board, serial="PLC-B"), dict(board, pid=0x7524)):
                self.runner.output.return_value = json.dumps([other])
                with self.assertRaisesRegex(DeploymentError, "Выберите плату"):
                    flash_firmware(self.source, "universal", "COM3", True)
            self.runner.run.assert_not_called()

    def test_linux_wch_ports_are_enumerated_from_sysfs_without_duplicates(self):
        from lib.firmware_ports import list_ports

        device = "/dev/ttyWCH0"
        board = SimpleNamespace(
            device=device,
            vid=0x1A86,
            pid=0x7523,
            serial_number=None,
            location="1-2",
            description="CH340",
        )
        comports = MagicMock(return_value=[])
        sysfs = MagicMock(return_value=board)
        modules = {
            "serial.tools.list_ports": SimpleNamespace(comports=comports),
            "serial.tools.list_ports_linux": SimpleNamespace(SysFS=sysfs),
        }
        with (
            patch.dict(sys.modules, modules),
            patch("sys.platform", "linux"),
            patch.object(Path, "glob", return_value=[Path(device)]),
            patch.object(Path, "is_symlink", return_value=False),
            patch.object(Path, "is_char_device", return_value=True),
        ):
            ports = list_ports()
            self.assertEqual(len(ports), 1)
            self.assertEqual(ports[0]["location"], "1-2")
            sysfs.assert_called_once_with(device)
            comports.return_value = [board]
            self.assertEqual(list_ports(), ports)
            sysfs.assert_called_once()
            comports.return_value = []
            sysfs.side_effect = FileNotFoundError
            self.assertEqual(list_ports(), [])

        self.runner.output.return_value = json.dumps(ports)
        flash_firmware(self.source, "universal", device, True)
        os.environ["FCPLCN_FLASH_PORT_IDENTITY"] = json.dumps(
            {"path": device, "vendorId": "1a86", "productId": "7523"}
        )
        flash_firmware(self.source, "universal", device, True)
        self.assertEqual(self.runner.run.call_count, 2)

    def test_flash_retry_reuses_verified_staged_segments_and_prior_confirmation(self):
        self.tty.return_value = True
        commands = []
        for_retry = "FCPLCn: Запись на 460800 бод не удалась. Повторяю на 115200 бод."

        ## @brief Check the USB write arguments and segment pairs without opening a device.
        def write(arguments, **kwargs):
            commands.append(tuple(arguments))
            self.assertFalse(kwargs["check"])
            self.assertEqual(arguments[arguments.index("--port") + 1], "/dev/ttyUSB0")
            self.assertNotIn("--erase-all", arguments)
            self.assertNotIn("--force", arguments)
            segment_arguments = arguments[arguments.index("write-flash") + 7 :]
            for (key, (address, _)), (offset, file) in zip(
                self.segments.items(), zip(segment_arguments[::2], segment_arguments[1::2])
            ):
                self.assertEqual(offset, address)
                self.assertEqual(file.read_bytes(), key.encode())
                self.assertFalse(file.is_relative_to(self.bundle))
            if len(commands) == 1:
                self.assertEqual(arguments[arguments.index("--baud") + 1], "460800")
                (self.bundle / "FCPLCn.bin").write_bytes(b"new image during first write")
                self.write_package_metadata()
                return CompletedProcess(arguments, 2)
            self.assertEqual(arguments[arguments.index("--baud") + 1], "115200")
            self.assertIn(for_retry, self.output.getvalue())
            return CompletedProcess(arguments, 0)

        self.runner.run.side_effect = write
        with patch("builtins.input", return_value="да") as confirm:
            flash_firmware(self.source, "universal", "/dev/ttyUSB0", False, baud=460800)
        confirm.assert_called_once()
        self.assertEqual(self.runner.output.call_count, 3)
        self.assertEqual(len(commands), 2)
        baud_argument = commands[0].index("--baud") + 1
        self.assertEqual(
            commands[0][:baud_argument] + commands[0][baud_argument + 1 :],
            commands[1][:baud_argument] + commands[1][baud_argument + 1 :],
        )
        for file in commands[1][commands[1].index("write-flash") + 8 :: 2]:
            self.assertFalse(file.exists())
        self.assertEqual(self.output.getvalue().count(for_retry), 1)

    def test_flash_retry_double_failure_reports_final_code_and_port_guidance(self):
        self.runner.run.side_effect = [CompletedProcess([], 1), CompletedProcess([], 2)]
        with self.assertRaisesRegex(
            DeploymentError, "460800 и 115200.*кодом 2.*Проверьте доступ к порту.*BOOT и RESET"
        ):
            flash_firmware(self.source, "universal", "/dev/ttyUSB0", True, baud=460800)
        self.assertEqual(self.runner.run.call_count, 2)
        self.assertEqual(self.output.getvalue().count("Повторяю на 115200"), 1)

    def test_other_bauds_and_cancelled_or_terminated_writes_do_not_retry(self):
        for baud, code in (
            (None, 1),
            (115200, 1),
            (921600, 2),
            (460800, -2),
            (460800, -15),
            (460800, 130),
            (460800, 143),
            (460800, 125),
            (460800, 0xC000013A),
            (460800, -1073741510),
        ):
            with self.subTest(baud=baud, code=code):
                self.runner.run.reset_mock()
                self.runner.run.return_value = CompletedProcess([], code)
                with self.assertRaisesRegex(DeploymentError, f"кодом {code}"):
                    flash_firmware(self.source, "universal", "/dev/ttyUSB0", True, baud=baud)
                self.runner.run.assert_called_once()
        self.assertNotIn("Повторяю", self.output.getvalue())

    def test_write_start_failure_and_keyboard_interrupt_do_not_retry(self):
        for error in (DeploymentError("не удалось запустить esptool"), KeyboardInterrupt()):
            with self.subTest(error=type(error)):
                self.runner.run.reset_mock()
                self.runner.run.side_effect = error
                with self.assertRaises(type(error)):
                    flash_firmware(self.source, "universal", "/dev/ttyUSB0", True, baud=460800)
                self.runner.run.assert_called_once()
        self.assertNotIn("Повторяю", self.output.getvalue())

    def test_retry_does_not_bypass_port_and_bundle_validation(self):
        with self.assertRaisesRegex(DeploymentError, "последовательный порт"):
            flash_firmware(self.source, "universal", "/dev/../bad", True, baud=460800)
        (self.bundle / "FCPLCn.bin").write_bytes(b"invalid checksum")
        with self.assertRaisesRegex(DeploymentError, "SHA-256"):
            flash_firmware(self.source, "universal", "/dev/ttyUSB0", True, baud=460800)
        self.runner.run.assert_not_called()
        self.assertNotIn("Повторяю", self.output.getvalue())

    def test_invalid_flash_baud_prevents_write(self):
        for baud in (0, 115199, 2000001, -1, 115200.5, "460800", True):
            with (
                self.subTest(baud=baud),
                self.assertRaisesRegex(DeploymentError, "Скорость прошивки"),
            ):
                flash_firmware(self.source, "universal", "/dev/ttyUSB0", True, baud=baud)
        self.runner.run.assert_not_called()
        self.runner.output.assert_not_called()

    def test_operator_declining_prevents_write(self):
        self.tty.return_value = True
        with (
            patch("builtins.input", return_value=""),
            self.assertRaisesRegex(DeploymentError, "отменена"),
        ):
            flash_firmware(self.source, "universal", "/dev/ttyUSB0", False)
        self.runner.run.assert_not_called()

    def test_fixed_firmware_requires_the_matching_bundle_metadata(self):
        fixed_bundle = self.bundle.with_name("kincony-b8")
        self.bundle.rename(fixed_bundle)
        self.bundle = fixed_bundle
        self.profile.update(bootBoardId="kincony-b16", boardProfileMode="fixed")
        self.write_package_metadata()
        with self.assertRaisesRegex(DeploymentError, "не соответствует"):
            flash_firmware(self.source, "kincony-b8", "/dev/ttyUSB0", True)
        self.runner.run.assert_not_called()
        self.profile["bootBoardId"] = "kincony-b8"
        self.write_package_metadata()
        flash_firmware(self.source, "kincony-b8", "/dev/ttyUSB0", True)
        self.runner.run.assert_called_once()
        self.assertIn("Профиль: KINCONY-B8. Порт: /dev/ttyUSB0.", self.output.getvalue())
        self.assertIn("соответствует модели подключённой платы", self.output.getvalue())

    def test_automatic_port_uses_usb_metadata_and_rejects_noninteractive_ambiguity(self):
        ports = [
            {"device": "/dev/cu.Bluetooth-Incoming-Port", "vid": None},
            {"device": "/dev/ttyUSB0", "vid": 0x303A},
        ]
        self.runner.output.return_value = json.dumps(ports)
        flash_firmware(self.source, "universal", None, True)
        self.assertIn("/dev/ttyUSB0", self.runner.run.call_args.args[0])

        self.runner.reset_mock()
        ports.append({"device": "/dev/ttyUSB1", "vid": 0x10C4})
        self.runner.output.return_value = json.dumps(ports)
        with self.assertRaisesRegex(DeploymentError, "--port"):
            flash_firmware(self.source, "universal", None, True)
        self.runner.run.assert_not_called()
        self.tty.return_value = True
        with patch("lib.firmware_operations.choose", return_value="/dev/ttyUSB1") as choose:
            flash_firmware(self.source, "universal", None, True)
        self.assertEqual(list(choose.call_args.args[1]), ["1", "2"])
        self.assertIn("/dev/ttyUSB1", self.runner.run.call_args.args[0])

    def test_generic_usb_uart_requires_an_explicit_choice_and_sanitizes_its_description(self):
        self.runner.output.return_value = json.dumps(
            [
                {"device": "/dev/ttyUSB0", "vid": 0x10C4, "description": "\x1b[2Jадаптер\n"},
            ]
        )
        with self.assertRaisesRegex(DeploymentError, "--port"):
            flash_firmware(self.source, "universal", None, True)
        self.runner.run.assert_not_called()
        self.tty.return_value = True
        with patch("lib.firmware_operations.choose", return_value="/dev/ttyUSB0") as choose:
            flash_firmware(self.source, "universal", None, True)
        self.assertNotIn("\x1b", choose.call_args.args[1]["1"][1])
        self.assertNotIn("\n", choose.call_args.args[1]["1"][1])

    def test_invalid_packages_never_start_esptool(self):
        with self.subTest("modified payload"):
            (self.bundle / "FCPLCn.bin").write_bytes(b"changed")
            with self.assertRaisesRegex(DeploymentError, "SHA-256"):
                flash_firmware(self.source, "universal", "/dev/ttyUSB0", True)
        with self.subTest("write reaches NVS"):
            self.manifest["flash_files"]["0x9000"] = "FCPLCn-full.bin"
            self.write_package_metadata()
            with self.assertRaisesRegex(DeploymentError, "разметке"):
                flash_firmware(self.source, "universal", "/dev/ttyUSB0", True)
            del self.manifest["flash_files"]["0x9000"]
        with self.subTest("flag could erase the chip"):
            self.manifest["write_flash_args"].append("--erase-all")
            self.write_package_metadata()
            with self.assertRaisesRegex(DeploymentError, "разметке"):
                flash_firmware(self.source, "universal", "/dev/ttyUSB0", True)
            self.manifest["write_flash_args"].pop()
        with self.subTest("partition table exceeds its sector"):
            (self.bundle / "partition_table/partition-table.bin").write_bytes(bytes(0x1001))
            self.write_package_metadata()
            with self.assertRaisesRegex(DeploymentError, "границы"):
                flash_firmware(self.source, "universal", "/dev/ttyUSB0", True)
        self.runner.run.assert_not_called()


if __name__ == "__main__":
    unittest.main()
