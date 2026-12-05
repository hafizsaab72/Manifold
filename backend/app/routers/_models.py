"""Tables for Manifold's features, added to app.store.metadata.

Routers import this module, and app.main imports the routers before startup runs init_db,
so create_all creates these tables.

What is stored (the privacy policy relies on this):
- oauth_tokens: Fernet-encrypted OAuth tokens per user and provider, plus an account label.
- picker_sessions: short-lived Google Picker sessions (15 minutes, one page load each) and the picked
  file id/name. A row is deleted as soon as the panel collects the choice, and rows older than
  24 hours are purged.
- bindings: the column-to-layer setup per document page (column names and layer ids, no row data).
- brand_profiles: brand colors, font names and a minimum font size.
- runs: per-record hashes, page ids and a status. No row content is stored.
"""

from __future__ import annotations

from datetime import UTC, datetime
from typing import Any

from sqlalchemy import Column, Connection, Float, Index, String, Table, Text
from sqlalchemy.dialects.postgresql import insert as pg_insert
from sqlalchemy.dialects.sqlite import insert as sqlite_insert

from app.store import metadata

USER = 256  # matches the X-User-Id limit

oauth_tokens = Table(
    "oauth_tokens",
    metadata,
    Column("user_id", String(USER), primary_key=True),
    Column("provider", String(20), primary_key=True),
    Column("token_enc", Text, nullable=False),
    Column("account", String(255), nullable=True),
    Column("updated_at", String(32), nullable=False),
)

picker_sessions = Table(
    "picker_sessions",
    metadata,
    Column("id", String(64), primary_key=True),
    Column("user_id", String(USER), nullable=False, index=True),
    Column("created_at", Float, nullable=False),  # unix seconds
    Column("opened_at", Float, nullable=True),  # set when the popup page is first served (single use)
    Column("file_id", String(200), nullable=True),
    Column("file_name", String(300), nullable=True),
)

bindings = Table(
    "bindings",
    metadata,
    Column("user_id", String(USER), primary_key=True),
    Column("document_id", String(200), primary_key=True),
    Column("page_id", String(200), primary_key=True),
    Column("binding", Text, nullable=False),
    Column("updated_at", String(32), nullable=False),
)

brand_profiles = Table(
    "brand_profiles",
    metadata,
    Column("user_id", String(USER), primary_key=True),
    Column("profile", Text, nullable=False),
    Column("updated_at", String(32), nullable=False),
)

runs = Table(
    "runs",
    metadata,
    Column("id", String(32), primary_key=True),
    Column("user_id", String(USER), nullable=False),
    Column("document_id", String(200), nullable=False),
    Column("page_id", String(200), nullable=False),
    Column("source_name", String(200), nullable=False),
    Column("created_at", String(32), nullable=False),
    Column("updated_at", String(32), nullable=False),
    Column("records", Text, nullable=False),
    Index("ix_runs_user_doc_page", "user_id", "document_id", "page_id"),
)


def now_iso() -> str:
    """UTC timestamp with a fixed width, so string order is time order."""
    return datetime.now(UTC).strftime("%Y-%m-%dT%H:%M:%S.%fZ")


def upsert(conn: Connection, table: Table, values: dict[str, Any], keys: list[str]) -> None:
    insert = pg_insert if conn.dialect.name == "postgresql" else sqlite_insert
    stmt = insert(table).values(**values)
    stmt = stmt.on_conflict_do_update(
        index_elements=[table.c[key] for key in keys],
        set_={name: value for name, value in values.items() if name not in keys},
    )
    conn.execute(stmt)
