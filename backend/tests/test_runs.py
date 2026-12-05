import time

import pytest

from tests.conftest import USER

OTHER = {"X-User-Id": "someone-else"}
SCOPE = {"document_id": "doc1", "page_id": "master"}


def _record(key, status="ok", page="pg-1", reason=None):
    return {"key": key, "hash": f"h{key}", "page_id": page, "status": status, "reason": reason}


def _create(client, records, headers=USER):
    body = {**SCOPE, "source_name": "products.csv", "records": records}
    return client.post("/v1/runs", json=body, headers=headers)


def test_create_and_latest(client):
    created = _create(client, [_record("a1"), _record("b2", "shortened", reason="Tagline shortened to fit")])
    assert created.status_code == 200
    run_id = created.json()["run_id"]
    latest = client.get("/v1/runs/latest", params=SCOPE, headers=USER).json()["run"]
    assert latest["run_id"] == run_id
    assert latest["source_name"] == "products.csv"
    assert latest["created_at"] == created.json()["created_at"] == latest["updated_at"]
    assert latest["records"][1] == _record("b2", "shortened", reason="Tagline shortened to fit")
    assert set(latest) == {"run_id", "document_id", "page_id", "source_name", "created_at", "updated_at", "records"}


def test_latest_is_null_when_none(client):
    assert client.get("/v1/runs/latest", params=SCOPE, headers=USER).json() == {"run": None}


def test_latest_returns_newest(client):
    _create(client, [_record("a1")])
    time.sleep(0.002)
    newest = _create(client, [_record("z9")]).json()["run_id"]
    assert client.get("/v1/runs/latest", params=SCOPE, headers=USER).json()["run"]["run_id"] == newest


def test_patch_merges_by_key(client):
    run_id = _create(client, [_record("a1"), _record("b2")]).json()["run_id"]
    patched = client.patch(
        f"/v1/runs/{run_id}",
        json={"records": [_record("b2", "flagged", reason="Off-brand color"), _record("c3")]},
        headers=USER,
    )
    assert patched.status_code == 200
    assert patched.json()["count"] == 3
    assert patched.json()["run_id"] == run_id
    run = client.get("/v1/runs/latest", params=SCOPE, headers=USER).json()["run"]
    assert [r["key"] for r in run["records"]] == ["a1", "b2", "c3"]
    assert run["records"][1]["status"] == "flagged"
    assert run["updated_at"] == patched.json()["updated_at"]


def test_patch_other_users_run_is_404(client):
    run_id = _create(client, [_record("a1")]).json()["run_id"]
    response = client.patch(f"/v1/runs/{run_id}", json={"records": [_record("x")]}, headers=OTHER)
    assert response.status_code == 404
    assert client.patch("/v1/runs/doesnotexist", json={"records": []}, headers=USER).status_code == 404


def test_runs_are_per_user(client):
    _create(client, [_record("a1")])
    assert client.get("/v1/runs/latest", params=SCOPE, headers=OTHER).json() == {"run": None}
    assert client.delete("/v1/runs", params=SCOPE, headers=OTHER).json() == {"deleted": 0}


def test_delete(client):
    _create(client, [_record("a1")])
    _create(client, [_record("a1")])
    assert client.delete("/v1/runs", params=SCOPE, headers=USER).json() == {"deleted": 2}
    assert client.get("/v1/runs/latest", params=SCOPE, headers=USER).json() == {"run": None}


def test_only_recent_runs_are_kept(client):
    for _ in range(7):
        _create(client, [_record("a1")])
    assert client.delete("/v1/runs", params=SCOPE, headers=USER).json() == {"deleted": 5}


@pytest.mark.parametrize(
    "record",
    [
        {**_record("a1"), "status": "done"},
        {**_record("a1"), "key": "Jane Doe, jane@example.com"},  # row content is refused
        {**_record("a1"), "hash": "x" * 129},
        {**_record("a1"), "reason": "x" * 301},
    ],
)
def test_record_validation(client, record):
    assert _create(client, [record]).status_code == 422


def test_record_limit(client):
    assert _create(client, [_record(f"k{i}") for i in range(2001)]).status_code == 422


def test_requires_user(client):
    assert _create(client, [], headers={}).status_code == 401
    assert client.get("/v1/runs/latest", params=SCOPE).status_code == 401
