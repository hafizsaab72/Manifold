"""Brand profile per user: allowed colors, font PostScript names and a minimum font size.
The panel uses it to flag pages that break the brand rules."""

from __future__ import annotations

import json
import re
from typing import Annotated

from fastapi import APIRouter, Depends
from pydantic import BaseModel, Field
from sqlalchemy import delete, select

from app.errors import AppError
from app.quota import current_user
from app.routers._models import brand_profiles, now_iso, upsert
from app.store import engine

router = APIRouter(prefix="/v1/brand", tags=["brand"])

_COLOR = re.compile(r"^#?[0-9A-Fa-f]{6}$")
_FONT = re.compile(r"^[A-Za-z0-9._+-]{1,80}$")

Value = Annotated[str, Field(max_length=200)]


class BrandIn(BaseModel):
    colors: list[Value] = Field(default_factory=list, max_length=24)
    fonts: list[Value] = Field(default_factory=list, max_length=24)
    min_font_size: float | None = Field(default=None, ge=1, le=400)


class BrandOut(BaseModel):
    colors: list[str]
    fonts: list[str]
    min_font_size: float | None
    updated_at: str | None


def _shown(value: str) -> str:
    value = value.strip()
    return value if len(value) <= 30 else value[:30] + "..."


def normalize_colors(values: list[str]) -> list[str]:
    out: list[str] = []
    for value in values:
        if not _COLOR.match(value.strip()):
            raise AppError(400, "invalid_color", f'"{_shown(value)}" isn\'t a hex color. Use a value like #1A73E8.')
        color = "#" + value.strip().lstrip("#").upper()
        if color not in out:
            out.append(color)
    return out


def normalize_fonts(values: list[str]) -> list[str]:
    out: list[str] = []
    for value in values:
        if not _FONT.match(value.strip()):
            raise AppError(
                400, "invalid_font", f'"{_shown(value)}" isn\'t a font name Manifold can check. Pick it from the list.'
            )
        if value.strip() not in out:
            out.append(value.strip())
    return out


def load_profile(user_id: str) -> dict:
    with engine().connect() as conn:
        row = conn.execute(select(brand_profiles).where(brand_profiles.c.user_id == user_id)).first()
    if row is None:
        return {"colors": [], "fonts": [], "min_font_size": None, "updated_at": None}
    profile = json.loads(row.profile)
    return {
        "colors": profile.get("colors", []),
        "fonts": profile.get("fonts", []),
        "min_font_size": profile.get("min_font_size"),
        "updated_at": row.updated_at,
    }


@router.get("", response_model=BrandOut)
def get_brand(user_id: str = Depends(current_user)) -> dict:
    return load_profile(user_id)


@router.put("", response_model=BrandOut)
def put_brand(body: BrandIn, user_id: str = Depends(current_user)) -> dict:
    profile = {
        "colors": normalize_colors(body.colors),
        "fonts": normalize_fonts(body.fonts),
        "min_font_size": body.min_font_size,
    }
    updated_at = now_iso()
    with engine().begin() as conn:
        upsert(
            conn,
            brand_profiles,
            {"user_id": user_id, "profile": json.dumps(profile), "updated_at": updated_at},
            ["user_id"],
        )
    return {**profile, "updated_at": updated_at}


@router.delete("")
def delete_brand(user_id: str = Depends(current_user)) -> dict:
    with engine().begin() as conn:
        conn.execute(delete(brand_profiles).where(brand_profiles.c.user_id == user_id))
    return {"deleted": True}
