"""Shorten text that doesn't fit its layer, keeping the meaning and brand voice.

The model shortens each item to its character budget; anything still too long (or missing) is
trimmed deterministically with `trim_to_budget`, so every returned text fits.
"""

from __future__ import annotations

import json
import re
from typing import Any

from fastapi import APIRouter, Depends
from pydantic import BaseModel, Field

from app.llm import MockRequest, complete_json, register_mock
from app.quota import quota_guard
from app.safety import check_input, check_output

router = APIRouter(prefix="/v1/copy", tags=["copy"])

TASK = "copy.shorten"
INPUT_MARKER = "INPUT_JSON:\n"

SCHEMA = {
    "type": "object",
    "properties": {
        "items": {
            "type": "array",
            "maxItems": 50,
            "items": {
                "type": "object",
                "properties": {
                    "id": {"type": "string", "maxLength": 100},
                    "text": {"type": "string", "maxLength": 2000},
                },
                "required": ["id", "text"],
                "additionalProperties": False,
            },
        }
    },
    "required": ["items"],
    "additionalProperties": False,
}

SYSTEM = (
    "You shorten marketing copy so it fits a design layer. The input JSON lists items with an id, "
    "the text, max_chars and optionally the field it fills, plus an optional tone. Rewrite each text "
    "to at most max_chars characters (count every character, including spaces). Keep the meaning and "
    "the brand voice, write in the same language as the original, add no new claims, facts or numbers, "
    "and use no quotation marks and no emojis. Return every id exactly once."
)

# ---------------------------------------------------------------------------
# Deterministic trimming
# ---------------------------------------------------------------------------

_TRAILING_PUNCT = " \t,;:-–—/&+(\"'“‘[{"  # noqa: RUF001 - typographic dashes and quotes
_CONNECTORS = {
    "and",
    "or",
    "but",
    "with",
    "for",
    "of",
    "the",
    "a",
    "an",
    "to",
    "in",
    "on",
    "at",
    "by",
    "from",
    "plus",
    "nor",
    "so",
    "as",
    "your",
    "our",
    "&",
}


def _strip_tail(text: str) -> str:
    previous = None
    while text and text != previous:
        previous = text
        text = text.rstrip(_TRAILING_PUNCT)
        words = text.rsplit(None, 1)
        if len(words) == 2 and words[1].lower() in _CONNECTORS:
            text = words[0]
    return text


def trim_to_budget(text: str, max_chars: int) -> str:
    """Cut `text` to at most `max_chars` characters at a word boundary, dropping trailing
    punctuation and connector words. Never cuts mid-word unless a single word is too long.
    No ellipsis is added."""
    text = " ".join(text.split())
    if len(text) <= max_chars:
        return text
    if max_chars <= 0:
        return ""
    cut = text[:max_chars]
    if text[max_chars] != " ":
        space = cut.rfind(" ")
        if space > 0:
            cut = cut[:space]
    trimmed = _strip_tail(cut.rstrip())
    return trimmed or text[:max_chars].rstrip()


# ---------------------------------------------------------------------------
# Mock responder
# ---------------------------------------------------------------------------

FILLER_WORDS = (
    "very",
    "really",
    "just",
    "actually",
    "simply",
    "truly",
    "quite",
    "totally",
    "basically",
    "literally",
    "that",
    "the",
    "a",
    "an",
)


def _drop_word(text: str, word: str) -> str:
    out = re.sub(rf"(?i)(^|\s){re.escape(word)}(?=\s|$)", r"\1", text, count=1)
    out = " ".join(out.split())
    if out and text[:1].isupper() and out[:1].islower():
        out = out[0].upper() + out[1:]
    return out


def mock_shorten(text: str, max_chars: int) -> str:
    """Drop filler words one at a time until the text fits, then trim to the budget."""
    text = " ".join(text.split())
    for word in FILLER_WORDS:
        while len(text) > max_chars:
            shorter = _drop_word(text, word)
            if shorter == text:
                break
            text = shorter
    return trim_to_budget(text, max_chars)


def _parse_input(user: str) -> dict:
    return json.loads(user.split(INPUT_MARKER, 1)[1].split("\n\nYour previous answer", 1)[0])


def _mock(req: MockRequest) -> dict:
    payload = _parse_input(req.user)
    return {"items": [{"id": i["id"], "text": mock_shorten(i["text"], i["max_chars"])} for i in payload["items"]]}


register_mock(TASK, _mock)

# ---------------------------------------------------------------------------
# Route
# ---------------------------------------------------------------------------


class ItemIn(BaseModel):
    id: str = Field(min_length=1, max_length=100)
    text: str = Field(max_length=2000)
    max_chars: int = Field(ge=4, le=2000)
    field: str | None = Field(default=None, max_length=120)


class ShortenRequest(BaseModel):
    items: list[ItemIn] = Field(min_length=1, max_length=50)
    tone: str | None = Field(default=None, max_length=120)


class ItemOut(BaseModel):
    id: str
    text: str
    fits: bool


class ShortenResponse(BaseModel):
    items: list[ItemOut]


@router.post("/shorten", response_model=ShortenResponse)
def shorten(body: ShortenRequest, user_id: str = Depends(quota_guard)) -> dict[str, Any]:
    items = [item.model_dump() for item in body.items]
    check_input(body.tone, *(item["field"] for item in items), *(item["text"] for item in items))
    payload = {"tone": body.tone, "items": items}
    user = INPUT_MARKER + json.dumps(payload, ensure_ascii=False)
    result = complete_json(TASK, SYSTEM, user, SCHEMA, max_tokens=6000)
    shortened: dict[str, str] = {}
    for entry in result["items"]:
        shortened.setdefault(entry["id"], " ".join(entry["text"].split()))
    out = []
    for item in items:
        text = shortened.get(item["id"]) or item["text"]
        text = trim_to_budget(text, item["max_chars"])
        out.append({"id": item["id"], "text": text, "fits": len(text) <= item["max_chars"]})
    check_output(*(item["text"] for item in out))
    return {"items": out}
