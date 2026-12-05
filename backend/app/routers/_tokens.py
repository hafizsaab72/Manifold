"""OAuth token storage for the Google and HubSpot connectors.

Tokens are stored per (user, provider) as Fernet-encrypted JSON {access_token, refresh_token,
expires_at} using TOKEN_ENCRYPTION_KEY. `get_access_token` refreshes a token that expires within
60 seconds and saves the new one.
"""

from __future__ import annotations

import json
import logging
import time
from dataclasses import dataclass
from typing import Any

import httpx
from cryptography.fernet import Fernet, InvalidToken
from pydantic import SecretStr
from sqlalchemy import delete, select

from app.config import Settings, get_settings
from app.errors import AppError
from app.routers import _http
from app.routers._models import now_iso, oauth_tokens, upsert
from app.store import engine

logger = logging.getLogger("app.oauth")

PROVIDERS = ("google", "hubspot")
GOOGLE_TOKEN_URL = "https://oauth2.googleapis.com/token"
GOOGLE_REVOKE_URL = "https://oauth2.googleapis.com/revoke"
HUBSPOT_TOKEN_URL = "https://api.hubapi.com/oauth/v1/token"
REFRESH_MARGIN_SECONDS = 60

NOT_CONNECTED = "Sign in again to reconnect."


def not_connected() -> AppError:
    return AppError(401, "not_connected", NOT_CONNECTED)


def secret(value: SecretStr | None) -> str:
    return value.get_secret_value().strip() if value else ""


def fernet(settings: Settings | None = None) -> Fernet | None:
    key = secret((settings or get_settings()).token_encryption_key)
    if not key:
        return None
    try:
        return Fernet(key.encode())
    except (ValueError, TypeError):
        logger.warning("TOKEN_ENCRYPTION_KEY is not a valid Fernet key; OAuth connectors are disabled")
        return None


@dataclass
class Client:
    client_id: str
    client_secret: str
    token_url: str


def client_for(provider: str, settings: Settings | None = None) -> Client | None:
    """OAuth client settings, or None when the provider is not fully configured."""
    settings = settings or get_settings()
    if provider == "google":
        client = Client(settings.google_client_id.strip(), secret(settings.google_client_secret), GOOGLE_TOKEN_URL)
    elif provider == "hubspot":
        client = Client(settings.hubspot_client_id.strip(), secret(settings.hubspot_client_secret), HUBSPOT_TOKEN_URL)
    else:
        return None
    if not client.client_id or not client.client_secret or fernet(settings) is None:
        return None
    return client


def is_configured(provider: str) -> bool:
    return client_for(provider) is not None


def token_record(payload: dict[str, Any], previous: dict[str, Any] | None = None) -> dict[str, Any]:
    """Normalise a token endpoint response into the stored shape."""
    expires_in = payload.get("expires_in")
    try:
        expires_at = time.time() + float(expires_in) if expires_in is not None else None
    except (TypeError, ValueError):
        expires_at = None
    refresh = payload.get("refresh_token") or (previous or {}).get("refresh_token")
    return {"access_token": payload["access_token"], "refresh_token": refresh, "expires_at": expires_at}


def save_tokens(user_id: str, provider: str, token: dict[str, Any], account: str | None) -> None:
    box = fernet()
    if box is None:
        raise AppError(400, "not_configured", "This connection isn't set up on the server yet.")
    token_enc = box.encrypt(json.dumps(token).encode()).decode()
    with engine().begin() as conn:
        upsert(
            conn,
            oauth_tokens,
            {
                "user_id": user_id,
                "provider": provider,
                "token_enc": token_enc,
                "account": account,
                "updated_at": now_iso(),
            },
            ["user_id", "provider"],
        )


def load_tokens(user_id: str, provider: str) -> tuple[dict[str, Any], str | None] | None:
    """(token, account) or None when there is no usable token for this user."""
    with engine().connect() as conn:
        row = conn.execute(
            select(oauth_tokens.c.token_enc, oauth_tokens.c.account).where(
                oauth_tokens.c.user_id == user_id, oauth_tokens.c.provider == provider
            )
        ).first()
    if row is None:
        return None
    box = fernet()
    if box is None:
        return None
    try:
        token = json.loads(box.decrypt(row.token_enc.encode()))
    except (InvalidToken, ValueError):
        logger.warning("stored %s token could not be decrypted (key changed?)", provider)
        return None
    return token, row.account


def delete_tokens(user_id: str, provider: str) -> bool:
    with engine().begin() as conn:
        result = conn.execute(
            delete(oauth_tokens).where(oauth_tokens.c.user_id == user_id, oauth_tokens.c.provider == provider)
        )
    return result.rowcount > 0


def _refresh(user_id: str, provider: str, token: dict[str, Any], account: str | None) -> dict[str, Any]:
    client = client_for(provider)
    refresh_token = token.get("refresh_token")
    if client is None or not refresh_token:
        raise not_connected()
    data = {
        "grant_type": "refresh_token",
        "refresh_token": refresh_token,
        "client_id": client.client_id,
        "client_secret": client.client_secret,
    }
    try:
        with _http.http_client() as http:
            response = http.post(client.token_url, data=data, headers={"Accept": "application/json"})
    except httpx.HTTPError as exc:
        logger.warning("%s token refresh failed: %s", provider, exc)
        raise not_connected() from exc
    if response.status_code != 200:
        logger.info("%s token refresh rejected (%s)", provider, response.status_code)
        raise not_connected()
    try:
        payload = response.json()
        new_token = token_record(payload, token)
    except (ValueError, KeyError, TypeError) as exc:
        raise not_connected() from exc
    save_tokens(user_id, provider, new_token, account)
    return new_token


def get_access_token(user_id: str, provider: str) -> str:
    """A valid access token for this user, refreshed when it expires within 60 seconds.
    Raises 401 not_connected when there is no token or the refresh fails."""
    loaded = load_tokens(user_id, provider)
    if loaded is None:
        raise not_connected()
    token, account = loaded
    expires_at = token.get("expires_at")
    if expires_at is not None and float(expires_at) - time.time() < REFRESH_MARGIN_SECONDS:
        token = _refresh(user_id, provider, token, account)
    access = token.get("access_token")
    if not access:
        raise not_connected()
    return str(access)
