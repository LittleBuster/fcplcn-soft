## @file common.py
"""Process execution, private state files and single-writer deployment locks."""

from __future__ import annotations

import contextlib
import hashlib
import json
import os
from pathlib import Path
import platform
import subprocess


class DeploymentError(RuntimeError):
    """An actionable error that does not disclose secret process output."""


DOCKER_ENVIRONMENT = (
    "DOCKER_HOST",
    "DOCKER_CONTEXT",
    "DOCKER_CONFIG",
    "DOCKER_TLS_VERIFY",
    "DOCKER_CERT_PATH",
    "FCPLCN_PROJECT",
    "FCPLCN_DOMAIN",
    "FCPLCN_RUNTIME_DIR",
    "FCPLCN_PUBLIC_HOST",
    "FCPLCN_CADDY_TLS_POLICY",
    "FCPLCN_CLOUD_HTTP_PORT",
    "FCPLCN_CLOUD_HTTPS_PORT",
    "FCPLCN_CLOUD_MQTT_PORT",
    "FCPLCN_CLOUD_PUBLIC_ORIGIN",
    "FCPLCN_CLOUD_IMAGE",
    "FCPLCN_HUB_DATABASE_PASSWORD",
    "FCPLCN_HUB_DATABASE_ADMIN_PASSWORD",
    "FCPLCN_HUB_BIND",
    "FCPLCN_HUB_BROKER_AUTH_DIR",
    "FCPLCN_HUB_IMAGE",
    "FCPLCN_HUB_LAN_ADDRESS",
    "FCPLCN_HUB_MQTT_PASSWORD",
    "FCPLCN_HUB_MQTT_USERNAME",
    "FCPLCN_HUB_PASSWORD",
    "FCPLCN_HUB_PORT",
    "FCPLCN_MQTT_BIND",
    "FCPLCN_MQTT_PORT",
    "FCPLCN_HUB_RECORDINGS_STORAGE",
    "FCPLCN_NODE_RUNTIME_IMAGE",
    "FCPLCN_PLC_ID",
    "FCPLCN_PLC_PASSWORD",
)


def docker_prefix():
    """Preserve only named Docker/Compose inputs; secret values stay out of argv."""
    if os.environ.get("FCPLCN_DOCKER_SUDO") == "1":
        return ["sudo", "--preserve-env=" + ",".join(DOCKER_ENVIRONMENT), "docker"]
    return ["docker"]


class Runner:
    """Execute argument arrays; callers must supply a harmless operation label."""

    ## @brief Execute a subprocess and report failures using the supplied operation label.
    def run(
        self,
        arguments,
        *,
        label="Выполнение команды",
        env=None,
        stdout=None,
        stdin=None,
        capture=True,
        check=True,
        timeout=None,
    ):
        try:
            result = subprocess.run(
                [str(arg) for arg in arguments],
                env=env,
                stdin=stdin,
                stdout=stdout if stdout is not None else (subprocess.PIPE if capture else None),
                stderr=subprocess.PIPE if capture else None,
                check=False,
                timeout=timeout,
            )
        except subprocess.TimeoutExpired as error:
            raise DeploymentError(f"{label}. Время ожидания истекло.") from error
        except OSError as error:
            raise DeploymentError(
                f"{label}: не удалось запустить программу ({error.strerror})."
            ) from error
        if check and result.returncode:
            raise DeploymentError(f"{label}: команда завершилась с кодом {result.returncode}.")
        return result

    ## @brief Decode captured stdout as UTF-8 and strip surrounding whitespace.
    def output(self, arguments, **kwargs):
        result = self.run(arguments, **kwargs)
        return (result.stdout or b"").decode("utf-8", errors="replace").strip()


def atomic_json(path, value):
    """Commit one private JSON file without exposing partially written state."""
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    temporary = path.with_name(path.name + ".new")
    descriptor = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(descriptor, "w", encoding="utf-8") as stream:
        json.dump(value, stream, ensure_ascii=False, indent=2)
        stream.write("\n")
        stream.flush()
        os.fsync(stream.fileno())
    os.replace(temporary, path)


## @brief Flush directory entry changes after a recovery checkpoint update.
def sync_directory(path):
    descriptor = os.open(path, os.O_RDONLY | os.O_DIRECTORY)
    try:
        os.fsync(descriptor)
    finally:
        os.close(descriptor)


## @brief Read UTF-8 JSON and identify unreadable state files by name.
def read_json(path):
    try:
        return json.loads(Path(path).read_text(encoding="utf-8"))
    except (OSError, ValueError) as error:
        raise DeploymentError(f"Не удалось прочитать файл состояния {Path(path).name}.") from error


## @brief Hash an archive incrementally to bound memory use.
def sha256_file(path):
    digest = hashlib.sha256()
    with Path(path).open("rb") as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


## @brief Choose a persistent directory for the role, OS and account.
def default_state(role):
    if platform.system() == "Darwin":
        return Path.home() / "Library/Application Support/FCPLCn" / role
    if hasattr(os, "geteuid") and os.geteuid() == 0:
        return Path("/opt/fcplcn") / role
    return Path.home() / ".local/share/fcplcn" / role


## @brief Resolve the Docker target from an explicit override or host architecture.
def host_platform():
    explicit = os.environ.get("FCPLCN_PLATFORM")
    if explicit:
        if explicit not in ("linux/amd64", "linux/arm64"):
            raise DeploymentError(
                "Поддерживаются только 64-битные архитектуры linux/amd64 и linux/arm64."
            )
        return explicit
    machine = platform.machine().lower()
    if machine in ("arm64", "aarch64"):
        return "linux/arm64"
    if machine in ("x86_64", "amd64"):
        return "linux/amd64"
    raise DeploymentError(f"Архитектура {machine} пока не поддерживается.")


_LOCK_BUSY = "Другая операция FCPLCn уже выполняется. Проверьте каталог блокировки."


def _release_legacy_owner(lock):
    """Only remove a dead owner's record from the directory we inspected."""
    directory = os.open(lock, os.O_RDONLY | os.O_DIRECTORY)
    try:
        owner = lock / "owner.json"
        if not owner.exists():
            return
        record = read_json(owner)
        pid = record.get("pid") if isinstance(record, dict) else None
        if type(pid) is not int or pid <= 0:
            raise DeploymentError(_LOCK_BUSY)
        try:
            os.kill(pid, 0)
        except ProcessLookupError:
            # An old installer may have replaced the directory while we checked the PID.
            os.unlink("owner.json", dir_fd=directory)
        else:
            raise DeploymentError(_LOCK_BUSY)
    except (OSError, OverflowError) as error:
        raise DeploymentError(_LOCK_BUSY) from error
    finally:
        os.close(directory)


def _reserve_legacy_lock(lock):
    """Keep earlier installers out while holding the kernel lock on the state directory."""
    if lock.is_symlink():
        raise DeploymentError(_LOCK_BUSY)
    if lock.is_file():
        # A previous holder of the kernel lock may have died before unlinking its marker.
        if lock.stat().st_size:
            raise DeploymentError(_LOCK_BUSY)
        return
    if lock.is_dir():
        _release_legacy_owner(lock)
        # A legacy writer only starts work after renaming owner.json.new. If it
        # won that race, rmdir fails and its published owner remains untouched.
        (lock / "owner.json.new").unlink(missing_ok=True)
        try:
            lock.rmdir()
        except OSError as error:
            raise DeploymentError(_LOCK_BUSY) from error
    try:
        # A file also blocks a legacy owner still between mkdir and atomic_json.
        lock.touch(mode=0o600, exist_ok=False)
    except FileExistsError as error:
        raise DeploymentError(_LOCK_BUSY) from error


@contextlib.contextmanager
def deployment_lock(state):
    """Serialize writers on a stable inode, released by the OS even after a crash."""
    # The Windows USB utility imports this module but never runs the POSIX installer.
    import fcntl

    state = Path(state)
    state.mkdir(parents=True, exist_ok=True, mode=0o700)
    descriptor = os.open(state, os.O_RDONLY | os.O_DIRECTORY)
    try:
        try:
            fcntl.flock(descriptor, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError as error:
            raise DeploymentError(_LOCK_BUSY) from error
        lock = state / ".deployment-lock"
        _reserve_legacy_lock(lock)
        try:
            yield
        finally:
            lock.unlink()
    finally:
        os.close(descriptor)


def point_release(state, name, release):
    """Atomically publish a relative link, also on macOS with Unicode paths."""
    state = Path(state)
    temporary = state / ("." + name + "-next")
    temporary.unlink(missing_ok=True)
    temporary.symlink_to(os.path.relpath(release, state), target_is_directory=True)
    os.replace(temporary, state / name)
