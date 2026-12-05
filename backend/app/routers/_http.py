"""Shared outbound HTTP helpers (Google, HubSpot, published sheets, image proxy).

Every outbound call goes through `http_client()`, so tests can monkeypatch it with an
`httpx.MockTransport` and never touch the network. Redirects are never followed automatically:
`fetch_limited` follows them by hand so each hop can be checked before it is requested.

DNS rebinding: when a hop check returns a vetted IP address, the request is sent to that IP
literally (the URL host is replaced, the original name goes in the Host header and in TLS SNI, and
the certificate is verified against the original name). httpx therefore never resolves the name
again, so a second DNS answer can't point the request somewhere the check didn't approve. The peer
address of the connection is also compared with the vetted IP when the transport reports it.
"""

from __future__ import annotations

import ipaddress
from collections.abc import Callable
from dataclasses import dataclass
from urllib.parse import urljoin

import httpx

from app import __version__
from app.config import get_settings

REDIRECT_CODES = {301, 302, 303, 307, 308}


def http_client() -> httpx.Client:
    settings = get_settings()
    return httpx.Client(
        timeout=settings.oauth_http_timeout_seconds,
        follow_redirects=False,
        headers={"User-Agent": f"{settings.app_name}/{__version__}"},
    )


class TooLarge(Exception):
    """The response body is larger than the caller's limit."""


class TooManyRedirects(Exception):
    """More redirects than allowed."""


class PeerMismatch(Exception):
    """The connection went to an address other than the vetted one."""


@dataclass
class Fetched:
    status: int
    headers: httpx.Headers
    body: bytes
    url: str

    @property
    def content_type(self) -> str:
        return self.headers.get("content-type", "").split(";")[0].strip().lower()


def pinned_request(url: str, ip: str) -> tuple[httpx.URL, dict[str, str], dict[str, str]]:
    """(request URL, headers, extensions) that send a GET for `url` to the address `ip`, with the
    original host name in the Host header and, for https, in SNI (so the certificate is checked
    against that name)."""
    original = httpx.URL(url)
    host = original.raw_host.decode("ascii")
    host_header = host if original.port is None else f"{host}:{original.port}"
    extensions = {"sni_hostname": host} if original.scheme == "https" else {}
    return original.copy_with(host=ip), {"Host": host_header}, extensions


def _peer_address(response: httpx.Response) -> str | None:
    stream = response.extensions.get("network_stream")
    if stream is None:
        return None
    try:
        address = stream.get_extra_info("server_addr")
    except Exception:
        return None
    if isinstance(address, tuple) and address:
        return str(address[0])
    return None


def _same_ip(a: str, b: str) -> bool:
    try:
        left = ipaddress.ip_address(a.split("%")[0])
        right = ipaddress.ip_address(b.split("%")[0])
    except ValueError:
        return False
    if isinstance(left, ipaddress.IPv6Address) and left.ipv4_mapped:
        left = left.ipv4_mapped
    if isinstance(right, ipaddress.IPv6Address) and right.ipv4_mapped:
        right = right.ipv4_mapped
    return left == right


def fetch_limited(
    url: str,
    *,
    check_hop: Callable[[str], str | None],
    max_bytes: int,
    max_redirects: int = 5,
    accept_body: Callable[[httpx.Response], None] | None = None,
) -> Fetched:
    """GET `url`, following up to `max_redirects` redirects by hand. `check_hop(url)` runs before
    every request (raise to refuse a hop). When it returns an IP address, that hop is sent to the
    IP (see the module docstring); when it returns None the URL is requested as is (fixed,
    allow-listed hosts). `accept_body(response)` may inspect headers before the body is read. The
    body is streamed and TooLarge is raised once it passes `max_bytes`. Non-200 final responses are
    returned with an empty body. httpx errors propagate; PeerMismatch is raised when the
    connection's peer address isn't the vetted IP."""
    for _ in range(max_redirects + 1):
        pinned_ip = check_hop(url)
        if pinned_ip is not None:
            target, headers, extensions = pinned_request(url, pinned_ip)
        else:
            target, headers, extensions = httpx.URL(url), {}, {}
        # A new client per hop: pooled connections are keyed by address, not by host name, so a
        # connection opened (and certificate-checked) for one name must not be reused for another.
        with http_client() as client, client.stream("GET", target, headers=headers, extensions=extensions) as response:
            if pinned_ip is not None:
                peer = _peer_address(response)
                if peer is not None and not _same_ip(peer, pinned_ip):
                    raise PeerMismatch
            location = response.headers.get("location")
            if response.status_code in REDIRECT_CODES and location:
                url = urljoin(url, location)
                continue
            if response.status_code != 200:
                return Fetched(response.status_code, response.headers, b"", url)
            length = response.headers.get("content-length", "")
            if length.isdigit() and int(length) > max_bytes:
                raise TooLarge
            if accept_body is not None:
                accept_body(response)
            body = bytearray()
            for chunk in response.iter_bytes():
                body += chunk
                if len(body) > max_bytes:
                    raise TooLarge
            return Fetched(response.status_code, response.headers, bytes(body), url)
    raise TooManyRedirects
