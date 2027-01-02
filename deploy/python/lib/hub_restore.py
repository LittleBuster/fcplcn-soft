## @file hub_restore.py
"""Transfer a portable backup into an installed hub through its own offline CLI."""

from __future__ import annotations

from concurrent.futures import ThreadPoolExecutor
import getpass
import hashlib
import json
import os
from pathlib import Path
import stat
import sys
import tempfile
import warnings

from .common import DeploymentError, atomic_json, sync_directory
from .console_style import truncate
from .docker import HUB_RECORDINGS_OVERRIDE, HUB_RECORDINGS_VOLUME
from .progress import DeploymentProgress
from .terminal_menu import choose

RECORDINGS = "/var/lib/fcplcn-recordings"


## @brief Require an interactive session and locate the target hub for a ZIP restore.
def select_installation(args, default):
    if args.role != "hub":
        raise DeploymentError("Восстановление из ZIP поддерживается только для хаба.")
    if not sys.stdin.isatty() or args.yes:
        raise DeploymentError(
            "Восстановление хаба из ZIP требует паролей и подтверждения в терминале."
        )
    state = default
    if args.dir is None:
        answer = input(f"Каталог установленного хаба [{default}]: ").strip()
        if answer:
            state = Path(answer).expanduser().resolve()
    if not (state / "current/release.json").is_file():
        raise DeploymentError(
            "В этом каталоге нет установки FCPLCn. Сначала установите и запустите хаб."
        )
    return state


## @brief Require a terminal capable of hidden password input.
def _password(prompt):
    # Never fall back to reading an echoed password when the terminal is unsuitable.
    with warnings.catch_warnings():
        warnings.simplefilter("error", getpass.GetPassWarning)
        try:
            return getpass.getpass(prompt)
        except getpass.GetPassWarning as error:
            raise DeploymentError("Терминал не поддерживает скрытый ввод пароля.") from error


## @brief Stream the request header and archive to the hub and hash the transferred bytes.
def _send(pipe, archive, fields):
    digest = hashlib.sha256()
    with pipe:
        pipe.write(json.dumps(fields, ensure_ascii=False).encode("utf-8") + b"\n")
        for chunk in iter(lambda: archive.read(1024 * 1024), b""):
            digest.update(chunk)
            pipe.write(chunk)
    return digest.hexdigest()


def _invoke(stack, archive, operation, fields, override=None):
    """Keep passwords off disk and out of argv and the container environment."""
    archive.seek(0)
    read_fd, write_fd = os.pipe()
    # The runner drains stdout/stderr while we stream the ZIP into its stdin.
    # Close the reader before waiting for a writer if Docker exits early.
    with ThreadPoolExecutor(max_workers=1) as pool:
        with os.fdopen(read_fd, "rb") as reader:
            sent = pool.submit(_send, os.fdopen(write_fd, "wb"), archive, fields)
            extra = ["-f", str(override)] if override else []
            result = stack.compose(
                extra
                + [
                    "run",
                    "--rm",
                    "--no-deps",
                    "-T",
                    "hub",
                    "node",
                    "dist/server/backup/cli.js",
                    operation,
                ],
                stdin=reader,
                check=False,
                label="Перенос данных хаба из ZIP",
            )
        if result.returncode:
            # Only the hub's public diagnostic may be displayed. Never echo Docker logs.
            for line in (result.stderr or b"").decode("utf-8", errors="replace").splitlines():
                if line.startswith("FCPLCn: "):
                    raise DeploymentError(truncate(line[8:], 500))
            raise DeploymentError(
                "Не удалось обработать ZIP. Проверьте Docker и обновите хаб до версии с поддержкой переноса."
            )
        digest = sent.result()
    try:
        response = json.loads(result.stdout)
    except (ValueError, TypeError) as error:
        raise DeploymentError("Не получено подтверждение от хаба.") from error
    if not isinstance(response, dict):
        raise DeploymentError("Неверный ответ хаба.")
    if operation == "preview":
        if response.get("sha256") != digest:
            raise DeploymentError("Проверка контрольной суммы ZIP не пройдена.")
    elif response.get("ok") is not True or fields["sha256"] != digest:
        raise DeploymentError("Хаб не подтвердил восстановление проверенной копии.")
    return response


## @brief Validate the returned archive details before displaying the restore summary.
def _preview(info):
    counts = ("plcs", "cameras", "scenes", "screens", "requiredBytes", "mqttPort")
    if (
        any(type(info.get(key)) is not int or info[key] < 0 for key in counts)
        or any(
            not isinstance(info.get(key), str)
            for key in ("createdAt", "version", "mqttHost", "recordingsPath")
        )
        or not isinstance(info.get("cloud"), bool)
    ):
        raise DeploymentError("Хаб вернул неполное описание копии.")

    ## @brief Limit archive-supplied text to a single printable console line.
    def field(name):
        return truncate(str(info.get(name) or "—"), 240)

    print(f"\n  Копия FCPLCn {field('version')} от {field('createdAt')}")
    print(
        f"  ПЛК {info['plcs']}  ·  камеры {info['cameras']}  ·  сценарии {info['scenes']}  ·  экраны {info['screens']}"
    )
    if info.get("historyFrom") or info.get("historyTo"):
        print(f"  История с {field('historyFrom')} по {field('historyTo')}")
    print(
        f"  MQTT {field('mqttHost')}:{info['mqttPort']}  ·  облако {'привязано' if info['cloud'] else 'не привязано'}"
    )
    print(f"  Требуется места на диске {(info['requiredBytes'] + 1048575) // 1048576} МиБ")
    print(f"  Хранилище записей в копии — {field('recordingsPath')}")
    print("  Видеозаписи в ZIP не входят. Проверьте путь к диску на новом хабе.")
    print(
        "  Перед переносом отключите исходный хаб. Для подключения ПЛК сохраните адрес и порт MQTT."
    )


## @brief Start selected hub services from local images and wait for readiness.
def _start(stack, *services, recreate=False):
    changes = ["--force-recreate", "--no-deps"] if recreate else ["--no-recreate"]
    stack.compose(
        [
            "up",
            "--detach",
            "--no-build",
            *changes,
            "--pull",
            "never",
            "--wait",
            "--wait-timeout",
            "180",
            *services,
        ],
        label="Запуск служб хаба и проверка готовности",
    )


## @brief Validate an independent recording directory and its on-disk marker.
def _external_directory(stack, value):
    directory = Path(value).expanduser()
    if not directory.is_absolute() or directory.is_symlink() or not directory.is_dir():
        raise DeploymentError(
            "Выберите существующую папку по абсолютному пути без символической ссылки."
        )
    directory = directory.resolve(strict=True)
    checkout = Path(__file__).resolve().parents[3]
    reserved = (
        stack.state.resolve(),
        checkout,
        Path.home() / ".docker",
        *map(
            Path,
            (
                "/bin",
                "/boot",
                "/dev",
                "/etc",
                "/lib",
                "/lib64",
                "/proc",
                "/root/.docker",
                "/sbin",
                "/sys",
                "/usr",
                "/var/lib/docker",
                "/var/run",
                "/private/var/run",
                "/private/etc",
                "/System",
                "/Applications",
            ),
        ),
    )
    if (
        any(directory.is_relative_to(path) or path.is_relative_to(directory) for path in reserved)
        or (directory.is_relative_to("/run") and not directory.is_relative_to("/run/media"))
        or any(part.startswith(".") for part in directory.parts)
        or (directory / "docker.sock").exists()
        or not str(directory).isprintable()
        or any(c in str(directory) for c in "$:")
    ):
        raise DeploymentError(
            "Выберите отдельную папку для видеозаписей вне системных и служебных каталогов."
        )
    marker = directory / ".fcplcn-recordings"
    if (
        not marker.is_file()
        or not stat.S_ISREG(marker.lstat().st_mode)
        or marker.stat().st_dev != directory.stat().st_dev
    ):
        raise DeploymentError(
            "В выбранной папке нет обычного файла .fcplcn-recordings на том же диске."
        )
    return str(directory)


## @brief Choose the local recording mount independently of the portable hub data.
def _select_storage(stack):
    mounts = stack.resolved_config()["services"]["hub"].get("volumes", [])
    current = next((mount for mount in mounts if mount["target"] == RECORDINGS), None)
    if not current:
        raise DeploymentError("Обновите хаб до версии с поддержкой видеозаписей.")
    external = current["type"] == "bind"
    options = {
        "1": (
            "Оставить текущее хранилище",
            current["source"] if external else "Встроенное хранилище хаба",
            "keep",
        ),
        "2": ("Выбрать папку на диске", "В папке уже должен быть файл .fcplcn-recordings", "disk"),
    }
    if external:
        options["3"] = ("Встроенное хранилище хаба", "Без подключения внешнего диска", "internal")
    choice = choose(
        "Видеозаписи хаба", options, "Куда записывать видео", "Отмена", "Отменить восстановление"
    )
    if choice is None:
        raise DeploymentError("Восстановление отменено.")
    if choice == "keep":
        if external:
            _external_directory(stack, current["source"])
        return None
    if choice == "disk":
        source = _external_directory(stack, input("Существующая папка для видеозаписей: ").strip())
        mount = {
            "type": "bind",
            "source": source,
            "target": RECORDINGS,
            "bind": {"create_host_path": False},
        }
    else:
        source = HUB_RECORDINGS_VOLUME
        mount = {"type": "volume", "source": source, "target": RECORDINGS}
    print(f"Выбрано хранилище {source}")
    return {
        "services": {
            "hub": {"volumes": [mount], "environment": {"FCPLCN_HUB_RECORDINGS_STORAGE": source}}
        }
    }


## @brief Preview and confirm the transfer, then restore through the hub's offline CLI.
def restore_hub_zip(stack, path):
    if not stack.uses_hub_database:
        raise DeploymentError("Для восстановления из ZIP нужен установленный хаб с PostgreSQL.")
    if path is None:
        path = Path(input("Файл резервной копии ZIP: ").strip())
    path = path.expanduser().resolve()
    if not path.is_file() or path.suffix.lower() != ".zip":
        raise DeploymentError("Укажите существующий файл резервной копии .zip.")
    storage = _select_storage(stack)
    override = stack.state / HUB_RECORDINGS_OVERRIDE
    progress = DeploymentProgress(4)
    print(f"\nХаб {stack.project} в {stack.state} будет временно остановлен для проверки ZIP.")
    with path.open("rb") as archive, tempfile.TemporaryDirectory(dir=stack.state) as staging:
        # Both offline calls see the proposed disk. An interrupted or rejected
        # restore must never expose it to the old hub's retention policy.
        trial = Path(staging) / "recordings.compose.json" if storage else None
        if trial:
            atomic_json(trial, storage)
        fields = {
            "password": _password("Пароль архива ZIP: "),
            "adminPassword": _password("Текущий пароль администратора целевого хаба: "),
            "enableRecordings": False,
            "confirm": False,
        }
        running = set(
            stack.output(
                ["ps", "--services", "--status", "running", "--status", "restarting"]
            ).splitlines()
        )
        start_hub = "hub" in running
        recreate = False
        try:
            with progress.stage("Подготовка установленного хаба"):
                # Stop even a crash-looping process before the offline CLI can open its stores.
                stack.compose(["stop", "--timeout", "60", "hub"], label="Остановка хаба")
                _start(stack, "db", "broker")
            with progress.stage("Проверка архива и совместимости"):
                with progress.activity("Проверяю ZIP в контейнере хаба"):
                    info = _invoke(stack, archive, "preview", fields, trial)
                _preview(info)
            if info["cameras"]:
                answer = input("Включить запись с настроенных камер после переноса? [да/Нет]: ")
                fields["enableRecordings"] = answer.strip().lower() in ("да", "yes", "y")
            print("Данные, настройки и учётная запись этого хаба будут заменены содержимым копии.")
            if input("Для подтверждения введите ВОССТАНОВИТЬ: ").strip() != "ВОССТАНОВИТЬ":
                print("Восстановление отменено.")
                return
            with progress.stage("Перенос данных и настроек"):
                if storage:
                    mount = storage["services"]["hub"]["volumes"][0]
                    if mount["type"] == "bind":
                        _external_directory(stack, mount["source"])
                with progress.activity("Восстанавливаю проверенную копию"):
                    _invoke(
                        stack,
                        archive,
                        "restore",
                        {**fields, "sha256": info["sha256"], "confirm": True},
                        trial,
                    )
                    # The import is committed. A previous attempt can have replaced the
                    # override but left a stopped container with the old mount.
                    start_hub = False
                    try:
                        recreate = storage is not None or override.is_file()
                        if storage:
                            atomic_json(override, storage)
                        if recreate:
                            sync_directory(override.parent)
                    except OSError as error:
                        raise DeploymentError(
                            "Данные из ZIP восстановлены. Хаб остановлен, поскольку не удалось "
                            "подтвердить сохранение настроек диска видеозаписей. "
                            f"Проверьте место и права на запись в {override.parent}, затем "
                            "повторите восстановление из того же ZIP. Выберите тот же диск "
                            "и введите пароль администратора из копии."
                        ) from error
                    start_hub = True
        finally:
            if start_hub:
                with progress.stage("Запуск хаба и проверка готовности"):
                    _start(stack, "hub", recreate=recreate)
            else:
                temporary = sorted({"db", "broker"} - running)
                if temporary:
                    stack.compose(
                        ["stop", "--timeout", "60", *temporary], label="Остановка временных служб"
                    )
    print("Хаб восстановлен. Войдите с логином и паролем из резервной копии.")
