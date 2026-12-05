"""Per-user rate guard (app/ratelimit.py)."""

import httpx
import pytest

from app import ratelimit
from app.errors import AppError
from app.routers import sources
from tests.conftest import USER

PNG = b"\x89PNG\r\n\x1a\n" + b"\x00" * 16
SHEET = "https://docs.google.com/spreadsheets/d/1AbCdEfGhIjKlMnOpQrStUvWxYz0123456789/edit"


def test_window_slides(make_client):
    make_client(RATE_LIMIT_PER_MINUTE="2")
    ratelimit.check_rate("u", now=100.0)
    ratelimit.check_rate("u", now=110.0)
    with pytest.raises(AppError) as info:
        ratelimit.check_rate("u", now=120.0)
    assert info.value.status == 429
    assert info.value.code == "rate_limited"
    ratelimit.check_rate("u", now=161.0)  # the first hit left the 60 s window


def test_zero_turns_it_off(make_client):
    make_client(RATE_LIMIT_PER_MINUTE="0")
    for i in range(500):
        ratelimit.check_rate("u", now=float(i) / 1000)


def test_users_and_buckets_are_separate(make_client):
    make_client(RATE_LIMIT_PER_MINUTE="1")
    ratelimit.check_rate("a", now=1.0)
    ratelimit.check_rate("b", now=1.0)
    ratelimit.check_rate("a", now=1.0, bucket="image", limit=1)
    with pytest.raises(AppError):
        ratelimit.check_rate("a", now=2.0)


def test_sheet_fetch_is_guarded(make_client, web):
    client = make_client(RATE_LIMIT_PER_MINUTE="2")
    web.add(
        "GET", "https://docs.google.com/", httpx.Response(200, headers={"content-type": "text/csv"}, content=b"a\n1")
    )
    codes = [client.post("/v1/sources/fetch", json={"url": SHEET}, headers=USER).status_code for _ in range(3)]
    assert codes == [200, 200, 429]
    assert client.post("/v1/sources/fetch", json={"url": SHEET}, headers={"X-User-Id": "other"}).status_code == 200


def test_connector_endpoints_are_guarded(connectors):
    from app.config import get_settings

    get_settings().rate_limit_per_minute = 1
    first = connectors.post("/v1/oauth/google/picker-session", headers=USER)
    assert first.status_code == 401  # not connected, but the request still counts
    assert connectors.post("/v1/oauth/google/picker-session", headers=USER).status_code == 429
    assert connectors.post("/v1/oauth/google/disconnect", headers=USER).status_code == 429
    assert connectors.get("/v1/sources/google/files", headers=USER).status_code == 429


def test_image_proxy_has_its_own_budget(make_client, web, monkeypatch):
    client = make_client(RATE_LIMIT_PER_MINUTE="1", IMAGE_RATE_LIMIT_PER_MINUTE="3")
    monkeypatch.setattr(sources, "_resolve", lambda host: ["93.184.216.34"])
    web.add("GET", "https://cdn.example.com/", httpx.Response(200, headers={"content-type": "image/png"}, content=PNG))
    codes = [
        client.post("/v1/sources/image", json={"url": f"https://cdn.example.com/{i}.png"}, headers=USER).status_code
        for i in range(4)
    ]
    assert codes == [200, 200, 200, 429]


def test_nosniff_on_every_response(client):
    assert client.get("/health").headers["x-content-type-options"] == "nosniff"
    assert client.get("/v1/usage").headers["x-content-type-options"] == "nosniff"  # 401 error body too
