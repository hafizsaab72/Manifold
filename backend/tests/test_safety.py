import pytest

from app.errors import AppError
from app.safety import DEFAULT_BLOCKLIST, blocklisted, check_input, check_output, hash_term
from tests.conftest import USER


def test_blocklist_matches_whole_words_case_insensitive(client):
    assert blocklisted("this has SIEG HEIL inside")
    assert blocklisted("Sieg-heil!")  # punctuation between words is ignored
    assert not blocklisted("siege heils is a different phrase")


def test_shipped_blocklist_is_hashed_and_covers_the_starter_categories():
    lines = [line.strip() for line in DEFAULT_BLOCKLIST.read_text().splitlines()]
    entries = [line for line in lines if line and not line.startswith("#")]
    assert len(entries) >= 50
    assert all(line.startswith("sha256:") for line in entries), "keep the shipped list hashed"
    assert {line.split()[1] for line in entries} == {"slur", "csam", "extremism"}


@pytest.mark.parametrize(
    "text",
    [
        "Trailhead Daypack 22L",
        "Summit Down Jacket, $189",
        "Scunthorpe store opening",
        "A chink in the armour",
        "Spic and Span cleaning day",
        "Our killer feature: kill the noise",
    ],
)
def test_shipped_blocklist_allows_ordinary_copy(client, text):
    assert not blocklisted(text)


def test_hashed_entries_match_phrases(make_client, tmp_path):
    custom = tmp_path / "block.txt"
    custom.write_text(f"sha256:{hash_term('zebra crossing')} custom\nplainword\n")
    make_client(BLOCKLIST_FILE=str(custom))
    assert blocklisted("Look at the ZEBRA, crossing!")
    assert blocklisted("a plainword here")
    assert not blocklisted("zebra crossings")


def test_hash_helper_cli():
    import subprocess
    import sys

    out = subprocess.run(
        [sys.executable, "-m", "app.safety", "hash", "Zebra  Crossing", "custom"],
        capture_output=True,
        text=True,
        check=True,
    ).stdout.strip()
    assert out == f"sha256:{hash_term('zebra crossing')} custom"


def test_check_input_raises_friendly_422(client):
    with pytest.raises(AppError) as info:
        check_input("sieg heil")
    assert info.value.status == 422
    assert info.value.code == "content_blocked"
    assert "add-on" in info.value.message


def test_check_output_allows_clean_text(client):
    check_output("A friendly caption")


def test_custom_blocklist_file(make_client, tmp_path):
    custom = tmp_path / "block.txt"
    custom.write_text("# comment\nzebra crossing\n")
    make_client(BLOCKLIST_FILE=str(custom))
    assert blocklisted("Look at the Zebra Crossing")
    assert not blocklisted("sieg heil")


def test_classifier_mock_allows_clean_text(make_client):
    make_client(SAFETY_CLASSIFIER="on")
    check_input("A summer sale poster")


def test_route_blocks_input(client):
    response = client.post(
        "/v1/copy/shorten", json={"items": [{"id": "a", "text": "sieg heil", "max_chars": 9}]}, headers=USER
    )
    assert response.status_code == 422
    assert response.json()["error"]["code"] == "content_blocked"


# ---------------------------------------------------------------------------
# Fail closed
# ---------------------------------------------------------------------------

SUGGEST = {
    "columns": [{"name": "product_name", "samples": ["Lamp"]}],
    "elements": [{"id": "t1", "kind": "text", "name": "Text 1", "preview": "Product name"}],
}


class _BrokenModeration:
    def __init__(self, *args, **kwargs):
        self.moderations = self

    def create(self, **kwargs):
        raise RuntimeError("moderation down")


def test_moderation_failure_fails_closed(make_client, monkeypatch):
    import openai

    make_client(OPENAI_API_KEY="sk-test")
    monkeypatch.setattr(openai, "OpenAI", _BrokenModeration)
    for check in (check_input, check_output):
        with pytest.raises(AppError) as info:
            check("A summer sale poster")
        assert info.value.status == 503
        assert info.value.code == "safety_unavailable"


def test_classifier_failure_fails_closed(make_client, monkeypatch):
    from app import safety

    make_client(SAFETY_CLASSIFIER="on")

    def boom(*args, **kwargs):
        raise RuntimeError("provider down")

    monkeypatch.setattr(safety, "complete_json", boom)
    with pytest.raises(AppError) as info:
        check_input("A summer sale poster")
    assert info.value.code == "safety_unavailable"


def test_production_without_model_check_refuses_shortening(make_client):
    client = make_client(ENVIRONMENT="production", LLM_PROVIDER="anthropic", ANTHROPIC_API_KEY="sk-ant-test")
    body = {"items": [{"id": "a", "text": "A long product line", "max_chars": 9}]}
    response = client.post("/v1/copy/shorten", json=body, headers=USER)
    assert response.status_code == 503
    assert response.json()["error"]["code"] == "safety_unavailable"


def test_production_without_model_check_mapping_falls_back_to_names(make_client, monkeypatch):
    from app import llm

    def never(*args, **kwargs):
        raise AssertionError("no text may reach the AI without a safety check")

    monkeypatch.setattr(llm, "complete_json", never)
    client = make_client(ENVIRONMENT="production", LLM_PROVIDER="anthropic", ANTHROPIC_API_KEY="sk-ant-test")
    response = client.post("/v1/mapping/suggest", json=SUGGEST, headers=USER)
    assert response.status_code == 200
    assert response.json()["source"] == "fallback"


def test_production_with_classifier_is_allowed_to_check(make_client):
    from app.safety import model_check_configured, model_check_required

    make_client(ENVIRONMENT="production", LLM_PROVIDER="anthropic", SAFETY_CLASSIFIER="on")
    assert model_check_required() and model_check_configured()


def test_mock_provider_needs_no_model_check(make_client):
    make_client(ENVIRONMENT="production", LLM_PROVIDER="mock")
    check_input("A summer sale poster")


def test_startup_logs_error_without_model_check(make_client, caplog):
    import logging

    with caplog.at_level(logging.ERROR, logger="app"):
        make_client(ENVIRONMENT="production", LLM_PROVIDER="anthropic", ANTHROPIC_API_KEY="sk-ant-test")
    assert "No model-based safety check is configured" in caplog.text
