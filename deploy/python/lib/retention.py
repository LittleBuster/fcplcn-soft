## @file retention.py
"""Reclaim only installer-owned, reproducible files under the deployment lock."""

from __future__ import annotations

import json
import re
import shutil
import sys

from .common import DeploymentError, atomic_json, read_json
from .recovery import pending_recovery


def staging_prefix(parent, purpose, *, keep=None):
    """The exclusive writer may reclaim interrupted work, including a partial tar."""
    prefix = f".fcplcn-{purpose}-"
    if parent.is_symlink():
        return prefix
    for path in parent.glob(prefix + "*"):
        if (
            not path.is_symlink()
            and path.is_dir()
            and path.resolve() != keep
            and re.fullmatch(r"[a-z0-9_]{8}", path.name[len(prefix) :])
        ):
            shutil.rmtree(path)
    return prefix


def prune_backups(stack, newest, restore_source):
    """Keep the new safety copy and one predecessor. Never infer ownership by age."""
    root = newest.parent
    if root.is_symlink() or pending_recovery(stack.state):
        return
    older = []
    for path in root.iterdir():
        manifest = path / "manifest.json"
        if (
            path == newest
            or path.is_symlink()
            or manifest.is_symlink()
            or not manifest.is_file()
            or not re.fullmatch(r"\d{8}T\d{6}Z-[a-z0-9-]{1,20}(?:-[a-z0-9_]{6})?", path.name)
        ):
            continue
        try:
            data = read_json(manifest)
        except DeploymentError:
            continue
        if not (
            isinstance(data, dict)
            and data.get("version") == 1
            and data.get("automatic") is True
            and data.get("role") == stack.role
            and data.get("project") == stack.project
            and isinstance(data.get("archives"), dict)
            and {"application-image.tar", "runtime.tar.gz", "source.tar.gz"}
            <= data["archives"].keys()
            and {p.name for p in path.iterdir()} == set(data["archives"]) | {"manifest.json"}
        ):
            continue
        older.append((manifest.stat().st_mtime_ns, path))
    for _, path in sorted(older, reverse=True)[1:]:
        if path.resolve() != restore_source:
            shutil.rmtree(path)


## @brief Remove unprotected release directories with a matching ownership marker.
def _prune_sources(state, protected):
    # No ownership marker on legacy snapshots or directories made by operators.
    root = state / "releases"
    if root.is_symlink():
        return
    for marker in root.glob("*/.fcplcn-snapshot"):
        path = marker.parent
        if (
            path.name in protected
            or path.is_symlink()
            or marker.is_symlink()
            or not re.fullmatch(
                r"(?:git-[0-9a-f]{40}|local-[0-9a-f]{24})(?:-img-[0-9a-f]{16})?", path.name
            )
            or marker.read_text() != path.name
        ):
            continue
        expected = {marker.name, "source", "release.json", "installer.compose.json"}
        if {item.name for item in path.iterdir()} <= expected:
            shutil.rmtree(path)


## @brief Recognize installer-generated registry and local image references.
def _automatic_tag(role, tag):
    return re.fullmatch(
        rf"(?:ghcr\.io/[a-z0-9_.-]+/fcplcn-{role}:sha-[a-f0-9]{{40}}|"
        rf"fcplcn-{role}:local-[a-f0-9]{{24}})",
        tag,
    )


def new_image_tag(stack, tag):
    """Only track a generated reference when it did not exist before this deployment."""
    if not _automatic_tag(stack.role, tag):
        return False
    result = stack.runner.run(stack.prefix + ["image", "ls", "--quiet", tag], check=False)
    return result.returncode == 0 and not result.stdout.strip()


## @brief Record the exact image ID for later ownership checks.
def remember_image(stack):
    image = stack.record["imageId"]
    root = stack.state / ".fcplcn-images"
    if re.fullmatch("sha256:[0-9a-f]{64}", image) and not root.is_symlink():
        atomic_json(root / image[7:], stack.record["image"])


## @brief Reclaim tracked image references outside the protected release set.
def _prune_images(stack, protected):
    root = stack.state / ".fcplcn-images"
    if root.is_symlink() or not root.is_dir():
        return
    for path in root.iterdir():
        if path.is_symlink() or not re.fullmatch("[a-f0-9]{64}", path.name):
            continue
        image = "sha256:" + path.name
        if image in protected:
            continue
        tag = read_json(path)
        if not isinstance(tag, str) or not _automatic_tag(stack.role, tag):
            continue
        result = stack.runner.run(
            stack.prefix + ["image", "inspect", "--format", "{{json .RepoTags}}", image],
            check=False,
        )
        if result.returncode:
            if b"no such image" in result.stderr.lower():
                path.unlink()
            continue
        if json.loads(result.stdout) != [tag]:
            # Changed, shared or re-tagged. Permanently relinquish ownership.
            path.unlink()
            continue
        # By ID to avoid deleting a new tag target. Without --force Docker refuses
        # deletion if any container (including a stopped one) uses this image.
        result = stack.runner.run(stack.prefix + ["image", "rm", "--no-prune", image], check=False)
        if result.returncode == 0:
            path.unlink()


def prune_releases(stack):
    """The live and rollback records must both be readable before reclaiming anything."""
    try:
        if pending_recovery(stack.state):
            return
        protected = []
        for name in ("current", "previous"):
            link = stack.state / name
            if name == "previous" and not link.is_symlink() and not link.exists():
                continue
            record = read_json(link / "release.json")
            if link.resolve() != stack.state / "releases" / record["revision"]:
                return
            protected.append(record)
        _prune_sources(stack.state, {record["revision"] for record in protected})
        _prune_images(stack, {record["imageId"] for record in protected})
    except (OSError, DeploymentError, KeyError, TypeError, ValueError):
        print("Не удалось полностью очистить кэш старых релизов FCPLCn.", file=sys.stderr)
