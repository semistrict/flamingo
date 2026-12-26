# MCP Server Reference (`/mcp`)

Flamingo exposes a remote **Model Context Protocol (MCP)** server over **Streamable HTTP** at `POST/GET/DELETE /mcp`, built with Cloudflare's stateless **`createMcpHandler` (`agents/mcp/server`) + MCP SDK v2 (`@modelcontextprotocol/server`)**.

## Authentication: OAuth 2.1 Only

All `/mcp` clients — both interactive coding agents (Claude Code, Cursor, Codex) and headless runtime agents — authenticate exclusively with **OAuth 2.1** bearer tokens, with **Bouncer (`https://bouncer.semistrict.com`)** acting as the primary OAuth 2.1 Authorization Server (RFC 8414, RFC 9728, RFC 8707, RFC 7591 DCR, CIMD, and static pre-registered clients):

- **Discovery (RFC 9728):** `/.well-known/oauth-protected-resource/mcp` (and `/.well-known/oauth-protected-resource`) points `authorization_servers: ["https://bouncer.semistrict.com"]` and declares authoritative `bouncer: { orgs: true, ... }` metadata verified over HTTPS by Bouncer.
- **Interactive coding agents:** MCP clients dynamically register (RFC 7591 DCR) or use Client ID Metadata Documents (CIMD) against Bouncer, open Bouncer's `/oauth/authorize` with `resource=https://flamingo.semistrict.com/mcp` (showing Bouncer's Organization Picker), and receive a Post-Quantum ML-DSA-65 (`kty: "AKP"`) `at+jwt` access token mapped to the exact same `UserDO` + `OrgDO` as web login.
- **Headless runtime agents:** Register a static confidential client in Bouncer (supporting `client_credentials` with HTTP Basic or form body) or an org-local Agent in Flamingo (`flgo_...`) to obtain an OAuth 2.1 access token scoped to the target org.
- **Agents inside an app that vouches for its users:** Exchange the app's assertion about the user for a 15-minute access token (RFC 7523 JWT bearer grant at `/oauth/token`). See [Trusted Issuers](auth-and-sessions.md#trusted-issuers).
- **Scopes:** `org:read`, `org:manage`, `connections:manage`, `site:manage`, `rules:read`, `rules:write`, `data:read`, `data:write`, `assets:write`, `sessions:write`, `billing:read`.
- Tool visibility is filtered dynamically per request via `getMcpAuthContext()` so agents only see tools their OAuth scopes permit.

## Progressive-Disclosure Tool Catalog (40 Tools)

Flamingo avoids 1:1 REST wrapping. It exposes **40 cohesive, resource-oriented tools** with explicit MCP tool annotations (`readOnlyHint`, `destructiveHint`, `idempotentHint`, `openWorldHint`), keeping hot-path data/preview tools dedicated and separating read-only inspection from write/management mutations. Site code and configuration (`site/`, `flamingo.rules`, `flamingo.jsonc`, `apis/*.jsonc`, `bindings/*.ts`) are deployed via Git. Start with `org_inspect` before calling deeper site or rule tools.

Wherever a tool takes a `siteId`, the site's URL slug or its exact name (ignoring case) works too, among the sites the caller can see (`packages/commands/src/site-reference.ts`). If several sites match, the call fails with `INVALID_QUERY` and lists them in `details.sites`. Deleting a site still takes its real ID, in `confirmSiteId`.

### 1. Organization, Workspace, Inbox & Site Control Plane
| Tool | Annotations | Purpose |
| :--- | :--- | :--- |
| `org_inspect` | `readOnly` | Read organization-level data by `section` (default `'overview'`): `overview` (sites, folders, quotas, agents, IdPs), `teams` (org teams & members), `members` (who is in the org, from its identity provider or, without one, from who has signed in), `workspace` (starred sites, recently opened/edited sites, and unread inbox count), `connections` (signed-in org connection manager URL), `theme` (effective `:root` CSS vars, guidelines), `audit_log` (immutable org audit log), or `usage` (op accounting & remaining quotas; requires `billing:read`). |
| `org_manage` | `idempotent` | Org admin (`org:manage` + fresh `admin` role check) updates org settings by `action`: `set_theme` (`theme` object or `null` to reset to Flamingo defaults). |
| `teams_manage` | `destructive: true` | Org admin (`org:manage`) manages organization teams (`create`, `update`, `delete`, `add_member`, `remove_member`, `set_member_role`). |
| `inbox_read` | `readOnly` | Read (`mode: 'list'`, default, with `filter`: `'unread'`/`'all'`/`'archived'`, `siteId`, `kind`, `beforeSeq`, `limit`) or long-poll (`mode: 'watch'`, `afterSeq`, `unreadOnly`, `timeoutMs`) the signed-in user's personal inbox event stream (`org:read`). |
| `inbox_manage` | `readOnly: false` | Send inbox notifications (`notify`), mark events read/unread (`mark_read`), archive/restore events (`archive`), or star/mute sites (`star`, `unstar`, `mute`, `unmute`) for the signed-in user (`org:read`). |
| `site_inspect` | `readOnly` | Read a site's `section`: `summary` (default — name, folder, collections, deployed routes, APIs, assets, rules version), `git` (hosted Git Smart HTTP URL, HEAD, refs, object count, last deployed commit SHA), `builds` ([stored builds](architecture.md#site-builds) and which one is live), or `audit_log` (sharded control-plane audit log). `org:read`. |
| `site_manage` | `destructive: true` | Site & folder lifecycle (`site:manage`) by `action`: `create` (`name`, optional `id`, `folderId`), `update` (rename `name`, update URL `slug`, and/or move single `siteId` or bulk `siteIds` via `folderId`), `delete` (`confirmSiteId`), `checkpoint` (SQLite PITR bookmark `chk_...`), `rollback` (restore to checkpoint), `publish_build` (go back or forward to a stored build), `set_preview` (a PNG screenshot, `contentBase64`, to show as the site's preview image in the Console), and `folder_create` / `folder_rename` / `folder_delete`. |

### 2. Rules, Roles & Security Verification
| Tool | Annotations | Purpose |
| :--- | :--- | :--- |
| `rules_inspect` | `readOnly` | Read-only rules and audit inspection (`rules:read`) by `action`: `get` (default — active `flamingo.rules` source, JSON AST, `indexes`, `indexedFields`, `fullTextFields`, `vectorFields`, `defaults`), `test` (simulate `method` + `path` against active or draft `rules` with simulated `auth`, `resource`, `requestData`), or `audit` (security audit report). Rules and index specs are deployed via Git (`flamingo.rules` + `flamingo.jsonc`). |
| `roles_manage` | `destructive: true, idempotent` | Inspect (`action: 'list'`, `rules:read`) or mutate (`action: 'set'`, `rules:write`) site-scoped roles (`request.auth.token.flamingo.roles`) for a `principalId` (`usr_...`, `agt_...`, `tm_...`, or `team:<slug>`). |

### 3. Data Plane, Logs, Shared Views & Agent Sessions
| Tool | Annotations | Purpose |
| :--- | :--- | :--- |
| `records_get` | `readOnly` | Fetch a single record by exact document path (evaluates `allow get`, expands `$asset` download URLs). `data:read`. |
| `records_query` | `readOnly` | Filter, full-text search, vector similarity search, sort, and cursor-paginate a collection, collection-group, or recursive subtree (`default limit: 25`, `max: 100`, optional `explain: true`). `data:read`. |
| `records_watch` | `readOnly` | Long-poll a collection, collection-group (`collectionGroup: true`), or recursive subtree (`recursive: true`) for up to 30s (`timeoutMs`, `limit` default 50, max 1000) with gapless `afterSeq` resume. `data:read`. |
| `records_mutate` | `destructive: true` | Single or atomic batch (`<= 100`) `create` / `update` / `delete` supporting `$inc`, `$addUnique`, `$remove`, `$asset`, `$ref`, and `ifVersion`. Not idempotent by default: pass and reuse a stable `idempotencyKey` for safe retries. `data:write`. |
| `logs_read` | `readOnly` | Site owners read (`mode: 'query'`, default, newest first) or long-poll (`mode: 'watch'`, oldest first, `afterSeq`, up to 30s) the site's log in `DatabaseDO` `_logs` (`page`, `request`, `api`, `code`; kept 7 days / 10,000 entries). `data:read`. |
| `session_start` / `session_status` / `session_ls` / `session_end` | `session_start`: `idempotent`; `status`/`ls`: `readOnly`; `end`: `readOnly: false` | Register/resume, inspect, list, or end the current host thread's agent session (`sessions:write`). |
| `view_open` / `view_ls` / `view_read` / `view_snapshot` / `view_click` / `view_eval` / `view_edit` / `view_point` | `ls`/`read`/`snapshot`: `readOnly`; `click`/`eval`: `destructive, openWorld`; others: `readOnly: false` | Open a single-use shared browser view link and inspect, point, live-preview text edits, or (with `control: true` + owner + `data:write`) click and run JavaScript in that tab (`sessions:write` + `data:read`). |

### 4. Assets, Comments, Site Preview, Outside APIs & Docs
| Tool | Annotations | Purpose |
| :--- | :--- | :--- |
| `assets_read` | `readOnly` | Read a line range or search substring matches inside a text `$asset` field on a record (HTML/JS/CSS/JSON/Markdown) without downloading the whole file. `data:read`. |
| `assets_write` | `readOnly: false` | Upload or edit assets (`assets:write`; `edit` also requires `data:write`): `action: 'upload'` (inline `< 1 MiB` via `contentText` or `contentBase64`, or 2-phase upload intent / multipart via `sizeBytes` up to 5 GiB; see [assets.md](assets.md)) or `action: 'edit'` (atomic exact find/replace `{ target, replacement }` on a text `$asset`). |
| `comments_manage` | `readOnly: false` | Manage built-in hosted-page comments (`flamingo:comments`): `list`/`get` (`data:read`; `list` without `siteId` covers every site the caller can open, and `mine` keeps the caller's own threads and replies), `create`/`reply`/`resolve`/`reopen`/`delete` (`data:write`, named agents). |
| `site_preview` | `readOnly` | Render a Git-deployed site route or inline draft HTML in headless Chromium (Cloudflare Browser Rendering) with device presets, viewport/touch/UA overrides, and `colorScheme`, returning a PNG screenshot (MCP `image` block), `contentHeight`, console output, uncaught `pageErrors`, and `failedRequests`. `data:read`. |
| `apis_manage` | `readOnly: false` | Inspect Git-deployed outside APIs (`apis/*.jsonc`) and mint one-time secret entry links by `action`: `list` (`data:read`) or `request_secret` (`site:manage` — one-time 1-hour link for a site owner to enter a `$secret` into SQLite `_secrets`). |
| `connections_catalog` | `readOnly` | Browse provider presets, supported hosts, authorization methods, and setup links. `org:read`. |
| `connections_inspect` / `connections_manage` / `connections_connect` | `inspect`/`connect`: `readOnly`; `manage`: `destructive: true` | Inspect and manage shared organization API connections (`connections:manage`), and mint personal OAuth viewer consent links (`connections_connect`, `data:write`). |
| `apis_fetch` | `openWorld` | Send an HTTP request to a Git-deployed outside API as yourself (Flamingo attaches the credential). `data:write`. |
| `docs_get` | `readOnly` | Fetch any Flamingo agent Markdown doc by slug directly over MCP when offline from `/llms.txt`. |

### 5. Code & Stored Bindings (`bindings/*.ts`)
| Tool | Annotations | Purpose |
| :--- | :--- | :--- |
| `code_execute` | `destructive: true, openWorld` | Run one TypeScript/JavaScript module (`export default async function (env)`) for the caller through `CodeRunner` (`@flamingo/core`) in a fresh, uncached isolate whose `env` is `CALLER`, `DB` (the site's database as you, Security Rules enforced, no `flamingo:` writes — the exact same capability as a hosted page), and the Git-deployed stored bindings `allow invoke` admits, each one live instance per run whose methods (and returned objects) the code calls directly. No outbound network of its own: outside APIs only through bindings. `data:read`. |
| `code_describe` | `readOnly` | List `env` (`CALLER`, `DB`, and bindings with descriptions and methods), or one entry's TypeScript declarations (extracted from a binding's source via oxc) and a binding's source when Security Rules let the caller read it. `data:read`. |
| `bindings_manage` | `readOnly` | Read-only inspection of Git-deployed stored bindings (`bindings/*.ts`): `list` / `get` (`data:read`). |

Bindings are not registered as MCP tools of their own: agents reach them from code, the way capabilities are reached through `env`, keeping the tool list constant whatever the sites hold.

## One Command Catalog, Two Entrypoints

Every tool is a command defined once in `@flamingo/commands` (`packages/commands/src/catalog/`): its name, description, Zod input schema, required scopes, per-action authorization, and annotations, run against the runtime's `FlamingoBackend` (the Worker implements it over its Durable Objects in `apps/cloudflare/src/backend.ts`). Two entrypoints expose the same catalog:

- **`/mcp`** (`@flamingo/mcp`): registers each command the caller's scopes permit as an MCP tool.

Every entrypoint (each `/mcp` tool, `/v1/commands/*`, and the console's `/api/console/*` routes) runs a command the same way, through `runCommand`: what the server must have (`needs`: `code` for `code_execute`, `code_describe` and `bindings_manage`, `browser` for `site_preview`; a server without it, such as the local emulator, does not list the command), then the caller's scopes, then any other permission the command declares (`authorize`, e.g. the organization `admin` role of `org_manage` or per-action scopes on multi-action commands), then the input schema, then the command. So a caller who may not run a command is told so whatever it sent, and invalid arguments come back as the canonical `INVALID_QUERY` envelope with `details.issues`, never as bare text.
- **`npx @semistrict/flamingo` CLI** (`@flamingo/cli`): an MCP client of `/mcp` plus local Git and SQLite emulator workflows. Action-dispatched MCP tools expand into flat subcommands (`site_manage` → `npx @semistrict/flamingo site create|rename|set-slug|checkpoint|rollback|delete|...`), section-dispatched inspect tools accept an optional positional section (`org_inspect` → `npx @semistrict/flamingo org inspect [section]`, `site_inspect` → `npx @semistrict/flamingo site inspect [summary|git|audit-log]`), single-operation tools map directly (`records_query` → `npx @semistrict/flamingo records query`), while native CLI commands (`init`, `clone`, `dev`, `deploy`, `seed`, `watch`, `logs`, `docs`, `skill`, `assets put|download|edit`, `rules fmt|status|test|audit`, `roles list|set|revoke`, `open`, `doctor`) handle Git, local emulation, files, WebSockets, and offline embedded docs.

The CLI discovers server commands from the public `GET /v1/commands?schemas=1` catalog and uses `GET /v1/commands/:name` for individual commands it already knows. It sends no credential for discovery. Add ordinary commands and fields in `@flamingo/commands` and deploy the server. Keep names in `group_action` form and use camelCase input properties. Avoid global options and native workflow paths. A new CLI release is only needed for client behavior such as a new local workflow, file access, a new authentication flow, or an updated offline snapshot. The installed CLI always sends calls to the configured `/mcp` endpoint and ignores any endpoint supplied by the catalog.

CLI authentication is OAuth 2.1 like every other `/mcp` client: `npx @semistrict/flamingo login` discovers the authorization server from the protected resource metadata, registers the CLI (RFC 7591), runs authorization code + PKCE through a `127.0.0.1` loopback redirect, and stores tokens (refreshed automatically) in `~/.config/flamingo/credentials.json` (mode `0600`; `$FLAMINGO_CONFIG_DIR` or `$XDG_CONFIG_HOME` override). When the browser is on another machine, `login --device` uses [device login](auth-and-sessions.md) instead, whose codes and tokens Flamingo issues itself. For unattended AI coding agents with no browser session, `npx @semistrict/flamingo login --temporary` provisions an instant temporary workspace (default 60 minutes, bounded quotas) and prints a single-use **Claim URL** a human can open to take permanent ownership of the same workspace without losing any work. Headless callers pass an access token with `--token` / `FLAMINGO_TOKEN` (e.g. from the `client_credentials` grant).

`pnpm build:cli` bundles the Node.js entrypoint, dependencies, and embedded guides into `packages/cli/dist/flamingo.tgz`.

A release publishes three npm packages at the same version: `@semistrict/flamingo-react` (`packages/react/dist-package`), `@semistrict/flamingo-client` (`packages/client/dist-package`), then `@semistrict/flamingo`, whose `eject` writes the first into projects.

To release, set the new version in `packages/cli/package.json`, `packages/react/package.json` and `packages/client/package.json` (a CLI test compares them) and push to `main`.
The Deploy workflow tests and deploys that commit, then publishes from it the packages whose version is not on npm (`publish-packages.yml`).
The server goes first because a new CLI may write settings into `flamingo.jsonc` that an older server refuses.
If publishing fails halfway, run the failed job again: it goes on with the same commit.

npm checks which workflow calls, so the trusted publisher of all three packages is `deploy.yml` in `semistrict/flamingo`.
To publish by hand, run `pnpm publish <path> --access public` for `./packages/react/dist-package`, `./packages/client/dist-package` and then for `./packages/cli/dist/flamingo.tgz`.

## Agent Workflow Pattern (Recommended Loop)

1. Call `org_inspect` (default `section: "overview"`) → discover target `siteId` and remaining quota.
2. Author all site code, `flamingo.rules`, `flamingo.jsonc` (indexes/schedules), `apis/*.jsonc`, and `bindings/*.ts` in Git: run `npx @semistrict/flamingo init` or `npx @semistrict/flamingo clone <site> ./dir` → look at the page locally with `npx @semistrict/flamingo dev` or `npx @semistrict/flamingo dev preview` → commit and push via `npx @semistrict/flamingo deploy` (or `git push`). After a deploy that changes how the site looks, submit a screenshot with `npx @semistrict/flamingo site set-preview`.
3. Before bulk-writing production records or running data migrations, call `site_manage({ action: "checkpoint", siteId })` to obtain `chk_...`.
4. Test draft Security Rules ([auth-and-sessions.md](auth-and-sessions.md)) with `rules_inspect({ action: "test", ... })`, deploy via Git, and verify with `rules_inspect({ action: "audit", siteId })`.
5. Read data with `records_query` using `select` and small `limit` values; write with `records_mutate` using deterministic `idempotencyKey` values so retries never duplicate records.
6. On any error, follow the structured `hint` and [docs/errors.md](errors.md) recovery action rather than retrying blindly.
