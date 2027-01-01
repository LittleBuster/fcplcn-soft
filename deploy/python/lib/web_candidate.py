## @file web_candidate.py
"""Check the installed application's main branch and its multi-platform image."""

from __future__ import annotations

from functools import lru_cache
import json
import os
import re
import subprocess
import tempfile

from .app_version import app_version
from .common import DeploymentError, docker_prefix
from .sources import default_image, github_repository


_COMMIT = re.compile(r"[a-f0-9]{40}")
_PLATFORMS = {"linux/amd64", "linux/arm64"}
_GIT_ERROR = "Не удалось проверить main. Проверьте сеть и доступ службы обновлений к GitHub."
_REGISTRY_ERROR = (
    "Не удалось проверить образ приложения. Проверьте сеть и вход в ghcr.io "
    "под пользователем службы обновлений."
)


## @brief Run bounded Git or registry queries and expose only user-safe errors.
def _query(command, timeout=15):
    error = _GIT_ERROR if command[0] == "git" else _REGISTRY_ERROR
    env = dict(
        os.environ,
        GIT_TERMINAL_PROMPT="0",
        GCM_INTERACTIVE="never",
        GIT_ASKPASS="/usr/bin/false",
        SSH_ASKPASS_REQUIRE="never",
        GIT_SSH_COMMAND="ssh -o BatchMode=yes -o ConnectTimeout=8",
    )
    try:
        result = subprocess.run(
            command,
            env=env,
            stdin=subprocess.DEVNULL,
            capture_output=True,
            start_new_session=True,
            timeout=timeout,
        )
    except subprocess.TimeoutExpired:
        raise DeploymentError("Время ожидания истекло. " + error) from None
    except OSError:
        raise DeploymentError(error) from None
    if result.returncode:
        # Never pass git, Docker or credential-helper diagnostics to the panel.
        if command[0] != "git":
            diagnostic = result.stderr.lower()
            if "buildx" in command and (
                b"unknown flag: --raw" in diagnostic
                or (b"buildx" in diagnostic and b"command" in diagnostic)
            ):
                return _query(_docker() + ["manifest", "inspect", command[-1]])
            if any(
                reason in diagnostic
                for reason in (
                    b"not found",
                    b"manifest unknown",
                    b"manifest_unknown",
                    b"no such manifest",
                )
            ):
                raise DeploymentError(
                    "В main есть изменения. Образ ещё не опубликован "
                    "в GHCR. Дождитесь завершения сборки GitHub Actions."
                )
        raise DeploymentError(error)
    return result.stdout


## @brief Build a Docker command prefix that cannot prompt for a sudo password.
def _docker():
    prefix = docker_prefix()
    if prefix[0] == "sudo":
        prefix.insert(1, "-n")
    return prefix


## @brief Require a multi-platform manifest with Linux images for both supported CPUs.
def _published(image):
    raw = _query(_docker() + ["buildx", "imagetools", "inspect", "--raw", image])
    try:
        index = json.loads(raw)
    except (ValueError, RecursionError):
        raise DeploymentError(_REGISTRY_ERROR) from None
    manifests = index.get("manifests") if isinstance(index, dict) else None
    if not isinstance(manifests, list) or index.get("schemaVersion") != 2:
        raise DeploymentError("В GHCR отсутствует общий манифест образа для amd64 и arm64.")
    platforms = set()
    for item in manifests:
        if not isinstance(item, dict) or not re.fullmatch(
            r"sha256:[a-f0-9]{64}", str(item.get("digest"))
        ):
            continue
        target = item.get("platform")
        if isinstance(target, dict) and target.get("os") == "linux":
            platforms.add("linux/" + str(target.get("architecture")))
    if not _PLATFORMS <= platforms:
        raise DeploymentError("Дождитесь публикации образа для обеих платформ amd64 и arm64.")


## @brief Check that main still contains the installation and derive the offered version.
@lru_cache(maxsize=8)
def _verify_history(remote, current, version, role):
    # GitHub supports treeless clones. Fetch only commit objects for main, and
    # only once per pair of immutable SHAs. No worktree or existing checkout.
    with tempfile.TemporaryDirectory(prefix="fcplcn-main-") as directory:
        _query(
            [
                "git",
                "clone",
                "--quiet",
                "--bare",
                "--single-branch",
                "--no-tags",
                "--branch",
                "main",
                "--filter=tree:0",
                "--",
                remote,
                directory,
            ],
            timeout=25,
        )
        commits = _query(["git", "-C", directory, "rev-list", "refs/heads/main"]).splitlines()
        if not commits or commits[0] != version.encode():
            raise DeploymentError(
                "Ветка main изменилась во время проверки. Проверьте обновления ещё раз."
            )
        if current.encode() not in commits:
            raise DeploymentError(
                "Установленная версия отсутствует в истории main. "
                "Проверьте выбранную ветку перед обновлением через ./install.sh."
            )
        package = _query(["git", "-C", directory, "show", f"{version}:{role}/package.json"])
        try:
            return app_version(package, len(commits))
        except (ValueError, KeyError, TypeError) as error:
            raise DeploymentError(f"Проверьте номер версии в {role}/package.json.") from error


def find_candidate(record: dict, platform: str, role: str = "hub") -> tuple[str, str] | None:
    """Return main's SHA and release number only after this application's image is ready."""
    if role not in ("hub", "cloud"):
        raise DeploymentError("Неизвестный тип установки FCPLCn.")
    remote, current = record.get("repo"), record.get("commit")
    if (
        not isinstance(current, str)
        or not _COMMIT.fullmatch(current)
        or not isinstance(remote, str)
        or not remote
    ):
        raise DeploymentError(
            "Для локальной сборки один раз выполните "
            f"./install.sh update {role} --repo <адрес GitHub> --ref main."
        )
    github_repository(remote)
    if platform not in _PLATFORMS:
        raise DeploymentError("Образ доступен только для linux/amd64 и linux/arm64.")
    ref = _query(["git", "ls-remote", "--refs", "--", remote, "refs/heads/main"])
    match = re.fullmatch(rb"([0-9a-f]{40})\trefs/heads/main\n?", ref)
    if not match:
        raise DeploymentError("GitHub не вернул версию ветки main.")
    version = match[1].decode("ascii")
    if version == current:
        return None
    _published(default_image(role, {"repo": remote, "commit": version}, platform))
    return version, _verify_history(remote, current, version, role)
