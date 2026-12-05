import pytest
from fastapi.testclient import TestClient

from app import llm, ratelimit, safety, store
from app.config import get_settings

ORIGIN = "https://localhost:5241"


def _clear_caches() -> None:
    get_settings.cache_clear()
    store._engine_for.cache_clear()
    safety._load_blocklist.cache_clear()
    llm._provider_for.cache_clear()
    ratelimit.reset()


@pytest.fixture
def make_client(tmp_path, monkeypatch):
    """Build a TestClient with env overrides, e.g. make_client(DAILY_QUOTA="2")."""
    clients = []

    def _make(**env: str) -> TestClient:
        base = {
            "LLM_PROVIDER": "mock",
            "DATABASE_URL": f"sqlite:///{tmp_path}/test.db",
            "ALLOWED_ORIGINS": ORIGIN,
            "DAILY_QUOTA": "50",
            "REVIEWER_UNLIMITED": "",
            "SAFETY_CLASSIFIER": "off",
            "OPENAI_API_KEY": "",
            "ANTHROPIC_API_KEY": "",
            "ENVIRONMENT": "test",
            "TOKEN_ENCRYPTION_KEY": "",
            "GOOGLE_CLIENT_ID": "",
            "GOOGLE_CLIENT_SECRET": "",
            "GOOGLE_API_KEY": "",
            "GOOGLE_PROJECT_NUMBER": "",
            "HUBSPOT_CLIENT_ID": "",
            "HUBSPOT_CLIENT_SECRET": "",
            "PUBLIC_BACKEND_URL": "http://localhost:8000",
            "SOURCE_MAX_MB": "5",
            "IMAGE_MAX_MB": "8",
            "RATE_LIMIT_PER_MINUTE": "60",
            "IMAGE_RATE_LIMIT_PER_MINUTE": "300",
        }
        for key, value in {**base, **env}.items():
            monkeypatch.setenv(key, value)
        _clear_caches()
        from app.main import create_app

        client = TestClient(create_app())
        client.__enter__()
        clients.append(client)
        return client

    yield _make
    for client in clients:
        client.__exit__(None, None, None)
    _clear_caches()


@pytest.fixture
def client(make_client):
    return make_client()


USER = {"X-User-Id": "test-user-1"}


class FakeWeb:
    """Answers outbound httpx calls made through app.routers._http.http_client (no network).

    web.add("GET", "https://host/path", httpx.Response(...) or callable(request) -> Response)
    Routes match when the full request URL starts with the given prefix; the longest
    prefix wins. Unmatched requests fail the test. A request pinned to an IP address (Host header
    naming another host) is matched by the URL it stands for, https://<Host header>/path.
    """

    def __init__(self):
        self.routes: list[tuple[str, str, object]] = []
        self.requests: list = []

    def add(self, method: str, prefix: str, reply) -> None:
        self.routes.append((method.upper(), prefix, reply))

    @staticmethod
    def logical_url(request) -> str:
        import ipaddress

        host = request.headers.get("host", "")
        try:
            ipaddress.ip_address(request.url.host)
        except ValueError:
            return str(request.url)
        if not host or host == request.url.netloc.decode():
            return str(request.url)
        return f"{request.url.scheme}://{host}{request.url.raw_path.decode()}"

    def handler(self, request):
        self.requests.append(request)
        url = self.logical_url(request)
        matches = [r for r in self.routes if r[0] == request.method and url.startswith(r[1])]
        if not matches:
            raise AssertionError(f"unexpected outbound request: {request.method} {request.url}")
        reply = max(matches, key=lambda r: len(r[1]))[2]
        return reply(request) if callable(reply) else reply

    def calls(self, prefix: str) -> list:
        return [r for r in self.requests if self.logical_url(r).startswith(prefix)]


@pytest.fixture
def web(monkeypatch):
    import httpx

    from app.routers import _http

    fake = FakeWeb()
    monkeypatch.setattr(
        _http, "http_client", lambda: httpx.Client(transport=httpx.MockTransport(fake.handler), follow_redirects=False)
    )
    return fake


@pytest.fixture
def fernet_key() -> str:
    from cryptography.fernet import Fernet

    return Fernet.generate_key().decode()


@pytest.fixture
def connectors(make_client, fernet_key):
    """A client with Google (incl. Picker) and HubSpot configured."""
    return make_client(
        TOKEN_ENCRYPTION_KEY=fernet_key,
        GOOGLE_CLIENT_ID="gid.apps.googleusercontent.com",
        GOOGLE_CLIENT_SECRET="gsecret",
        GOOGLE_API_KEY="browser-key",
        GOOGLE_PROJECT_NUMBER="123456",
        HUBSPOT_CLIENT_ID="hub-id",
        HUBSPOT_CLIENT_SECRET="hub-secret",
        PUBLIC_BACKEND_URL="https://api.example.com/",
    )


def store_token(user_id: str, provider: str, access: str = "access-1", expires_in: float = 3600, account=None):
    """Save a token directly (as if the user had connected)."""
    import time

    from app.routers._tokens import save_tokens

    save_tokens(
        user_id,
        provider,
        {"access_token": access, "refresh_token": "refresh-1", "expires_at": time.time() + expires_in},
        account,
    )
