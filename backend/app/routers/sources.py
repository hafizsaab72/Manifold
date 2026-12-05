"""Data sources: published Google Sheets links, connected Google Sheets, HubSpot, and an image proxy.

Nothing fetched here is stored: rows and images are passed straight back to the panel.
"""

from __future__ import annotations

import ipaddress
import logging
import re
import socket
from typing import Annotated, Any, Literal
from urllib.parse import parse_qs, quote, urlsplit

import httpx
from fastapi import APIRouter, Depends, Query
from fastapi.responses import Response
from pydantic import BaseModel, Field

from app.config import get_settings
from app.errors import AppError
from app.ratelimit import image_rate_guard, rate_guard
from app.routers import _http
from app.routers._tokens import get_access_token, not_connected

logger = logging.getLogger("app.sources")

router = APIRouter(prefix="/v1/sources", tags=["sources"])

# ---------------------------------------------------------------------------
# Published Google Sheets link -> CSV
# ---------------------------------------------------------------------------

UNSUPPORTED_URL = "Paste a Google Sheets link (File > Share > Publish to web, CSV)."
NOT_PUBLIC = (
    "That sheet isn't public yet. In Google Sheets choose File > Share > Publish to web (CSV), "
    'or share it as "Anyone with the link", then try again.'
)
SHEET_UNAVAILABLE = "Google Sheets couldn't send that sheet. Check the link and try again."
SHEET_TOO_LARGE = "That sheet is too large to load. Try a smaller sheet or fewer rows."

_ID = r"[A-Za-z0-9_-]+"
_PUB_PATH = re.compile(rf"^/spreadsheets/(?:u/\d+/)?d/e/({_ID})/(pubhtml|pub)(?:/.*)?$")
_DOC_PATH = re.compile(rf"^/spreadsheets/(?:u/\d+/)?d/({_ID})(?:/.*)?$")
_GID = re.compile(r"^\d{1,12}$")


def _unsupported() -> AppError:
    return AppError(400, "unsupported_url", UNSUPPORTED_URL)


def _gid(query: str, fragment: str) -> str | None:
    for part in (fragment, query):
        values = parse_qs(part).get("gid")
        if values and _GID.match(values[0]):
            return values[0]
    return None


def to_csv_export_url(url: str) -> str:
    """Convert a Google Sheets edit, share or publish link into its CSV download URL."""
    try:
        parts = urlsplit(url.strip())
    except ValueError as exc:
        raise _unsupported() from exc
    if parts.scheme.lower() != "https" or (parts.hostname or "").lower() != "docs.google.com":
        raise _unsupported()
    if parts.username or parts.password or parts.port not in (None, 443):
        raise _unsupported()
    gid = _gid(parts.query, parts.fragment)
    suffix = f"&gid={gid}" if gid else ""

    published = _PUB_PATH.match(parts.path)
    if published:
        return f"https://docs.google.com/spreadsheets/d/e/{published.group(1)}/pub?output=csv{suffix}"
    document = _DOC_PATH.match(parts.path)
    if document and document.group(1) != "e":
        return f"https://docs.google.com/spreadsheets/d/{document.group(1)}/export?format=csv{suffix}"
    raise _unsupported()


def _check_sheet_hop(url: str) -> None:
    """Only Google's own hosts are allowed, so the request goes to the URL as is."""
    parts = urlsplit(url)
    host = (parts.hostname or "").lower()
    if parts.scheme == "https" and host == "accounts.google.com":
        # Google sends private sheets to its sign-in page.
        raise AppError(400, "sheet_not_public", NOT_PUBLIC)
    if parts.scheme != "https" or not (host == "docs.google.com" or host.endswith(".googleusercontent.com")):
        raise _unsupported()


def _reject_html(response: httpx.Response) -> None:
    content_type = response.headers.get("content-type", "").split(";")[0].strip().lower()
    if content_type == "text/html":
        raise AppError(400, "sheet_not_public", NOT_PUBLIC)


def _looks_like_html(body: bytes) -> bool:
    head = body[:512].lstrip(b"\xef\xbb\xbf \t\r\n").lower()
    return head.startswith((b"<!doctype", b"<html"))


def _decode(body: bytes) -> str:
    try:
        return body.decode("utf-8-sig")
    except UnicodeDecodeError:
        return body.decode("latin-1")


class FetchRequest(BaseModel):
    url: str = Field(min_length=1, max_length=2000)


class FetchResponse(BaseModel):
    csv: str
    export_url: str
    bytes: int


@router.post("/fetch", response_model=FetchResponse)
def fetch_sheet(body: FetchRequest, user_id: str = Depends(rate_guard)) -> dict:
    export_url = to_csv_export_url(body.url)
    settings = get_settings()
    try:
        fetched = _http.fetch_limited(
            export_url,
            check_hop=_check_sheet_hop,
            max_bytes=settings.source_max_bytes,
            accept_body=_reject_html,
        )
    except _http.TooLarge as exc:
        raise AppError(413, "source_too_large", SHEET_TOO_LARGE) from exc
    except (_http.TooManyRedirects, httpx.HTTPError) as exc:
        logger.info("sheet fetch failed: %s", exc)
        raise AppError(400, "sheet_unavailable", SHEET_UNAVAILABLE) from exc
    if fetched.status in (401, 403):
        raise AppError(400, "sheet_not_public", NOT_PUBLIC)
    if fetched.status != 200:
        raise AppError(400, "sheet_unavailable", SHEET_UNAVAILABLE)
    if _looks_like_html(fetched.body):
        raise AppError(400, "sheet_not_public", NOT_PUBLIC)
    return {"csv": _decode(fetched.body), "export_url": export_url, "bytes": len(fetched.body)}


# ---------------------------------------------------------------------------
# Image proxy (lets the panel place images from row URLs without CORS problems)
# ---------------------------------------------------------------------------

IMAGE_BLOCKED = "That image link can't be used. Use a public http or https image link."
IMAGE_UNAVAILABLE = "That image could not be loaded. Check the link opens in a browser."
IMAGE_TOO_LARGE = "That image is too large. Use an image under {mb:g} MB."
UNSUPPORTED_IMAGE = "Use PNG, JPEG or WebP image links."
IMAGE_TYPES = {"image/png", "image/jpeg", "image/jpg", "image/webp"}


def _resolve(host: str) -> list[str]:
    """IP addresses for `host`. Module-level so tests can replace it."""
    infos = socket.getaddrinfo(host, None, proto=socket.IPPROTO_TCP)
    return sorted({str(info[4][0]) for info in infos})


_NAT64 = ipaddress.ip_network("64:ff9b::/96")


def _blocked_ip(address: str) -> bool:
    try:
        ip = ipaddress.ip_address(address.split("%")[0])
    except ValueError:
        return True
    if isinstance(ip, ipaddress.IPv6Address):
        # IPv6 forms that carry an IPv4 address: check the embedded address as well.
        embedded = [ip.ipv4_mapped, ip.sixtofour, *(ip.teredo or ())]
        if ip in _NAT64:
            embedded.append(ipaddress.IPv4Address(int(ip) & 0xFFFFFFFF))
        if any(inner is not None and _blocked_ip(str(inner)) for inner in embedded):
            return True
        if ip.ipv4_mapped:
            ip = ip.ipv4_mapped
    return (
        ip.is_private
        or ip.is_loopback
        or ip.is_link_local
        or ip.is_multicast
        or ip.is_reserved
        or ip.is_unspecified
        or not ip.is_global
    )


def _check_image_hop(url: str) -> str:
    """Refuses non-http(s) URLs and hosts that resolve to any non-public address. Returns the vetted
    address the request must be sent to (fetch_limited connects to it directly, so the name is
    not resolved a second time)."""
    blocked = AppError(400, "image_blocked", IMAGE_BLOCKED)
    try:
        parts = urlsplit(url)
        port = parts.port
    except ValueError as exc:
        raise blocked from exc
    host = parts.hostname
    if parts.scheme not in ("http", "https") or not host or parts.username or parts.password:
        raise blocked
    if port is not None and not 0 < port < 65536:
        raise blocked
    try:
        addresses = [str(ipaddress.ip_address(host))]
    except ValueError:
        try:
            addresses = _resolve(host)
        except (OSError, UnicodeError) as exc:
            raise AppError(502, "image_unavailable", IMAGE_UNAVAILABLE) from exc
    if not addresses or any(_blocked_ip(address) for address in addresses):
        raise blocked
    return addresses[0]


def image_type(data: bytes) -> str | None:
    if data.startswith(b"\x89PNG\r\n\x1a\n"):
        return "image/png"
    if data.startswith(b"\xff\xd8\xff"):
        return "image/jpeg"
    if data[:4] == b"RIFF" and data[8:12] == b"WEBP":
        return "image/webp"
    return None


def _require_image_type(response: httpx.Response) -> None:
    content_type = response.headers.get("content-type", "").split(";")[0].strip().lower()
    if content_type not in IMAGE_TYPES:
        raise AppError(415, "unsupported_image", UNSUPPORTED_IMAGE)


class ImageRequest(BaseModel):
    url: str = Field(min_length=1, max_length=2000)


@router.post(
    "/image",
    response_class=Response,
    responses={200: {"content": {"image/png": {}, "image/jpeg": {}, "image/webp": {}}}},
)
def proxy_image(body: ImageRequest, user_id: str = Depends(image_rate_guard)) -> Response:
    settings = get_settings()
    try:
        fetched = _http.fetch_limited(
            body.url.strip(),
            check_hop=_check_image_hop,
            max_bytes=settings.image_max_bytes,
            accept_body=_require_image_type,
        )
    except _http.TooLarge as exc:
        raise AppError(413, "image_too_large", IMAGE_TOO_LARGE.format(mb=settings.image_max_mb)) from exc
    except _http.PeerMismatch as exc:
        raise AppError(400, "image_blocked", IMAGE_BLOCKED) from exc
    except (_http.TooManyRedirects, httpx.HTTPError) as exc:
        logger.info("image fetch failed: %s", type(exc).__name__)
        raise AppError(502, "image_unavailable", IMAGE_UNAVAILABLE) from exc
    if fetched.status != 200:
        raise AppError(502, "image_unavailable", IMAGE_UNAVAILABLE)
    media_type = image_type(fetched.body)
    if media_type is None:
        raise AppError(415, "unsupported_image", UNSUPPORTED_IMAGE)
    return Response(
        content=fetched.body,
        media_type=media_type,
        headers={"Cache-Control": "private, max-age=3600", "X-Content-Type-Options": "nosniff"},
    )


# ---------------------------------------------------------------------------
# Connected APIs (Google Drive/Sheets, HubSpot)
# ---------------------------------------------------------------------------

DRIVE_FILES_URL = "https://www.googleapis.com/drive/v3/files"
SHEETS_URL = "https://sheets.googleapis.com/v4/spreadsheets"
HUBSPOT_API = "https://api.hubapi.com"
MAX_SHEET_ROWS = 1000
SHEET_NO_ACCESS = (
    "Manifold can't open that spreadsheet yet. Choose it with Pick a spreadsheet, or use a published link."
)


def _api_get(provider: str, url: str, token: str, params: dict[str, Any] | None = None) -> httpx.Response:
    try:
        with _http.http_client() as client:
            response = client.get(
                url, params=params, headers={"Authorization": f"Bearer {token}", "Accept": "application/json"}
            )
    except httpx.HTTPError as exc:
        logger.info("%s request failed: %s", provider, exc)
        raise _unavailable(provider) from exc
    if response.status_code == 401:
        raise not_connected()
    return response


def _unavailable(provider: str) -> AppError:
    name = "Google Sheets" if provider == "google" else "HubSpot"
    return AppError(502, f"{provider}_unavailable", f"{name} didn't respond. Please try again in a moment.")


def _json(provider: str, response: httpx.Response) -> dict:
    if response.status_code != 200:
        logger.info("%s returned %s", provider, response.status_code)
        raise _unavailable(provider)
    try:
        data = response.json()
    except ValueError as exc:
        raise _unavailable(provider) from exc
    if not isinstance(data, dict):
        raise _unavailable(provider)
    return data


def _cell(value: Any) -> str:
    if value is None:
        return ""
    if isinstance(value, bool):
        return "true" if value else "false"
    return str(value)


class GoogleFile(BaseModel):
    id: str
    name: str
    modified: str


class GoogleFilesResponse(BaseModel):
    files: list[GoogleFile]


@router.get("/google/files", response_model=GoogleFilesResponse)
def google_files(user_id: str = Depends(rate_guard)) -> dict:
    token = get_access_token(user_id, "google")
    response = _api_get(
        "google",
        DRIVE_FILES_URL,
        token,
        {
            "q": "mimeType='application/vnd.google-apps.spreadsheet' and trashed=false",
            "fields": "files(id,name,modifiedTime)",
            "orderBy": "modifiedTime desc",
            "pageSize": 50,
        },
    )
    data = _json("google", response)
    files = [
        {"id": _cell(item.get("id")), "name": _cell(item.get("name")), "modified": _cell(item.get("modifiedTime"))}
        for item in data.get("files") or []
        if isinstance(item, dict) and item.get("id")
    ]
    return {"files": files}


_SPREADSHEET_ID = re.compile(r"^[A-Za-z0-9_-]{10,200}$")


def spreadsheet_id(value: str) -> str:
    """Accept a spreadsheet id or a docs.google.com/spreadsheets/d/<id>/... link."""
    value = value.strip()
    if _SPREADSHEET_ID.match(value):
        return value
    try:
        parts = urlsplit(value)
    except ValueError:
        parts = None
    if parts and parts.scheme in ("https", "http") and (parts.hostname or "").lower() == "docs.google.com":
        match = _DOC_PATH.match(parts.path)
        if match and match.group(1) != "e" and _SPREADSHEET_ID.match(match.group(1)):
            return match.group(1)
    raise AppError(400, "invalid_spreadsheet", "Choose a spreadsheet with Pick a spreadsheet, or paste its link.")


def _a1_sheet(title: str) -> str:
    return "'" + title.replace("'", "''") + "'"


def _sheet_response(response: httpx.Response) -> dict:
    if response.status_code in (403, 404):
        raise AppError(400, "sheet_no_access", SHEET_NO_ACCESS)
    return _json("google", response)


def table_from_values(values: list[list[Any]], max_rows: int = MAX_SHEET_ROWS) -> tuple[list[str], list[list[str]]]:
    """First row = columns. Rows are padded to the column count; blank or missing headers
    are named "Column N". At most `max_rows` data rows are returned."""
    if not values:
        return [], []
    header = [_cell(value).strip() for value in values[0]]
    data = [[_cell(value) for value in row] for row in values[1 : max_rows + 1]]
    width = max([len(header), *(len(row) for row in data)])
    columns = [header[i] if i < len(header) and header[i] else f"Column {i + 1}" for i in range(width)]
    rows = [row + [""] * (width - len(row)) for row in data]
    return columns, rows


class GoogleReadRequest(BaseModel):
    spreadsheet: str = Field(min_length=1, max_length=2000)
    sheet: str | None = Field(default=None, max_length=200)


class GoogleReadResponse(BaseModel):
    title: str
    sheets: list[str]
    sheet: str
    columns: list[str]
    rows: list[list[str]]


@router.post("/google/read", response_model=GoogleReadResponse)
def google_read(body: GoogleReadRequest, user_id: str = Depends(rate_guard)) -> dict:
    sheet_id = spreadsheet_id(body.spreadsheet)
    token = get_access_token(user_id, "google")
    meta = _sheet_response(
        _api_get("google", f"{SHEETS_URL}/{sheet_id}", token, {"fields": "properties.title,sheets.properties.title"})
    )
    title = _cell((meta.get("properties") or {}).get("title"))
    sheets = [
        _cell((item.get("properties") or {}).get("title"))
        for item in meta.get("sheets") or []
        if isinstance(item, dict)
    ]
    if not sheets:
        raise AppError(400, "sheet_no_access", SHEET_NO_ACCESS)
    if body.sheet is not None and body.sheet not in sheets:
        raise AppError(400, "sheet_not_found", "That tab wasn't found in the spreadsheet. Choose another tab.")
    sheet = body.sheet if body.sheet is not None else sheets[0]
    values_url = f"{SHEETS_URL}/{sheet_id}/values/{quote(_a1_sheet(sheet), safe='')}"
    data = _sheet_response(
        _api_get("google", values_url, token, {"majorDimension": "ROWS", "valueRenderOption": "FORMATTED_VALUE"})
    )
    raw = data.get("values") or []
    columns, rows = table_from_values([row for row in raw if isinstance(row, list)])
    return {"title": title, "sheets": sheets, "sheet": sheet, "columns": columns, "rows": rows}


HubSpotObject = Literal["contacts", "companies", "deals"]
HUBSPOT_NO_ACCESS = "Manifold can't read that HubSpot data. Connect HubSpot again and allow access."


def _hubspot_json(response: httpx.Response) -> dict:
    if response.status_code == 403:
        raise AppError(400, "hubspot_no_access", HUBSPOT_NO_ACCESS)
    return _json("hubspot", response)


class HubSpotProperty(BaseModel):
    name: str
    label: str
    type: str


class HubSpotPropertiesResponse(BaseModel):
    properties: list[HubSpotProperty]


@router.get("/hubspot/properties", response_model=HubSpotPropertiesResponse)
def hubspot_properties(object: HubSpotObject = Query(...), user_id: str = Depends(rate_guard)) -> dict:
    token = get_access_token(user_id, "hubspot")
    data = _hubspot_json(_api_get("hubspot", f"{HUBSPOT_API}/crm/v3/properties/{object}", token))
    properties = [
        {
            "name": _cell(item.get("name")),
            "label": _cell(item.get("label") or item.get("name")),
            "type": _cell(item.get("type")),
        }
        for item in data.get("results") or []
        if isinstance(item, dict) and item.get("name") and not item.get("hidden")
    ]
    properties.sort(key=lambda item: (item["label"].lower(), item["name"]))
    return {"properties": properties}


PropertyName = Annotated[str, Field(min_length=1, max_length=100, pattern=r"^[A-Za-z0-9_.-]+$")]


class HubSpotReadRequest(BaseModel):
    object: HubSpotObject
    properties: list[PropertyName] = Field(min_length=1, max_length=30)
    limit: int = Field(default=200, ge=1, le=500)


class HubSpotReadResponse(BaseModel):
    columns: list[str]
    rows: list[list[str]]


@router.post("/hubspot/read", response_model=HubSpotReadResponse)
def hubspot_read(body: HubSpotReadRequest, user_id: str = Depends(rate_guard)) -> dict:
    token = get_access_token(user_id, "hubspot")
    columns = list(dict.fromkeys(body.properties))
    rows: list[list[str]] = []
    after: str | None = None
    while len(rows) < body.limit:
        params: dict[str, Any] = {"properties": ",".join(columns), "limit": min(100, body.limit - len(rows))}
        if after:
            params["after"] = after
        data = _hubspot_json(_api_get("hubspot", f"{HUBSPOT_API}/crm/v3/objects/{body.object}", token, params))
        for item in data.get("results") or []:
            if not isinstance(item, dict):
                continue
            values = item.get("properties") or {}
            rows.append([_cell(values.get(name)) for name in columns])
            if len(rows) >= body.limit:
                break
        after = ((data.get("paging") or {}).get("next") or {}).get("after")
        if not after:
            break
    return {"columns": columns, "rows": rows}
