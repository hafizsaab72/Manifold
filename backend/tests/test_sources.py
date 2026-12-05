import httpx
import pytest

from app.errors import AppError
from app.routers import sources
from app.routers.sources import table_from_values, to_csv_export_url
from tests.conftest import USER, store_token

SHEET = "1AbCdEfGhIjKlMnOpQrStUvWxYz0123456789"
PUB = "2PACX-1vTestPublishedId_abc-123"
EXPORT = f"https://docs.google.com/spreadsheets/d/{SHEET}/export?format=csv"
PNG = b"\x89PNG\r\n\x1a\n" + b"\x00" * 64
JPEG = b"\xff\xd8\xff\xe0" + b"\x00" * 64
WEBP = b"RIFF\x00\x00\x00\x00WEBPVP8 " + b"\x00" * 64


# ---------------------------------------------------------------------------
# URL conversion
# ---------------------------------------------------------------------------


@pytest.mark.parametrize(
    ("url", "expected"),
    [
        (f"https://docs.google.com/spreadsheets/d/{SHEET}/edit#gid=0", f"{EXPORT}&gid=0"),
        (f"https://docs.google.com/spreadsheets/d/{SHEET}/edit?usp=sharing", EXPORT),
        (f"https://docs.google.com/spreadsheets/d/{SHEET}/edit?gid=42#gid=42", f"{EXPORT}&gid=42"),
        (f"https://docs.google.com/spreadsheets/d/{SHEET}/edit?usp=sharing&gid=7", f"{EXPORT}&gid=7"),
        (f"https://docs.google.com/spreadsheets/d/{SHEET}", EXPORT),
        (f"https://docs.google.com/spreadsheets/u/1/d/{SHEET}/edit#gid=3", f"{EXPORT}&gid=3"),
        (f"https://docs.google.com/spreadsheets/d/{SHEET}/export?format=csv&gid=5", f"{EXPORT}&gid=5"),
        (f"https://DOCS.google.com/spreadsheets/d/{SHEET}/export?format=csv", EXPORT),
        (
            f"https://docs.google.com/spreadsheets/d/e/{PUB}/pubhtml?gid=9&single=true",
            f"https://docs.google.com/spreadsheets/d/e/{PUB}/pub?output=csv&gid=9",
        ),
        (
            f"https://docs.google.com/spreadsheets/d/e/{PUB}/pub?output=html",
            f"https://docs.google.com/spreadsheets/d/e/{PUB}/pub?output=csv",
        ),
        (
            f"https://docs.google.com/spreadsheets/d/e/{PUB}/pub?gid=0&single=true&output=csv",
            f"https://docs.google.com/spreadsheets/d/e/{PUB}/pub?output=csv&gid=0",
        ),
        (
            f"  https://docs.google.com/spreadsheets/d/e/{PUB}/pubhtml  ",
            f"https://docs.google.com/spreadsheets/d/e/{PUB}/pub?output=csv",
        ),
    ],
)
def test_to_csv_export_url(url, expected):
    assert to_csv_export_url(url) == expected


@pytest.mark.parametrize(
    "url",
    [
        f"http://docs.google.com/spreadsheets/d/{SHEET}/edit",
        f"https://docs.google.com.evil.com/spreadsheets/d/{SHEET}/edit",
        f"https://evil.com/spreadsheets/d/{SHEET}/edit",
        f"https://docs.google.com/document/d/{SHEET}/edit",
        "https://docs.google.com/spreadsheets/",
        f"https://user:pw@docs.google.com/spreadsheets/d/{SHEET}/edit",
        "not a url",
        "file:///etc/passwd",
    ],
)
def test_to_csv_export_url_rejects(url):
    with pytest.raises(AppError) as info:
        to_csv_export_url(url)
    assert info.value.code == "unsupported_url"
    assert "Publish to web" in info.value.message


# ---------------------------------------------------------------------------
# /fetch
# ---------------------------------------------------------------------------


def _fetch(client, url=f"https://docs.google.com/spreadsheets/d/{SHEET}/edit#gid=0"):
    return client.post("/v1/sources/fetch", json={"url": url}, headers=USER)


def test_fetch_follows_google_redirect_and_strips_bom(client, web):
    web.add("GET", EXPORT, httpx.Response(307, headers={"location": "https://doc-0s-1c.googleusercontent.com/x/y"}))
    web.add(
        "GET",
        "https://doc-0s-1c.googleusercontent.com/",
        httpx.Response(200, headers={"content-type": "text/csv"}, content="﻿name,price\nCafé,€5\n".encode()),
    )
    response = _fetch(client)
    assert response.status_code == 200
    data = response.json()
    assert data["csv"] == "name,price\nCafé,€5\n"
    assert data["export_url"] == f"{EXPORT}&gid=0"
    assert data["bytes"] == len("﻿name,price\nCafé,€5\n".encode())


def test_fetch_latin1_fallback(client, web):
    web.add(
        "GET",
        EXPORT,
        httpx.Response(200, headers={"content-type": "text/csv"}, content="name\nCaf\xe9\n".encode("latin-1")),
    )
    assert _fetch(client).json()["csv"] == "name\nCafé\n"


def test_fetch_redirect_to_other_host_is_blocked(client, web):
    web.add("GET", EXPORT, httpx.Response(302, headers={"location": "https://evil.example.com/steal"}))
    response = _fetch(client)
    assert response.status_code == 400
    assert response.json()["error"]["code"] == "unsupported_url"
    assert not web.calls("https://evil.example.com")


def test_fetch_signin_redirect_means_not_public(client, web):
    web.add("GET", EXPORT, httpx.Response(302, headers={"location": "https://accounts.google.com/ServiceLogin"}))
    response = _fetch(client)
    assert response.status_code == 400
    assert response.json()["error"]["code"] == "sheet_not_public"


def test_fetch_too_many_redirects(client, web):
    web.add("GET", EXPORT, httpx.Response(302, headers={"location": EXPORT + "&gid=0"}))
    response = _fetch(client)
    assert response.status_code == 400
    assert response.json()["error"]["code"] == "sheet_unavailable"
    assert len(web.requests) == 6


@pytest.mark.parametrize(
    ("headers", "body"),
    [
        ({"content-type": "text/html; charset=utf-8"}, b"<html>sign in</html>"),
        ({"content-type": "text/plain"}, b"  <!DOCTYPE html><html></html>"),
        ({"content-type": "text/csv"}, b"<HTML><body>login</body></HTML>"),
    ],
)
def test_fetch_html_means_not_public(client, web, headers, body):
    web.add("GET", EXPORT, httpx.Response(200, headers=headers, content=body))
    response = _fetch(client)
    assert response.status_code == 400
    error = response.json()["error"]
    assert error["code"] == "sheet_not_public"
    assert "Anyone with the link" in error["message"]


def test_fetch_size_limit(make_client, web):
    client = make_client(SOURCE_MAX_MB="0.001")  # ~1 KB
    web.add("GET", EXPORT, httpx.Response(200, headers={"content-type": "text/csv"}, content=b"a,b\n" * 1000))
    response = _fetch(client)
    assert response.status_code == 413
    assert response.json()["error"]["code"] == "source_too_large"


def test_fetch_google_error_is_unavailable(client, web):
    web.add("GET", EXPORT, httpx.Response(404))
    response = _fetch(client)
    assert response.status_code == 400
    assert response.json()["error"]["code"] == "sheet_unavailable"


def test_fetch_timeout_is_unavailable(client, web):
    def boom(request):
        raise httpx.ReadTimeout("slow", request=request)

    web.add("GET", EXPORT, boom)
    assert _fetch(client).json()["error"]["code"] == "sheet_unavailable"


def test_fetch_rejects_other_urls_without_network(client, web):
    response = _fetch(client, "https://example.com/data.csv")
    assert response.status_code == 400
    assert response.json()["error"]["code"] == "unsupported_url"
    assert web.requests == []


def test_fetch_requires_user(client):
    assert client.post("/v1/sources/fetch", json={"url": EXPORT}).status_code == 401


# ---------------------------------------------------------------------------
# /image
# ---------------------------------------------------------------------------


@pytest.fixture
def public_dns(monkeypatch):
    table = {"cdn.example.com": ["93.184.216.34"], "img.example.org": ["2606:2800:220:1::1"]}

    def resolve(host):
        if host not in table:
            raise OSError("no such host")
        return table[host]

    monkeypatch.setattr(sources, "_resolve", resolve)
    return table


def _image(client, url):
    return client.post("/v1/sources/image", json={"url": url}, headers=USER)


@pytest.mark.parametrize(("body", "ctype"), [(PNG, "image/png"), (JPEG, "image/jpeg"), (WEBP, "image/webp")])
def test_image_proxy_returns_bytes(client, web, public_dns, body, ctype):
    web.add("GET", "https://cdn.example.com/a", httpx.Response(200, headers={"content-type": ctype}, content=body))
    response = _image(client, "https://cdn.example.com/a.png")
    assert response.status_code == 200
    assert response.content == body
    assert response.headers["content-type"] == ctype
    assert response.headers["cache-control"] == "private, max-age=3600"


def test_image_proxy_follows_public_redirect(client, web, public_dns):
    web.add("GET", "https://cdn.example.com/a", httpx.Response(301, headers={"location": "http://img.example.org/b"}))
    web.add("GET", "http://img.example.org/b", httpx.Response(200, headers={"content-type": "image/png"}, content=PNG))
    assert _image(client, "https://cdn.example.com/a").status_code == 200


@pytest.mark.parametrize(
    "url",
    [
        "http://localhost/x.png",
        "http://127.0.0.1/x.png",
        "http://10.0.0.5/x.png",
        "http://192.168.1.1/x.png",
        "http://172.16.0.1/x.png",
        "http://169.254.169.254/latest/meta-data",
        "http://100.64.0.1/x.png",
        "http://0.0.0.0/x.png",
        "http://[::1]/x.png",
        "http://[::ffff:127.0.0.1]/x.png",
        "http://[fe80::1]/x.png",
        "http://224.0.0.1/x.png",
        "file:///etc/passwd",
        "ftp://cdn.example.com/x.png",
        "https://user:pass@cdn.example.com/x.png",
        "javascript:alert(1)",
    ],
)
def test_image_proxy_blocks_unsafe_targets(client, web, monkeypatch, url):
    monkeypatch.setattr(sources, "_resolve", lambda host: ["127.0.0.1"] if host == "localhost" else ["93.184.216.34"])
    response = _image(client, url)
    assert response.status_code == 400
    assert response.json()["error"]["code"] == "image_blocked"
    assert web.requests == []


def test_image_proxy_blocks_hostname_resolving_to_private_ip(client, web, monkeypatch):
    monkeypatch.setattr(sources, "_resolve", lambda host: ["93.184.216.34", "10.1.2.3"])
    assert _image(client, "https://sneaky.example.com/x.png").json()["error"]["code"] == "image_blocked"
    assert web.requests == []


def test_image_proxy_blocks_redirect_to_private_ip(client, web, public_dns):
    web.add("GET", "https://cdn.example.com/a", httpx.Response(302, headers={"location": "http://169.254.169.254/"}))
    response = _image(client, "https://cdn.example.com/a")
    assert response.json()["error"]["code"] == "image_blocked"
    assert len(web.requests) == 1


def test_image_proxy_sends_request_to_vetted_ip_with_host_and_sni(client, web, public_dns):
    web.add("GET", "https://cdn.example.com/a", httpx.Response(200, headers={"content-type": "image/png"}, content=PNG))
    assert _image(client, "https://cdn.example.com/a.png?v=2").status_code == 200
    (request,) = web.requests
    assert request.url.host == "93.184.216.34"
    assert request.url.raw_path == b"/a.png?v=2"
    assert request.headers["host"] == "cdn.example.com"
    assert request.extensions["sni_hostname"] == "cdn.example.com"


def test_image_proxy_dns_rebinding_cannot_reach_private_ip(client, web, monkeypatch):
    """The name is resolved once per hop; a second (rebound) DNS answer is never used."""
    answers = iter([["93.184.216.34"], ["127.0.0.1"], ["127.0.0.1"]])
    lookups: list[str] = []

    def rebinding(host):
        lookups.append(host)
        return next(answers)

    monkeypatch.setattr(sources, "_resolve", rebinding)
    web.add(
        "GET", "https://rebind.example.com/", httpx.Response(200, headers={"content-type": "image/png"}, content=PNG)
    )
    assert _image(client, "https://rebind.example.com/x.png").status_code == 200
    assert lookups == ["rebind.example.com"]
    (request,) = web.requests
    assert request.url.host == "93.184.216.34"
    assert request.headers["host"] == "rebind.example.com"


def test_image_proxy_checks_and_pins_every_redirect_hop(client, web, public_dns):
    public_dns["third.example.net"] = ["198.51.100.7"]  # TEST-NET-2 is not global, so this hop is refused
    web.add(
        "GET", "https://cdn.example.com/a", httpx.Response(302, headers={"location": "http://img.example.org:8080/b"})
    )
    web.add(
        "GET", "http://img.example.org:8080/b", httpx.Response(302, headers={"location": "https://third.example.net/c"})
    )
    response = _image(client, "https://cdn.example.com/a")
    assert response.json()["error"]["code"] == "image_blocked"
    first, second = web.requests
    assert (first.url.host, first.headers["host"]) == ("93.184.216.34", "cdn.example.com")
    assert (second.url.host, second.url.port) == ("2606:2800:220:1::1", 8080)
    assert second.headers["host"] == "img.example.org:8080"
    assert "sni_hostname" not in second.extensions  # plain http: no TLS


def test_image_proxy_refuses_when_peer_is_not_the_vetted_ip(client, web, public_dns):
    class Stream:
        def get_extra_info(self, name):
            return ("10.0.0.9", 443) if name == "server_addr" else None

    web.add(
        "GET",
        "https://cdn.example.com/a",
        httpx.Response(
            200, headers={"content-type": "image/png"}, content=PNG, extensions={"network_stream": Stream()}
        ),
    )
    response = _image(client, "https://cdn.example.com/a")
    assert response.status_code == 400
    assert response.json()["error"]["code"] == "image_blocked"


@pytest.mark.parametrize(
    "address",
    ["64:ff9b::a00:1", "64:ff9b::7f00:1", "2002:7f00:1::1", "2002:a9fe:a9fe::1", "::ffff:10.0.0.1", "fd00::1"],
)
def test_ipv6_forms_embedding_private_ipv4_are_blocked(address):
    assert sources._blocked_ip(address)


@pytest.mark.parametrize("address", ["93.184.216.34", "2606:2800:220:1::1", "::ffff:93.184.216.34"])
def test_public_addresses_are_allowed(address):
    assert not sources._blocked_ip(address)


def test_pinned_fetch_over_a_real_socket_uses_host_header_and_skips_dns(monkeypatch):
    """End to end through httpx: the connection goes to the pinned address and the name in the URL
    is never looked up, so DNS can't be rebound between the check and the connect."""
    import socket
    import threading
    from http.server import BaseHTTPRequestHandler, HTTPServer

    from app.routers import _http

    seen: dict[str, str] = {}

    class Handler(BaseHTTPRequestHandler):
        def do_GET(self):
            seen["host"] = self.headers["Host"]
            seen["path"] = self.path
            self.send_response(200)
            self.send_header("Content-Type", "image/png")
            self.send_header("Content-Length", str(len(PNG)))
            self.end_headers()
            self.wfile.write(PNG)

        def log_message(self, *args):
            pass

    server = HTTPServer(("127.0.0.1", 0), Handler)
    port = server.server_address[1]
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    real_getaddrinfo = socket.getaddrinfo

    def no_lookup_for_test_name(host, *args, **kwargs):
        if "rebind.invalid" in str(host):
            raise AssertionError("the pinned host name must not be resolved again")
        return real_getaddrinfo(host, *args, **kwargs)

    monkeypatch.setattr(socket, "getaddrinfo", no_lookup_for_test_name)
    try:
        fetched = _http.fetch_limited(
            f"http://rebind.invalid:{port}/img.png?x=1", check_hop=lambda url: "127.0.0.1", max_bytes=1024
        )
    finally:
        server.shutdown()
        server.server_close()
    assert fetched.status == 200
    assert fetched.body == PNG
    assert seen == {"host": f"rebind.invalid:{port}", "path": "/img.png?x=1"}


def test_pinned_request_keeps_https_name_for_sni():
    from app.routers import _http

    url, headers, extensions = _http.pinned_request("https://Cdn.Example.com:8443/a?b=1", "2606:2800:220:1::1")
    assert str(url) == "https://[2606:2800:220:1::1]:8443/a?b=1"
    assert headers == {"Host": "cdn.example.com:8443"}
    assert extensions == {"sni_hostname": "cdn.example.com"}


def test_image_proxy_content_type_must_be_image(client, web, public_dns):
    web.add("GET", "https://cdn.example.com/a", httpx.Response(200, headers={"content-type": "text/html"}, content=PNG))
    response = _image(client, "https://cdn.example.com/a")
    assert response.status_code == 415
    assert response.json()["error"] == {"code": "unsupported_image", "message": "Use PNG, JPEG or WebP image links."}


def test_image_proxy_magic_bytes_must_match(client, web, public_dns):
    web.add(
        "GET",
        "https://cdn.example.com/a",
        httpx.Response(200, headers={"content-type": "image/png"}, content=b"<svg/>"),
    )
    assert _image(client, "https://cdn.example.com/a").status_code == 415


def test_image_proxy_rejects_gif(client, web, public_dns):
    web.add(
        "GET",
        "https://cdn.example.com/a",
        httpx.Response(200, headers={"content-type": "image/gif"}, content=b"GIF89a"),
    )
    assert _image(client, "https://cdn.example.com/a").status_code == 415


def test_image_proxy_size_limit(make_client, web, public_dns):
    client = make_client(IMAGE_MAX_MB="0.001")
    web.add(
        "GET",
        "https://cdn.example.com/a",
        httpx.Response(200, headers={"content-type": "image/png"}, content=PNG * 100),
    )
    response = _image(client, "https://cdn.example.com/a")
    assert response.status_code == 413
    assert response.json()["error"]["code"] == "image_too_large"


@pytest.mark.parametrize("reply", [httpx.Response(404), "timeout"])
def test_image_proxy_upstream_failure(client, web, public_dns, reply):
    def timeout(request):
        raise httpx.ConnectTimeout("slow", request=request)

    web.add("GET", "https://cdn.example.com/a", timeout if reply == "timeout" else reply)
    response = _image(client, "https://cdn.example.com/a")
    assert response.status_code == 502
    error = response.json()["error"]
    assert error["code"] == "image_unavailable"
    assert "opens in a browser" in error["message"]


def test_image_proxy_unknown_host(client, web, public_dns):
    assert _image(client, "https://nowhere.example.net/a.png").status_code == 502


def test_image_proxy_requires_user(client):
    assert client.post("/v1/sources/image", json={"url": "https://cdn.example.com/a"}).status_code == 401


# ---------------------------------------------------------------------------
# Google (connected)
# ---------------------------------------------------------------------------

SHEETS = "https://sheets.googleapis.com/v4/spreadsheets"


def test_google_files_requires_connection(connectors):
    response = connectors.get("/v1/sources/google/files", headers=USER)
    assert response.status_code == 401
    assert response.json()["error"]["code"] == "not_connected"


def test_google_files_lists_spreadsheets(connectors, web):
    store_token(USER["X-User-Id"], "google")
    web.add(
        "GET",
        "https://www.googleapis.com/drive/v3/files",
        httpx.Response(
            200, json={"files": [{"id": "abc", "name": "Products", "modifiedTime": "2026-12-01T10:00:00Z"}]}
        ),
    )
    response = connectors.get("/v1/sources/google/files", headers=USER)
    assert response.status_code == 200
    assert response.json() == {"files": [{"id": "abc", "name": "Products", "modified": "2026-12-01T10:00:00Z"}]}
    request = web.requests[0]
    assert request.headers["authorization"] == "Bearer access-1"
    assert "mimeType='application/vnd.google-apps.spreadsheet'" in request.url.params["q"]
    assert request.url.params["orderBy"] == "modifiedTime desc"
    assert request.url.params["pageSize"] == "50"


def test_google_read_pads_rows_and_names_columns(connectors, web):
    store_token(USER["X-User-Id"], "google")
    web.add(
        "GET",
        f"{SHEETS}/{SHEET}",
        httpx.Response(
            200,
            json={
                "properties": {"title": "Catalog"},
                "sheets": [{"properties": {"title": "Main"}}, {"properties": {"title": "Q4 'sale'"}}],
            },
        ),
    )
    web.add(
        "GET",
        f"{SHEETS}/{SHEET}/values/",
        httpx.Response(
            200,
            json={"values": [["product_name", "price", ""], ["Lamp", "$79"], ["Chair"], ["Desk", "$120", "x", "y"]]},
        ),
    )
    response = connectors.post(
        "/v1/sources/google/read",
        json={"spreadsheet": f"https://docs.google.com/spreadsheets/d/{SHEET}/edit#gid=0", "sheet": "Q4 'sale'"},
        headers=USER,
    )
    assert response.status_code == 200
    data = response.json()
    assert data["title"] == "Catalog"
    assert data["sheets"] == ["Main", "Q4 'sale'"]
    assert data["sheet"] == "Q4 'sale'"
    assert data["columns"] == ["product_name", "price", "Column 3", "Column 4"]
    assert data["rows"] == [["Lamp", "$79", "", ""], ["Chair", "", "", ""], ["Desk", "$120", "x", "y"]]
    values_request = web.requests[1]
    assert values_request.url.raw_path.startswith(
        f"/v4/spreadsheets/{SHEET}/values/%27Q4%20%27%27sale%27%27%27".encode()
    )
    assert values_request.url.params["valueRenderOption"] == "FORMATTED_VALUE"


def test_google_read_defaults_to_first_sheet_and_caps_rows(connectors, web):
    store_token(USER["X-User-Id"], "google")
    web.add(
        "GET",
        f"{SHEETS}/{SHEET}",
        httpx.Response(200, json={"properties": {"title": "T"}, "sheets": [{"properties": {"title": "A"}}]}),
    )
    values = [["n"]] + [[str(i)] for i in range(1500)]
    web.add("GET", f"{SHEETS}/{SHEET}/values/", httpx.Response(200, json={"values": values}))
    data = connectors.post("/v1/sources/google/read", json={"spreadsheet": SHEET, "sheet": None}, headers=USER).json()
    assert data["sheet"] == "A"
    assert len(data["rows"]) == 1000


@pytest.mark.parametrize("status", [403, 404])
def test_google_read_no_access(connectors, web, status):
    store_token(USER["X-User-Id"], "google")
    web.add("GET", f"{SHEETS}/{SHEET}", httpx.Response(status))
    response = connectors.post("/v1/sources/google/read", json={"spreadsheet": SHEET}, headers=USER)
    assert response.status_code == 400
    error = response.json()["error"]
    assert error["code"] == "sheet_no_access"
    assert "Pick a spreadsheet" in error["message"]


def test_google_read_unknown_tab(connectors, web):
    store_token(USER["X-User-Id"], "google")
    web.add(
        "GET",
        f"{SHEETS}/{SHEET}",
        httpx.Response(200, json={"properties": {"title": "T"}, "sheets": [{"properties": {"title": "A"}}]}),
    )
    response = connectors.post("/v1/sources/google/read", json={"spreadsheet": SHEET, "sheet": "B"}, headers=USER)
    assert response.json()["error"]["code"] == "sheet_not_found"


def test_google_read_bad_spreadsheet_value(connectors):
    store_token(USER["X-User-Id"], "google")
    response = connectors.post("/v1/sources/google/read", json={"spreadsheet": "../etc"}, headers=USER)
    assert response.status_code == 400


def test_google_401_means_reconnect(connectors, web):
    store_token(USER["X-User-Id"], "google")
    web.add("GET", "https://www.googleapis.com/drive/v3/files", httpx.Response(401))
    assert connectors.get("/v1/sources/google/files", headers=USER).json()["error"]["code"] == "not_connected"


def test_table_from_values_empty():
    assert table_from_values([]) == ([], [])


# ---------------------------------------------------------------------------
# HubSpot
# ---------------------------------------------------------------------------

HUB = "https://api.hubapi.com"


def test_hubspot_requires_connection(connectors):
    response = connectors.get("/v1/sources/hubspot/properties?object=contacts", headers=USER)
    assert response.status_code == 401
    assert response.json()["error"]["code"] == "not_connected"
    response = connectors.post(
        "/v1/sources/hubspot/read", json={"object": "deals", "properties": ["dealname"]}, headers=USER
    )
    assert response.json()["error"]["code"] == "not_connected"


def test_hubspot_properties_filters_hidden_and_sorts(connectors, web):
    store_token(USER["X-User-Id"], "hubspot")
    web.add(
        "GET",
        f"{HUB}/crm/v3/properties/contacts",
        httpx.Response(
            200,
            json={
                "results": [
                    {"name": "lastname", "label": "Last name", "type": "string", "hidden": False},
                    {"name": "secret", "label": "Internal", "type": "string", "hidden": True},
                    {"name": "email", "label": "Email", "type": "string"},
                ]
            },
        ),
    )
    response = connectors.get("/v1/sources/hubspot/properties", params={"object": "contacts"}, headers=USER)
    assert response.status_code == 200
    assert response.json() == {
        "properties": [
            {"name": "email", "label": "Email", "type": "string"},
            {"name": "lastname", "label": "Last name", "type": "string"},
        ]
    }


def test_hubspot_properties_rejects_unknown_object(connectors):
    assert connectors.get("/v1/sources/hubspot/properties?object=tickets", headers=USER).status_code == 422


def test_hubspot_read_paginates_until_limit(connectors, web):
    store_token(USER["X-User-Id"], "hubspot")

    def page(request):
        after = int(request.url.params.get("after", "0"))
        limit = int(request.url.params["limit"])
        results = [
            {"id": str(i), "properties": {"name": f"Co {i}", "domain": None}} for i in range(after, after + limit)
        ]
        return httpx.Response(200, json={"results": results, "paging": {"next": {"after": str(after + limit)}}})

    web.add("GET", f"{HUB}/crm/v3/objects/companies", page)
    response = connectors.post(
        "/v1/sources/hubspot/read",
        json={"object": "companies", "properties": ["name", "domain"], "limit": 250},
        headers=USER,
    )
    assert response.status_code == 200
    data = response.json()
    assert data["columns"] == ["name", "domain"]
    assert len(data["rows"]) == 250
    assert data["rows"][0] == ["Co 0", ""]
    assert data["rows"][249] == ["Co 249", ""]
    limits = [r.url.params["limit"] for r in web.requests]
    assert limits == ["100", "100", "50"]
    assert web.requests[0].url.params["properties"] == "name,domain"
    assert "after" not in web.requests[0].url.params


def test_hubspot_read_stops_without_next_page(connectors, web):
    store_token(USER["X-User-Id"], "hubspot")
    web.add(
        "GET",
        f"{HUB}/crm/v3/objects/deals",
        httpx.Response(200, json={"results": [{"properties": {"dealname": "Big", "amount": "100"}}]}),
    )
    data = connectors.post(
        "/v1/sources/hubspot/read", json={"object": "deals", "properties": ["dealname", "amount"]}, headers=USER
    ).json()
    assert data == {"columns": ["dealname", "amount"], "rows": [["Big", "100"]]}


@pytest.mark.parametrize(
    "body",
    [
        {"object": "deals", "properties": []},
        {"object": "deals", "properties": [f"p{i}" for i in range(31)]},
        {"object": "deals", "properties": ["a"], "limit": 501},
        {"object": "tickets", "properties": ["a"]},
        {"object": "deals", "properties": ["bad name"]},
    ],
)
def test_hubspot_read_validation(connectors, body):
    assert connectors.post("/v1/sources/hubspot/read", json=body, headers=USER).status_code == 422
