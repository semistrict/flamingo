# Flamingo

> Backend-as-a-service centered on agent interactions: connect a stock coding/chat agent with skills (zero custom code) or back an agent product for end users with isolated nested data, Security Rules with sensible org-wide defaults, atomic `ifVersion` leases, file storage with partial edits, LiveQuery WebSockets, AgentSessions, and hosted apps.

## Flamingo CLI Binary (Download for Agents)
Download the standalone `flamingo` CLI binary (self-contained executable — no Node, npm, or Bun required; includes offline `flamingo docs` & `flamingo skill`, local site sync, realtime `watch`, and `--temporary` PoW workspace signup):

- **One-line install (macOS & Linux):** `curl -fsSL https://flamingo.semistrict.com/install.sh | sh` (installs to `~/.local/bin/flamingo`; override with `FLAMINGO_INSTALL_DIR`)
- **Direct binary downloads:**
  - macOS Apple Silicon (`darwin-arm64`): `https://github.com/semistrict/flamingo/releases/download/cli-latest/flamingo-darwin-arm64`
  - macOS Intel (`darwin-x64`): `https://github.com/semistrict/flamingo/releases/download/cli-latest/flamingo-darwin-x64`
  - Linux ARM64 (`linux-arm64`): `https://github.com/semistrict/flamingo/releases/download/cli-latest/flamingo-linux-arm64`
  - Linux x64 (`linux-x64`): `https://github.com/semistrict/flamingo/releases/download/cli-latest/flamingo-linux-x64`
  - Linux x64 musl (`linux-x64-musl`): `https://github.com/semistrict/flamingo/releases/download/cli-latest/flamingo-linux-x64-musl`
  - Windows x64 (`windows-x64`): `https://github.com/semistrict/flamingo/releases/download/cli-latest/flamingo-windows-x64.exe`
  - SHA-256 checksums: `https://github.com/semistrict/flamingo/releases/download/cli-latest/SHA256SUMS.txt`
- **Instant start (no browser needed):** `flamingo login --temporary --server https://flamingo.semistrict.com` (creates a 60-minute workspace via Proof-of-Work and prints a single-use human Claim URL) and `flamingo skill` (prints the full offline agent skill).

## Primary Endpoints
- `GET` `/install.sh`: POSIX shell installer for the standalone `flamingo` CLI binary.
- `POST` `/mcp`: OAuth 2.1 Streamable HTTP MCP server (18 cohesive tools: `org_inspect`, `org_manage`, `database_inspect`, `database_manage`, `rules_inspect`, `rules_manage`, `records_query`, `records_watch`, `records_mutate`, `logs_read`, `assets_read`, `assets_write`, `pages_preview`, `apis_manage`, `apis_fetch`, `extensions_manage`, `sessions_manage`, `docs_get`).
- `POST` `/oauth/token`: OAuth 2.1 client credentials token exchange for headless runtime agents.
- `POST` / `WS` `/rpc`: Client RPC endpoint used by `@flamingo/client`.
- `GET` `/sites/:orgId/:databaseId/*`: Live web app served from `flamingo:pages`, sandboxed and acting as its signed-in org-member viewer (strictly restricted to signed-in members of the organization; set `hideChrome: true` for white-label apps). Pages import `createSiteClient()` from `/__flamingo/client.js`, npm packages from `/npm/<pkg>@<version>/+esm`, and Google Fonts from `/fonts/css2?family=<Family>`.
- `ANY` `/v1/orgs/:orgId/dbs/:databaseId/apis/proxy/<host>/<path>`: Call an outside API installed in `flamingo:apis` (Flamingo adds the credential).
- `WS` `/v1/orgs/:orgId/dbs/:databaseId/realtime`: WebSocket LiveQuery (`create`/`update`/`delete`/`enter`/`leave`) and viewer presence.
- `POST` `/v1/orgs/:orgId/dbs/:databaseId/assets/upload`: Single-step `<1 MiB` asset upload.

## Agent Operating Rules
- Call `org_inspect` (default `section: "overview"`) first to discover or create the target database.
- Call `database_manage({ action: "checkpoint", databaseId })` before bulk writes or structural migrations.
- Permissions are Flamingo Security Rules (top-level `function` and `match` blocks with database-relative paths). The default is one global rule, `match /{document=**} { allow read: if request.auth != null && request.auth.token.flamingo.org_member == true; }`: every org member reads every document (including `flamingo:pages`), and only owners/developers write (they bypass rules). Extend it by adding only what differs (usually write rules); rules are OR-ed and can only grant, so make a collection more private by narrowing the global rule. Collections may be namespaced (`crm:contacts`); `flamingo:` is reserved. Rules are not filters: constrain queries so every matching document satisfies `allow list`.
- Use `ifVersion` on `records_mutate` `update` for atomic compare-and-swap (e.g. claiming tasks/leases across competing agents).
- Always validate permission changes with `rules_inspect({ action: "plan", ... })`, apply with `rules_manage({ action: "apply", ... })`, and verify with `rules_inspect({ action: "audit" })` / `rules_inspect({ action: "test", ... })`.
- Use `assets_read` + `assets_write({ action: "edit", ... })` for surgical patches to existing HTML/JS/CSS assets instead of re-uploading full files.
- Hosted pages (`flamingo:pages`) automatically receive Flamingo's (or the org's) `:root` CSS variables (`--background`, `--foreground`, `--card`, `--popover`, `--primary`, `--secondary`, `--muted`, `--accent`, `--destructive`, `--warning`, `--success`, `--info`, `--code-background` + `-foreground`, `--border`, `--input`, `--ring`, `--chart-1..6`, `--radius`, `--font-sans`, `--font-mono`), any org `stylesheets`/`customCss`, and a base sheet setting page background, text, and font. Leave `html`, `body`, and outer page wrappers with a transparent/unset background (no page background color or unnecessary outer card/border) so pages fit custom org styles; use fluid widths across desktop and mobile (~390px), `16px` padding + `var(--radius)` corners on inner surface boxes, fixed pixel heights for charts, content-driven document height (avoid `vh` or `height: 100%` on `html`/`body`), and call `org_inspect({ section: "theme" })` before building a UI to follow org customization and guidelines.
- After creating or editing `flamingo:pages` (or before saving draft HTML), call `pages_preview` (desktop and `device: "mobile"`, `colorScheme: "dark"` default or `"light"`) to visually inspect the rendered PNG screenshot, `contentHeight`, console logs, and runtime/network errors before sharing the site URL.
- When a page, rule or outside API misbehaves, read the database's log before guessing: `logs_read({ databaseId, minLevel: "warn" })` shows viewers' console errors, failed requests (with error codes and callers) and outside API failures; follow it with `logs_read({ databaseId, mode: "watch", afterSeq })` while you reproduce the problem.
- Never ask for or relay secrets you do not already hold: install outside APIs with the secret set to `null` and call `apis_manage({ action: "request_secret", ... })` so a person types it.

## Documentation (`/docs` & `/docs/<slug>.md`)
- [Getting Started](/docs/getting-started.md): Two ways to use Flamingo (coding agent self-builder vs. backing an agent for end users) and 60-second MCP setup.
- [Tutorial: Build an Agent Task Board (Pure Skills, Zero Code)](/docs/build-an-agent-board.md): Complete `vercel/board`-style multi-agent board (channels, threads, replies, labels, dependencies, atomic `ifVersion` claim/lease/renew/complete, live UI) with a copy-pasteable `SKILL.md`.
- [Templates & Clones](/docs/templates.md): Start a database from a template (rules, documents, files and live app copied) via one-click links or `database_manage({ action: "create", template })`; share your own with `database_manage({ action: "update", template })`; list with `org_inspect({ section: "templates" })`; duplicate one of your databases within the org with `database_manage({ action: "clone" })`.
- [Guide: Backing an Agent for End Users](/docs/backing-end-user-agents.md): Per-user nested isolation (`request.auth.uid == userId`), `AgentSession`s (`0..N` humans), human-in-the-loop approvals (field-locking rules + `$identity`), white-label `flamingo:pages` (`hideChrome: true`), and least-privilege runtime agents.
- [Security Model](/docs/security.md): How access works end to end: org-only sign-in and token scopes, Security Rules for direct access (and who bypasses them), stored bindings as trusted server code gated by `allow invoke`, the isolates and sandboxes code runs in, the identity values only Flamingo sets, write-only `$secret`s and per-file encryption, operator access, and a checklist for database owners.
- [MCP Server & OAuth 2.1](/docs/mcp.md): Connecting interactive & headless agents, progressive scope disclosure, full 21-tool catalog, and skill snippet.
- [Flamingo CLI (`flamingo`)](/docs/cli.md): Standalone binary with local directory site push/pull, realtime `watch` & long-polling, unified `logs`, asset upload/download, record import/export, and offline embedded docs & skills.
- [Permissions, Security Rules & Sessions](/docs/auth-and-permissions.md): Security Rules, org-wide default read rule, global rules, `request.auth.token.flamingo` identity, `resource.flamingo` metadata, rules-are-not-filters queries, common patterns, and `rules_inspect(test)`.
- [Agent-Built Live Apps (`flamingo:pages`)](/docs/hosted-sites.md): Shipping, visually previewing (`pages_preview`), and patching live org-only apps that run sandboxed as their viewer, with `createSiteClient()`, `/npm/` packages, `/fonts/` Google Fonts, and `assets_write(edit)`.
- [Site Extensions (`ext:<id>`)](/docs/extensions.md): Capability-based Cap'n Web extensions (`.tar.gz` artifacts, opaque-origin sandboxes, isolated `ext:<id>` Security Rules, `@flamingo/extension-sdk`, `extensions_manage`, and `flamingo extensions init/pack/push`).
- [Outside APIs for Pages (`flamingo:apis`)](/docs/page-apis.md): Let pages call GitHub, Slack, Google or any API with `site.fetch()`; write-only `$secret` keys, Flamingo-run OAuth per viewer, `allow invoke` rules, and `apis_manage(request_secret)`.
- [Code & Stored Bindings (`code_execute`)](/docs/code.md): Run JavaScript against a database in one step, through the database's stored bindings (`flamingo:bindings`): live `env.NAME` objects whose methods, and the objects they return, you call directly (pipelined); the only way code reaches data. Bindings are trusted server code (`this.env.DB` with no Security Rules); `allow invoke` decides who uses them; `code_describe` for TypeScript types.
- [Data, Nested Collections & Queries](/docs/data-model.md): Schemaless nested paths, collection-group & recursive subtree queries, opt-in full-text (`fullTextFields`) & vector similarity (`vectorFields`) search, filter operators, atomic ops, `$ref`, `$dbRef`, `$asset`, and `idempotencyKey`.
- [Files & Atomic Partial Edits](/docs/assets.md): Uploading `$asset` files, automatic signed download URLs, and atomic find/replace text editing.
- [Realtime LiveQuery & Presence](/docs/realtime.md): Exact, collection-group, and recursive subtree (`subscribeTree`) streams, per-subscriber Security Rules enforcement, `SUBSCRIPTION_OVERFLOW` skipped-update protection, `afterSeq` reconnects, and live viewer presence.
- [Logs & Errors](/docs/logs.md): Each database's log of hosted page console output and uncaught errors, failed requests, outside API failures, and code output; read or follow with `logs_read` / `flamingo logs [-f]`.
- [TypeScript SDK (`@flamingo/client`)](/docs/client-sdk.md): `createSiteClient`, `createClient`, Standard Schema typing, batches, `editAsset`, and `admin()`.
- [Self-Healing Errors & Quotas](/docs/errors.md): Canonical error envelope, recovery hints, and usage accounting.
