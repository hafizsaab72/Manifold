# Known limitations

What Manifold v1.0.0 does not do, or does differently from the original product plan, and why. Each item names the Adobe Express or third-party platform reason. Users see the short version on the [help page](https://hafizsaab72.github.io/Manifold/help.html#limits).

## Output volume

**Planned:** unlimited output, past the 99-variation ceiling of the built-in tool.
**Shipped:** batches of up to 98 records per document.
**Why:** an Adobe Express document holds at most 99 pages, and add-ons can only create pages in the document that is open. Add-ons cannot create or open a second document. The master page uses one page, so 98 records fit.
**What Manifold does:** the Generate screen shows how many pages still fit and, when the data has more records, says which records to generate now and tells the user to duplicate the master page into a new document, open Manifold there and generate the next range (for example records 99–200). The backend keys saved mappings by document ID, so a new document doesn't find them there; if the copied master page keeps its `addOnData` the mapping comes with it, otherwise the user maps the fields again. Whether `addOnData` survives copying a page into another document has not been verified.

## Brand enforcement

**Planned:** every asset locked to the Adobe Express brand kit by default; colours, fonts and logos held to the kit.
**Shipped:** a brand profile the user enters in Manifold (allowed hex colours, allowed font PostScript names, minimum font size), checked on every generated page, plus a one-click "Fix text colours to nearest brand colour".
**Why:** there is no add-on API to read Adobe Express brand kits, and no API to lock elements.
**Not covered:** logos are not checked or locked. Only solid fills and text (colour, font, size) are checked; gradient fills, image fills and strokes are not. The profile is per user, not per template.

## Refresh

**Planned:** rerun or schedule a refresh so assets update when the data changes.
**Shipped:** on-demand **Refresh** (or **Refresh from CSV**) while the document is open. Records are matched by a chosen key column (or row number), and only pages whose data changed are updated.
**Why:** add-ons run only while their panel is open in an open document. There is no background execution, no server-side document API and no scheduler.

## Team and publishing features

**Planned:** team workspaces, approval and versioning, direct multi-channel publishing.
**Shipped:** none of these; they are deferred.
**Why:** the add-on platform has no APIs for team membership, approval workflows, document versions or publishing to external channels. Building them would need a separate account system and publishing integrations outside Adobe Express, which is out of scope for v1. Users export a zip, or use the normal Adobe Express share and download options.

## Google Sheets connector

- **Picker in a popup.** The Google Picker cannot run inside the add-on iframe (it needs its own top-level origin and Google's scripts), so the backend serves a small Picker page that the panel opens as a popup. A short-lived session ID links the popup to the panel. Popups must be allowed.
- **drive.file only.** Manifold asks for the non-sensitive `drive.file` scope, so it can open only files the user picked with the Picker (or that the app opened before). The "Spreadsheets Manifold can open" list therefore shows only those files, and pasting the link of a spreadsheet that was never picked fails. The user must use **Pick a spreadsheet** or a published link. The broader `spreadsheets.readonly` scope was avoided because it is a sensitive scope that needs a full Google verification.
- **OAuth verification.** `drive.file` needs no security assessment, but a production Google OAuth app still needs brand verification of its consent screen. Until verified, Google shows an "unverified app" warning and caps the app at 100 users. Without `GOOGLE_API_KEY` the Picker is hidden.

## HubSpot connector

- Reads contacts, companies and deals only, up to 30 properties and up to 500 records per load. It is read only.
- The HubSpot app works through OAuth without a marketplace listing; a HubSpot App Marketplace listing is a separate review and has not been done.

## Other data connectors

**Planned:** live CRM and product-catalog connectors in general.
**Shipped:** CSV upload, published Google Sheet links, Google Sheets (sign-in) and HubSpot CRM.
**Why:** each connector needs its own OAuth app, review and maintenance. Salesforce and product catalogs (for example Shopify) are not built.

## Copy fitting

**Planned:** overflowing copy fitted intelligently, preserving meaning.
**Shipped:** shrink to a minimum font size (default 70%), then optional AI shortening, then flag.
**How it measures and why:** the Document API has no stable "text overflows" property.
- Point text and auto-height text are measured with `boundsLocal` after the text is set. Whether the layout has updated by the time `boundsLocal` is read has not been verified in the live editor.
- Fixed-size (area) text uses a character-capacity estimate from the box size and font size, so it can be off for unusual fonts.
- Curved and auto-fit text is filled but not resized (no API to measure it), and the element is noted on the Map screen.
- Text that uses a font the user can't edit (`hasUnavailableFonts`) is left unchanged and the page is flagged.
- Character styles (colour, weight) are kept by remapping style ranges; complex mixed styling may simplify.

## AI scope

**Planned:** AI suggests mappings, fits copy, drafts tailored copy per record or segment, and checks brand rules.
**Shipped:** AI is used only for mapping suggestions and copy shortening. Brand checks are deterministic (no AI). Tailored copy per record or segment is not built.
**Why:** drafting new marketing copy per record raises accuracy and review concerns the v1 review flow can't handle well, and the fitting and mapping uses deliver most of the value. AI text may be inaccurate; the panel says so wherever AI output appears. AI calls count against `DAILY_QUOTA` per user per UTC day; when it is reached, mapping falls back to name matching and long text is flagged instead of shortened.

## Persistent bindings

**Planned:** mappings stored through client storage and a lightweight backend.
**Shipped:** mappings stored in the master page's `addOnData` (key `mf:bind`, under the 3 KB per-node limit) and on the backend (per document ID and page ID).
**Why:** `clientStorage` is per user and per device, so a mapping saved there would not follow the document to another computer or collaborator. Page `addOnData` travels with the document. `clientStorage` keeps only the consent choice and copy-fitting settings.

## Review and navigation

- Clicking a review row moves to that page with `viewport.bringIntoView` inside `visitPages`, which is the documented way to change the current page. It has not been tested in the live editor; if it fails, the panel shows the page number and name to open from the Pages panel.
- Rendition page IDs are assumed to equal sandbox page IDs; if they don't match, export falls back to matching pages by name, so duplicate page names could export the wrong page.

## Undo, cancel and deletion

- Generating is not one undo step: each page is created in its own edit, because the stable API has no way to group edits across async calls.
- Cancel stops after the current page. Pages already created stay; there is no rollback, and the user deletes them by hand.
- Manifold never deletes pages, including on Refresh when a record has disappeared from the data.

## Images

- Image links must be public https URLs to PNG, JPEG or WebP files up to 8 MB (`IMAGE_MAX_MB`). WebP is converted to PNG in the panel because the Document API accepts PNG and JPEG. Private networks and login-protected links are refused.
- Images are fetched through the backend image proxy because most hosts don't send CORS headers for the add-on origin.
- Video and animated GIF slots are not filled. Grid cells are treated as image slots.

## Platform

- Desktop browsers only; Adobe Express on mobile does not load this add-on (`supportedDeviceClass: desktop`).
- An internet connection is required for everything except CSV parsing and the built-in sample.
- Only English is supported.

## Backend identity

- The backend identifies the user by the `X-User-Id` header the panel sends (the Adobe Express `currentUser.identity()` user ID, or a random per-install ID when that isn't available). The header is trusted as sent: there is no signed token proving it came from Adobe Express, because the add-on platform gives add-ons no verifiable identity token to pass to a third-party backend. Someone who learned another user's ID could call the backend as that user (their saved mappings, brand rules, run records and connected Google or HubSpot data). CORS limits browser calls to the add-on's origin, but it does not stop direct requests. Rate limits and the daily AI quota cap the cost of abuse; a real sign-in for the backend is out of scope for v1.
