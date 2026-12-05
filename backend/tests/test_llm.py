import pytest

from app import llm
from app.llm import LLMInvalidOutput, complete_json, complete_text, provider_schema, register_mock
from tests.conftest import USER

SCHEMA = {
    "type": "object",
    "properties": {"items": {"type": "array", "items": {"type": "string", "maxLength": 10}, "minItems": 2}},
    "required": ["items"],
    "additionalProperties": False,
}


@pytest.fixture(autouse=True)
def _mock_env(make_client):
    make_client()  # configures LLM_PROVIDER=mock and fresh caches
    yield
    for task in ("t.ok", "t.retry", "t.bad", "t.text"):
        llm.unregister_mock(task)


def test_registered_mock_is_returned():
    register_mock("t.ok", lambda req: {"items": ["a", "b"]})
    assert complete_json("t.ok", "sys", "user", SCHEMA) == {"items": ["a", "b"]}


def test_mock_receives_images():
    seen = {}

    def responder(req):
        seen["images"] = req.images
        return {"items": ["a", "b"]}

    register_mock("t.ok", responder)
    complete_json("t.ok", "sys", "user", SCHEMA, images=[b"\x89PNG\r\n\x1a\n"])
    assert seen["images"] == [b"\x89PNG\r\n\x1a\n"]


def test_invalid_output_is_retried_once():
    register_mock("t.retry", lambda req: {"items": ["ok", "ok"]} if req.attempt else {"items": ["x"]})
    assert complete_json("t.retry", "sys", "user", SCHEMA) == {"items": ["ok", "ok"]}


def test_invalid_output_twice_raises():
    calls = []
    register_mock("t.bad", lambda req: calls.append(1) or {"items": "nope"})
    with pytest.raises(LLMInvalidOutput):
        complete_json("t.bad", "sys", "user", SCHEMA)
    assert len(calls) == 2


def test_unregistered_task_builds_from_schema():
    result = complete_json("t.unknown", "sys", "user", SCHEMA)
    assert isinstance(result["items"], list) and len(result["items"]) >= 2


def test_complete_text_mock():
    register_mock("t.text", lambda req: "hello")
    assert complete_text("t.text", "sys", "user") == "hello"
    assert "t.other" in complete_text("t.other", "sys", "user")


def test_provider_schema_strips_unsupported_constraints():
    out = provider_schema(SCHEMA)
    assert "minItems" not in out["properties"]["items"]
    assert "maxLength" not in out["properties"]["items"]["items"]
    assert out["additionalProperties"] is False


def test_image_media_type_detection():
    assert llm.image_media_type(b"\x89PNG\r\n\x1a\nrest") == "image/png"
    assert llm.image_media_type(b"\xff\xd8\xff\xe0") == "image/jpeg"
    with pytest.raises(llm.AppError):
        llm.image_media_type(b"not an image")


def test_copy_route_uses_mock(client):
    body = {"items": [{"id": "a", "text": "A really very bright summer poster", "max_chars": 24}]}
    response = client.post("/v1/copy/shorten", json=body, headers={"X-User-Id": "u1"})
    assert response.status_code == 200
    item = response.json()["items"][0]
    assert item["id"] == "a" and item["fits"] is True and len(item["text"]) <= 24


def test_retry_log_does_not_quote_model_output(client, caplog):
    import logging

    from app.llm import LLMInvalidOutput, complete_json, register_mock, unregister_mock

    schema = {
        "type": "object",
        "properties": {"text": {"type": "string", "maxLength": 3}},
        "required": ["text"],
        "additionalProperties": False,
    }
    register_mock("qa.leak", lambda req: {"text": "Jane Doe secret tagline"})
    try:
        with caplog.at_level(logging.WARNING, logger="app.llm"), pytest.raises(LLMInvalidOutput):
            complete_json("qa.leak", "sys", "user", schema)
    finally:
        unregister_mock("qa.leak")
    assert "invalid output for qa.leak" in caplog.text
    assert "$.text" in caplog.text
    assert "Jane Doe" not in caplog.text


def test_validation_error_log_has_no_submitted_values(client, caplog):
    import logging

    with caplog.at_level(logging.INFO, logger="app"):
        response = client.post(
            "/v1/copy/shorten",
            json={"items": [{"id": "a", "text": "Jane Doe secret", "max_chars": "lots"}]},
            headers=USER,
        )
    assert response.status_code == 422
    assert "validation error" in caplog.text
    assert "Jane Doe" not in caplog.text and "lots" not in caplog.text
