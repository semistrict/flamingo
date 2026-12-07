# Flamingo

> Backend-as-a-service centered on agent interactions: connect a stock coding/chat agent with skills (zero custom code) or back an agent product for end users with isolated nested data, Security Rules with sensible org-wide defaults, atomic `ifVersion` leases, file storage with partial edits, LiveQuery WebSockets, AgentSessions, and hosted apps.

## Primary Endpoints
- `POST` `/mcp`: OAuth 2.1 Streamable HTTP MCP server (`org_overview`, `org_theme_get`, `org_theme_set`, `org_encryption_get`, `org_encryption_set`, `org_encryption_remove`, `databases_*`, `database_checkpoint`, `database_rollback`, `records_query`, `records_watch`, `records_mutate`, `rules_*`, `security_audit`, `assets_upload`, `assets_read_text`, `assets_edit`, `pages_preview`, `sessions_manage`, `apis_install`, `apis_list`, `apis_remove`, `apis_fetch`, `secrets_request`, `docs_get`).
- `POST` `/oauth/token`: OAuth 2.1 client credentials token exchange for headless runtime agents.
- `POST` / `WS` `/rpc`: Client RPC endpoint used by `@flamingo/client`.
- `GET` `/sites/:orgId/:databaseId/*`: Live web app served from `flamingo:pages`, sandboxed and acting as its signed-in org-member viewer (strictly restricted to signed-in members of the organization; set `hideChrome: true` for white-label apps). Pages import `createSiteClient()` from `/__flamingo/client.js`, npm packages from `/npm/<pkg>@<version>/+esm`, and Google Fonts from `/fonts/css2?family=<Family>`.
- `ANY` `/v1/orgs/:orgId/dbs/:databaseId/apis/proxy/<host>/<path>`: Call an outside API installed in `flamingo:apis` (Flamingo adds the credential).
- `WS` `/v1/orgs/:orgId/dbs/:databaseId/realtime`: WebSocket LiveQuery (`create`/`update`/`delete`/`enter`/`leave`) and viewer presence.
- `POST` `/v1/orgs/:orgId/dbs/:databaseId/assets/upload`: Single-step `<1 MiB` asset upload.

## Agent Operating Rules
- Call `org_overview` first to discover or create the target database.
- Call `database_checkpoint` before bulk writes or structural migrations.
- Permissions are Flamingo Security Rules (top-level `function` and `match` blocks with database-relative paths). The default is one global rule, `match /{document=**} { allow read: if request.auth != null && request.auth.token.flamingo.org_member == true; }`: every org member reads every document (including `flamingo:pages`), and only owners/developers write (they bypass rules). Extend it by adding only what differs (usually write rules); rules are OR-ed and can only grant, so make a collection more private by narrowing the global rule. Collections may be namespaced (`crm:contacts`); `flamingo:` is reserved. Rules are not filters: constrain queries so every matching document satisfies `allow list`.
- Use `ifVersion` on `records_mutate` `update` for atomic compare-and-swap (e.g. claiming tasks/leases across competing agents).
- Always validate permission changes with `rules_plan`, apply with `rules_apply`, and verify with `security_audit` / `rules_test`.
- Use `assets_read_text` + `assets_edit` for surgical patches to existing HTML/JS/CSS assets instead of re-uploading full files.
- Hosted pages (`flamingo:pages`) automatically receive Flamingo's (or the org's) `:root` CSS variables (`--background`, `--foreground`, `--card`, `--muted`, `--border`, `--primary`, `--destructive`, `--warning`, `--success`, `--info`, `--chart-1..6`, `--radius`, `--font-sans`, `--font-mono`). Use these variables instead of hardcoded colors, and call `org_theme_get` before building a UI to follow any org customization and guidelines.
- After creating or editing `flamingo:pages` (or before saving draft HTML), call `pages_preview` (desktop and `device: "mobile"`, `colorScheme: "dark"` default or `"light"`) to visually inspect the rendered PNG screenshot, `contentHeight`, console logs, and runtime/network errors before sharing the site URL.
- When a page, rule or outside API misbehaves, read the database's log before guessing: `logs_query({ databaseId, minLevel: "warn" })` shows viewers' console errors, failed requests (with error codes and callers) and outside API failures; follow it with `logs_watch` while you reproduce the problem.
- Never ask for or relay secrets you do not already hold: install outside APIs with the secret set to `null` and call `secrets_request` so a person types it.

## Documentation (`/docs` & `/docs/<slug>.md`)
- [Getting Started](/docs/getting-started.md): Two ways to use Flamingo (coding agent self-builder vs. backing an agent for end users) and 60-second MCP setup.
- [Tutorial: Build an Agent Task Board (Pure Skills, Zero Code)](/docs/build-an-agent-board.md): Complete `vercel/board`-style multi-agent board (channels, threads, replies, labels, dependencies, atomic `ifVersion` claim/lease/renew/complete, live UI) with a copy-pasteable `SKILL.md`.
- [Templates & Clones](/docs/templates.md): Start a database from a template (rules, documents, files and live app copied) via one-click links or `database_create({ template })`; share your own with `database_template_set`; list with `templates_list`; duplicate one of your databases within the org with `database_clone`.
- [Guide: Backing an Agent for End Users](/docs/backing-end-user-agents.md): Per-user nested isolation (`request.auth.uid == userId`), `AgentSession`s (`0..N` humans), human-in-the-loop approvals (field-locking rules + `$identity`), white-label `flamingo:pages` (`hideChrome: true`), and least-privilege runtime agents.
- [MCP Server & OAuth 2.1](/docs/mcp.md): Connecting interactive & headless agents, progressive scope disclosure, full tool catalog, and skill snippet.
- [Flamingo CLI (`flamingo`)](/docs/cli.md): Standalone binary with local directory site push/pull, realtime `watch` & long-polling, asset upload/download, record import/export, and offline embedded docs & skills.
- [Permissions, Security Rules & Sessions](/docs/auth-and-permissions.md): Security Rules, org-wide default read rule, global rules, `request.auth.token.flamingo` identity, `resource.flamingo` metadata, rules-are-not-filters queries, common patterns, and `rules_test`.
- [Agent-Built Live Apps (`flamingo:pages`)](/docs/hosted-sites.md): Shipping, visually previewing (`pages_preview`), and patching live org-only apps that run sandboxed as their viewer, with `createSiteClient()`, `/npm/` packages, `/fonts/` Google Fonts, and `assets_edit`.
- [Site Extensions (`ext:<id>`)](/docs/extensions.md): Capability-based Cap'n Web extensions (`.tar.gz` artifacts, opaque-origin sandboxes, isolated `ext:<id>` Security Rules, `@flamingo/extension-sdk`, `extensions_install`, and `flamingo extensions init/pack/push`).
- [Outside APIs for Pages (`flamingo:apis`)](/docs/page-apis.md): Let pages call GitHub, Slack, Google or any API with `site.fetch()`; write-only `$secret` keys, Flamingo-run OAuth per viewer, `allow invoke` rules, and `secrets_request`.
- [Data, Nested Collections & Queries](/docs/data-model.md): Schemaless nested paths, collection-group & recursive subtree queries, opt-in full-text (`fullTextFields`) & vector similarity (`vectorFields`) search, filter operators, atomic ops, `$ref`, `$dbRef`, `$asset`, and `idempotencyKey`.
- [Files & Atomic Partial Edits](/docs/assets.md): Uploading `$asset` files, automatic signed download URLs, and atomic find/replace text editing.
- [Realtime LiveQuery & Presence](/docs/realtime.md): Exact, collection-group, and recursive subtree (`subscribeTree`) streams, per-subscriber Security Rules enforcement, `SUBSCRIPTION_OVERFLOW` skipped-update protection, `afterSeq` reconnects, and live viewer presence.
- [Logs & Errors](/docs/logs.md): Each database's log of hosted page console output and uncaught errors, failed requests, and outside API failures; read with `logs_query`, follow with `logs_watch` / `flamingo logs tail`.
- [Encryption](/docs/encryption.md): Every database is encrypted with its own data key (documents, index, logs, files; full-text search only for fields allowlisted with `"unencrypted": true`); by default Flamingo holds the key that wraps it, or use your own AWS KMS key (`org_encryption_get` / `org_encryption_set` / `org_encryption_remove`), IAM trust and key policies, 5-minute revocation, rotation, and how databases created before re-encrypt themselves.
- [TypeScript SDK (`@flamingo/client`)](/docs/client-sdk.md): `createSiteClient`, `createClient`, Standard Schema typing, batches, `editAsset`, and `admin()`.
- [Self-Healing Errors & Quotas](/docs/errors.md): Canonical error envelope, recovery hints, and usage accounting.
