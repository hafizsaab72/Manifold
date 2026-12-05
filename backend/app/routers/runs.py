"""Run history: which record produced which page, so a later sync can update only changed pages.

Privacy: a run stores only per-record hashes (`key` identifies the record, `hash` fingerprints its
values), the generated page id, a status (ok, fitted, shortened, flagged) and an optional short
status note. No row content (names, prices, text, image links) is ever sent to or stored by this
endpoint. Keys and hashes are limited to hash-like characters (no spaces). Only the 5 newest runs
per document page are kept; DELETE removes them all.
"""

from __future__ import annotations

import json
import uuid
from typing import Annotated, Literal

from fastapi import APIRouter, Depends, Query
from pydantic import BaseModel, Field
from sqlalchemy import delete, select, update

from app.errors import AppError
from app.quota import current_user
from app.routers._models import now_iso, runs
from app.store import engine

router = APIRouter(prefix="/v1/runs", tags=["runs"])

MAX_RECORDS = 2000
KEEP_RUNS = 5
_HASHLIKE = r"^[A-Za-z0-9+/=:_.-]+$"


class RecordIn(BaseModel):
    key: str = Field(min_length=1, max_length=128, pattern=_HASHLIKE)
    hash: str = Field(min_length=1, max_length=128, pattern=_HASHLIKE)
    page_id: str = Field(min_length=1, max_length=200)
    status: Literal["ok", "fitted", "shortened", "flagged"]
    reason: str | None = Field(default=None, max_length=300)


Records = Annotated[list[RecordIn], Field(max_length=MAX_RECORDS)]


class RunIn(BaseModel):
    document_id: str = Field(min_length=1, max_length=200)
    page_id: str = Field(min_length=1, max_length=200)
    source_name: str = Field(default="", max_length=200)
    records: Records = Field(default_factory=list)


class RunCreated(BaseModel):
    run_id: str
    created_at: str


class RunOut(BaseModel):
    run_id: str
    document_id: str
    page_id: str
    source_name: str
    created_at: str
    updated_at: str
    records: list[RecordIn]


class LatestRun(BaseModel):
    run: RunOut | None


class RunPatch(BaseModel):
    records: Records


class RunPatched(BaseModel):
    run_id: str
    updated_at: str
    count: int


def _dedupe(records: list[RecordIn]) -> list[dict]:
    merged: dict[str, dict] = {}
    for record in records:
        merged[record.key] = record.model_dump()
    return list(merged.values())


@router.post("", response_model=RunCreated)
def create_run(body: RunIn, user_id: str = Depends(current_user)) -> dict:
    run_id = uuid.uuid4().hex
    created_at = now_iso()
    with engine().begin() as conn:
        conn.execute(
            runs.insert().values(
                id=run_id,
                user_id=user_id,
                document_id=body.document_id,
                page_id=body.page_id,
                source_name=body.source_name,
                created_at=created_at,
                updated_at=created_at,
                records=json.dumps(_dedupe(body.records)),
            )
        )
        scope = (runs.c.user_id == user_id, runs.c.document_id == body.document_id, runs.c.page_id == body.page_id)
        old = conn.execute(
            select(runs.c.id).where(*scope).order_by(runs.c.created_at.desc()).offset(KEEP_RUNS)
        ).scalars()
        old_ids = list(old)
        if old_ids:
            conn.execute(delete(runs).where(runs.c.id.in_(old_ids)))
    return {"run_id": run_id, "created_at": created_at}


@router.get("/latest", response_model=LatestRun)
def latest_run(
    document_id: str = Query(min_length=1, max_length=200),
    page_id: str = Query(min_length=1, max_length=200),
    user_id: str = Depends(current_user),
) -> dict:
    with engine().connect() as conn:
        row = conn.execute(
            select(runs)
            .where(runs.c.user_id == user_id, runs.c.document_id == document_id, runs.c.page_id == page_id)
            .order_by(runs.c.created_at.desc())
            .limit(1)
        ).first()
    if row is None:
        return {"run": None}
    return {
        "run": {
            "run_id": row.id,
            "document_id": row.document_id,
            "page_id": row.page_id,
            "source_name": row.source_name,
            "created_at": row.created_at,
            "updated_at": row.updated_at,
            "records": json.loads(row.records),
        }
    }


@router.patch("/{run_id}", response_model=RunPatched)
def patch_run(run_id: str, body: RunPatch, user_id: str = Depends(current_user)) -> dict:
    with engine().begin() as conn:
        row = conn.execute(
            select(runs.c.records).where(runs.c.id == run_id, runs.c.user_id == user_id).with_for_update()
        ).first()
        if row is None:
            raise AppError(404, "run_not_found", "That run wasn't found. Run the pages again to start a new one.")
        merged = {record["key"]: record for record in json.loads(row.records)}
        for record in body.records:
            merged[record.key] = record.model_dump()
        if len(merged) > MAX_RECORDS:
            raise AppError(400, "too_many_records", "A run can track up to 2,000 records.")
        updated_at = now_iso()
        conn.execute(
            update(runs)
            .where(runs.c.id == run_id, runs.c.user_id == user_id)
            .values(records=json.dumps(list(merged.values())), updated_at=updated_at)
        )
    return {"run_id": run_id, "updated_at": updated_at, "count": len(merged)}


@router.delete("")
def delete_runs(
    document_id: str = Query(min_length=1, max_length=200),
    page_id: str = Query(min_length=1, max_length=200),
    user_id: str = Depends(current_user),
) -> dict:
    with engine().begin() as conn:
        result = conn.execute(
            delete(runs).where(runs.c.user_id == user_id, runs.c.document_id == document_id, runs.c.page_id == page_id)
        )
    return {"deleted": result.rowcount}
