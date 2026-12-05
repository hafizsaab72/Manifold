import json
import time
from urllib.parse import parse_qs

import httpx
import pytest
from sqlalchemy import select, update

from app.routers._models import oauth_tokens, picker_sessions
from app.routers.oauth import script_json
from app.store import engine
from tests.conftest import USER, store_token

REDIRECT = "https://new.express.adobe.com/static/oauth-redirect.html"
GOOGLE_TOKEN = "https://oauth2.googleapis.com/token"
HUBSPOT_TOKEN = "https://api.hubapi.com/oauth/v1/token"
OTHER = {"X-User-Id": "someone-else"}


def _token_row(user_id=USER["X-User-Id"], provider="google"):
    with engine().connect() as conn:
        return conn.execute(
            select(oauth_tokens).where(oauth_tokens.c.user_id == user_id, oauth_tokens.c.provider == provider)
        ).first()


def _exchange(client, provider="google", **overrides):
    body = {"code": "auth-code", "code_verifier": "v" * 43, "redirect_uri": REDIRECT, **overrides}
    return client.post(f"/v1/oauth/{provider}/exchange", json=body, headers=USER)


# ---------------------------------------------------------------------------
# Providers
# ---------------------------------------------------------------------------


def test_providers_not_configured_without_env(client):
    response = client.get("/v1/oauth/providers")  # no X-User-Id needed
    assert response.status_code == 200
    data = response.json()
    assert data["google"] == {
        "configured": False,
        "client_id": None,
        "authorization_url": "https://accounts.google.com/o/oauth2/v2/auth",
        "scope": "https://www.googleapis.com/auth/drive.file",
        "picker": False,
    }
    assert data["hubspot"] == {
        "configured": False,
        "client_id": None,
        "authorization_url": "https://app.hubspot.com/oauth/authorize",
        "scope": "crm.objects.contacts.read crm.objects.companies.read crm.objects.deals.read",
    }


def test_providers_need_encryption_key(make_client):
    client = make_client(GOOGLE_CLIENT_ID="id", GOOGLE_CLIENT_SECRET="secret", GOOGLE_API_KEY="k")
    assert client.get("/v1/oauth/providers").json()["google"]["configured"] is False


def test_providers_reject_invalid_encryption_key(make_client):
    client = make_client(TOKEN_ENCRYPTION_KEY="not-a-fernet-key", HUBSPOT_CLIENT_ID="id", HUBSPOT_CLIENT_SECRET="s")
    assert client.get("/v1/oauth/providers").json()["hubspot"]["configured"] is False


def test_providers_configured(connectors):
    data = connectors.get("/v1/oauth/providers").json()
    assert data["google"]["configured"] is True
    assert data["google"]["client_id"] == "gid.apps.googleusercontent.com"
    assert data["google"]["picker"] is True
    assert data["hubspot"]["configured"] is True
    assert data["hubspot"]["client_id"] == "hub-id"


def test_picker_needs_api_key(make_client, fernet_key):
    client = make_client(TOKEN_ENCRYPTION_KEY=fernet_key, GOOGLE_CLIENT_ID="id", GOOGLE_CLIENT_SECRET="s")
    google = client.get("/v1/oauth/providers").json()["google"]
    assert google["configured"] is True and google["picker"] is False


# ---------------------------------------------------------------------------
# Exchange, status, disconnect
# ---------------------------------------------------------------------------


def test_status_requires_user(connectors):
    assert connectors.get("/v1/oauth/status").status_code == 401


def test_google_exchange_stores_encrypted_token(connectors, web):
    web.add(
        "POST",
        GOOGLE_TOKEN,
        httpx.Response(
            200, json={"access_token": "ya29.secret-access", "refresh_token": "1//secret-refresh", "expires_in": 3599}
        ),
    )
    response = _exchange(connectors)
    assert response.status_code == 200
    assert response.json() == {"connected": True, "account": None}

    sent = parse_qs(web.requests[0].content.decode())
    assert sent["grant_type"] == ["authorization_code"]
    assert sent["code"] == ["auth-code"]
    assert sent["code_verifier"] == ["v" * 43]
    assert sent["client_id"] == ["gid.apps.googleusercontent.com"]
    assert sent["client_secret"] == ["gsecret"]
    assert sent["redirect_uri"] == [REDIRECT]

    row = _token_row()
    assert "ya29.secret-access" not in row.token_enc
    assert "secret-refresh" not in row.token_enc
    assert connectors.get("/v1/oauth/status", headers=USER).json() == {
        "google": {"connected": True, "account": None},
        "hubspot": {"connected": False, "account": None},
    }


def test_hubspot_exchange_reads_account(connectors, web):
    web.add(
        "POST",
        HUBSPOT_TOKEN,
        httpx.Response(200, json={"access_token": "hub-access", "refresh_token": "hub-refresh", "expires_in": 1800}),
    )
    web.add(
        "GET",
        "https://api.hubapi.com/oauth/v1/access-tokens/hub-access",
        httpx.Response(200, json={"hub_domain": "acme.hubspot.com", "hub_id": 1}),
    )
    response = _exchange(connectors, "hubspot", redirect_uri="https://express.adobe.com/static/oauth-redirect.html")
    assert response.json() == {"connected": True, "account": "acme.hubspot.com"}
    sent = parse_qs(web.requests[0].content.decode())
    assert sent["code_verifier"] == ["v" * 43]
    assert sent["client_secret"] == ["hub-secret"]
    status = connectors.get("/v1/oauth/status", headers=USER).json()
    assert status["hubspot"] == {"connected": True, "account": "acme.hubspot.com"}


def test_hubspot_account_lookup_is_best_effort(connectors, web):
    web.add("POST", HUBSPOT_TOKEN, httpx.Response(200, json={"access_token": "hub-access", "expires_in": 1800}))
    web.add("GET", "https://api.hubapi.com/oauth/v1/access-tokens/", httpx.Response(500))
    assert _exchange(connectors, "hubspot").json() == {"connected": True, "account": None}


def test_exchange_failure(connectors, web):
    web.add("POST", GOOGLE_TOKEN, httpx.Response(400, json={"error": "invalid_grant"}))
    response = _exchange(connectors)
    assert response.status_code == 400
    assert response.json()["error"] == {"code": "oauth_failed", "message": "Sign-in didn't complete. Please try again."}
    assert _token_row() is None


def test_exchange_rejects_unknown_redirect(connectors, web):
    response = _exchange(connectors, redirect_uri="https://evil.example.com/cb")
    assert response.status_code == 400
    assert response.json()["error"]["code"] == "invalid_redirect"
    assert web.requests == []


def test_exchange_not_configured(client):
    response = _exchange(client)
    assert response.status_code == 400
    assert response.json()["error"]["code"] == "not_configured"


def test_exchange_unknown_provider(connectors):
    assert _exchange(connectors, "dropbox").status_code == 404


def test_exchange_requires_user(connectors):
    body = {"code": "c", "code_verifier": "v", "redirect_uri": REDIRECT}
    assert connectors.post("/v1/oauth/google/exchange", json=body).status_code == 401


def test_disconnect_deletes_and_revokes(connectors, web):
    store_token(USER["X-User-Id"], "google")
    web.add("POST", "https://oauth2.googleapis.com/revoke", httpx.Response(200))
    response = connectors.post("/v1/oauth/google/disconnect", headers=USER)
    assert response.json() == {"connected": False}
    assert _token_row() is None
    assert "token" not in web.requests[0].url.params  # never in a query string (it would reach access logs)
    assert parse_qs(web.requests[0].content.decode())["token"] == ["refresh-1"]


def test_disconnect_hubspot_deletes_refresh_token(connectors, web):
    store_token(USER["X-User-Id"], "hubspot")
    web.add("DELETE", "https://api.hubapi.com/oauth/v1/refresh-tokens/refresh-1", httpx.Response(204))
    assert connectors.post("/v1/oauth/hubspot/disconnect", headers=USER).json() == {"connected": False}
    assert _token_row(provider="hubspot") is None
    assert len(web.calls("https://api.hubapi.com/oauth/v1/refresh-tokens/refresh-1")) == 1


def test_outbound_request_urls_are_not_logged(connectors, web, caplog):
    import logging

    store_token(USER["X-User-Id"], "hubspot", access="secret-access-token")
    web.add("DELETE", "https://api.hubapi.com/oauth/v1/refresh-tokens/", httpx.Response(204))
    with caplog.at_level(logging.INFO):
        connectors.post("/v1/oauth/hubspot/disconnect", headers=USER)
    assert logging.getLogger("httpx").getEffectiveLevel() >= logging.WARNING
    assert "refresh-1" not in caplog.text and "secret-access-token" not in caplog.text


def test_disconnect_ignores_revoke_failure(connectors, web):
    store_token(USER["X-User-Id"], "google")

    def down(request):
        raise httpx.ConnectError("down", request=request)

    web.add("POST", "https://oauth2.googleapis.com/revoke", down)
    assert connectors.post("/v1/oauth/google/disconnect", headers=USER).json() == {"connected": False}


def test_disconnect_hubspot_without_token(connectors, web):
    assert connectors.post("/v1/oauth/hubspot/disconnect", headers=USER).json() == {"connected": False}
    assert web.requests == []


# ---------------------------------------------------------------------------
# Refresh
# ---------------------------------------------------------------------------


def test_expired_google_token_is_refreshed(connectors, web):
    store_token(USER["X-User-Id"], "google", access="old-access", expires_in=10)
    web.add("POST", GOOGLE_TOKEN, httpx.Response(200, json={"access_token": "new-access", "expires_in": 3600}))
    web.add("GET", "https://www.googleapis.com/drive/v3/files", httpx.Response(200, json={"files": []}))
    assert connectors.get("/v1/sources/google/files", headers=USER).status_code == 200

    sent = parse_qs(web.requests[0].content.decode())
    assert sent["grant_type"] == ["refresh_token"]
    assert sent["refresh_token"] == ["refresh-1"]
    assert web.requests[1].headers["authorization"] == "Bearer new-access"

    from app.routers._tokens import load_tokens

    token, _ = load_tokens(USER["X-User-Id"], "google")
    assert token["access_token"] == "new-access"
    assert token["refresh_token"] == "refresh-1"  # kept when Google doesn't send a new one
    assert token["expires_at"] > time.time() + 3000


def test_expired_hubspot_token_is_refreshed(connectors, web):
    store_token(USER["X-User-Id"], "hubspot", access="old", expires_in=-5)
    web.add(
        "POST",
        HUBSPOT_TOKEN,
        httpx.Response(200, json={"access_token": "fresh", "refresh_token": "r2", "expires_in": 1800}),
    )
    web.add("GET", "https://api.hubapi.com/crm/v3/properties/deals", httpx.Response(200, json={"results": []}))
    assert connectors.get("/v1/sources/hubspot/properties?object=deals", headers=USER).status_code == 200
    sent = parse_qs(web.requests[0].content.decode())
    assert sent["client_id"] == ["hub-id"] and sent["client_secret"] == ["hub-secret"]
    assert web.requests[1].headers["authorization"] == "Bearer fresh"


def test_failed_refresh_means_not_connected(connectors, web):
    store_token(USER["X-User-Id"], "google", expires_in=0)
    web.add("POST", GOOGLE_TOKEN, httpx.Response(400, json={"error": "invalid_grant"}))
    response = connectors.get("/v1/sources/google/files", headers=USER)
    assert response.status_code == 401
    assert response.json()["error"] == {"code": "not_connected", "message": "Sign in again to reconnect."}


def test_token_unreadable_after_key_change(connectors, make_client, web):
    store_token(USER["X-User-Id"], "google")
    from cryptography.fernet import Fernet

    other = make_client(
        TOKEN_ENCRYPTION_KEY=Fernet.generate_key().decode(), GOOGLE_CLIENT_ID="id", GOOGLE_CLIENT_SECRET="s"
    )
    assert other.get("/v1/oauth/status", headers=USER).json()["google"]["connected"] is False


# ---------------------------------------------------------------------------
# Google Picker
# ---------------------------------------------------------------------------


def test_picker_session_flow(connectors, web):
    store_token(USER["X-User-Id"], "google", access="ya29.picker</script>token")
    created = connectors.post("/v1/oauth/google/picker-session", headers=USER)
    assert created.status_code == 200
    session_id = created.json()["session_id"]
    assert created.json()["url"] == f"https://api.example.com/v1/oauth/google/picker?session={session_id}"

    poll = connectors.get(f"/v1/oauth/google/picker-session/{session_id}", headers=USER)
    assert poll.json() == {"status": "pending", "file_id": None, "file_name": None}

    page = connectors.get("/v1/oauth/google/picker", params={"session": session_id})  # no X-User-Id
    assert page.status_code == 200
    assert page.headers["content-type"].startswith("text/html")
    assert page.headers["cache-control"] == "no-store"
    html = page.text
    assert "<title>Choose a spreadsheet - Manifold</title>" in html
    assert "https://apis.google.com/js/api.js" in html
    assert "prefers-color-scheme: dark" in html
    assert '"ya29.picker<\\/script>token"' in html  # JSON-escaped, cannot close the <script>
    assert "picker</script>token" not in html
    assert '"developerKey": "browser-key"' in html
    assert '"appId": "123456"' in html
    assert json.dumps(session_id) in html
    assert "return to Adobe Express" in html

    result = connectors.post(
        "/v1/oauth/google/picker-result",
        json={"session": session_id, "file_id": "1AbC_d-9", "file_name": "Spring catalog"},
    )
    assert result.json() == {"ok": True}

    assert connectors.get(f"/v1/oauth/google/picker-session/{session_id}", headers=OTHER).status_code == 404

    poll = connectors.get(f"/v1/oauth/google/picker-session/{session_id}", headers=USER)
    assert poll.json() == {"status": "picked", "file_id": "1AbC_d-9", "file_name": "Spring catalog"}
    # Collected: the row is gone, so the choice (and the spreadsheet name) isn't kept.
    assert connectors.get(f"/v1/oauth/google/picker-session/{session_id}", headers=USER).status_code == 404
    with engine().connect() as conn:
        assert conn.execute(select(picker_sessions).where(picker_sessions.c.id == session_id)).first() is None


def _new_picker_session(client) -> str:
    store_token(USER["X-User-Id"], "google", access="ya29.secret")
    return client.post("/v1/oauth/google/picker-session", headers=USER).json()["session_id"]


def test_picker_page_is_single_use(connectors):
    session_id = _new_picker_session(connectors)
    first = connectors.get("/v1/oauth/google/picker", params={"session": session_id})
    assert first.status_code == 200 and "ya29.secret" in first.text
    again = connectors.get("/v1/oauth/google/picker", params={"session": session_id})
    assert again.status_code == 410
    assert "ya29.secret" not in again.text
    assert "already used" in again.text


def test_picker_page_security_headers(connectors):
    session_id = _new_picker_session(connectors)
    page = connectors.get("/v1/oauth/google/picker", params={"session": session_id})
    assert page.headers["x-frame-options"] == "DENY"
    assert page.headers["referrer-policy"] == "no-referrer"
    csp = page.headers["content-security-policy"]
    for directive in ("frame-ancestors 'none'", "base-uri 'none'", "object-src 'none'", "form-action 'none'"):
        assert directive in csp


def test_picker_result_needs_opened_page_and_is_accepted_once(connectors):
    session_id = _new_picker_session(connectors)
    body = {"session": session_id, "file_id": "first", "file_name": "A"}
    # Before the popup page was served, a result is refused.
    assert connectors.post("/v1/oauth/google/picker-result", json=body).status_code == 404
    connectors.get("/v1/oauth/google/picker", params={"session": session_id})
    assert connectors.post("/v1/oauth/google/picker-result", json=body).status_code == 200
    second = {"session": session_id, "file_id": "attacker", "file_name": "B"}
    assert connectors.post("/v1/oauth/google/picker-result", json=second).status_code == 404
    poll = connectors.get(f"/v1/oauth/google/picker-session/{session_id}", headers=USER).json()
    assert poll["file_id"] == "first"


def test_picker_page_escapes_message_and_rejects_script_in_session(connectors):
    page = connectors.get("/v1/oauth/google/picker", params={"session": "<script>alert(1)</script>"})
    assert page.status_code == 404
    assert "<script>alert(1)" not in page.text


def test_old_picker_sessions_are_purged(connectors):
    session_id = _new_picker_session(connectors)
    with engine().begin() as conn:
        conn.execute(
            update(picker_sessions)
            .where(picker_sessions.c.id == session_id)
            .values(created_at=time.time() - 25 * 60 * 60)
        )
    _new_picker_session(connectors)
    with engine().connect() as conn:
        assert conn.execute(select(picker_sessions).where(picker_sessions.c.id == session_id)).first() is None


def test_picker_session_requires_connection(connectors):
    response = connectors.post("/v1/oauth/google/picker-session", headers=USER)
    assert response.status_code == 401
    assert response.json()["error"]["code"] == "not_connected"


def test_picker_session_unavailable_without_api_key(make_client, fernet_key):
    client = make_client(TOKEN_ENCRYPTION_KEY=fernet_key, GOOGLE_CLIENT_ID="id", GOOGLE_CLIENT_SECRET="s")
    response = client.post("/v1/oauth/google/picker-session", headers=USER)
    assert response.status_code == 400
    assert response.json()["error"]["code"] == "picker_unavailable"


def test_picker_page_unknown_session(connectors):
    response = connectors.get("/v1/oauth/google/picker", params={"session": "nope"})
    assert response.status_code == 404
    assert "text/html" in response.headers["content-type"]
    assert "expired" in response.text


def test_picker_expiry(connectors):
    store_token(USER["X-User-Id"], "google")
    session_id = connectors.post("/v1/oauth/google/picker-session", headers=USER).json()["session_id"]
    with engine().begin() as conn:
        conn.execute(
            update(picker_sessions).where(picker_sessions.c.id == session_id).values(created_at=time.time() - 16 * 60)
        )
    poll = connectors.get(f"/v1/oauth/google/picker-session/{session_id}", headers=USER)
    assert poll.json()["status"] == "expired"
    assert connectors.get("/v1/oauth/google/picker", params={"session": session_id}).status_code == 404
    result = connectors.post(
        "/v1/oauth/google/picker-result", json={"session": session_id, "file_id": "x", "file_name": ""}
    )
    assert result.status_code == 404


@pytest.mark.parametrize(
    "body",
    [
        {"session": "s", "file_id": "bad id!", "file_name": "x"},
        {"session": "s", "file_id": "a" * 201, "file_name": "x"},
        {"session": "s", "file_id": "ok", "file_name": "x" * 301},
    ],
)
def test_picker_result_validation(connectors, body):
    assert connectors.post("/v1/oauth/google/picker-result", json=body).status_code == 422


def test_picker_result_unknown_session(connectors):
    response = connectors.post(
        "/v1/oauth/google/picker-result", json={"session": "nope", "file_id": "a", "file_name": "b"}
    )
    assert response.status_code == 404


def test_script_json_escapes_closing_tags():
    assert script_json({"a": "</script><!--"}) == '{"a": "<\\/script><\\u0021--"}'
