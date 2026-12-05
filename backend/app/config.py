"""Settings loaded from environment variables (and an optional .env file)."""

from functools import lru_cache
from typing import Literal

from pydantic import SecretStr
from pydantic_settings import BaseSettings, SettingsConfigDict

DEFAULT_MODELS = {
    "anthropic": "claude-sonnet-5-5",
    "openai": "gpt-5.5",
    # Comma-separated list: tried in order when a model is busy, missing or slow.
    "gemini": "gemini-3.5-flash-lite,gemini-3.1-flash-lite",
    "mock": "mock-1",
}


def _split(value: str) -> list[str]:
    return [item.strip() for item in value.split(",") if item.strip()]


class Settings(BaseSettings):
    model_config = SettingsConfigDict(env_file=(".env", "../.env"), extra="ignore")

    app_name: str = "manifold-backend"
    environment: Literal["development", "production", "test"] = "development"

    # LLM
    llm_provider: Literal["anthropic", "openai", "gemini", "mock"] = "mock"
    llm_model: str = ""  # empty -> DEFAULT_MODELS[llm_provider]
    llm_effort: Literal["", "low", "medium", "high"] = ""  # empty -> provider default
    llm_timeout_seconds: float = 90.0
    anthropic_api_key: SecretStr | None = None
    openai_api_key: SecretStr | None = None
    gemini_api_key: SecretStr | None = None

    # HTTP
    allowed_origins: str = "https://localhost:5241,http://localhost:5250"
    max_upload_mb: float = 10.0

    # Storage and limits
    database_url: str = "sqlite:///./data/app.db"
    daily_quota: int = 50
    # Comma-separated X-User-Id values with unlimited quota (e.g. marketplace reviewers),
    # or "*" to disable quota for everyone (only while an add-on is in review).
    reviewer_unlimited: str = ""
    # Per-user requests per minute on endpoints that cost third-party quota (0 = off).
    rate_limit_per_minute: int = 60
    # Separate per-minute budget for the image proxy (one request per record image; 0 = off).
    image_rate_limit_per_minute: int = 300

    # Safety
    safety_classifier: Literal["on", "off"] = "off"
    blocklist_file: str = ""  # empty -> app/blocklist.txt

    # Connectors (Google Sheets, HubSpot). OAuth tokens are stored encrypted with this Fernet key;
    # without a valid key the OAuth connectors report configured=false.
    token_encryption_key: SecretStr | None = None
    google_client_id: str = ""
    google_client_secret: SecretStr | None = None
    google_api_key: str = ""  # browser API key for the Google Picker (optional)
    google_project_number: str = ""  # Google Cloud project number, used as the Picker appId (optional)
    hubspot_client_id: str = ""
    hubspot_client_secret: SecretStr | None = None
    # Public https base URL of this backend (used to build the Google Picker popup URL).
    public_backend_url: str = "http://localhost:8000"
    source_max_mb: float = 5.0  # max CSV size fetched from a Google Sheets link
    image_max_mb: float = 8.0  # max image size served by the image proxy
    oauth_http_timeout_seconds: float = 20.0  # timeout for outbound calls (Google, HubSpot, sheets, images)

    @property
    def model(self) -> str:
        return self.llm_model or DEFAULT_MODELS[self.llm_provider]

    @property
    def origins(self) -> list[str]:
        return _split(self.allowed_origins)

    @property
    def reviewer_ids(self) -> set[str]:
        return set(_split(self.reviewer_unlimited))

    @property
    def max_upload_bytes(self) -> int:
        return int(self.max_upload_mb * 1024 * 1024)

    @property
    def source_max_bytes(self) -> int:
        return int(self.source_max_mb * 1024 * 1024)

    @property
    def image_max_bytes(self) -> int:
        return int(self.image_max_mb * 1024 * 1024)

    @property
    def backend_base_url(self) -> str:
        return self.public_backend_url.rstrip("/")


@lru_cache
def get_settings() -> Settings:
    return Settings()
