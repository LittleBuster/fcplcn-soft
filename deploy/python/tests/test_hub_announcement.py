"""The host announces only a healthy, locally published hub, never the container's internal port."""
from http.server import BaseHTTPRequestHandler, HTTPServer
from ipaddress import IPv4Address
import json
import os
from pathlib import Path
import sys
import tempfile
import threading
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from lib import hub_announcement as discovery


class HostAnnouncementTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.state = Path(temporary.name)
        config = self.state / "current/source/config"
        config.mkdir(parents=True)
        (config / "product.json").write_text(json.dumps({"name": "Test", "id": "test"}))
        env = patch.dict(os.environ, {"FCPLCN_HUB_BIND": "127.0.0.1"})
        env.start()
        self.addCleanup(env.stop)

    def metadata(self, role, port):
        (self.state / "metadata.json").write_text(json.dumps({"role": role, "ports": {"http": port}}))

    def test_published_port_with_local_http_server(self):
        health = {"product": "Test", "mode": "mqtt", "status": "ok", "brokerConnected": False}

        class Handler(BaseHTTPRequestHandler):
            def do_GET(self):
                self.send_response(200 if self.path == "/health" else 404)
                self.send_header("Content-Type", "application/json; charset=utf-8")
                self.end_headers()
                self.wfile.write(json.dumps(health).encode())

            def log_message(self, *args):
                pass

        with HTTPServer(("127.0.0.1", 0), Handler) as server:
            self.metadata("hub", server.server_port)
            thread = threading.Thread(target=server.serve_forever, args=(.02,), daemon=True)
            thread.start()
            try:
                self.assertEqual(discovery.published_hub(self.state),
                                 (IPv4Address("127.0.0.1"), f"test-hub/1 {server.server_port}".encode()))
                health["product"] = "Not this hub"
                self.assertIsNone(discovery.published_hub(self.state))
            finally:
                server.shutdown()
                thread.join()

    @patch.object(discovery, "HTTPConnection")
    def test_cloud_public_or_invalid_bind_does_not_make_requests(self, client):
        for role, port in (("cloud", 80), ("hub", -1), ("hub", 65536), ("hub", True)):
            self.metadata(role, port)
            self.assertIsNone(discovery.published_hub(self.state))
        os.environ["FCPLCN_HUB_BIND"] = "8.8.8.8"
        self.metadata("hub", 80)
        self.assertIsNone(discovery.published_hub(self.state))
        client.assert_not_called()

    @patch.object(discovery, "published_hub", return_value=(IPv4Address("0.0.0.0"), b"test-hub/1 80"))
    @patch.object(discovery.socket, "socket")
    @patch.object(discovery.time, "sleep", side_effect=StopIteration)
    def test_multicast_stays_on_private_lan(self, sleep, socket, published):
        sender = socket.return_value.__enter__.return_value
        sender.getsockname.return_value = ("192.168.10.2", 9000)
        with self.assertRaises(StopIteration):
            discovery.announce(self.state)
        sender.connect.assert_called_once_with(("239.255.42.73", 40737))
        sender.send.assert_called_once_with(b"test-hub/1 80")
        sender.setsockopt.assert_called_once_with(discovery.socket.IPPROTO_IP, discovery.socket.IP_MULTICAST_TTL, 1)
        sender.reset_mock()
        sender.getsockname.return_value = ("8.8.8.8", 9000)
        with self.assertRaises(StopIteration):
            discovery.announce(self.state)
        sender.send.assert_not_called()
        sender.sendto.assert_not_called()
