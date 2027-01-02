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
from .docker import Stack, list_docker_volumes
from .progress import DeploymentProgress
from .retention import prune_backups, staging_prefix
from .recovery import begin_recovery, pending_recovery, save_recovery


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
    config = stack.resolved_config()
    volumes = stack.volumes(config)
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
            service_images = stack.archive_image(temporary / "application-image.tar", config)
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
            "release": {**stack.record, "serviceImages": service_images},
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
                DeploymentProgress.note("Не удалось очистить старые автоматические копии FCPLCn.")
        DeploymentProgress.note(f"Резервная копия сохранена: {destination}")
        completed = True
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


## @brief Older address checkpoints cannot distinguish a complete change from partial rollback.
def _address_files_pending(checkpoint):
    return checkpoint["phase"] == "change-address" and (
        checkpoint.get("addressFilesPending") is not False or "candidate" not in checkpoint
    )


## @brief Identify the last stack allowed to serve requests before an interrupted operation.
def recovery_candidate(runner, state, checkpoint, current):
    phase = checkpoint["phase"]
    if phase == "restoring":
        # The volumes are only partially restored and no service was allowed to start.
        return None
    if _address_files_pending(checkpoint):
        # A partial rollback can leave .env on the new host while the broker
        # certificate already names the original host. Use one archive for all four files.
        data = read_json(Path(checkpoint["safety"]) / "manifest.json")
    elif "candidate" in checkpoint:
        data = checkpoint["candidate"]
    elif phase == "restored":
        # A legacy restore may have started an unpublished release on a fresh host.
        source = Path(checkpoint["source"]) / "manifest.json"
        if sha256_file(source) != checkpoint["digest"]:
            raise DeploymentError("Изменился manifest ранее восстановленной копии.")
        data = read_json(source)
    elif phase == "update" and current:
        # Older installers stored only the pinned revision. Recover its image IDs
        # below if the candidate could have started and accepted writes.
        data = {"metadata": current.metadata, "release": {"revision": checkpoint["revision"]}}
    else:
        raise DeploymentError("Не удалось определить установку для страховочной копии.")
    if (
        not isinstance(data, dict)
        or not isinstance(data.get("metadata"), dict)
        or not isinstance(data.get("release"), dict)
        or any(
            data["metadata"].get(key) != checkpoint[key] for key in ("role", "project", "platform")
        )
        or data["release"].get("revision") != checkpoint["revision"]
        or Path(checkpoint["revision"]).name != checkpoint["revision"]
        or checkpoint["revision"] in (".", "..")
    ):
        raise DeploymentError("Повреждена запись о новой версии FCPLCn.")
    candidate = Stack(runner, state, dict(data["metadata"]), data["release"])
    if not candidate.source.is_dir():
        raise DeploymentError("Не найдены исходники новой версии для резервной копии.")
    return candidate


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
    resume = None
    if checkpoint:
        safety = checkpoint["safety"]
        candidate = None if applied else recovery_candidate(runner, state, checkpoint, current)
        target.stop_project()
        if candidate:
            if _address_files_pending(checkpoint):
                # Complete the interrupted address rollback before archiving new writes.
                # This touches only the four address files, never the database or messages.
                restore_cloud_address(candidate, Path(safety))
            # A first PostgreSQL migration can fail before Compose even creates its
            # volume. No writes by that candidate are possible in that case.
            migrating = (
                checkpoint["phase"] == "update"
                and current
                and not current.uses_hub_database
                and candidate.uses_hub_database
            )
            # A failed Docker query must not look like a missing volume.
            if not migrating or candidate.volume_exists(candidate.hub_database_volume):
                if checkpoint["phase"] == "update" and "candidate" not in checkpoint:
                    candidate.recover_legacy_release()
                # Preserve confirmed writes even if the containers have since
                # stopped. Never prune this copy as part of automatic retention.
                safety = make_backup(candidate, restart=False, restore_source=directory)
    elif current:
        resume = current if current.running() else None
        safety = make_backup(current, restart=False, automatic=True, restore_source=directory)
    else:
        safety = None
        # Do not overwrite an existing unknown installation that lacks metadata/current.
        if dormant_database:
            raise DeploymentError(
                "Найден существующий PostgreSQL без управляемой установки. Автозамена отменена."
            )
        if expected & list_docker_volumes(runner, target.prefix):
            raise DeploymentError(
                "Найден существующий том без управляемой установки. Автозамена отменена."
            )
    if safety is not None:
        DeploymentProgress.note(f"Исходные данные сохранены в резервной копии {safety}")
    if checkpoint:
        save_recovery(
            target, "restored" if applied else "restoring", safety, source=directory, digest=digest
        )
    else:
        begin_recovery(target, "restoring", safety, resume=resume, source=directory, digest=digest)
    try:
        target.write_override()
        if dormant_database:
            # A previous installer may have recorded "restored" without marking the later
            # database dormant. Recreate this marker even when no archive needs replay.
            atomic_json(target.hub_database_fence, {"version": 1})
        if not applied:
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
