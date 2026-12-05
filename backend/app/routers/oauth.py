"""OAuth for the Google Sheets and HubSpot connectors, plus the Google Picker popup.

The panel runs the authorization-code + PKCE flow with the Adobe Express OAuth API and sends the
code here; this backend holds the client secrets, exchanges the code and stores the tokens
encrypted (see _tokens.py). Google uses the drive.file scope, so Manifold only sees spreadsheets
the user picks with the Google Picker. The Picker cannot run inside the Adobe Express iframe, so
it runs in a popup page served by this backend; a short-lived picker session id is the capability
that links that page to the user.
"""

from __future__ import annotations

import html
import json
import logging
import secrets
import time
from typing import Any, Literal
from urllib.parse import quote

import httpx
from fastapi import APIRouter, Depends, Query
from fastapi.responses import HTMLResponse
from pydantic import BaseModel, Field
from sqlalchemy import delete, select, update

from app.config import get_settings
from app.errors import AppError
from app.quota import current_user
from app.ratelimit import rate_guard
from app.routers import _http
from app.routers._models import picker_sessions
from app.routers._tokens import (
    GOOGLE_REVOKE_URL,
    PROVIDERS,
    client_for,
    delete_tokens,
    get_access_token,
    is_configured,
    load_tokens,
    save_tokens,
    token_record,
)
from app.store import engine

logger = logging.getLogger("app.oauth")

router = APIRouter(prefix="/v1/oauth", tags=["oauth"])

GOOGLE_AUTH_URL = "https://accounts.google.com/o/oauth2/v2/auth"
GOOGLE_SCOPE = "https://www.googleapis.com/auth/drive.file"
HUBSPOT_AUTH_URL = "https://app.hubspot.com/oauth/authorize"
HUBSPOT_SCOPE = "crm.objects.contacts.read crm.objects.companies.read crm.objects.deals.read"
HUBSPOT_TOKEN_INFO_URL = "https://api.hubapi.com/oauth/v1/access-tokens/{token}"
HUBSPOT_REFRESH_TOKEN_URL = "https://api.hubapi.com/oauth/v1/refresh-tokens/{token}"
REDIRECT_URIS = {
    "https://express.adobe.com/static/oauth-redirect.html",
    "https://new.express.adobe.com/static/oauth-redirect.html",
}
PICKER_TTL_SECONDS = 15 * 60
PICKER_CLEANUP_SECONDS = 24 * 60 * 60


def _provider(name: str) -> str:
    if name not in PROVIDERS:
        raise AppError(404, "unknown_provider", "Not found.")
    return name


def _picker_configured() -> bool:
    return is_configured("google") and bool(get_settings().google_api_key.strip())


# ---------------------------------------------------------------------------
# Provider config and connection status
# ---------------------------------------------------------------------------


@router.get("/providers")
def providers() -> dict:
    settings = get_settings()
    google = is_configured("google")
    hubspot = is_configured("hubspot")
    return {
        "google": {
            "configured": google,
            "client_id": settings.google_client_id.strip() if google else None,
            "authorization_url": GOOGLE_AUTH_URL,
            "scope": GOOGLE_SCOPE,
            "picker": _picker_configured(),
        },
        "hubspot": {
            "configured": hubspot,
            "client_id": settings.hubspot_client_id.strip() if hubspot else None,
            "authorization_url": HUBSPOT_AUTH_URL,
            "scope": HUBSPOT_SCOPE,
        },
    }


@router.get("/status")
def status(user_id: str = Depends(current_user)) -> dict:
    result: dict[str, dict[str, Any]] = {}
    for provider in PROVIDERS:
        loaded = load_tokens(user_id, provider)
        result[provider] = {"connected": loaded is not None, "account": loaded[1] if loaded else None}
    return result


# ---------------------------------------------------------------------------
# Code exchange and disconnect
# ---------------------------------------------------------------------------


class ExchangeRequest(BaseModel):
    code: str = Field(min_length=1, max_length=4096)
    code_verifier: str = Field(min_length=1, max_length=256)
    redirect_uri: str = Field(min_length=1, max_length=500)


class ConnectResponse(BaseModel):
    connected: bool
    account: str | None = None


OAUTH_FAILED = "Sign-in didn't complete. Please try again."


def _hubspot_account(access_token: str) -> str | None:
    try:
        with _http.http_client() as client:
            response = client.get(HUBSPOT_TOKEN_INFO_URL.format(token=access_token))
        if response.status_code == 200:
            domain = response.json().get("hub_domain")
            return str(domain)[:255] if domain else None
    except (httpx.HTTPError, ValueError, AttributeError):
        logger.info("hubspot account lookup failed", exc_info=True)
    return None


@router.post("/{provider}/exchange", response_model=ConnectResponse)
def exchange(provider: str, body: ExchangeRequest, user_id: str = Depends(rate_guard)) -> dict:
    provider = _provider(provider)
    client = client_for(provider)
    if client is None:
        raise AppError(400, "not_configured", "This connection isn't set up on the server yet.")
    if body.redirect_uri not in REDIRECT_URIS:
        raise AppError(400, "invalid_redirect", "Sign-in must start from Adobe Express. Please try again.")
    data = {
        "grant_type": "authorization_code",
        "code": body.code,
        "code_verifier": body.code_verifier,
        "client_id": client.client_id,
        "client_secret": client.client_secret,
        "redirect_uri": body.redirect_uri,
    }
    try:
        with _http.http_client() as http:
            response = http.post(client.token_url, data=data, headers={"Accept": "application/json"})
    except httpx.HTTPError as exc:
        logger.info("%s code exchange failed: %s", provider, exc)
        raise AppError(400, "oauth_failed", OAUTH_FAILED) from exc
    if response.status_code != 200:
        logger.info("%s code exchange rejected (%s)", provider, response.status_code)
        raise AppError(400, "oauth_failed", OAUTH_FAILED)
    try:
        token = token_record(response.json())
    except (ValueError, KeyError, TypeError, AttributeError) as exc:
        raise AppError(400, "oauth_failed", OAUTH_FAILED) from exc
    account = _hubspot_account(token["access_token"]) if provider == "hubspot" else None
    save_tokens(user_id, provider, token, account)
    return {"connected": True, "account": account}


def _revoke(provider: str, token: dict[str, Any]) -> None:
    """Best effort: tell the provider to revoke the grant. Tokens go in the body or path, never in a
    query string, and httpx request logging is off (see app.main), so they don't reach the logs."""
    try:
        with _http.http_client() as client:
            if provider == "google":
                value = token.get("refresh_token") or token.get("access_token")
                if value:
                    client.post(GOOGLE_REVOKE_URL, data={"token": value})
            elif provider == "hubspot" and token.get("refresh_token"):
                client.delete(HUBSPOT_REFRESH_TOKEN_URL.format(token=quote(str(token["refresh_token"]), safe="")))
    except httpx.HTTPError:
        logger.info("%s token revoke failed", provider)


@router.post("/{provider}/disconnect")
def disconnect(provider: str, user_id: str = Depends(rate_guard)) -> dict:
    provider = _provider(provider)
    loaded = load_tokens(user_id, provider)
    delete_tokens(user_id, provider)
    if loaded:
        _revoke(provider, loaded[0])
    return {"connected": False}


# ---------------------------------------------------------------------------
# Google Picker popup
# ---------------------------------------------------------------------------


def _session_row(session_id: str):
    with engine().connect() as conn:
        return conn.execute(select(picker_sessions).where(picker_sessions.c.id == session_id)).first()


def _expired(row) -> bool:
    return time.time() - float(row.created_at) > PICKER_TTL_SECONDS


def _purge_old_sessions(conn) -> None:
    conn.execute(delete(picker_sessions).where(picker_sessions.c.created_at < time.time() - PICKER_CLEANUP_SECONDS))


class PickerSessionResponse(BaseModel):
    session_id: str
    url: str


@router.post("/google/picker-session", response_model=PickerSessionResponse)
def create_picker_session(user_id: str = Depends(rate_guard)) -> dict:
    if not _picker_configured():
        raise AppError(
            400, "picker_unavailable", "Picking a spreadsheet isn't available right now. Paste a link instead."
        )
    get_access_token(user_id, "google")  # 401 not_connected when there is no usable token
    session_id = secrets.token_urlsafe(24)
    now = time.time()
    with engine().begin() as conn:
        _purge_old_sessions(conn)
        conn.execute(picker_sessions.insert().values(id=session_id, user_id=user_id, created_at=now))
    url = f"{get_settings().backend_base_url}/v1/oauth/google/picker?session={session_id}"
    return {"session_id": session_id, "url": url}


class PickerStatusResponse(BaseModel):
    status: Literal["pending", "picked", "expired"]
    file_id: str | None
    file_name: str | None


@router.get("/google/picker-session/{session_id}", response_model=PickerStatusResponse)
def picker_session_status(session_id: str, user_id: str = Depends(current_user)) -> dict:
    row = _session_row(session_id)
    if row is None or row.user_id != user_id:
        raise AppError(404, "not_found", "That spreadsheet choice has expired. Please pick again.")
    if row.file_id:
        # The panel has the choice now: drop the row (and the spreadsheet name) right away.
        with engine().begin() as conn:
            conn.execute(delete(picker_sessions).where(picker_sessions.c.id == session_id))
        return {"status": "picked", "file_id": row.file_id, "file_name": row.file_name}
    return {"status": "expired" if _expired(row) else "pending", "file_id": None, "file_name": None}


class PickerResult(BaseModel):
    session: str = Field(min_length=1, max_length=64)
    file_id: str = Field(min_length=1, max_length=200, pattern=r"^[A-Za-z0-9_-]+$")
    file_name: str = Field(default="", max_length=300)


@router.post("/google/picker-result")
def picker_result(body: PickerResult) -> dict:
    """Called by the popup page. Accepted once, only for a session whose page was served and that
    hasn't expired; a second result for the same session is refused."""
    row = _session_row(body.session)
    if row is None or _expired(row) or row.opened_at is None or row.file_id:
        raise AppError(404, "not_found", "That spreadsheet choice has expired. Please pick again.")
    with engine().begin() as conn:
        saved = conn.execute(
            update(picker_sessions)
            .where(picker_sessions.c.id == body.session, picker_sessions.c.file_id.is_(None))
            .values(file_id=body.file_id, file_name=body.file_name)
        ).rowcount
        _purge_old_sessions(conn)
    if not saved:
        raise AppError(404, "not_found", "That spreadsheet choice has expired. Please pick again.")
    return {"ok": True}


_PAGE_HEADERS = {
    "Cache-Control": "no-store",
    # Scripts are not restricted here because the Google Picker loads its own scripts and frames,
    # but nothing can frame this page, change its base URL, embed plugins or post forms from it.
    "Content-Security-Policy": "base-uri 'none'; object-src 'none'; frame-ancestors 'none'; form-action 'none'",
    "Referrer-Policy": "no-referrer",
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
}

_PAGE_STYLE = """
:root { color-scheme: light dark; --bg: #ffffff; --fg: #1f1f1f; --muted: #5c5c5c; --accent: #5258e4; }
@media (prefers-color-scheme: dark) { :root { --bg: #1b1b1b; --fg: #f2f2f2; --muted: #b0b0b0; --accent: #8f94ff; } }
html, body { margin: 0; height: 100%; background: var(--bg); color: var(--fg);
  font: 15px/1.5 "Adobe Clean", system-ui, -apple-system, "Segoe UI", sans-serif; }
main { max-width: 420px; margin: 0 auto; padding: 48px 20px; text-align: center; }
h1 { font-size: 18px; margin: 0 0 8px; }
p { color: var(--muted); margin: 0; }
.brand { color: var(--accent); font-weight: 700; letter-spacing: .02em; margin-bottom: 16px; }
"""


def _page(message: str, script: str = "", status_code: int = 200) -> HTMLResponse:
    body = f"""<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>Choose a spreadsheet - Manifold</title>
<style>{_PAGE_STYLE}</style>
</head>
<body>
<main>
<div class="brand">Manifold</div>
<h1>Choose a spreadsheet</h1>
<p id="msg" role="status" aria-live="polite">{html.escape(message)}</p>
</main>
{script}
</body>
</html>"""
    return HTMLResponse(body, status_code=status_code, headers=_PAGE_HEADERS)


def script_json(value: Any) -> str:
    """JSON that is safe inside an inline <script> element."""
    return json.dumps(value).replace("</", "<\\/").replace("<!--", "<\\u0021--")


_PICKER_SCRIPT = """<script>
const CFG = __CFG__;
function show(text) { document.getElementById("msg").textContent = text; }
function failed() { show("The spreadsheet picker didn't load. Close this window and try again in Adobe Express."); }
async function onPicked(data) {
  const picker = google.picker;
  const action = data[picker.Response.ACTION];
  if (action === picker.Action.PICKED) {
    const doc = data[picker.Response.DOCUMENTS][0];
    show("Saving your choice...");
    try {
      const res = await fetch(CFG.resultUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          session: CFG.session,
          file_id: doc[picker.Document.ID],
          file_name: String(doc[picker.Document.NAME] || "").slice(0, 300),
        }),
      });
      if (!res.ok) throw new Error("save failed");
      show("Done. You can close this window and return to Adobe Express.");
      setTimeout(() => window.close(), 800);
    } catch (err) {
      show("Your choice wasn't saved. Close this window and choose Pick a spreadsheet again in Adobe Express.");
    }
  } else if (action === picker.Action.CANCEL) {
    show("No spreadsheet chosen. You can close this window and return to Adobe Express.");
  }
}
function openPicker() {
  const view = new google.picker.DocsView(google.picker.ViewId.SPREADSHEETS).setIncludeFolders(false);
  let builder = new google.picker.PickerBuilder()
    .addView(view)
    .setOAuthToken(CFG.token)
    .setDeveloperKey(CFG.developerKey)
    .setTitle("Choose a spreadsheet for Manifold")
    .setCallback(onPicked);
  if (CFG.appId) builder = builder.setAppId(CFG.appId);
  builder.build().setVisible(true);
}
function onApiLoad() {
  gapi.load("picker", { callback: openPicker, onerror: failed, timeout: 15000, ontimeout: failed });
}
</script>
<script src="https://apis.google.com/js/api.js" async defer onload="onApiLoad()" onerror="failed()"></script>"""


@router.get("/google/picker", response_class=HTMLResponse)
def picker_page(session: str = Query(default="", max_length=64)) -> HTMLResponse:
    row = _session_row(session) if session else None
    if row is None or _expired(row):
        return _page(
            "This link has expired. Return to Adobe Express and choose Pick a spreadsheet again.", status_code=404
        )
    if not _picker_configured():
        return _page("Picking a spreadsheet isn't available right now. Return to Adobe Express and paste a link.")
    # Single use: the page carries a Google access token, so it is served once per session.
    with engine().begin() as conn:
        claimed = conn.execute(
            update(picker_sessions)
            .where(
                picker_sessions.c.id == session,
                picker_sessions.c.opened_at.is_(None),
                picker_sessions.c.file_id.is_(None),
            )
            .values(opened_at=time.time())
        ).rowcount
    if not claimed:
        return _page(
            "This link was already used. Return to Adobe Express and choose Pick a spreadsheet again.", status_code=410
        )
    try:
        token = get_access_token(row.user_id, "google")
    except AppError:
        return _page(
            "Your Google sign-in has expired. Return to Adobe Express and connect Google again.", status_code=401
        )
    settings = get_settings()
    config = {
        "session": session,
        "token": token,
        "developerKey": settings.google_api_key.strip(),
        "appId": settings.google_project_number.strip() or None,
        "resultUrl": "picker-result",  # same origin: /v1/oauth/google/picker-result
    }
    return _page("Opening Google Drive...", _PICKER_SCRIPT.replace("__CFG__", script_json(config)))
