import pytest

from tests.conftest import USER

OTHER = {"X-User-Id": "someone-else"}


def test_get_defaults(client):
    response = client.get("/v1/brand", headers=USER)
    assert response.status_code == 200
    assert response.json() == {"colors": [], "fonts": [], "min_font_size": None, "updated_at": None}


def test_put_normalizes_and_dedupes(client):
    body = {
        "colors": ["#1a73e8", "1A73E8", "ff0000", "#00Ff00"],
        "fonts": ["SourceSans3-Regular", "Inter-Bold", "Inter-Bold"],
        "min_font_size": 12,
    }
    response = client.put("/v1/brand", json=body, headers=USER)
    assert response.status_code == 200
    data = response.json()
    assert data["colors"] == ["#1A73E8", "#FF0000", "#00FF00"]
    assert data["fonts"] == ["SourceSans3-Regular", "Inter-Bold"]
    assert data["min_font_size"] == 12
    assert data["updated_at"].endswith("Z")
    assert client.get("/v1/brand", headers=USER).json() == data


def test_put_replaces_profile(client):
    client.put("/v1/brand", json={"colors": ["#111111"], "fonts": [], "min_font_size": None}, headers=USER)
    data = client.put("/v1/brand", json={"colors": [], "fonts": ["Inter"], "min_font_size": 9.5}, headers=USER).json()
    assert data["colors"] == [] and data["fonts"] == ["Inter"] and data["min_font_size"] == 9.5


def test_invalid_color_names_value(client):
    response = client.put("/v1/brand", json={"colors": ["#12345G"], "fonts": []}, headers=USER)
    assert response.status_code == 400
    error = response.json()["error"]
    assert error["code"] == "invalid_color"
    assert "#12345G" in error["message"]


def test_invalid_font_names_value(client):
    response = client.put("/v1/brand", json={"colors": [], "fonts": ["Comic Sans MS"]}, headers=USER)
    assert response.status_code == 400
    error = response.json()["error"]
    assert error["code"] == "invalid_font"
    assert "Comic Sans MS" in error["message"]


@pytest.mark.parametrize(
    "body",
    [
        {"colors": ["#000000"] * 25, "fonts": []},
        {"colors": [], "fonts": ["Inter"] * 25},
        {"colors": [], "fonts": [], "min_font_size": 0},
        {"colors": [], "fonts": [], "min_font_size": 401},
    ],
)
def test_put_limits(client, body):
    assert client.put("/v1/brand", json=body, headers=USER).status_code == 422


def test_profiles_are_per_user(client):
    client.put("/v1/brand", json={"colors": ["#123456"], "fonts": []}, headers=USER)
    assert client.get("/v1/brand", headers=OTHER).json()["colors"] == []


def test_delete(client):
    client.put("/v1/brand", json={"colors": ["#123456"], "fonts": []}, headers=USER)
    assert client.delete("/v1/brand", headers=USER).json() == {"deleted": True}
    assert client.get("/v1/brand", headers=USER).json()["colors"] == []


def test_requires_user(client):
    assert client.get("/v1/brand").status_code == 401
    assert client.put("/v1/brand", json={"colors": [], "fonts": []}).status_code == 401
    assert client.delete("/v1/brand").status_code == 401
