from tests.conftest import USER

BODY = {"items": [{"id": "a", "text": "hello", "max_chars": 20}]}


def _call(client, headers=USER):
    return client.post("/v1/copy/shorten", json=BODY, headers=headers)


def test_missing_user_id_is_401(client):
    response = client.post("/v1/copy/shorten", json=BODY)
    assert response.status_code == 401
    assert response.json()["error"]["code"] == "missing_user"


def test_quota_blocks_after_limit(make_client):
    client = make_client(DAILY_QUOTA="2")
    assert _call(client).status_code == 200
    assert _call(client).status_code == 200
    blocked = _call(client)
    assert blocked.status_code == 429
    assert blocked.json()["error"]["code"] == "quota_exceeded"
    assert client.get("/v1/usage", headers=USER).json() == {"used": 2, "limit": 2, "unlimited": False}


def test_quota_is_per_user(make_client):
    client = make_client(DAILY_QUOTA="1")
    assert _call(client).status_code == 200
    assert _call(client, {"X-User-Id": "someone-else"}).status_code == 200
    assert _call(client).status_code == 429


def test_reviewer_unlimited_bypass(make_client):
    client = make_client(DAILY_QUOTA="1", REVIEWER_UNLIMITED="reviewer-1, reviewer-2")
    reviewer = {"X-User-Id": "reviewer-2"}
    for _ in range(3):
        assert _call(client, reviewer).status_code == 200
    assert client.get("/v1/usage", headers=reviewer).json()["unlimited"] is True


def test_reviewer_unlimited_star(make_client):
    client = make_client(DAILY_QUOTA="1", REVIEWER_UNLIMITED="*")
    for _ in range(3):
        assert _call(client).status_code == 200


def test_earlier_days_are_dropped(client):
    from datetime import date

    from app.quota import consume_quota
    from app.store import engine, usage

    with engine().begin() as conn:
        conn.execute(usage.insert().values(user_id="old-user", day=date(2020, 1, 1), count=7))
    consume_quota("old-user")
    with engine().connect() as conn:
        rows = conn.execute(usage.select().where(usage.c.user_id == "old-user")).all()
    assert len(rows) == 1 and rows[0].count == 1 and rows[0].day != date(2020, 1, 1)
