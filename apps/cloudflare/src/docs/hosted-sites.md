# Agent-Built Live Apps (`flamingo:pages`)

Every Flamingo database doubles as a live web app host through its built-in `flamingo:pages` collection:

```text
https://<org>.<base>/<app>/               # Org subdomain (when SITE_SUBDOMAIN_BASE is set)
https://<host>/s/<org>/<app>/             # Zero-config short path (automatic fallback)
https://<host>/sites/<orgId>/<databaseId>/ # Immutable canonical URL (never breaks)
```

This lets a **stock agent with zero external hosting setup** ship an interactive dashboard, approval queue, internal tool, or customer portal right next to the data it operates on.

## Site URLs, Editable Slugs & Built-in Starters

Flamingo resolves every hosted app across a **3-tier URL hierarchy** so links stay short for people and permanent for scripts:

1. **Org subdomain (`https://<org>.<base>/<app>/`):** Used automatically whenever the deployment sets `SITE_SUBDOMAIN_BASE` (for example `https://acme.flamingo.semistrict.com/issue-tracker/`) and both the organization and database have valid slugs.
2. **Short path fallback (`https://<host>/s/<org>/<app>/`):** Works out of the box with zero wildcard DNS/TLS setup (including `localhost` and self-hosted `workerd` instances where `SITE_SUBDOMAIN_BASE` is unset).
3. **Immutable canonical URL (`https://<host>/sites/<orgId>/<databaseId>/`):** Always reachable by opaque IDs, even if an organization or database slug is later renamed.

- **Editable app slugs:** Every database receives a DNS-safe URL slug (lowercase letters, digits, hyphens) automatically and owners can change it anytime in the **Database Inspector** (Console), via MCP (`database_manage({ action: "update", databaseId, slug: "my-app" })`), or from the CLI:

  ```sh
  npx @semistrict/flamingo database set-slug my-app --db <databaseId>
  ```

- **Launch Day-1 starters from the terminal:** Browse all built-in interactive starter apps offline (zero network or credentials required) and launch any of them into a live database and hosted site in one command:

  ```sh
  npx @semistrict/flamingo starters list [--category team|ops|data|agents] [--json]
  npx @semistrict/flamingo starters launch issue-tracker --name "Team Tracker"
  npx @semistrict/flamingo starters launch aws-ops --dry-run
  ```

### Page Titles, Slugs & Permanent Redirects

Give HTML pages in `flamingo:pages` an optional human-readable **`title`** (recommended for every page, either directly on the `flamingo:pages` record or under `pages.routes.<route>.title` in `flamingo.jsonc`):

- **Sets `<title>` and readable page routes:** `title` sets the rendered page `<title>` and shell title. On non-root pages, omitting `route` (or supplying `title`) auto-generates a unique, DNS-safe **`slug`** and serves the page at `/<slug>` — so multi-page apps and agent-published docs get clean URLs without manually inventing paths.
- **Changeable slugs with permanent redirects:** Both **page slugs** (`slug` on a `flamingo:pages` record) and **database slugs** (`database_manage({ action: "update", databaseId, slug })`) can be renamed anytime. Flamingo records every prior slug and automatically responds with **`308 Permanent Redirect`** to the current slug (preserving subpaths and query strings), so bookmarks and shared links never break.

## How a Site Runs

A site's own code never runs with your Flamingo account. Opening a site URL loads a small Flamingo **shell** page, which frames your site in a **sandbox**:

- The sandboxed page has no cookies and no network access of its own: `fetch()`, `XMLHttpRequest`, and WebSockets are blocked, and `localStorage` / `document.cookie` are unavailable.
- It reaches its database only through the shell, with `createSiteClient()`. The shell acts **as the person viewing the page**, within this one database: the database's Security Rules decide what each viewer may read and write.
- A page cannot administer its database (rules, roles, checkpoints) or change the `flamingo:` collections, even when its viewer is the database owner.
- Only signed-in members of the site's organization can open the site or call its database. Unauthenticated visitors are redirected to `/auth/login`, and visitors signed in to another organization are denied.

So publishing a site never hands your session to its code, and a page from one database cannot touch your other databases.

## Accessible to Your Organization Only

Every hosted site, database document, realtime stream, and installed API requires a signed-in member of the database's organization:

- Unauthenticated browsers opening a site URL are redirected to `/auth/login` and returned to the app once signed in.
- Users signed in to a different organization are denied before Security Rules run.
- `flamingo:pages` is covered by your database's default global rule, so every member of your organization can view the app, and only database owners can publish or edit pages (they bypass rules).
- Hosted pages are always served with private caching (`Cache-Control: private, no-store` by default; `public` caching is never permitted).

See [Auth, Permissions & Security Rules](auth-and-permissions.md) for the default rules and how to restrict access further within your organization.

### The `flamingo:` Namespace

`flamingo:pages` lives in the reserved `flamingo:` namespace, which holds Flamingo's built-in top-level collections (`flamingo:pages`, [`flamingo:apis`](page-apis.md) for outside APIs, and [`flamingo:bindings`](code.md) for stored bindings). Writing to any other `flamingo:` collection, or to a nested `flamingo:pages`, fails with `INVALID_QUERY`. Your own collections can use any other namespace (see [Data, Nested Collections & Queries](data-model.md)).

## How an Agent Publishes & Iterates on a Site

### 1. Publish Initial Pages

Each document in `flamingo:pages` maps a `route` to either inline text (`body`) or an uploaded file (`asset: { "$asset": "ast_..." }`):

```ts
import { Asset } from "@flamingo/client";

// Inline HTML shell
await db.collection("flamingo:pages").create({
  route: "/",
  title: "Team Queue",
  contentType: "text/html; charset=utf-8",
  body: `<!doctype html>
<html>
  <head><meta charset="utf-8" /><title>Team Queue</title></head>
  <body>
    <div id="app">Loading…</div>
    <script type="module" src="./app.js"></script>
  </body>
</html>`,
  spaFallback: true,
});

// Asset-backed JS bundle
await db.collection("flamingo:pages").create({
  route: "/app.js",
  contentType: "application/javascript; charset=utf-8",
  asset: Asset.fromBytes(jsBytes, "app.js", "application/javascript; charset=utf-8"),
});
```

Over MCP, a stock agent does the exact same thing with `assets_write({ action: "upload" })` + `records_mutate` on `flamingo:pages` — zero custom build or deploy scripts required.

Link between pages and files with **relative** URLs (`./app.js`, `../styles.css`): the sandbox serves your site from its own path.

### 2. Patch Live Code Surgically with `assets_write(edit)`

Once `app.js` or `index.html` is stored as an `$asset`, your agent never needs to regenerate or re-upload the entire file to make a small change:

1. Call `assets_read` with `query` or `startLine`/`endLine` to inspect the relevant lines.
2. Call `assets_write` with `action: "edit"` and exact `{ target, replacement }` edits.
3. The live site serves the updated asset on the next load.

### 3. Visually Preview & Interactively Test Before Sharing (`pages_preview` & `browser_*`)

Agents can inspect how a page renders and interactively test workflows — without leaving MCP:

- **One-shot visual preview (`pages_preview`):** `pages_preview({ databaseId, route: "/", device: "desktop", colorScheme: "dark" })` opens the real hosted site in headless Chromium (with `createSiteClient()`, `/npm/`, `/fonts/`, and Security Rules active) and returns a PNG screenshot (as an MCP `image` block), `contentHeight`, `console` logs, `pageErrors`, and `failedRequests`. Pass `device: "mobile"` (`390x844`, 2x Retina, touch & mobile UA), `"mobile-landscape"`, `"tablet"`, or `"tablet-landscape"` (with optional `width`, `height`, `deviceScaleFactor`, `isMobile`, `hasTouch`, `userAgent` overrides), or `colorScheme: "light"` to preview light mode (defaults to `"dark"`). Pass `{ databaseId, html }` for draft HTML before saving, or `{ html }` for standalone HTML.
- **Interactive Playwright-style browser automation (`browser_*`):** Call `browser_navigate({ databaseId, route: "/" })` to start a persistent headless browser session and get a structured ARIA accessibility snapshot with `[ref=eN]` element references. Follow up with `browser_click`, `browser_type`, `browser_fill_form`, `browser_select_option`, `browser_hover`, `browser_drag`, `browser_press_key`, `browser_mouse_*_xy`, `browser_wait_for`, `browser_evaluate`, `browser_take_screenshot`, `browser_console_messages`, `browser_network_requests`, `browser_handle_dialog`, `browser_file_upload`, `browser_resize`, `browser_tabs`, and `browser_close`.
- **Test as another user or role (database owners only):** By default, preview and `browser_*` tools interact as the logged-in user. Database owners can pass `asRoles` (e.g. `["member"]`, `["viewer"]`, `["editor"]`) and optional `asUser` (`{ uid, displayName, principalType }`) to `browser_navigate` or `pages_preview` — or switch mid-session with `browser_set_role({ roles: ["viewer"] })` and reset with `browser_set_role({ roles: null })` — to verify Security Rules and viewer UI as a regular end user.

From the CLI, pass `--out preview.png` to save screenshots to disk: `npx @semistrict/flamingo pages preview --db db_... --route / --out preview.png` (and `--device mobile`) or `npx @semistrict/flamingo browser take-screenshot --out shot.png`. For fast automated self-verification and CI checks, run `npx @semistrict/flamingo sites check --db db_...` (or `--all` across every hosted site in your organization; also aliased as `pages check`) — it runs `pages_preview` and error-level `logs_read`, prints `{ ok, checked, failures }`, and exits non-zero if any site reports `pageErrors`, `consoleErrors`, `failedRequests`, or recent error logs. After publishing changes with `npx @semistrict/flamingo pages push`, open the live `siteUrl` in a real signed-in browser, exercise the workflow end-to-end, and check console and network requests for errors alongside those desktop/mobile preview checks.

Once people use the site, its console output and uncaught errors are recorded in the database's [log](/docs/logs) along with failed requests: check `logs_read` (or `npx @semistrict/flamingo logs -f`) when something breaks for a viewer.

### 4. Connect to the Database Inside the App

Import the client SDK from Flamingo itself and call `createSiteClient()`: no IDs, tokens, or configuration.

```ts
import { createSiteClient } from "/__flamingo/client.js";

const { db, site } = await createSiteClient();

site.viewer; // { uid, name, principalType } — signed-in member of this organization

// Managed reactive live query: multiplexed over 1 WebSocket, hydrated from the shell's
// scoped IndexedDB cache on reload, with 0ms optimistic updates and auto-reconnect.
const openTasks = db.collection("tasks").live({
  where: { status: { $eq: "open" } },
  orderBy: [{ field: "createdAt", dir: "desc" }],
  limit: 50, // default 50, max 1000. Check state.truncated if more matches exist
});

openTasks.subscribe(({ records, status, truncated, hasPending }) => render(records, status, truncated, hasPending));

// Reflects immediately in openTasks at 0ms and rolls back automatically on error
await db.collection("tasks").create({ title: "Review PR", status: "open" });
```

`db` is a regular `FlamingoClient` (queries, writes, batches, `live()` / `liveTree()`, assets) scoped to this database. Organization-level calls (`db.org.*`) and `db.admin.*` are not available to pages. LiveQuery subscriptions accept an integer `limit` in `1..1000` (default `50`). When `state.truncated` is true, narrow `where` or paginate with `collection.query({ limit: 100, cursor: page.nextCursor })`. Paginated queries accept `1..100` records per page (default `25`).

- **Simple docs & dashboards:** Vanilla JS + `collection.live()` + `/npm/mermaid@11.4.1/+esm` needs zero frontend framework (see `examples/explainer-doc`).
- **Rich interactive apps (zero build step):** Pair `collection.live()` with Preact + `htm` (`/npm/htm@3.1.1/preact/standalone/+esm`) via a ~20-line `useLiveQuery` hook (see `examples/issue-tracker`).

### 5. Use npm Packages

Pages cannot reach other hosts, so Flamingo serves npm packages from its own origin under `/npm/`, using the same paths as the jsDelivr npm CDN:

```ts
// ES module builds (dependencies resolve through /npm/ too)
import { html, render, useState } from "/npm/htm@3.1.1/preact/standalone/+esm";
import mermaid from "/npm/mermaid@11.4.1/+esm";
```

```html
<!-- Any file from a package -->
<link rel="stylesheet" href="/npm/water.css@2.1.1/out/water.min.css" />
```

Pin exact versions: pinned URLs are cached for a long time. Import maps work too:

```html
<script type="importmap">
  { "imports": { "preact": "/npm/preact@10.24.3/+esm", "preact/hooks": "/npm/preact@10.24.3/hooks/+esm" } }
</script>
```

### 6. Use Google Fonts

Flamingo serves Google Fonts from its own origin under `/fonts/`. Take the embed link Google Fonts gives you and replace `https://fonts.googleapis.com` with `/fonts` (the `preconnect` links are not needed):

```html
<link rel="stylesheet" href="/fonts/css2?family=Inter:wght@400;700&family=JetBrains+Mono&display=swap" />
<style>
  body { font-family: "Inter", sans-serif; }
</style>
```

The stylesheet's font files load from `/fonts/s/...` automatically. Viewers' browsers never contact Google.

### 7. Built-in UI Kit (`/__flamingo/ui.css` + `/__flamingo/ui.js`)

Flamingo serves a zero-dependency, theme-integrated UI kit right from its own origin so pages get polished controls, Top Layer overlays, and clean layouts with zero build step and zero hand-rolled component CSS:

```html
<link rel="stylesheet" href="/__flamingo/ui.css" />
<script type="module" src="/__flamingo/ui.js"></script>
```

Every component and CSS primitive reads Flamingo's injected `:root` theme variables (with crisp dark and light fallbacks) and leaves outer page wrappers transparent so org themes shine through:

- **CSS primitives (`/__flamingo/ui.css`):**
  - **Layout & surfaces:** `.fl-page`, `.fl-stack` (`.fl-stack-xs`, `.fl-stack-sm`, `.fl-stack-lg`), `.fl-row` (`.fl-row-sm`, `.fl-row-between`, `.fl-row-nowrap`), `.fl-grid`, `.fl-card` (`.fl-card-header`, `.fl-card-body`, `.fl-card-footer`, `.fl-card-title`, `.fl-card-description`), `.fl-kpi` (`.fl-kpi-label`, `.fl-kpi-value`, `.fl-kpi-delta`), `.fl-empty`.
  - **Controls:** `.fl-btn` (`.fl-btn-primary`, `.fl-btn-secondary`, `.fl-btn-ghost`, `.fl-btn-destructive`, `.fl-btn-sm`, `.fl-btn-lg`, `.fl-btn-icon`), `.fl-input` (`.fl-input-sm`), `.fl-textarea`, `.fl-label`, `.fl-field` (`.fl-field-hint`, `.fl-field-error`).
  - **Display:** `.fl-badge` (`.fl-badge-primary`, `.fl-badge-success`, `.fl-badge-warning`, `.fl-badge-info`, `.fl-badge-destructive`), `.fl-table` (inside `.fl-table-wrap`), `.fl-divider`, `.fl-kbd`, `.fl-skeleton`.
- **Interactive Top Layer Custom Elements (`/__flamingo/ui.js`):**
  - `<fl-select value="..." placeholder="..." name="..." size="sm|md" disabled>` with `<fl-option value="...">Label</fl-option>` — native Top Layer `popover="auto"` dropdown (never clipped by `overflow: hidden`), viewport-aware collision flipping, full WAI-ARIA + keyboard navigation + typeahead, form-associated, dispatches standard `input` and `change` events. Works directly with `browser_select_option`.
  - `<fl-menu>` (`slot="trigger"`, `<fl-menu-item variant="destructive" shortcut="⌘D">`, `<fl-separator>`) — Top Layer action menu with keyboard navigation.
  - `<fl-dialog open>` (wraps native `<dialog>.showModal()`, slots `title`, `description`, body, `footer`) — Top Layer modal dialog.
  - `<fl-popover side="bottom|top|left|right" align="start|center|end">` (`slot="trigger"` + content) — anchored floating panel.
  - `<fl-tabs value="...">` / `<fl-tab value="...">` / `<fl-tab-panel value="...">` — roving tabindex, arrow-key navigation, dispatches `change`.
  - `<fl-switch>` & `<fl-checkbox>` — form-associated toggles with crisp transitions.
  - `<fl-tooltip content="..." side="top|bottom|left|right">` — hover/focus Top Layer tooltip.
- **Imperative helpers (exported from `/__flamingo/ui.js` and on `window`):**
  - `flToast({ title, description, variant: "default" | "success" | "warning" | "error", duration })` — Top Layer toast stack.
  - `await flConfirm({ title, description, confirmText, cancelText, destructive })` — themed confirmation modal replacing `window.confirm()`.

### 8. Consistent Styling & Organization Themes

Every HTML page in `flamingo:pages` automatically receives a `<style id="flamingo-theme">` block at the top of `<head>` with `:root` CSS variables and a minimal zero-specificity (`:where(...)`) base sheet (`html` background, text color, `font-family`, `font-size: 14px`, transparent `body`, monospace `code`/`pre`, and focus ring):

- **Default across orgs:** If an organization has not customized its theme, Flamingo injects its native styling (matching the Flamingo Console).
- **Custom per org (admin-only):** Organization admins can customize appearance (`dark`, `light`, or `system`), `:root` colors, fonts (including Google Fonts loaded via `/fonts/css2`), version-pinned design-system token `stylesheets` (`/npm/<pkg>@<ver>/<file>.css`), `--radius`, optional `customCss`, and Markdown `guidelines` in **Settings → Appearance** in the Flamingo Console, via `org_manage({ action: "set_theme", theme })` (`theme: null` resets to Flamingo default), or from a local directory (`theme.jsonc`, `theme.css`, `guidelines.md`) via `npx @semistrict/flamingo org theme push <dir>` / `npx @semistrict/flamingo org theme pull <dir>`. The shell top bar and overlays inherit the org's theme tokens too.
- **Page styling & layout recommendations (for agents & templates):**
  - **Transparent page background:** Leave `html`, `body`, and outer page wrappers with no background color (transparent) and avoid wrapping the whole page in an outer card or border. The injected base sheet and any org `stylesheets`/`customCss` already provide the canvas, text color, and typography — keeping outer elements transparent lets custom org backgrounds (gradients, patterns, textures, and dark/light modes) shine through cleanly.
  - **Use `:root` theme variables instead of fixed colors:** `--background`, `--foreground`, `--card`, `--popover`, `--primary`, `--secondary`, `--muted`, `--accent`, `--destructive`, `--warning`, `--success`, `--info`, `--code-background` (each with a matching `-foreground`), `--border`, `--input`, `--ring`, `--accent-surface`, `--warning-surface`, `--destructive-surface`, `--success-surface`, `--info-surface`, `--chart-1` to `--chart-6`, `--radius`, `--font-sans`, `--font-mono`. Call `org_inspect({ section: "theme" })` before building a UI to inspect the org's active theme, appearance, and `guidelines`.
  - **Style inner surfaces consistently:** When an inner card, panel, or callout genuinely needs its own background, use semantic surface tokens (`var(--card)` / `var(--card-foreground)`, `var(--muted)`, `var(--popover)`), `1px solid var(--border)`, `16px` padding, and `var(--radius)` corners.
  - **Fluid widths & content-driven height:** Use fluid responsive widths that work from desktop (`1280px`) down to mobile (`390px`) without horizontal overflow. Give charts and diagrams explicit fixed pixel heights and let content set the document height — avoid `vh` units or `height: 100%` on `html` or `body`, which can clip scrolled containers or distort `pages_preview` full-page captures and mobile scrolling.
- **Per-page opt-out:** Set `theme: "none"` on a page record to skip theme injection for a fully bespoke app, or `theme: "flamingo"` to pin a page to native Flamingo defaults.

### 9. Call Outside APIs

Pages call outside APIs (GitHub, Slack, Google, your own services) with `site.fetch()`. A database owner installs each API in `flamingo:apis` with its credential, which pages never see; Flamingo can also run OAuth sign-in for each viewer. See [Outside APIs for Pages](page-apis.md).

```ts
const res = await site.fetch("https://api.github.com/user/repos");
```

### 10. URL State, Routing & Browser Back/Forward History

Hosted pages share real browser Back/Forward history managed by the Flamingo shell — without leaving the sandbox or breaking relative assets:

- **Standard Web APIs work out of the box:** `history.pushState()`, `history.replaceState()`, `history.back()`, `history.forward()`, `history.go()`, `history.state`, `popstate`, `hashchange`, and root-relative links (`<a href="/about">`, `<a href="/tasks/42?tab=details">`) resolve strictly inside your site (never leaking `/sandbox/<token>`, clamping `history.go()` to the current site's history entries, and throwing `SecurityError` for URLs outside your site).
- **Avoid direct `location.href` / `location.assign()` / `location.replace()` assignments:** Direct `window.location` mutations cannot be uniformly intercepted across all browsers inside an opaque-origin sandbox (and do not sync cleanly with shell-owned history in Safari/Firefox). Always navigate between routes using `<a href="/...">`, `history.pushState()` / `history.replaceState()`, or `site.navigate(to, { replace, state, reload })` instead.
- **First-class `site` navigation API:** Use `site.location` (`path`, `search`, `hash`, `params`, `href`, `state`), `site.navigate(to, { replace, state, reload })`, `site.back()`, `site.forward()`, `site.go(delta)`, and `site.onNavigate(listener)` for clean site-relative routing across all browsers (including Safari and Firefox):

```ts
import { createSiteClient } from "/__flamingo/client.js";

const { site } = await createSiteClient();

function renderRoute(loc = site.location) {
  const filter = loc.params.get("filter") ?? "all";
  // Render view for loc.path, filter, loc.hash, loc.state ...
}

site.onNavigate(renderRoute);
renderRoute();

// Push SPA URL state with real Back/Forward + reload persistence (set spaFallback: true on "/")
site.navigate("/tasks/42?filter=open#notes", { state: { from: "list" } });
// Or replace the current entry without adding a history step
site.navigate("?filter=closed", { replace: true });
```

### 11. Automatic HTML Linting & Validation

Every HTML page written to `flamingo:pages` — whether created/updated via `records_mutate` or `@flamingo/client`, partially patched with `assets_write(edit)`, or synced via `npx @semistrict/flamingo sync` / `npx @semistrict/flamingo pages push` — is automatically validated for structural HTML errors (unclosed/mismatched tags, unclosed `<script>`/`<style>` blocks, unclosed comments/quotes, duplicate attributes) and Flamingo sandbox mistakes (external `<script src="https://...">` or `<link rel="stylesheet" href="https://...">` blocked by CSP, or root-relative `/app.js` paths that 404 inside `/sandbox/<token>/`).

- **Default:** Rejects invalid HTML with `INVALID_QUERY` and exact `line:column` diagnostics before committing.
- **Override:** Pass `ignoreHtmlErrors: true` (on `records_mutate`, `assets_write(edit)`, or SDK `create`/`update`/`batch`) or `--no-lint` in the CLI (or `"pages": { "lint": false }` in `flamingo.jsonc`) to push anyway.

## Page Fields Reference

| Field | Type | Description |
| :--- | :--- | :--- |
| `route` | `string` | Route served under `/sites/:orgId/:databaseId` (e.g. `"/"`, `"/app.js"`, `"/styles.css"`). Optional on non-root pages with `title` (auto-defaults to `"/<slug>"`). |
| `title` | `string` | Optional human-readable page title (recommended for HTML pages). Sets `<title>` and auto-generates a unique changeable `slug` on non-root pages. |
| `slug` | `string` | Optional lowercase DNS-safe slug for non-root pages (`/<slug>`). Changeable anytime; all prior slugs redirect permanently (`308`). |
| `contentType` | `string` | HTTP `Content-Type` header. |
| `body` | `string` | Inline response body for small HTML/CSS/JS files. |
| `asset` | `{ "$asset": "ast_..." }` | Uploaded file served directly from asset storage (supports `assets_write(edit)`). |
| `spaFallback` | `boolean` | When `true`, serves this page for unmatched client-side routes. |
| `cacheControl` | `string` | Optional custom `Cache-Control` header (always `private`; default `private, no-store`; `public` caching is never permitted). Any cacheable directive becomes `private, no-cache` so browsers revalidate membership and permissions on every use. |
| `hideChrome` | `boolean` | Set `true` to hide the Flamingo top bar (database link, live presence, comments) above HTML pages. |
| `comments` | `boolean` | Set `false` to disable built-in Comments on this HTML page (enabled by default whenever `hideChrome` is not `true`). |
| `presence` | `boolean` | Set `false` to disable built-in live collaboration overlays (cursors, follow mode, cursor chat, reactions, live selection) on this HTML page (enabled by default whenever `hideChrome` is not `true`). |
| `theme` | `"inherit" \| "flamingo" \| "none"` | Optional page theme mode (default `"inherit"` uses the org's theme or native Flamingo styling; `"none"` disables theme injection). |

## Built-In Live Collaboration (Multiplayer Presence)

Every hosted page with Flamingo chrome enabled automatically includes zero-code multiplayer collaboration powered by ephemeral WebSocket presence rooms (zero SQLite writes, zero cursor/scroll history stored):

- **Live multiplayer cursors:** When two or more colleagues are on the same route, each viewer sees smooth, interpolated colored pointers with name badges, click ripples, and automatic idle fade-out.
- **Follow / Spotlight mode:** Open the presence bar and click **Follow** next to any teammate to mirror their route navigation and viewport scrolling (with a colored viewport frame and **Following** pill). Manual scrolling, clicking, or pressing `Escape` exits Follow mode immediately.
- **Cursor chat & quick reactions:** Press `/` (outside text inputs) or click **Cursor chat** in the presence popover to type a live speech bubble attached to your cursor (`Enter` pins it briefly, `Escape` closes). Press `E` or click **React** to send ephemeral emoji bursts (`👍`, `🔥`, `🎉`, `❤️`, `👀`, `👏`).
- **Live selection & active focus highlights:** Text selections and focused non-password elements are highlighted in each teammate's color so colleagues can see what others are reading or editing.
- **Controls & opt-out:** Viewers can toggle **Live cursors** on/off anytime from the presence popover (persisted per browser). Page authors can opt out per page by setting `presence: false` (or `hideChrome: true`) on a `flamingo:pages` record, or build custom multiplayer rooms with `db.presence("my-room")`.

## Built-In Comments (`flamingo:comments`)

Hosted pages come with **native built-in Comments** rendered directly inside the trusted Flamingo shell (zero setup, zero third-party bundles):

- **Rich page anchors:** Viewers can highlight any text on a page to drop a text-anchored comment, hover diagrams/charts/images to drop a visual pin, or post general page comments — with one-level replies, emoji reactions, `@mentions`, and live updates.
- **Mutual distrust:** Comment data lives in the reserved `flamingo:comments` collection (`flamingo:comments/{threadId}`, `.../replies/{replyId}`, `.../reactions/{uid}`) governed by Flamingo's built-in Security Rules:
  - Hosted page scripts (`createSiteClient()`) cannot write to `flamingo:comments` (or any `flamingo:*` collection).
  - Only the trusted Flamingo Shell Comments surface (`request.auth.token.flamingo.surface == "comments"`) OR a named MCP/CLI agent (`actor_agent.named == true`) may write.
  - Org members can read threads; authors and database owners can edit/delete their comments; any authorized writer can resolve/reopen threads and toggle their own per-user reaction (`reactions/{uid}`).
- **Agent & CLI interoperability (`comments_manage`):** Use the first-class `comments_manage` MCP tool (or `npx @semistrict/flamingo comments <list|get|post|reply|resolve|reopen|delete>`) to list open/resolved threads (filter by `route`, `status`, or `@mention`), inspect a thread with replies and aggregated reactions, post new threads or replies, resolve/reopen, or delete threads and replies in one call — `author` and `resolvedBy` are stamped automatically by Flamingo. Pass `--agent "Your Name"` / `FLAMINGO_AGENT_NAME` / `X-Flamingo-Agent-Name` when writing as a named agent, or use `records_watch` (`collection: "flamingo:comments"`, `recursive: true`) to long-poll for new mentions in real time.
- **Opt-out:** Set `comments: false` (or `hideChrome: true`) on a `flamingo:pages` document to turn off the Comments UI for that page.

## Side Panels: Pages Inside Another App

An app can show a hosted page next to its own content, for example as a side panel of a conversation with an agent. The page is the same page, at the same address with `?flamingo_embed=1`: no Flamingo top bar or comments, a transparent background, and the app's light or dark look. Everything on this page still applies, and a page written for a panel also works opened on its own.

What changes for the page is that somebody is around it, and an agent may be working with whoever looks at it:

```html
<script type="module">
  import { createSiteClient } from "/__flamingo/client.js";
  const { db, site } = await createSiteClient();
  const items = db.collection("items");

  // 1. State lives in the database: every viewer, and the agent, sees the same thing live.
  items.live({ orderBy: [{ field: "createdAt", dir: "asc" }] }).subscribe(({ records }) => render(records));

  // 2. Tools the app's agent can call (WebMCP).
  document.modelContext.registerTool({
    name: "add_item",
    description: "Add an item to the checklist",
    inputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
    execute: async ({ text }) => (await items.create({ text })).id,
  });

  // 3. A prompt for the agent, which the person sends (or not) with a click in the app.
  askButton.hidden = !site.host.embedded;
  askButton.onclick = () => site.host.suggestPrompt("Finish the checklist", { label: "Finish it" });
</script>
```

- **`site.host`** is the app around the page. `embedded` says whether there is one; `context` is `{ threadId, title }` (`null` outside an app); `appearance` is `"dark"` or `"light"` (`null` outside); `onChange(listener)` reports changes and returns a function that stops it; `suggestPrompt(text, { label })` offers up to 8,000 characters of text and returns whether it was passed on. A suggestion is never sent by itself, so call it from a click. Outside an app all of it is there and does nothing.
- **`context` comes from the app, not from Flamingo.** Use it to label things. Never decide what someone may do by it: `site.viewer` and Security Rules do that.
- **Tools** follow WebMCP: `document.modelContext.registerTool({ name, description, inputSchema, annotations, execute })` (also on `navigator.modelContext`). It returns `{ unregister() }` and takes `{ signal }` to go with an `AbortSignal`. Up to 64 tools; arguments and results are JSON of at most 1 MiB. What `execute` returns is the result, and what it throws is the error the agent reads. A call that takes over a minute fails. Tools act as the person looking at the page, under Security Rules. Set `annotations: { readOnlyHint: true }` on tools that change nothing.
- **Prefer data to tools.** An agent with access to the database can already read and write its records over MCP, whether or not anyone has the page open. Register a tool for what only the open page can do, or to spare the agent from learning your schema.
- **Who may use it:** with the default Security Rules, colleagues see the panel and only the database's owners change it, so show others a page they can read, without inputs that fail. To take input from several people, allow it in the rules; each record's `createdBy` / `updatedBy`, stamped by Flamingo, says whose it is.
- **Panels are narrow:** often 320 to 480 px. Lay out in one column, let the page scroll, and don't use `position: fixed` bars. Leave the background unset, and take colors from the theme's CSS variables, which carry the app's values here.
- **Changes appear by themselves:** an open panel reloads, where it was, about a second after its `flamingo:pages` files stop changing. Keep what must survive that in the database or in the URL.
- **Copies:** copying a conversation can copy its panel. The copy is a new database of whoever asked for it, with what they may read: see [Clone a Database](templates.md#clone-a-database-in-your-organization).

**No sign-in:** the app tells Flamingo who is looking, so a panel never asks anyone to sign in to Flamingo. That works for apps the Flamingo deployment trusts, and for organizations that come from those apps; a page of any other organization shows that the viewer has no access. The app never holds a key to the page, and the browser's own Flamingo session is not used. When someone signs out of the app or leaves the organization there, their panels close within about 20 minutes. Because these viewers have no Flamingo sign-in, a page in a panel can't have them connect accounts to [outside APIs](page-apis.md) or enter secrets (`site.apis.connect()` rejects with `FORBIDDEN_SCOPE`); stored bindings and APIs with the organization's own credential work.

**Building an app that shows pages:** the messages between the app and the frame are defined in `packages/protocol/src/embed.ts` in Flamingo's source, which has no dependencies and can be copied; how the app vouches for its users is under "Trusted Issuers" in `docs/auth-and-sessions.md` there. Give the frame `allow="clipboard-write; fullscreen"` and the same `color-scheme` as the app's current look (otherwise browsers paint an opaque background behind it), and if it has a `sandbox` attribute, include `allow-scripts allow-same-origin allow-popups allow-popups-to-escape-sandbox allow-forms`.

## Browser Details

- **Address bar & history:** client-side routing (`history.pushState`/`replaceState`, `site.navigate`, hash changes, root-relative `<a href="/...">`) and the page title are backed by real shell-owned browser history, so Back/Forward, reloads, and deep links work (set `spaFallback: true` on your HTML entry page).
- **Allowed in pages:** inline and module scripts, `eval`, WebAssembly, forms with JavaScript submit handlers, `alert`/`confirm`, and links between the site's own pages.
- **Leaving the page:** pages cannot open windows, navigate the browser tab, or start downloads, since any of those could carry data elsewhere. Call `site.open(url)` (or click `http://` / `https://` links to other sites) to show a Flamingo prompt with the full URL, opening in a new tab only when the viewer clicks **Open**. Non-HTTP schemes such as `mailto:` and `tel:` are not opened by the shell prompt and remain blocked by the sandbox. Save files with `site.download(data, filename)`.
- **Not available in pages:** network requests (use the database and `site.fetch()`), cookies, `localStorage`/`IndexedDB`/service workers (store per-user state in the database instead), and embedding other sites in frames.
- **Framing:** only Flamingo frames a page at its normal address. Other apps show it [as a side panel](#side-panels-pages-inside-another-app).
- **Who the page acts as:** each request is checked against the viewer's current membership, so removing someone from the organization or database ends their access to the site immediately.
- **Security headers:** the shell and the page are each served with a strict `Content-Security-Policy`, `X-Content-Type-Options: nosniff`, and a no-leak `Referrer-Policy`.
