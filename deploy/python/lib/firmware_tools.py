## @file firmware_tools.py
"""Prepare the local ESP32-S3 build and serial tools for FCPLCn."""

from __future__ import annotations

import os
from pathlib import Path
import platform
import re
import shutil
import tempfile

from .common import DeploymentError, Runner, deployment_lock
from .progress import DeploymentProgress


_SDK_TAG = "v6.1"
_SDK_REVISION = "fff9895c82d744c7237be8847347bdd1b07c6643"
_SDK_REPOSITORY = "https://github.com/espressif/esp-idf.git"
_APT_PACKAGES = (
    "ca-certificates",
    "git",
    "wget",
    "flex",
    "bison",
    "gperf",
    "python3",
    "python3-pip",
    "python3-venv",
    "cmake",
    "ninja-build",
    "ccache",
    "libffi-dev",
    "libssl-dev",
    "dfu-util",
    "libusb-1.0-0",
)
_BREW_FORMULAS = ("python@3.12", "cmake", "ninja", "ccache", "dfu-util")
_SDK_CHECK = """
set -e
source "$1/export.sh"
xtensa-esp-elf-gcc --version
cmake --version
ninja --version
python "$1/tools/idf.py" --version
"""


## @brief Select build dependencies for the detected Linux distribution.
def _linux_packages(runner, progress, env):
    release = Path(os.environ.get("FCPLCN_OS_RELEASE_FILE", "/etc/os-release"))
    try:
        values = dict(
            line.split("=", 1)
            for line in release.read_text().splitlines()
            if "=" in line and not line.startswith("#")
        )
    except OSError as error:
        raise DeploymentError("Не удалось определить дистрибутив по /etc/os-release.") from error
    bases = (
        values.get("ID", "").strip("\"'").split() + values.get("ID_LIKE", "").strip("\"'").split()
    )
    if not {"debian", "ubuntu"}.intersection(bases) or not shutil.which("dpkg", path=env["PATH"]):
        raise DeploymentError("Установка инструментов ПЛК в Linux поддерживает Debian и Ubuntu.")
    cpu = runner.output(
        ["dpkg", "--print-architecture"], label="Определение архитектуры Linux", env=env
    )
    if cpu not in {"amd64", "arm64"}:
        raise DeploymentError(
            "Для инструментов ПЛК нужна 64-битная система Linux (amd64 или arm64)."
        )
    statuses = runner.output(
        ["dpkg-query", "-W", "-f=${Package} ${db:Status-Status}\\n", *_APT_PACKAGES],
        label="Проверка пакетов apt",
        env=env,
        check=False,
    )
    installed = {
        name
        for name, _, status in (row.partition(" ") for row in statuses.splitlines())
        if status == "installed"
    }
    missing = [package for package in _APT_PACKAGES if package not in installed]
    if not missing:
        progress.note("Системные пакеты уже установлены.")
        return
    if not shutil.which("sudo", path=env["PATH"]):
        raise DeploymentError("Для установки системных пакетов через apt требуется sudo.")
    progress.note("Пакеты apt: " + ", ".join(missing))
    runner.run(
        ["sudo", "apt-get", "update"], label="Обновление индекса apt", env=env, capture=False
    )
    runner.run(
        ["sudo", "apt-get", "install", "-y", "--no-remove", "--no-install-recommends", *missing],
        label="Установка пакетов apt",
        env=env,
        capture=False,
    )


## @brief Locate developer tools and use the Homebrew prefix for the host CPU.
def _macos_packages(source, runner, progress, env, machine):
    brew_root = "/opt/homebrew" if machine == "arm64" else "/usr/local"
    env["PATH"] = f"{brew_root}/opt/python@3.12/libexec/bin:{brew_root}/bin:{env['PATH']}"
    brew = shutil.which("brew", path=env["PATH"])
    developer_tools = runner.run(
        ["/usr/bin/xcode-select", "-p"],
        label="Проверка Apple Command Line Tools",
        env=env,
        check=False,
    )
    if not brew or developer_tools.returncode:
        progress.note("Подготавливаю Apple Command Line Tools и Homebrew.")
        runner.run(
            [
                "/bin/bash",
                "-c",
                'source "$1" && fcplcn_macos_brew',
                "fcplcn-tools",
                source / "deploy/platform.sh",
            ],
            label="Подготовка Homebrew",
            env=env,
            capture=False,
        )
        brew = shutil.which("brew", path=env["PATH"])
        if not brew:
            raise DeploymentError(
                "Не найден Homebrew. Откройте новый терминал и повторите установку."
            )

    installed = runner.output(
        [brew, "list", "--formula", "--versions"],
        label="Проверка пакетов Homebrew",
        env=env,
    )
    formulas = {row.split()[0] for row in installed.splitlines() if row.strip()}
    missing = [formula for formula in _BREW_FORMULAS if formula not in formulas]
    if missing:
        progress.note("Пакеты Homebrew: " + ", ".join(missing))
        runner.run(
            [brew, "install", *missing], label="Установка пакетов Homebrew", env=env, capture=False
        )
    else:
        progress.note("Пакеты Homebrew уже установлены.")


## @brief Check the account and architecture before preparing OS-specific dependencies.
def _prepare_host(source, runner, progress, env):
    if os.geteuid() == 0:
        raise DeploymentError("Запустите установку инструментов ПЛК от обычного пользователя.")
    system, machine = platform.system(), platform.machine().lower()
    if machine not in {"aarch64", "arm64", "amd64", "x86_64"}:
        raise DeploymentError("Для инструментов ПЛК нужна 64-битная система (amd64 или arm64).")
    if system == "Darwin":
        _macos_packages(source, runner, progress, env, machine)
    elif system == "Linux":
        _linux_packages(runner, progress, env)
    else:
        raise DeploymentError("Инструменты ПЛК устанавливаются на macOS, Debian и Ubuntu.")

    python = shutil.which("python3", path=env["PATH"])
    if (
        not python
        or runner.run(
            [python, "-c", "import ssl, sys, venv; sys.exit(sys.version_info < (3, 10))"],
            label="Проверка Python",
            env=env,
            check=False,
        ).returncode
    ):
        raise DeploymentError(
            "Для установки ESP-IDF требуется Python 3.10+ с поддержкой TLS и venv."
        )
    return python


## @brief Index recursive Git status markers by ESP-IDF component path.
def _sdk_submodule_status(sdk, runner, env):
    status = runner.run(
        ["git", "-C", sdk, "submodule", "status", "--recursive"],
        label="Проверка компонентов ESP-IDF",
        env=env,
    )
    return {
        Path(entry.group(2).split(" (", 1)[0]): entry.group(1)
        for line in status.stdout.decode("utf-8", errors="replace").splitlines()
        if (entry := re.fullmatch(r"([ +\-U])[0-9a-f]{40} (.+)", line))
    }


## @brief Verify the pinned SDK commit and initialize only missing submodules.
def _verify_sdk_checkout(sdk, runner, progress, env):
    head = runner.output(
        ["git", "-C", sdk, "rev-parse", "--verify", "HEAD"],
        label="Проверка ревизии ESP-IDF",
        env=env,
        check=False,
    )
    if head != _SDK_REVISION or not all(
        (sdk / file).is_file() for file in ("install.sh", "export.sh")
    ):
        raise DeploymentError(
            f"В {sdk} требуется официальный ESP-IDF {_SDK_TAG}. "
            "Укажите другой каталог через ESP_IDF_SDK_DIR."
        )
    submodules = _sdk_submodule_status(sdk, runner, env)
    if "U" in submodules.values():
        raise DeploymentError(f"В подмодулях ESP-IDF обнаружены конфликты. Проверьте SDK в {sdk}.")
    missing = {}
    for path, state in submodules.items():
        if state != "-":
            continue
        if any(submodules.get(parent) == "+" for parent in path.parents):
            raise DeploymentError(
                f"В изменённом подмодуле ESP-IDF не хватает {path}. Проверьте SDK в {sdk}."
            )
        parent = next(
            (candidate for candidate in path.parents if candidate in submodules), Path(".")
        )
        missing.setdefault(parent, []).append(path.relative_to(parent))
    for parent, paths in missing.items():
        progress.note(f"Инициализирую отсутствующие подмодули ESP-IDF в {sdk / parent}.")
        runner.run(
            [
                "git",
                "-C",
                sdk / parent,
                "submodule",
                "update",
                "--init",
                "--recursive",
                "--checkout",
                "--",
                *paths,
            ],
            label="Загрузка подмодулей ESP-IDF",
            env=env,
            capture=False,
        )
    if missing and "-" in _sdk_submodule_status(sdk, runner, env).values():
        raise DeploymentError(f"Подмодули ESP-IDF в {sdk} не готовы. Повторите установку.")


## @brief Reuse a verified SDK or stage a fresh checkout before publishing it.
def _prepare_sdk(sdk, runner, progress, env):
    if sdk.exists():
        _verify_sdk_checkout(sdk, runner, progress, env)
        progress.note(f"Использую ESP-IDF {_SDK_TAG} из {sdk}.")
        return

    sdk.parent.mkdir(parents=True, exist_ok=True)
    progress.note(f"Загружаю ESP-IDF {_SDK_TAG} и подмодули в {sdk}.")
    with tempfile.TemporaryDirectory(prefix=f".{sdk.name}.", dir=sdk.parent) as temporary:
        checkout = Path(temporary) / "sdk"
        runner.run(
            [
                "git",
                "clone",
                "--branch",
                _SDK_TAG,
                "--depth",
                "1",
                "--single-branch",
                "--no-recurse-submodules",
                _SDK_REPOSITORY,
                checkout,
            ],
            label="Загрузка ESP-IDF",
            env=env,
            capture=False,
        )
        _verify_sdk_checkout(checkout, runner, progress, env)
        try:
            checkout.rename(sdk)
        except OSError:
            if not sdk.is_dir():
                raise
            _verify_sdk_checkout(sdk, runner, progress, env)


## @brief Probe the build commands in the SDK's exported environment.
def _sdk_tools_ready(sdk, runner, env):
    result = runner.run(
        ["/bin/bash", "-c", _SDK_CHECK, "fcplcn-tools", sdk],
        label="Проверка инструментов ESP-IDF",
        env=env,
        check=False,
    )
    if result.returncode:
        return False
    output = result.stdout.decode("utf-8", errors="replace")
    cmake = re.search(r"^cmake version (\d+)\.(\d+)", output, re.MULTILINE)
    return cmake is not None and tuple(map(int, cmake.groups())) >= (3, 22)


## @brief Prepare the isolated Python environment from the locked USB tool requirements.
def _prepare_esptool(source, python, runner, progress, env):
    tools = source / "tools/esp"
    requirements = tools / "requirements.lock.txt"
    venv = tools / ".venv"
    venv_python = venv / "bin/python"
    with deployment_lock(venv):
        if not venv_python.is_file():
            runner.run(
                [python, "-m", "venv", venv],
                label="Создание окружения esptool",
                env=env,
                capture=False,
            )
        install = [
            venv_python,
            "-m",
            "pip",
            "--disable-pip-version-check",
            "install",
            "-r",
            requirements,
        ]
        # With no index, pip can check the pinned versions and Python markers without network access.
        if runner.run(
            [*install, "--no-index"], label="Проверка версий esptool", env=env, check=False
        ).returncode:
            runner.run(install, label="Установка esptool и pyserial", env=env, capture=False)
        else:
            progress.note("esptool и pyserial уже установлены.")
        runner.run(
            [venv_python, "-m", "pip", "check"], label="Проверка зависимостей esptool", env=env
        )


def install_tools(source: Path) -> None:
    """Install or reuse the verified SDK, compiler and USB flashing environment."""
    try:
        _install_tools(source)
    except OSError as error:
        path = f" ({error.filename})" if error.filename else ""
        raise DeploymentError(
            f"Ошибка при подготовке файлов для сборки ПЛК{path}. {error.strerror or error}."
        ) from error


## @brief Coordinate dependency setup, SDK validation and ESP32-S3 tool installation.
def _install_tools(source):
    source = source.resolve()
    if (
        not (source / "tools/esp/requirements.lock.txt").is_file()
        or not (source / "firmware/CMakeLists.txt").is_file()
    ):
        raise DeploymentError("Не найдены исходники прошивки и список зависимостей esptool.")
    sdk = Path(os.environ.get("ESP_IDF_SDK_DIR") or "~/esp/esp-idf-v6.1").expanduser().resolve()
    progress = DeploymentProgress(5)
    runner = Runner()
    env = os.environ.copy()
    env["ESP_IDF_SDK_DIR"] = str(sdk)

    with progress.stage("Системные зависимости для сборки ПЛК"):
        python = _prepare_host(source, runner, progress, env)
    with progress.stage("Исходники ESP-IDF v6.1"):
        _prepare_sdk(sdk, runner, progress, env)
    with progress.stage("Компилятор и Python-окружение ESP32-S3"):
        sdk_ready = _sdk_tools_ready(sdk, runner, env)
        if sdk_ready:
            progress.note("Инструменты ESP-IDF уже готовы.")
        else:
            runner.run(
                ["/bin/bash", sdk / "install.sh", "esp32s3"],
                label="Установка инструментов ESP-IDF",
                env=env,
                capture=False,
            )
    with progress.stage("Инструменты прошивки по USB"):
        _prepare_esptool(source, python, runner, progress, env)
    with progress.stage("Проверка готовности инструментов ПЛК"):
        runner.run(
            [source / "tools/firmware/idf", "--version"],
            label="Проверка ESP-IDF",
            env=env,
            capture=False,
        )
        if not sdk_ready and not _sdk_tools_ready(sdk, runner, env):
            raise DeploymentError("Не удалось проверить компилятор ESP32-S3, Ninja и CMake 3.22+.")
        runner.run(
            [source / "tools/esp/esptool", "version"],
            label="Проверка esptool",
            env=env,
            capture=False,
        )
