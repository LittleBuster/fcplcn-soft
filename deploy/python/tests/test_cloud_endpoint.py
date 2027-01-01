## @file test_cloud_endpoint.py
# @brief Cover public address selection and DNS checks without external lookups.
import contextlib
import io
from pathlib import Path
import socket
import sys
from types import SimpleNamespace
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from lib.common import DeploymentError
from lib.cloud_endpoint import resolve_cloud_addresses
from lib.lifecycle import initial_metadata


## @brief Exercise validation, retry and cancellation when choosing a cloud endpoint.
class CloudAddressMenuTest(unittest.TestCase):
    def test_address_change_resolves_both_families_once_and_skips_literal_ips(self):
        ipv4 = (socket.AF_INET, 1, 6, "", ("1.1.1.1", 0))
        ipv6 = (socket.AF_INET6, 1, 6, "", ("2606:4700:4700::1111", 0, 0, 0))
        with patch(
            "lib.cloud_endpoint.socket.getaddrinfo", return_value=[ipv6, ipv4, ipv4]
        ) as lookup:
            self.assertEqual(
                resolve_cloud_addresses("Cloud.Example.com"), ["1.1.1.1", "2606:4700:4700::1111"]
            )
            self.assertEqual(
                resolve_cloud_addresses("[2606:4700:4700::1111]"), ["2606:4700:4700::1111"]
            )
            lookup.assert_called_once_with("cloud.example.com", None, type=socket.SOCK_STREAM)

    def test_address_change_rejects_empty_dns_and_mixed_private_records(self):
        for records in (
            [],
            [
                (socket.AF_INET, 1, 6, "", ("1.1.1.1", 0)),
                (socket.AF_INET6, 1, 6, "", ("::1", 0, 0, 0)),
            ],
        ):
            with (
                self.subTest(records=records),
                patch("lib.cloud_endpoint.socket.getaddrinfo", return_value=records),
            ):
                with self.assertRaisesRegex(DeploymentError, "A и AAAA"):
                    resolve_cloud_addresses("cloud.example.com")

    ## @brief Build first-install metadata with a test-specific subset of CLI options.
    def install_metadata(self, **options):
        defaults = {"role": "cloud", "domain": None, "project": None, "yes": False}
        return initial_metadata(SimpleNamespace(**(defaults | options)), "linux/arm64")

    def test_interactive_dns_entry(self):
        output = io.StringIO()
        with (
            patch("lib.lifecycle.sys.stdin.isatty", return_value=True),
            patch("builtins.input", side_effect=["1", "Cloud.Example.com"]) as read,
            contextlib.redirect_stdout(output),
        ):
            metadata = self.install_metadata()
        self.assertEqual(metadata["domain"], "cloud.example.com")
        self.assertIn("1 — DNS-имя", output.getvalue())
        self.assertIn("2 — Публичный IP", output.getvalue())
        self.assertIn("DNS-имя", read.call_args.args[0])

    def test_interactive_ip_mode_retries_invalid_choices_and_addresses(self):
        output = io.StringIO()
        errors = io.StringIO()
        inputs = [
            "other",
            "1",
            "1.1.1.1",
            "2",
            "cloud.example.com",
            "2",
            "192.168.1.1",
            "2",
            "[2606:4700:0:0::1111]",
        ]
        with (
            patch("lib.lifecycle.sys.stdin.isatty", return_value=True),
            patch("builtins.input", side_effect=inputs),
            contextlib.redirect_stdout(output),
            contextlib.redirect_stderr(errors),
        ):
            metadata = self.install_metadata()
        self.assertEqual(metadata["domain"], "2606:4700::1111")
        self.assertIn("Введите номер пункта меню.", errors.getvalue())
        self.assertIn("Укажите DNS-имя", output.getvalue())
        self.assertEqual(output.getvalue().count("Укажите публичный IPv4"), 2)

    def test_cancel_or_closed_terminal_aborts_address_selection(self):
        for departure in ("0", EOFError()):
            with (
                self.subTest(departure=departure),
                patch("lib.lifecycle.sys.stdin.isatty", return_value=True),
                patch("builtins.input", side_effect=[departure]),
                contextlib.redirect_stdout(io.StringIO()),
            ):
                with self.assertRaisesRegex(DeploymentError, "Операция отменена"):
                    self.install_metadata()

    def test_explicit_address_and_hub_bypass_menu(self):
        with (
            patch("lib.lifecycle.sys.stdin.isatty", return_value=True),
            patch("builtins.input") as read,
        ):
            for address in ("cloud.example.com", "1.1.1.1"):
                with self.subTest(address=address):
                    self.assertEqual(self.install_metadata(domain=address)["domain"], address)
            self.assertEqual(self.install_metadata(role="hub")["domain"], "")
            with self.assertRaisesRegex(DeploymentError, "--domain NAME или --ip ADDRESS"):
                self.install_metadata(yes=True)
        read.assert_not_called()


if __name__ == "__main__":
    unittest.main()
