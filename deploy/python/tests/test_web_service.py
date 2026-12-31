## @file test_web_service.py
"""Host service definitions and lifecycle. No system service manager is contacted."""

import io
import os
from pathlib import Path
import plistlib
import shlex
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import call, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import fcplcn
from lib import web_service
from lib.common import atomic_json


## @brief Check generated systemd and launchd definitions for local update workers.
class WebServiceTests(unittest.TestCase):
    ## @brief Isolate service definitions under a temporary home directory.
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.home = Path(temporary.name).resolve()
        self.state = self.home / 'хаб "дома" %i \\ $HOME'
        self.script = self.state / "current/source/deploy/python/hub_updater.py"
        self.script.parent.mkdir(parents=True)
        self.script.touch()
        atomic_json(self.state / "metadata.json", {"role": "hub"})
        self.arguments = [sys.executable, "-B", str(self.script), "--dir", str(self.state)]
        environment = {
            "HOME": str(self.home),
            "PATH": "/usr/bin:.:/Applications/Docker.app/bin",
            "DOCKER_CONTEXT": "desktop-linux",
            "DOCKER_CONFIG": str(self.home / ".docker"),
            "DOCKER_HOST": "unix:///var/run/docker.sock",
            "FCPLCN_HUB_BIND": "127.0.0.1",
            "FCPLCN_MQTT_BIND": "192.168.10.5",
            "FCPLCN_HUB_RECORDINGS_STORAGE": "/media/disks/Видео",
            "FCPLCN_HUB_PASSWORD": "private-password",
            "GH_TOKEN": "private-token",
            "SSH_AUTH_SOCK": "/tmp/login-socket",
        }
        self.mocked(patch.dict(os.environ, environment, clear=True))
        self.system = self.mocked(
            patch.object(web_service.platform, "system", return_value="Linux")
        )
        self.uid = self.mocked(patch.object(web_service.os, "geteuid", return_value=1001))
        self.run = self.mocked(patch.object(web_service, "_run", return_value=True))
        self.stderr = self.mocked(patch("sys.stderr", new_callable=io.StringIO))
        self.mocked(patch("sys.stdout", new_callable=io.StringIO))

    ## @brief Start a patch and register cleanup even if the test fails.
    def mocked(self, patcher):
        self.addCleanup(patcher.stop)
        return patcher.start()

    ## @brief Provide an installation containing the shared updater entry point.
    def new_service(self, role):
        state = self.home / role
        script = state / "current/source/deploy/python/web_updater.py"
        script.parent.mkdir(parents=True)
        script.touch()
        atomic_json(state / "metadata.json", {"role": role})
        return (
            state,
            script,
            [sys.executable, "-B", str(script), "--dir", str(state), "--role", role],
        )

    def test_cli_passes_role_after_deployment_lock_released(self):
        ## @brief Check that service configuration runs outside the deployment lock.
        def verify(state, action, role):
            self.assertFalse((state / ".deployment-lock").exists())

        with (
            patch("fcplcn.os.umask"),
            patch.object(fcplcn, "operate"),
            patch.object(web_service, "configure_web_service", side_effect=verify) as configure,
        ):
            for role in ("hub", "cloud"):
                for action in ("install", "update", "restore", "rollback", "remove"):
                    self.assertEqual(fcplcn.main([role, action, "--dir", str(self.state)]), 0)
                    configure.assert_called_once_with(self.state, action, role)
                    configure.reset_mock()
                for action in ("doctor", "backup", "logs", "status"):
                    self.assertEqual(fcplcn.main([role, action, "--dir", str(self.state)]), 0)
                    configure.assert_not_called()

    def test_linux_cloud_and_hub_services_are_independent(self):
        cloud, script, args = self.new_service("cloud")
        os.environ["FCPLCN_CLOUD_MASTER_KEY"] = "private-cloud-key"
        web_service.configure_web_service(self.state, "install", "hub")
        web_service.configure_web_service(cloud, "install", "cloud")
        directory = self.home / ".config/systemd/user"
        (hub_unit,) = directory.glob("fcplcn-hub-update-*.service")
        (cloud_unit,) = directory.glob("fcplcn-cloud-update-*.service")
        contents = cloud_unit.read_text()
        command = next(line for line in contents.splitlines() if line.startswith("ExecStart=:"))
        self.assertEqual(shlex.split(command.split("=:", 1)[1]), args)
        self.assertNotIn("FCPLCN_HUB", contents)
        self.assertNotIn("FCPLCN_MQTT_BIND", contents)
        self.assertNotIn("private-", contents)
        # A previous cloud release may have included the old hub script only.
        script.unlink()
        script.with_name("hub_updater.py").touch()
        web_service.configure_web_service(cloud, "rollback", "cloud")
        self.assertFalse(cloud_unit.exists())
        self.assertTrue(hub_unit.is_file())
        self.run.assert_any_call("systemctl", "--user", "disable", "--now", cloud_unit.name)

    def test_launchd_cloud_restart_and_manual_fallback_match(self):
        self.system.return_value = "Darwin"
        cloud, _, args = self.new_service("cloud")
        web_service.configure_web_service(cloud, "update", "cloud")
        (file,) = (self.home / "Library/LaunchAgents").glob("org.fcplcn.cloud-update-*.plist")
        job = plistlib.loads(file.read_bytes())
        self.assertEqual(job["Label"], file.stem)
        self.assertEqual(job["ProgramArguments"], args)
        self.assertNotIn("FCPLCN_HUB_BIND", job["EnvironmentVariables"])
        self.run.return_value = False
        web_service.configure_web_service(cloud, "restore", "cloud")
        self.assertEqual(shlex.split(self.stderr.getvalue().splitlines()[-1]), args)
        self.run.return_value = True
        web_service.configure_web_service(cloud, "remove", "cloud")
        self.assertFalse(file.exists())

    def test_hub_upgrade_and_rollback_keep_single_service_name(self):
        web_service.configure_web_service(self.state, "install")
        directory = self.home / ".config/systemd/user"
        (unit,) = directory.glob("*.service")
        shared = self.script.with_name("web_updater.py")
        shared.touch()
        web_service.configure_web_service(self.state, "update", "hub")
        self.assertEqual(list(directory.glob("*.service")), [unit])
        self.assertIn("web_updater.py", unit.read_text())
        self.assertIn('"--role" "hub"', unit.read_text())
        shared.unlink()
        web_service.configure_web_service(self.state, "rollback", "hub")
        self.assertIn("hub_updater.py", unit.read_text())
        self.assertNotIn("--role", unit.read_text())

    def test_wrong_role_cannot_start_or_stop_a_service(self):
        for action in ("install", "remove"):
            web_service.configure_web_service(self.state, action, "cloud")
        atomic_json(self.state / "metadata.json", {"role": "other"})
        web_service.configure_web_service(self.state, "install")
        self.run.assert_not_called()
        self.assertIn("Тип установки", self.stderr.getvalue())

    def test_linux_user_preserves_arguments_and_only_runtime_env(self):
        web_service.configure_web_service(self.state, "install")
        (unit,) = (self.home / ".config/systemd/user").glob("*.service")
        content = unit.read_text()
        self.assertIn("WantedBy=default.target", content)
        self.assertIn("%%i", content)
        command = next(line for line in content.splitlines() if line.startswith("ExecStart=:"))
        self.assertEqual(shlex.split(command.split("=:", 1)[1].replace("%%", "%")), self.arguments)
        self.assertIn('Environment="PATH=/usr/bin:/Applications/Docker.app/bin"', content)
        self.assertIn('Environment="DOCKER_CONTEXT=desktop-linux"', content)
        self.assertIn('Environment="FCPLCN_HUB_BIND=127.0.0.1"', content)
        self.assertIn('Environment="FCPLCN_MQTT_BIND=192.168.10.5"', content)
        self.assertIn('Environment="FCPLCN_HUB_RECORDINGS_STORAGE=/media/disks/Видео"', content)
        self.assertNotIn("private-", content)
        self.assertNotIn("login-socket", content)
        self.run.assert_has_calls(
            [
                call("systemctl", "--user", "daemon-reload"),
                call("systemctl", "--user", "enable", unit.name),
                call("systemctl", "--user", "restart", unit.name),
            ]
        )
        web_service.configure_web_service(self.state, "remove")
        self.run.assert_any_call("systemctl", "--user", "disable", "--now", unit.name)
        self.assertFalse(unit.exists())
        self.assertTrue(self.script.exists())
        self.assertEqual(self.stderr.getvalue(), "")

    def test_linux_root_uses_system_manager(self):
        self.uid.return_value = 0
        with patch.object(web_service, "_write") as write:
            web_service.configure_web_service(self.state, "restore")
            unit, data = write.call_args.args
        self.assertEqual(unit.parent, Path("/etc/systemd/system"))
        self.assertIn(b"WantedBy=multi-user.target", data)
        self.run.assert_called_with("systemctl", "restart", unit.name)

    def test_linux_missing_user_session_provides_exact_manual_command(self):
        self.run.return_value = False
        web_service.configure_web_service(self.state, "install")
        self.assertIn("systemd", self.stderr.getvalue())
        self.assertEqual(shlex.split(self.stderr.getvalue().splitlines()[-1]), self.arguments)
        self.assertFalse((self.home / ".config/systemd").exists())

    def test_sudo_access_cannot_rely_on_cached_password(self):
        os.environ["FCPLCN_DOCKER_SUDO"] = "1"
        self.run.side_effect = lambda *args: args[0] != "sudo"
        web_service.configure_web_service(self.state, "install")
        self.assertIn("без ввода пароля", self.stderr.getvalue())
        self.assertEqual(self.run.call_args.args[:3], ("sudo", "-n", "-k"))
        self.assertFalse((self.home / ".config/systemd").exists())
        self.run.side_effect = None
        web_service.configure_web_service(self.state, "install")
        (unit,) = (self.home / ".config/systemd/user").glob("*.service")
        self.assertIn('Environment="FCPLCN_DOCKER_SUDO=1"', unit.read_text())

    def test_launchd_restart_then_rollback_to_release_without_agent(self):
        self.system.return_value = "Darwin"
        self.run.side_effect = lambda *args: args[1] != "print"
        web_service.configure_web_service(self.state, "install")
        (file,) = (self.home / "Library/LaunchAgents").glob("*.plist")
        job = plistlib.loads(file.read_bytes())
        self.assertEqual(job["Label"], file.stem)
        self.assertEqual(job["ProgramArguments"], self.arguments)
        self.assertEqual(job["EnvironmentVariables"]["DOCKER_CONTEXT"], "desktop-linux")
        self.assertNotIn("private-", file.read_text())
        self.assertNotIn("SSH_AUTH_SOCK", job["EnvironmentVariables"])
        self.run.assert_called_with("launchctl", "bootstrap", "gui/1001", str(file))
        self.run.side_effect = None
        web_service.configure_web_service(self.state, "update")
        target = "gui/1001/" + job["Label"]
        self.run.assert_has_calls(
            [
                call("launchctl", "bootout", target),
                call("launchctl", "bootstrap", "gui/1001", str(file)),
            ]
        )
        self.script.unlink()
        web_service.configure_web_service(self.state, "rollback")
        self.run.assert_called_with("launchctl", "bootout", target)
        self.assertFalse(file.exists())

    def test_multiple_hubs_are_independent(self):
        self.system.return_value = "Darwin"
        other = self.home / "second"
        script = other / self.script.relative_to(self.state)
        script.parent.mkdir(parents=True)
        script.touch()
        atomic_json(other / "metadata.json", {"role": "hub"})
        directory = self.home / "Library/LaunchAgents"
        web_service.configure_web_service(self.state, "install")
        web_service.configure_web_service(other, "install")
        self.assertEqual(len(list(directory.glob("*.plist"))), 2)
        web_service.configure_web_service(other, "remove")
        (remaining,) = directory.glob("*.plist")
        self.assertEqual(plistlib.loads(remaining.read_bytes())["ProgramArguments"], self.arguments)

    def test_timeout_and_unsafe_environment_do_not_interrupt_deployment(self):
        self.run.side_effect = subprocess.TimeoutExpired("service-control", 30)
        web_service.configure_web_service(self.state, "update")
        self.assertIn("Предупреждение", self.stderr.getvalue())
        self.run.side_effect = None
        os.environ["PATH"] = "/tmp/path\nExecStart=/bin/false"
        web_service.configure_web_service(self.state, "restore")
        self.assertIn("управляющие символы", self.stderr.getvalue())
        self.assertFalse((self.home / ".config/systemd").exists())

    def test_maintenance_commands_do_not_restart_the_service(self):
        for action in ("doctor", "backup", "restore-zip", "logs", "status"):
            web_service.configure_web_service(self.state, action)
        self.run.assert_not_called()


if __name__ == "__main__":
    unittest.main()
