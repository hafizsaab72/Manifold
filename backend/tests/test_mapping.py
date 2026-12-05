import json

import jsonschema
import pytest

from app import llm
from app.routers import mapping
from app.routers.mapping import SCHEMA, filter_pairs, heuristic_pairs, norm, tokens
from tests.conftest import USER

URL = "/v1/mapping/suggest"

COLUMNS = [
    {"name": "product_name", "samples": ["Lamp", "Chair"]},
    {"name": "tagline", "samples": ["Light up your evenings"]},
    {"name": "price", "samples": ["$79", "$120"]},
    {"name": "image_url", "samples": ["https://picsum.photos/400", "https://picsum.photos/401"]},
]
ELEMENTS = [
    {"id": "e1", "kind": "text", "name": "Product name", "preview": "Product name"},
    {"id": "e2", "kind": "text", "name": "Tagline", "preview": "Your tagline here"},
    {"id": "e3", "kind": "text", "name": "$00", "preview": "$00"},
    {"id": "e4", "kind": "image", "name": "Image", "preview": ""},
]
EXPECTED = {"e1": "product_name", "e2": "tagline", "e3": "price", "e4": "image_url"}


@pytest.fixture
def restore_mock():
    yield
    llm.register_mock(mapping.TASK, mapping._mock_suggest)


def _as_map(pairs):
    return {pair["element_id"]: pair["column"] for pair in pairs}


def test_suggest_with_mock_provider(client):
    response = client.post(URL, json={"columns": COLUMNS, "elements": ELEMENTS}, headers=USER)
    assert response.status_code == 200
    data = response.json()
    assert data["source"] == "ai"
    assert _as_map(data["pairs"]) == EXPECTED
    for pair in data["pairs"]:
        assert 0 <= pair["confidence"] <= 1
        assert pair["reason"]
    jsonschema.validate({"pairs": data["pairs"]}, SCHEMA)


def test_placeholder_token_wins(client):
    elements = [{"id": "x", "kind": "text", "name": "Text 1", "preview": "Only {{ price }} today"}]
    data = client.post(URL, json={"columns": COLUMNS, "elements": elements}, headers=USER).json()
    assert data["pairs"] == [
        {"column": "price", "element_id": "x", "confidence": 0.99, "reason": "Layer text has a {{price}} placeholder."}
    ]


def test_synonyms_and_cta(client):
    columns = [{"name": "Title", "samples": []}, {"name": "cta", "samples": ["Shop now"]}, {"name": "Description"}]
    elements = [
        {"id": "h", "kind": "text", "name": "Headline", "preview": "Big headline"},
        {"id": "b", "kind": "text", "name": "Button", "preview": "Shop now"},
        {"id": "s", "kind": "text", "name": "Subtitle", "preview": "Small print"},
    ]
    data = client.post(URL, json={"columns": columns, "elements": elements}, headers=USER).json()
    assert _as_map(data["pairs"]) == {"h": "Title", "b": "cta", "s": "Description"}


def test_ai_output_is_post_filtered(client, restore_mock):
    llm.register_mock(
        mapping.TASK,
        lambda req: {
            "pairs": [
                {"column": "product_name", "element_id": "e1", "confidence": 0.6, "reason": "a"},
                {"column": "tagline", "element_id": "e1", "confidence": 0.9, "reason": "better"},
                {"column": "ghost", "element_id": "e2", "confidence": 0.9, "reason": "unknown column"},
                {"column": "price", "element_id": "nope", "confidence": 0.9, "reason": "unknown element"},
                {"column": "price", "element_id": "e4", "confidence": 0.9, "reason": "not a URL column"},
                {"column": "image_url", "element_id": "e4", "confidence": 0.5, "reason": "ok"},
            ]
        },
    )
    data = client.post(URL, json={"columns": COLUMNS, "elements": ELEMENTS}, headers=USER).json()
    assert data["source"] == "ai"
    assert data["pairs"] == [
        {"column": "tagline", "element_id": "e1", "confidence": 0.9, "reason": "better"},
        {"column": "image_url", "element_id": "e4", "confidence": 0.5, "reason": "ok"},
    ]


@pytest.mark.parametrize("error", [llm.LLMError(), llm.LLMInvalidOutput(), llm.LLMRefusal()])
def test_falls_back_to_heuristic_when_ai_fails(client, restore_mock, error):
    def fail(req):
        raise error

    llm.register_mock(mapping.TASK, fail)
    data = client.post(URL, json={"columns": COLUMNS, "elements": ELEMENTS}, headers=USER).json()
    assert data["source"] == "fallback"
    assert _as_map(data["pairs"]) == EXPECTED


def test_mock_parses_input_marker():
    user = mapping.INPUT_MARKER + json.dumps({"columns": COLUMNS, "elements": ELEMENTS})
    out = mapping._mock_suggest(llm.MockRequest(task=mapping.TASK, system="", user=user))
    jsonschema.validate(out, SCHEMA)
    assert _as_map(out["pairs"]) == EXPECTED


def test_image_element_without_url_column_gets_nothing():
    columns = [{"name": "name", "samples": ["Lamp"]}]
    elements = [{"id": "i", "kind": "image", "name": "Photo", "preview": ""}]
    assert heuristic_pairs(columns, elements) == []
    assert filter_pairs([{"column": "name", "element_id": "i", "confidence": 1, "reason": ""}], columns, elements) == []


def test_tokens_and_norm():
    assert tokens("productName_v2") == ["product", "name", "v2"]
    assert norm("Product name") == norm("product_name") == "productname"


def test_safety_blocks_input(client):
    columns = [{"name": "notes", "samples": ["sieg heil"]}]
    response = client.post(URL, json={"columns": columns, "elements": ELEMENTS}, headers=USER)
    assert response.status_code == 422
    assert response.json()["error"]["code"] == "content_blocked"


def test_safety_blocks_layer_preview(client):
    elements = [{"id": "e", "kind": "text", "name": "Text", "preview": "SIEG HEIL"}]
    response = client.post(URL, json={"columns": COLUMNS, "elements": elements}, headers=USER)
    assert response.json()["error"]["code"] == "content_blocked"


def test_quota(make_client):
    client = make_client(DAILY_QUOTA="0")
    response = client.post(URL, json={"columns": COLUMNS, "elements": ELEMENTS}, headers=USER)
    assert response.status_code == 429


def test_requires_user(client):
    assert client.post(URL, json={"columns": COLUMNS, "elements": ELEMENTS}).status_code == 401


@pytest.mark.parametrize(
    "body",
    [
        {"columns": [], "elements": ELEMENTS},
        {"columns": COLUMNS, "elements": []},
        {"columns": [{"name": "x", "samples": ["a"] * 6}], "elements": ELEMENTS},
        {"columns": COLUMNS, "elements": [{"id": "e", "kind": "video", "name": "", "preview": ""}]},
        {"columns": [{"name": f"c{i}"} for i in range(61)], "elements": ELEMENTS},
    ],
)
def test_validation(client, body):
    assert client.post(URL, json=body, headers=USER).status_code == 422
