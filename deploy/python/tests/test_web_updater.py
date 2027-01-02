## @file test_web_updater.py
"""Exercise web-initiated deployments without starting the system service."""

import io
import json
import os
from pathlib import Path
import sys
import tempfile
import time
import unittest
from unittest.mock import Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import hub_updater
import web_updater
from hub_updater import HubUpdater
from web_updater import ServiceRunner, WebUpdater
from lib.common import DeploymentError, atomic_json, deployment_lock, docker_prefix
from lib.docker import installed_stack


## @brief Exercise request lifetimes, offer validation and interrupted update reporting.
class WebUpdaterTests(unittest.TestCase):
    ## @brief Build a temporary installation with a known installed and offered revision.
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.state = Path(temporary.name)
        self.current = "a" * 40
        self.version = "b" * 40
        self.record = dict(
            commit=self.current,
            revision="git-" + self.current,
            hubVersion="0.1.52",
            repo="git@github.com:Owner/fcplcn-soft.git",
            image="example",
            imageId="sha256:test",
        )
        self.metadata = dict(role="hub", project="test", platform="linux/arm64")
        atomic_json(self.state / "metadata.json", self.metadata)
        atomic_json(self.state / "current/release.json", self.record)
        self.runner = Mock()
        self.worker = HubUpdater(self.state, self.runner)
        self.box = self.worker.box
        candidate = patch("web_updater.find_candidate", return_value=(self.version, "0.1.53"))
        self.find = candidate.start()
        self.addCleanup(candidate.stop)
        deploy = patch("web_updater.deploy")
        self.deploy = deploy.start()
        self.addCleanup(deploy.stop)

    ## @brief Switch the fixture to cloud metadata and version fields.
    def cloud(self):
        self.metadata.update(role="cloud", domain="cloud.example.test")
        self.record.update(cloudVersion="0.2.34")
        atomic_json(self.state / "metadata.json", self.metadata)
        atomic_json(self.state / "current/release.json", self.record)
        self.find.return_value = (self.version, "0.2.35")
        return WebUpdater(self.state, self.runner)

    ## @brief Advance the worker to an available release before creating a request.
    def offer(self):
        self.worker.tick()
        self.assertEqual(self.worker.view["status"], "available")
        self.assertEqual(self.worker.view["currentVersion"], "0.1.52")
        self.assertEqual(self.worker.view["availableVersion"], "0.1.53")
        return self.box.requests / ("install-" + self.box.nonce)

    @patch.dict(os.environ, {"FCPLCN_HUB_ANNOUNCE": "0"})
    @patch("web_updater.time.sleep", side_effect=StopIteration)
    @patch("web_updater.hub_lan_address")
    def test_hub_heartbeat_publishes_only_current_plc_lan_even_without_announcements(
        self, address, sleep
    ):
        path = self.box.status.with_name("hub-lan.json")
        self.worker.publish("current")
        status = self.box.status.read_bytes()
        for value in ("192.168.0.12", "10.1.2.3", None):
            address.return_value = value
            start = time.time_ns() // 1_000_000
            with self.assertRaises(StopIteration):
                self.worker.heartbeat()
            sleep.assert_called_with(10)
            if value:
                data = json.loads(path.read_text())
                self.assertEqual(set(data), {"address", "sampledAt"})
                self.assertEqual(data["address"], value)
                self.assertLessEqual(start, data["sampledAt"])
                self.assertLessEqual(data["sampledAt"], time.time_ns() // 1_000_000)
                self.assertEqual(path.stat().st_mode & 0o777, 0o644)
            else:
                self.assertFalse(path.exists())
            self.assertEqual(self.box.status.read_bytes(), status)
        address.reset_mock()
        with self.assertRaises(StopIteration):
            self.cloud().heartbeat()
        address.assert_not_called()
        self.assertFalse(path.exists())

    def test_exact_commit_job_and_restart(self):
        ## @brief Verify that a hub deployment uses only the approved revision.
        def install(args, runner, state, checkout, *, web_commit, on_stage):
            self.assertEqual((args.role, args.action, args.ref), ("hub", "update", self.version))
            self.assertIsNone(args.repo)
            self.assertIsNone(args.image)
            self.assertEqual(web_commit, self.version)
            self.assertTrue((state / ".deployment-lock").exists())
            on_stage(3, 6, "Сохраняю копию")
            self.assertIn("копию", self.worker.view["message"])
            atomic_json(
                state / "current/release.json",
                dict(self.record, commit=self.version, hubVersion="0.1.53"),
            )

        self.deploy.side_effect = install
        signal = self.offer()
        job = self.box.nonce
        signal.mkdir()
        self.assertTrue(self.worker.tick())
        self.assertFalse(signal.exists())
        self.assertEqual(self.worker.view["status"], "done")
        self.assertEqual(self.worker.view["current"], self.version)
        restarted = HubUpdater(self.state, self.runner)
        restarted.resume()
        self.assertEqual(restarted.view["job"], job)
        self.assertEqual(restarted.view["status"], "done")
        self.assertEqual(restarted.view["currentVersion"], "0.1.53")
        self.assertNotEqual(restarted.box.nonce, job)
        self.assertFalse(restarted.tick())
        self.deploy.assert_called_once()

    def test_resume_does_not_report_success_while_publication_is_pending(self):
        self.worker.publish("updating", version=self.version)
        atomic_json(self.state / "current/release.json", dict(self.record, commit=self.version))
        atomic_json(
            self.state / ".deployment-recovery.json",
            dict(self.metadata, version=1, phase="switch", revision=self.version, safety="/backup"),
        )
        restarted = HubUpdater(self.state, self.runner)
        restarted.resume()
        self.assertEqual(restarted.view["status"], "error")
        self.assertIn("./install.sh install hub", restarted.view["message"])
        self.deploy.assert_not_called()

    def test_cloud_role_controls_discovery_installation_progress_and_restart(self):
        cloud = self.cloud()

        ## @brief Verify that a cloud deployment uses only the approved revision.
        def deploy(args, runner, state, checkout, *, web_commit, on_stage):
            self.assertEqual((args.role, args.action, args.ref), ("cloud", "update", self.version))
            self.assertIsNone(args.repo)
            self.assertIsNone(args.domain)
            self.assertIsNone(args.image)
            self.assertEqual(web_commit, self.version)
            self.assertTrue((state / ".deployment-lock").exists())
            on_stage(0, 6, "Проверка параметров и текущей установки")
            self.assertEqual(cloud.view["message"], "Проверяем настройки облака…")
            on_stage(2, 6, "Подготовка Docker-образов и проверка совместимости")
            self.assertEqual(cloud.view["message"], "Скачиваем обновление…")
            on_stage(4, 6, "Запуск контейнеров и проверка готовности")
            self.assertEqual(cloud.view["message"], "Перезапускаем облако…")
            self.assertEqual(cloud.view["progress"], 67)
            atomic_json(
                state / "current/release.json",
                dict(self.record, commit=self.version, cloudVersion="0.2.35"),
            )

        self.deploy.side_effect = deploy
        cloud.tick()
        self.assertEqual(cloud.view["currentVersion"], "0.2.34")
        self.assertEqual(cloud.view["availableVersion"], "0.2.35")
        self.assertEqual(json.loads(cloud.box.status.read_text())["role"], "cloud")
        job = cloud.box.nonce
        (cloud.box.requests / ("install-" + job)).mkdir()
        self.assertTrue(cloud.tick())
        self.assertEqual(self.find.call_count, 2)
        for request in self.find.call_args_list:
            self.assertEqual(request.args, (self.record, "linux/arm64", "cloud"))
        self.assertEqual(cloud.view["message"], "Облако обновлено")
        restarted = WebUpdater(self.state, self.runner, "cloud")
        restarted.resume()
        self.assertEqual(restarted.view["job"], job)
        self.assertEqual(restarted.view["currentVersion"], "0.2.35")
        self.assertEqual(restarted.view["message"], "Облако обновлено")
        self.assertFalse(restarted.tick())
        self.deploy.assert_called_once()

    def test_detects_role_change_between_offer_and_confirmation(self):
        self.offer().mkdir()
        atomic_json(self.state / "metadata.json", dict(self.metadata, role="cloud"))
        self.assertFalse(self.worker.tick())
        self.assertEqual(self.worker.view["status"], "error")
        self.assertIn("Тип установки", self.worker.view["message"])
        self.find.assert_called_once_with(self.record, "linux/arm64", "hub")
        self.deploy.assert_not_called()
        with self.assertRaises(DeploymentError):
            HubUpdater(self.state, self.runner)
        with self.assertRaises(DeploymentError):
            WebUpdater(self.state, self.runner, "hub")

    def test_resume_legacy_hub_state_only_in_hub(self):
        legacy = {"status": "updating", "job": "123", "version": self.current}
        atomic_json(self.box.status, legacy)
        self.worker.resume()
        self.assertEqual(self.worker.view["status"], "done")
        cloud = self.cloud()
        for old in (legacy, dict(legacy, role="hub")):
            atomic_json(self.box.status, old)
            cloud.resume()
            self.assertEqual(cloud.view, {})
        self.deploy.assert_not_called()

    def test_legacy_cli_cannot_target_cloud(self):
        self.cloud()
        state = ["--dir", str(self.state)]
        for command, args in (
            (hub_updater.main, state),
            (hub_updater.main, state + ["--role", "cloud"]),
            (web_updater.main, state + ["--role", "hub"]),
        ):
            with (
                patch.dict(os.environ),
                patch("web_updater.os.umask"),
                patch("sys.stderr", new_callable=io.StringIO),
                self.assertRaises(SystemExit) as exc,
            ):
                command(args)
            self.assertEqual(exc.exception.code, 2)
        self.find.assert_not_called()
        self.deploy.assert_not_called()

    def test_worker_reexec_pins_the_original_installation_role(self):
        self.cloud()
        script = self.state / "current/source/deploy/python/web_updater.py"
        script.parent.mkdir(parents=True)
        script.touch()
        with (
            patch.dict(os.environ),
            patch("web_updater.os.umask"),
            patch("web_updater.threading.Thread"),
            patch.object(WebUpdater, "tick", return_value=True),
            patch("web_updater.os.execv", side_effect=SystemExit) as execute,
            self.assertRaises(SystemExit),
        ):
            web_updater.main(["--dir", str(self.state)])
        execute.assert_called_once_with(
            sys.executable,
            [
                sys.executable,
                "-B",
                str(script.resolve()),
                "--dir",
                str(self.state.resolve()),
                "--role",
                "cloud",
            ],
        )

    def test_short_web_labels_keep_stage_progress_and_unknown_steps(self):
        stages = (
            ("Проверка параметров и текущей установки", "Проверяем настройки хаба…", 5),
            ("Подготовка исходников FCPLCn", "Получаем файлы с GitHub…", 20),
            ("Подготовка Docker-образов и проверка совместимости", "Скачиваем обновление…", 36),
            ("Резервная копия перед обновлением", "Создаём резервную копию…", 51),
            ("Запуск контейнеров и проверка готовности", "Перезапускаем хаб…", 67),
            ("Сохранение активного релиза", "Завершаем обновление…", 82),
        )
        for step, (title, label, progress) in enumerate(stages):
            self.worker.stage(step, len(stages), title)
            view = json.loads(self.box.status.read_text())
            self.assertEqual((view["message"], view["progress"]), (label, progress))
        self.worker.stage(2, 6, "Проверка новой службы")
        self.assertEqual(self.worker.view["message"], "Проверка новой службы")

    def test_failure_retains_the_original_stage_and_error(self):
        title = "Подготовка Docker-образов и проверка совместимости"

        ## @brief Emit deployment progress before simulating a controlled update failure.
        def fail(*args, on_stage, **kwargs):
            self.assertEqual(self.worker.view["message"], "Проверяем версию…")
            on_stage(2, 6, title)
            raise DeploymentError("Нет доступа к образу")

        self.offer().mkdir()
        self.deploy.side_effect = fail
        self.assertFalse(self.worker.tick())
        self.assertEqual(self.worker.view["message"], title + ". Нет доступа к образу")
        self.assertEqual(self.worker.view["progress"], 36)

    @patch("lib.common.subprocess.run")
    def test_only_downloads_get_timeout_in_the_service(self, run):
        run.return_value.returncode = 0
        runner = ServiceRunner()
        for arguments, timeout in [
            (["git", "fetch"], 300),
            (docker_prefix() + ["pull", "hub"], 900),
            (docker_prefix() + ["run", "tar"], None),
        ]:
            runner.run(arguments)
            self.assertEqual(run.call_args.kwargs["timeout"], timeout)

    def test_no_replay_after_failure_or_interrupted_upgrade(self):
        self.offer().mkdir()
        self.deploy.side_effect = DeploymentError("Нет доступа к образу")
        self.assertFalse(self.worker.tick())
        self.assertEqual(self.worker.view["status"], "error")
        self.assertIn("Нет доступа", self.worker.view["message"])
        self.assertFalse(self.worker.tick())
        self.worker.publish("updating")
        restarted = HubUpdater(self.state, self.runner)
        restarted.resume()
        self.assertEqual(restarted.view["status"], "error")
        restarted.tick()
        self.deploy.assert_called_once()

    def test_version_change_during_confirmation_aborts(self):
        self.offer().mkdir()
        self.find.return_value = ("c" * 40, "0.1.54")
        self.assertFalse(self.worker.tick())
        self.deploy.assert_not_called()
        self.assertEqual(self.worker.view["status"], "error")

    def test_expired_signal_cleanup_only_removes_empty_request_directories(self):
        requests = self.box.requests
        stale, link, nonempty = [requests / ("check-" + key * 32) for key in "abc"]
        stale.mkdir()
        link.symlink_to(self.state, target_is_directory=True)
        nonempty.mkdir()
        (nonempty / "ignored").touch()
        (requests / "unknown").mkdir()
        self.worker.check()
        self.assertFalse(stale.exists())
        self.assertTrue(link.is_symlink())
        self.assertTrue((nonempty / "ignored").exists())
        self.assertTrue((requests / "unknown").is_dir())

    def test_new_offer_expiration_links_and_busy_installation(self):
        old = self.offer()
        self.worker.check()
        old.mkdir()
        self.worker.tick()
        signal = self.box.requests / ("install-" + self.box.nonce)
        signal.symlink_to(self.state, target_is_directory=True)
        self.worker.tick()
        self.assertTrue(signal.is_symlink())
        signal.unlink()
        signal.mkdir()
        os.utime(signal, (time.time() - 30, time.time() - 30))
        self.worker.tick()
        self.assertFalse(signal.exists())
        signal.mkdir()
        with deployment_lock(self.state):
            self.worker.tick()
        self.deploy.assert_not_called()
        self.assertEqual(self.worker.view["status"], "error")

    def test_only_a_manual_check_can_request_an_early_poll(self):
        self.find.return_value = None
        self.worker.tick()
        self.assertEqual(self.worker.view["status"], "current")
        (self.box.requests / ("install-" + self.box.nonce)).mkdir()
        self.worker.tick()
        self.find.assert_called_once()
        (self.box.requests / ("check-" + self.box.nonce)).mkdir()
        self.worker.tick()
        self.assertEqual(self.find.call_count, 2)
        self.deploy.assert_not_called()

    def test_installer_only_mounts_status_and_mailbox_and_checks_image_identity(self):
        stack = installed_stack(self.runner, self.state)
        script = stack.source / "deploy/python/hub_updater.py"
        script.parent.mkdir(parents=True)
        script.touch()
        stack.write_override()
        service = json.loads((stack.release / "installer.compose.json").read_text())["services"][
            "hub"
        ]
        self.assertEqual(service["environment"]["FCPLCN_HUB_RELEASE"], self.current)
        self.assertIn(str(self.box.requests) + ":/run/fcplcn-update/requests", service["volumes"])
        self.assertIn(
            str(self.box.status.parent) + ":/run/fcplcn-update/status:ro", service["volumes"]
        )
        self.assertNotIn("docker.sock", str(service))
        self.runner.output.return_value = (
            self.current + " https://github.com/Owner/fcplcn-soft linux/arm64"
        )
        stack.verify_web_image(self.current)
        with self.assertRaises(DeploymentError):
            stack.verify_web_image(self.version)
        self.runner.output.return_value = (
            self.current + " https://github.com/other/fcplcn-soft linux/arm64"
        )
        with self.assertRaises(DeploymentError):
            stack.verify_web_image(self.current)

    def test_shared_script_checks_image_role_and_version_in_both_stacks(self):
        for role, number in (("hub", "0.1.52"), ("cloud", "0.2.34")):
            if role == "cloud":
                self.cloud()
            stack = installed_stack(self.runner, self.state)
            script = stack.source / "deploy/python/web_updater.py"
            script.parent.mkdir(parents=True, exist_ok=True)
            script.touch()
            stack.write_override()
            services = json.loads((stack.release / "installer.compose.json").read_text())[
                "services"
            ]
            env = services[role]["environment"]
            self.assertEqual(env[f"FCPLCN_{role.upper()}_RELEASE"], self.current)
            self.assertEqual(env[f"FCPLCN_{role.upper()}_VERSION"], number)
            self.assertEqual(env[f"FCPLCN_{role.upper()}_UPDATE_DIR"], "/run/fcplcn-update")
            self.assertIn(
                str(self.box.requests) + ":/run/fcplcn-update/requests", services[role]["volumes"]
            )
            self.assertIn(
                str(self.box.status.parent) + ":/run/fcplcn-update/status:ro",
                services[role]["volumes"],
            )
            self.assertNotIn("docker.sock", str(services))
            for name, service in services.items():
                if name != role:
                    self.assertNotIn("fcplcn-update", str(service))
            prefix = self.current + " https://github.com/Owner/fcplcn-soft linux/arm64 FCPLCn "
            self.runner.output.return_value = prefix + role + " " + number
            stack.verify_web_image(self.current)
            other = "cloud" if role == "hub" else "hub"
            for label in (other + " " + number, role + " 1.0.0"):
                self.runner.output.return_value = prefix + label
                with self.assertRaises(DeploymentError):
                    stack.verify_web_image(self.current)

    def test_legacy_hub_script_cannot_enable_cloud_updates(self):
        self.cloud()
        stack = installed_stack(self.runner, self.state)
        script = stack.source / "deploy/python/hub_updater.py"
        script.parent.mkdir(parents=True)
        script.touch()
        stack.write_override()
        self.assertNotIn("fcplcn-update", (stack.release / "installer.compose.json").read_text())
        with self.assertRaises(DeploymentError):
            stack.verify_web_image(self.current)
