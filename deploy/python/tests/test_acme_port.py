## @file test_acme_port.py
"""Exercise the optional Docker bind used for a fresh cloud installation."""

import json
from pathlib import Path
import sys
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import Mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from lib.docker import Stack


## @brief Check which cloud port choices permit an additional HTTP-01 mapping.
class AcmeHttpPortTests(unittest.TestCase):
    ## @brief Prepare a temporary release and a Docker runner with controllable bind results.
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.state = Path(temporary.name)
        self.runner = Mock()
        self.runner.run.return_value = SimpleNamespace(returncode=0)
        self.metadata = {
            "role": "cloud",
            "project": "test",
            "platform": "linux/arm64",
            "domain": "cloud.example.com",
            "ports": {"http": 8080, "https": 8443, "mqtt": 8883},
        }
        self.record = {"revision": "a" * 40, "image": "cloud:test", "imageId": "sha256:" + "b" * 64}

    ## @brief Construct a cloud stack using the current test's port metadata.
    def stack(self):
        return Stack(self.runner, self.state, self.metadata, self.record)

    ## @brief Read the generated service overrides to inspect Caddy's port bindings.
    def services(self, stack):
        return json.loads((stack.release / "installer.compose.json").read_text())["services"]

    def test_free_port_is_mapped_without_moving_cloud_ports(self):
        stack = self.stack()
        stack.prepare_acme_http_port()
        stack.write_override()
        self.runner.run.assert_called_once_with(
            stack.prefix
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
        self.assertEqual(self.metadata["ports"], {"http": 8080, "https": 8443, "mqtt": 8883})
        self.assertEqual(self.metadata["acmeHttpPort"], 80)
        self.assertEqual(self.services(stack)["caddy"]["ports"], ["80:80"])

    def test_busy_port_keeps_the_default_mapping(self):
        self.runner.run.return_value = SimpleNamespace(returncode=125)
        stack = self.stack()
        stack.prepare_acme_http_port()
        stack.write_override()
        self.assertNotIn("acmeHttpPort", self.metadata)
        self.assertNotIn("caddy", self.services(stack))

    def test_existing_choice_persists_without_probing_again(self):
        self.metadata["acmeHttpPort"] = 80
        self.record["serviceImages"] = {"caddy": "sha256:" + "c" * 64}
        stack = self.stack()
        stack.write_override()
        self.runner.run.assert_not_called()
        self.assertEqual(
            self.services(stack)["caddy"],
            {
                "image": self.record["serviceImages"]["caddy"],
                "ports": ["80:80"],
            },
        )

    def test_retry_after_failed_first_install_rechecks_the_saved_port(self):
        self.metadata["acmeHttpPort"] = 80
        self.runner.run.return_value = SimpleNamespace(returncode=125)
        stack = self.stack()
        stack.prepare_acme_http_port()
        stack.write_override()
        self.runner.run.assert_called_once()
        self.assertNotIn("acmeHttpPort", self.metadata)
        self.assertNotIn("caddy", self.services(stack))

    def test_hub_and_ports_that_need_no_extra_http_binding_skip_the_probe(self):
        variants = (
            ("hub", {"http": 80, "mqtt": 1883}),
            ("cloud", {"http": 80, "https": 443, "mqtt": 8883}),
            ("cloud", {"http": 80, "https": 8443, "mqtt": 8883}),
            ("cloud", {"http": 8080, "https": 443, "mqtt": 8883}),
            ("cloud", {"http": 8080, "https": 8443, "mqtt": 80}),
        )
        for role, ports in variants:
            with self.subTest(role=role, ports=ports):
                self.metadata.pop("acmeHttpPort", None)
                self.metadata.update(role=role, ports=ports)
                stack = self.stack()
                stack.prepare_acme_http_port()
                self.runner.run.assert_not_called()
                # After an explicit port change, a saved ACME mapping should not conflict.
                stack.metadata["acmeHttpPort"] = 80
                stack.write_override()
                self.assertNotIn("caddy", self.services(stack))


if __name__ == "__main__":
    unittest.main()
