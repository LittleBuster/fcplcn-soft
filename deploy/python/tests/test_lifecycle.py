## @file test_lifecycle.py
"""Lifecycle regression tests: no Docker daemon or host changes are required."""

import contextlib
import hashlib
import importlib.util
import io
import itertools
import json
import os
import re
from pathlib import Path
import shlex
import socket
import ssl
import subprocess
import sys
import tarfile
import tempfile
import unittest
from unittest.mock import patch

PYTHON_SCRIPTS = Path(__file__).resolve().parents[1]
ROOT = PYTHON_SCRIPTS.parent.parent
sys.path.insert(0, str(PYTHON_SCRIPTS))
from lib.backups import load_backup, make_backup, restore_backup, validate_archive
from lib.cloud_endpoint import normalize_endpoint, wait_for_cloud_https
from lib.common import (
    DOCKER_ENVIRONMENT,
    DeploymentError,
    Runner,
    atomic_json,
    deployment_lock,
    docker_prefix,
    host_platform,
    point_release,
    read_json,
)
from lib.docker import HUB_DATABASE_CREDENTIALS, Stack
from lib.lifecycle import (
    deploy,
    initial_metadata,
    operate,
    renew_certificates,
    rollback,
    selected_ports,
    validate_identity,
)
from lib.recovery import pending_recovery, save_recovery
from lib.retention import prune_releases, remember_image, staging_prefix
from lib.sources import default_image, github_repository, prepare_source, schema_digest, tree_digest

spec = importlib.util.spec_from_file_location("fcplcn_cli", PYTHON_SCRIPTS / "fcplcn.py")
cli = importlib.util.module_from_spec(spec)
spec.loader.exec_module(cli)


## @brief Model Docker state and retain process invocations for deployment assertions.
class FakeRunner:
    ## @brief Seed a Compose configuration and an empty command history.
    def __init__(self):
        self.calls = []
        self.config = {
            "volumes": {
                "hub-data": {"name": "test_hub-data"},
                "broker-data": {"name": "test_broker-data"},
            },
            "services": {
                "hub": {"image": "fcplcn-hub:test"},
                "broker": {"image": "mosquitto:test"},
                "broker-setup": {"image": "mosquitto:test", "profiles": ["setup"]},
            },
        }
        self.proposed_config = None
        self.installed_compose = None
        self.image_ids = {"mosquitto:test": "sha256:previous-mosquitto"}
        self.container_images = {}
        self.per_pull = {}
        self.pull_errors = {}
        self.image_platforms = {}
        self.postgres_env = {}
        self.fail = None

    ## @brief Record a request and emulate the corresponding Docker or deployment command.
    def run(self, arguments, **kwargs):
        arguments = [str(value) for value in arguments]
        self.calls.append((arguments, kwargs))
        if self.fail and self.fail(arguments):
            raise DeploymentError("Имитированная ошибка команды")
        if "compose" in arguments and "config" in arguments:
            current = self.installed_compose in arguments or any(
                argument.endswith("installer.compose.json") for argument in arguments
            )
            config = (
                self.config if current or self.proposed_config is None else self.proposed_config
            )
            output = json.dumps(config).encode()
        elif "pull" in arguments:
            image = arguments[-1]
            if image in self.pull_errors:
                if kwargs.get("check", True):
                    raise DeploymentError("Имитированная ошибка загрузки")
                return subprocess.CompletedProcess(arguments, 1, b"", self.pull_errors[image])
            if image in self.per_pull:
                self.image_ids[image] = self.per_pull[image]
            output = b""
        elif "--status" in arguments:
            output = b"hub\nbroker\n"
        elif "ps" in arguments and "--quiet" in arguments and arguments[-1] in self.container_images:
            output = arguments[-1].encode()
        elif arguments[-3:] == ["volume", "ls", "--quiet"]:
            output = "\n".join(v["name"] for v in self.config["volumes"].values()).encode()
        elif "container" in arguments and "inspect" in arguments:
            output = self.container_images.get(arguments[-1], "sha256:previous-mosquitto").encode()
        elif "image" in arguments and "inspect" in arguments:
            if "--format" not in arguments:
                return subprocess.CompletedProcess(arguments, 0, b"[]", b"")
            index = arguments.index("--format")
            if arguments[index + 1] == "{{.Id}} {{.Os}}/{{.Architecture}}":
                image_id = arguments[-1]
                platform = self.image_platforms.get(image_id)
                output = f"{image_id} {platform}".encode() if platform else b""
                return subprocess.CompletedProcess(arguments, 0 if platform else 1, output, b"")
            if arguments[index + 1] == "{{json .Config.Env}}":
                output = json.dumps(
                    self.postgres_env.get(
                        arguments[-1],
                        [
                            "PG_MAJOR=18",
                            "PGDATA=/var/lib/postgresql/18/docker",
                        ],
                    )
                ).encode()
            else:
                output = "\n".join(
                    self.image_ids.get(
                        image, image if image.startswith("sha256:") else "sha256:verified-image"
                    )
                    for image in arguments[index + 2 :]
                ).encode()
        else:
            output = b""
        if kwargs.get("stdout"):
            with tarfile.open(fileobj=kwargs["stdout"], mode="w:gz") as archive:
                item = tarfile.TarInfo("state.json")
                item.size = 2
                archive.addfile(item, io.BytesIO(b"{}"))
        code = 0
        if (
            "volume" in arguments
            and "inspect" in arguments
            and arguments[-1] not in {value["name"] for value in self.config["volumes"].values()}
        ):
            code = 1
        return subprocess.CompletedProcess(arguments, code, output, b"")

    ## @brief Return text in the same form as captured installer stdout.
    def output(self, arguments, **kwargs):
        return self.run(arguments, **kwargs).stdout.decode().strip()


## @brief Exercise release changes and recovery against disposable installation state.
class LifecycleTests(unittest.TestCase):
    ## @brief Prepare temporary source, release and data paths for an isolated deployment.
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory(prefix="fcplcn lifecycle ")
        self.root = Path(self.temporary.name).resolve()
        self.state = self.root / "состояние хаба"
        self.state.mkdir()
        self.runner = FakeRunner()
        self.metadata = {
            "version": 1,
            "role": "hub",
            "project": "test",
            "platform": "linux/arm64",
            "ports": {"http": 3100, "mqtt": 1890},
        }
        self.record = {
            "revision": "a" * 40,
            "commit": "a" * 40,
            "content": "b" * 64,
            "schema": hashlib.sha256().hexdigest(),
            "image": "fcplcn-hub:test",
            "imageId": "sha256:verified-image",
        }
        self.stack = Stack(self.runner, self.state, self.metadata, self.record)
        self.stack.source.mkdir(parents=True)
        (self.state / "runtime").mkdir()

    ## @brief Remove both the working checkout and the simulated installation.
    def tearDown(self):
        self.temporary.cleanup()

    ## @brief Parse test inputs with the production installer argument schema.
    def args(self, *arguments):
        return cli.parser().parse_args(list(arguments))

    ## @brief Create a minimal software tree under a Unicode directory name.
    def source_fixture(self):
        root = self.root / "исходники"
        (root / "config").mkdir(parents=True)
        (root / "config/product.json").write_text('{"name":"FCPLCn"}')
        (root / "hub/deploy").mkdir(parents=True)
        (root / "hub/deploy/compose.yaml").write_text("services: {}\n")
        return root

    def test_snapshot_never_copies_secrets_or_follows_links(self):
        source = self.source_fixture()
        for name in ("runtime", "node_modules", "dist", "data", ".git", ".venv"):
            (source / name).mkdir()
            (source / name / "secret").write_text("private")
        (source / ".env").write_text("PASSWORD=private")
        (source / ".env.production").write_text("PASSWORD=private")
        (source / ".env.example").write_text("PASSWORD=")
        (source / "outside-link").symlink_to(source / "runtime/secret")
        with patch("lib.sources.git_details", return_value=(None, None)):
            record = prepare_source(self.runner, self.state, source, role="hub")
        copied = self.state / "releases" / record["revision"] / "source"
        self.assertTrue((copied / ".env.example").exists())
        self.assertFalse((copied / ".env").exists())
        self.assertFalse((copied / "runtime").exists())
        self.assertFalse((copied / "outside-link").exists())
        self.assertEqual(record["content"], tree_digest(copied))

    def test_snapshot_supports_parent_software_directory(self):
        source = self.source_fixture()
        (source / "fcplcn-soft").mkdir()
        # The normal source root remains preferred over a similarly named folder.
        with patch("lib.sources.git_details", return_value=(None, None)):
            record = prepare_source(self.runner, self.state, source, role="hub")
        self.assertTrue(record["revision"].startswith("local-"))

    def test_committed_snapshot_excludes_ignored_builds_and_preserves_legacy_releases(self):
        repository = self.root / "checkout"
        repository.mkdir()
        source = self.source_fixture().rename(repository / "fcplcn-soft")
        (source / "hub/package.json").write_text('{"version":"0.1.0"}')
        (source / ".gitignore").write_text("sdkconfig\n")
        script = source / "hub/deploy/install"
        script.write_text("#!/bin/sh\n")
        script.chmod(0o755)
        (source / ".env.production").write_text("PASSWORD=private")
        runner = Runner()
        git = ["git", "-C", repository]
        runner.run([*git, "init", "--quiet"])
        runner.run([*git, "add", "."])
        runner.run(
            [
                *git,
                "-c",
                "user.name=FCPLCn",
                "-c",
                "user.email=test@example.test",
                "-c",
                "commit.gpgsign=false",
                "commit",
                "--quiet",
                "-m",
                "Fixture",
            ]
        )
        commit = runner.output([*git, "rev-parse", "HEAD"])
        old_source = self.state / "releases" / commit / "source"
        old_source.mkdir(parents=True)
        legacy = old_source / "sdkconfig"
        legacy.write_text("legacy build output")
        ignored = source / "sdkconfig"
        ignored.write_text("local build output")
        record = prepare_source(runner, self.state, repository, role="hub")
        snapshot = self.state / "releases" / record["revision"] / "source"
        self.assertEqual(record["commit"], commit)
        self.assertEqual(record["hubVersion"], "0.1.1")
        self.assertEqual(record["content"], tree_digest(snapshot))
        self.assertFalse((snapshot / "sdkconfig").exists())
        self.assertFalse((snapshot / ".env.production").exists())
        self.assertTrue((snapshot / "hub/deploy/install").stat().st_mode & 0o100)
        self.assertEqual(legacy.read_text(), "legacy build output")
        ignored.unlink()
        self.assertEqual(prepare_source(runner, self.state, repository, role="hub"), record)

    def test_pinned_cloud_release_can_start_with_a_private_checkout(self):
        metadata = {**self.metadata, "role": "cloud", "domain": "cloud.example.com"}
        stack = Stack(self.runner, self.state, metadata, self.record.copy())
        source = stack.source / "cloud/deploy"
        source.mkdir(parents=True)
        for name, mode in (
            ("mosquitto.conf", 0o600),
            ("Caddyfile", 0o600),
            ("postgres-init.sh", 0o700),
        ):
            path = source / name
            path.touch()
            path.chmod(mode)
        secret = self.state / "runtime/secret"
        secret.touch(mode=0o600)

        stack.pin_release()
        mounted = stack.source / "cloud/deploy"
        self.assertEqual((mounted / "mosquitto.conf").stat().st_mode & 0o777, 0o644)
        self.assertEqual((mounted / "Caddyfile").stat().st_mode & 0o777, 0o644)
        self.assertEqual((mounted / "postgres-init.sh").stat().st_mode & 0o777, 0o755)
        self.assertEqual((source / "mosquitto.conf").stat().st_mode & 0o777, 0o600)
        self.assertEqual(secret.stat().st_mode & 0o777, 0o600)

        # A previously pinned release or restored backup may still have the private modes.
        (mounted / "mosquitto.conf").chmod(0o600)
        stack.start()
        self.assertEqual((mounted / "mosquitto.conf").stat().st_mode & 0o777, 0o644)
        self.assertFalse(self.runner.calls[-1][1]["capture"])

    def test_registry_uses_full_sha_and_owner(self):
        record = dict(self.record, repo="git@github.com:MyOwner/fcplcn-soft.git")
        self.assertEqual(
            default_image("hub", record, "linux/arm64"),
            "ghcr.io/myowner/fcplcn-hub:sha-" + "a" * 40,
        )

    def test_branch_and_explicit_ref_are_mutually_exclusive(self):
        for options in (["--branch", "feature"], ["--branch", "develop", "--ref", "main"]):
            with contextlib.redirect_stderr(io.StringIO()), self.assertRaises(SystemExit) as result:
                self.args("hub", "update", *options)
            self.assertEqual(result.exception.code, 2)

    def test_install_and_update_pin_branch_commit_without_touching_checkout(self):
        ## @brief Use real Git history while keeping the simulated container runtime.
        class GitRunner(FakeRunner):
            ## @brief Forward Git operations to the local repository and emulate other tools.
            def run(self, arguments, **options):
                if arguments[0] == "git":
                    return Runner().run(arguments, **options)
                return super().run(arguments, **options)

        source = self.source_fixture()
        remote = "https://github.com/Test/repository.git"

        ## @brief Run Git in the fixture checkout with a local test identity.
        def git(*args):
            return Runner().output(
                [
                    "git",
                    "-C",
                    source,
                    "-c",
                    "user.name=Test",
                    "-c",
                    "user.email=test@example.test",
                    "-c",
                    "commit.gpgsign=false",
                    *args,
                ]
            )

        git("init", "--quiet")
        git("symbolic-ref", "HEAD", "refs/heads/main")
        git("remote", "add", "origin", remote)
        git("add", ".")
        git("commit", "-m", "main")
        main = git("rev-parse", "HEAD")
        git("tag", "--no-sign", "develop")
        git("checkout", "-b", "develop")
        product = source / "config/product.json"
        product.write_text('{"name":"FCPLCn","test":true}')
        git("commit", "-am", "develop")
        develop = git("rev-parse", "HEAD")
        product.write_text("local edits")
        env = {
            "GIT_CONFIG_COUNT": "1",
            "GIT_CONFIG_KEY_0": f"url.{source.as_uri()}.insteadOf",
            "GIT_CONFIG_VALUE_0": remote,
            "GIT_ALLOW_PROTOCOL": "file",
        }
        with (
            patch.dict(os.environ, env),
            patch("lib.lifecycle.host_platform", return_value="linux/arm64"),
            patch("lib.docker.wait_for_cloud_https"),
            contextlib.redirect_stdout(io.StringIO()),
        ):
            for role in ("hub", "cloud"):
                runner = GitRunner()
                state = self.state / role
                state.mkdir()
                install = ["--project", "fresh"]
                if role == "cloud":
                    install.extend(["--domain", "test.example.com"])
                    runner.config["services"] = {
                        "cloud": {"image": "cloud:test"},
                        "db": {"image": "postgres:18"},
                    }
                steps = []
                if role == "hub":
                    steps.append(("install", install, "main", main))
                    steps.append(("update", ["--branch", "develop"], "develop", develop))
                else:
                    steps.append(("install", [*install, "--branch", "develop"], "develop", develop))
                steps.append(("update", [], "main", main))
                for action, options, branch, sha in steps:
                    with self.subTest(role=role, action=action, branch=branch):
                        deploy(self.args(role, action, *options), runner, state, source)
                        release = read_json(state / "current/release.json")
                        self.assertEqual(
                            (release["repo"], release["ref"], release["commit"]),
                            (remote, branch, sha),
                        )
                        self.assertEqual(release["image"], f"ghcr.io/test/fcplcn-{role}:sha-{sha}")
                        self.assertEqual(
                            (state / "current/source/config/product.json").read_text(),
                            git("show", f"{sha}:config/product.json"),
                        )
        self.assertEqual(git("symbolic-ref", "HEAD"), "refs/heads/develop")
        self.assertEqual(product.read_text(), "local edits")

    def test_explicit_branch_never_falls_back_to_local_files(self):
        source = self.source_fixture()
        args = self.args("hub", "install", "--branch", "develop", "--source-build")
        with (
            patch("lib.lifecycle.host_platform", return_value="linux/arm64"),
            contextlib.redirect_stdout(io.StringIO()),
            self.assertRaisesRegex(DeploymentError, "--repo"),
        ):
            deploy(args, self.runner, self.state, source)
        self.assertFalse(any("build" in command for command, _ in self.runner.calls))

    def test_cached_release_keeps_newly_selected_branch(self):
        previous = Stack(self.runner, self.state, self.metadata, dict(self.record, ref="main"))
        previous.pin_release()
        atomic_json(previous.release / "release.json", previous.record)
        selected = Stack(self.runner, self.state, self.metadata, dict(self.record, ref="develop"))
        selected.pin_release()
        self.assertEqual(selected.release, previous.release)
        self.assertEqual(selected.record["ref"], "develop")
        self.assertEqual(read_json(previous.release / "release.json")["ref"], "main")

    def test_repository_credentials_and_non_github_urls_rejected(self):
        for remote in (
            "https://secret@github.com/a/b",
            "https://example.com/a/b",
            "--upload-pack=bad",
        ):
            with self.assertRaises(DeploymentError):
                github_repository(remote)

    def test_32_bit_images_are_rejected_even_with_github_remote(self):
        for record in (
            {"content": "c" * 64},
            dict(self.record, repo="https://github.com/owner/repository"),
        ):
            with self.assertRaises(DeploymentError):
                default_image("hub", record, "linux/arm/v7")

    def test_both_roles_reject_32_bit_installations(self):
        for role in ("hub", "cloud"):
            with self.assertRaises(DeploymentError):
                initial_metadata(
                    self.args(role, "install", "--domain", "cloud.example.com"), "linux/arm/v7"
                )

    def test_explicit_platform_cannot_bypass_64_bit_requirement(self):
        for architecture in ("linux/arm/v7", "linux/arm/v6", "linux/386"):
            with patch.dict(os.environ, {"FCPLCN_PLATFORM": architecture}):
                with self.assertRaises(DeploymentError):
                    host_platform()

    def test_detected_32_bit_machine_is_rejected(self):
        with (
            patch.dict(os.environ, {"FCPLCN_PLATFORM": ""}),
            patch("lib.common.platform.machine", return_value="armv7l"),
        ):
            with self.assertRaises(DeploymentError):
                host_platform()

    def test_compose_uses_fixed_project_and_absolute_runtime(self):
        self.stack.write_override()
        command = self.stack.command(["ps"])
        self.assertIn(str(self.state / "runtime/hub.env"), command)
        self.assertEqual(command[command.index("--project-name") + 1], "test")
        override = read_json(self.stack.release / "installer.compose.json")
        self.assertIn(
            str(self.state / "runtime/broker"), override["services"]["broker"]["volumes"][0]
        )
        self.assertTrue(override["services"]["broker"]["volumes"][0].endswith(":ro"))
        self.assertNotIn("volumes", override["services"]["hub"])
        self.assertEqual(self.stack.environment()["FCPLCN_HUB_PORT"], "3100")

    def test_web_mqtt_accounts_share_the_same_auth_directory_as_the_broker(self):
        wrapper = self.stack.source / "hub/deploy/run-broker.sh"
        wrapper.parent.mkdir(parents=True)
        wrapper.touch()
        self.stack.write_override()
        services = read_json(self.stack.release / "installer.compose.json")["services"]
        expected = [f"{self.state / 'runtime/broker'}:/mosquitto/auth"]
        for name in ("hub", "broker", "broker-setup"):
            self.assertEqual(services[name]["volumes"], expected)

    def test_only_hub_receives_read_only_host_status_for_lan_discovery(self):
        worker = self.stack.source / "deploy/python/web_updater.py"
        worker.parent.mkdir(parents=True)
        worker.touch()
        self.stack.write_override()
        services = read_json(self.stack.release / "installer.compose.json")["services"]
        directory = services["hub"]["environment"]["FCPLCN_HUB_UPDATE_DIR"]
        self.assertIn(
            f"{self.state}/web-update/status:{directory}/status:ro", services["hub"]["volumes"]
        )
        for name, service in services.items():
            if name != "hub":
                self.assertNotIn("web-update/status", str(service))

    def test_arm64_runtime_uses_node24_without_broker_architecture_override(self):
        self.stack.prepare_image(image="custom/hub:arm64", source_build=True)
        self.stack.pin_release()
        build = next(args for args, _ in self.runner.calls if "build" in args)
        self.assertIn("FCPLCN_NODE_RUNTIME_IMAGE=node:24.22.3-bookworm-slim", build)
        self.assertEqual(build[build.index("--platform") + 1], "linux/arm64")
        override = read_json(self.stack.release / "installer.compose.json")
        self.assertNotIn("platform", override["services"]["broker"])
        self.assertNotIn("platform", override["services"]["broker-setup"])

    def test_sudo_docker_prefix_does_not_change_compose_identity(self):
        with patch.dict(os.environ, {"FCPLCN_DOCKER_SUDO": "1"}):
            stack = Stack(self.runner, self.state, self.metadata, self.record)
        command = stack.command(["ps"])
        self.assertEqual(command[0], "sudo")
        self.assertTrue(command[1].startswith("--preserve-env="))
        self.assertEqual(command[2:4], ["docker", "compose"])
        self.assertEqual(command[command.index("--project-name") + 1], "test")

    def test_sudo_preserves_compose_and_docker_inputs_by_name_only(self):
        with patch.dict(
            os.environ,
            {
                "FCPLCN_DOCKER_SUDO": "1",
                "FCPLCN_PLC_PASSWORD": "private-tablet-password",
                "DOCKER_HOST": "unix:///private/socket",
            },
        ):
            prefix = docker_prefix()
        preserved = set(prefix[1].removeprefix("--preserve-env=").split(","))
        self.assertEqual(preserved, set(DOCKER_ENVIRONMENT))
        self.assertTrue(
            {
                "FCPLCN_PLC_ID",
                "FCPLCN_PLC_PASSWORD",
                "FCPLCN_HUB_BROKER_AUTH_DIR",
                "FCPLCN_CLOUD_HTTPS_PORT",
                "DOCKER_HOST",
                "DOCKER_CONTEXT",
                "DOCKER_CONFIG",
            }.issubset(preserved)
        )
        self.assertNotIn("private-tablet-password", " ".join(prefix))
        self.assertNotIn("unix:///private/socket", " ".join(prefix))
        self.assertNotIn("-E", prefix)

    def test_every_compose_service_uses_bounded_docker_logs(self):
        for role in ("hub", "cloud"):
            compose = (ROOT / role / "deploy/compose.yaml").read_text()
            services = compose.split("services:\n", 1)[1].split("\nnetworks:", 1)[0]
            self.assertIn("driver: local", compose)
            for option in ('max-size: "5m"', 'max-file: "3"', 'compress: "true"'):
                self.assertIn(option, compose)
            definitions = re.split(r"^  [a-z-]+:$", services, flags=re.MULTILINE)[1:]
            self.assertGreaterEqual(len(definitions), 4)
            for service in definitions:
                self.assertIn("logging: *log-rotation", service)

    def test_sudo_environment_allowlist_covers_all_compose_variables(self):
        referenced = set()
        for role in ("hub", "cloud"):
            compose = ROOT / role / "deploy/compose.yaml"
            referenced.update(re.findall(r"\$\{([A-Z_][A-Z0-9_]*)", compose.read_text()))
        self.assertTrue(
            referenced.issubset(set(DOCKER_ENVIRONMENT)), referenced - set(DOCKER_ENVIRONMENT)
        )

    def test_sudo_plc_credentials_remain_in_environment(self):
        with patch.dict(os.environ, {"FCPLCN_DOCKER_SUDO": "1"}):
            stack = Stack(self.runner, self.state, self.metadata, self.record)
        stack.compose(
            ["run", "--rm", "broker-setup", "plc"],
            extra={"FCPLCN_PLC_ID": "test-plc", "FCPLCN_PLC_PASSWORD": "secret-plc-password"},
        )
        command, options = self.runner.calls[-1]
        self.assertIn("FCPLCN_PLC_PASSWORD", command[1].split("=", 1)[1].split(","))
        self.assertNotIn("secret-plc-password", " ".join(command))
        self.assertEqual(options["env"]["FCPLCN_PLC_PASSWORD"], "secret-plc-password")

    ## @brief Model a release containing the PostgreSQL bootstrap script.
    def enable_hub_database(self, stack):
        bootstrap = stack.source / "hub/deploy/postgres-init.sh"
        bootstrap.parent.mkdir(parents=True, exist_ok=True)
        bootstrap.write_text("# database bootstrap\n")

    ## @brief Add a PostgreSQL service and persistent volume to the Compose fixture.
    def hub_database_compose(self):
        return {
            "services": {
                **self.runner.config["services"],
                "db": {
                    "image": "postgres:18-alpine",
                    "volumes": [
                        {"type": "volume", "source": "hub-db-data", "target": "/var/lib/postgresql"}
                    ],
                },
            },
            "volumes": {
                **self.runner.config["volumes"],
                "hub-db-data": {"name": "test_hub-db-data"},
            },
        }

    def test_hub_database_credentials_are_private_and_never_change_on_retry(self):
        self.enable_hub_database(self.stack)
        self.stack.prepare_hub_environment()
        database_env = self.stack.hub_database_env
        first = database_env.read_text()
        passwords = [line.split("=", 1)[1] for line in first.splitlines()]
        self.assertTrue(all(re.fullmatch("[a-f0-9]{64}", password) for password in passwords))
        self.assertEqual(len(set(passwords)), 2)
        self.assertEqual(database_env.stat().st_mode & 0o777, 0o600)
        self.stack.prepare_hub_environment()
        self.assertEqual(database_env.read_text(), first)
        command = self.stack.command(["config"])
        self.assertEqual(command.count("--env-file"), 2)
        self.assertIn(str(database_env), command)
        self.assertFalse(any(password in " ".join(command) for password in passwords))
        with patch.dict(os.environ, dict.fromkeys(HUB_DATABASE_CREDENTIALS, "unintended-override")):
            self.assertTrue(
                all(name not in self.stack.environment() for name in HUB_DATABASE_CREDENTIALS)
            )

    def test_missing_credentials_never_overwrite_a_populated_hub_database(self):
        self.enable_hub_database(self.stack)
        self.runner.config = self.hub_database_compose()
        with self.assertRaisesRegex(DeploymentError, "без файла паролей"):
            self.stack.prepare_hub_database()
        self.assertFalse(self.stack.hub_database_env.exists())

    def test_failed_volume_query_cannot_reactivate_a_dormant_database(self):
        self.enable_hub_database(self.stack)
        self.stack.prepare_hub_database()
        self.stack.hub_database_fence.touch()
        self.runner.fail = lambda command: command[-3:] == ["volume", "ls", "--quiet"]
        with self.assertRaises(DeploymentError):
            self.stack.prepare_hub_database()
        self.runner.fail = None
        self.runner.config = self.hub_database_compose()
        with self.assertRaisesRegex(DeploymentError, "до PostgreSQL"):
            self.stack.prepare_hub_database()
        del self.runner.config["volumes"]["hub-db-data"]
        self.stack.prepare_hub_database()

    def test_interrupted_hub_environment_creation_can_be_retried(self):
        target = self.state / "runtime/hub.env"
        with patch("lib.docker.secrets.token_hex", side_effect=OSError("interrupted")):
            with self.assertRaisesRegex(OSError, "interrupted"):
                self.stack.prepare_hub_environment()
        self.assertFalse(target.exists())
        self.stack.prepare_hub_environment()
        self.assertEqual(target.stat().st_mode & 0o777, 0o600)
        self.assertRegex(target.read_text(), r"FCPLCN_HUB_MQTT_PASSWORD=[a-f0-9]{64}\n$")

    def test_hub_password_is_generated_once_and_never_printed(self):
        with contextlib.redirect_stdout(io.StringIO()) as output:
            self.stack.initialize()
            first = (self.state / "runtime/hub.env").read_text()
            self.stack.initialize()
        self.assertEqual(first, (self.state / "runtime/hub.env").read_text())
        password = first.split("FCPLCN_HUB_MQTT_PASSWORD=")[1].strip()
        self.assertGreaterEqual(len(password), 32)
        self.assertNotIn(password, output.getvalue())

    def test_backup_stops_all_services_before_archiving(self):
        with contextlib.redirect_stdout(io.StringIO()):
            backup = make_backup(self.stack)
        manifest = load_backup(backup, role="hub", project="test")[1]
        self.assertEqual(set(manifest["volumes"]), {"test_hub-data", "test_broker-data"})
        calls = [arguments for arguments, _ in self.runner.calls]
        stop = next(index for index, arguments in enumerate(calls) if "stop" in arguments)
        archive = next(index for index, arguments in enumerate(calls) if "-czpf" in arguments)
        self.assertLess(stop, archive)
        self.assertIn("up", calls[-1])
        self.assertFalse(any("down" in arguments or "prune" in arguments for arguments in calls))

    def test_backup_retention_keeps_manual_copies_and_restore_input(self):
        with contextlib.redirect_stdout(io.StringIO()):
            manual = make_backup(self.stack)
            first = make_backup(self.stack, automatic=True)
            second = make_backup(self.stack, automatic=True)
            newest = make_backup(self.stack, automatic=True, restore_source=first.resolve())
            for path in (manual, first, second, newest):
                load_backup(path, role="hub", project="test")
            next_backup = make_backup(self.stack, automatic=True)
        self.assertEqual(set((self.state / "backups").iterdir()), {manual, newest, next_backup})
        self.assertNotIn("automatic", read_json(manual / "manifest.json"))
        self.assertTrue(read_json(next_backup / "manifest.json")["automatic"])

    def test_backup_retention_only_after_success_and_only_own_files(self):
        with contextlib.redirect_stdout(io.StringIO()):
            custom = make_backup(self.stack, automatic=True)
            (custom / "keep").touch()
            first = make_backup(self.stack, automatic=True)
            second = make_backup(self.stack, automatic=True)
            self.runner.fail = lambda arguments: "-czpf" in arguments
            with self.assertRaises(DeploymentError):
                make_backup(self.stack, automatic=True)
        self.assertEqual(set((self.state / "backups").iterdir()), {first, second, custom})
        self.assertTrue((custom / "keep").exists())
        archive = next(args for args, _ in self.runner.calls if "-czpf" in args)
        self.assertEqual(archive[archive.index("--log-driver") + 1], "none")

    def test_interrupted_staging_removal_is_scoped(self):
        work = self.state / ".fcplcn-prepare-abc12345"
        work.mkdir()
        (work / "stale").touch()
        link = self.state / ".fcplcn-prepare-abc12346"
        link.symlink_to(self.stack.source, target_is_directory=True)
        unknown = self.state / ".fcplcn-prepare-other"
        unknown.mkdir()
        self.assertEqual(staging_prefix(self.state, "prepare"), ".fcplcn-prepare-")
        self.assertTrue(link.is_symlink())
        self.assertTrue(unknown.exists())
        self.assertFalse(work.exists())

    def test_keep_both_releases_and_never_delete_a_shared_or_retagged_image(self):
        tags, protected, stale = {}, [], []
        for number, name in enumerate(("current", "previous", "expired", "shared", "retagged")):
            commit = str(number) * 40
            revision = "git-" + commit + "-img-" + "0" * 16
            image_id = "sha256:" + str(number) * 64
            tag = "ghcr.io/test/fcplcn-hub:sha-" + commit
            stack = Stack(
                self.runner,
                self.state,
                self.metadata,
                dict(self.record, revision=revision, image=tag, imageId=image_id),
            )
            stack.source.mkdir(parents=True)
            atomic_json(stack.release / "release.json", stack.record)
            (stack.release / ".fcplcn-snapshot").write_text(revision)
            remember_image(stack)
            tags[image_id] = [tag]
            if name == "shared":
                tags[image_id].append("another:latest")
            if name == "retagged":
                tags[image_id] = ["renamed:latest"]
            if name in ("current", "previous"):
                point_release(self.state, name, stack.release)
                protected.append(stack.release)
            else:
                stale.append(stack.release)
        original = self.runner.run

        ## @brief Model local tag inspection when testing release image retention.
        def docker(args, **opts):
            if "{{json .RepoTags}}" in args:
                return subprocess.CompletedProcess(
                    args, 0, json.dumps(tags[args[-1]]).encode(), b""
                )
            return original(args, **opts)

        with patch.object(self.runner, "run", side_effect=docker):
            prune_releases(stack)
        self.assertTrue(all(path.exists() for path in protected))
        self.assertTrue(all(not path.exists() for path in stale))
        self.assertTrue(self.stack.source.exists())  # Earlier releases have no ownership marker.
        self.assertEqual(
            [args for args, _ in self.runner.calls if "rm" in args],
            [stack.prefix + ["image", "rm", "--no-prune", "sha256:" + "2" * 64]],
        )

    def test_existing_or_explicit_application_images_are_never_claimed(self):
        selected = "fcplcn-hub:local-" + "b" * 24
        self.runner.image_ids[selected] = "sha256:" + "b" * 64
        with contextlib.redirect_stdout(io.StringIO()):
            self.stack.prepare_image(image=selected)
            with patch.object(
                self.runner,
                "run",
                return_value=subprocess.CompletedProcess([], 0, b"sha256:existing", b""),
            ):
                self.stack.prepare_image(source_build=True)
            self.assertFalse((self.state / ".fcplcn-images").exists())
            self.stack.prepare_image(source_build=True)
        self.assertEqual(read_json(self.state / ".fcplcn-images" / ("b" * 64)), selected)

    def test_backup_failure_restarts_old_stack(self):
        self.runner.fail = lambda arguments: "-czpf" in arguments
        with self.assertRaises(DeploymentError):
            make_backup(self.stack, restart=False)
        self.assertIn("up", self.runner.calls[-1][0])
        self.assertFalse(list((self.state / "backups").glob("*/manifest.json")))

    def test_successful_update_backup_does_not_restart_old_version(self):
        with contextlib.redirect_stdout(io.StringIO()):
            make_backup(self.stack, restart=False)
        self.assertFalse(any("up" in arguments for arguments, _ in self.runner.calls))

    def test_backup_checksum_is_validated_before_restore(self):
        with contextlib.redirect_stdout(io.StringIO()):
            backup = make_backup(self.stack)
        (backup / "runtime.tar.gz").write_bytes(b"corruption")
        with self.assertRaisesRegex(DeploymentError, "Контрольная сумма"):
            load_backup(backup, role="hub", project="test")

    def test_backup_for_other_project_is_rejected(self):
        with contextlib.redirect_stdout(io.StringIO()):
            backup = make_backup(self.stack)
        with self.assertRaises(DeploymentError):
            load_backup(backup, role="hub", project="production")

    def test_archive_traversal_is_rejected(self):
        path = self.root / "bad.tar.gz"
        with tarfile.open(path, "w:gz") as archive:
            item = tarfile.TarInfo("../../outside")
            item.size = 1
            archive.addfile(item, io.BytesIO(b"x"))
        with self.assertRaises(DeploymentError):
            validate_archive(path)

    def test_archive_escaping_symlink_is_rejected(self):
        path = self.root / "link.tar.gz"
        with tarfile.open(path, "w:gz") as archive:
            item = tarfile.TarInfo("unsafe")
            item.type = tarfile.SYMTYPE
            item.linkname = "/etc/passwd"
            archive.addfile(item)
        with self.assertRaises(DeploymentError):
            validate_archive(path)

    def test_single_writer_lock_and_stale_recovery(self):
        with deployment_lock(self.state):
            with self.assertRaises(DeploymentError):
                with deployment_lock(self.state):
                    self.fail("concurrent writer acquired lock")
        lock = self.state / ".deployment-lock"
        lock.mkdir()
        atomic_json(lock / "owner.json", {"pid": 999999})
        with patch("lib.common.os.kill", side_effect=ProcessLookupError):
            with deployment_lock(self.state):
                self.assertTrue(lock.exists())
        self.assertFalse(lock.exists())

    def test_restore_can_retry_after_interrupted_legacy_lock_creation(self):
        lock = self.state / ".deployment-lock"
        with contextlib.redirect_stdout(io.StringIO()):
            backup = make_backup(self.stack)
        for partial in (False, True):
            with self.subTest(partial=partial):
                save_recovery(self.stack, "restoring", backup, source=backup, digest="previous")
                lock.mkdir()
                if partial:
                    (lock / "owner.json.new").write_text('{"pid":')
                args = [
                    "hub",
                    "restore",
                    "--dir",
                    str(self.state),
                    "--project",
                    "test",
                    "--backup",
                    str(backup),
                    "--yes",
                ]
                with (
                    patch.object(cli.os, "umask"),
                    patch("lib.lifecycle.host_platform", return_value=self.metadata["platform"]),
                    patch("lib.web_service.configure_web_service"),
                    contextlib.redirect_stdout(io.StringIO()),
                ):
                    self.assertEqual(cli.main(args, self.runner), 0)
                self.assertIsNone(pending_recovery(self.state))
                self.assertFalse(lock.exists())

    def test_live_legacy_owner_and_unknown_lock_entries_are_preserved(self):
        lock = self.state / ".deployment-lock"
        lock.mkdir()
        owner = lock / "owner.json"
        atomic_json(owner, {"pid": os.getpid()})
        with self.assertRaises(DeploymentError):
            with deployment_lock(self.state):
                self.fail("stole a live legacy lock")
        self.assertEqual(read_json(owner)["pid"], os.getpid())
        owner.unlink()
        (lock / "other").write_text("keep")
        with self.assertRaises(DeploymentError):
            with deployment_lock(self.state):
                self.fail("overwrote unknown state")
        self.assertEqual((lock / "other").read_text(), "keep")

    def test_concurrent_legacy_lock_replacement_keeps_the_new_owner(self):
        lock = self.state / ".deployment-lock"
        lock.mkdir()
        owner = lock / "owner.json"
        atomic_json(owner, {"pid": 999999})

        def legacy_takeover(pid, signal):
            owner.unlink()
            lock.rmdir()
            lock.mkdir()
            atomic_json(owner, {"pid": os.getpid()})
            raise ProcessLookupError

        with patch("lib.common.os.kill", side_effect=legacy_takeover):
            with self.assertRaises(DeploymentError):
                with deployment_lock(self.state):
                    self.fail("overwrote a concurrent legacy owner")
        self.assertEqual(read_json(owner)["pid"], os.getpid())

    def test_process_death_releases_lock_without_an_owner_write(self):
        child = """
import os, sys
from lib.common import deployment_lock
with deployment_lock(sys.argv[1]):
    print("locked", flush=True)
    sys.stdin.readline()
    os._exit(17)
"""
        with subprocess.Popen(
            [sys.executable, "-B", "-c", child, str(self.state)],
            cwd=PYTHON_SCRIPTS,
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            text=True,
        ) as process:
            try:
                self.assertEqual(process.stdout.readline().strip(), "locked")
                with self.assertRaises(DeploymentError):
                    with deployment_lock(self.state):
                        self.fail("concurrent process acquired lock")
            finally:
                process.communicate("exit\n", timeout=10)
        self.assertEqual(process.returncode, 17)
        with patch("lib.common.atomic_json", side_effect=OSError("ENOSPC")):
            with deployment_lock(self.state):
                self.assertTrue((self.state / ".deployment-lock").exists())
        self.assertFalse((self.state / ".deployment-lock").exists())

    def test_atomic_pointer_preserves_unicode_paths(self):
        point_release(self.state, "current", self.stack.release)
        self.assertEqual((self.state / "current").resolve(), self.stack.release)

    def test_schema_change_blocks_code_rollback_without_stopping(self):
        atomic_json(self.stack.release / "release.json", self.record)
        atomic_json(self.state / "metadata.json", self.metadata)
        point_release(self.state, "current", self.stack.release)
        previous = self.state / "releases/previous"
        previous.mkdir()
        atomic_json(previous / "release.json", dict(self.record, schema="changed"))
        point_release(self.state, "previous", previous)
        with self.assertRaisesRegex(DeploymentError, "схема БД"):
            rollback(self.args("hub", "rollback", "--yes"), self.runner, self.state)
        self.assertEqual(self.runner.calls, [])

    def test_failed_image_build_cannot_stop_existing_stack(self):
        atomic_json(self.stack.release / "release.json", self.record)
        atomic_json(self.state / "metadata.json", self.metadata)
        point_release(self.state, "current", self.stack.release)
        next_record = dict(self.record, revision="c" * 40, content="d" * 64)
        args = self.args(
            "hub", "update", "--repo", "https://github.com/test/repository", "--source-build"
        )
        with (
            patch("lib.lifecycle.host_platform", return_value="linux/arm64"),
            patch("lib.lifecycle.prepare_source", return_value=next_record),
            patch.object(Stack, "prepare_image", side_effect=DeploymentError("build failed")),
        ):
            with self.assertRaises(DeploymentError):
                deploy(args, self.runner, self.state, self.root)
        self.assertEqual((self.state / "current").resolve(), self.stack.release)
        self.assertFalse(any("stop" in arguments for arguments, _ in self.runner.calls))

    ## @brief Model the images in the cloud Compose file before installer overrides.
    @staticmethod
    def cloud_services():
        return {
            "cloud": {"image": "cloud:test"},
            "broker": {"image": "mosquitto:test"},
            "db": {"image": "postgres:18-alpine"},
            "caddy": {"image": "caddy:test"},
        }

    ## @brief Establish the installed release and an update target for the selected role.
    def update_fixture(self, role="hub"):
        self.metadata["ports"]["https"] = 443
        if role == "cloud":
            self.metadata.update(role=role, domain="cloud.example.com")
            self.runner.config["services"] = self.cloud_services()
        self.record["repo"] = "https://github.com/test/repository"
        self.stack = Stack(self.runner, self.state, self.metadata, self.record)
        self.stack.write_override()
        atomic_json(self.stack.release / "release.json", self.record)
        atomic_json(self.state / "metadata.json", self.metadata)
        point_release(self.state, "current", self.stack.release)
        return self.args(role, "update")

    ## @brief Exercise the installer using controlled host and source metadata.
    def run_update(self, args, record=None, **options):
        with (
            patch("lib.lifecycle.host_platform", return_value=self.metadata["platform"]),
            patch("lib.lifecycle.prepare_source", return_value=dict(record or self.record)),
            contextlib.redirect_stdout(io.StringIO()),
        ):
            deploy(args, self.runner, self.state, self.root, **options)

    def test_remove_keeps_installation_and_limits_docker_teardown_to_its_project(self):
        self.update_fixture("cloud")
        sentinel = self.state / "runtime/config"
        sentinel.write_text("keep")
        backup = self.state / "backups/prior/manifest.json"
        backup.parent.mkdir(parents=True)
        backup.write_text("keep")

        with (
            patch("lib.lifecycle.host_platform", return_value=self.metadata["platform"]),
            contextlib.redirect_stdout(io.StringIO()),
        ):
            args = self.args("cloud", "remove", "--yes")
            operate(args, self.runner, self.state, self.root)
            operate(args, self.runner, self.state, self.root)

        self.assertEqual(len(self.runner.calls), 2)
        for command, _ in self.runner.calls:
            self.assertEqual(command[command.index("--project-name") + 1], "test")
            self.assertEqual(command[command.index("down") :], ["down", "--timeout", "60"])
        self.assertEqual(read_json(self.state / "metadata.json"), self.metadata)
        self.assertEqual(read_json(self.state / "current/release.json"), self.record)
        self.assertEqual(sentinel.read_text(), "keep")
        self.assertEqual(backup.read_text(), "keep")

        with (
            patch("lib.lifecycle.host_platform", return_value=self.metadata["platform"]),
            patch.object(Stack, "start", autospec=True) as start,
            contextlib.redirect_stdout(io.StringIO()),
        ):
            operate(self.args("cloud", "install"), self.runner, self.state, self.root)
        start.assert_called_once()
        self.assertEqual(start.call_args.args[0].record, self.record)

    def test_remove_rejects_wrong_role_and_requires_confirmation(self):
        self.update_fixture()
        with patch("lib.lifecycle.host_platform", return_value=self.metadata["platform"]):
            with self.assertRaisesRegex(DeploymentError, "другому типу"):
                operate(self.args("cloud", "remove", "--yes"), self.runner, self.state, self.root)
            with patch("lib.lifecycle.sys.stdin.isatty", return_value=False):
                with self.assertRaisesRegex(DeploymentError, "явное --yes"):
                    operate(self.args("hub", "remove"), self.runner, self.state, self.root)
        self.assertEqual(self.runner.calls, [])

    def test_legacy_hub_update_adds_only_its_postgresql_volume(self):
        args = self.update_fixture()
        runtime = self.state / "runtime/hub.env"
        runtime.write_text("FCPLCN_HUB_MQTT_PASSWORD=legacy-password\n")
        next_record = dict(self.record, revision="d" * 40, content="e" * 64)
        candidate = Stack(self.runner, self.state, self.metadata, next_record)
        self.enable_hub_database(candidate)
        next_record["schema"] = schema_digest(candidate.source, "hub")
        self.assertNotEqual(next_record["schema"], self.record["schema"])
        self.runner.proposed_config = self.hub_database_compose()
        self.run_update(args, next_record)
        active = read_json(self.state / "current/release.json")
        self.assertIn("db", active["serviceImages"])
        self.assertFalse((self.state / ".deployment-recovery.json").exists())
        self.assertTrue(candidate.hub_database_env.is_file())
        self.assertEqual(runtime.read_text(), "FCPLCN_HUB_MQTT_PASSWORD=legacy-password\n")
        copies = list((self.state / "backups").glob("*/manifest.json"))
        self.assertEqual(len(copies), 1)
        self.assertEqual(
            set(read_json(copies[0])["volumes"]), {"test_hub-data", "test_broker-data"}
        )
        with patch("lib.lifecycle.host_platform", return_value=self.metadata["platform"]):
            with self.assertRaisesRegex(DeploymentError, "схема"):
                rollback(self.args("hub", "rollback", "--yes"), self.runner, self.state)
        self.assertFalse(
            any("broker-setup" in command or "down" in command for command, _ in self.runner.calls)
        )

    def test_legacy_hub_update_rejects_unrelated_additional_volume(self):
        args = self.update_fixture()
        next_record = dict(self.record, revision="d" * 40, content="e" * 64)
        self.enable_hub_database(Stack(self.runner, self.state, self.metadata, next_record))
        self.runner.proposed_config = self.hub_database_compose()
        self.runner.proposed_config["volumes"]["unrelated"] = {"name": "test_unrelated"}
        with self.assertRaisesRegex(DeploymentError, "подключения постоянных данных"):
            self.run_update(args, next_record)
        self.assertFalse(any("stop" in command for command, _ in self.runner.calls))

    def test_legacy_restore_keeps_later_hub_database_dormant(self):
        self.update_fixture()
        with contextlib.redirect_stdout(io.StringIO()):
            legacy = make_backup(self.stack)
        next_record = dict(self.record, revision="d" * 40, content="e" * 64)
        current = Stack(self.runner, self.state, self.metadata, next_record)
        self.enable_hub_database(current)
        current.prepare_hub_environment()
        self.runner.config = self.hub_database_compose()
        self.runner.calls.clear()
        with contextlib.redirect_stdout(io.StringIO()):
            target = restore_backup(self.runner, self.state, self.metadata, legacy, current=current)
        self.assertFalse(target.uses_hub_database)
        self.assertTrue(target.hub_database_fence.is_file())
        self.assertFalse(
            any(
                "rm" in command and "test_hub-db-data" in command
                for command, _ in self.runner.calls
            )
        )
        with self.assertRaisesRegex(DeploymentError, "до PostgreSQL"):
            current.prepare_hub_database()

    def test_resume_legacy_sqlite_without_marker_protects_later_database(self):
        self.update_fixture()
        candidate = Stack(
            self.runner, self.state, self.metadata, dict(self.record, revision="d" * 40)
        )
        self.enable_hub_database(candidate)
        candidate.prepare_hub_database()
        with contextlib.redirect_stdout(io.StringIO()):
            backup = make_backup(self.stack)
            self.runner.config = self.hub_database_compose()
            restore_backup(self.runner, self.state, self.metadata, backup, current=self.stack)
            # A previous installer could reach restored after a transient inspect error.
            candidate.hub_database_fence.unlink()
            marker = pending_recovery(self.state)
            self.assertEqual(marker["phase"], "restored")
            del marker["candidate"]
            atomic_json(self.state / ".deployment-recovery.json", marker)
            with patch.object(Stack, "restore_archive") as replace:
                restore_backup(self.runner, self.state, self.metadata, backup, current=self.stack)
            replace.assert_not_called()
        self.assertTrue(candidate.hub_database_fence.is_file())
        with self.assertRaisesRegex(DeploymentError, "до PostgreSQL"):
            candidate.prepare_hub_database()

    def test_update_from_sqlite_without_marker_refuses_a_later_volume(self):
        args = self.update_fixture()
        record = dict(self.record, revision="d" * 40, content="e" * 64)
        candidate = Stack(self.runner, self.state, self.metadata, record)
        self.enable_hub_database(candidate)
        candidate.prepare_hub_database()
        self.runner.proposed_config = self.hub_database_compose()
        query = self.runner.output

        def with_volume(command, **options):
            output = query(command, **options)
            if command[-3:] == ["volume", "ls", "--quiet"]:
                return output + "\n" + candidate.hub_database_volume
            return output

        with patch.object(self.runner, "output", side_effect=with_volume):
            with self.assertRaisesRegex(DeploymentError, "до PostgreSQL"):
                self.run_update(args, record)
        self.assertFalse(any("stop" in command for command, _ in self.runner.calls))

    def test_interrupted_first_migration_keeps_database_dormant_after_inspect_error(self):
        self.update_fixture()
        record = dict(self.record, revision="d" * 40)
        candidate = Stack(self.runner, self.state, self.metadata, record)
        self.enable_hub_database(candidate)
        # The old release's backup already contains the new database environment.
        candidate.prepare_hub_database()
        with contextlib.redirect_stdout(io.StringIO()):
            backup = make_backup(self.stack)
        self.runner.config = self.hub_database_compose()
        save_recovery(candidate, "update", backup)
        run = self.runner.run
        inspect = ["volume", "inspect", candidate.hub_database_volume]

        def transient_error(command, **options):
            if command[-3:] == inspect and not options.get("check", True):
                return subprocess.CompletedProcess(command, 1, b"", b"Daemon unavailable")
            return run(command, **options)

        with (
            patch.object(self.runner, "run", side_effect=transient_error),
            contextlib.redirect_stdout(io.StringIO()),
        ):
            target = restore_backup(
                self.runner, self.state, self.metadata, backup, current=self.stack
            )
        safety = Path(pending_recovery(self.state)["safety"])
        self.assertIn(candidate.hub_database_volume, read_json(safety / "manifest.json")["volumes"])
        self.assertTrue(target.hub_database_fence.is_file())
        with self.assertRaisesRegex(DeploymentError, "до PostgreSQL"):
            candidate.prepare_hub_database()

    def test_same_commit_can_update_broker_without_overwriting_hub_runtime(self):
        args = self.update_fixture()
        runtime = self.state / "runtime/hub.env"
        runtime.write_text("FCPLCN_HUB_MQTT_PASSWORD=custom-secret\n")
        self.runner.per_pull["mosquitto:test"] = "sha256:new-mosquitto"
        self.run_update(args)
        active = read_json(self.state / "current/release.json")
        previous = read_json(self.state / "previous/release.json")
        self.assertEqual(active["content"], previous["content"])
        self.assertEqual(active["serviceImages"], {"broker": "sha256:new-mosquitto"})
        self.assertEqual(previous["serviceImages"], {"broker": "sha256:previous-mosquitto"})
        self.assertEqual(runtime.read_text(), "FCPLCN_HUB_MQTT_PASSWORD=custom-secret\n")
        override = read_json(self.state / "current/installer.compose.json")
        self.assertEqual(override["services"]["broker"]["image"], "sha256:new-mosquitto")
        calls = [command for command, _ in self.runner.calls]
        stop = next(index for index, command in enumerate(calls) if "stop" in command)
        self.assertEqual(len([command for command in calls[:stop] if "pull" in command]), 2)
        self.assertFalse(any("broker-setup" in command or "down" in command for command in calls))
        save = next(command for command in calls if "save" in command)
        self.assertIn("sha256:previous-mosquitto", save)
        self.assertEqual(calls[-1][calls[-1].index("--pull") + 1], "never")

    def test_unchanged_service_image_ids_skip_downtime(self):
        args = self.update_fixture()
        self.run_update(args)
        self.assertTrue(
            any(
                "pull" in command and command[-1] == "mosquitto:test"
                for command, _ in self.runner.calls
            )
        )
        self.assertFalse(any("stop" in command for command, _ in self.runner.calls))
        self.assertEqual((self.state / "current").resolve(), self.stack.release)

    def test_switch_branch_at_same_commit_without_restarting(self):
        self.record["ref"] = "main"
        self.update_fixture()
        self.run_update(
            self.args("hub", "update", "--branch", "develop"), dict(self.record, ref="develop")
        )
        self.assertEqual(read_json(self.state / "current/release.json")["ref"], "develop")
        self.assertFalse(any("stop" in command for command, _ in self.runner.calls))

    def test_failed_auxiliary_pull_keeps_existing_stack_online(self):
        args = self.update_fixture()
        self.runner.fail = lambda command: "pull" in command and command[-1] == "mosquitto:test"
        with self.assertRaises(DeploymentError):
            self.run_update(args)
        self.assertFalse(any("stop" in command for command, _ in self.runner.calls))
        self.assertEqual((self.state / "current").resolve(), self.stack.release)

    def test_registry_eof_keeps_installed_broker_and_updates_application(self):
        installed_broker = "sha256:" + "1" * 64
        self.record["serviceImages"] = {"broker": installed_broker}
        args = self.update_fixture()
        self.runner.image_platforms[installed_broker] = "linux/arm64"
        self.runner.pull_errors["mosquitto:test"] = (
            b'Error response from daemon: failed to do request: Head "https://registry-1.docker.io/v2/": EOF\n'
        )
        next_record = dict(self.record, revision="c" * 40, content="d" * 64)
        Stack(self.runner, self.state, self.metadata, next_record).source.mkdir(parents=True)
        self.run_update(args, next_record)

        installed = read_json(self.state / "current/release.json")
        self.assertEqual(installed["content"], next_record["content"])
        self.assertEqual(installed["serviceImages"], {"broker": installed_broker})
        self.assertTrue(any("stop" in command for command, _ in self.runner.calls))

    def test_cached_broker_requires_same_reference_platform_and_transient_error(self):
        installed_broker = "sha256:" + "1" * 64
        self.record["serviceImages"] = {"broker": installed_broker}
        args = self.update_fixture()
        self.runner.installed_compose = str(self.stack.source / "hub/deploy/compose.yaml")
        next_record = dict(self.record, revision="c" * 40, content="d" * 64)
        network = b'Error response from daemon: failed to do request: Head "https://registry-1.docker.io/v2/": EOF\n'
        for reference, platform, error in (
            ("mosquitto:new", "linux/arm64", network),
            ("mosquitto:test", "linux/amd64", network),
            ("mosquitto:test", None, network),
            ("mosquitto:test", "linux/arm64", b"Error response from daemon: unauthorized\n"),
        ):
            with self.subTest(reference=reference, platform=platform, error=error):
                self.runner.proposed_config = dict(
                    self.runner.config,
                    services={
                        **self.runner.config["services"],
                        "broker": {"image": reference},
                    },
                )
                self.runner.image_platforms[installed_broker] = platform
                self.runner.pull_errors = {reference: error}
                with self.assertRaises(DeploymentError):
                    self.run_update(args, next_record)
                self.assertEqual((self.state / "current").resolve(), self.stack.release)
        self.assertFalse(any("stop" in command for command, _ in self.runner.calls))

    def test_new_cloud_pins_every_service_before_first_start(self):
        source = self.source_fixture()
        args = self.args("cloud", "install", "--domain", "cloud.example.com", "--source-build")
        self.runner.config["services"] = self.cloud_services()
        self.runner.per_pull = {
            "mosquitto:test": "sha256:broker",
            "postgres:18-alpine": "sha256:postgres",
            "caddy:test": "sha256:caddy",
        }
        with (
            patch("lib.lifecycle.host_platform", return_value="linux/arm64"),
            patch("lib.docker.wait_for_cloud_https"),
            contextlib.redirect_stdout(io.StringIO()),
        ):
            deploy(args, self.runner, self.state, source)
        active = read_json(self.state / "current/release.json")
        expected = {"db": "sha256:postgres", "broker": "sha256:broker", "caddy": "sha256:caddy"}
        self.assertEqual(active.get("serviceImages"), expected)
        services = read_json(self.state / "current/installer.compose.json")["services"]
        for name, image in expected.items():
            self.assertEqual(services[name]["image"], image)
        commands = [command for command, _ in self.runner.calls]
        setup = next(i for i, cmd in enumerate(commands) if cmd[0] == "sh")
        model = next(i for i, cmd in enumerate(commands) if "compose" in cmd and "config" in cmd)
        self.assertLess(setup, model)
        start = next(command for command in commands if "up" in command)
        self.assertEqual(start[start.index("--pull") + 1], "never")

    def test_legacy_cloud_backup_preserves_actual_service_images_before_stop(self):
        self.address_fixture()
        self.runner.container_images = {
            "db": "sha256:running-db",
            "broker": "sha256:running-broker",
            "caddy": "sha256:running-caddy",
        }
        with contextlib.redirect_stdout(io.StringIO()):
            backup = make_backup(self.stack)
        release = load_backup(backup, role="cloud", project="test")[1]["release"]
        self.assertEqual(release.get("serviceImages"), self.runner.container_images)
        commands = [command for command, _ in self.runner.calls]
        save = next(command for command in commands if "save" in command)
        self.assertEqual(
            set(save[save.index("save") + 1 :]),
            {self.record["imageId"], *self.runner.container_images.values()},
        )
        stop = next(i for i, cmd in enumerate(commands) if "stop" in cmd)
        self.assertLess(commands.index(save), stop)
        self.assertNotIn("serviceImages", read_json(self.state / "current/release.json"))
        with contextlib.redirect_stdout(io.StringIO()):
            restored = restore_backup(
                self.runner, self.state, self.metadata, backup, current=self.stack
            )
        self.assertEqual(restored.record["serviceImages"], self.runner.container_images)
        self.assertIn("never", self.runner.calls[-1][0])

    def test_legacy_cloud_missing_service_image_does_not_stop_stack(self):
        self.address_fixture()
        for operation, image in (
            ("inspect", "postgres:18-alpine"),
            ("save", "sha256:previous-mosquitto"),
        ):
            with self.subTest(operation=operation):
                self.runner.fail = lambda command: operation in command and image in command
                with contextlib.redirect_stdout(io.StringIO()), self.assertRaises(DeploymentError):
                    make_backup(self.stack, restart=False)
                self.assertFalse(any("stop" in command for command, _ in self.runner.calls))
                self.assertFalse(list((self.state / "backups").iterdir()))

    def test_cloud_update_pulls_postgres_broker_and_caddy(self):
        args = self.update_fixture("cloud")
        self.runner.per_pull.update(
            {
                "postgres:18-alpine": "sha256:postgres-new",
                "mosquitto:test": "sha256:mosquitto-new",
                "caddy:test": "sha256:caddy-new",
            }
        )
        self.run_update(args)
        pinned = read_json(self.state / "current/release.json")["serviceImages"]
        self.assertEqual(
            pinned,
            {
                "db": "sha256:postgres-new",
                "broker": "sha256:mosquitto-new",
                "caddy": "sha256:caddy-new",
            },
        )

    def test_cloud_web_update_checks_identity_before_backup_and_https_before_publish(self):
        args = self.update_fixture("cloud")
        commit = "d" * 40
        record = dict(
            self.record,
            revision="git-" + commit,
            commit=commit,
            cloudVersion="1.2.3",
            content="f" * 64,
        )
        candidate = Stack(self.runner, self.state, self.metadata, record)
        scripts = candidate.source / "deploy/python"
        scripts.mkdir(parents=True)
        (scripts / "hub_updater.py").touch()
        self.assertFalse(candidate.supports_web_updates)
        (scripts / "web_updater.py").touch()
        labels = commit + " https://github.com/test/repository linux/arm64 FCPLCn "
        for title in ("hub 1.2.3", "cloud 1.2.4", "cloud"):
            self.runner.image_ids["sha256:verified-image"] = labels + title
            with self.assertRaisesRegex(DeploymentError, "образа"):
                self.run_update(args, record, web_commit=commit)
        self.assertFalse(any("stop" in command for command, _ in self.runner.calls))
        self.runner.image_ids["sha256:verified-image"] = labels + "cloud 1.2.3"
        with patch("lib.docker.wait_for_cloud_https") as verify:
            self.run_update(args, record, web_commit=commit)
        verify.assert_called_once_with("https://cloud.example.com", 443)
        self.assertEqual(read_json(self.state / "current/release.json")["cloudVersion"], "1.2.3")
        self.assertTrue(list((self.state / "backups").glob("*/manifest.json")))
        services = read_json(self.state / "current/installer.compose.json")["services"]
        self.assertEqual(
            services["cloud"]["environment"],
            {
                "FCPLCN_CLOUD_RELEASE": commit,
                "FCPLCN_CLOUD_VERSION": "1.2.3",
                "FCPLCN_CLOUD_UPDATE_DIR": "/run/fcplcn-update",
            },
        )
        self.assertEqual(
            services["cloud"]["volumes"],
            [
                f"{self.state}/web-update/status:/run/fcplcn-update/status:ro",
                f"{self.state}/web-update/requests:/run/fcplcn-update/requests",
            ],
        )
        for service in ("caddy", "broker", "db"):
            self.assertNotIn("fcplcn-update", str(services[service]))

    def test_postgres_minor_updates_keep_pgdata_and_major_updates_are_blocked(self):
        args = self.update_fixture("cloud")
        self.runner.per_pull["postgres:18-alpine"] = "sha256:postgres-incompatible"
        for environment in (
            ["PG_MAJOR=19", "PGDATA=/var/lib/postgresql/18/docker"],
            ["PG_MAJOR=18", "PGDATA=/var/lib/postgresql/18/moved"],
        ):
            with self.subTest(environment=environment):
                self.runner.postgres_env["sha256:postgres-incompatible"] = environment
                with self.assertRaisesRegex(DeploymentError, "отдельный перенос базы"):
                    self.run_update(args)
        self.assertFalse(any("stop" in command for command, _ in self.runner.calls))

    def test_persistent_volume_mount_cannot_be_changed_by_update(self):
        args = self.update_fixture()
        self.runner.config["services"]["hub"]["volumes"] = [
            {"type": "volume", "source": "hub-data", "target": "/var/lib/fcplcn"},
        ]
        self.runner.proposed_config = dict(
            self.runner.config,
            services={
                **self.runner.config["services"],
                "hub": {
                    "image": "fcplcn-hub:test",
                    "volumes": [
                        {"type": "volume", "source": "hub-data", "target": "/new-data"},
                    ],
                },
            },
        )
        with self.assertRaisesRegex(DeploymentError, "подключения постоянных данных"):
            self.run_update(args)
        self.assertFalse(any("stop" in command for command, _ in self.runner.calls))

    def test_update_adds_recordings_storage_separately_from_backup_volumes(self):
        args = self.update_fixture()
        next_record = dict(self.record, revision="c" * 40, content="d" * 64)
        Stack(self.runner, self.state, self.metadata, next_record).source.mkdir(parents=True)
        self.runner.proposed_config = dict(
            self.runner.config,
            volumes={
                **self.runner.config["volumes"],
                "hub-recordings": {"name": "test_hub-recordings"},
            },
            services={
                **self.runner.config["services"],
                "hub": {
                    "image": "fcplcn-hub:test",
                    "volumes": [
                        {
                            "type": "volume",
                            "source": "hub-recordings",
                            "target": "/var/lib/fcplcn-recordings",
                        }
                    ],
                },
            },
        )
        self.run_update(args, next_record)
        self.assertEqual(
            read_json(self.state / "current/release.json")["content"], next_record["content"]
        )
        manifest = next((self.state / "backups").glob("*/manifest.json"))
        self.assertEqual(set(read_json(manifest)["volumes"]), {"test_hub-data", "test_broker-data"})

    def test_dry_run_never_executes_commands_or_creates_state(self):
        directory = self.root / "must-not-exist"
        with contextlib.redirect_stdout(io.StringIO()):
            result = cli.main(["hub", "install", "--dir", str(directory), "--dry-run"], self.runner)
        self.assertEqual(result, 0)
        self.assertFalse(directory.exists())
        self.assertEqual(self.runner.calls, [])

    def test_ports_and_project_arguments_are_validated(self):
        with self.assertRaises(DeploymentError):
            initial_metadata(self.args("hub", "install", "--http-port", "70000"), "linux/amd64")
        with self.assertRaises(DeploymentError):
            initial_metadata(self.args("hub", "install", "--project", "../outside"), "linux/amd64")

    def test_invalid_domain_is_rejected_before_state_is_created(self):
        for domain in ("localhost", "a..example.com", "a-.example.com", "https://example.com"):
            with self.assertRaises(DeploymentError):
                initial_metadata(self.args("cloud", "install", "--domain", domain), "linux/arm64")

    def test_new_hub_uses_standard_http_and_retains_existing_ports(self):
        metadata = initial_metadata(self.args("hub", "install"), "linux/arm64")
        stack = Stack(self.runner, self.state, metadata, self.record)
        self.assertEqual(stack.environment()["FCPLCN_HUB_PORT"], "80")
        self.assertEqual(stack.environment()["FCPLCN_MQTT_PORT"], "1883")
        update = self.args("hub", "update")
        self.assertEqual(selected_ports(update, {})["http"], 3000)
        self.assertEqual(selected_ports(update, {"http": 3100, "mqtt": 1890})["http"], 3100)

    def test_new_cloud_ports_and_existing_bindings(self):
        args = self.args("cloud", "install", "--domain", "cloud.example.com")
        metadata = initial_metadata(args, "linux/arm64")
        self.assertEqual(metadata["ports"], {"http": 80, "https": 443, "mqtt": 8883})
        environment = Stack(self.runner, self.state, metadata, self.record).environment()
        self.assertEqual(environment["FCPLCN_CLOUD_PUBLIC_ORIGIN"], "https://cloud.example.com")
        self.assertEqual(environment["FCPLCN_CLOUD_HTTP_PORT"], "80")
        self.assertEqual(environment["FCPLCN_CLOUD_HTTPS_PORT"], "443")
        update = self.args("cloud", "update")
        existing = {"http": 8080, "https": 8443, "mqtt": 18883}
        self.assertEqual(selected_ports(update, existing), existing)
        self.assertEqual(
            selected_ports(update, {"mqtt": 18883}), {"http": 80, "https": 443, "mqtt": 18883}
        )
        custom = self.args("cloud", "install", "--http-port", "8080", "--https-port", "8443")
        self.assertEqual(selected_ports(custom), {"http": 8080, "https": 8443, "mqtt": 8883})
        collision = self.args("cloud", "install", "--http-port", "443")
        with self.assertRaisesRegex(DeploymentError, "разные TCP-порты"):
            selected_ports(collision)

    def test_ip_install_canonicalizes_the_address_and_uses_the_ip_tls_policy(self):
        variants = (
            ("1.1.1.1", "1.1.1.1", "1.1.1.1"),
            ("[2606:4700:0000:0000:0000:0000:0000:1111]", "2606:4700::1111", "[2606:4700::1111]"),
        )
        for entered, endpoint, host in variants:
            with self.subTest(entered=entered):
                args = self.args("cloud", "install", "--ip", entered, "--https-port", "8443")
                metadata = initial_metadata(args, "linux/arm64")
                self.assertEqual(metadata["domain"], endpoint)
                with patch("lib.lifecycle.host_platform", return_value="linux/arm64"):
                    validate_identity(args, metadata)
                stack = Stack(self.runner, self.state, metadata, self.record)
                environment = stack.environment()
                self.assertEqual(environment["FCPLCN_DOMAIN"], endpoint)
                self.assertEqual(environment["FCPLCN_PUBLIC_HOST"], host)
                self.assertEqual(environment["FCPLCN_CADDY_TLS_POLICY"], "ip_tls")
                self.assertEqual(environment["FCPLCN_CLOUD_PUBLIC_ORIGIN"], f"https://{host}:8443")
                with patch("lib.docker.wait_for_cloud_https") as wait:
                    stack.start()
                self.assertIn("--wait", self.runner.calls[-1][0])
                wait.assert_called_once_with(f"https://{host}:8443", 8443)

    def test_cloud_dns_keeps_the_default_certificate_policy(self):
        args = self.args("cloud", "install", "--domain", "Cloud.Example.com")
        stack = Stack(self.runner, self.state, initial_metadata(args, "linux/arm64"), self.record)
        self.assertEqual(stack.environment()["FCPLCN_PUBLIC_HOST"], "cloud.example.com")
        self.assertEqual(stack.environment()["FCPLCN_CADDY_TLS_POLICY"], "dns_tls")
        with patch("lib.docker.wait_for_cloud_https") as wait:
            stack.start()
        wait.assert_not_called()
        with patch("lib.docker.wait_for_cloud_https") as wait:
            stack.start(verify_https=True)
        wait.assert_called_once_with("https://cloud.example.com", 443)

    def test_dns_https_readiness_uses_public_sni_and_published_port(self):
        with (
            patch("lib.cloud_endpoint.socket.create_connection") as connect,
            patch("lib.cloud_endpoint.ssl.create_default_context") as ssl_context,
            patch("lib.cloud_endpoint.http.client.HTTPResponse") as response,
        ):
            response.return_value.__enter__.return_value.status = 200
            wait_for_cloud_https("https://cloud.example.com:8443", 2443, timeout=0)
        connect.assert_called_once_with(("127.0.0.1", 2443), timeout=3)
        wrap = ssl_context.return_value.wrap_socket
        self.assertEqual(wrap.call_args.kwargs["server_hostname"], "cloud.example.com")
        request = wrap.return_value.__enter__.return_value.sendall.call_args.args[0]
        self.assertIn(b"Host: cloud.example.com:8443\r\n", request)

    def test_cloud_rejects_addresses_ineligible_for_public_ip_certificates(self):
        for address in (
            "127.0.0.1",
            "192.168.1.50",
            "100.64.0.1",
            "224.0.0.1",
            "203.0.113.50",
            "::1",
            "ff02::1",
            "[2606:4700::1111%eth0]",
            "::ffff:1.1.1.1",
            "[::1]:443",
        ):
            with self.subTest(address=address), self.assertRaises(DeploymentError):
                normalize_endpoint(address)

    def test_cloud_ip_readiness_checks_certificate_identity_even_on_loopback(self):
        with (
            patch("lib.cloud_endpoint.socket.create_connection") as connect,
            patch("lib.cloud_endpoint.ssl.create_default_context") as ssl_context,
        ):
            ssl_context.return_value.wrap_socket.side_effect = ssl.SSLCertVerificationError(
                "bad IP SAN"
            )
            with self.assertRaisesRegex(DeploymentError, "доверенного сертификата"):
                wait_for_cloud_https("https://1.1.1.1:8443", 8443, timeout=0)
        connect.assert_called_once_with(("127.0.0.1", 8443), timeout=3)
        self.assertEqual(
            ssl_context.return_value.wrap_socket.call_args.kwargs["server_hostname"], "1.1.1.1"
        )

    def test_partial_stop_failure_still_recovers_old_services(self):
        self.runner.fail = lambda arguments: "stop" in arguments
        with self.assertRaises(DeploymentError):
            make_backup(self.stack, restart=False)
        self.assertIn("up", self.runner.calls[-1][0])

    def test_source_build_uses_local_tag_even_with_github_remote(self):
        self.stack.record["repo"] = "https://github.com/owner/repository"
        self.stack.metadata["platform"] = "linux/arm64"
        with contextlib.redirect_stdout(io.StringIO()):
            selected = self.stack.prepare_image(source_build=True)
            self.stack.pin_release()
        self.assertTrue(selected.startswith("fcplcn-hub:local-"))
        override = read_json(self.stack.release / "installer.compose.json")
        self.assertEqual(override["services"]["hub"]["image"], "sha256:verified-image")

    def test_backup_contains_exact_application_image(self):
        with contextlib.redirect_stdout(io.StringIO()):
            backup = make_backup(self.stack)
        manifest = load_backup(backup, role="hub", project="test")[1]
        self.assertIn("application-image.tar", manifest["archives"])
        save = next(arguments for arguments, _ in self.runner.calls if "save" in arguments)
        self.assertEqual(
            set(save[save.index("save") + 1 :]),
            {self.record["imageId"], "sha256:previous-mosquitto"},
        )

    def test_restore_rejects_wrong_image_before_stopping(self):
        with contextlib.redirect_stdout(io.StringIO()):
            backup = make_backup(self.stack)
        original = self.runner.run

        ## @brief Return an unexpected Docker image ID during inspection.
        def wrong_image(arguments, **kwargs):
            if "image" in arguments and "inspect" in arguments:
                return subprocess.CompletedProcess(arguments, 0, b"sha256:wrong", b"")
            return original(arguments, **kwargs)

        self.runner.calls.clear()
        with patch.object(self.runner, "run", side_effect=wrong_image):
            with self.assertRaisesRegex(DeploymentError, "Тег Docker"):
                restore_backup(self.runner, self.state, self.metadata, backup, current=self.stack)
        self.assertFalse(any("stop" in arguments for arguments, _ in self.runner.calls))

    def test_restore_failed_start_stops_partially_started_services(self):
        with contextlib.redirect_stdout(io.StringIO()):
            backup = make_backup(self.stack)
        with (
            patch("lib.backups.make_backup", return_value=self.root / "safety"),
            patch.object(Stack, "start", side_effect=DeploymentError("unhealthy")),
            patch.object(Stack, "stop_project") as stop,
            contextlib.redirect_stdout(io.StringIO()),
        ):
            with self.assertRaises(DeploymentError):
                restore_backup(self.runner, self.state, self.metadata, backup, current=self.stack)
        stop.assert_called_once()
        self.assertEqual(pending_recovery(self.state)["phase"], "restored")
        atomic_json(self.stack.release / "release.json", self.record)
        atomic_json(self.state / "metadata.json", self.metadata)
        point_release(self.state, "current", self.stack.release)
        with (
            patch("lib.lifecycle.host_platform", return_value=self.metadata["platform"]),
            patch("lib.backups.make_backup") as backup_again,
            patch.object(Stack, "restore_archive") as restore_again,
            contextlib.redirect_stdout(io.StringIO()),
        ):
            operate(
                self.args("hub", "restore", "--backup", str(backup), "--yes"),
                self.runner,
                self.state,
                self.root,
            )
        backup_again.assert_not_called()
        restore_again.assert_not_called()
        self.assertIsNone(pending_recovery(self.state))

    def test_interrupted_legacy_restore_reuses_original_safety_copy(self):
        self.update_fixture()
        with contextlib.redirect_stdout(io.StringIO()):
            legacy = make_backup(self.stack)
        current_record = dict(self.record, revision="d" * 40, content="e" * 64)
        current = Stack(self.runner, self.state, self.metadata, current_record)
        self.enable_hub_database(current)
        current.prepare_hub_environment()
        atomic_json(current.release / "release.json", current_record)
        point_release(self.state, "current", current.release)
        self.runner.config = self.hub_database_compose()
        runtime = str(self.state / "runtime")
        args = self.args("hub", "restore", "--backup", str(legacy), "--yes")

        ## @brief Simulate an interrupted data transfer before the recovery retry.
        def partial_restore(_stack, mount, _archive):
            if mount == runtime:
                current.hub_database_env.unlink()
            else:
                raise DeploymentError("Имитированный сбой при восстановлении тома")

        with (
            patch("lib.lifecycle.host_platform", return_value=self.metadata["platform"]),
            patch("lib.backups.make_backup", wraps=make_backup) as backup,
            contextlib.redirect_stdout(io.StringIO()),
        ):
            with patch.object(Stack, "restore_archive", partial_restore):
                with self.assertRaisesRegex(DeploymentError, "сбой при восстановлении тома"):
                    operate(args, self.runner, self.state, self.root)
            checkpoint = pending_recovery(self.state)
            self.assertEqual(checkpoint["phase"], "restoring")
            self.assertFalse(current.hub_database_env.exists())
            self.assertEqual((self.state / "current").resolve(), current.release)
            safety = Path(checkpoint["safety"])
            self.assertIn(
                "test_hub-db-data", load_backup(safety, role="hub", project="test")[1]["volumes"]
            )
            with patch.object(Stack, "restore_archive") as retry:
                operate(args, self.runner, self.state, self.root)
            self.assertEqual(backup.call_count, 1)
            self.assertEqual(
                [call.args[0] for call in retry.call_args_list],
                [runtime, "test_broker-data", "test_hub-data"],
            )
        self.assertEqual((self.state / "current").resolve(), self.stack.release)
        self.assertTrue(safety.is_dir())
        self.assertIsNone(pending_recovery(self.state))

    def test_interrupted_restore_to_empty_host_recognizes_its_own_volumes(self):
        with contextlib.redirect_stdout(io.StringIO()):
            backup = make_backup(self.stack)
        # Backups made by early installers recorded only the application image.
        manifest = read_json(backup / "manifest.json")
        del manifest["release"]["serviceImages"]
        atomic_json(backup / "manifest.json", manifest)
        state = self.root / "fresh"
        state.mkdir()
        self.runner.config["volumes"] = {}
        args = self.args("hub", "restore", "--backup", str(backup), "--project", "test", "--yes")

        ## @brief Simulate an interrupted data transfer before the recovery retry.
        def partial_restore(_stack, mount, _archive):
            if mount == "test_broker-data":
                self.runner.config["volumes"]["broker-data"] = {"name": mount}
                raise DeploymentError("Имитированный сбой при восстановлении тома")

        with (
            patch("lib.lifecycle.host_platform", return_value=self.metadata["platform"]),
            patch("lib.backups.make_backup") as safety,
            contextlib.redirect_stdout(io.StringIO()),
        ):
            with patch.object(Stack, "restore_archive", partial_restore):
                with self.assertRaisesRegex(DeploymentError, "сбой при восстановлении тома"):
                    operate(args, self.runner, state, self.root)
            self.assertFalse((state / "current").exists())
            self.assertIsNone(pending_recovery(state)["safety"])
            # A fresh host cannot infer the custom project from an active release.
            with contextlib.redirect_stdout(io.StringIO()) as status:
                operate(self.args("hub", "status"), self.runner, state, self.root)
            command = status.getvalue().split("./deploy/manage.sh ", 1)[1]
            resume = self.args(*shlex.split(command), "--yes")
            self.assertEqual(resume.project, "test")
            with patch.object(Stack, "restore_archive") as retry:
                operate(resume, self.runner, resume.dir, self.root)
            self.assertEqual(retry.call_count, 3)
        safety.assert_not_called()
        self.assertIsNone(pending_recovery(state))
        self.assertEqual(read_json(state / "current/release.json"), self.record)

    def test_closed_output_after_backup_does_not_leave_hub_stopped(self):
        args = self.update_fixture()
        self.runner.per_pull["mosquitto:test"] = "sha256:new-mosquitto"
        with (
            patch("builtins.print", side_effect=BrokenPipeError()),
            contextlib.suppress(BrokenPipeError),
        ):
            self.run_update(args)
        self.assertTrue(any("up" in command for command, _ in self.runner.calls))
        self.assertIsNone(pending_recovery(self.state))

    def test_interrupted_compatible_update_resumes_without_replacing_live_data(self):
        args = self.update_fixture()
        args.http_port = 3210
        self.runner.per_pull["mosquitto:test"] = "sha256:new-mosquitto"
        with patch("lib.lifecycle.point_release", side_effect=OSError("ENOSPC")):
            with self.assertRaisesRegex(OSError, "ENOSPC"):
                self.run_update(args)
        self.assertIsNotNone(pending_recovery(self.state))
        with self.assertRaises(DeploymentError):
            self.run_update(args)
        self.resume_switch("sha256:new-mosquitto", 3210)

    def test_interrupted_rollback_keeps_target_after_previous_link_changed(self):
        args = self.update_fixture()
        self.runner.per_pull["mosquitto:test"] = "sha256:new-mosquitto"
        self.run_update(args)
        new_release = (self.state / "current").resolve()

        def interrupt(state, name, release):
            if name == "current":
                raise KeyboardInterrupt
            point_release(state, name, release)

        with (
            patch("lib.lifecycle.point_release", side_effect=interrupt),
            contextlib.redirect_stdout(io.StringIO()),
            self.assertRaises(KeyboardInterrupt),
        ):
            rollback(self.args("hub", "rollback", "--yes"), self.runner, self.state)
        self.assertIsNotNone(pending_recovery(self.state))
        self.resume_switch("sha256:previous-mosquitto", 3100)
        self.assertEqual((self.state / "previous").resolve(), new_release)

    def test_interrupted_cloud_switch_preserves_original_readiness_checks(self):
        self.update_fixture("cloud")
        for verify in (False, True):
            with (
                self.subTest(verify=verify),
                patch("lib.lifecycle.host_platform", return_value=self.metadata["platform"]),
                patch.object(Stack, "start", autospec=True) as start,
                contextlib.redirect_stdout(io.StringIO()),
            ):
                save_recovery(self.stack, "switch", self.state / "backup", verify_https=verify)
                operate(self.args("cloud", "install"), self.runner, self.state, self.root)
                self.assertEqual(start.call_args.kwargs.get("verify_https", False), verify)
                self.assertIsNone(pending_recovery(self.state))

    def test_failed_compatible_start_resumes_old_version_and_clears_checkpoint(self):
        args = self.update_fixture()
        self.runner.per_pull["mosquitto:test"] = "sha256:new-mosquitto"
        with (
            patch.object(
                Stack, "start", autospec=True, side_effect=[DeploymentError("down"), None]
            ) as start,
            self.assertRaisesRegex(DeploymentError, "down"),
        ):
            self.run_update(args)
        self.assertEqual(start.call_count, 2)
        self.assertEqual(start.call_args.args[0].release, self.stack.release)
        self.assertIsNone(pending_recovery(self.state))

    ## @brief Follow the operator command printed by status after an interrupted switch.
    def resume_switch(self, broker, port):
        with (
            patch("lib.lifecycle.host_platform", return_value=self.metadata["platform"]),
            contextlib.redirect_stdout(io.StringIO()) as status,
            patch.object(Stack, "restore_archive") as restore,
        ):
            operate(self.args("hub", "status"), self.runner, self.state, self.root)
            command = status.getvalue().split("./install.sh ", 1)[1]
            action, role, *options = shlex.split(command)
            self.assertEqual((action, role), ("install", "hub"))
            resume = self.args(role, action, *options)
            self.assertEqual((resume.project, resume.dir), ("test", self.state))
            with patch.object(Stack, "start", side_effect=DeploymentError("not ready")):
                with self.assertRaisesRegex(DeploymentError, "not ready"):
                    operate(resume, self.runner, self.state, self.root)
            self.assertIsNotNone(pending_recovery(self.state))
            operate(resume, self.runner, self.state, self.root)
        restore.assert_not_called()
        self.assertIsNone(pending_recovery(self.state))
        self.assertEqual(read_json(self.state / "metadata.json")["ports"]["http"], port)
        active = read_json(self.state / "current/release.json")
        self.assertEqual(active["serviceImages"]["broker"], broker)

    def test_update_checkpoint_failure_resumes_only_previously_running_services(self):
        args = self.update_fixture()
        candidate = dict(self.record, revision="c" * 40, content="d" * 64, schema="next")
        for running in (True, False):
            with (
                self.subTest(running=running),
                patch.object(Stack, "prepare_image"),
                patch.object(Stack, "pin_release"),
                patch.object(Stack, "running", return_value=running),
                patch.object(Stack, "start", autospec=True) as start,
                patch("lib.recovery.atomic_json", side_effect=OSError("ENOSPC")),
                self.assertRaisesRegex(OSError, "ENOSPC"),
            ):
                self.run_update(args, candidate)
            self.assertEqual(start.call_count, int(running))
            if running:
                self.assertEqual(start.call_args.args[0].release, self.stack.release)
            self.assertIsNone(pending_recovery(self.state))

    def test_cloud_checkpoint_sync_failure_after_rename_does_not_leave_a_false_migration(self):
        args = self.update_fixture("cloud")
        candidate = dict(self.record, revision="c" * 40, content="d" * 64, schema="next")
        with (
            patch.object(Stack, "prepare_image"),
            patch.object(Stack, "pin_release"),
            patch.object(Stack, "start", autospec=True) as start,
            patch("lib.recovery.sync_directory", side_effect=[OSError("sync failed"), None]),
            self.assertRaisesRegex(OSError, "sync failed"),
        ):
            self.run_update(args, candidate)
        start.assert_called_once()
        self.assertEqual(start.call_args.args[0].release, self.stack.release)
        self.assertIsNone(pending_recovery(self.state))

    def test_new_restore_checkpoint_failure_restarts_current_but_interrupted_restore_does_not(self):
        with contextlib.redirect_stdout(io.StringIO()):
            backup = make_backup(self.stack)
        for interrupted in (False, True):
            if interrupted:
                save_recovery(self.stack, "restoring", backup, source=backup, digest="previous")
            with (
                self.subTest(interrupted=interrupted),
                contextlib.redirect_stdout(io.StringIO()),
                patch.object(Stack, "start", autospec=True) as start,
                patch("lib.recovery.atomic_json", side_effect=OSError("ENOSPC")),
                patch.object(Stack, "restore_archive") as restore,
                self.assertRaisesRegex(OSError, "ENOSPC"),
            ):
                restore_backup(self.runner, self.state, self.metadata, backup, current=self.stack)
            restore.assert_not_called()
            if interrupted:
                start.assert_not_called()
                self.assertEqual(pending_recovery(self.state)["digest"], "previous")
            else:
                start.assert_called_once_with(self.stack)
                self.assertIsNone(pending_recovery(self.state))

    def test_cloud_changed_migration_never_automatically_reverts_database(self):
        metadata = dict(self.metadata, role="cloud", domain="cloud.example.com")
        atomic_json(self.state / "metadata.json", metadata)
        atomic_json(self.stack.release / "release.json", self.record)
        point_release(self.state, "current", self.stack.release)
        self.runner.config["services"] = {
            "cloud": {"image": "cloud:test"},
            "db": {"image": "postgres:18-alpine"},
        }
        next_record = dict(self.record, revision="c" * 40, content="d" * 64, schema="new-schema")
        args = self.args("cloud", "update", "--repo", "https://github.com/test/repository")
        safety = self.root / "copy"
        transcript = io.StringIO()

        ## @brief Inspect the saved recovery phase before simulating a startup failure.
        def fail_start():
            checkpoint = pending_recovery(self.state)
            self.assertEqual(checkpoint["phase"], "update")
            self.assertEqual(checkpoint["safety"], str(safety))
            raise DeploymentError("unhealthy")

        with (
            patch("lib.lifecycle.host_platform", return_value="linux/arm64"),
            patch("lib.lifecycle.prepare_source", return_value=next_record),
            patch("lib.lifecycle.make_backup", return_value=safety),
            patch.object(Stack, "prepare_image"),
            patch.object(Stack, "pin_release"),
            patch.object(Stack, "stop"),
            patch.object(Stack, "start", side_effect=fail_start) as start,
            contextlib.redirect_stdout(transcript),
            contextlib.redirect_stderr(transcript),
        ):
            with self.assertRaises(DeploymentError):
                deploy(args, self.runner, self.state, self.root)
        failure = "[!] [============......] 4/6  Сбой на этапе «Запуск контейнеров и проверка готовности»."
        self.assertLess(
            transcript.getvalue().index(failure), transcript.getvalue().index("Для восстановления")
        )
        self.assertNotIn("6/6", transcript.getvalue())
        self.assertEqual(start.call_count, 1)
        self.assertEqual((self.state / "current").resolve(), self.stack.release.resolve())
        self.runner.calls.clear()
        for action in ("install", "update", "remove", "rollback", "backup", "certificates"):
            with self.subTest(action=action):
                with self.assertRaisesRegex(DeploymentError, "ожидает восстановления.*restore"):
                    operate(self.args("cloud", action), self.runner, self.state, self.root)
        self.assertEqual(self.runner.calls, [])
        self.assertEqual(pending_recovery(self.state)["safety"], str(safety))

    def test_interrupted_publication_protects_new_writes_before_restoring_old_release(self):
        args = self.update_fixture()
        args.http_port = 3200
        record = dict(self.record, revision="d" * 40, content="e" * 64, schema="next")
        self.enable_hub_database(Stack(self.runner, self.state, self.metadata, record))
        self.runner.proposed_config = self.hub_database_compose()
        with (
            patch("lib.lifecycle.publish", side_effect=OSError("ENOSPC")) as publish,
            contextlib.redirect_stderr(io.StringIO()),
            self.assertRaisesRegex(OSError, "ENOSPC"),
        ):
            self.run_update(args, record)
        candidate = publish.call_args.args[0]
        self.assertEqual((self.state / "current").resolve(), self.stack.release)
        checkpoint = pending_recovery(self.state)
        original = Path(checkpoint["safety"])
        self.runner.config = self.runner.proposed_config
        restore = self.args("hub", "restore", "--yes", "--backup", str(original))

        # A failed second snapshot must leave all live volumes and the retry marker intact.
        with (
            patch("lib.lifecycle.host_platform", return_value=self.metadata["platform"]),
            patch.object(Stack, "restore_archive") as replace,
            contextlib.redirect_stdout(io.StringIO()),
        ):
            with patch.object(Stack, "archive", side_effect=OSError("ENOSPC")):
                with self.assertRaisesRegex(OSError, "ENOSPC"):
                    operate(restore, self.runner, self.state, self.root)
            replace.assert_not_called()
            self.assertEqual(pending_recovery(self.state), checkpoint)

            ## @brief Model a confirmed database write after the candidate became available.
            def archive(stack, mount, path):
                with tarfile.open(path, "w:gz") as bundle:
                    changed = mount == stack.hub_database_volume
                    data = b"confirmed after migration" if changed else b""
                    entry = tarfile.TarInfo("state")
                    entry.size = len(data)
                    bundle.addfile(entry, io.BytesIO(data))

            with patch.object(Stack, "archive", archive):
                replace.side_effect = DeploymentError("interrupted restore")
                with self.assertRaisesRegex(DeploymentError, "interrupted restore"):
                    operate(restore, self.runner, self.state, self.root)
            safety = Path(pending_recovery(self.state)["safety"])
            self.assertNotEqual(safety, original)
            _, manifest = load_backup(safety, role="hub", project="test")
            self.assertEqual(manifest["release"], candidate.record)
            self.assertEqual(manifest["metadata"]["ports"]["http"], 3200)
            self.assertFalse(manifest.get("automatic"))
            with tarfile.open(safety / manifest["volumes"]["test_hub-db-data"]) as bundle:
                self.assertEqual(bundle.extractfile("state").read(), b"confirmed after migration")
            replace.side_effect = None
            with patch("lib.backups.make_backup") as repeated:
                operate(restore, self.runner, self.state, self.root)
            repeated.assert_not_called()
            self.assertIsNone(pending_recovery(self.state))
            self.assertTrue(original.is_dir())
            self.assertTrue(safety.is_dir())

    ## @brief Verify a stopped project's last acknowledged write survives a second restore.
    def assert_cloud_writes_preserved(self, backup, expected, *, current):
        checkpoint = pending_recovery(self.state)
        original = checkpoint["safety"]

        def archive(stack, mount, path):
            with tarfile.open(path, "w:gz") as bundle:
                data = b"confirmed after start" if mount == "test_database" else b""
                entry = tarfile.TarInfo("state")
                entry.size = len(data)
                bundle.addfile(entry, io.BytesIO(data))

        def restore():
            return restore_backup(self.runner, self.state, self.metadata, backup, current=current)

        for legacy in (False, True):
            marker = dict(checkpoint)
            if legacy:
                del marker["candidate"]
                marker.pop("addressFilesPending", None)
                atomic_json(self.state / ".deployment-recovery.json", marker)
            normalize = marker["phase"] == "change-address" and "addressFilesPending" not in marker
            with (
                self.subTest(legacy=legacy),
                contextlib.redirect_stdout(io.StringIO()),
                patch.object(Stack, "restore_archive") as replace,
                patch.object(Stack, "stop_project") as stop,
            ):
                with patch.object(Stack, "archive", side_effect=OSError("ENOSPC")):
                    with self.assertRaisesRegex(OSError, "ENOSPC"):
                        restore()
                stop.assert_called_once()
                if normalize:
                    self.assertEqual(
                        [call.kwargs.get("members") for call in replace.call_args_list],
                        [
                            ["./deployment.json"],
                            ["./tls/server.key", "./tls/server.crt"],
                            ["./cloud/.env"],
                        ],
                    )
                else:
                    replace.assert_not_called()
                self.assertEqual(pending_recovery(self.state), marker)

                replace.reset_mock()
                with patch.object(Stack, "archive", archive):
                    restore()
                self.assertTrue(replace.called)
                self.assertTrue(
                    any(not call.kwargs.get("members") for call in replace.call_args_list)
                )
                safety = Path(pending_recovery(self.state)["safety"])
                self.assertNotEqual(str(safety), original)
                _, manifest = load_backup(safety, role="cloud", project="test")
                self.assertEqual(
                    manifest["metadata"], self.metadata if normalize else expected.metadata
                )
                pins = {
                    "broker": "sha256:previous-mosquitto",
                    "db": "sha256:verified-image",
                    "caddy": "sha256:verified-image",
                }
                self.assertEqual(manifest["release"], {**expected.record, "serviceImages": pins})
                self.assertFalse(manifest.get("automatic"))
                with tarfile.open(safety / manifest["volumes"]["test_database"]) as bundle:
                    self.assertEqual(bundle.extractfile("state").read(), b"confirmed after start")

    def test_switching_restore_source_preserves_unpublished_writes_on_a_fresh_host(self):
        self.address_fixture()
        candidate = Stack(
            self.runner,
            self.state,
            dict(self.metadata, domain="restored.example.com"),
            dict(self.record, revision="d" * 40),
        )
        candidate.source.mkdir(parents=True)
        with contextlib.redirect_stdout(io.StringIO()):
            selected = make_backup(candidate)
            other = make_backup(self.stack)
            self.state = self.root / "fresh"
            self.state.mkdir()
            self.runner.config["volumes"] = {}
            restore_backup(self.runner, self.state, self.metadata, selected)
            self.runner.config["volumes"] = {
                name: {"name": name} for name in candidate.expected_volumes()
            }
            with (
                patch("lib.backups.make_backup") as extra,
                patch.object(Stack, "restore_archive") as replace,
            ):
                restore_backup(self.runner, self.state, self.metadata, selected)
            extra.assert_not_called()
            replace.assert_not_called()
        self.assert_cloud_writes_preserved(other, candidate, current=None)

    def test_interrupted_address_change_preserves_writes_at_the_new_address(self):
        args = self.address_fixture()
        with (
            patch("lib.docker.wait_for_cloud_https", side_effect=DeploymentError("TLS")),
            patch.object(Stack, "stop_project", side_effect=DeploymentError("stop failed")),
            self.assertRaisesRegex(DeploymentError, "stop failed"),
        ):
            self.run_address_change(args)
        checkpoint = pending_recovery(self.state)
        self.assertEqual(checkpoint["phase"], "change-address")
        candidate = Stack(
            self.runner, self.state, dict(self.metadata, domain=args.domain), self.record
        )
        env = self.state / "runtime/cloud/.env"
        env.parent.mkdir(parents=True, exist_ok=True)
        env.write_text(f"FCPLCN_DOMAIN={args.domain}\n")
        self.assert_cloud_writes_preserved(Path(checkpoint["safety"]), candidate, current=self.stack)

    def test_interrupted_address_rollback_protects_writes_at_the_original_address(self):
        args = self.address_fixture()
        with (
            patch("lib.docker.wait_for_cloud_https", side_effect=DeploymentError("TLS")),
            patch("lib.lifecycle.finish_recovery", side_effect=OSError("interrupted")),
            self.assertRaisesRegex(OSError, "interrupted"),
        ):
            self.run_address_change(args)
        checkpoint = pending_recovery(self.state)
        self.assert_cloud_writes_preserved(Path(checkpoint["safety"]), self.stack, current=self.stack)

    def test_completed_legacy_address_rollback_with_a_stale_candidate(self):
        args = self.address_fixture()
        env = self.state / "runtime/cloud/.env"
        env.parent.mkdir()
        env.write_text(f"FCPLCN_DOMAIN={self.metadata['domain']}\n")
        with contextlib.redirect_stdout(io.StringIO()):
            backup = make_backup(self.stack)
        candidate = Stack(
            self.runner, self.state, dict(self.metadata, domain=args.domain), self.record
        )
        checkpoint = save_recovery(candidate, "change-address", backup)
        del checkpoint["addressFilesPending"]
        atomic_json(self.state / ".deployment-recovery.json", checkpoint)
        self.assert_cloud_writes_preserved(backup, self.stack, current=self.stack)

    def test_interrupted_address_rollback_saves_consistent_files_and_latest_writes(self):
        args = self.address_fixture()
        original = self.metadata["domain"]
        runtime = str(self.state / "runtime")
        env = self.state / "runtime/cloud/.env"
        env.parent.mkdir()
        mounts = ("test_private", "test_broker", runtime)

        for interrupted_at, legacy in itertools.product(mounts, (False, True)):
            with self.subTest(interrupted_at=interrupted_at, legacy=legacy):
                (self.state / ".deployment-recovery.json").unlink(missing_ok=True)
                files = dict.fromkeys(mounts, original)
                env.write_text(f"FCPLCN_DOMAIN={original}\n")

                def archive(stack, mount, path):
                    with tarfile.open(path, "w:gz") as bundle:
                        data = files.get(mount, "").encode()
                        entry = tarfile.TarInfo("state")
                        entry.size = len(data)
                        bundle.addfile(entry, io.BytesIO(data))

                def failed_https(*_):
                    files.update(dict.fromkeys(mounts, args.domain))
                    env.write_text(f"FCPLCN_DOMAIN={args.domain}\n")
                    files["test_database"] = "confirmed at the new address"
                    raise DeploymentError("TLS")

                def restore(stack, mount, path, *, members=None):
                    if not members:
                        return
                    with tarfile.open(path) as bundle:
                        files[mount] = bundle.extractfile("state").read().decode()
                    if mount == runtime:
                        env.write_text(f"FCPLCN_DOMAIN={files[mount]}\n")
                    if mount == interrupted_at and not resumed:
                        raise KeyboardInterrupt

                resumed = False
                with (
                    patch.object(Stack, "archive", archive),
                    patch.object(Stack, "restore_archive", restore),
                    patch("lib.docker.wait_for_cloud_https", side_effect=failed_https),
                    contextlib.redirect_stdout(io.StringIO()),
                ):
                    with self.assertRaises(KeyboardInterrupt):
                        self.run_address_change(args)
                    resumed = True
                    checkpoint = pending_recovery(self.state)
                    if legacy:
                        # The released installer kept the original marker through rollback.
                        del checkpoint["candidate"]
                        del checkpoint["addressFilesPending"]
                        atomic_json(self.state / ".deployment-recovery.json", checkpoint)
                    backup = Path(checkpoint["safety"])
                    restore_backup(
                        self.runner, self.state, self.metadata, backup, current=self.stack
                    )
                    safety = Path(pending_recovery(self.state)["safety"])
                    _, manifest = load_backup(safety, role="cloud", project="test")
                    self.assertEqual(manifest["metadata"], self.metadata)
                    for mount in (*mounts, "test_database"):
                        name = "runtime.tar.gz" if mount == runtime else manifest["volumes"][mount]
                        with tarfile.open(safety / name) as bundle:
                            data = bundle.extractfile("state").read().decode()
                        expected = original if mount in mounts else "confirmed at the new address"
                        self.assertEqual(data, expected)

    def test_restore_before_first_database_volume_exists_and_with_legacy_checkpoint(self):
        self.update_fixture()
        with contextlib.redirect_stdout(io.StringIO()):
            backup = make_backup(self.stack)
        record = dict(self.record, revision="d" * 40)
        candidate = Stack(self.runner, self.state, self.metadata, record)
        self.enable_hub_database(candidate)
        for legacy in (False, True):
            checkpoint = save_recovery(candidate, "update", backup)
            if legacy:
                del checkpoint["candidate"]
                atomic_json(self.state / ".deployment-recovery.json", checkpoint)
            with (
                self.subTest(legacy=legacy),
                contextlib.redirect_stdout(io.StringIO()),
                patch("lib.backups.make_backup") as extra,
                patch.object(Stack, "restore_archive") as replace,
            ):
                if not legacy:
                    self.runner.fail = lambda command: command[-3:] == ["volume", "ls", "--quiet"]
                    with self.assertRaises(DeploymentError):
                        restore_backup(
                            self.runner, self.state, self.metadata, backup, current=self.stack
                        )
                    replace.assert_not_called()
                    self.assertEqual(pending_recovery(self.state), checkpoint)
                    self.runner.fail = None
                restore_backup(self.runner, self.state, self.metadata, backup, current=self.stack)
                extra.assert_not_called()
                self.assertEqual(replace.call_count, 3)
                self.assertEqual(pending_recovery(self.state)["safety"], str(backup))

    def test_legacy_update_preserves_writes_before_unpublished_release_is_replaced(self):
        self.update_fixture()
        self.enable_hub_database(self.stack)
        self.runner.config = self.hub_database_compose()
        record = dict(
            self.record,
            revision="git-" + "d" * 40,
            imageId="sha256:" + "1" * 64,
            serviceImages={"db": "sha256:" + "2" * 64, "broker": "sha256:" + "3" * 64},
        )
        candidate = Stack(self.runner, self.state, self.metadata, record)
        self.enable_hub_database(candidate)
        candidate.pin_release()
        self.assertFalse((candidate.release / "release.json").exists())

        def restore():
            return restore_backup(self.runner, self.state, self.metadata, backup, current=self.stack)

        with (
            contextlib.redirect_stdout(io.StringIO()),
            patch.object(Stack, "restore_archive") as replace,
        ):
            backup = make_backup(self.stack)
            checkpoint = save_recovery(candidate, "update", backup)
            del checkpoint["candidate"]
            atomic_json(self.state / ".deployment-recovery.json", checkpoint)
            override = candidate.release / "installer.compose.json"
            incomplete = read_json(override)
            del incomplete["services"]["broker"]["image"]
            atomic_json(override, incomplete)
            with self.assertRaisesRegex(DeploymentError, "Образы не совпадают"):
                restore()
            replace.assert_not_called()
            self.assertEqual(pending_recovery(self.state), checkpoint)
            candidate.write_override()
            with patch.object(Stack, "archive", side_effect=OSError("ENOSPC")):
                with self.assertRaisesRegex(OSError, "ENOSPC"):
                    restore()
            replace.assert_not_called()
            self.assertEqual(pending_recovery(self.state), checkpoint)
            restore()
            self.assertTrue(replace.called)
        safety = Path(pending_recovery(self.state)["safety"])
        self.assertNotEqual(safety, backup)
        _, manifest = load_backup(safety, role="hub", project="test")
        self.assertFalse(manifest.get("automatic"))
        self.assertEqual(set(manifest["volumes"]), candidate.expected_volumes())
        self.assertEqual(manifest["release"]["revision"], record["revision"])
        self.assertEqual(manifest["release"]["imageId"], record["imageId"])
        self.assertEqual(manifest["release"]["serviceImages"], record["serviceImages"])
        self.assertEqual(manifest["release"]["schema"], schema_digest(candidate.source, "hub"))
        with contextlib.redirect_stdout(io.StringIO()):
            recovered = restore_backup(
                self.runner, self.state, self.metadata, safety, current=self.stack
            )
        self.assertEqual(recovered.image_ids(), candidate.image_ids())
        self.assertTrue(recovered.uses_hub_database)

    def test_existing_database_is_saved_even_if_unpublished_candidate_has_stopped(self):
        self.update_fixture()
        self.enable_hub_database(self.stack)
        self.runner.config = self.hub_database_compose()
        record = dict(self.record, revision="d" * 40, schema="next")
        candidate = Stack(self.runner, self.state, self.metadata, record)
        self.enable_hub_database(candidate)
        with (
            patch.object(Stack, "running", return_value=False),
            contextlib.redirect_stdout(io.StringIO()),
        ):
            original = make_backup(self.stack)
            save_recovery(candidate, "update", original)
            restore_backup(self.runner, self.state, self.metadata, original, current=self.stack)
        safety = Path(pending_recovery(self.state)["safety"])
        self.assertNotEqual(safety, original)
        _, manifest = load_backup(safety, role="hub", project="test")
        pins = {"broker": "sha256:previous-mosquitto", "db": "sha256:verified-image"}
        self.assertEqual(manifest["release"], {**candidate.record, "serviceImages": pins})
        self.assertIn(candidate.hub_database_volume, manifest["volumes"])

    def test_published_upgrade_ignores_checkpoint_left_before_cleanup(self):
        self.update_fixture()
        record = dict(self.record, revision="c" * 40, schema="new-schema")
        target = Stack(self.runner, self.state, self.metadata, record)
        save_recovery(target, "update", self.root / "copy")
        self.assertIsNotNone(pending_recovery(self.state))
        atomic_json(target.release / "release.json", record)
        point_release(self.state, "current", target.release)
        self.assertIsNone(pending_recovery(self.state))
        with (
            patch("lib.lifecycle.host_platform", return_value=self.metadata["platform"]),
            patch.object(Stack, "start", autospec=True) as start,
            contextlib.redirect_stdout(io.StringIO()),
        ):
            deploy(self.args("hub", "install"), self.runner, self.state, self.root)
        self.assertEqual(start.call_args.args[0].record, record)

    def test_first_install_rejects_foreign_volumes_before_build(self):
        args = self.args("hub", "install", "--project", "test")
        with patch("lib.lifecycle.host_platform", return_value="linux/arm64"):
            with self.assertRaisesRegex(DeploymentError, "неуправляемой"):
                deploy(args, self.runner, self.state, self.root)
        self.assertFalse(any("build" in arguments for arguments, _ in self.runner.calls))

    def test_first_install_requires_a_successful_inventory_without_marker(self):
        args = self.args(
            "hub", "install", "--project", "fresh", "--repo", "https://github.com/test/repo"
        )
        self.runner.fail = lambda command: command[-3:] == ["volume", "ls", "--quiet"]
        with (
            patch("lib.lifecycle.host_platform", return_value="linux/arm64"),
            patch("lib.lifecycle.prepare_source", side_effect=AssertionError("unexpected build")),
            self.assertRaisesRegex(DeploymentError, "Имитированная ошибка команды"),
        ):
            deploy(args, self.runner, self.state, self.root)

    def test_new_install_publishes_only_a_healthy_pinned_release(self):
        source = self.source_fixture()
        args = self.args("hub", "install", "--project", "fresh", "--source-build")
        with (
            patch("lib.lifecycle.host_platform", return_value="linux/arm64"),
            contextlib.redirect_stdout(io.StringIO()) as output,
        ):
            deploy(args, self.runner, self.state, source)
        self.assertIn(
            "[+] [==================] 6/6  Сохранение активного релиза", output.getvalue()
        )
        record = read_json(self.state / "current/release.json")
        self.assertIn("-img-", record["revision"])
        override = read_json(self.state / "current/installer.compose.json")
        self.assertEqual(override["services"]["hub"]["image"], record["imageId"])
        self.assertIn("up", self.runner.calls[-1][0])

    def test_existing_project_and_domain_cannot_silently_change(self):
        with patch("lib.lifecycle.host_platform", return_value="linux/arm64"):
            with self.assertRaises(DeploymentError):
                validate_identity(
                    self.args("hub", "update", "--project", "different"), self.metadata
                )
            metadata = dict(self.metadata, role="cloud", domain="cloud.example.com")
            for action in ("install", "update", "certificates"):
                with (
                    self.subTest(action=action),
                    self.assertRaisesRegex(DeploymentError, "Адрес существующего"),
                ):
                    validate_identity(
                        self.args("cloud", action, "--domain", "new.example.com"), metadata
                    )

    def test_low_memory_default_local_build_requires_explicit_choice(self):
        record = dict(self.record)
        record.pop("commit", None)
        stack = Stack(self.runner, self.state, self.metadata, record)
        with patch.dict(os.environ, {"FCPLCN_LOW_MEMORY": "1"}):
            with self.assertRaisesRegex(DeploymentError, "--source-build"):
                stack.prepare_image()
        self.assertEqual(self.runner.calls, [])

    def test_low_memory_explicit_source_build_is_allowed(self):
        with (
            patch.dict(os.environ, {"FCPLCN_LOW_MEMORY": "1"}),
            contextlib.redirect_stdout(io.StringIO()),
        ):
            self.stack.prepare_image(source_build=True)
        self.assertTrue(any("build" in arguments for arguments, _ in self.runner.calls))

    def test_certificate_renewal_backs_up_before_initializing_and_starting(self):
        events = []
        with (
            patch(
                "lib.lifecycle.make_backup",
                side_effect=lambda *args, **kwargs: events.append("backup") or self.root,
            ),
            patch.object(Stack, "initialize", side_effect=lambda: events.append("initialize")),
            patch.object(Stack, "start", side_effect=lambda: events.append("start")),
            contextlib.redirect_stdout(io.StringIO()),
        ):
            renew_certificates(self.stack)
        self.assertEqual(events, ["backup", "initialize", "start"])

    ## @brief Prepare a running cloud with custom ports for an address change.
    def address_fixture(self, endpoint="new.example.com", *, ipv6=False):
        self.update_fixture("cloud")
        self.metadata["ports"]["https"] = 8443
        atomic_json(self.state / "metadata.json", self.metadata)
        host = f"[{endpoint}]" if ipv6 else endpoint
        self.runner.config["volumes"] = {
            name: {"name": name} for name in self.stack.expected_volumes()
        }
        services = self.runner.config["services"]
        services["cloud"]["environment"] = {
            "FCPLCN_CLOUD_PUBLIC_ORIGIN": f"https://{host}:8443",
            "FCPLCN_CLOUD_PUBLIC_MQTT_URL": f"mqtts://{host}:1890",
        }
        services["caddy"]["environment"] = {
            "FCPLCN_DOMAIN": endpoint,
            "FCPLCN_CADDY_TLS_POLICY": "ip_tls" if ipv6 else "dns_tls",
        }
        return self.args(
            "cloud", "change-address", "--ip" if ipv6 else "--domain", endpoint, "--yes"
        )

    ## @brief Isolate DNS, host and certificate checks while switching the cloud address.
    def run_address_change(self, args):
        with (
            patch("lib.lifecycle.host_platform", return_value=self.metadata["platform"]),
            patch(
                "lib.cloud_endpoint.socket.getaddrinfo",
                return_value=[(socket.AF_INET, 1, 6, "", ("1.1.1.1", 0))],
            ),
            contextlib.redirect_stdout(io.StringIO()),
            contextlib.redirect_stderr(io.StringIO()),
        ):
            operate(args, self.runner, self.state, self.root)

    def test_address_change_uses_new_installer_but_keeps_release_and_ports(self):
        args = self.address_fixture("2606:4700:4700::1111", ipv6=True)
        with patch("lib.docker.wait_for_cloud_https") as https:
            self.run_address_change(args)
        https.assert_called_once_with("https://[2606:4700:4700::1111]:8443", 8443)
        self.assertEqual(
            read_json(self.state / "metadata.json"), dict(self.metadata, domain=args.domain)
        )
        self.assertEqual(read_json(self.state / "current/release.json"), self.record)
        self.assertIsNone(pending_recovery(self.state))
        manifest = read_json(next((self.state / "backups").glob("*/manifest.json")))
        self.assertEqual(manifest["metadata"], self.metadata)
        setup = next(
            i for i, (cmd, _) in enumerate(self.runner.calls) if "--previous-address" in cmd
        )
        self.assertTrue(any("stop" in cmd for cmd, _ in self.runner.calls[:setup]))
        command, options = self.runner.calls[setup]
        self.assertEqual(
            command,
            [
                "sh",
                str(self.root / "cloud/deploy/setup.sh"),
                args.domain,
                "--previous-address",
                "cloud.example.com",
            ],
        )
        self.assertEqual(options["env"]["FCPLCN_DOMAIN"], args.domain)
        self.assertFalse(any("pull" in cmd or "down" in cmd for cmd, _ in self.runner.calls))

    def test_address_change_dns_failure_cancel_and_noop_leave_services_running(self):
        args = self.address_fixture()
        with (
            patch("lib.lifecycle.host_platform", return_value=self.metadata["platform"]),
            patch("lib.cloud_endpoint.socket.getaddrinfo", side_effect=socket.gaierror()),
            contextlib.redirect_stdout(io.StringIO()),
            contextlib.redirect_stderr(io.StringIO()),
        ):
            with self.assertRaisesRegex(DeploymentError, "DNS"):
                operate(args, self.runner, self.state, self.root)
        args.domain = "CLOUD.EXAMPLE.COM"
        self.run_address_change(args)
        args.domain = None
        with self.assertRaisesRegex(DeploymentError, "--domain"):
            self.run_address_change(args)
        self.assertEqual(self.runner.calls, [])
        args.yes = False
        with (
            patch("lib.lifecycle.sys.stdin.isatty", return_value=True),
            patch("builtins.input", side_effect=["1", "new.example.com", "нет"]),
        ):
            with self.assertRaisesRegex(DeploymentError, "отменена"):
                self.run_address_change(args)
        self.assertFalse(any("stop" in cmd for cmd, _ in self.runner.calls))
        self.assertFalse((self.state / "backups").exists())

    def test_address_change_https_failure_restores_only_address_files(self):
        args = self.address_fixture()
        with patch("lib.docker.wait_for_cloud_https", side_effect=DeploymentError("TLS")) as https:
            with self.assertRaisesRegex(DeploymentError, "TLS"):
                self.run_address_change(args)
        https.assert_called_once_with("https://new.example.com:8443", 8443)
        self.assertEqual(read_json(self.state / "metadata.json"), self.metadata)
        self.assertIsNone(pending_recovery(self.state))
        started = [kw["env"]["FCPLCN_DOMAIN"] for cmd, kw in self.runner.calls if "up" in cmd]
        self.assertEqual(started, [args.domain, self.metadata["domain"]])
        restored = [cmd for cmd, _ in self.runner.calls if "--interactive" in cmd]
        self.assertEqual(
            [cmd[cmd.index("-v") + 1] for cmd in restored],
            ["test_private:/data", "test_broker:/data", str(self.state / "runtime") + ":/data"],
        )
        self.assertEqual(
            [name for cmd in restored for name in cmd if name.startswith("./")],
            ["./deployment.json", "./tls/server.key", "./tls/server.crt", "./cloud/.env"],
        )
        self.assertFalse(any("rm -rf" in arg for cmd in restored for arg in cmd))

    def test_address_change_refuses_missing_database_before_downtime(self):
        args = self.address_fixture()
        self.runner.fail = lambda command: "inspect" in command and "test_database" in command
        with self.assertRaises(DeploymentError):
            self.run_address_change(args)
        self.assertFalse(
            any("stop" in cmd or "--previous-address" in cmd for cmd, _ in self.runner.calls)
        )
        self.assertEqual(read_json(self.state / "metadata.json"), self.metadata)

    def test_failed_address_rollback_keeps_safety_copy_despite_unchanged_revision(self):
        args = self.address_fixture()
        self.runner.fail = lambda command: (
            "--previous-address" in command or "--interactive" in command
        )
        with self.assertRaises(DeploymentError):
            self.run_address_change(args)
        entry = pending_recovery(self.state)
        self.assertEqual(entry["phase"], "change-address")
        self.assertTrue((Path(entry["safety"]) / "manifest.json").is_file())
        with self.assertRaisesRegex(DeploymentError, "restore"):
            self.run_address_change(args)
        backup = Path(entry["safety"])
        with patch("lib.backups.make_backup") as snapshot, self.assertRaises(DeploymentError):
            restore_backup(self.runner, self.state, self.metadata, backup, current=self.stack)
        snapshot.assert_not_called()
        self.assertEqual(pending_recovery(self.state), entry)
        self.runner.fail = None
        with (
            patch.object(Stack, "restore_archive") as replace,
            patch.object(Stack, "archive", side_effect=OSError("ENOSPC")),
            self.assertRaisesRegex(OSError, "ENOSPC"),
        ):
            restore_backup(self.runner, self.state, self.metadata, backup, current=self.stack)
        self.assertEqual(
            [call.kwargs.get("members") for call in replace.call_args_list],
            [["./deployment.json"], ["./tls/server.key", "./tls/server.crt"], ["./cloud/.env"]],
        )
        self.assertEqual(pending_recovery(self.state), entry)

    def test_certificate_setup_failure_restarts_old_cloud(self):
        with (
            patch("lib.lifecycle.make_backup", return_value=self.root),
            patch.object(Stack, "initialize", side_effect=DeploymentError("setup failed")),
            patch.object(Stack, "start") as start,
        ):
            with self.assertRaisesRegex(DeploymentError, "setup failed"):
                renew_certificates(self.stack)
        start.assert_called_once()

    def test_certificate_backup_failure_does_not_change_certificates(self):
        with (
            patch("lib.lifecycle.make_backup", side_effect=DeploymentError("backup failed")),
            patch.object(Stack, "initialize") as initialize,
        ):
            with self.assertRaises(DeploymentError):
                renew_certificates(self.stack)
        initialize.assert_not_called()

    def test_certificates_action_rejects_hub_before_reading_installation(self):
        with self.assertRaisesRegex(DeploymentError, "только для облака"):
            operate(self.args("hub", "certificates"), self.runner, self.state, self.root)
        self.assertEqual(self.runner.calls, [])


if __name__ == "__main__":
    unittest.main()
