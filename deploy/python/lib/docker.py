## @file docker.py
"""Docker/Compose operations with stable project identity and private settings."""

from __future__ import annotations

from contextlib import nullcontext
import json
import hashlib
import os
from pathlib import Path
import re
import secrets
import shutil
import stat
import tempfile

from .common import DeploymentError, atomic_json, docker_prefix, read_json, sync_directory
from .cloud_endpoint import endpoint_ip, https_origin, url_host, wait_for_cloud_https
from .retention import new_image_tag, remember_image, staging_prefix
from .sources import default_image, github_repository, schema_digest, tree_digest
from .web_mailbox import prepare_mailbox

HELPER_IMAGE = "alpine:3.23"
HUB_DATABASE_VOLUME = "hub-db-data"
HUB_RECORDINGS_VOLUME = "hub-recordings"
HUB_RECORDINGS_OVERRIDE = "runtime/recordings.compose.json"
HUB_DATABASE_CREDENTIALS = ("FCPLCN_HUB_DATABASE_PASSWORD", "FCPLCN_HUB_DATABASE_ADMIN_PASSWORD")
SOURCE_MOUNTS = {
    "cloud": ("mosquitto.conf", "Caddyfile", "postgres-init.sh"),
    "hub": ("mosquitto.conf", "run-broker.sh", "setup-broker.sh", "postgres-init.sh"),
}
PULL_NETWORK_ERROR = re.compile(
    rb"\b(?:EOF|i/o timeout|TLS handshake timeout|context deadline exceeded|"
    rb"connection (?:reset by peer|refused|timed out)|network is unreachable|"
    rb"no route to host|temporary failure in name resolution|no such host|"
    rb"502 Bad Gateway|503 Service Unavailable|504 Gateway Timeout)\b",
    re.IGNORECASE,
)
PULL_PERMANENT_ERROR = re.compile(
    rb"\b(?:unauthorized|authentication required|access denied|manifest unknown|"
    rb"manifest not found|name unknown|no matching manifest|not found|toomanyrequests)\b",
    re.IGNORECASE,
)


## @brief Return exact volume names, propagating Docker errors instead of assuming absence.
def list_docker_volumes(runner, prefix):
    return set(
        runner.output(
            prefix + ["volume", "ls", "--quiet"], label="Проверка наличия томов Docker"
        ).splitlines()
    )


class Stack:
    """One immutable release attached to an installation's persistent volumes."""

    ## @brief Bind the selected release and Compose project to a supported Docker platform.
    def __init__(self, runner, state, metadata, record):
        self.runner = runner
        self.state = Path(state)
        self.metadata = metadata
        self.record = record
        self.role = metadata["role"]
        if metadata["platform"] not in ("linux/amd64", "linux/arm64"):
            raise DeploymentError("FCPLCn поддерживает только 64-битные системы amd64 и arm64.")
        self.project = metadata["project"]
        self.release = self.state / "releases" / record["revision"]
        self.source = self.release / "source"
        self.prefix = docker_prefix()

    @property
    def uses_hub_database(self):
        """Recognize schema-bearing hub releases, including restored source snapshots."""
        return self.role == "hub" and (self.source / "hub/deploy/postgres-init.sh").is_file()

    ## @brief Locate the database credentials shared across hub releases.
    @property
    def hub_database_env(self):
        return self.state / "runtime/hub-database.env"

    ## @brief Qualify the hub database volume with the installation's project name.
    @property
    def hub_database_volume(self):
        return f"{self.project}_{HUB_DATABASE_VOLUME}"

    ## @brief Locate the marker for a dormant hub database.
    @property
    def hub_database_fence(self):
        return self.state / ".hub-database-dormant"

    ## @brief List the persistent volumes required by this role and release.
    def expected_volumes(self):
        if self.role == "cloud":
            names = ["private", "broker", "cloud", "database", "caddy-data", "caddy-config"]
        else:
            names = ["hub-data", "broker-data"]
            if self.uses_hub_database:
                names.append(HUB_DATABASE_VOLUME)
        return {f"{self.project}_{name}" for name in names}

    ## @brief Assemble Compose inputs from the stored identity, port settings and image pins.
    def environment(self, extra=None):
        environment = os.environ.copy()
        environment.update(
            {
                "FCPLCN_PROJECT": self.project,
                "FCPLCN_DOMAIN": self.metadata.get("domain", ""),
                "FCPLCN_RUNTIME_DIR": str(self.state / "runtime/cloud"),
                "FCPLCN_HUB_BROKER_AUTH_DIR": str(self.state / "runtime/broker"),
                "FCPLCN_HUB_IMAGE": self.record.get("imageId", self.record["image"]),
                "FCPLCN_CLOUD_IMAGE": self.record.get("imageId", self.record["image"]),
            }
        )
        ports = self.metadata.get("ports", {})
        if self.role == "hub":
            environment["FCPLCN_HUB_PORT"] = str(ports.get("http", 3000))
            environment["FCPLCN_MQTT_PORT"] = str(ports.get("mqtt", 1883))
            # Compose prefers the shell over --env-file. Keep stored DB credentials authoritative.
            for name in HUB_DATABASE_CREDENTIALS:
                environment.pop(name, None)
        else:
            endpoint = self.metadata["domain"]
            ip = endpoint_ip(endpoint)
            environment["FCPLCN_PUBLIC_HOST"] = url_host(endpoint)
            environment["FCPLCN_CADDY_TLS_POLICY"] = "ip_tls" if ip is not None else "dns_tls"
            environment["FCPLCN_CLOUD_HTTP_PORT"] = str(ports.get("http", 80))
            environment["FCPLCN_CLOUD_HTTPS_PORT"] = str(ports.get("https", 443))
            environment["FCPLCN_CLOUD_MQTT_PORT"] = str(ports.get("mqtt", 8883))
            # A stale shell export must not send clients back to the previous address.
            environment["FCPLCN_CLOUD_PUBLIC_ORIGIN"] = https_origin(
                endpoint, ports.get("https", 443)
            )
        if extra:
            environment.update(extra)
        return environment

    ## @brief Build a Compose invocation using this release and the local storage override.
    def command(self, arguments, *, override=True):
        environment = self.state / (
            "runtime/cloud/.env" if self.role == "cloud" else "runtime/hub.env"
        )
        env_files = ["--env-file", str(environment)]
        if self.uses_hub_database:
            env_files += ["--env-file", str(self.hub_database_env)]
        files = ["-f", str(self.source / self.role / "deploy/compose.yaml")]
        if override:
            files += ["-f", str(self.release / "installer.compose.json")]
        # A local disk selection belongs to this installation, not its release.
        storage = self.state / HUB_RECORDINGS_OVERRIDE
        if self.role == "hub" and storage.is_file():
            files += ["-f", str(storage)]
        return self.prefix + [
            "compose",
            "--project-name",
            self.project,
            *env_files,
            *files,
            *arguments,
        ]

    ## @brief Run a Compose operation with optional extra environment values.
    def compose(self, arguments, **kwargs):
        return self.runner.run(
            self.command(arguments), env=self.environment(kwargs.pop("extra", None)), **kwargs
        )

    ## @brief Capture Compose output with or without the generated release override.
    def output(self, arguments, *, override=True):
        return self.runner.output(
            self.command(arguments, override=override), env=self.environment()
        )

    ## @brief Check whether the cloud port mapping leaves room for HTTP-01 on port 80.
    def _can_add_acme_http_port(self):
        if self.role != "cloud":
            return False
        ports = self.metadata.get("ports", {})
        return ports.get("https", 443) != 443 and 80 not in (
            ports.get("http", 80),
            ports.get("https", 443),
            ports.get("mqtt", 8883),
        )

    def prepare_acme_http_port(self):
        """Try a temporary Docker bind before mapping the ACME port for this installation."""
        if not self._can_add_acme_http_port():
            return
        # A failed first install may have recorded a port that is now in use.
        self.metadata.pop("acmeHttpPort", None)
        probe = self.runner.run(
            self.prefix
            + [
                "run",
                "--rm",
                "--pull",
                "never",
                "--publish",
                "80:80",
                "--entrypoint",
                "/bin/true",
                self.record["imageId"],
            ],
            label="Проверка доступности порта 80 для ACME",
            check=False,
        )
        if probe.returncode == 0:
            self.metadata["acmeHttpPort"] = 80

    ## @brief Recognize the shared updater and the earlier hub-only entry point.
    @property
    def supports_web_updates(self):
        scripts = self.source / "deploy/python"
        return (scripts / "web_updater.py").is_file() or (
            self.role == "hub" and (scripts / "hub_updater.py").is_file()
        )

    ## @brief Save the release's image pins, role-specific mounts and published ports.
    def write_override(self):
        services = {
            name: {"image": image_id}
            for name, image_id in self.record.get("serviceImages", {}).items()
        }
        services[self.role] = {"image": self.record.get("imageId", self.record["image"])}
        if self.role == "hub":
            auth_mount = f"{self.state / 'runtime/broker'}:/mosquitto/auth"
            web_accounts = (self.source / "hub/deploy/run-broker.sh").is_file()
            if web_accounts:
                services["hub"]["volumes"] = [auth_mount]
            broker_mount = auth_mount if web_accounts else f"{auth_mount}:ro"
            services.setdefault("broker", {})["volumes"] = [broker_mount]
            services["broker-setup"] = {"volumes": [auth_mount]}
        elif self.metadata.get("acmeHttpPort") == 80 and self._can_add_acme_http_port():
            services.setdefault("caddy", {})["ports"] = ["80:80"]
        if self.supports_web_updates:
            # Only the application container can request an update for this installation.
            directory = prepare_mailbox(self.state)
            services[self.role].setdefault("volumes", []).extend(
                [
                    f"{directory}/status:/run/fcplcn-update/status:ro",
                    f"{directory}/requests:/run/fcplcn-update/requests",
                ]
            )
            prefix = "FCPLCN_" + self.role.upper()
            services[self.role]["environment"] = {
                prefix + "_UPDATE_DIR": "/run/fcplcn-update",
                prefix + "_RELEASE": self.record.get("commit") or self.record["revision"],
                prefix + "_VERSION": self.record.get(self.role + "Version", ""),
            }
        path = self.release / "installer.compose.json"
        value = {"services": services}
        if not path.exists() or read_json(path) != value:
            atomic_json(path, value)

    ## @brief Prepare private runtime data and initialize the hub broker or cloud.
    def initialize(self):
        runtime = self.state / "runtime"
        runtime.mkdir(mode=0o700, exist_ok=True)
        if self.role == "cloud":
            self.runner.run(
                ["sh", self.source / "cloud/deploy/setup.sh", self.metadata["domain"]],
                env=self.environment(),
                label="Подготовка закрытых данных облака",
            )
        else:
            self.prepare_hub_environment()
            (runtime / "broker").mkdir(exist_ok=True)
            # Re-running this operation preserves all existing PLC accounts.
            self.compose(
                ["run", "--rm", "--no-deps", "broker-setup", "hub"],
                label="Подготовка MQTT учётной записи хаба",
            )

    ## @brief Create missing hub credentials while retaining existing account settings.
    def prepare_hub_environment(self):
        runtime = self.state / "runtime"
        runtime.mkdir(mode=0o700, exist_ok=True)
        environment_file = runtime / "hub.env"
        if not environment_file.exists():
            # A partial hub.env would be mistaken for an existing installation on retry.
            with tempfile.TemporaryDirectory(prefix=".hub-", dir=runtime) as staged:
                temporary = Path(staged) / "hub.env"
                descriptor = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
                with os.fdopen(descriptor, "w", encoding="utf-8") as stream:
                    stream.write("FCPLCN_HUB_MQTT_USERNAME=fcplcn-hub\n")
                    stream.write("FCPLCN_HUB_MQTT_PASSWORD=" + secrets.token_hex(32) + "\n")
                    stream.flush()
                    os.fsync(stream.fileno())
                # Retain exclusive creation if an operator supplied their own file meanwhile.
                os.link(temporary, environment_file)
                sync_directory(runtime)
        self.prepare_hub_database()

    def prepare_hub_database(self, *, migrating=False):
        """Bootstrap a separate credential file once. Never edit the existing hub config."""
        if not self.uses_hub_database:
            return
        # A legacy restore may include the password file but predate the dormant marker.
        if (migrating or self.hub_database_fence.exists()) and self.volume_exists(
            self.hub_database_volume
        ):
            raise DeploymentError(
                "У хаба версии до PostgreSQL обнаружен том более поздней базы. "
                "Восстановите копию с PostgreSQL или установите хаб в другой --project и --dir."
            )
        path = self.hub_database_env
        if path.is_symlink():
            raise DeploymentError("Файл паролей PostgreSQL хаба должен быть обычным файлом.")
        if path.exists():
            if not path.is_file() or path.stat().st_size > 1024 or path.stat().st_mode & 0o077:
                raise DeploymentError(
                    "Файл паролей PostgreSQL хаба должен быть закрыт правами 0600."
                )
            try:
                data = path.read_text(encoding="ascii")
            except (OSError, UnicodeError) as error:
                raise DeploymentError(
                    "Не удалось прочитать файл паролей PostgreSQL хаба."
                ) from error
            if not re.fullmatch(
                "".join(f"{key}=[0-9a-f]{{64}}\n" for key in HUB_DATABASE_CREDENTIALS), data
            ):
                raise DeploymentError(
                    "Повреждён файл паролей PostgreSQL хаба. Восстановите его из копии."
                )
            return
        if self.volume_exists(self.hub_database_volume):
            raise DeploymentError(
                "Найден PostgreSQL хаба без файла паролей. Восстановите согласованную копию."
            )
        path.parent.mkdir(mode=0o700, exist_ok=True)
        with tempfile.TemporaryDirectory(prefix=".database-", dir=path.parent) as staged:
            new_path = Path(staged) / "passwords.env"
            descriptor = os.open(new_path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
            with os.fdopen(descriptor, "w", encoding="ascii") as stream:
                for key in HUB_DATABASE_CREDENTIALS:
                    stream.write(f"{key}={secrets.token_hex(32)}\n")
                stream.flush()
                os.fsync(stream.fileno())
            os.replace(new_path, path)

    ## @brief Check whether the Docker daemon recognizes a named volume.
    def volume_exists(self, name):
        return name in list_docker_volumes(self.runner, self.prefix)

    ## @brief Build, pull or reuse the application image and record its local ID.
    def prepare_image(self, *, image=None, source_build=False):
        local_tag = f"fcplcn-{self.role}:local-{self.record['content'][:24]}"
        selected = image or (
            local_tag
            if source_build
            else default_image(self.role, self.record, self.metadata["platform"])
        )
        if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._:/@-]{0,240}", selected):
            raise DeploymentError("Некорректное имя Docker образа.")
        self.record["image"] = selected
        local = selected.startswith(f"fcplcn-{self.role}:local-")
        if local and not source_build and os.environ.get("FCPLCN_LOW_MEMORY") == "1":
            raise DeploymentError(
                "Для этой машины мало памяти для автоматической сборки. Укажите --repo с опубликованным "
                "GitHub образом или готовый --image. Принудительная сборка: --source-build."
            )
        exact_local = bool(image and re.fullmatch(r"sha256:[a-f0-9]{64}", image))
        track = not image and new_image_tag(self, selected)
        if source_build or local:
            print("Собираем образ из исходников.", flush=True)
            self.runner.run(
                self.prefix
                + [
                    "build",
                    "--platform",
                    self.metadata["platform"],
                    "--build-arg",
                    "FCPLCN_NODE_RUNTIME_IMAGE=node:24.22.3-bookworm-slim",
                    "-t",
                    selected,
                    "-f",
                    self.source / self.role / "deploy/Dockerfile",
                    self.source,
                ],
                capture=False,
                label="Сборка образа FCPLCn",
            )
        elif not exact_local:
            self.runner.run(
                self.prefix + ["pull", "--platform", self.metadata["platform"], selected],
                capture=False,
                label="Загрузка готового образа FCPLCn",
            )
        self.record["imageId"] = self.image_id(selected)
        if track:
            remember_image(self)
        return selected

    ## @brief Resolve a local Docker reference to its immutable image ID.
    def image_id(self, image):
        image_id = self.runner.output(
            self.prefix + ["image", "inspect", "--format", "{{.Id}}", image]
        )
        if not image_id.startswith("sha256:"):
            raise DeploymentError("Docker не вернул идентификатор образа.")
        return image_id

    def verify_web_image(self, commit):
        """Check the pinned CI image before stopping the running installation."""
        if not self.supports_web_updates:
            raise DeploymentError("Выбранная версия не поддерживает обновление через панель.")
        owner, repository = github_repository(self.record["repo"])
        expected = [
            commit,
            f"https://github.com/{owner}/{repository}".lower(),
            self.metadata["platform"],
        ]
        template = (
            '{{index .Config.Labels "org.opencontainers.image.revision"}} '
            '{{index .Config.Labels "org.opencontainers.image.source"}} {{.Os}}/{{.Architecture}}'
        )
        if (self.source / "deploy/python/web_updater.py").is_file():
            template += (
                ' {{index .Config.Labels "org.opencontainers.image.title"}}'
                ' {{index .Config.Labels "org.opencontainers.image.version"}}'
            )
            expected.extend(["fcplcn", self.role, self.record.get(self.role + "Version")])
        info = self.runner.output(
            self.prefix + ["image", "inspect", "--format", template, self.record["imageId"]]
        )
        if info.lower().split() != expected:
            raise DeploymentError(
                "Приложение, версия, репозиторий или платформа образа не совпадают."
            )

    ## @brief Parse the effective Compose configuration after interpolation.
    def resolved_config(self, *, override=True):
        try:
            return json.loads(self.output(["config", "--format", "json"], override=override))
        except ValueError as error:
            raise DeploymentError("Не удалось прочитать конфигурацию Docker Compose.") from error

    def service_images(self, config):
        """Read image references for the long-running Compose services."""
        services = {
            name: value.get("image")
            for name, value in config.get("services", {}).items()
            if not value.get("profiles")
        }
        if self.role not in services or not all(services.values()):
            raise DeploymentError("В Compose отсутствуют образы рабочих служб FCPLCn.")
        services.pop(self.role)
        return services

    def current_service_ids(self, config):
        """Record what legacy installations were actually running before moving tags."""
        pinned = self.record.get("serviceImages", {})
        found = {}
        for service, image in self.service_images(config).items():
            if service in pinned:
                found[service] = pinned[service]
                continue
            containers = self.output(["ps", "--all", "--quiet", service]).splitlines()
            if not containers:
                found[service] = self.image_id(image)
                continue
            images = self.runner.output(
                self.prefix + ["container", "inspect", "--format", "{{.Image}}", *containers]
            ).splitlines()
            if len(set(images)) != 1 or not images[0].startswith("sha256:"):
                raise DeploymentError(f"Не удалось зафиксировать текущий образ службы {service}.")
            found[service] = images[0]
        return found

    ## @brief Verify that an image is present locally for the installation's platform.
    def cached_service_image(self, image_id):
        if not re.fullmatch(r"sha256:[0-9a-f]{64}", image_id):
            return False
        result = self.runner.run(
            self.prefix
            + ["image", "inspect", "--format", "{{.Id}} {{.Os}}/{{.Architecture}}", image_id],
            check=False,
            label="Проверка локального образа службы",
        )
        expected = f"{image_id} {self.metadata['platform']}".encode("ascii")
        return result.returncode == 0 and (result.stdout or b"").strip() == expected

    ## @brief Pin supporting images and retain eligible local copies on registry outages.
    def pull_services(self, config, *, fallback_images=None, progress=None):
        images = {}
        for service, image in self.service_images(config).items():
            pull = self.prefix + ["pull", "--platform", self.metadata["platform"], image]
            label = f"Загрузка образа службы {service}"
            fallback_id = (fallback_images or {}).get(service)
            if not fallback_id:
                self.runner.run(pull, capture=False, label=label)
                images[service] = self.image_id(image)
                continue
            activity = (
                progress.activity(f"Проверяю образ службы {service}") if progress else nullcontext()
            )
            with activity:
                result = self.runner.run(pull, check=False, label=label)
                if result.returncode == 0:
                    images[service] = self.image_id(image)
                    continue
                error = result.stderr or b""
                if (
                    not PULL_NETWORK_ERROR.search(error)
                    or PULL_PERMANENT_ERROR.search(error)
                    or not self.cached_service_image(fallback_id)
                ):
                    raise DeploymentError(
                        f"{label}: команда завершилась с кодом {result.returncode}."
                    )
                images[service] = fallback_id
            notice = (
                f"Не удалось загрузить {image} из-за сбоя связи с реестром. "
                f"Для службы {service} использую установленный образ."
            )
            if progress:
                progress.note(notice)
            else:
                print(notice, flush=True)
        self.record["serviceImages"] = images
        return images

    def postgres_identity(self, config, image_id):
        """Match the PostgreSQL major version and actual data directory across upgrades."""
        environment = self.runner.output(
            self.prefix + ["image", "inspect", "--format", "{{json .Config.Env}}", image_id]
        )
        try:
            values = dict(value.split("=", 1) for value in json.loads(environment))
            data = (
                config["services"]["db"].get("environment", {}).get("PGDATA", values.get("PGDATA"))
            )
            if (
                not values["PG_MAJOR"].isdigit()
                or not isinstance(data, str)
                or not data.startswith("/")
            ):
                raise ValueError
            return values["PG_MAJOR"], data
        except (ValueError, TypeError, KeyError) as error:
            raise DeploymentError(
                "Не удалось проверить версию или каталог данных PostgreSQL."
            ) from error

    ## @brief Collect data mount identities for comparing the old and new stack layouts.
    def persistent_mounts(self, config):
        names = self.volume_names(config)
        mounts = set()
        runtime = self.state / "runtime"
        for service, definition in config.get("services", {}).items():
            if definition.get("profiles"):
                continue
            for mount in definition.get("volumes", []):
                if (
                    self.role == "hub"
                    and service == "hub"
                    and mount["target"] == "/var/lib/fcplcn-recordings"
                ):
                    continue
                source = mount.get("source")
                if mount["type"] == "volume" and source in names:
                    mounts.add((service, names[source], mount["target"]))
                elif mount["type"] == "bind" and source and Path(source).is_relative_to(runtime):
                    mounts.add((service, source, mount["target"]))
        return mounts

    ## @brief Identify the exact set of images attached to a source snapshot.
    def pinned_revision(self, source_revision):
        # Source revisions and runnable releases are separate: mutable image tags
        # can never rewrite a previous deployment's rollback record.
        pins = self.record["imageId"]
        if self.record.get("serviceImages"):
            pins = json.dumps(self.image_ids(), sort_keys=True)
        fingerprint = hashlib.sha256(pins.encode()).hexdigest()[:16]
        return source_revision + "-img-" + fingerprint

    ## @brief Recover image pins written before older installers published release.json.
    def recover_legacy_release(self):
        revision = self.record["revision"]
        source_revision = revision.partition("-img-")[0]
        override = read_json(self.release / "installer.compose.json")
        try:
            images = {
                name: service["image"]
                for name, service in override["services"].items()
                if "image" in service
            }
            image = images.pop(self.role)
            if "db" not in images or not all(
                re.fullmatch(r"sha256:[0-9a-f]{64}", pin) for pin in [image, *images.values()]
            ):
                raise ValueError
        except (AttributeError, KeyError, TypeError, ValueError) as error:
            raise DeploymentError("Нет полного списка образов прерванного обновления.") from error
        self.record.update(image=image, imageId=image, serviceImages=images)
        if self.pinned_revision(source_revision) != revision:
            raise DeploymentError("Образы не совпадают с версией прерванного обновления.")
        self.record.update(
            sourceRevision=source_revision,
            content=tree_digest(self.source),
            schema=schema_digest(self.source, self.role),
        )
        if re.fullmatch("git-[0-9a-f]{40}", source_revision):
            self.record["commit"] = source_revision[4:]

    ## @brief Materialize a release identified by both source revision and image IDs.
    def pin_release(self):
        revision = self.pinned_revision(self.record["revision"])
        release = self.state / "releases" / revision
        if not (release / "source").exists():
            prefix = staging_prefix(release.parent, "release")
            with tempfile.TemporaryDirectory(prefix=prefix, dir=release.parent) as staged:
                snapshot = Path(staged) / "release"
                shutil.copytree(self.source, snapshot / "source")
                (snapshot / ".fcplcn-snapshot").write_text(revision)
                os.replace(snapshot, release)
        self.record["sourceRevision"] = self.record["revision"]
        self.record["revision"] = revision
        self.release, self.source = release, release / "source"
        if (release / "release.json").exists():
            saved = read_json(release / "release.json")
            if saved.get("imageId") != self.record["imageId"] or saved.get(
                "serviceImages", {}
            ) != self.record.get("serviceImages", {}):
                raise DeploymentError("Не совпадает идентификатор неизменяемого релиза.")
            # A previously pinned image may have been selected via another branch.
            self.record.update(
                {key: value for key, value in saved.items() if key not in ("repo", "ref")}
            )
        self.prepare_source_mounts()
        self.write_override()

    ## @brief Make versioned bind mounts readable by service accounts in containers.
    def prepare_source_mounts(self):
        # A Git checkout made under umask 077 is private even after a file is bind-mounted.
        # These versioned files must be readable by the service UIDs inside their containers.
        directory = self.source / self.role / "deploy"
        for name in SOURCE_MOUNTS[self.role]:
            path = directory / name
            try:
                original = path.lstat().st_mode
                if not stat.S_ISREG(original):
                    raise DeploymentError(f"Файл для контейнера {name} должен быть обычным файлом.")
                mode = stat.S_IMODE(original)
                readable = mode | 0o444
                if mode & stat.S_IXUSR:
                    readable |= 0o111
                if mode != readable:
                    path.chmod(readable)
            except FileNotFoundError:
                # Older releases can use a different set of bind mounts.
                continue
            except OSError as error:
                raise DeploymentError(f"Не удалось настроить права доступа к {name}.") from error

    ## @brief Map the application and its supporting services to pinned images.
    def image_ids(self):
        return {self.role: self.record["imageId"], **self.record.get("serviceImages", {})}

    ## @brief Resolve Compose volume names for transactional backups, excluding recordings.
    def volume_names(self, config):
        # The circular video archive is independent of transactional data and backups.
        return {
            key: value.get("name", f"{self.project}_{key}")
            for key, value in config.get("volumes", {}).items()
            if self.role != "hub" or key != HUB_RECORDINGS_VOLUME
        }

    ## @brief Return a stable list of unique volume names to archive.
    def volumes(self, config):
        try:
            return sorted(set(self.volume_names(config).values()))
        except AttributeError as error:
            raise DeploymentError("Не удалось определить постоянные Docker volumes.") from error

    ## @brief Check whether at least one service in this project is running.
    def running(self):
        return bool(self.output(["ps", "--services", "--status", "running"]))

    ## @brief Quiesce the Compose services before a cold backup.
    def stop(self):
        self.compose(["stop", "--timeout", "60"], label="Остановка служб для согласованной копии")

    ## @brief Remove the stack's containers while retaining named volumes and images.
    def remove(self):
        # Compose down preserves named volumes and images unless explicitly asked to remove them.
        self.compose(
            ["down", "--timeout", "60"], capture=False, label="Удаление контейнеров FCPLCn"
        )

    ## @brief Stop containers by project label even if a partial restore broke Compose.
    def stop_project(self):
        # A partial restore may have replaced the env files Compose requires to parse the stack.
        containers = self.runner.output(
            self.prefix
            + ["ps", "--quiet", "--filter", f"label=com.docker.compose.project={self.project}"]
        ).splitlines()
        if containers:
            self.runner.run(
                self.prefix + ["stop", "--time", "60", *containers],
                label="Остановка служб перед повторным восстановлением",
            )

    ## @brief Wait for service readiness and check the public HTTPS identity when required.
    def start(self, *, verify_https=False):
        self.prepare_source_mounts()
        pull = ["--pull", "never"] if self.record.get("serviceImages") else []
        self.compose(
            ["up", "--detach", "--no-build", *pull, "--wait", "--wait-timeout", "180"],
            capture=False,
            label="Запуск и проверка готовности FCPLCn",
        )
        endpoint = self.metadata.get("domain", "")
        if self.role == "cloud" and (verify_https or endpoint_ip(endpoint) is not None):
            port = self.metadata.get("ports", {}).get("https", 443)
            wait_for_cloud_https(self.environment()["FCPLCN_CLOUD_PUBLIC_ORIGIN"], port)

    ## @brief Fetch the volume backup image only when it is missing locally.
    def prepare_archive_helper(self):
        available = self.runner.run(self.prefix + ["image", "inspect", HELPER_IMAGE], check=False)
        if available.returncode:
            self.runner.run(
                self.prefix + ["pull", "--platform", self.metadata["platform"], HELPER_IMAGE],
                label="Загрузка образа для резервного копирования",
            )

    ## @brief Stream a read-only mount into a private, synchronized tarball.
    def archive(self, mount, target):
        with Path(target).open("wb") as stream:
            os.chmod(target, 0o600)
            self.runner.run(
                self.prefix
                + [
                    "run",
                    "--rm",
                    "--log-driver",
                    "none",
                    "--network",
                    "none",
                    "--user",
                    "0:0",
                    "-v",
                    mount + ":/data:ro",
                    HELPER_IMAGE,
                    "tar",
                    "-czpf",
                    "-",
                    "-C",
                    "/data",
                    ".",
                ],
                stdout=stream,
                label="Сохранение постоянных данных",
            )
            os.fsync(stream.fileno())

    ## @brief Save the application and all service images, including unpinned legacy services.
    def archive_image(self, target, config):
        services = self.current_service_ids(config)
        images = list(dict.fromkeys([self.record["imageId"], *services.values()]))
        with Path(target).open("wb") as stream:
            os.chmod(target, 0o600)
            self.runner.run(
                self.prefix + ["image", "save", *images],
                stdout=stream,
                label="Сохранение точных образов",
            )
            os.fsync(stream.fileno())
        return services

    ## @brief Replace a mount's contents or restore only the explicitly selected members.
    def restore_archive(self, mount, archive, *, members=None):
        if members is None:
            command = [
                "sh",
                "-ec",
                "find /data -mindepth 1 -maxdepth 1 -exec rm -rf -- {} +; "
                "tar -xzpf - -C /data; sync -f /data",
            ]
        else:
            # Address rollback must never replace unrelated broker or application data.
            if not members:
                raise DeploymentError("Не указаны файлы для восстановления.")
            command = ["sh", "-ec", 'tar -xzpf - -C /data "$@"; sync -f /data', "sh", *members]
        with Path(archive).open("rb") as stream:
            self.runner.run(
                self.prefix
                + [
                    "run",
                    "--rm",
                    "--log-driver",
                    "none",
                    "--interactive",
                    "--network",
                    "none",
                    "--user",
                    "0:0",
                    "-v",
                    mount + ":/data",
                    HELPER_IMAGE,
                    *command,
                ],
                stdin=stream,
                label="Восстановление постоянных данных",
            )


## @brief Reconstruct the active stack from installation metadata and the current release.
def installed_stack(runner, state):
    metadata = read_json(Path(state) / "metadata.json")
    current = Path(state) / "current/release.json"
    if not current.is_file():
        raise DeploymentError(
            "Работающая установка ещё не создана. Сначала запустите ./install.sh."
        )
    return Stack(runner, state, metadata, read_json(current))
