## @file recovery.py
"""Durable recovery checkpoints for changes to a deployment's live data."""

from __future__ import annotations

from pathlib import Path
import shlex

from .common import DeploymentError, atomic_json, read_json, sync_directory
from .progress import DeploymentProgress


## @brief Locate the installation's durable recovery checkpoint.
def _record_path(state):
    return Path(state) / ".deployment-recovery.json"


## @brief Validate the recorded operation and ignore an update already published.
def pending_recovery(state):
    path = _record_path(state)
    if not path.exists():
        return None
    entry = read_json(path)
    if (
        not isinstance(entry, dict)
        or entry.get("version") != 1
        or entry.get("phase") not in ("update", "switch", "change-address", "restoring", "restored")
        or not all(
            isinstance(entry.get(key), str) and entry[key]
            for key in ("role", "project", "platform", "revision")
        )
    ):
        raise DeploymentError("Повреждена запись о восстановлении установки FCPLCn.")
    if entry["phase"] in ("update", "switch", "change-address"):
        if not isinstance(entry.get("safety"), str) or not entry["safety"]:
            raise DeploymentError("В записи восстановления отсутствует путь к резервной копии.")
        current = Path(state) / "current/release.json"
        # A committed upgrade can leave its checkpoint behind if the process dies after publish.
        if (
            entry["phase"] == "update"
            and current.is_file()
            and read_json(current).get("revision") == entry["revision"]
        ):
            return None
    elif (
        not isinstance(entry.get("source"), str)
        or not entry["source"]
        or not isinstance(entry.get("digest"), str)
        or not entry["digest"]
        or "safety" not in entry
        or (entry.get("safety") is not None and not isinstance(entry["safety"], str))
    ):
        raise DeploymentError("Повреждена запись о выбранной резервной копии FCPLCn.")
    return entry


## @brief Persist the operation phase and backup identity before changing live data.
def save_recovery(
    stack, phase, safety, *, source=None, digest=None, address_files_pending=False, verify_https=False
):
    entry = {
        "version": 1,
        "phase": phase,
        "revision": stack.record["revision"],
        "role": stack.role,
        "project": stack.project,
        "platform": stack.metadata["platform"],
        "domain": stack.metadata.get("domain", ""),
        "safety": str(Path(safety).resolve()) if safety is not None else None,
    }
    if source is not None:
        entry.update(source=str(source), digest=digest)
    if phase == "switch":
        entry["verifyHttps"] = verify_https
    if phase == "change-address":
        # During setup and rollback the four address files can belong to different hosts.
        entry["addressFilesPending"] = address_files_pending
    if phase in ("update", "switch", "change-address", "restored"):
        # Detached services may accept writes before the installer commits the release,
        # new address or completed restore. Keep the exact stack used at startup.
        entry["candidate"] = {"metadata": stack.metadata, "release": stack.record}
    atomic_json(_record_path(stack.state), entry)
    sync_directory(stack.state)
    return entry


## @brief Write the first checkpoint while the previous deployment's data is still untouched.
def begin_recovery(stack, phase, safety, *, resume, **details):
    """Only for a fresh operation under the deployment lock, never an interrupted restore."""
    try:
        return save_recovery(stack, phase, safety, **details)
    except BaseException:
        # A failed directory fsync can leave a visible marker after the atomic rename.
        # Neither the candidate nor a restore writer has had access to the data yet.
        path = _record_path(stack.state)
        try:
            path.with_name(path.name + ".new").unlink(missing_ok=True)
            path.unlink(missing_ok=True)
            sync_directory(stack.state)
        except OSError as cleanup_error:
            DeploymentProgress.note(
                f"Проверьте запись восстановления {path}. Ошибка очистки — {cleanup_error}"
            )
        if resume is not None:
            try:
                resume.start()
            except Exception as start_error:
                raise DeploymentError(
                    f"Данные не изменены. Не удалось запустить прежнюю версию. "
                    f"Резервная копия сохранена в {safety}. Ошибка запуска — {start_error}"
                ) from start_error
        raise


## @brief Flush the published release and directory entries before clearing recovery.
def finish_recovery(stack):
    path = _record_path(stack.state)
    if not path.exists():
        return
    # Keep a durable recovery record until the running release and its links are published.
    for directory in (stack.release, stack.release.parent, stack.state):
        sync_directory(directory)
    path.unlink()
    sync_directory(stack.state)


## @brief Resume a compatible release switch in place or restore the recorded backup.
def recovery_command(state, entry):
    switching = entry.get("phase") == "switch"
    command = (
        ["./install.sh", "install", entry["role"]]
        if switching
        else ["./deploy/manage.sh", entry["role"], "restore"]
    )
    command.extend(["--dir", str(state)])
    if project := entry.get("project"):
        command.extend(["--project", project])
    if not switching:
        command.extend(["--backup", entry.get("source") or entry["safety"]])
    return shlex.join(command)


## @brief Block conflicting changes and report how to resume recovery.
def require_recovered(state):
    if entry := pending_recovery(state):
        raise DeploymentError(
            "Установка ожидает восстановления. Выполните " + recovery_command(state, entry)
        )
