## @file cloud_endpoint.py
"""Canonical public addresses and HTTPS verification for cloud installs."""

from __future__ import annotations

import http.client
import ipaddress
import re
import socket
import ssl
import time
from urllib.parse import urlsplit

from .common import DeploymentError
from .terminal_menu import choose


## @brief Parse a bare or bracketed IP literal, returning None for other endpoints.
def endpoint_ip(endpoint):
    candidate = endpoint[1:-1] if endpoint.startswith("[") and endpoint.endswith("]") else endpoint
    try:
        return ipaddress.ip_address(candidate)
    except ValueError:
        return None


## @brief Require a global unicast address and return its compressed spelling.
def public_ip(endpoint):
    address = endpoint_ip(endpoint)
    if (
        address is None
        or not address.is_global
        or address.is_multicast
        or address.is_reserved
        or getattr(address, "scope_id", None)
        or getattr(address, "ipv4_mapped", None)
    ):
        raise DeploymentError("Укажите публичный IPv4 или IPv6 облака без порта и зоны интерфейса.")
    return address.compressed


## @brief Validate a bare cloud hostname and normalize its case.
def dns_name(endpoint):
    if len(endpoint) > 253 or not re.fullmatch(
        r"(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.)+[A-Za-z](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?",
        endpoint,
    ):
        raise DeploymentError("Укажите DNS-имя облака без протокола, порта и пути.")
    return endpoint.lower()


## @brief Select the public IP or DNS validation rules for a cloud address.
def normalize_endpoint(endpoint):
    if endpoint_ip(endpoint) is not None:
        return public_ip(endpoint)
    return dns_name(endpoint)


def resolve_cloud_addresses(endpoint):
    """Resolve both address families before stopping the existing cloud."""
    if endpoint_ip(endpoint) is not None:
        return [public_ip(endpoint)]
    try:
        records = socket.getaddrinfo(dns_name(endpoint), None, type=socket.SOCK_STREAM)
    except socket.gaierror as error:
        raise DeploymentError(
            f"Не удалось найти {endpoint} в DNS. Проверьте записи A и AAAA."
        ) from error
    addresses = {
        address[0]
        for family, _, _, _, address in records
        if family in (socket.AF_INET, socket.AF_INET6)
    }
    if not addresses:
        raise DeploymentError(f"У {endpoint} нет адресов IPv4 или IPv6. Проверьте записи A и AAAA.")
    try:
        return sorted(public_ip(address) for address in addresses)
    except DeploymentError as error:
        raise DeploymentError(
            f"DNS для {endpoint} содержит непубличный адрес. Проверьте записи A и AAAA."
        ) from error


def choose_endpoint():
    """Select the address type and collect a valid public cloud endpoint."""
    choices = {
        "1": ("DNS-имя", "Домен, который указывает на VPS", ("Введите DNS-имя облака: ", dns_name)),
        "2": (
            "Публичный IP",
            "IPv4 или IPv6 сервера",
            ("Введите публичный IPv4 или IPv6 облака: ", public_ip),
        ),
    }
    while True:
        try:
            selection = choose(
                "Адрес облака", choices, "Выберите тип адреса", "Отмена", "Закрыть настройку облака"
            )
            if selection is None:
                raise DeploymentError("Операция отменена.")
            prompt, validate = selection
            endpoint = input(prompt).strip()
        except EOFError as error:
            raise DeploymentError("Операция отменена.") from error
        try:
            return validate(endpoint)
        except DeploymentError as error:
            print(error)


## @brief Bracket IPv6 literals for use as the host component of a URL.
def url_host(endpoint):
    address = endpoint_ip(endpoint)
    return f"[{address.compressed}]" if isinstance(address, ipaddress.IPv6Address) else endpoint


## @brief Build the public HTTPS origin, omitting the default port.
def https_origin(endpoint, port):
    return f"https://{url_host(endpoint)}" + (f":{port}" if port != 443 else "")


def wait_for_cloud_https(origin, port, timeout=180):
    """Check the certificate for the public address through the locally published HTTPS port."""
    address = urlsplit(origin)
    endpoint = address.hostname
    if (
        address.scheme != "https"
        or not endpoint
        or address.username is not None
        or address.password is not None
        or address.path not in ("", "/")
        or address.query
        or address.fragment
    ):
        raise DeploymentError("Укажите публичный HTTPS-адрес облака без учётных данных и пути.")
    context = ssl.create_default_context()
    authority = address.netloc
    request = f"GET /health HTTP/1.1\r\nHost: {authority}\r\nConnection: close\r\n\r\n".encode(
        "ascii"
    )
    deadline = time.monotonic() + timeout
    while True:
        try:
            # Verify the public identity without needing NAT loopback on this host.
            with socket.create_connection(("127.0.0.1", port), timeout=3) as connection:
                with context.wrap_socket(connection, server_hostname=endpoint) as tls:
                    tls.sendall(request)
                    with http.client.HTTPResponse(tls) as response:
                        response.begin()
                        if response.status == 200:
                            return
        except (OSError, http.client.HTTPException):
            pass
        if time.monotonic() >= deadline:
            raise DeploymentError(
                f"HTTPS для {authority} не прошёл проверку доверенного сертификата. "
                "Проверьте DNS, если используется имя, журнал Caddy и доступ ACME с публичного TCP-порта 80 или 443. "
                "Проверку HTTP-01 можно направить с порта 80 на HTTP-порт облака через веб-прокси."
            )
        time.sleep(2)
