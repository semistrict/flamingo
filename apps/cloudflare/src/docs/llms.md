# Flamingo

> Backend-as-a-service centered on agent interactions: start immediately with pure `curl` (no CLI, no MCP required) using a 12-character temporary token, or connect a stock coding/chat agent over MCP or the CLI, with isolated nested data, Security Rules with sensible org-wide defaults, atomic `ifVersion` leases, file storage with partial edits, LiveQuery WebSockets, AgentSessions, and hosted apps.

## Run the Flamingo CLI with npx

Use Node.js 22 or newer. Run `npx @semistrict/flamingo --help` to see all commands. No global install is needed.

```sh
npx @semistrict/flamingo login --temporary --server https://flamingo.semistrict.com
npx @semistrict/flamingo skill
npx @semistrict/flamingo docs cli
```

For browser sign-in, omit `--temporary`. For unattended runs, use `npx --yes @semistrict/flamingo` to skip the package prompt.

## Instant Start with Pure `curl` (No CLI, No MCP Required)

1. **Create a 60-minute temporary workspace in one `curl` call** — returns a short **12-character Crockford Base32** bearer token (`access_token`, case-insensitive, hyphens optional) and a short single-use `claim_url` for a human to take permanent ownership of the same workspace later:

```bash
curl -s -X POST https://flamingo.semistrict.com/auth/temporary \
  -H 'Content-Type: application/json' \
  -d '{"workspace_name":"my-workspace","agent_name":"my-agent"}'
```

2. **Use 100% of Flamingo via `POST /v1/commands/<command>`** with `Authorization: Bearer <12-char-token>` (every command — identical to `/mcp`):

```bash
# Discover all commands (or GET /v1/commands/<name> for full JSON Schema)
curl -s https://flamingo.semistrict.com/v1/commands

# Inspect your workspace & quotas
curl -s -X POST https://flamingo.semistrict.com/v1/commands/org_inspect \
  -H "Authorization: Bearer $TOK"

# Create a real database
curl -s -X POST https://flamingo.semistrict.com/v1/commands/database_manage \
  -H "Authorization: Bearer $TOK" -H 'Content-Type: application/json' \
  -d '{"action":"create","name":"my-app"}'

# Download → edit locally → sync back via encrypted rsync/scp (no CLI install, no SSH keys):
# Returns ready-to-run commands.rsyncPull / rsyncPush / rsyncDryRun / rsyncPushPrune / scpPull / scpPush
curl -s -X POST https://flamingo.semistrict.com/v1/commands/project_sync \
  -H "Authorization: Bearer $TOK" -H 'Content-Type: application/json' \
  -d '{"databaseId":"db_..."}'

# Write & query records, configure Security Rules, upload HTML/JS/CSS with contentText, preview live apps
curl -s -X POST https://flamingo.semistrict.com/v1/commands/records_mutate \
  -H "Authorization: Bearer $TOK" -H 'Content-Type: application/json' \
  -d '{"databaseId":"db_...","operations":[{"op":"create","collection":"tasks","data":{"title":"Hello"}}]}'
```

→ Full pure-`curl` recipes: [Pure-curl HTTP API & Temporary Access](/docs/http-api.md)

## Primary Endpoints
- `POST` `/auth/temporary`: One-call temporary workspace sign-in returning a 12-character Crockford Base32 `access_token` and short `claim_url` (no CLI, no browser, no MCP).
- `GET` `/v1/commands` & `GET` `/v1/commands/:name`: Discover all Flamingo commands and their Draft 2020-12 JSON Schemas.
- `POST` `/v1/commands/:name`: Run any Flamingo command over plain HTTP + JSON with `Authorization: Bearer <token>` (identical catalog to `/mcp`; `Accept: image/png` returns raw screenshots for `pages_preview` / `browser_take_screenshot`).
- `GET` `/auth/me`: Inspect the authenticated user, temporary status/expiration, and org overview.
- `POST` `/mcp`: OAuth 2.1 Streamable HTTP MCP server (all 66 Flamingo commands — 40 core tools + 26 `browser_*` preview tools: `org_inspect`, `org_manage`, `inbox_read`, `inbox_manage`, `database_inspect`, `database_manage`, `rules_inspect`, `rules_manage`, `records_query`, `records_watch`, `records_mutate`, `logs_read`, `assets_read`, `assets_write`, `pages_preview`, `browser_*`, `apis_manage`, `connections_catalog`, `connections_inspect`, `connections_manage`, `connections_connect`, `apis_fetch`, `code_execute`, `code_describe`, `bindings_manage`, `extensions_manage`, `session_start`, `session_status`, `session_ls`, `session_end`, `view_open`, `view_ls`, `view_read`, `view_snapshot`, `view_click`, `view_eval`, `view_edit`, `view_point`, `sessions_manage`, `project_sync`, `docs_get`).
- `POST` `/oauth/token`: OAuth 2.1 client credentials token exchange for headless runtime agents.
- `POST` / `WS` `/rpc`: Client RPC endpoint used by `@flamingo/client`.
- `GET` `/sites/:orgId/:databaseId/*`: Live web app served from `flamingo:pages`, sandboxed and acting as its signed-in org-member viewer (strictly restricted to signed-in members of the organization; set `hideChrome: true` for white-label apps). Pages import `const { db, site } = await createSiteClient()` from `/__flamingo/client.js`, load Flamingo's built-in theme-integrated UI kit (`/__flamingo/ui.css` + `/__flamingo/ui.js`), npm packages from `/npm/<pkg>@<version>/+esm`, and Google Fonts from `/fonts/css2?family=<Family>`.
- `ANY` `/v1/orgs/:orgId/dbs/:databaseId/apis/proxy/<host>/<path>`: Call an outside API installed in `flamingo:apis` (Flamingo adds the credential).
- `WS` `/v1/orgs/:orgId/dbs/:databaseId/realtime`: WebSocket LiveQuery (`create`/`update`/`delete`/`enter`/`leave`) and viewer presence.
- `POST` `/v1/orgs/:orgId/dbs/:databaseId/assets/upload`: Single-step `<1 MiB` asset upload.

## Agent Operating Rules
- Call `org_inspect` (default `section: "overview"`) first to discover or create the target database.
- When creating or editing hosted pages (`flamingo:pages`), Security Rules (`flamingo.rules`), bindings (`bindings/*.ts`), outside APIs (`apis/*.jsonc`), or `flamingo.jsonc` with shell access, prefer the **download → edit → sync** workflow via `project_sync` (`commands.rsyncPull` → edit locally with native filesystem/grep/search-and-replace tools → `commands.rsyncPush` to validate, auto-checkpoint, and apply; no CLI install required).
- Call `database_manage({ action: "checkpoint", databaseId })` before bulk writes or structural migrations.
- Permissions are Flamingo Security Rules (top-level `function` and `match` blocks with database-relative paths). The default is one global rule, `match /{document=**} { allow read: if request.auth != null && request.auth.token.flamingo.org_member == true; }`: every org member reads every document (including `flamingo:pages`), and only owners write (they bypass rules). Extend it by adding only what differs (usually write rules); rules are OR-ed and can only grant, so make a collection more private by narrowing the global rule. Collections may be namespaced (`crm:contacts`); `flamingo:` is reserved. Rules are not filters: constrain queries so every matching document satisfies `allow list`.
- Use `ifVersion` on `records_mutate` `update` for atomic compare-and-swap (e.g. claiming tasks/leases across competing agents).
- Always validate permission changes with `rules_inspect({ action: "plan", ... })`, apply with `rules_manage({ action: "apply", ... })`, and verify with `rules_inspect({ action: "audit" })` / `rules_inspect({ action: "test", ... })`.
- Use `assets_read` + `assets_write({ action: "edit", ... })` for surgical patches to existing HTML/JS/CSS assets instead of re-uploading full files.
- Hosted pages (`flamingo:pages`) automatically receive Flamingo's (or the org's) `:root` CSS variables (`--background`, `--foreground`, `--card`, `--popover`, `--primary`, `--secondary`, `--muted`, `--accent`, `--destructive`, `--warning`, `--success`, `--info`, `--code-background` + `-foreground`, `--border`, `--input`, `--ring`, `--accent-surface`, `--warning-surface`, `--destructive-surface`, `--success-surface`, `--info-surface`, `--chart-1..6`, `--radius`, `--font-sans`, `--font-mono`), any org `stylesheets`/`customCss`, and a base sheet setting page background, text, and font. Include `/__flamingo/ui.css` and `/__flamingo/ui.js` in `<head>` and prefer Flamingo's built-in UI kit (`<fl-select>`, `<fl-dialog>`, `<fl-menu>`, `<fl-popover>`, `<fl-tabs>`, `<fl-switch>`, `<fl-checkbox>`, `<fl-tooltip>`, `flToast`, `flConfirm`, `.fl-page`, `.fl-card`, `.fl-kpi`, `.fl-btn`, `.fl-input`, `.fl-badge`, `.fl-table`) over raw `<select>`, `window.confirm()`, or hand-rolled CSS. Leave `html`, `body`, and outer page wrappers with a transparent/unset background (no page background color or unnecessary outer card/border) so pages fit custom org styles; use fluid widths across desktop and mobile (~390px), `16px` padding + `var(--radius)` corners on inner surface boxes, fixed pixel heights for charts, content-driven document height (avoid `vh` or `height: 100%` on `html`/`body`), and call `org_inspect({ section: "theme" })` before building a UI to follow org customization and guidelines.
- After creating or editing `flamingo:pages` (or before saving draft HTML), call `pages_preview` (desktop and `device: "mobile"`, `colorScheme: "dark"` default or `"light"`) to visually inspect the rendered PNG screenshot, `contentHeight`, console logs, and runtime/network errors before sharing the site URL.
- When a page, rule or outside API misbehaves, read the database's log before guessing: `logs_read({ databaseId, minLevel: "warn" })` shows viewers' console errors, failed requests (with error codes and callers) and outside API failures; follow it with `logs_read({ databaseId, mode: "watch", afterSeq })` while you reproduce the problem.
- For public APIs declare `auth.type: "none"`. For shared connections declare `auth.type: "connection"` and `auth.name`. With explicit user scope `connections:manage`, use `connections_inspect` and `connections_manage`. Omit the secret to request a private setup link. Otherwise share the manager URL from `org_inspect({section:"connections"})`. Use `connections_connect` to get the viewer’s consent link. Never ask for credentials in chat. See [outside APIs](/docs/page-apis.md).
- Never ask for or relay secrets you do not already hold. For database-local credentials, install outside APIs with the secret set to `null` and call `apis_manage({ action: "request_secret", ... })` so a person types it.

## Documentation (`/docs` & `/docs/<slug>.md`)
- [Pure-curl HTTP API & Temporary Access](/docs/http-api.md): Start in one `curl` call (`POST /auth/temporary`) with a 12-character Crockford Base32 token and use 100% of Flamingo via `POST /v1/commands/<command>` — no CLI, no MCP.
- [Getting Started](/docs/getting-started.md): Two ways to use Flamingo (coding agent self-builder vs. backing an agent for end users) and 60-second setup.
- [Tutorial: Build an Agent Task Board (Pure Skills, Zero Code)](/docs/build-an-agent-board.md): Complete `vercel/board`-style multi-agent board (channels, threads, replies, labels, dependencies, atomic `ifVersion` claim/lease/renew/complete, live UI) with a copy-pasteable `SKILL.md`.
- [Templates & Clones](/docs/templates.md): Start a database from a template (rules, documents, files and live app copied) via one-click links or `database_manage({ action: "create", template })`; share your own with `database_manage({ action: "update", template })`; list with `org_inspect({ section: "templates" })`; duplicate one of your databases within the org with `database_manage({ action: "clone" })`.
- [Guide: Backing an Agent for End Users](/docs/backing-end-user-agents.md): Per-user nested isolation (`request.auth.uid == userId`), `AgentSession`s (`0..N` humans), human-in-the-loop approvals (field-locking rules + `$identity`), white-label `flamingo:pages` (`hideChrome: true`), and least-privilege runtime agents.
- [Security Model](/docs/security.md): How access works end to end: org-only sign-in and token scopes, Security Rules for direct access (and who bypasses them), stored bindings as trusted server code gated by `allow invoke`, code sandboxes, the identity values only Flamingo sets, write-only `$secret`s and per-file encryption, operator access, and a checklist for database owners.
- [MCP Server & OAuth 2.1](/docs/mcp.md): Connecting interactive & headless agents, progressive scope disclosure, full 66-tool catalog (40 core + 26 `browser_*` preview tools), and skill snippet.
- [Flamingo CLI](/docs/cli.md): Run with `npx @semistrict/flamingo` for local directory site push/pull, realtime `watch` & long-polling, unified `logs`, asset upload/download, record import/export, and offline embedded docs & skills.
- [Permissions, Security Rules & Sessions](/docs/auth-and-permissions.md): Security Rules, org-wide default read rule, global rules, `request.auth.token.flamingo` identity, `resource.flamingo` metadata, rules-are-not-filters queries, common patterns, and `rules_inspect(test)`.
- [Agent-Built Live Apps (`flamingo:pages`)](/docs/hosted-sites.md): Shipping, visually previewing (`pages_preview`), and patching live org-only apps that run sandboxed as their viewer, with `createSiteClient()`, `/npm/` packages, `/fonts/` Google Fonts, and `assets_write(edit)`.
- [Site Extensions (`ext:<id>`)](/docs/extensions.md): Capability-based extensions (`.tar.gz` artifacts, opaque-origin sandboxes, isolated `ext:<id>` Security Rules, `@flamingo/extension-sdk`, `extensions_manage`, and `npx @semistrict/flamingo extensions init/pack/push`).
- [Outside APIs for Pages (`flamingo:apis`)](/docs/page-apis.md): Let pages call GitHub, Slack, Google or any API with `site.fetch()`; write-only `$secret` keys, Flamingo-run OAuth per viewer, `allow invoke` rules, and `apis_manage(request_secret)`.
- [Code & Stored Bindings (`code_execute`)](/docs/code.md): Run JavaScript against a database in one step, through the database's stored bindings (`flamingo:bindings`): live `env.NAME` objects whose methods, and the objects they return, you call directly (pipelined), next to `env.DB` (the database as you, Security Rules enforced, as in a page). Bindings are trusted server code (`this.env.DB` with no Security Rules); `allow invoke` decides who uses them; `code_describe` for TypeScript types.
- [Data, Nested Collections & Queries](/docs/data-model.md): Schemaless nested paths, collection-group & recursive subtree queries, opt-in full-text (`fullTextFields`) & vector similarity (`vectorFields`) search, filter operators, atomic ops, `$ref`, `$dbRef`, `$asset`, and `idempotencyKey`.
- [Files & Atomic Partial Edits](/docs/assets.md): Uploading `$asset` files, automatic signed download URLs, and atomic find/replace text editing.
- [Realtime LiveQuery & Presence](/docs/realtime.md): Exact, collection-group, and recursive subtree (`subscribeTree`) streams, per-subscriber Security Rules enforcement, `SUBSCRIPTION_OVERFLOW` skipped-update protection, `afterSeq` reconnects, and live viewer presence.
- [Logs & Errors](/docs/logs.md): Each database's log of hosted page console output and uncaught errors, failed requests, outside API failures, and code output; read or follow with `logs_read` / `npx @semistrict/flamingo logs [-f]`.
- [TypeScript SDK (`@flamingo/client`)](/docs/client-sdk.md): `createSiteClient`, `createClient`, Standard Schema typing, batches, `editAsset`, and `admin()`.
- [Self-Healing Errors & Quotas](/docs/errors.md): Canonical error envelope, recovery hints, and usage accounting.
- [Privacy Policy](/docs/privacy.md): Data storage, per-file encryption, pairwise Bouncer identity, and superadmin access disclosure.
