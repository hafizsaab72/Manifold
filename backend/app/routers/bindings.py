"""Saved column-to-layer setups ("bindings") per document page.

A binding holds column names, layer ids and options chosen in the panel; it never holds row data.
Rows are keyed by the caller's X-User-Id, so users only ever see their own bindings.
"""

from __future__ import annotations

import json
from typing import Any

from fastapi import APIRouter, Depends, Query
from pydantic import BaseModel, Field
from sqlalchemy import delete, select

from app.errors import AppError
from app.quota import current_user
from app.routers._models import bindings, now_iso, upsert
from app.store import engine

router = APIRouter(prefix="/v1/bindings", tags=["bindings"])

MAX_BINDING_BYTES = 64 * 1024


class BindingIn(BaseModel):
    document_id: str = Field(min_length=1, max_length=200)
    page_id: str = Field(min_length=1, max_length=200)
    binding: dict[str, Any]


class SavedResponse(BaseModel):
    saved: bool
    updated_at: str


class BindingOut(BaseModel):
    binding: dict[str, Any] | None
    updated_at: str | None


class PageBinding(BaseModel):
    page_id: str
    binding: dict[str, Any]
    updated_at: str


class DocumentBindings(BaseModel):
    bindings: list[PageBinding]


DocumentId = Query(min_length=1, max_length=200)
PageId = Query(min_length=1, max_length=200)


@router.put("", response_model=SavedResponse)
def save_binding(body: BindingIn, user_id: str = Depends(current_user)) -> dict:
    serialized = json.dumps(body.binding, separators=(",", ":"), ensure_ascii=False)
    if len(serialized.encode()) > MAX_BINDING_BYTES:
        raise AppError(
            413, "binding_too_large", "This page's data setup is too large to save. Remove some mappings and try again."
        )
    updated_at = now_iso()
    with engine().begin() as conn:
        upsert(
            conn,
            bindings,
            {
                "user_id": user_id,
                "document_id": body.document_id,
                "page_id": body.page_id,
                "binding": serialized,
                "updated_at": updated_at,
            },
            ["user_id", "document_id", "page_id"],
        )
    return {"saved": True, "updated_at": updated_at}


@router.get("", response_model=BindingOut)
def get_binding(document_id: str = DocumentId, page_id: str = PageId, user_id: str = Depends(current_user)) -> dict:
    with engine().connect() as conn:
        row = conn.execute(
            select(bindings.c.binding, bindings.c.updated_at).where(
                bindings.c.user_id == user_id, bindings.c.document_id == document_id, bindings.c.page_id == page_id
            )
        ).first()
    if row is None:
        return {"binding": None, "updated_at": None}
    return {"binding": json.loads(row.binding), "updated_at": row.updated_at}


@router.get("/document", response_model=DocumentBindings)
def document_bindings(document_id: str = DocumentId, user_id: str = Depends(current_user)) -> dict:
    with engine().connect() as conn:
        rows = conn.execute(
            select(bindings.c.page_id, bindings.c.binding, bindings.c.updated_at)
            .where(bindings.c.user_id == user_id, bindings.c.document_id == document_id)
            .order_by(bindings.c.updated_at.desc(), bindings.c.page_id)
        ).all()
    return {
        "bindings": [
            {"page_id": row.page_id, "binding": json.loads(row.binding), "updated_at": row.updated_at} for row in rows
        ]
    }


@router.delete("")
def delete_binding(document_id: str = DocumentId, page_id: str = PageId, user_id: str = Depends(current_user)) -> dict:
    with engine().begin() as conn:
        result = conn.execute(
            delete(bindings).where(
                bindings.c.user_id == user_id, bindings.c.document_id == document_id, bindings.c.page_id == page_id
            )
        )
    return {"deleted": result.rowcount > 0}
