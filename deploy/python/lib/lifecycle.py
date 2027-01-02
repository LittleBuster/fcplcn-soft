## @file lifecycle.py
"""Installation, updates, removal, rollback and operator commands."""

from __future__ import annotations

import copy
import os
from pathlib import Path
import re
import sys

from .backups import make_backup, recovery_candidate, restore_backup, restore_cloud_address
from .cloud_endpoint import (
    choose_endpoint,
    endpoint_ip,
    https_origin,
    normalize_endpoint,
    resolve_cloud_addresses,
    url_host,
)
from .common import (
    DeploymentError,
    atomic_json,
    docker_prefix,
    host_platform,
    point_release,
    read_json,
)
from .docker import (
    HUB_DATABASE_VOLUME,
    HUB_RECORDINGS_VOLUME,
    Stack,
    installed_stack,
    list_docker_volumes,
)
from .hub_restore import restore_hub_zip
from .progress import DeploymentProgress
from .recovery import (
    begin_recovery,
    finish_recovery,
    pending_recovery,
    recovery_command,
    require_recovered,
    save_recovery,
)
from .retention import prune_releases
from .sources import git_origin, prepare_source


## @brief Require explicit approval in a terminal or through the noninteractive flag.
def confirm(question, yes=False):
    if yes:
        return
    if not sys.stdin.isatty():
        raise DeploymentError("Для этой операции требуется явное --yes или запуск в терминале.")
    if input(question + " [да/нет]: ").strip().lower() not in ("да", "yes", "y"):
        raise DeploymentError("Операция отменена.")


## @brief Validate the platform and assign a persistent project identity.
def initial_metadata(args, architecture):
    if architecture not in ("linux/amd64", "linux/arm64"):
        raise DeploymentError("Для FCPLCn нужна 64-битная система amd64 или arm64.")
    project = args.project or ("fcplcn" if args.role == "hub" else "fcplcn-cloud")
    if not re.fullmatch(r"[a-z0-9][a-z0-9_-]{0,39}", project):
        raise DeploymentError(
            "Имя Docker проекта: 1–40 строчных латинских букв, цифр, '_' или '-'."
        )
    domain = args.domain
    if args.role == "cloud" and not domain and sys.stdin.isatty() and not args.yes:
        domain = choose_endpoint()
    if args.role == "cloud" and not domain:
        raise DeploymentError("Для облака укажите --domain NAME или --ip ADDRESS.")
    return {
        "version": 1,
        "role": args.role,
        "project": project,
        "platform": architecture,
        "domain": normalize_endpoint(domain) if domain else "",
        "ports": selected_ports(args),
    }


## @brief Merge port overrides with saved values and role-specific defaults.
def selected_ports(args, previous=None):
    ports = dict(previous or {})
    # Old hub installations without a recorded HTTP port were published on 3000.
    http_default = 3000 if args.role == "hub" and previous is not None else 80
    mqtt_default = 1883 if args.role == "hub" else 8883
    for name, default in (("http", http_default), ("https", 443), ("mqtt", mqtt_default)):
        value = getattr(args, name + "_port", None)
        ports[name] = value if value is not None else ports.get(name, default)
        if not 1 <= ports[name] <= 65535:
            raise DeploymentError("Порт должен находиться в диапазоне 1–65535.")
    if args.role == "cloud" and len({ports["http"], ports["https"], ports["mqtt"]}) != 3:
        raise DeploymentError("Для HTTP, HTTPS и MQTT облака укажите разные TCP-порты.")
    return ports


## @brief Check that the request targets the existing installation's identity.
def validate_identity(args, metadata):
    if metadata["role"] != args.role:
        raise DeploymentError("Каталог принадлежит другому типу установки FCPLCn.")
    if args.project and args.project != metadata["project"]:
        raise DeploymentError("Имя проекта существующей установки менять нельзя.")
    if (
        args.domain
        and args.action != "change-address"
        and normalize_endpoint(args.domain) != metadata.get("domain", "")
    ):
        raise DeploymentError("Адрес существующего облака менять этой командой нельзя.")
    if metadata["platform"] != host_platform():
        raise DeploymentError("Архитектура установки отличается от текущей машины.")


## @brief Persist the release record and advance the active and rollback links.
def publish(stack, previous=None):
    atomic_json(stack.release / "release.json", stack.record)
    if previous and previous.release != stack.release:
        point_release(stack.state, "previous", previous.release)
    atomic_json(stack.state / "metadata.json", stack.metadata)
    point_release(stack.state, "current", stack.release)
    if stack.uses_hub_database:
        stack.hub_database_fence.unlink(missing_ok=True)
    finish_recovery(stack)
    prune_releases(stack)


def prepare_service_update(old, candidate, progress):
    """Download a complete update while the old services are still available."""
    previous = old.resolved_config()
    proposed = candidate.resolved_config(override=False)
    previous_volumes = set(old.volume_names(previous).values())
    proposed_volumes = set(candidate.volume_names(proposed).values())
    proposed_mounts = candidate.persistent_mounts(proposed)
    introducing_hub_database = candidate.uses_hub_database and not old.uses_hub_database
    if introducing_hub_database:
        if candidate.hub_database_volume in previous_volumes or "db" in previous.get(
            "services", {}
        ):
            raise DeploymentError(
                "В прежнем хабе уже есть служба или том PostgreSQL. Нужен отдельный перенос."
            )
        previous_volumes.add(candidate.hub_database_volume)
    if (
        previous_volumes != proposed_volumes
        or not old.persistent_mounts(previous) <= proposed_mounts
        or (
            introducing_hub_database
            and ("db", candidate.hub_database_volume, "/var/lib/postgresql") not in proposed_mounts
        )
    ):
        raise DeploymentError(
            "Обновление меняет подключения постоянных данных. Нужен отдельный перенос."
        )
    old_ids = old.current_service_ids(previous)
    if old.record.get("serviceImages") != old_ids:
        old.record["serviceImages"] = old_ids
        old.write_override()
        atomic_json(old.release / "release.json", old.record)
    old_refs = old.service_images(old.resolved_config(override=False))
    fallback_images = {
        service: old_ids[service]
        for service, image in candidate.service_images(proposed).items()
        if service in old_ids and old_refs.get(service) == image
    }
    new_ids = candidate.pull_services(proposed, fallback_images=fallback_images, progress=progress)
    if old.role == "cloud" or old.uses_hub_database:
        if (
            "db" not in old_ids
            or "db" not in new_ids
            or old.postgres_identity(previous, old_ids["db"])
            != candidate.postgres_identity(proposed, new_ids["db"])
        ):
            raise DeploymentError(
                "Меняется основная версия или каталог данных PostgreSQL. Нужен отдельный перенос базы."
            )
    return old_ids, new_ids


## @brief Resolve a Git revision or preserve a requested local installation.
def selected_ref(args):
    if args.ref is not None:
        return args.ref
    # Preserve explicit local installs from a working tree or unpacked sources.
    if args.action == "install" and not args.repo and (args.source_build or args.image):
        return None
    return "main"


def resume_switch(args, runner, state, checkpoint):
    """Recheck the pinned target and finish publication without overwriting live data."""
    current = installed_stack(runner, state)
    validate_identity(args, current.metadata)
    target = recovery_candidate(runner, state, checkpoint, current)
    if (
        any(target.metadata[key] != current.metadata[key] for key in ("role", "project", "platform"))
        or target.record["schema"] != current.record["schema"]
        or target.uses_hub_database != current.uses_hub_database
    ):
        raise DeploymentError("Не совпадают параметры установки для продолжения запуска.")
    target.start(verify_https=checkpoint.get("verifyHttps") is True)
    publish(target, current)
    DeploymentProgress.note("Переключение версии завершено. Текущие данные сохранены.")


## @brief Prepare a release, protect existing data and publish after readiness checks.
def deploy(args, runner, state, checkout, *, web_commit=None, on_stage=None):
    if args.action == "install":
        checkpoint = pending_recovery(state)
        if checkpoint and checkpoint["phase"] == "switch":
            return resume_switch(args, runner, state, checkpoint)
    progress = DeploymentProgress(6, on_stage=on_stage)
    with progress.stage("Проверка параметров и текущей установки"):
        require_recovered(state)
        path = state / "metadata.json"
        existing_metadata = read_json(path) if path.exists() else None
        old = installed_stack(runner, state) if (state / "current/release.json").is_file() else None
        if existing_metadata:
            validate_identity(args, existing_metadata)
        if args.action == "update" and not old:
            raise DeploymentError(f"Сначала запустите ./install.sh install {args.role}.")
        restart = args.action == "install" and old is not None
        if restart:
            progress.total = 2
        else:
            metadata = copy.deepcopy(existing_metadata or initial_metadata(args, host_platform()))
            metadata["ports"] = selected_ports(args, metadata.get("ports", {}))
            if not existing_metadata:
                prefix = docker_prefix()
                suffixes = (
                    ["hub-data", "broker-data", HUB_DATABASE_VOLUME, HUB_RECORDINGS_VOLUME]
                    if args.role == "hub"
                    else ["private", "broker", "cloud", "database", "caddy-data", "caddy-config"]
                )
                existing = list_docker_volumes(runner, prefix)
                if any(metadata["project"] + "_" + suffix in existing for suffix in suffixes):
                    raise DeploymentError(
                        "Найдены данные прежней неуправляемой установки. "
                        "Сохраните их и выберите другой --project."
                    )
    readiness = "Запуск контейнеров и проверка готовности"
    if restart:
        with progress.stage(readiness):
            old.start()
        branch = f" --branch {args.ref}" if args.ref in ("main", "develop") else ""
        print(
            f"FCPLCn {args.role} запущен с сохранёнными настройками. "
            f"Для обновления или смены ветки используйте ./install.sh update {args.role}{branch}."
        )
        return

    with progress.stage("Подготовка исходников FCPLCn"):
        if old:
            prune_releases(old)
        ref = selected_ref(args)
        remote = args.repo
        if ref is not None and not remote:
            remote = old.record.get("repo") if old else git_origin(runner, checkout)
            if not remote:
                raise DeploymentError(
                    "Для выбора версии укажите --repo https://github.com/owner/repository.git."
                )
        fetch = ref is not None
        source_activity = (
            "Получаю выбранную версию из GitHub" if fetch else "Копирую локальные исходники"
        )
        if ref in ("main", "develop"):
            source_activity = f"Получаю ветку {ref} из GitHub"
        # Git may ask for credentials directly in the terminal.
        with progress.activity(source_activity, animate=not fetch):
            record = prepare_source(
                runner, state, checkout, role=args.role, repo=remote, ref=ref, fetch=fetch
            )
        if web_commit:
            if not old or old.role != args.role or record.get("commit") != web_commit:
                raise DeploymentError("Версия исходников не совпадает с выбранным обновлением.")
            record["ref"] = "main"
        version = record.get(args.role + "Version") or record["revision"]
        progress.note(f"Версия исходников {version}.")

    up_to_date = False
    with progress.stage("Подготовка Docker-образов и проверка совместимости"):
        candidate = Stack(runner, state, metadata, record)
        if old:
            candidate.prepare_hub_database(migrating=not old.uses_hub_database)
        # All downloads/builds finish before interrupting a running installation.
        progress.note("Подготавливаю образ приложения.")
        candidate.prepare_image(image=args.image, source_build=args.source_build)
        if web_commit:
            candidate.verify_web_image(web_commit)
        if not old and args.role == "cloud":
            candidate.prepare_acme_http_port()
        if old:
            progress.note("Проверяю постоянные хранилища и получаю образы служебных контейнеров.")
            old_ids, new_ids = prepare_service_update(old, candidate, progress)
            up_to_date = (
                record.get("commit") == old.record.get("commit")
                and record["content"] == old.record["content"]
                and record["imageId"] == old.record["imageId"]
                and old_ids == new_ids
                and metadata.get("ports") == old.metadata.get("ports")
            )
        elif candidate.uses_hub_database:
            progress.note("Получаю образы PostgreSQL и MQTT-брокера.")
            candidate.prepare_hub_environment()
            candidate.pull_services(candidate.resolved_config(override=False))
        if up_to_date:
            # Two branches can point to the same commit and pinned images.
            origin = {key: record[key] for key in ("repo", "ref") if key in record}
            if any(old.record.get(key) != value for key, value in origin.items()):
                atomic_json(old.release / "release.json", {**old.record, **origin})
            progress.total = 3
        else:
            if old or args.role != "cloud":
                candidate.pin_release()
            if not existing_metadata:
                # A failed first start can be retried without mistaking our volumes for foreign data.
                atomic_json(state / "metadata.json", metadata)
    if up_to_date:
        print("Выбранная версия FCPLCn уже установлена. Данные и службы не изменены.")
        return

    verify_https = args.role == "cloud" and (not old or bool(web_commit))
    checkpoint = None
    if old:
        with progress.stage("Резервная копия перед обновлением"):
            migrating = (
                record["schema"] != old.record["schema"]
                or candidate.uses_hub_database != old.uses_hub_database
            )
            resume = old if old.running() else None
            backup = make_backup(old, restart=False, automatic=True, activity=progress.activity)
            checkpoint = begin_recovery(
                candidate, "update" if migrating else "switch", backup,
                resume=resume, verify_https=verify_https,
            )
    else:
        with progress.stage("Подготовка настроек и хранилищ новой установки"):
            with progress.activity("Подготавливаю конфигурацию служб"):
                candidate.initialize()
            if args.role == "cloud":
                # setup.sh creates the .env file required to resolve the cloud Compose model.
                progress.note("Получаю образы PostgreSQL, MQTT-брокера и Caddy.")
                candidate.pull_services(candidate.resolved_config(override=False))
                candidate.pin_release()
    try:
        with progress.stage(readiness):
            if verify_https:
                candidate.start(verify_https=True)
            else:
                candidate.start()
    except BaseException:
        progress.note("Останавливаю службы новой версии после ошибки запуска.")
        try:
            candidate.stop()
        except DeploymentError:
            progress.note("Не все службы удалось остановить. Проверьте status перед повтором.")
        if old:
            if checkpoint["phase"] == "switch":
                old.start()
                finish_recovery(old)
                print("Новая версия не запустилась; прежняя версия кода снова работает.")
            else:
                print(
                    "Миграция могла изменить БД. Службы остановлены; автоматического отката БД нет."
                )
                print("Для восстановления запустите команду ниже.")
                print("  " + recovery_command(state, checkpoint))
        raise
    with progress.stage("Сохранение активного релиза"):
        publish(candidate, old)
    print(f"FCPLCn {args.role} запущен. Версия: {version}.")
    ports = metadata["ports"]
    if args.role == "hub":
        port_suffix = f":{ports['http']}" if ports["http"] != 80 else ""
        address = f"http://<IP этого компьютера>{port_suffix}"
    else:
        address = https_origin(metadata["domain"], ports["https"])
    print("Веб-интерфейс: " + address)
    if not old:
        print("Первый вход: admin, пароль пустой. Изменить учётную запись можно в веб-интерфейсе.")


## @brief Return to a compatible previous release while preserving current data.
def rollback(args, runner, state):
    require_recovered(state)
    old = installed_stack(runner, state)
    previous = state / "previous/release.json"
    if not previous.is_file():
        raise DeploymentError("Предыдущего успешно установленного релиза пока нет.")
    record = read_json(previous)
    target = Stack(runner, state, old.metadata, record)
    if (
        record["schema"] != old.record["schema"]
        or target.uses_hub_database != old.uses_hub_database
    ):
        raise DeploymentError(
            f"Изменилась схема БД. Используйте ./deploy/manage.sh {args.role} restore "
            "--backup с согласованной копией."
        )
    confirm("Вернуть предыдущую версию кода, сохранив текущие данные?", args.yes)
    resume = old if old.running() else None
    backup = make_backup(old, restart=False, automatic=True)
    begin_recovery(target, "switch", backup, resume=resume)
    try:
        target.start()
    except BaseException:
        old.start()
        finish_recovery(old)
        raise
    publish(target, old)
    print(f"Возвращена предыдущая версия кода. Данные сохранены; копия: {backup}")


## @brief Create a named PLC account on the local hub broker.
def provision_plc(args, stack):
    if args.role != "hub":
        raise DeploymentError("Учётные записи PLC добавляются только на локальном хабе.")
    identifier = args.plc_id
    if not identifier and sys.stdin.isatty() and not args.yes:
        identifier = input("deviceId контроллера: ").strip()
    if not identifier or not re.fullmatch(r"[A-Za-z0-9_-]{1,64}", identifier):
        raise DeploymentError(
            "Укажите --plc-id с deviceId контроллера (латиница, цифры, '_' или '-')."
        )
    import secrets

    password = secrets.token_urlsafe(24)
    stack.compose(
        ["run", "--rm", "--no-deps", "broker-setup", "plc"],
        extra={"FCPLCN_PLC_ID": identifier, "FCPLCN_PLC_PASSWORD": password},
        label="Добавление отдельной учётной записи PLC",
    )
    stack.compose(["restart", "broker"], label="Применение MQTT учётной записи")
    print(f"MQTT логин PLC: {identifier}\nMQTT пароль PLC: {password}")
    print("Пароль показан только по явной команде plc; сохраните его в настройках контроллера.")


def renew_certificates(stack):
    """Renew an expiring cloud leaf certificate with a recoverable cold snapshot."""
    backup = make_backup(stack, restart=False, automatic=True)
    try:
        stack.initialize()
        stack.start()
    except BaseException:
        try:
            stack.start()
        except DeploymentError:
            print(
                "Не удалось запустить все службы; проверьте status и сохранённую резервную копию."
            )
        raise
    print("Сертификаты облачного MQTT проверены; при приближении срока выполнено продление.")
    print(f"Резервная копия перед проверкой: {backup}")


def change_cloud_address(args, old, checkout):
    """Keep the installed release and switch its public HTTPS and MQTT identities together."""
    previous = old.metadata["domain"]
    ports = old.metadata.get("ports", {})
    https_port = ports.get("https", 443)
    print("Текущий адрес облака: " + https_origin(previous, https_port))
    endpoint = args.domain
    if not endpoint and not args.yes and sys.stdin.isatty():
        endpoint = choose_endpoint()
    if not endpoint:
        raise DeploymentError("Для смены адреса укажите --domain NAME или --ip ADDRESS.")
    endpoint = normalize_endpoint(endpoint)
    if previous == endpoint:
        print("Облако уже использует этот адрес. Службы и данные не изменены.")
        return

    candidate = Stack(old.runner, old.state, {**old.metadata, "domain": endpoint}, old.record)
    origin = https_origin(endpoint, https_port)
    mqtt = f"mqtts://{url_host(endpoint)}:{ports.get('mqtt', 8883)}"
    progress = DeploymentProgress(4)
    with progress.stage("Проверка нового адреса и конфигурации облака"):
        addresses = resolve_cloud_addresses(endpoint)
        if endpoint_ip(endpoint) is None:
            progress.note(
                f"DNS для {endpoint} → {', '.join(addresses)}. Проверьте, что адреса ведут на этот VPS."
            )
        config = candidate.resolved_config()
        services = config.get("services", {})
        cloud = services.get("cloud", {}).get("environment", {})
        caddy = services.get("caddy", {}).get("environment", {})
        if (
            cloud.get("FCPLCN_CLOUD_PUBLIC_ORIGIN") != origin
            or cloud.get("FCPLCN_CLOUD_PUBLIC_MQTT_URL") != mqtt
            or caddy.get("FCPLCN_DOMAIN") != endpoint
            or (
                endpoint_ip(endpoint) is not None
                and caddy.get("FCPLCN_CADDY_TLS_POLICY") != "ip_tls"
            )
        ):
            raise DeploymentError(
                "Текущая конфигурация не поддерживает новый адрес. Сначала обновите облако."
            )
        volumes = old.expected_volumes()
        if set(candidate.volume_names(config).values()) != volumes:
            raise DeploymentError(
                "Постоянные тома не совпадают с проектом облака. Смена адреса отменена."
            )
        old.runner.run(
            old.prefix + ["volume", "inspect", *sorted(volumes)],
            label="Проверка наличия томов облака перед остановкой служб",
        )
    progress.note(f"Новые адреса: {origin} и {mqtt}")
    progress.note("На время копирования и проверки сертификатов облако будет недоступно.")
    progress.note("После смены адреса потребуется заново привязать хабы к своим домам.")
    confirm("Создать резервную копию и изменить адрес облака?", args.yes)

    with progress.stage("Резервная копия перед сменой адреса"):
        backup = make_backup(old, restart=False, automatic=True, activity=progress.activity)
    checkpoint = None
    try:
        with progress.stage("Изменение адреса и перевыпуск сертификата MQTT"):
            checkpoint = save_recovery(old, "change-address", backup, address_files_pending=True)
            # Use this installer's migration helper even on releases predating the command.
            old.runner.run(
                [
                    "sh",
                    checkout / "cloud/deploy/setup.sh",
                    endpoint,
                    "--previous-address",
                    previous,
                ],
                env=candidate.environment(),
                label="Проверка прежнего адреса, проекта и обновление настроек облака",
            )
        with progress.stage("Запуск служб и проверка HTTPS по новому адресу"):
            checkpoint = save_recovery(candidate, "change-address", backup)
            candidate.start(verify_https=True)
            atomic_json(old.state / "metadata.json", candidate.metadata)
            finish_recovery(candidate)
    except BaseException:
        progress.note("Возвращаю прежний адрес и сертификат MQTT.")
        try:
            if checkpoint:
                old.stop_project()
                save_recovery(old, "change-address", backup, address_files_pending=True)
                restore_cloud_address(old, backup)
                atomic_json(old.state / "metadata.json", old.metadata)
                save_recovery(old, "change-address", backup)
            old.start()
            finish_recovery(old)
        except BaseException:
            progress.note("Не удалось завершить откат. Команда для восстановления из копии:")
            progress.note(
                recovery_command(old.state, checkpoint or {"role": "cloud", "safety": str(backup)})
            )
            raise
        progress.note("Восстановлены прежние настройки облака. Службы запущены.")
        raise
    print(f"Адрес облака изменён. Откройте {origin}")
    print("Войдите в FCPLCn Home по новому адресу.")
    print("В разделе «Подключение» каждого дома отзовите прежний доступ хаба и получите новый код.")
    print("На хабе в разделе «Облако» удалите прежнюю привязку и введите новый адрес и код.")


## @brief Route an operator command after checking its role and recovery requirements.
def operate(args, runner, state, checkout):
    if args.action == "change-address" and args.role != "cloud":
        raise DeploymentError("Смена адреса поддерживается только для облака.")
    if args.action == "certificates" and args.role != "cloud":
        raise DeploymentError("Команда certificates предназначена только для облака FCPLCn.")
    if args.action in ("install", "update"):
        return deploy(args, runner, state, checkout)
    if args.action == "doctor":
        prefix = docker_prefix()
        print("Архитектура контейнеров: " + host_platform())
        runner.run(prefix + ["info"], label="Проверка доступности Docker")
        print("Docker доступен. " + runner.output(prefix + ["compose", "version"]))
        print("Каталог установки: " + str(state))
        return
    if args.action == "restore":
        if not args.backup:
            raise DeploymentError("Укажите каталог полной копии: restore --backup /path/to/backup.")
        current = (
            installed_stack(runner, state) if (state / "current/release.json").is_file() else None
        )
        if current:
            metadata = current.metadata
        else:
            saved = read_json(args.backup.expanduser().resolve() / "manifest.json")
            metadata = saved.get("metadata", {})
            expected = args.project or ("fcplcn" if args.role == "hub" else "fcplcn-cloud")
            if metadata.get("project") != expected:
                raise DeploymentError(
                    "Имя проекта копии отличается; укажите соответствующий --project."
                )
        validate_identity(args, metadata)
        target = restore_backup(
            runner,
            state,
            metadata,
            args.backup,
            current=current,
            confirm=lambda question: confirm(question, args.yes),
        )
        publish(target, current)
        print("FCPLCn восстановлен из полной резервной копии.")
        return
    if args.action == "status" and (checkpoint := pending_recovery(state)):
        validate_identity(args, checkpoint)
        print(
            "Установка ожидает восстановления. Выполните "
            + recovery_command(state, checkpoint)
        )
        runner.run(
            docker_prefix()
            + [
                "ps",
                "--all",
                "--filter",
                f"label=com.docker.compose.project={checkpoint['project']}",
            ],
            capture=False,
            label="Состояние служб FCPLCn",
        )
        return
    if args.action not in ("status", "logs"):
        require_recovered(state)
    stack = installed_stack(runner, state)
    validate_identity(args, stack.metadata)
    if args.action == "status":
        version = stack.record.get(args.role + "Version") or stack.record["revision"]
        print(f"FCPLCn {args.role}; проект {stack.project}; версия {version}")
        stack.compose(["ps"], capture=False, label="Состояние служб")
    elif args.action == "logs":
        stack.compose(
            ["logs", "--tail", "100"] + (["--follow"] if args.follow else []),
            capture=False,
            label="Журнал служб",
        )
    elif args.action == "remove":
        confirm(
            f"Удалить контейнеры и сети FCPLCn {stack.role} (проект {stack.project})? "
            "Базы, настройки и резервные копии сохранятся.",
            args.yes,
        )
        stack.remove()
        print(
            f"Контейнеры FCPLCn {stack.role} удалены. Постоянные данные сохранены в {state} и томах Docker."
        )
    elif args.action == "backup":
        make_backup(stack)
    elif args.action == "restore-zip":
        restore_hub_zip(stack, args.backup)
    elif args.action == "rollback":
        rollback(args, runner, state)
    elif args.action == "plc":
        provision_plc(args, stack)
    elif args.action == "certificates":
        renew_certificates(stack)
    elif args.action == "change-address":
        change_cloud_address(args, stack, checkout)
