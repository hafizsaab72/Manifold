"""Suggest which data column fills which text or image layer on the master page.

The AI suggestion is post-filtered (unknown names dropped, one column per layer, image layers
only take URL columns). When the AI is unavailable a deterministic heuristic answers instead
(source "fallback"); the same heuristic drives the mock provider.
"""

from __future__ import annotations

import json
import re
from typing import Annotated, Any, Literal

from fastapi import APIRouter, Depends
from pydantic import BaseModel, Field

from app.llm import LLMError, LLMInvalidOutput, LLMRefusal, MockRequest, complete_json, register_mock
from app.quota import quota_guard
from app.safety import SafetyUnavailable, check_input, check_output

router = APIRouter(prefix="/v1/mapping", tags=["mapping"])

TASK = "mapping.suggest"
INPUT_MARKER = "INPUT_JSON:\n"

SCHEMA = {
    "type": "object",
    "properties": {
        "pairs": {
            "type": "array",
            "maxItems": 80,
            "items": {
                "type": "object",
                "properties": {
                    "column": {"type": "string", "maxLength": 120},
                    "element_id": {"type": "string", "maxLength": 100},
                    "confidence": {"type": "number", "minimum": 0, "maximum": 1},
                    "reason": {"type": "string", "maxLength": 200},
                },
                "required": ["column", "element_id", "confidence", "reason"],
                "additionalProperties": False,
            },
        }
    },
    "required": ["pairs"],
    "additionalProperties": False,
}

SYSTEM = (
    "You connect spreadsheet columns to the layers of a design template. The input JSON lists "
    "columns (name and a few sample values) and template elements (id, kind text or image, layer "
    "name, and preview text). For each element that clearly corresponds to a column, return one pair "
    "with the exact column name, the exact element id, a confidence from 0 to 1 and a short reason "
    "(max 15 words). Image elements only take columns whose values are image URLs. Leave out "
    "elements with no good match. Never invent column names or element ids."
)

# ---------------------------------------------------------------------------
# Heuristic
# ---------------------------------------------------------------------------

_URL = re.compile(r"^https?://\S+$", re.IGNORECASE)
_PRICE_TEXT = re.compile(r"^\s*[$€£¥₹]\s*[\d.,]*\s*$|^\s*[\d.,]+\s*[$€£¥₹]\s*$")
_IMAGE_WORDS = ("image", "photo", "logo", "url", "picture", "img", "thumbnail", "avatar")

SYNONYMS: dict[str, set[str]] = {
    "price": {"price", "cost", "amount", "msrp", "saleprice", "00"},
    "name": {"name", "title", "productname", "product", "headline", "heading", "itemname"},
    "tagline": {"tagline", "subtitle", "description", "desc", "subheading", "subhead", "slogan", "blurb"},
    "cta": {"cta", "button", "shopnow", "calltoaction", "buynow", "learnmore", "buttontext"},
}


def tokens(text: str) -> list[str]:
    spaced = re.sub(r"([a-z0-9])([A-Z])", r"\1 \2", text)
    return [part for part in re.split(r"[^a-z0-9]+", spaced.lower()) if part]


def norm(text: str) -> str:
    return "".join(tokens(text))


def _url_column(column: dict) -> bool:
    samples = [s.strip() for s in column.get("samples", []) if s and s.strip()]
    if samples and sum(1 for s in samples if _URL.match(s)) * 2 >= len(samples):
        return True
    lowered = column["name"].lower()
    return any(word in lowered for word in _IMAGE_WORDS)


def _groups(*texts: str) -> set[str]:
    found: set[str] = set()
    for text in texts:
        if not text:
            continue
        if _PRICE_TEXT.match(text):
            found.add("price")
        forms = {norm(text), *tokens(text)}
        for group, words in SYNONYMS.items():
            if forms & words:
                found.add(group)
    return found


def _column_groups(column: dict) -> set[str]:
    found = _groups(column["name"])
    samples = [s for s in column.get("samples", []) if s]
    if samples and all(_PRICE_TEXT.match(s) for s in samples):
        found.add("price")
    return found


def _score(column: dict, element: dict) -> tuple[float, str] | None:
    name, preview = element.get("name", ""), element.get("preview", "")
    if element["kind"] == "image":
        if not _url_column(column):
            return None
        col_norm, el_norm = norm(column["name"]), norm(name)
        if col_norm and col_norm == el_norm:
            return 0.9, "Column name matches the image layer."
        return 0.8, "Column holds image links."
    placeholders = {norm(m) for m in re.findall(r"\{\{\s*([^{}]+?)\s*\}\}", preview or "")}
    col_norm = norm(column["name"])
    if col_norm and col_norm in placeholders:
        return 0.99, f"Layer text has a {{{{{column['name']}}}}} placeholder."
    if col_norm and col_norm in {norm(name), norm(preview)}:
        return 0.9, "Column name matches the layer."
    shared = _column_groups(column) & _groups(name, preview)
    if shared:
        return 0.8, f"Both look like a {sorted(shared)[0]}."
    col_tokens = set(tokens(column["name"]))
    for text in (name, preview):
        el_tokens = set(tokens(text))
        union = col_tokens | el_tokens
        if union and len(col_tokens & el_tokens) / len(union) >= 0.5:
            return 0.7, "Column and layer names share words."
    return None


def heuristic_pairs(columns: list[dict], elements: list[dict]) -> list[dict]:
    """Deterministic best pair per element."""
    pairs: list[dict] = []
    used_image_columns: set[str] = set()
    for element in elements:
        best: tuple[float, str, str] | None = None
        for column in columns:
            if element["kind"] == "image" and column["name"] in used_image_columns:
                continue
            scored = _score(column, element)
            if scored and (best is None or scored[0] > best[0]):
                best = (scored[0], column["name"], scored[1])
        if best:
            if element["kind"] == "image":
                used_image_columns.add(best[1])
            pairs.append({"column": best[1], "element_id": element["id"], "confidence": best[0], "reason": best[2]})
    return pairs


def filter_pairs(pairs: list[dict], columns: list[dict], elements: list[dict]) -> list[dict]:
    """Drop unknown names, keep the most confident pair per element, check image columns."""
    by_column = {column["name"]: column for column in columns}
    by_element = {element["id"]: element for element in elements}
    best: dict[str, dict] = {}
    for pair in pairs:
        column = by_column.get(pair["column"])
        element = by_element.get(pair["element_id"])
        if column is None or element is None:
            continue
        if element["kind"] == "image" and not _url_column(column):
            continue
        confidence = min(max(float(pair["confidence"]), 0.0), 1.0)
        current = best.get(element["id"])
        if current is None or confidence > current["confidence"]:
            best[element["id"]] = {
                "column": column["name"],
                "element_id": element["id"],
                "confidence": round(confidence, 3),
                "reason": str(pair.get("reason", ""))[:200],
            }
    order = {element["id"]: index for index, element in enumerate(elements)}
    return sorted(best.values(), key=lambda pair: order[pair["element_id"]])


def _parse_input(user: str) -> dict:
    return json.loads(user.split(INPUT_MARKER, 1)[1].split("\n\nYour previous answer", 1)[0])


def _mock_suggest(req: MockRequest) -> dict:
    payload = _parse_input(req.user)
    return {"pairs": heuristic_pairs(payload["columns"], payload["elements"])}


register_mock(TASK, _mock_suggest)

# ---------------------------------------------------------------------------
# Route
# ---------------------------------------------------------------------------

Sample = Annotated[str, Field(max_length=200)]


class ColumnIn(BaseModel):
    name: str = Field(min_length=1, max_length=120)
    samples: list[Sample] = Field(default_factory=list, max_length=5)


class ElementIn(BaseModel):
    id: str = Field(min_length=1, max_length=100)
    kind: Literal["text", "image"]
    name: str = Field(default="", max_length=120)
    preview: str = Field(default="", max_length=300)


class SuggestRequest(BaseModel):
    columns: list[ColumnIn] = Field(min_length=1, max_length=60)
    elements: list[ElementIn] = Field(min_length=1, max_length=80)


class Pair(BaseModel):
    column: str
    element_id: str
    confidence: float = Field(ge=0, le=1)
    reason: str


class SuggestResponse(BaseModel):
    pairs: list[Pair]
    source: Literal["ai", "fallback"]


@router.post("/suggest", response_model=SuggestResponse)
def suggest(body: SuggestRequest, user_id: str = Depends(quota_guard)) -> dict[str, Any]:
    columns = [column.model_dump() for column in body.columns]
    elements = [element.model_dump() for element in body.elements]
    try:
        check_input(
            *(column["name"] for column in columns),
            *(sample for column in columns for sample in column["samples"]),
            *(element["name"] for element in elements),
            *(element["preview"] for element in elements),
        )
    except SafetyUnavailable:
        # Nothing is sent to the AI without a safety check; name matching needs no AI.
        return {"pairs": filter_pairs(heuristic_pairs(columns, elements), columns, elements), "source": "fallback"}
    user = INPUT_MARKER + json.dumps({"columns": columns, "elements": elements}, ensure_ascii=False)
    try:
        result = complete_json(TASK, SYSTEM, user, SCHEMA, max_tokens=4000)
        pairs, source = filter_pairs(result["pairs"], columns, elements), "ai"
    except (LLMError, LLMInvalidOutput, LLMRefusal):
        pairs, source = filter_pairs(heuristic_pairs(columns, elements), columns, elements), "fallback"
    check_output(*(pair["reason"] for pair in pairs))
    return {"pairs": pairs, "source": source}
