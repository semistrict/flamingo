# MCP Server Reference (`/mcp`)

Flamingo exposes a remote **Model Context Protocol (MCP)** server over **Streamable HTTP** at `POST/GET/DELETE /mcp`, built with Cloudflare's stateless **`createMcpHandler` (`agents/mcp/server`) + MCP SDK v2 (`@modelcontextprotocol/server`)**.

## Authentication: OAuth 2.1 Only

All `/mcp` clients — both interactive coding agents (Claude Code, Cursor, Codex) and headless runtime agents — authenticate exclusively with **OAuth 2.1** bearer tokens, with **Bouncer (`https://bouncer.semistrict.com`)** acting as the primary OAuth 2.1 Authorization Server (RFC 8414, RFC 9728, RFC 8707, RFC 7591 DCR, CIMD, and static pre-registered clients):

- **Discovery (RFC 9728):** `/.well-known/oauth-protected-resource/mcp` (and `/.well-known/oauth-protected-resource`) points `authorization_servers: ["https://bouncer.semistrict.com"]` and declares authoritative `bouncer: { orgs: true, ... }` metadata verified over HTTPS by Bouncer.
- **Interactive coding agents:** MCP clients dynamically register (RFC 7591 DCR) or use Client ID Metadata Documents (CIMD) against Bouncer, open Bouncer's `/oauth/authorize` with `resource=https://flamingo.semistrict.com/mcp` (showing Bouncer's Organization Picker), and receive a Post-Quantum ML-DSA-65 (`kty: "AKP"`) `at+jwt` access token mapped to the exact same `UserDO` + `OrgDO` as web login.
- **Headless runtime agents:** Register a static confidential client in Bouncer (supporting `client_credentials` with HTTP Basic or form body) or an org-local Agent in Flamingo (`flgo_...`) to obtain an OAuth 2.1 access token scoped to the target org.
- **Scopes:** `org:read`, `db:manage`, `rules:read`, `rules:write`, `data:read`, `data:write`, `assets:write`, `sessions:write`, `billing:read`.
- Tool visibility is filtered dynamically per request via `getMcpAuthContext()` so agents only see tools their OAuth scopes permit.

## Progressive-Disclosure Tool Catalog

Flamingo avoids 1:1 REST wrapping. It exposes **cohesive, task-oriented tools** with explicit MCP tool annotations (`readOnlyHint`, `destructiveHint`, `idempotentHint`). Start with `org_overview` before calling deeper database or rule tools.

### 1. Org & Database Control Plane
| Tool | Annotations | Purpose |
| :--- | :--- | :--- |
| `org_overview` | `readOnly` | Compact summary of accessible databases, active quotas, registered agents, and configured IdPs. Call first. |
| `org_encryption_get` | `readOnly` | The org's key provider (`platform` or `aws-kms` with `keyRef`/`roleArn`/`region`/`audience`), `status` (`rewrapping` while `OrgDO._key_rewraps` is non-empty, with `rewrap.pending`; then `encrypting` while databases created before every database was encrypted re-encrypt what they stored in plaintext, with `dataEncryption.pending` from `OrgDO._data_encryption`), `lastVerifiedAt`/`lastError`, and `trust` (`issuer` = workload identity issuer, `subject` = `org:<orgId>`, `audience`) for the customer's role trust policy. `org:read`. |
| `org_encryption_set` | `idempotent, openWorld` | Org admin (`org:manage` + fresh `admin` role check) points the org at its own KMS key; `OrgKeyService` proves it with a wrap + unwrap round trip through STS/KMS before persisting, enqueues every database for rewrap, and writes `org.encryption.set` to the org audit log. See [architecture.md](architecture.md#key-hierarchy). |
| `org_encryption_remove` | `idempotent` | Org admin goes back to the `platform` provider (rewrap fan-out, `org.encryption.remove` audit entry). |
| `database_create` | `destructive: false` | Provision a new isolated `DatabaseDO` (`db_...`) inside the org. Pass your own `id` for safe retries: an existing `id` returns that database unchanged. With `template` (featured slug or `orgId/databaseId`; `name` then defaults to its title) it copies that template's rules bundle, documents and R2 assets into the new database. |
| `database_clone` | `destructive: false` | Copy a database the caller owns/develops into a new `DatabaseDO` in the same org, owned by the caller: rules bundle, documents, R2 assets and installed extensions (copied page by page, no size cap). `$dbRef`s to the source point at the clone; ones to other databases are kept. Secrets, `$identity` values (cleared and counted), roles, sessions, checkpoints and the audit log are not copied; the source records `database.clone`. Pass your own `id` for safe retries. |
| `templates_list` | `readOnly` | Templates the caller can instantiate: its org's templates (`OrgDO._templates`) plus the deployment's `FEATURED_TEMPLATES` that are public. |
| `database_template_set` | `idempotent` | Owner/developer marks a database as an org template (`template: null` unshares); editing a public template keeps it public. Public visibility is superadmin-only (`PUT /v1/superadmin/orgs/:orgId/databases/:databaseId/template`). |
| `database_delete` | `destructive: true` | Permanently delete a `DatabaseDO` and schedule its R2 asset purge (requires explicit `confirmDatabaseId`). |
| `database_checkpoint` | `readOnly: false` | Capture a named SQLite PITR bookmark (`chk_...`) before risky rule updates or bulk writes. |
| `database_rollback` | `destructive: true` | Restore a `DatabaseDO` to a previously captured PITR checkpoint bookmark (`chk_...`). |

### 2. Rules, Indexes & Security Verification
| Tool | Annotations | Purpose |
| :--- | :--- | :--- |
| `rules_get` | `readOnly` | Fetch the active Security Rules as `{ version, rules: <source>, ast: <JSON AST>, indexes, indexedFields, fullTextFields, vectorFields, fullTextEncryption? }` (`fullTextEncryption`, when there are full-text entries: `{ unencrypted, notice }`, plus `marked` / `removed` for what Flamingo changed in them when the database started encrypting, until rules are next applied). |
| `rules_plan` | `readOnly` | Compile a proposed bundle `{ rules: <source or JSON AST>, indexes, indexedFields, fullTextFields, vectorFields }` without applying; returns `{ valid, diagnostics: [{ message, line, column }], indexCount, indexedFieldCount, fullTextEncryption? }` (`fullTextEncryption`: the `fullTextFields` entries stored unencrypted for search; an entry without `unencrypted: true` is a diagnostic). Invalid `indexedFields` paths (empty or `$`-prefixed segments, system fields, vector fields) are diagnostics. |
| `rules_apply` | `destructive: true, idempotent` | Atomically apply a versioned bundle `{ rules, indexes, indexedFields, fullTextFields, vectorFields }` (supports `idempotencyKey`). Nothing is equality-indexed unless listed in `indexedFields`; changed field settings re-index existing documents. A JSON AST is stored as canonical source. Invalid rules fail with `INVALID_RULES`. Returns `{ version, fullTextEncryption? }`. |
| `rules_test` | `readOnly` | Owners/developers simulate `{ method, path, rules?, auth?, resource?, requestData? }` against the active (or a draft) ruleset (`auth` omitted = the caller, always an org member); returns `{ allowed, bypass, evaluations, diagnostics }`. |
| `security_audit` | `readOnly` | Run a security audit of the rules (compile errors, open writes, writes gated only on `request.auth != null`, empty rulesets) and return `{ state, checks: [{ id, state, line, warning, solution }] }`. |

### 3. Data Plane & Agent Sessions
| Tool | Annotations | Purpose |
| :--- | :--- | :--- |
| `records_query` | `readOnly` | Filter, sort, and cursor-paginate a collection or collection-group (`default limit: 25`, `max: 100`, optional `explain: true`). |
| `records_mutate` | `destructive: true, idempotent` | Single or atomic batch (`<= 100`) `create` / `update` / `delete` supporting `$inc`, `$addUnique`, `$remove`, `$asset`, `$ref`, `ifVersion`, and `idempotencyKey`. |
| `sessions_manage` | `destructive: false, idempotent` | Create, inspect, close, or add/remove human participants (`0..N`) on a first-class `AgentSession` (`ses_...`). |
| `logs_query` / `logs_watch` | `readOnly` | Owners/developers read or long-poll (`afterSeq`, up to 30s) the database's log in `DatabaseDO` `_logs`: hosted page console output and uncaught errors (captured by the sandbox bootstrap, sent by the shell via `site().reportLogs`, rate-limited per viewer), failed RPC calls (recorded once per call by the `preserveFlamingoErrors` hook, as `request` or `api`), and upstream outside API failures. Kept 7 days / 10,000 entries. |

### 4. Assets, Accounting & SDK Generation
| Tool | Annotations | Purpose |
| :--- | :--- | :--- |
| `assets_upload` | `readOnly: false` | For files `< 1 MiB` (base64/utf8 text), uploads in one step (the database stores it under its key) and returns `{ assetId }`; for larger files (up to 5 GiB), mints a 2-phase upload intent: one Worker-signed upload URL, or, for a file larger than 32 MiB, a `multipart` description (a signed URL per part, and complete/abort URLs; see [assets](assets.md#mode-c-multipart-upload-through-the-worker-files-larger-than-one-part)) (never stuff multi-MB binaries into JSON-RPC). |
| `pages_preview` | `readOnly` | Render a saved `flamingo:pages` route or inline HTML in headless Chromium (Cloudflare Browser Rendering) with simulated `device` presets (`desktop`, `mobile`, `mobile-landscape`, `tablet`, `tablet-landscape`), custom viewport/DPR/touch/UA overrides, and `colorScheme` (`dark` default, or `light`), returning a PNG screenshot (MCP `image` block), `contentHeight`, console output, uncaught `pageErrors`, and `failedRequests`. |
| `apis_install` / `apis_remove` | `destructive` (remove) | Install, replace, or uninstall an outside API in `flamingo:apis` (`db:manage`). |
| `apis_list` / `apis_fetch` | `readOnly` (list), `openWorld` (fetch) | List installed APIs with OAuth connection status; call one as yourself. |
| `secrets_request` | `readOnly: false` | One-time `/secrets/...` link (1 hour) for a person to type a `$secret` into a document field (`db:manage`). |
| `usage_report` | `readOnly` | Operation accounting breakdown by metric (`op.read`, `op.write`, `rt.event`, `asset.*`, `mcp.tool_call`), database, agent, and remaining quota. |
| `docs_get` | `readOnly` | Fetch any Flamingo agent Markdown doc by slug (`data-model`, `auth-and-sessions`, `assets`, `realtime`, `errors`) directly over MCP when offline from `/llms.txt`. |

## One Command Catalog, Two Entrypoints

Every tool is a command defined once in `@flamingo/commands` (`packages/commands/src/catalog.ts`): its name, description, Zod input schema, required scopes, and annotations, run against the runtime's `FlamingoBackend` (the Worker implements it over its Durable Objects in `apps/cloudflare/src/backend.ts`). Two entrypoints expose the same catalog:

- **`/mcp`** (`@flamingo/mcp`): registers each command the caller's scopes permit as an MCP tool.

Every entrypoint (each `/mcp` tool and the console's `/api/console/*` routes) runs a command the same way, through `runCommand`: the caller's scopes, then any other permission the command declares (`authorize`, e.g. the organization `admin` role of `org_encryption_set`), then the input schema, then the command. So a caller who may not run a command is told so whatever it sent, and invalid arguments come back as the canonical `INVALID_QUERY` envelope with `details.issues`, never as bare text.
- **`flamingo` CLI** (`@flamingo/cli`): an MCP client of `/mcp`. Each command is a subcommand (`records_query` → `flamingo records query`) whose options come from its input schema (`--collection tasks --limit 5`, JSON for objects and arrays, `--input <json|@file|->` for the whole input, `--db` / `FLAMINGO_DATABASE_ID` as the default `databaseId`). It validates input locally against the same schema, then calls the tool, so CLI and agents share one implementation, one auth path, and one accounting path (`mcp.tool_call`). Its local-file workflows (`pages push`, `rules pull`, `rules push`) are compositions of the same commands.

CLI authentication is OAuth 2.1 like every other `/mcp` client: `flamingo login` discovers the authorization server from the protected resource metadata, registers the CLI (RFC 7591), runs authorization code + PKCE through a `127.0.0.1` loopback redirect, and stores tokens (refreshed automatically) in `~/.config/flamingo/credentials.json` (mode `0600`; `$FLAMINGO_CONFIG_DIR` or `$XDG_CONFIG_HOME` override). Headless callers pass an access token with `--token` / `FLAMINGO_TOKEN` (e.g. from the `client_credentials` grant).

`pnpm --filter @flamingo/cli build:bin` compiles the CLI with Bun into one self-contained executable (`dist/flamingo`; `-- --all` for every release target). pnpm remains the package manager; Bun is only the compiler.

## Agent Workflow Pattern (Recommended Loop)

1. Call `org_overview` → discover target `databaseId` and remaining quota.
2. Before modifying rules or bulk-writing production data, call `database_checkpoint` to obtain `chk_...`.
3. `rules_get` → draft Security Rules ([auth-and-sessions.md](auth-and-sessions.md)) → validate with `rules_plan` + `rules_test` → apply with `rules_apply` → verify with `security_audit`.
4. Read data with `records_query` using `select` and small `limit` values; write with `records_mutate` using deterministic `idempotencyKey` values so retries never duplicate records.
5. On any error, follow the structured `hint` and [docs/errors.md](errors.md) recovery action rather than retrying blindly.
