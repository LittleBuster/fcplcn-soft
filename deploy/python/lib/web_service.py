## @file web_service.py
"""Install each host-side updater under the installer's own account."""

from __future__ import annotations

import hashlib
import os
from pathlib import Path
import platform
import plistlib
import re
import shlex
import subprocess
import sys
import tempfile

from .common import DeploymentError, docker_prefix, read_json


def installation_role(state: Path, expected: str | None = None) -> str:
    """The local installation owns its role. A service argument can only restrict it."""
    metadata = read_json(state / "metadata.json")
    role = metadata.get("role") if isinstance(metadata, dict) else None
    if role not in ("hub", "cloud") or (expected is not None and expected != role):
        raise DeploymentError("Тип установки FCPLCn не совпадает с назначением службы обновлений.")
    return role


## @brief Select the active release's updater command with a legacy hub fallback.
def worker_command(state: Path, role: str) -> list[str]:
    directory = state / "current/source/deploy/python"
    script = directory / "web_updater.py"
    if script.is_file():
        return [sys.executable, "-B", str(script), "--dir", str(state), "--role", role]
    legacy = directory / "hub_updater.py"
    if role == "hub" and legacy.is_file():
        return [sys.executable, "-B", str(legacy), "--dir", str(state)]
    return []


## @brief Execute a service-manager command quietly with a bounded wait.
def _run(*command):
    return (
        subprocess.run(
            command,
            stdin=subprocess.DEVNULL,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            timeout=30,
            check=False,
        ).returncode
        == 0
    )


## @brief Validate local Docker access and select variables for unattended updates.
def _environment(role):
    # Keep Homebrew, Docker Desktop and credential helpers on PATH. The session
    # manager supplies the active SSH agent socket. Never pin a stale login socket.
    paths = [entry for entry in os.get_exec_path() if os.path.isabs(entry)]
    environment = {
        "PATH": os.pathsep.join(paths),
        "HOME": str(Path.home()),
        "GIT_TERMINAL_PROMPT": "0",
    }
    keys = ("DOCKER_CONFIG", "DOCKER_CONTEXT", "DOCKER_HOST", "FCPLCN_PLATFORM")
    if role == "hub":
        keys += (
            "FCPLCN_HUB_BIND",
            "FCPLCN_MQTT_BIND",
            "FCPLCN_HUB_RECORDINGS_STORAGE",
            "FCPLCN_HUB_ANNOUNCE",
        )
    for key in keys:
        value = os.environ.get(key)
        if not value:
            continue
        if (
            (key == "DOCKER_HOST" and not value.startswith("unix:///"))
            or (key == "DOCKER_CONTEXT" and not re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9_.-]*", value))
            or (key == "DOCKER_CONFIG" and not os.path.isabs(value))
            or (key == "FCPLCN_PLATFORM" and value not in ("linux/amd64", "linux/arm64"))
        ):
            raise DeploymentError(f"Проверьте значение {key} для локального Docker.")
        environment[key] = value
    if os.environ.get("FCPLCN_DOCKER_SUDO") == "1":
        # A cached sudo ticket from installation won't survive a reboot.
        if not _run("sudo", "-n", "-k", *docker_prefix()[1:], "info"):
            raise DeploymentError(
                "Для фонового обновления нужен доступ к Docker без ввода пароля. "
                "После настройки доступа повторите установку FCPLCn."
            )
        environment["FCPLCN_DOCKER_SUDO"] = "1"
    return environment


## @brief Replace a service definition atomically after flushing it to disk.
def _write(path, data):
    path.parent.mkdir(parents=True, mode=0o700, exist_ok=True)
    handle = tempfile.NamedTemporaryFile(dir=path.parent, delete=False)
    temporary = Path(handle.name)
    try:
        with handle:
            handle.write(data)
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(temporary, path)
    finally:
        temporary.unlink(missing_ok=True)


## @brief Escape one systemd value and reject embedded control characters.
def _quote(value):
    # systemd expands specifiers even in quotes. The ':' prefix on ExecStart
    # disables its separate $VAR expansion. No shell is involved.
    if any(ord(c) < 32 or ord(c) == 127 for c in value):
        raise DeploymentError("В пути или переменных окружения есть управляющие символы.")
    return '"' + value.replace("\\", "\\\\").replace('"', '\\"').replace("%", "%%") + '"'


## @brief Install or remove the appropriate user or system unit for this installation.
def _systemd(state_id, uid, command, remove, role):
    directory = (
        Path(os.getenv("XDG_CONFIG_HOME") or Path.home() / ".config") / "systemd/user"
        if uid
        else Path("/etc/systemd/system")
    )
    unit = directory / f"fcplcn-{role}-update-{state_id}.service"
    manager = ["systemctl", "--user"] if uid else ["systemctl"]
    if remove:
        if not unit.is_file():
            return
        if not _run(*manager, "disable", "--now", unit.name):
            raise DeploymentError("Проверьте остановку службы " + unit.name + ".")
        unit.unlink()
        _run(*manager, "daemon-reload")
        return
    if not _run(*manager, "show", "--property=Version"):
        raise DeploymentError("Недоступен менеджер служб systemd для текущего пользователя.")
    lines = [
        "[Unit]",
        f"Description=FCPLCn {role} web updates",
        "After=network-online.target" + ("" if uid else " docker.service"),
        "",
        "[Service]",
        "Type=exec",
        "UMask=0077",
        "Restart=always",
        "RestartSec=10",
        "ExecStart=:" + " ".join(_quote(arg) for arg in command),
    ]
    lines.extend(
        "Environment=" + _quote(f"{key}={value}") for key, value in _environment(role).items()
    )
    lines.extend(
        ["", "[Install]", "WantedBy=" + ("default.target" if uid else "multi-user.target"), ""]
    )
    _write(unit, "\n".join(lines).encode())
    if not (
        _run(*manager, "daemon-reload")
        and _run(*manager, "enable", unit.name)
        and _run(*manager, "restart", unit.name)
    ):
        raise DeploymentError("Проверьте запуск службы " + unit.name + ".")


## @brief Manage the updater LaunchAgent in the current macOS login session.
def _launchd(state_id, uid, command, remove, role):
    label = f"org.fcplcn.{role}-update-{state_id}"
    path = Path.home() / "Library/LaunchAgents" / (label + ".plist")
    domain = f"gui/{uid}"
    target = domain + "/" + label
    if remove and not path.is_file():
        return
    if not remove:
        data = plistlib.dumps(
            {
                "Label": label,
                "ProgramArguments": command,
                "KeepAlive": True,
                "EnvironmentVariables": _environment(role),
                "Umask": 0o077,
                "ThrottleInterval": 10,
                "ProcessType": "Background",
            }
        )
        _write(path, data)
    if _run("launchctl", "print", target) and not _run("launchctl", "bootout", target):
        raise DeploymentError("Проверьте остановку службы " + label + ".")
    if remove:
        path.unlink()
    elif not _run("launchctl", "bootstrap", domain, str(path)):
        raise DeploymentError("Проверьте запуск службы " + label + " в сеансе macOS.")


def configure_web_service(state: Path, action: str, role: str | None = None) -> None:
    """Run after a successful managed deployment. Service issues are nonfatal."""
    if action not in ("install", "update", "restore", "rollback", "remove"):
        return
    remove = action == "remove"
    command = []
    try:
        state = state.resolve()
        role = installation_role(state, role)
        state_id = hashlib.sha256(os.fsencode(state)).hexdigest()[:16]
        command = worker_command(state, role)
        # A rollback can return to a release which predates web updates.
        remove = remove or not command
        system, uid = platform.system(), os.geteuid()
        if system == "Darwin" and uid:
            _launchd(state_id, uid, command, remove, role)
        elif system == "Linux":
            _systemd(state_id, uid, command, remove, role)
        else:
            raise DeploymentError(
                "Автозапуск доступен через systemd или в сеансе пользователя macOS."
            )
        if not remove:
            application = "хаба" if role == "hub" else "облака"
            print(f"Включён автозапуск службы веб-обновлений {application}.")
    except (OSError, ValueError, subprocess.TimeoutExpired, DeploymentError) as error:
        reason = (
            str(error)
            if isinstance(error, DeploymentError)
            else "Проверьте доступ к менеджеру служб."
        )
        print("Предупреждение. " + reason, file=sys.stderr)
        if not remove and command:
            print(
                "Для ручного запуска службы выполните команду и оставьте терминал открытым\n  "
                + shlex.join(command),
                file=sys.stderr,
            )
