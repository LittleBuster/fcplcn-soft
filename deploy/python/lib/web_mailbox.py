"""Two one-way bind mounts between one installer and its application container."""
from __future__ import annotations

import os
from pathlib import Path
import re
import secrets
import time

from .common import DeploymentError, atomic_json


def prepare_mailbox(state):
    directory = Path(state) / "web-update"
    # Outside runtime so commands cannot enter a backup or survive a restore.
    # The parent is private to the installer. UID 1000 in Docker may only read
    # status or signal a request in a separate, otherwise empty bind mount.
    for path, mode in ((directory, 0o700), (directory / "status", 0o755),
                       (directory / "requests", 0o733)):
        if path.is_symlink():
            raise DeploymentError("Некорректный каталог службы обновлений.")
        path.mkdir(mode=mode, exist_ok=True)
        path.chmod(mode)
    return directory


class Mailbox:
    """The host never opens files or accepts command arguments from the container."""

    def __init__(self, state):
        directory = prepare_mailbox(state)
        self.status = directory / "status" / "state.json"
        self.requests = directory / "requests"
        self.nonce = secrets.token_hex(16)

    def publish(self, data):
        # Create with the final permissions before the atomic rename, even when
        # running as root while the web service runs as UID 1000.
        path = self.status.with_suffix(".pending")
        atomic_json(path, {**data, "nonce": self.nonce})
        path.chmod(0o644)
        os.replace(path, self.status)

    def invalidate(self):
        self.nonce = secrets.token_hex(16)
        # Discard only empty directories in our signal format. Never open a file,
        # follow a symlink or remove contents supplied by the container.
        try:
            for path in self.requests.iterdir():
                if re.fullmatch(r"(check|install)-[0-9a-f]{32}", path.name):
                    try:
                        path.rmdir()
                    except OSError:
                        pass
        except OSError:
            pass

    def accept(self, action):
        # Only the current unpredictable name is meaningful. rmdir never follows a link.
        path = self.requests / (action + "-" + self.nonce)
        try:
            age = time.time() - path.lstat().st_mtime
            path.rmdir()
        except OSError:
            return None
        if not -3 <= age <= 10:
            return None
        job = self.nonce
        self.invalidate()
        return job

    def heartbeat(self):
        try:
            os.utime(self.status, follow_symlinks=False)
        except OSError:
            pass
