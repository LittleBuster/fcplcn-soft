"""Build a board profile or flash its verified ESP32-S3 application bundle."""
from __future__ import annotations

import json
import os
from pathlib import Path
import platform
import re
import shutil
import sys
from tempfile import TemporaryDirectory

from .common import DeploymentError, Runner, sha256_file
from .console_style import truncate
from .progress import DeploymentProgress
from .terminal_menu import choose


FIRMWARE_PROFILES = json.loads(
    (Path(__file__).resolve().parents[3] / "config/firmware-profiles.json").read_text(encoding="utf-8")
)
_PROFILE = "firmware-profile.json"
_FLASHER_ARGS = "flasher_args.json"
_FLASH_OPTIONS = ("--flash-mode", "dio", "--flash-size", "16MB", "--flash-freq", "80m")
_ESPRESSIF_VID = 0x303A
_USB_SERIAL_VIDS = {_ESPRESSIF_VID, 0x10C4, 0x1A86, 0x0403}  # Espressif, Silicon Labs, WCH, FTDI
_LIST_PORTS = (
    "import json; from serial.tools.list_ports import comports; "
    "print(json.dumps([{'device': p.device, 'vid': p.vid, 'description': p.description} "
    "for p in comports()]))"
)


def _choose(title, choices, prompt):
    try:
        selected = choose(title, choices, prompt, "Отмена", "Вернуться без изменений")
    except EOFError as error:
        raise DeploymentError("Операция отменена.") from error
    if selected is None:
        raise DeploymentError("Операция отменена.")
    return selected


def _profile(profile, *, flash=False):
    if profile is not None:
        if profile not in FIRMWARE_PROFILES:
            raise DeploymentError("Неизвестный профиль прошивки. Выберите: " + ", ".join(FIRMWARE_PROFILES))
        return profile
    if not sys.stdin.isatty():
        if flash:
            raise DeploymentError("Для прошивки без терминала укажите --profile.")
        return "universal"
    choices = {
        str(number): (
            label,
            "Выбор модели при первом запуске" if key == "universal" else "Только для этой модели платы",
            key,
        )
        for number, (key, label) in enumerate(FIRMWARE_PROFILES.items(), 1)
    }
    return _choose("Профиль прошивки ПЛК", choices, "Выберите профиль")


def _bundle(source, profile):
    override = os.environ.get("FCPLCN_BASE_DIST_DIR")
    if override:
        return Path(override).resolve()
    dist = source / "firmware/dist"
    return dist if profile == "fcplcn-161608-1v0" else dist / profile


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
    print("Building FCPLCn with first-boot board selection" if not profile
          else f"Building FCPLCn for fixed profile {profile}", flush=True)
    command = [sys.executable, idf, "-C", source / "firmware", "-B", build]
    options = [f"-DFCPLCN_BOOT_BOARD_ID={profile}"]
    if selected in ("universal", "waveshare-lcd-4"):
        options.append(f"-DSDKCONFIG={(build / 'sdkconfig').as_posix()}")
    runner = Runner()
    runner.run([sys.executable, source / "firmware/tools/build_with_retry.py", *command, *options, "build"],
               env=environment, capture=False, label="Сборка прошивки ПЛК")
    runner.run([*command, "merge-bin", "-o", "FCPLCn-full.bin"], env=environment, capture=False,
               label="Объединение образов прошивки")
    mode = ["--setup"] if not profile else ["--board-id", profile]
    runner.run([sys.executable, source / "firmware/tools/package.py", build, destination, *mode],
               env=environment, capture=False, label="Подготовка комплекта прошивки")


def build_firmware(source: Path, profile: str | None) -> None:
    """Run the ESP-IDF build wrapper and publish the selected profile bundle."""
    source = source.resolve()
    selected = _profile(profile)
    destination = _bundle(source, selected)
    progress = DeploymentProgress(1)
    with progress.stage(f"Сборка прошивки ПЛК · {FIRMWARE_PROFILES[selected]}"):
        environment = dict(os.environ, FCPLCN_BOARD_PROFILE="" if selected == "universal" else selected)
        if platform.system() == "Windows":
            _build_windows(source, selected, destination, environment)
        else:
            Runner().run([source / "tools/firmware/build-base"], env=environment, capture=False,
                         label="Сборка прошивки ПЛК")
    progress.note(f"Комплект прошивки: {destination}")


def _json(path):
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError) as error:
        raise DeploymentError(f"Файл {path.name} отсутствует или повреждён.") from error
    if not isinstance(data, dict):
        raise DeploymentError(f"Некорректный формат файла {path.name}.")
    return data


def _checksums(path):
    try:
        lines = path.read_text(encoding="ascii").splitlines()
    except (OSError, ValueError) as error:
        raise DeploymentError("Не удалось прочитать контрольные суммы комплекта.") from error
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
            raise DeploymentError(f"Не удалось прочитать файл комплекта прошивки: {name}.") from error

    profile = _json(staging / _PROFILE)
    mode, boot_board = ("setup", "") if selected == "universal" else ("fixed", selected)
    if (profile.get("schemaVersion") != 1 or profile.get("product") != product
            or profile.get("target") != "esp32s3" or profile.get("boardProfileMode", "fixed") != mode
            or profile.get("bootBoardId") != boot_board):
        raise DeploymentError("Готовый комплект не соответствует выбранному профилю ESP32-S3.")

    manifest = _json(staging / _FLASHER_ARGS)
    extra = manifest.get("extra_esptool_args")
    if (not isinstance(extra, dict) or extra.get("chip") != "esp32s3"
            or manifest.get("write_flash_args") != list(_FLASH_OPTIONS)
            or manifest.get("flash_files") != {offset: name for _, offset, name, _ in segments}):
        raise DeploymentError("flasher_args.json не соответствует штатной разметке FCPLCn.")
    arguments = list(_FLASH_OPTIONS)
    for key, offset, name, _ in segments:
        if manifest.get(key) != {"offset": offset, "file": name, "encrypted": "false"}:
            raise DeploymentError("flasher_args.json содержит неверное описание сегмента.")
        arguments.extend((offset, staging / name))
    return arguments


def _valid_port(port):
    return (isinstance(port, str)
            and re.fullmatch(r"/dev/(?:[A-Za-z0-9._+:-]+/)*[A-Za-z0-9._+:-]+|COM[1-9][0-9]*",
                             port) is not None
            and not {".", ".."}.intersection(port.split("/")))


def _port(runner, python, port):
    if port is not None:
        if not _valid_port(port):
            raise DeploymentError("Укажите локальный последовательный порт ПЛК через --port.")
        return port

    try:
        available = json.loads(runner.output([python, "-c", _LIST_PORTS], label="Поиск USB-портов ПЛК"))
    except ValueError as error:
        raise DeploymentError("Не удалось прочитать список USB-портов.") from error
    if not isinstance(available, list):
        raise DeploymentError("Не удалось прочитать список USB-портов.")
    candidates = {}
    for entry in available:
        if not isinstance(entry, dict):
            continue
        device, vid = entry.get("device"), entry.get("vid")
        if _valid_port(device) and isinstance(vid, int) and vid in _USB_SERIAL_VIDS:
            detail = truncate(str(entry.get("description") or "USB-UART"), 72)
            candidates[device] = (vid, detail)
    if not candidates:
        raise DeploymentError("Подходящие USB-порты не найдены. Подключите ПЛК или укажите --port.")
    if len(candidates) == 1:
        device, (vid, _) = next(iter(candidates.items()))
        if vid == _ESPRESSIF_VID:
            return device
    if not sys.stdin.isatty():
        raise DeploymentError("Требуется выбор USB-порта. Укажите нужный порт через --port.")
    choices = {
        str(number): (device, detail, device)
        for number, (device, (_, detail)) in enumerate(sorted(candidates.items()), 1)
    }
    return _choose("USB-порт ПЛК", choices, "Выберите подключённый ПЛК")


def _confirm(selected, port, yes):
    print(f"Профиль: {FIRMWARE_PROFILES[selected]}. Порт: {port}. "
          "Запись обновит загрузочные данные OTA и перезапустит ПЛК.")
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


def flash_firmware(source: Path, profile: str | None, port: str | None, yes: bool,
                   baud: int | None = None) -> None:
    """Write the selected bundle as individual ESP32-S3 segments without a full erase."""
    source = source.resolve()
    selected = _profile(profile, flash=True)
    if baud is not None and (type(baud) is not int or not 115200 <= baud <= 2000000):
        raise DeploymentError("Скорость прошивки должна быть целым числом от 115200 до 2000000 бод.")
    if yes is not True and not sys.stdin.isatty():
        raise DeploymentError("Для записи без терминала требуется явное --yes.")
    windows = platform.system() == "Windows"
    python = source / ("tools/esp/.venv/Scripts/python.exe" if windows else "tools/esp/.venv/bin/python")
    if not python.is_file() or not os.access(python, os.X_OK):
        raise DeploymentError("Подготовьте инструменты ESP с помощью FCPLCn Flasher." if windows
                              else "Подготовьте инструменты ESP командой ./install.sh firmware tools.")
    destination = _bundle(source, selected).resolve()
    if not (destination / "SHA256SUMS").is_file():
        hint = ("Соберите прошивку с помощью FCPLCn Flasher." if windows
                else f"Выполните ./install.sh firmware build --profile {selected}.")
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
                device = _port(runner, python, port)
            _confirm(selected, device, yes)
            with progress.stage("Запись прошивки ПЛК"):
                try:
                    speeds = (460800, 115200) if baud == 460800 else (baud,)
                    for attempt in speeds:
                        if attempt != baud:
                            print("FCPLCn: Запись на 460800 бод не удалась. Повторяю на 115200 бод.", flush=True)
                        speed = ["--baud", str(attempt)] if attempt is not None else []
                        result = runner.run([python, "-m", "esptool", "--chip", "esp32s3", "--port", device,
                                             *speed, "--before", "default-reset", "--after", "hard-reset",
                                             "write-flash", *arguments], capture=False, check=False,
                                            label="Запись прошивки ПЛК")
                        if result.returncode == 0:
                            break
                        # esptool reports serial and fatal errors with codes 1 and 2.
                        # Interrupted/terminated processes must never trigger another write.
                        if attempt == 460800 and result.returncode in (1, 2):
                            continue
                        if attempt != baud:
                            raise DeploymentError("Запись на 460800 и 115200 бод не удалась. "
                                                  f"Последняя попытка завершилась с кодом {result.returncode}.")
                        raise DeploymentError(f"Запись прошивки ПЛК: команда завершилась с кодом {result.returncode}.")
                except DeploymentError as error:
                    port_hint = "драйвер USB и доступ к COM-порту" if windows else "доступ к порту (например, группу dialout в Linux)"
                    raise DeploymentError(
                        f"{error} Проверьте {port_hint} "
                        "и при необходимости переведите ПЛК в режим загрузки кнопками BOOT и RESET."
                    ) from error
    except OSError as error:
        raise DeploymentError("Не удалось подготовить временную копию прошивки.") from error
