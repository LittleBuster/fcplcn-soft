## @file backups.py
"""Consistent cold backups and explicit, validated full-state restoration."""

from __future__ import annotations

from contextlib import nullcontext
import datetime
import os
from pathlib import Path, PurePosixPath
import shutil
import tarfile
import tempfile

from .common import DeploymentError, atomic_json, read_json, sha256_file, sync_directory
from .docker import Stack
from .retention import prune_backups, staging_prefix
from .recovery import pending_recovery, save_recovery


def validate_archive(path):
    """Reject path traversal and escaping links before stopping any service."""
    try:
        with tarfile.open(path, "r:*") as archive:
            for member in archive:
                name = PurePosixPath(member.name)
                if name.is_absolute() or ".." in name.parts or member.isdev() or member.isfifo():
                    raise DeploymentError(
                        "Резервная копия содержит недопустимые пути или устройства."
                    )
                if member.issym() or member.islnk():
                    link = PurePosixPath(member.linkname)
                    if link.is_absolute() or ".." in link.parts:
                        raise DeploymentError(
                            "Резервная копия содержит ссылку за пределы каталога."
                        )
    except (tarfile.TarError, OSError) as error:
        raise DeploymentError("Архив резервной копии повреждён или недоступен.") from error


def make_backup(stack, *, restart=True, activity=nullcontext, automatic=False, restore_source=None):
    """Stop the full stack, archive all volumes, and recover on backup errors."""
    root = stack.state / "backups"
    root.mkdir(parents=True, exist_ok=True, mode=0o700)
    stamp = datetime.datetime.now(datetime.timezone.utc).strftime("%Y%m%dT%H%M%SZ")
    volumes = stack.volumes()
    if not volumes:
        raise DeploymentError("Не найдены постоянные volumes; создание пустой копии отменено.")
    stack.prepare_archive_helper()
    was_running = stack.running()
    prefix = staging_prefix(root, "backup", keep=restore_source)
    temporary = Path(tempfile.mkdtemp(prefix=prefix, dir=root))
    stopped = False
    completed = False
    try:
        # Preserve the exact pinned images, including local builds without a registry.
        with activity("Архивирую Docker-образы текущей версии"):
            stack.archive_image(temporary / "application-image.tar")
        # Stop even when Compose reports a partially started stack.
        stopped = True
        with activity("Останавливаю службы для согласованной копии данных"):
            stack.stop()
        manifest = {
            "version": 1,
            "created": stamp,
            "role": stack.role,
            "project": stack.project,
            "metadata": stack.metadata,
            "release": stack.record,
            "archives": {},
            "volumes": {},
        }
        if automatic:
            manifest["automatic"] = True
        for index, volume in enumerate(volumes):
            filename = f"volume-{index:02}.tar.gz"
            with activity(f"Сохраняю том {index + 1}/{len(volumes)} · {volume}"):
                stack.runner.run(
                    stack.prefix + ["volume", "inspect", volume],
                    label="Проверка постоянного volume",
                )
                stack.archive(volume, temporary / filename)
            manifest["volumes"][volume] = filename
        with activity("Сохраняю настройки и исходники текущего релиза"):
            stack.archive(str(stack.state / "runtime"), temporary / "runtime.tar.gz")
            stack.archive(str(stack.source), temporary / "source.tar.gz")
        with activity("Вычисляю контрольные суммы и сохраняю копию"):
            for archive in temporary.iterdir():
                manifest["archives"][archive.name] = sha256_file(archive)
            atomic_json(temporary / "manifest.json", manifest)
            sync_directory(temporary)
            destination = root / (stamp + "-" + stack.record["revision"][:20])
            if destination.exists():
                destination = root / (destination.name + "-" + temporary.name[-6:])
            os.replace(temporary, destination)
            sync_directory(root)
        if automatic:
            try:
                prune_backups(stack, destination, restore_source)
            except (DeploymentError, OSError):
                print("Не удалось очистить старые автоматические копии FCPLCn.", flush=True)
        completed = True
        print(f"Резервная копия сохранена: {destination}", flush=True)
        return destination
    finally:
        # On ENOSPC free the unfinished archive before PostgreSQL needs space to restart.
        if temporary.exists():
            shutil.rmtree(temporary, ignore_errors=True)
        if stopped and was_running and (restart or not completed):
            stack.start()


def restore_cloud_address(stack, backup):
    """Undo just the four files changed by setup, retaining new messages and DB writes."""
    manifest = read_json(backup / "manifest.json")
    if stack.role != "cloud" or manifest["metadata"] != stack.metadata:
        raise DeploymentError("Настройки копии не совпадают с исходной установкой облака.")
    private, broker = stack.project + "_private", stack.project + "_broker"
    targets = [
        (private, manifest["volumes"][private], ["./deployment.json"]),
        (broker, manifest["volumes"][broker], ["./tls/server.key", "./tls/server.crt"]),
        (str(stack.state / "runtime"), "runtime.tar.gz", ["./cloud/.env"]),
    ]
    for _, filename, _ in targets:
        archive = backup / filename
        if (
            Path(filename).name != filename
            or archive.is_symlink()
            or sha256_file(archive) != manifest["archives"][filename]
        ):
            raise DeploymentError("Контрольная сумма резервной копии не совпала.")
        validate_archive(archive)
    for mount, filename, members in targets:
        stack.restore_archive(mount, backup / filename, members=members)


## @brief Verify backup ownership, completeness, checksums and archive entries before restore.
def load_backup(path, *, role, project):
    path = Path(path).expanduser().resolve()
    manifest = read_json(path / "manifest.json")
    if (
        manifest.get("version") != 1
        or manifest.get("role") != role
        or manifest.get("project") != project
    ):
        raise DeploymentError("Копия принадлежит другому типу установки или Docker проекту.")
    files = manifest.get("archives", {})
    volumes = manifest.get("volumes", {})
    if (
        not files
        or not volumes
        or not {"runtime.tar.gz", "source.tar.gz", "application-image.tar"}.issubset(files)
    ):
        raise DeploymentError("Копия неполная: нужны исходники, настройки и все volumes.")
    if not all(name in files for name in volumes.values()):
        raise DeploymentError("В копии отсутствуют архивы постоянных volumes.")
    for name, digest in files.items():
        if Path(name).name != name or not name.endswith((".tar.gz", ".tar")):
            raise DeploymentError("Некорректный список файлов резервной копии.")
        archive = path / name
        if archive.is_symlink() or sha256_file(archive) != digest:
            raise DeploymentError("Контрольная сумма резервной копии не совпала.")
        validate_archive(archive)
    return path, manifest


def extract_source(archive, destination):
    """Source snapshots contain plain files and directories, never symlinks."""
    destination = Path(destination)
    destination.mkdir(parents=True, exist_ok=True)
    with tarfile.open(archive, "r:gz") as bundle:
        for member in bundle:
            target = destination / member.name
            if member.isdir():
                target.mkdir(parents=True, exist_ok=True)
            elif member.isfile():
                target.parent.mkdir(parents=True, exist_ok=True)
                with bundle.extractfile(member) as source, target.open("wb") as output:
                    shutil.copyfileobj(source, output)
                os.chmod(target, member.mode & 0o777)
            else:
                raise DeploymentError("Архив исходников содержит недопустимую ссылку.")


def restore_backup(runner, state, metadata, backup, *, current=None, confirm=None):
    """Restore a matching installation without deleting Docker volumes."""
    checkpoint = pending_recovery(state)
    if checkpoint and any(
        checkpoint[key] != metadata[key] for key in ("role", "project", "platform")
    ):
        raise DeploymentError("Незавершённое восстановление относится к другой установке FCPLCn.")
    directory, manifest = load_backup(backup, role=metadata["role"], project=metadata["project"])
    digest = sha256_file(directory / "manifest.json")
    record = manifest["release"]
    revision = record.get("revision", "")
    if not revision or Path(revision).name != revision or revision in (".", ".."):
        raise DeploymentError("В копии некорректный идентификатор релиза.")
    if manifest["metadata"].get("platform") != metadata.get("platform"):
        raise DeploymentError(
            "Физическую копию базы можно восстановить только на той же архитектуре."
        )
    if any(manifest["metadata"].get(key) != metadata[key] for key in ("role", "project")):
        raise DeploymentError(
            "Настройки в копии относятся к другому типу установки или Docker проекту."
        )
    if confirm:
        confirm("Текущие данные будут заменены полной резервной копией. Продолжить?")
    release = Path(state) / "releases" / revision
    if not (release / "source").exists():
        release.parent.mkdir(parents=True, exist_ok=True)
        prefix = staging_prefix(release.parent, "restore-source")
        with tempfile.TemporaryDirectory(prefix=prefix, dir=release.parent) as staged:
            source = Path(staged) / "source"
            extract_source(directory / "source.tar.gz", source)
            release.mkdir(exist_ok=True)
            os.replace(source, release / "source")
            (release / ".fcplcn-snapshot").write_text(revision)
    target_metadata = dict(manifest["metadata"])
    target = Stack(runner, state, target_metadata, record)
    images = list(dict.fromkeys(target.image_ids().values()))
    if not all(isinstance(image, str) and image.startswith("sha256:") for image in images):
        raise DeploymentError("Копия не содержит точные идентификаторы Docker образов.")
    inspect = target.prefix + ["image", "inspect", "--format", "{{.Id}}"]
    available = runner.run(inspect + images, check=False)
    if available.returncode:
        with (directory / "application-image.tar").open("rb") as stream:
            runner.run(
                target.prefix + ["image", "load"],
                stdin=stream,
                label="Загрузка точных образов из резервной копии",
            )
        actual = runner.output(inspect + images).splitlines()
    else:
        actual = (available.stdout or b"").decode().splitlines()
    if set(actual) != set(images):
        raise DeploymentError(
            "Тег Docker образа изменился. Нужны прежние образы с идентификаторами из копии."
        )
    # Resolve expected volume names without modifying either the live data or its env.
    expected = target.expected_volumes()
    if set(manifest["volumes"]) != expected:
        raise DeploymentError("Список volumes копии не совпадает с установленным проектом.")
    dormant_database = (
        target.role == "hub"
        and not target.uses_hub_database
        and target.volume_exists(target.hub_database_volume)
    )
    applied = bool(
        checkpoint and checkpoint["phase"] == "restored" and checkpoint["digest"] == digest
    )
    if not applied:
        target.prepare_archive_helper()
    if checkpoint:
        safety = checkpoint["safety"]
        target.stop_project()
    elif current:
        safety = make_backup(current, restart=False, automatic=True, restore_source=directory)
    else:
        safety = None
        # Do not overwrite an existing unknown installation that lacks metadata/current.
        if dormant_database:
            raise DeploymentError(
                "Найден существующий PostgreSQL без управляемой установки. Автозамена отменена."
            )
        for volume in expected:
            found = runner.run(target.prefix + ["volume", "inspect", volume], check=False)
            if found.returncode == 0:
                raise DeploymentError(
                    "Найден существующий volume без управляемой установки. Автозамена отменена."
                )
    if safety is not None:
        print(f"Исходные данные сохранены в резервной копии {safety}")
    save_recovery(
        target, "restored" if applied else "restoring", safety, source=directory, digest=digest
    )
    try:
        target.write_override()
        if not applied:
            if dormant_database:
                # Do not let a future migration adopt a later database for the restored legacy files.
                atomic_json(target.hub_database_fence, {"version": 1})
            runtime = Path(state) / "runtime"
            runtime.mkdir(parents=True, exist_ok=True, mode=0o700)
            target.restore_archive(str(runtime), directory / "runtime.tar.gz")
            for volume, filename in manifest["volumes"].items():
                runner.run(
                    target.prefix + ["volume", "create", volume],
                    label="Подготовка volume для восстановления",
                )
                target.restore_archive(volume, directory / filename)
            save_recovery(target, "restored", safety, source=directory, digest=digest)
        target.start()
        return target
    except BaseException:
        try:
            target.stop_project()
        except DeploymentError:
            print(
                "Не удалось остановить все службы; проверьте status перед продолжением восстановления."
            )
        print("Восстановление прервано; используйте сохранённую копию для восстановления.")
        raise
