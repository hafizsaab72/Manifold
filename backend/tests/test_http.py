from tests.conftest import ORIGIN, USER

SHORTEN = "/v1/copy/shorten"
BODY = {"items": [{"id": "a", "text": "hello", "max_chars": 20}]}


def test_cors_preflight_allowed_origin(client):
    response = client.options(
        SHORTEN,
        headers={
            "Origin": ORIGIN,
            "Access-Control-Request-Method": "POST",
            "Access-Control-Request-Headers": "content-type,x-user-id",
        },
    )
    assert response.status_code == 200
    assert response.headers["access-control-allow-origin"] == ORIGIN
    assert "x-user-id" in response.headers["access-control-allow-headers"].lower()


def test_cors_rejects_unknown_origin(client):
    response = client.get("/health", headers={"Origin": "https://evil.example.com"})
    assert "access-control-allow-origin" not in response.headers


def test_cors_multiple_origins(make_client):
    addon = "https://abc123.wxp.adobe-addons.com"
    client = make_client(ALLOWED_ORIGINS=f"{addon}, {ORIGIN}")
    response = client.get("/health", headers={"Origin": addon})
    assert response.headers["access-control-allow-origin"] == addon


def test_error_responses_keep_cors_headers(make_client):
    client = make_client(DAILY_QUOTA="0")
    response = client.post(SHORTEN, json=BODY, headers={**USER, "Origin": ORIGIN})
    assert response.status_code == 429
    assert response.headers["access-control-allow-origin"] == ORIGIN


def test_body_size_limit(make_client):
    client = make_client(MAX_UPLOAD_MB="0.001")  # ~1 KB
    response = client.post(
        SHORTEN, json={"items": [{"id": "a", "text": "x" * 1900, "max_chars": 20}]}, headers={**USER, "Origin": ORIGIN}
    )
    assert response.status_code == 413
    assert response.json()["error"]["code"] == "payload_too_large"
    assert response.headers["access-control-allow-origin"] == ORIGIN


def test_corp_header_present(client):
    assert client.get("/health").headers["cross-origin-resource-policy"] == "cross-origin"


def test_unhandled_error_is_json_500_with_cors(make_client):
    from app.llm import register_mock, unregister_mock

    def boom(req):
        raise RuntimeError("boom")

    register_mock("copy.shorten", boom)
    try:
        client = make_client()
        client.__dict__["raise_server_exceptions"] = False
        response = client.post(SHORTEN, json=BODY, headers={**USER, "Origin": ORIGIN})
    finally:
        from app.routers.copy import TASK, _mock

        unregister_mock(TASK)
        register_mock(TASK, _mock)
    assert response.status_code == 500
    assert response.json()["error"]["code"] == "internal_error"
    assert response.headers["access-control-allow-origin"] == ORIGIN
