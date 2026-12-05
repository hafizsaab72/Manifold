import pytest

from app import llm
from app.routers import copy as copy_router
from app.routers.copy import mock_shorten, trim_to_budget
from tests.conftest import USER

URL = "/v1/copy/shorten"


@pytest.fixture
def restore_mock():
    yield
    llm.register_mock(copy_router.TASK, copy_router._mock)


@pytest.mark.parametrize(
    ("text", "budget", "expected"),
    [
        ("Short", 10, "Short"),
        ("Bright lamps for every room", 20, "Bright lamps"),
        ("Fresh, bold, and bright", 12, "Fresh, bold"),
        ("Hello world, again", 12, "Hello world"),
        ("Supercalifragilistic", 8, "Supercal"),
        ("Coffee and cake", 11, "Coffee"),
        ("Done. Next sentence here", 6, "Done."),
        ("  lots   of   space  ", 20, "lots of space"),
        ("Word - another", 6, "Word"),
    ],
)
def test_trim_to_budget(text, budget, expected):
    result = trim_to_budget(text, budget)
    assert result == expected
    assert len(result) <= budget
    assert not result.endswith("...")


def test_trim_to_budget_exact_boundary():
    assert trim_to_budget("Bright lamps", 12) == "Bright lamps"
    assert trim_to_budget("Bright lamps glow", 12) == "Bright lamps"


def test_mock_shorten_drops_fillers_first():
    assert mock_shorten("A really very bright lamp", 18) == "A bright lamp"
    assert mock_shorten("The very best lamp", 13) == "The best lamp"
    assert mock_shorten("Already fits", 40) == "Already fits"


def test_shorten_with_mock_provider(client):
    body = {
        "items": [
            {
                "id": "a",
                "text": "The really very best reading lamp for cosy evenings",
                "max_chars": 30,
                "field": "tagline",
            },
            {"id": "b", "text": "Fits fine", "max_chars": 20},
        ],
        "tone": "warm",
    }
    response = client.post(URL, json=body, headers=USER)
    assert response.status_code == 200
    items = response.json()["items"]
    assert [item["id"] for item in items] == ["a", "b"]
    assert all(item["fits"] for item in items)
    assert len(items[0]["text"]) <= 30
    assert items[0]["text"] == "Best reading lamp for cosy"
    assert items[1]["text"] == "Fits fine"
    assert set(items[0]) == {"id", "text", "fits"}


def test_model_output_is_enforced(client, restore_mock):
    llm.register_mock(
        copy_router.TASK,
        lambda req: {
            "items": [
                {"id": "a", "text": "This answer is still far too long for the budget"},
                {"id": "zzz", "text": "x"},
            ]
        },
    )
    body = {
        "items": [
            {"id": "a", "text": "Original text", "max_chars": 16},
            {"id": "b", "text": "Missing from the model", "max_chars": 12},
        ]
    }
    items = client.post(URL, json=body, headers=USER).json()["items"]
    assert items == [
        {"id": "a", "text": "This answer is", "fits": True},
        {"id": "b", "text": "Missing", "fits": True},  # trailing connector dropped,
    ]


def test_safety_blocks_input(client):
    body = {"items": [{"id": "a", "text": "Buy sieg heil now", "max_chars": 10}]}
    response = client.post(URL, json=body, headers=USER)
    assert response.status_code == 422
    assert response.json()["error"]["code"] == "content_blocked"


def test_safety_blocks_output(client, restore_mock):
    llm.register_mock(copy_router.TASK, lambda req: {"items": [{"id": "a", "text": "sieg heil"}]})
    response = client.post(URL, json={"items": [{"id": "a", "text": "Fine text", "max_chars": 30}]}, headers=USER)
    assert response.status_code == 422
    assert response.json()["error"]["code"] == "content_blocked"


def test_quota_one_unit_per_call(make_client):
    client = make_client(DAILY_QUOTA="1")
    body = {"items": [{"id": str(i), "text": "Some words here", "max_chars": 8} for i in range(5)]}
    assert client.post(URL, json=body, headers=USER).status_code == 200
    assert client.get("/v1/usage", headers=USER).json()["used"] == 1
    assert client.post(URL, json=body, headers=USER).status_code == 429


def test_quota_zero(make_client):
    client = make_client(DAILY_QUOTA="0")
    response = client.post(URL, json={"items": [{"id": "a", "text": "x", "max_chars": 4}]}, headers=USER)
    assert response.status_code == 429


def test_requires_user(client):
    assert client.post(URL, json={"items": [{"id": "a", "text": "x", "max_chars": 4}]}).status_code == 401


@pytest.mark.parametrize(
    "body",
    [
        {"items": []},
        {"items": [{"id": "a", "text": "x", "max_chars": 3}]},
        {"items": [{"id": "a", "text": "x" * 2001, "max_chars": 10}]},
        {"items": [{"id": "a", "text": "x", "max_chars": 10}] * 51},
    ],
)
def test_validation(client, body):
    assert client.post(URL, json=body, headers=USER).status_code == 422
