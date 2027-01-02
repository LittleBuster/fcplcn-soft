## @file firmware_operations.py
"""Build a board profile or flash its verified ESP32-S3 application bundle."""

from __future__ import annotations

import hashlib
import json
import os
import platform
import re
import shutil
import sys
from pathlib import Path
from tempfile import TemporaryDirectory

from .common import DeploymentError, Runner, sha256_file
from .console_style import truncate
from .progress import DeploymentProgress
from .terminal_menu import choose

FIRMWARE_PROFILES = json.loads(
    (Path(__file__).resolve().parents[3] / "config/firmware-profiles.json").read_text(
        encoding="utf-8"
    )
)
_PROFILE = "firmware-profile.json"
_FLASHER_ARGS = "flasher_args.json"
_FLASH_OPTIONS = ("--flash-mode", "dio", "--flash-size", "16MB", "--flash-freq", "80m")
_ESPRESSIF_VID = 0x303A
_USB_SERIAL_VIDS = {_ESPRESSIF_VID, 0x10C4, 0x1A86, 0x0403}  # Espressif, Silicon Labs, WCH, FTDI
_LIST_PORTS = Path(__file__).with_name("firmware_ports.py")
_PORT_CHANGED = "USB-порт изменился. Выберите плату заново."
# Read by Flasher before enabling a retry in an external project. Version 2
# pins the whole USB snapshot, including fields missing on the first attempt.
FLASH_PORT_IDENTITY_VERSION = 2


## @brief Convert cancelled menu selections and closed input into deployment errors.
def _choose(title, choices, prompt):
    try:
        selected = choose(title, choices, prompt, "Отмена", "Вернуться без изменений")
    except EOFError as error:
        raise DeploymentError("Операция отменена.") from error
    if selected is None:
        raise DeploymentError("Операция отменена.")
    return selected


## @brief Validate a board selection or prompt for a profile before building or flashing.
def _profile(profile, *, flash=False):
    if profile is not None:
        if profile not in FIRMWARE_PROFILES:
            raise DeploymentError(
                "Неизвестный профиль прошивки. Выберите: " + ", ".join(FIRMWARE_PROFILES)
            )
        return profile
    if not sys.stdin.isatty():
        if flash:
            raise DeploymentError("Для прошивки без терминала укажите --profile.")
        return "universal"
    choices = {
        str(number): (
            label,
            "Выбор модели при первом запуске"
            if key == "universal"
            else "Только для этой модели платы",
            key,
        )
        for number, (key, label) in enumerate(FIRMWARE_PROFILES.items(), 1)
    }
    return _choose("Профиль прошивки ПЛК", choices, "Выберите профиль")


## @brief Locate a profile's distribution directory, honoring an explicit output path.
def _bundle(source, profile):
    override = os.environ.get("FCPLCN_BASE_DIST_DIR")
    if override:
        return Path(override).resolve()
    dist = source / "firmware/dist"
    return dist if profile == "fcplcn-161608-1v0" else dist / profile


## @brief Run ESP-IDF and package the selected firmware using the Windows toolchain.
def _build_windows(source, selected, destination, environment):
    sdk_directory = environment.get("ESP_IDF_SDK_DIR")
    if not sdk_directory:
        raise DeploymentError("Подготовьте ESP-IDF с помощью FCPLCn Flasher.")
    idf = Path(sdk_directory) / "tools/idf.py"
    if not idf.is_file():
        raise DeploymentError("ESP-IDF v6.1 не найден. Повторите подготовку ESP-IDF.")
    default_build = Path.home() / "esp/build/fcplcn" / f"firmware-{selected}"
    build = Path(environment.get("FCPLCN_BASE_BUILD_DIR", default_build)).resolve()
    for directory in (source, build, idf.parent.parent):
        if not directory.as_posix().isascii() or any(char.isspace() for char in str(directory)):
            raise DeploymentError("Для ESP-IDF нужны каталоги с ASCII-путями без пробелов.")
    profile = environment["FCPLCN_BOARD_PROFILE"]
    # Use the activated Windows ESP-IDF environment, sharing the same CMake
    # options and package metadata as tools/firmware/build-base on Unix.
    print(
        "Building FCPLCn with first-boot board selection"
        if not profile
        else f"Building FCPLCn for fixed profile {profile}",
        flush=True,
    )
    command = [sys.executable, idf, "-C", source / "firmware", "-B", build]
    options = [f"-DFCPLCN_BOOT_BOARD_ID={profile}"]
    if selected in ("universal", "waveshare-lcd-4"):
        options.append(f"-DSDKCONFIG={(build / 'sdkconfig').as_posix()}")
    runner = Runner()
    runner.run(
        [
            sys.executable,
            source / "firmware/tools/build_with_retry.py",
            *command,
            *options,
            "build",
        ],
        env=environment,
        capture=False,
        label="Сборка прошивки ПЛК",
    )
    runner.run(
        [*command, "merge-bin", "-o", "FCPLCn-full.bin"],
        env=environment,
        capture=False,
        label="Объединение образов прошивки",
    )
    mode = ["--setup"] if not profile else ["--board-id", profile]
    runner.run(
        [sys.executable, source / "firmware/tools/package.py", build, destination, *mode],
        env=environment,
        capture=False,
        label="Подготовка комплекта прошивки",
    )


def build_firmware(source: Path, profile: str | None) -> None:
    """Run the ESP-IDF build wrapper and publish the selected profile bundle."""
    source = source.resolve()
    selected = _profile(profile)
    destination = _bundle(source, selected)
    progress = DeploymentProgress(1)
    with progress.stage(f"Сборка прошивки ПЛК · {FIRMWARE_PROFILES[selected]}"):
        environment = dict(
            os.environ, FCPLCN_BOARD_PROFILE="" if selected == "universal" else selected
        )
        if platform.system() == "Windows":
            _build_windows(source, selected, destination, environment)
        else:
            Runner().run(
                [source / "tools/firmware/build-base"],
                env=environment,
                capture=False,
                label="Сборка прошивки ПЛК",
            )
    progress.note(f"Комплект прошивки: {destination}")


## @brief Require a JSON object in each firmware metadata file.
def _json(path):
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError) as error:
        raise DeploymentError(f"Файл {path.name} отсутствует или повреждён.") from error
    if not isinstance(data, dict):
        raise DeploymentError(f"Некорректный формат файла {path.name}.")
    return data


## @brief Read the bundle digest list and reject malformed or duplicate entries.
def _checksums(path):
    try:
        manifest = path.read_bytes()
        lines = manifest.decode("ascii").splitlines()
    except (OSError, ValueError) as error:
        raise DeploymentError("Не удалось прочитать контрольные суммы комплекта.") from error
    expected = os.environ.get("FCPLCN_FLASH_BUNDLE_SHA256")
    if expected is not None and hashlib.sha256(manifest).hexdigest() != expected:
        raise DeploymentError(
            "Комплект прошивки изменился. Обновите сведения о проекте и повторите запись."
        )
    checksums = {}
    for line in lines:
        match = re.fullmatch(r"([0-9a-fA-F]{64})  ([A-Za-z0-9._/-]+)", line)
        if not match:
            raise DeploymentError("Некорректная запись в SHA256SUMS.")
        digest, name = match.groups()
        parts = name.split("/")
        if any(part in ("", ".", "..") for part in parts) or name in checksums:
            raise DeploymentError("Некорректный или повторяющийся путь в SHA256SUMS.")
        checksums[name] = digest.lower()
    return checksums


## @brief Validate the board, flash layout and checksums, then stage the verified bytes.
def _prepare_bundle(bundle, staging, selected, product):
    # Current FCPLCn partition layout. Each limit keeps even a full-sector erase
    # within the intended segment and leaves NVS (0x9000–0xefff) untouched.
    segments = (
        ("bootloader", "0x0", "bootloader/bootloader.bin", 0x8000),
        ("partition-table", "0x8000", "partition_table/partition-table.bin", 0x1000),
        ("otadata", "0xf000", "ota_data_initial.bin", 0x2000),
        ("app", "0x20000", f"{product}.bin", 0x600000),
    )
    limits = {name: limit for _, _, name, limit in segments}
    required = {_FLASHER_ARGS, _PROFILE, *limits}
    checksums = _checksums(bundle / "SHA256SUMS")
    if not required.issubset(checksums):
        raise DeploymentError("В SHA256SUMS отсутствуют обязательные файлы прошивки.")
    for name, digest in checksums.items():
        source = bundle / name
        try:
            if source.resolve() != source or not source.is_file():
                raise DeploymentError(f"Некорректный файл в комплекте прошивки: {name}.")
            if name in limits and not 0 < source.stat().st_size <= limits[name]:
                raise DeploymentError(f"Сегмент {name} выходит за границы своего раздела.")
            if name in required:
                # Read and flash the checked copy even if another build publishes
                # to the same dist directory during operator confirmation.
                copy = staging / name
                copy.parent.mkdir(parents=True, exist_ok=True)
                shutil.copyfile(source, copy)
                source = copy
                if name in limits and not 0 < copy.stat().st_size <= limits[name]:
                    raise DeploymentError(f"Сегмент {name} выходит за границы своего раздела.")
            if sha256_file(source) != digest:
                raise DeploymentError(f"Не совпала контрольная сумма SHA-256: {name}.")
        except OSError as error:
            raise DeploymentError(
                f"Не удалось прочитать файл комплекта прошивки: {name}."
            ) from error

    profile = _json(staging / _PROFILE)
    mode, boot_board = ("setup", "") if selected == "universal" else ("fixed", selected)
    if (
        profile.get("schemaVersion") != 1
        or profile.get("product") != product
        or profile.get("target") != "esp32s3"
        or profile.get("boardProfileMode", "fixed") != mode
        or profile.get("bootBoardId") != boot_board
    ):
        raise DeploymentError("Готовый комплект не соответствует выбранному профилю ESP32-S3.")

    manifest = _json(staging / _FLASHER_ARGS)
    extra = manifest.get("extra_esptool_args")
    if (
        not isinstance(extra, dict)
        or extra.get("chip") != "esp32s3"
        or manifest.get("write_flash_args") != list(_FLASH_OPTIONS)
        or manifest.get("flash_files") != {offset: name for _, offset, name, _ in segments}
    ):
        raise DeploymentError("flasher_args.json не соответствует штатной разметке FCPLCn.")
    arguments = list(_FLASH_OPTIONS)
    for key, offset, name, _ in segments:
        if manifest.get(key) != {"offset": offset, "file": name, "encrypted": "false"}:
            raise DeploymentError("flasher_args.json содержит неверное описание сегмента.")
        arguments.extend((offset, staging / name))
    return arguments


## @brief Accept local serial device paths and Windows COM names without traversal.
def _valid_port(port):
    return (
        isinstance(port, str)
        and re.fullmatch(r"/dev/(?:[A-Za-z0-9._+:-]+/)*[A-Za-z0-9._+:-]+|COM[1-9][0-9]*", port)
        is not None
        and not {".", ".."}.intersection(port.split("/"))
    )


## @brief Query pyserial in the same environment that runs esptool.
def _ports(runner, python):
    try:
        available = json.loads(
            runner.output([python, _LIST_PORTS], label="Поиск USB-портов ПЛК", timeout=10)
        )
    except ValueError as error:
        raise DeploymentError("Не удалось прочитать список USB-портов.") from error
    if not isinstance(available, list):
        raise DeploymentError("Не удалось прочитать список USB-портов.")
    return [
        entry for entry in available if isinstance(entry, dict) and _valid_port(entry.get("device"))
    ]


## @brief Match macOS dial-in/callout paths and Linux serial aliases.
def _port_path(device):
    return os.path.realpath(device).replace("/dev/tty.", "/dev/cu.", 1)


## @brief Verify a Windows USB instance is present and still owns the selected COM port.
def _windows_instance_matches(instance, port):
    if sys.platform != "win32":
        return False
    import ctypes
    import winreg

    try:
        # Unplugged devices retain their registry entries. CM_LOCATE_DEVNODE_NORMAL
        # (flags = 0) only accepts a node that is currently in the device tree.
        locate = ctypes.windll.cfgmgr32.CM_Locate_DevNodeW
        node = ctypes.c_ulong()
        if locate(ctypes.byref(node), ctypes.c_wchar_p(instance), 0) != 0:
            return False
        path = rf"SYSTEM\CurrentControlSet\Enum\{instance}\Device Parameters"
        with winreg.OpenKey(winreg.HKEY_LOCAL_MACHINE, path) as key:
            return winreg.QueryValueEx(key, "PortName")[0] == port
    except OSError:
        return False


## @brief Translate node-serialport identifiers into pyserial's USB fields.
def _flasher_selection(raw, port):
    try:
        selected = json.loads(raw)
        if not isinstance(selected, dict) or not _valid_port(selected.get("path")):
            raise ValueError
        if not port or _port_path(selected["path"]) != _port_path(port):
            raise ValueError
        expected = {"serial": selected.get("serialNumber") or None}
        for field, key in (("vendorId", "vid"), ("productId", "pid")):
            if field in selected:
                expected[key] = int(selected[field], 16)
        # On boards without a hardware serial, node-serialport may copy the
        # generated USB instance suffix. Verify the full PnP ID instead.
        if port.startswith("COM") and selected.get("pnpId"):
            instance = selected["pnpId"]
            match = re.fullmatch(
                r"USB\\VID_([0-9A-F]{4})&PID_([0-9A-F]{4})(?:&MI_[0-9A-F]{2})?"
                r"\\([0-9A-F]+(?:&[0-9A-F]+){3})",
                instance,
                re.IGNORECASE,
            )
            if match and match[3] == expected["serial"]:
                usb_id = int(match[1], 16), int(match[2], 16)
                if usb_id != (expected.get("vid"), expected.get("pid")):
                    raise ValueError
                expected.update(serial=None, instance=instance)
        # macOS encodes the bus and port chain as eight hex digits in IOKit.
        # A USB adapter serial can be shared. Pin the selected location as well.
        location = selected.get("locationId")
        if port.startswith(("/dev/cu.", "/dev/tty.")) and location:
            if not re.fullmatch(r"[a-fA-F0-9]{8}", location):
                raise ValueError
            chain = ".".join(str(int(digit, 16)) for digit in location[2:].split("0")[0])
            expected["location"] = f"{int(location[:2], 16)}-{chain}"
        return expected
    except (ValueError, TypeError) as error:
        raise DeploymentError(_PORT_CHANGED) from error


## @brief Match the selection, then pin every observed field including missing values.
def _check_port(available, device, expected):
    path = _port_path(device)
    matches = [entry for entry in available if _port_path(entry["device"]) == path]
    if len(matches) != 1:
        raise DeploymentError(_PORT_CHANGED)
    entry = matches[0]
    current = {
        "device": path,
        "vid": entry.get("vid"),
        "pid": entry.get("pid"),
        "serial": entry.get("serial") or None,
        "location": entry.get("location") or None,
    }
    if "instance" in expected:
        if not _windows_instance_matches(expected["instance"], device):
            raise DeploymentError(_PORT_CHANGED)
        current["instance"] = expected["instance"]
    if any(current[key] != value for key, value in expected.items()):
        raise DeploymentError(_PORT_CHANGED)
    return current


## @brief Capture the identity associated with the operator's port selection.
def _port(runner, python, port):
    if port is not None and not _valid_port(port):
        raise DeploymentError("Укажите локальный последовательный порт ПЛК через --port.")
    selection = os.environ.get("FCPLCN_FLASH_PORT_IDENTITY")
    if selection is not None:
        return port, _flasher_selection(selection, port)
    available = _ports(runner, python)
    if port is not None:
        return port, _check_port(available, port, {})
    candidates = {}
    for entry in available:
        device, vid = entry.get("device"), entry.get("vid")
        if isinstance(vid, int) and vid in _USB_SERIAL_VIDS:
            detail = truncate(str(entry.get("description") or "USB-UART"), 72)
            candidates[device] = (vid, detail)
    if not candidates:
        raise DeploymentError("Подходящие USB-порты не найдены. Подключите ПЛК или укажите --port.")
    if len(candidates) == 1:
        device, (vid, _) = next(iter(candidates.items()))
        if vid == _ESPRESSIF_VID:
            return device, _check_port(available, device, {})
    if not sys.stdin.isatty():
        raise DeploymentError("Требуется выбор USB-порта. Укажите нужный порт через --port.")
    choices = {
        str(number): (device, detail, device)
        for number, (device, (_, detail)) in enumerate(sorted(candidates.items()), 1)
    }
    device = _choose("USB-порт ПЛК", choices, "Выберите подключённый ПЛК")
    return device, _check_port(available, device, {})


## @brief Show the target and reset implications before authorizing a write.
def _confirm(selected, port, yes):
    print(
        f"Профиль: {FIRMWARE_PROFILES[selected]}. Порт: {port}. "
        "Запись обновит загрузочные данные OTA и перезапустит ПЛК."
    )
    print("Настройки NVS сохраняются при штатной разметке FCPLCn.")
    if selected != "universal":
        print("Убедитесь, что фиксированный профиль соответствует модели подключённой платы.")
    if yes is True:
        return
    if not sys.stdin.isatty():
        raise DeploymentError("Для записи без терминала требуется явное --yes.")
    try:
        confirmed = input("Записать прошивку и прервать работу ПЛК? [да/нет]: ").strip().lower()
    except EOFError as error:
        raise DeploymentError("Прошивка отменена.") from error
    if confirmed not in ("да", "yes", "y"):
        raise DeploymentError("Прошивка отменена.")


def flash_firmware(
    source: Path, profile: str | None, port: str | None, yes: bool, baud: int | None = None
) -> None:
    """Write the selected bundle as individual ESP32-S3 segments without a full erase."""
    source = source.resolve()
    selected = _profile(profile, flash=True)
    if baud is not None and (type(baud) is not int or not 115200 <= baud <= 2000000):
        raise DeploymentError(
            "Скорость прошивки должна быть целым числом от 115200 до 2000000 бод."
        )
    if yes is not True and not sys.stdin.isatty():
        raise DeploymentError("Для записи без терминала требуется явное --yes.")
    windows = platform.system() == "Windows"
    python = source / (
        "tools/esp/.venv/Scripts/python.exe" if windows else "tools/esp/.venv/bin/python"
    )
    if not python.is_file() or not os.access(python, os.X_OK):
        raise DeploymentError(
            "Подготовьте инструменты ESP с помощью FCPLCn Flasher."
            if windows
            else "Подготовьте инструменты ESP командой ./install.sh firmware tools."
        )
    destination = _bundle(source, selected).resolve()
    if not (destination / "SHA256SUMS").is_file():
        hint = (
            "Соберите прошивку с помощью FCPLCn Flasher."
            if windows
            else f"Выполните ./install.sh firmware build --profile {selected}."
        )
        raise DeploymentError(f"Комплект прошивки отсутствует в {destination}. {hint}")
    product = _json(source / "config/product.json").get("name")
    if not isinstance(product, str) or not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_-]*", product):
        raise DeploymentError("Некорректное имя продукта в config/product.json.")

    runner = Runner()
    progress = DeploymentProgress(3)
    try:
        with TemporaryDirectory(prefix="fcplcn-flash-") as directory:
            with progress.stage("Проверка комплекта прошивки"):
                arguments = _prepare_bundle(destination, Path(directory), selected, product)
            with progress.stage("Выбор USB-порта"):
                device, expected = _port(runner, python, port)
            _confirm(selected, device, yes)
            with progress.stage("Запись прошивки ПЛК"):
                speeds = (460800, 115200) if baud == 460800 else (baud,)
                for attempt in speeds:
                    expected = _check_port(_ports(runner, python), device, expected)
                    if attempt != baud:
                        print(
                            "FCPLCn: Запись на 460800 бод не удалась. Повторяю на 115200 бод.",
                            flush=True,
                        )
                    speed = ["--baud", str(attempt)] if attempt is not None else []
                    try:
                        result = runner.run(
                            [
                                python,
                                "-m",
                                "esptool",
                                "--chip",
                                "esp32s3",
                                "--port",
                                device,
                                *speed,
                                "--before",
                                "default-reset",
                                "--after",
                                "hard-reset",
                                "write-flash",
                                *arguments,
                            ],
                            capture=False,
                            check=False,
                            label="Запись прошивки ПЛК",
                        )
                        if result.returncode == 0:
                            break
                        # esptool reports serial and fatal errors with codes 1 and 2.
                        # Interrupted/terminated processes must never trigger another write.
                        if attempt == 460800 and result.returncode in (1, 2):
                            continue
                        if attempt != baud:
                            raise DeploymentError(
                                "Запись на 460800 и 115200 бод не удалась. "
                                f"Последняя попытка завершилась с кодом {result.returncode}."
                            )
                        raise DeploymentError(
                            f"Запись прошивки ПЛК: команда завершилась с кодом {result.returncode}."
                        )
                    except DeploymentError as error:
                        port_hint = (
                            "драйвер USB и доступ к COM-порту"
                            if windows
                            else "доступ к порту (например, группу dialout в Linux)"
                        )
                        raise DeploymentError(
                            f"{error} Проверьте {port_hint} "
                            "и при необходимости переведите ПЛК в режим загрузки кнопками BOOT и RESET."
                        ) from error
    except OSError as error:
        raise DeploymentError("Не удалось подготовить временную копию прошивки.") from error
