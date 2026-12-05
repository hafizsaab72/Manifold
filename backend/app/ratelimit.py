"""Per-user request rate guard for endpoints that cost money or third-party quota without using
the daily AI quota: sheet-link fetches, Google Sheets and HubSpot reads, OAuth code exchanges,
Picker sessions (RATE_LIMIT_PER_MINUTE) and the image proxy (IMAGE_RATE_LIMIT_PER_MINUTE, a separate
and larger budget because one generation run loads one image per record).

In-memory sliding window per process: good enough for one instance; with several instances each
one applies the limit on its own. Use as a dependency:

    @router.post("/fetch")
    def fetch(..., user_id: str = Depends(rate_guard)): ...
"""

from __future__ import annotations

import threading
import time
from collections import deque

from fastapi import Header

from app.config import get_settings
from app.errors import AppError
from app.quota import current_user

WINDOW_SECONDS = 60.0
_MAX_TRACKED_USERS = 10_000

_hits: dict[str, deque[float]] = {}
_lock = threading.Lock()


def reset() -> None:
    with _lock:
        _hits.clear()


def check_rate(user_id: str, now: float | None = None, *, bucket: str = "default", limit: int | None = None) -> None:
    """Records one request for `user_id` in `bucket`; raises 429 rate_limited when over `limit`
    (default RATE_LIMIT_PER_MINUTE). A limit of 0 or less turns the guard off."""
    limit = get_settings().rate_limit_per_minute if limit is None else limit
    if limit <= 0:
        return
    now = time.monotonic() if now is None else now
    key = f"{bucket}\x00{user_id}"
    with _lock:
        window = _hits.get(key)
        if window is None:
            if len(_hits) >= _MAX_TRACKED_USERS:
                # Drop users whose last request is outside the window, then the oldest entry.
                for key in [k for k, v in _hits.items() if not v or v[-1] <= now - WINDOW_SECONDS]:
                    del _hits[key]
                if len(_hits) >= _MAX_TRACKED_USERS:
                    _hits.pop(next(iter(_hits)))
            window = _hits[key] = deque()
        while window and window[0] <= now - WINDOW_SECONDS:
            window.popleft()
        if len(window) >= limit:
            raise AppError(429, "rate_limited", "That's a lot of requests in a short time. Please wait a minute.")
        window.append(now)


def rate_guard(x_user_id: str | None = Header(default=None)) -> str:
    """Dependency: validates X-User-Id and applies the per-minute rate guard."""
    user_id = current_user(x_user_id)
    check_rate(user_id)
    return user_id


def image_rate_guard(x_user_id: str | None = Header(default=None)) -> str:
    """Dependency for the image proxy: its own per-minute budget (IMAGE_RATE_LIMIT_PER_MINUTE)."""
    user_id = current_user(x_user_id)
    check_rate(user_id, bucket="image", limit=get_settings().image_rate_limit_per_minute)
    return user_id
