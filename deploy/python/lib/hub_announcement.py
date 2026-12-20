"""Announce the published web port from the host, outside Docker's bridge."""
from __future__ import annotations

from http.client import HTTPConnection, HTTPException
from ipaddress import IPv4Address, IPv4Network
import json
import os
from pathlib import Path
import socket
import time

from .common import DeploymentError, read_json

GROUP = "239.255.42.73"
PORT = 40737
LOCAL = tuple(map(IPv4Network, ("127.0.0.0/8", "10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16", "169.254.0.0/16")))


def published_hub(state: Path):
    """Use only the locally selected bind and port, never a URL from a peer."""
    metadata = read_json(state / "metadata.json")
    if metadata.get("role") != "hub":
        return None
    port = metadata.get("ports", {}).get("http", 3000)
    if type(port) is not int or not 1 <= port <= 65535:
        return None
    bind = IPv4Address(os.environ.get("FCPLCN_HUB_BIND") or "0.0.0.0")
    if not bind.is_unspecified and not any(bind in net for net in LOCAL):
        return None
    product = read_json(state / "current/source/config/product.json")
    address = "127.0.0.1" if bind.is_unspecified else str(bind)
    http = HTTPConnection(address, port, timeout=1.5)
    try:
        http.request("GET", "/health")
        response = http.getresponse()
        if response.status != 200 or response.getheader("Content-Type", "").split(";")[0] != "application/json":
            return None
        health = json.loads(response.read(4097))
        if not (health.get("product") == product["name"] and health.get("status") == "ok"
                and health.get("mode") in ("demo", "mqtt") and isinstance(health.get("brokerConnected"), bool)):
            return None
    finally:
        http.close()
    return bind, f'{product["id"]}-hub/1 {port}'.encode("ascii")


def announce(state: Path):
    """No listener, credentials, names or peer-provided addresses. Never block updates."""
    while True:
        try:
            hub = published_hub(state)
            if hub:
                bind, message = hub
                with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as sender:
                    if not bind.is_loopback:
                        sender.setsockopt(socket.IPPROTO_IP, socket.IP_MULTICAST_TTL, 1)
                    if not bind.is_unspecified:
                        sender.bind((str(bind), 0))
                        if not bind.is_loopback:
                            sender.setsockopt(socket.IPPROTO_IP, socket.IP_MULTICAST_IF, bind.packed)
                    destination = ("127.0.0.1" if bind.is_loopback else GROUP, PORT)
                    if bind.is_unspecified:
                        sender.connect(destination)
                    # An unrestricted bind must not announce on a public interface.
                    source = IPv4Address(sender.getsockname()[0])
                    if any(source in net for net in LOCAL):
                        for _ in range(6):
                            if bind.is_unspecified:
                                sender.send(message)
                            else:
                                sender.sendto(message, destination)
                            time.sleep(2.5)
                        continue
        except (OSError, DeploymentError, HTTPException, ValueError, KeyError, TypeError, AttributeError):
            pass
        time.sleep(5)
