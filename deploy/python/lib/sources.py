## @file sources.py
"""Immutable, secret-free software snapshots and exact GitHub revisions."""

from __future__ import annotations

import hashlib
import os
from pathlib import Path, PurePosixPath
import re
import shutil
import tarfile
import tempfile

from .app_version import app_version
from .common import DeploymentError
from .retention import staging_prefix

EXCLUDED_DIRECTORIES = {
    ".git",
    "node_modules",
    "dist",
    "runtime",
    ".venv",
    "venv",
    "data",
    "__pycache__",
    ".pytest_cache",
    "test-results",
    "playwright-report",
    "managed_components",
    ".build",
    ".artifacts",
    ".deployment-lock",
}


def github_repository(remote):
    """Accept GitHub remotes without embedded credentials or shell evaluation."""
    if not remote:
        return None
    match = re.fullmatch(
        r"(?:https://github\.com/|git@github\.com:)([A-Za-z0-9_.-]+)/([A-Za-z0-9_.-]+?)(?:\.git)?/?",
        remote,
    )
    if not match or any(value in (".", "..") for value in match.groups()):
        raise DeploymentError(
            "Укажите GitHub URL без токенов: https://github.com/owner/repository.git."
        )
    return match.group(1).lower(), match.group(2)


## @brief Locate a software checkout either directly or inside the parent workspace.
def software_root(path):
    path = Path(path).resolve()
    for candidate in (path, path / "fcplcn-soft"):
        if (candidate / "config/product.json").is_file() and (
            candidate / "hub/deploy/compose.yaml"
        ).is_file():
            return candidate
    raise DeploymentError("В исходниках не найдены config/product.json и hub/deploy/compose.yaml.")


def safe_files(root):
    """Never follow symlinks, runtime directories or local environment files."""
    root = Path(root)
    for directory, names, files in os.walk(root, followlinks=False):
        names[:] = sorted(
            name
            for name in names
            if name not in EXCLUDED_DIRECTORIES and not (Path(directory) / name).is_symlink()
        )
        for name in sorted(files):
            path = Path(directory) / name
            if not path.is_symlink() and source_filename(name):
                yield path, path.relative_to(root)


## @brief Exclude local environment files and generated artifacts from snapshots.
def source_filename(name):
    return (
        name != ".DS_Store"
        and not name.endswith((".pyc", ".pyo"))
        and (name == ".env.example" or not (name == ".env" or name.startswith(".env.")))
    )


def copy_git_source(runner, root, sha, snapshot):
    """Read the selected Git tree with no dependency on files in the working copy."""
    checkout = runner.output(["git", "-C", root, "rev-parse", "--show-toplevel"])
    prefix = runner.output(["git", "-C", root, "rev-parse", "--show-prefix"]).rstrip("/")
    tree = f"{sha}:{prefix}" if prefix else sha
    with tempfile.TemporaryFile() as output:
        runner.run(
            ["git", "-C", checkout, "archive", "--format=tar", tree],
            stdout=output,
            label="Чтение исходников из выбранного commit",
        )
        output.seek(0)
        with tarfile.open(fileobj=output, mode="r|") as archive:
            for entry in archive:
                relative = PurePosixPath(entry.name)
                if (
                    not entry.isfile()
                    or not relative.parts
                    or relative.is_absolute()
                    or ".." in relative.parts
                    or not source_filename(relative.name)
                    or EXCLUDED_DIRECTORIES.intersection(relative.parts[:-1])
                ):
                    continue
                target = snapshot.joinpath(*relative.parts)
                target.parent.mkdir(parents=True, exist_ok=True)
                with archive.extractfile(entry) as source, target.open("xb") as destination:
                    shutil.copyfileobj(source, destination)
                target.chmod(entry.mode & 0o777)


## @brief Hash the relative paths and contents of distributable source files.
def tree_digest(root):
    digest = hashlib.sha256()
    for path, relative in safe_files(root):
        digest.update(str(relative).encode("utf-8") + b"\0")
        digest.update(path.read_bytes())
        digest.update(b"\0")
    return digest.hexdigest()


## @brief Fingerprint database inputs to check whether a code rollback is compatible.
def schema_digest(source, role):
    digest = hashlib.sha256()
    source = Path(source)
    if role == "cloud":
        paths = sorted((source / "cloud/server/migrations").glob("*.sql"))
    else:
        # The hub used files prior to this Compose startup script. New SQL migrations
        # extend the digest while older hub records keep the empty legacy digest.
        paths = sorted((source / "hub/server/migrations").glob("*.sql"))
        bootstrap = source / "hub/deploy/postgres-init.sh"
        if bootstrap.is_file():
            paths.insert(0, bootstrap)
    for path in paths:
        digest.update(path.name.encode() + b"\0" + path.read_bytes())
    return digest.hexdigest()


## @brief Read the configured origin URL before Git applies transport rewrites.
def git_origin(runner, root):
    # Keep the configured GitHub URL even when Git rewrites it for transport.
    result = runner.run(
        ["git", "-C", root, "config", "--local", "--get", "remote.origin.url"], check=False
    )
    return (result.stdout or b"").decode().strip() if result.returncode == 0 else None


## @brief Return the origin and use the HEAD commit only for a clean source tree.
def git_details(runner, root):
    commit = runner.run(["git", "-C", root, "rev-parse", "--verify", "HEAD"], check=False)
    sha = (commit.stdout or b"").decode().strip() if commit.returncode == 0 else None
    if sha:
        dirty = runner.output(
            ["git", "-C", root, "status", "--porcelain", "--untracked-files=normal", "--", "."]
        )
        if dirty:
            sha = None
    return sha, git_origin(runner, root)


## @brief Check out an exact GitHub revision with history for release numbering.
def fetch_source(runner, remote, ref, destination):
    github_repository(remote)
    if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_./-]{0,180}", ref) or ".." in ref or "//" in ref:
        raise DeploymentError("Некорректное имя Git ветки, тега или commit.")
    runner.run(
        ["git", "clone", "--quiet", "--no-checkout", "--", remote, destination],
        label="Получение исходников GitHub",
    )
    # Keep the history from clone intact so the selected build has a stable version number.
    # Never resolve a branch selection to a tag with the same name.
    target = f"refs/heads/{ref}" if ref in ("main", "develop") else ref
    runner.run(
        ["git", "-C", destination, "fetch", "--quiet", "origin", target],
        label="Получение выбранной версии",
    )
    sha = runner.output(["git", "-C", destination, "rev-parse", "--verify", "FETCH_HEAD^{commit}"])
    if not re.fullmatch(r"[a-f0-9]{40}", sha):
        raise DeploymentError("Git не вернул точный commit исходников.")
    runner.run(
        ["git", "-C", destination, "checkout", "--quiet", "--detach", sha],
        label="Подготовка выбранной версии",
    )
    return software_root(destination), sha


def prepare_source(runner, state, checkout, *, role, repo=None, ref="main", fetch=False):
    """Make a content-addressed snapshot; never reset the user's checkout."""
    state = Path(state)
    temporary = Path(tempfile.mkdtemp(prefix=staging_prefix(state, "prepare"), dir=state))
    try:
        if fetch:
            root, sha = fetch_source(runner, repo, ref, temporary / "checkout")
            remote = repo
        else:
            root = software_root(checkout)
            sha, discovered = git_details(runner, root)
            remote = repo or discovered
            if remote:
                github_repository(remote)
        snapshot = temporary / "release" / "source"
        snapshot.mkdir(parents=True)
        if sha:
            copy_git_source(runner, root, sha, snapshot)
        else:
            for path, relative in safe_files(root):
                target = snapshot / relative
                target.parent.mkdir(parents=True, exist_ok=True)
                shutil.copy2(path, target)
        software_root(snapshot)
        content = tree_digest(snapshot)
        # Older SHA directories may contain ignored build products. Keep them available
        # to their existing installations and use a separate path for committed sources.
        revision = f"git-{sha}" if sha else f"local-{content[:24]}"
        release = state / "releases" / revision
        if not release.exists():
            release.parent.mkdir(parents=True, exist_ok=True)
            (snapshot.parent / ".fcplcn-snapshot").write_text(revision)
            os.replace(snapshot.parent, release)
        elif tree_digest(release / "source") != content:
            raise DeploymentError(
                "Существующий неизменяемый релиз был изменён. Сохраните его для проверки."
            )
        record = {
            "revision": revision,
            "commit": sha,
            "content": content,
            "repo": remote,
            "ref": ref,
            "schema": schema_digest(release / "source", role),
        }
        package = release / "source" / role / "package.json"
        if sha and package.is_file():
            git = ["git", "-C", root]
            if runner.output([*git, "rev-parse", "--is-shallow-repository"]) == "false":
                count = int(runner.output([*git, "rev-list", "--count", sha]))
                try:
                    record[role + "Version"] = app_version(package.read_bytes(), count)
                except (ValueError, KeyError, TypeError) as error:
                    raise DeploymentError(
                        f"Проверьте номер версии в {role}/package.json."
                    ) from error
        return record
    finally:
        shutil.rmtree(temporary, ignore_errors=True)


## @brief Choose a commit-specific registry image or a content-addressed local tag.
def default_image(role, record, architecture):
    if architecture not in ("linux/amd64", "linux/arm64"):
        raise DeploymentError("FCPLCn поддерживает только 64-битные системы amd64 и arm64.")
    if record.get("repo") and record.get("commit"):
        owner, _ = github_repository(record["repo"])
        return f"ghcr.io/{owner}/fcplcn-{role}:sha-{record['commit']}"
    return f"fcplcn-{role}:local-{record['content'][:24]}"
