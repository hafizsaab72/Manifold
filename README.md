# Manifold

One approved design becomes many data-driven pages.

Manifold is an add-on for Adobe Express. The user picks a master page, connects data (CSV upload, a published Google Sheet link, Google Sheets with sign-in, or HubSpot CRM), confirms an AI-suggested column-to-element mapping, and Manifold duplicates the master page once per record and fills its text and images. Long copy is shrunk to a minimum size, optionally shortened by AI, or flagged. Every page is checked against user-defined brand rules, listed in a review screen, exported as one zip (PNG or PDF), and refreshed on demand when the data changes. The mapping is saved with the master page, so reopening the document needs no re-linking.

- Website and help: https://hafizsaab72.github.io/Manifold/
- Support: mohammedhaffiz10@gmail.com
- Known limitations and how they differ from the original plan: [LIMITATIONS.md](LIMITATIONS.md)

## Architecture

```
Adobe Express (desktop browser)
 ├─ Panel iframe (addon/src/ui)            React + Spectrum Web Components, 320 px
 │    screens: Connect → Map → Generate → Review
 │    lib/csv.ts        CSV parsing in the panel (papaparse); CSV files never leave the panel
 │    lib/pipeline.ts   generate / copy-fit / brand pass / refresh, one record per sandbox call
 │    lib/exporter.ts   renditions (PNG / PDF) zipped in the panel
 │         ↕ typed proxy (addon/src/models/DocumentSandboxApi.ts)
 └─ Document sandbox (addon/src/sandbox)    Document API
      code.ts   scan master page, duplicate + fill pages (visitPages), binding in page addOnData
      fill.ts   text and image fill, copy fitting
      brand.ts  brand checks and colour fixes

Panel ──HTTPS, X-User-Id, CORS──▶ Backend (backend/, FastAPI, Python 3.12)
 ├─ routers/sources.py    published sheet link → CSV, Google Sheets read, HubSpot read, image proxy
 ├─ routers/oauth.py      Google / HubSpot code exchange, encrypted tokens, Google Picker popup page
 ├─ routers/mapping.py    AI mapping suggestion (heuristic fallback)
 ├─ routers/copy.py       AI copy shortening
 ├─ routers/brand.py      brand profile per user
 ├─ routers/bindings.py   saved mapping per document page
 ├─ routers/runs.py       per-record hashes for refresh (5 newest runs kept)
 ├─ llm.py / safety.py / quota.py
 └─ store.py              SQLite or Postgres (SQLAlchemy)
        │
        ├──▶ Google Sheets / Drive APIs, Google Picker (popup page only)
        ├──▶ HubSpot CRM API (read only)
        ├──▶ image hosts and docs.google.com (fetched and passed through, never stored)
        └──▶ AI provider: Anthropic | OpenAI | Gemini | mock
```

## Repository layout

```
addon/        Adobe Express add-on (React + TypeScript + document sandbox, webpack)
  src/ui/       panel: components/App.tsx (screen switcher), screens/, shared/ (AppShell, ConsentGate, ...), lib/
  src/sandbox/  document sandbox: code.ts, fill.ts, brand.ts, nodes.ts
  src/models/   types and pure logic shared by panel and sandbox (fit, color, tokens)
  harness/      QA harness: mocked SDK and fake document (never packaged)
  tests/        vitest unit tests (csv, fit, mapping, records, tokens/colour)
backend/      FastAPI service, pytest tests, Dockerfile
docs/         GitHub Pages site (home, help, privacy, terms, refund, support)
scripts/      check-package.mjs, check-wording.mjs
render.yaml   Render Blueprint for the backend
```

## Run locally

Requirements: Node 22+, Python 3.12, (optional) Docker.

```bash
cp .env.example .env              # defaults work: LLM_PROVIDER=mock needs no API key

# Backend
cd backend
python3.12 -m venv .venv && source .venv/bin/activate
pip install -r requirements-dev.txt
uvicorn app.main:app --reload --port 8000     # http://localhost:8000/health
pytest -q && ruff check . && ruff format --check .

# Add-on
cd ../addon
npm ci
npm test                          # vitest
npm run typecheck
npm run build                     # dist/
npm run harness                   # QA harness at http://localhost:5250
```

Or run the backend in Docker: `docker compose up --build`.

Without Google or HubSpot credentials those two sources show "Not configured on this server." CSV upload, the built-in sample and published sheet links work with no keys at all.

### QA harness

`npm run harness` builds the panel with a mocked Adobe Express SDK (`addon/harness/mockSdk.ts`) and a fake document (`addon/harness/fakeSandbox.ts`) into `addon/dist-harness/`, and serves it at http://localhost:5250, framed at the 320 px panel width. It talks to the real backend at `BACKEND_URL`. A button in the corner toggles the theme live.

| URL option | Effect |
| --- | --- |
| `?theme=dark` | Start in dark theme. |
| `?consent=granted` | Skip the consent card. |
| `?fresh=1` | Reset the fake document (master page only, no saved mapping). |
| `?pages=95` | Start with 95 pages, to test the 99-page document cap. |
| `?docId=abc` | Use a different document ID (separate saved mappings on the backend). |
| `?userId=abc` | Use a different user ID (separate brand rules, quota). |
| `?latency=2000` | Slow down renditions, to test progress and Cancel. |
| `?exportAllowed=false` | Simulate a document that can't be exported. |
| `?frame=full` | Don't frame the panel at 320 px. |

Quick walkthrough: Upload CSV > **Try sample data** > **Next: map fields** > **Allow and continue** > **Save mapping** > **Generate records 1–12** > Review > **Export all** > **Refresh with updated sample** (expect "3 updated, 9 unchanged").

## Sideload into Adobe Express

1. In Adobe Express, open **Settings → Add-on Development** and turn it on (first time only). See https://www.adobe.com/go/addon-cli for current screens.
2. In `addon/`, run `npm run start`. The first run creates a local HTTPS certificate for https://localhost:5241, which you need to approve.
3. In Adobe Express, open the **Add-ons** panel, use the add-on testing option to connect to `https://localhost:5241`, and open the panel.
4. Keep `ALLOWED_ORIGINS` including `https://localhost:5241` while testing locally. Chrome may ask to allow access to devices on your local network when the panel calls `http://localhost:8000`; allow it, or use a deployed https backend.

## Deploy the backend

The backend is a standard Docker image (`backend/Dockerfile`, non-root, listens on `$PORT`).

**Render:** create a Blueprint from `render.yaml`. Render asks for the values marked `sync: false`. SQLite needs the persistent disk declared in the Blueprint (paid instance type); otherwise set `DATABASE_URL` to a Postgres database. Without durable storage, saved mappings, brand rules, run records and connector tokens are lost on each deploy. Set:

- `PUBLIC_BACKEND_URL` to the public https URL of the service (for example `https://<service>.onrender.com`), no trailing slash. It builds the Google Picker popup URL.
- `ALLOWED_ORIGINS` to the add-on origin (see below).
- `TOKEN_ENCRYPTION_KEY` and the Google / HubSpot values if you want those sources.

Check `https://<service>.onrender.com/health`.

**Elsewhere:** `docker build -t manifold-backend backend && docker run -p 8000:8000 --env-file .env manifold-backend`.

Then rebuild the add-on against the deployed URL: `BACKEND_URL=https://<your-backend> npm run build` (or set it in `.env`).

### ALLOWED_ORIGINS and the add-on ID

The panel runs on `https://<addonId>.wxp.adobe-addons.com`. Find the add-on ID in the Adobe Express developer console and set:

```
ALLOWED_ORIGINS=https://<addonId>.wxp.adobe-addons.com
```

Add `https://localhost:5241` (and `http://localhost:5250` for the harness) only on development backends. Requests from any other origin are rejected by the browser. The Google Picker popup is served by the backend itself, so it needs no CORS entry.

## Token encryption key

Google and HubSpot tokens are stored encrypted with Fernet. Generate a key once per deployment:

```bash
python3 -c "from cryptography.fernet import Fernet; print(Fernet.generate_key().decode())"
```

Set it as `TOKEN_ENCRYPTION_KEY`. Without a valid key both OAuth connectors report `configured: false`. Changing the key disconnects every user.

## Google Sheets setup (optional)

1. In Google Cloud console, create (or pick) a project and enable the **Google Drive API**, **Google Sheets API** and **Google Picker API**.
2. Configure the OAuth consent screen. Manifold requests only `https://www.googleapis.com/auth/drive.file`, so it sees only files the user picks or opens with it.
3. Create an OAuth client of type **Web application**:
   - Authorized redirect URIs: `https://express.adobe.com/static/oauth-redirect.html` and `https://new.express.adobe.com/static/oauth-redirect.html`.
   - Authorized JavaScript origins: the backend origin (`PUBLIC_BACKEND_URL`), because the Picker popup page runs there.
   - Set `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET`.
4. Create a browser **API key**, restrict it to the Google Picker API and to HTTP referrers on the backend origin, and set `GOOGLE_API_KEY`. Set `GOOGLE_PROJECT_NUMBER` (the numeric project number) as the Picker app ID. Without the API key, **Pick a spreadsheet** is hidden and users rely on published links or spreadsheets they picked before.
5. Verification: `drive.file` is a non-sensitive scope, so no security assessment is needed, but a production app still needs brand verification of the consent screen (app name, logo, home page, privacy policy link on a verified domain). Until then Google shows an "unverified app" warning and limits the app to 100 users. Use the docs site URLs for the home page and privacy policy.

The Google Picker cannot run inside the Adobe Express iframe, so the panel opens `GET /v1/oauth/google/picker?session=...` from the backend in a popup. The popup posts the chosen file back to the backend under a short-lived session ID, and the panel polls for it.

## HubSpot setup (optional)

1. In a HubSpot developer account, create an app (public app with OAuth).
2. Redirect URLs: `https://express.adobe.com/static/oauth-redirect.html` and `https://new.express.adobe.com/static/oauth-redirect.html`.
3. Scopes: `crm.objects.contacts.read crm.objects.companies.read crm.objects.deals.read`.
4. Set `HUBSPOT_CLIENT_ID` and `HUBSPOT_CLIENT_SECRET`.

An unlisted app can be installed by any HubSpot account through the OAuth flow; listing it in the HubSpot App Marketplace is a separate review and is not required.

## Environment variables

All of these are in `.env.example`; secrets and per-deployment values are `sync: false` in `render.yaml`.

| Variable | Used by | Default | Description |
| --- | --- | --- | --- |
| `BACKEND_URL` | add-on build | `http://localhost:8000` | Backend base URL baked into the panel. Public. |
| `HARNESS_PORT` | harness | `5250` | Port for `npm run harness`. |
| `APP_NAME` | backend | `manifold-backend` | Name in `/v1/meta`, logs and the outbound User-Agent. |
| `ENVIRONMENT` | backend | `development` | `production` hides `/docs`. |
| `PORT` | backend (Docker) | `8000` | Listen port. |
| `LLM_PROVIDER` | backend | `mock` | `mock`, `anthropic`, `openai` or `gemini`. |
| `LLM_MODEL` | backend | per provider | `claude-sonnet-5-5` (anthropic), `gpt-5.5` (openai), `gemini-3.5-flash-lite,gemini-3.1-flash-lite` (gemini; comma-separated models are tried in order). |
| `LLM_EFFORT` | backend | empty | Optional `low`/`medium`/`high`. |
| `LLM_TIMEOUT_SECONDS` | backend | `90` | LLM request timeout. |
| `ANTHROPIC_API_KEY` | backend | empty | Secret. Required for `anthropic`. |
| `OPENAI_API_KEY` | backend | empty | Secret. Required for `openai`; also enables moderation. |
| `GEMINI_API_KEY` | backend | empty | Secret. Required for `gemini` (Google AI Studio key). |
| `ALLOWED_ORIGINS` | backend | `https://localhost:5241,http://localhost:5250` | Comma-separated CORS origins. |
| `MAX_UPLOAD_MB` | backend | `10` | Request body limit. |
| `DATABASE_URL` | backend | `sqlite:///./data/app.db` | SQLite or Postgres URL. |
| `DAILY_QUOTA` | backend | `50` | AI requests (mapping suggestions, shortening) per user per UTC day. |
| `REVIEWER_UNLIMITED` | backend | empty | User IDs without limits, or `*`. |
| `RATE_LIMIT_PER_MINUTE` | backend | `60` | Per-user requests per minute on sheet links, Google Sheets / HubSpot reads, sign-in and Picker endpoints. `0` turns it off. |
| `IMAGE_RATE_LIMIT_PER_MINUTE` | backend | `300` | Per-user requests per minute on the image proxy. `0` turns it off. |
| `SAFETY_CLASSIFIER` | backend | `off` (`on` in `render.yaml`) | `on` adds an LLM safety check on input. Safety fails closed: in production with a real LLM provider, AI requests are refused until `OPENAI_API_KEY` or `SAFETY_CLASSIFIER=on` is set. |
| `BLOCKLIST_FILE` | backend | `app/blocklist.txt` | Custom blocklist path. |
| `TOKEN_ENCRYPTION_KEY` | backend | empty | Secret. Fernet key for stored OAuth tokens. Required for Google and HubSpot. |
| `GOOGLE_CLIENT_ID` | backend | empty | Google OAuth client ID. |
| `GOOGLE_CLIENT_SECRET` | backend | empty | Secret. Google OAuth client secret. |
| `GOOGLE_API_KEY` | backend | empty | Browser API key for the Google Picker. Optional; without it the Picker is hidden. |
| `GOOGLE_PROJECT_NUMBER` | backend | empty | Google Cloud project number, passed to the Picker as app ID. Optional. |
| `HUBSPOT_CLIENT_ID` | backend | empty | HubSpot app client ID. |
| `HUBSPOT_CLIENT_SECRET` | backend | empty | Secret. HubSpot app client secret. |
| `PUBLIC_BACKEND_URL` | backend | `http://localhost:8000` | Public https base URL of the backend, used for the Picker popup. |
| `SOURCE_MAX_MB` | backend | `5` | Max CSV size fetched from a Google Sheets link. |
| `IMAGE_MAX_MB` | backend | `8` | Max image size served by the image proxy. |
| `OAUTH_HTTP_TIMEOUT_SECONDS` | backend | `20` | Timeout for outbound calls (Google, HubSpot, sheet links, images). |

## Package and submit

```bash
cd addon
BACKEND_URL=https://<your-backend> npm run package   # production build -> addon/dist.zip
cd ..
node scripts/check-package.mjs                        # manifest at root, < 50 MB, no hidden files, no experimentalApis
node scripts/check-wording.mjs                        # banned user-facing terms
```

Upload `addon/dist.zip` in the Adobe Express developer console. Before submitting: test light and dark themes, offline → online, Cancel on generate / export / refresh, the consent flow, the AI notices, and the 99-page message. Publish `docs/` with GitHub Pages (Settings → Pages → `docs/` folder). The listing copy and reviewer notes are kept outside this repository with the submission kit.

## Troubleshooting

| Symptom | Fix |
| --- | --- |
| Google or HubSpot sign-in, or the Picker, doesn't open | The browser blocked the popup. Allow pop-ups for Adobe Express. The manifest already allows `allow-popups` and `allow-popups-to-escape-sandbox`. |
| Picker opens but shows an error | Check `GOOGLE_API_KEY` restrictions (Picker API, referrer = backend origin), the authorized JavaScript origin, and `PUBLIC_BACKEND_URL`. |
| "That sheet isn't public yet" | Publish the sheet to the web as CSV, or share it as "Anyone with the link". Only docs.google.com / googleusercontent.com links are fetched. |
| A pasted spreadsheet link fails after Google sign-in | With `drive.file`, Manifold can only open files the user picked. Use **Pick a spreadsheet** or a published link. |
| Images don't load | The link must be public https to a PNG, JPEG or WebP under `IMAGE_MAX_MB`. Private networks are refused by the image proxy. |
| Every request fails with a CORS error | `ALLOWED_ORIGINS` doesn't include the panel origin (`https://<addonId>.wxp.adobe-addons.com`, or `https://localhost:5241` when sideloading). |
| Chrome asks about devices on your local network | Local Network Access prompt when a public page calls a `localhost` backend. Allow it while testing, or point `BACKEND_URL` at a deployed https backend. |
| "Not configured on this server." | The Google or HubSpot credentials, or `TOKEN_ENCRYPTION_KEY`, are missing or invalid. |
| The document is full | An Adobe Express document holds 99 pages. Duplicate the master page into a new document, open Manifold there and generate the next records. |
| Mapping missing after a deploy | The database isn't durable. Add the Render disk or a Postgres `DATABASE_URL`. The copy on the master page still works in that document. |

## Limitations

See [LIMITATIONS.md](LIMITATIONS.md).

## License

Proprietary. See [LICENSE](LICENSE).
