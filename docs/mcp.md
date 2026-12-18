# MCP Server Reference (`/mcp`)

Flamingo exposes a remote **Model Context Protocol (MCP)** server over **Streamable HTTP** at `POST/GET/DELETE /mcp`, built with Cloudflare's stateless **`createMcpHandler` (`agents/mcp/server`) + MCP SDK v2 (`@modelcontextprotocol/server`)**.

## Authentication: OAuth 2.1 Only

All `/mcp` clients — both interactive coding agents (Claude Code, Cursor, Codex) and headless runtime agents — authenticate exclusively with **OAuth 2.1** bearer tokens, with **Bouncer (`https://bouncer.semistrict.com`)** acting as the primary OAuth 2.1 Authorization Server (RFC 8414, RFC 9728, RFC 8707, RFC 7591 DCR, CIMD, and static pre-registered clients):

- **Discovery (RFC 9728):** `/.well-known/oauth-protected-resource/mcp` (and `/.well-known/oauth-protected-resource`) points `authorization_servers: ["https://bouncer.semistrict.com"]` and declares authoritative `bouncer: { orgs: true, ... }` metadata verified over HTTPS by Bouncer.
- **Interactive coding agents:** MCP clients dynamically register (RFC 7591 DCR) or use Client ID Metadata Documents (CIMD) against Bouncer, open Bouncer's `/oauth/authorize` with `resource=https://flamingo.semistrict.com/mcp` (showing Bouncer's Organization Picker), and receive a Post-Quantum ML-DSA-65 (`kty: "AKP"`) `at+jwt` access token mapped to the exact same `UserDO` + `OrgDO` as web login.
- **Headless runtime agents:** Register a static confidential client in Bouncer (supporting `client_credentials` with HTTP Basic or form body) or an org-local Agent in Flamingo (`flgo_...`) to obtain an OAuth 2.1 access token scoped to the target org.
- **Scopes:** `org:read`, `org:manage`, `connections:manage`, `db:manage`, `rules:read`, `rules:write`, `data:read`, `data:write`, `assets:write`, `sessions:write`, `billing:read`.
- Tool visibility is filtered dynamically per request via `getMcpAuthContext()` so agents only see tools their OAuth scopes permit.

## Progressive-Disclosure Tool Catalog (65 Tools: 39 Core + 26 `browser_*`)

Flamingo avoids 1:1 REST wrapping. It exposes **66 cohesive, resource-oriented tools** (40 core tools + 26 `browser_*` interactive preview tools) with explicit MCP tool annotations (`readOnlyHint`, `destructiveHint`, `idempotentHint`, `openWorldHint`), keeping hot-path data/preview tools dedicated and separating read-only inspection from write/management mutations. Start with `org_inspect` before calling deeper database or rule tools.

### 1. Organization, Workspace, Inbox & Database Control Plane
| Tool | Annotations | Purpose |
| :--- | :--- | :--- |
| `org_inspect` | `readOnly` | Read organization-level data by `section` (default `'overview'`): `overview` (databases, folders, quotas, agents, IdPs), `workspace` (starred databases, recently opened/edited databases, and unread inbox count), `connections` (signed-in org connection manager URL), `theme` (effective `:root` CSS vars, stylesheets, guidelines), `templates` (org + featured public templates), `audit_log` (immutable org audit log), or `usage` (op accounting & remaining quotas; requires `billing:read`). |
| `org_manage` | `idempotent` | Org admin (`org:manage` + fresh `admin` role check) updates org settings by `action`: `set_theme` (`theme` object or `null` to reset to Flamingo defaults). |
| `inbox_read` | `readOnly` | Read (`mode: 'list'`, default, with `filter`: `'unread'`/`'all'`/`'archived'`, `databaseId`, `kind`, `beforeSeq`, `limit`) or long-poll (`mode: 'watch'`, `afterSeq`, `unreadOnly`, `timeoutMs`) the signed-in user's personal inbox event stream (`org:read`). |
| `inbox_manage` | `readOnly: false` | Send inbox notifications (`notify`), mark events read/unread (`mark_read`), archive/restore events (`archive`), or star/mute databases (`star`, `unstar`, `mute`, `unmute`) for the signed-in user (`org:read`). |
| `database_inspect` | `readOnly` | Read a database's `section`: `summary` (default — name, folder, collections, page routes, APIs, assets, rules version, extensions, template status) or `audit_log` (sharded control-plane audit log). `org:read`. |
| `database_manage` | `destructive: true` | Database & folder lifecycle (`db:manage`) by `action`: `create` (optional `id`, `template`, `folderId`, `extensions`), `clone` (copy rules, docs, assets, extensions; omits secrets/identities/roles), `update` (rename `name`, move single `databaseId` or bulk `databaseIds` via `folderId`, and/or share/unshare `template`), `delete` (`confirmDatabaseId`), `checkpoint` (SQLite PITR bookmark `chk_...`), `rollback` (restore to checkpoint), and `folder_create` / `folder_rename` / `folder_delete`. |

### 2. Rules, Indexes, Roles & Security Verification
| Tool | Annotations | Purpose |
| :--- | :--- | :--- |
| `rules_inspect` | `readOnly` | Read-only rules, audit, and role inspection (`rules:read`) by `action`: `get` (default — active rules source, JSON AST, `indexes`, `indexedFields`, `fullTextFields`, `vectorFields`), `plan` (compile a draft `bundle` without applying, returning positioned diagnostics), `test` (simulate `method` + `path` against active or draft rules with simulated `auth`, `resource`, `requestData`), `audit` (security audit report), or `roles` (list database-scoped roles). |
| `rules_manage` | `destructive: true` | Mutate rules or database roles (`rules:write`) by `action`: `apply` (atomically apply a versioned `bundle`; pass and reuse a stable `idempotencyKey` for safe retries — unkeyed retries bump the rules version) or `set_roles` (grant/replace database-scoped roles for a `principalId`). |

### 3. Data Plane, Logs, Shared Views & Agent Sessions
| Tool | Annotations | Purpose |
| :--- | :--- | :--- |
| `records_query` | `readOnly` | Filter, full-text search, vector similarity search, sort, and cursor-paginate a collection, collection-group, or recursive subtree (`default limit: 25`, `max: 100`, optional `explain: true`). `data:read`. |
| `records_watch` | `readOnly` | Long-poll a collection, collection-group (`collectionGroup: true`), or recursive subtree (`recursive: true`) for up to 30s (`timeoutMs`, `limit` default 50, max 1000) with gapless `afterSeq` resume. `data:read`. |
| `records_mutate` | `destructive: true` | Single or atomic batch (`<= 100`) `create` / `update` / `delete` supporting `$inc`, `$addUnique`, `$remove`, `$asset`, `$ref`, and `ifVersion`. Not idempotent by default: pass and reuse a stable `idempotencyKey` for safe retries. `data:write`. |
| `logs_read` | `readOnly` | Owners read (`mode: 'query'`, default, newest first) or long-poll (`mode: 'watch'`, oldest first, `afterSeq`, up to 30s) the database's log in `DatabaseDO` `_logs` (`page`, `request`, `api`, `code`; kept 7 days / 10,000 entries). `data:read`. |
| `session_start` / `session_status` / `session_ls` / `session_end` | `session_start`: `idempotent`; `status`/`ls`: `readOnly`; `end`: `readOnly: false` | Register/resume, inspect, list, or end the current host thread's agent session (`sessions:write`). |
| `view_open` / `view_ls` / `view_read` / `view_snapshot` / `view_click` / `view_eval` / `view_edit` / `view_point` | `ls`/`read`/`snapshot`: `readOnly`; `click`/`eval`: `destructive, openWorld`; others: `readOnly: false` | Open a single-use shared browser view link and inspect, point, live-preview text edits, or (with `control: true` + owner + `data:write`) click and run JavaScript in that tab (`sessions:write` + `data:read`). |
| `sessions_manage` | `readOnly: false` | Create, inspect, close, or add/remove human participants (`0..N`) on a first-class `AgentSession` (`ses_...`). `sessions:write`. |

### 4. Assets, Hosted Sites, Preview Browser, Outside APIs, Extensions & Docs
| Tool | Annotations | Purpose |
| :--- | :--- | :--- |
| `assets_read` | `readOnly` | Read a line range or search substring matches inside a text `$asset` field on a record (HTML/JS/CSS/JSON/Markdown) without downloading the whole file. `data:read`. |
| `assets_write` | `readOnly: false` | Upload or edit assets (`assets:write`; `edit` also requires `data:write`): `action: 'upload'` (inline `< 1 MiB` via `contentText` or `contentBase64`, or 2-phase upload intent / multipart via `sizeBytes` up to 5 GiB; see [assets.md](assets.md)) or `action: 'edit'` (atomic exact find/replace `{ target, replacement }` on a text `$asset`). |
| `pages_preview` | `readOnly` | Render a saved `flamingo:pages` route or inline HTML in headless Chromium (Cloudflare Browser Rendering) with device presets, viewport/touch/UA overrides, and `colorScheme`, returning a PNG screenshot (MCP `image` block), `contentHeight`, console output, uncaught `pageErrors`, and `failedRequests`. `data:read`. |
| `browser_*` (26 tools) | read tools `readOnly`; interactive actions `readOnly: false`; `resize`/`set_role`/`close` `idempotent` | Stateful Playwright-MCP-style headless preview browser tools (`browser_navigate`, `browser_snapshot`, `browser_click`, `browser_type`, `browser_fill_form`, `browser_take_screenshot`, `browser_console_messages`, `browser_network_requests`, `browser_evaluate`, `browser_set_role`, etc.). `data:read`. |
| `apis_manage` | `destructive: true` | Manage outside APIs in `flamingo:apis` and one-time secret links by `action`: `list` (`data:read`), `install` (`db:manage`), `remove` (`db:manage`), or `request_secret` (`db:manage` — one-time 1-hour link for a person to enter a `$secret`). |
| `connections_catalog` | `readOnly` | Browse provider presets, supported hosts, authorization methods, scope bundles, and setup links. `org:read`. |
| `connections_inspect` / `connections_manage` / `connections_connect` | `inspect`/`connect`: `readOnly`; `manage`: `destructive: true` | Inspect and manage shared organization API connections (`connections:manage`), and mint personal OAuth viewer consent links (`connections_connect`, `data:write`). |
| `apis_fetch` | `openWorld` | Send an HTTP request to an installed outside API as yourself (Flamingo attaches the credential). `data:write`. |
| `extensions_manage` | `idempotent` | Manage site extensions (`ext:<id>`) by `action`: `list` (`org:read` or `data:read`), `install` (`db:manage`; org admin for `scope: 'org'`), or `remove` (`db:manage`). |
| `project_sync` | `readOnly` (`idempotentHint: false`) | Mint a short-lived encrypted SSH2 sync token and return ready-to-run `rsync` and `scp -r` commands to sync a local directory (`project` or `pages` scope) directly against this database over Cloudflare inbound TCP—no CLI install required (`db:manage` + owner for `readwrite`, `data:read` for `readonly`). |
| `docs_get` | `readOnly` | Fetch any Flamingo agent Markdown doc by slug directly over MCP when offline from `/llms.txt`. |

### 5. Code & Stored Bindings (`flamingo:bindings`)
| Tool | Annotations | Purpose |
| :--- | :--- | :--- |
| `code_execute` | `destructive: true, openWorld` | Run one TypeScript/JavaScript module (`export default async function (env)`) for the caller through `CodeRunner` (`@flamingo/core`) in a fresh, uncached isolate whose `env` is `CALLER`, `DB` (the database as you, Security Rules enforced, no `flamingo:` writes — the exact same capability as a hosted page), and the stored bindings `allow invoke` admits, each one live instance per run whose methods (and returned objects) the code calls directly. No outbound network of its own: outside APIs only through bindings. `data:read`. |
| `code_describe` | `readOnly` | List `env` (`CALLER`, `DB`, and bindings with descriptions and methods), or one entry's TypeScript declarations (extracted from a binding's source via oxc) and a binding's source when Security Rules let the caller read its document. `data:read`. |
| `bindings_manage` | `destructive: true, idempotent` | `list` / `get` (`data:read`), `install` / `remove` (`db:manage`) stored bindings; the `DatabaseDO` re-validates it and loads its module in an isolate before saving. |

Bindings are not registered as MCP tools of their own: agents reach them from code, the way capabilities are reached through `env`, keeping the tool list constant whatever the databases hold.

## One Command Catalog, Two Entrypoints

Every tool is a command defined once in `@flamingo/commands` (`packages/commands/src/catalog.ts`): its name, description, Zod input schema, required scopes, per-action authorization, and annotations, run against the runtime's `FlamingoBackend` (the Worker implements it over its Durable Objects in `apps/cloudflare/src/backend.ts`). Two entrypoints expose the same catalog:

- **`/mcp`** (`@flamingo/mcp`): registers each command the caller's scopes permit as an MCP tool.

Every entrypoint (each `/mcp` tool and the console's `/api/console/*` routes) runs a command the same way, through `runCommand`: the caller's scopes, then any other permission the command declares (`authorize`, e.g. the organization `admin` role of `org_manage` or per-action scopes on multi-action commands), then the input schema, then the command. So a caller who may not run a command is told so whatever it sent, and invalid arguments come back as the canonical `INVALID_QUERY` envelope with `details.issues`, never as bare text.
- **`npx @semistrict/flamingo` CLI** (`@flamingo/cli`): an MCP client of `/mcp`. Consolidated MCP commands become subcommands with optional positional `action`/`section` dispatch (`org_inspect` → `npx @semistrict/flamingo org inspect [section]`, `database_manage` → `npx @semistrict/flamingo database manage <action>`, `records_query` → `npx @semistrict/flamingo records query`), while richer native CLI commands (`npx @semistrict/flamingo watch`, `npx @semistrict/flamingo logs`, `npx @semistrict/flamingo docs`, `npx @semistrict/flamingo assets put|edit`, `npx @semistrict/flamingo pages push|pull`, `npx @semistrict/flamingo rules pull|push|fmt`, `npx @semistrict/flamingo sync|pull`) handle local files, WebSockets, and offline embedded docs without duplicating raw MCP twins.

The CLI discovers server commands from the public `GET /v1/commands?schemas=1` catalog and uses `GET /v1/commands/:name` for individual commands it already knows. It sends no credential for discovery. Add ordinary commands and fields in `@flamingo/commands` and deploy the server. Keep names in `group_action` form and use camelCase input properties. Avoid global options and native workflow paths. A new CLI release is only needed for client behavior such as a new local workflow, file access, a new authentication flow, or an updated offline snapshot. The installed CLI always sends calls to the configured `/mcp` endpoint and ignores any endpoint supplied by the catalog.

CLI authentication is OAuth 2.1 like every other `/mcp` client: `npx @semistrict/flamingo login` discovers the authorization server from the protected resource metadata, registers the CLI (RFC 7591), runs authorization code + PKCE through a `127.0.0.1` loopback redirect, and stores tokens (refreshed automatically) in `~/.config/flamingo/credentials.json` (mode `0600`; `$FLAMINGO_CONFIG_DIR` or `$XDG_CONFIG_HOME` override). For unattended AI coding agents with no browser session, `npx @semistrict/flamingo login --temporary` solves a Bouncer Proof-of-Work challenge to provision an instant temporary workspace (default 60 minutes, bounded quotas) and prints a single-use **Claim URL** a human can open to take permanent ownership of the same workspace without losing any work. Headless callers pass an access token with `--token` / `FLAMINGO_TOKEN` (e.g. from the `client_credentials` grant).

`pnpm build:cli` bundles the Node.js entrypoint, dependencies, and embedded guides into `packages/cli/dist/flamingo.tgz`. To release, bump the version in `packages/cli/package.json` and push a matching `cli-vX.Y.Z` tag. For automated releases, configure `semistrict/flamingo` and workflow `release-cli.yml` as the trusted publisher for `@semistrict/flamingo` in the registry. To publish the tested archive manually, run `pnpm publish ./packages/cli/dist/flamingo.tgz --access public`.

## Agent Workflow Pattern (Recommended Loop)

1. Call `org_inspect` (default `section: "overview"`) → discover target `databaseId` and remaining quota.
2. When editing pages, Security Rules, bindings, APIs, or `flamingo.jsonc` with shell access, call `project_sync({ databaseId })` → run `commands.rsyncPull` to download locally → edit with native filesystem/grep/replace tools → run `commands.rsyncPush` to validate, auto-checkpoint, and sync back (no CLI install required).
3. Before modifying rules directly or bulk-writing production data, call `database_manage({ action: "checkpoint", databaseId })` to obtain `chk_...`.
4. `rules_inspect({ action: "get" })` → draft Security Rules ([auth-and-sessions.md](auth-and-sessions.md)) → validate with `rules_inspect({ action: "plan" })` + `rules_inspect({ action: "test" })` → apply with `rules_manage({ action: "apply" })` → verify with `rules_inspect({ action: "audit" })`.
5. Read data with `records_query` using `select` and small `limit` values; write with `records_mutate` using deterministic `idempotencyKey` values so retries never duplicate records.
6. On any error, follow the structured `hint` and [docs/errors.md](errors.md) recovery action rather than retrying blindly.
