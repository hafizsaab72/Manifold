import time

from tests.conftest import USER

OTHER = {"X-User-Id": "someone-else"}
BINDING = {"version": 1, "pairs": [{"column": "price", "element_id": "e3"}], "fit": "shrink"}


def _put(client, page_id="p1", binding=BINDING, headers=USER, document_id="doc1"):
    return client.put(
        "/v1/bindings", json={"document_id": document_id, "page_id": page_id, "binding": binding}, headers=headers
    )


def test_save_and_get(client):
    saved = _put(client)
    assert saved.status_code == 200
    assert saved.json()["saved"] is True
    response = client.get("/v1/bindings", params={"document_id": "doc1", "page_id": "p1"}, headers=USER)
    assert response.json() == {"binding": BINDING, "updated_at": saved.json()["updated_at"]}


def test_missing_binding_is_null_not_404(client):
    response = client.get("/v1/bindings", params={"document_id": "doc1", "page_id": "nope"}, headers=USER)
    assert response.status_code == 200
    assert response.json() == {"binding": None, "updated_at": None}


def test_put_overwrites(client):
    _put(client)
    _put(client, binding={"version": 2})
    response = client.get("/v1/bindings", params={"document_id": "doc1", "page_id": "p1"}, headers=USER)
    assert response.json()["binding"] == {"version": 2}


def test_document_list_newest_first(client):
    _put(client, "p1")
    time.sleep(0.002)
    _put(client, "p2", {"version": 2})
    _put(client, "p9", document_id="doc2")
    data = client.get("/v1/bindings/document", params={"document_id": "doc1"}, headers=USER).json()
    assert [item["page_id"] for item in data["bindings"]] == ["p2", "p1"]
    assert data["bindings"][0]["binding"] == {"version": 2}
    assert set(data["bindings"][0]) == {"page_id", "binding", "updated_at"}


def test_users_are_isolated(client):
    _put(client)
    params = {"document_id": "doc1", "page_id": "p1"}
    assert client.get("/v1/bindings", params=params, headers=OTHER).json()["binding"] is None
    assert client.get("/v1/bindings/document", params={"document_id": "doc1"}, headers=OTHER).json() == {"bindings": []}
    assert client.delete("/v1/bindings", params=params, headers=OTHER).json() == {"deleted": False}
    assert client.get("/v1/bindings", params=params, headers=USER).json()["binding"] == BINDING


def test_delete(client):
    _put(client)
    params = {"document_id": "doc1", "page_id": "p1"}
    assert client.delete("/v1/bindings", params=params, headers=USER).json() == {"deleted": True}
    assert client.delete("/v1/bindings", params=params, headers=USER).json() == {"deleted": False}


def test_binding_too_large(client):
    response = _put(client, binding={"blob": "x" * (64 * 1024)})
    assert response.status_code == 413
    assert response.json()["error"]["code"] == "binding_too_large"


def test_binding_must_be_object(client):
    assert _put(client, binding=[1, 2]).status_code == 422
    assert _put(client, page_id="").status_code == 422


def test_requires_user(client):
    assert _put(client, headers={}).status_code == 401
    assert client.get("/v1/bindings", params={"document_id": "d", "page_id": "p"}).status_code == 401
    assert client.get("/v1/bindings/document", params={"document_id": "d"}).status_code == 401
