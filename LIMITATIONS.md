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

## Google Sheets sign-in and HubSpot (removed from the panel in 1.0.3)

**Planned:** Google Sheets with sign-in (Google Picker, `drive.file` scope) and HubSpot CRM (contacts, companies and deals, read only).
**Shipped:** not offered in the panel. The backend code for both is kept, but the panel no longer shows or calls it.
**Why:** a production deployment needs a verified Google OAuth app (brand verification of the consent screen) and a HubSpot app with its own credentials. Without them both options could only show "Not configured on this server", and Adobe's review asked for integrations to work or be removed. They will come back as a later version once the OAuth apps are set up and verified. Until then, a published Google Sheet link (no sign-in) and CSV export from any system cover the same data.

## Other data connectors

**Planned:** live CRM and product-catalog connectors in general, including Google Sheets sign-in and HubSpot (see above).
**Shipped:** CSV upload and published Google Sheet links.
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
- In the mapping list, image previews are cut from one preview rendition of the master page (the stable UI rendition API); per-element renditions are still experimental. Previews are only shown for the first artboard of a page, and rotated elements get an approximate box. **Show** selects the element on the canvas (`editor.context.selection`); **Find selected** maps the canvas selection back to a row.
- Rendition page IDs are assumed to equal sandbox page IDs; if they don't match, export falls back to matching pages by name, so duplicate page names could export the wrong page.

## Undo, cancel and deletion

- Generating is not one undo step: each page is created in its own edit, because the stable API has no way to group edits across async calls.
- Cancel stops after the current page. Pages already created stay; there is no rollback, and the user deletes them by hand.
- Manifold never deletes pages, including on Refresh when a record has disappeared from the data.

## Images

- Image links must be public https URLs to PNG, JPEG or WebP files up to 8 MB (`IMAGE_MAX_MB`). WebP is converted to PNG in the panel because the Document API accepts PNG and JPEG. Private networks and login-protected links are refused.
- Images are fetched through the backend image proxy because most hosts don't send CORS headers for the add-on origin.
- Video and animated GIF slots are not filled. Grid cells are treated as image slots.

## Start over and Reset all

- **Start over** clears the panel (data, scanned master, draft mapping). The mapping saved on the master page stays, so reopening the document still restores it.
- **Reset all** also removes the saved mapping from the master page and the server, the run records, and the copy-fitting settings. Brand rules are kept, because they belong to the account, not to one workflow.
- Neither touches generated pages; they stay in the document until the user deletes them.

## Large Document Support

- Every read or change of page content runs inside `editor.documentRoot.pages.visitPages`, including loading images with `loadBitmapImage` (which may only run more than once inside a visitPages callback). No node is kept after a callback or at module scope.
- The document sandbox bundle (`code.js`) is shipped unminified so Adobe's Large Document Support checker can parse it. The panel bundle stays minified.

## Platform

- Desktop browsers only; Adobe Express on mobile does not load this add-on (`supportedDeviceClass: desktop`).
- An internet connection is required for everything except CSV parsing and the built-in sample.
- Only English is supported.

## Backend identity

- The backend identifies the user by the `X-User-Id` header the panel sends (the Adobe Express `currentUser.identity()` user ID, or a random per-install ID when that isn't available). The header is trusted as sent: there is no signed token proving it came from Adobe Express, because the add-on platform gives add-ons no verifiable identity token to pass to a third-party backend. Someone who learned another user's ID could call the backend as that user (their saved mappings, brand rules, run records and connected Google or HubSpot data). CORS limits browser calls to the add-on's origin, but it does not stop direct requests. Rate limits and the daily AI quota cap the cost of abuse; a real sign-in for the backend is out of scope for v1.
