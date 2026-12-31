## @file recovery.py
"""Durable recovery checkpoints for changes to a deployment's live data."""

from __future__ import annotations

from pathlib import Path
import shlex

from .common import DeploymentError, atomic_json, read_json, sync_directory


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
        or entry.get("phase") not in ("update", "change-address", "restoring", "restored")
        or not all(
            isinstance(entry.get(key), str) and entry[key]
            for key in ("role", "project", "platform", "revision")
        )
    ):
        raise DeploymentError("Повреждена запись о восстановлении установки FCPLCn.")
    if entry["phase"] in ("update", "change-address"):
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
def save_recovery(stack, phase, safety, *, source=None, digest=None):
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
    atomic_json(_record_path(stack.state), entry)
    sync_directory(stack.state)
    return entry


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


## @brief Build a shell-quoted restore command for the recorded backup.
def recovery_command(state, entry):
    backup = entry.get("source") or entry["safety"]
    return (
        f"./deploy/manage.sh {entry['role']} restore --dir {shlex.quote(str(state))} "
        f"--backup {shlex.quote(backup)}"
    )


## @brief Block conflicting changes and report how to resume recovery.
def require_recovered(state):
    if entry := pending_recovery(state):
        raise DeploymentError(
            "Установка ожидает восстановления данных. Выполните " + recovery_command(state, entry)
        )
