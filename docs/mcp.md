# MCP Server Reference (`/mcp`)

Flamingo exposes a remote **Model Context Protocol (MCP)** server over **Streamable HTTP** at `POST/GET/DELETE /mcp`, built with Cloudflare's stateless **`createMcpHandler` (`agents/mcp/server`) + MCP SDK v2 (`@modelcontextprotocol/server`)**.

## Authentication: OAuth 2.1 Only

All `/mcp` clients — both interactive coding agents (Claude Code, Cursor, Codex) and headless runtime agents — authenticate exclusively with **OAuth 2.1** bearer tokens, with **Bouncer (`https://bouncer.semistrict.com`)** acting as the primary OAuth 2.1 Authorization Server (RFC 8414, RFC 9728, RFC 8707, RFC 7591 DCR, CIMD, and static pre-registered clients):

- **Discovery (RFC 9728):** `/.well-known/oauth-protected-resource/mcp` (and `/.well-known/oauth-protected-resource`) points `authorization_servers: ["https://bouncer.semistrict.com"]` and declares authoritative `bouncer: { orgs: true, ... }` metadata verified over HTTPS by Bouncer.
- **Interactive coding agents:** MCP clients dynamically register (RFC 7591 DCR) or use Client ID Metadata Documents (CIMD) against Bouncer, open Bouncer's `/oauth/authorize` with `resource=https://flamingo.semistrict.com/mcp` (showing Bouncer's Organization Picker), and receive a Post-Quantum ML-DSA-65 (`kty: "AKP"`) `at+jwt` access token mapped to the exact same `UserDO` + `TenantDO` as web login.
- **Headless runtime agents:** Register a static confidential client in Bouncer (supporting `client_credentials` with HTTP Basic or form body) or a tenant-local Agent in Flamingo (`flgo_...`) to obtain an OAuth 2.1 access token scoped to the target org/tenant.
- **Scopes:** `tenant:read`, `db:manage`, `rules:read`, `rules:write`, `data:read`, `data:write`, `assets:write`, `sessions:write`, `billing:read`.
- Tool visibility is filtered dynamically per request via `getMcpAuthContext()` so agents only see tools their OAuth scopes permit.

## Progressive-Disclosure Tool Catalog

Flamingo avoids 1:1 REST wrapping. It exposes **16 cohesive, task-oriented tools** with explicit MCP tool annotations (`readOnlyHint`, `destructiveHint`, `idempotentHint`). Start with `tenant_overview` before calling deeper database or rule tools.

### 1. Tenant & Database Control Plane
| Tool | Annotations | Purpose |
| :--- | :--- | :--- |
| `tenant_overview` | `readOnly` | Compact summary of accessible databases, active quotas, registered agents, and configured IdPs. Call first. |
| `database_create` | `destructive: false` | Provision a new isolated `DatabaseDO` (`db_...`) inside the tenant. Pass your own `id` for safe retries: an existing `id` returns that database unchanged. With `template` (featured slug or `orgId/databaseId`; `name` then defaults to its title) it copies that template's rules bundle, documents and R2 assets into the new database. |
| `templates_list` | `readOnly` | Templates the caller can instantiate: its org's templates (`OrgDO._templates`) plus the deployment's `FEATURED_TEMPLATES` that are public. |
| `database_template_set` | `idempotent` | Owner/developer marks a database as an org template (`template: null` unshares); editing a public template keeps it public. Public visibility is superadmin-only (`PUT /v1/superadmin/orgs/:orgId/databases/:databaseId/template`). |
| `database_delete` | `destructive: true` | Permanently delete a `DatabaseDO` and schedule its R2 asset purge (requires explicit `confirmDatabaseId`). |
| `database_checkpoint` | `readOnly: false` | Capture a named SQLite PITR bookmark (`chk_...`) before risky rule updates or bulk writes. |
| `database_rollback` | `destructive: true` | Restore a `DatabaseDO` to a previously captured PITR checkpoint bookmark (`chk_...`). |

### 2. Rules, Indexes & Security Verification
| Tool | Annotations | Purpose |
| :--- | :--- | :--- |
| `rules_get` | `readOnly` | Fetch the active Security Rules as `{ version, rules: <source>, ast: <JSON AST>, indexes, unindexedFields, fullTextFields, vectorFields }`. |
| `rules_plan` | `readOnly` | Compile a proposed bundle `{ rules: <source or JSON AST>, indexes, unindexedFields, fullTextFields, vectorFields }` without applying; returns `{ valid, diagnostics: [{ message, line, column }], indexCount, unindexedFieldCount }`. |
| `rules_apply` | `destructive: true, idempotent` | Atomically apply a versioned bundle `{ rules, indexes, unindexedFields, fullTextFields, vectorFields }` (supports `idempotencyKey`). A JSON AST is stored as canonical source. Invalid rules fail with `INVALID_RULES`. |
| `rules_test` | `readOnly` | Owners/developers simulate `{ method, path, rules?, auth?, resource?, requestData? }` against the active (or a draft) ruleset (`auth: null` = anonymous, omitted = the caller); returns `{ allowed, bypass, evaluations, diagnostics }`. |
| `security_audit` | `readOnly` | Run a security audit of the rules (compile errors, open writes, public reads, writes gated only on `request.auth != null`) and return `{ state, checks: [{ id, state, line, warning, solution }] }`. |

### 3. Data Plane & Agent Sessions
| Tool | Annotations | Purpose |
| :--- | :--- | :--- |
| `records_query` | `readOnly` | Filter, sort, and cursor-paginate a collection or collection-group (`default limit: 25`, `max: 100`, optional `explain: true`). |
| `records_mutate` | `destructive: true, idempotent` | Single or atomic batch (`<= 100`) `create` / `update` / `delete` supporting `$inc`, `$addUnique`, `$remove`, `$asset`, `$ref`, `ifVersion`, and `idempotencyKey`. |
| `sessions_manage` | `destructive: false, idempotent` | Create, inspect, close, or add/remove human participants (`0..N`) on a first-class `AgentSession` (`ses_...`). |

### 4. Assets, Accounting & SDK Generation
| Tool | Annotations | Purpose |
| :--- | :--- | :--- |
| `assets_upload` | `readOnly: false` | For files `< 1 MiB` (base64/utf8 text), uploads in one step via R2 binding and returns `{ assetId }`; for larger files, mints a 2-phase presigned PUT URL (never stuff multi-MB binaries into JSON-RPC). |
| `apis_install` / `apis_remove` | `destructive` (remove) | Install, replace, or uninstall an outside API in `flamingo:apis` (`db:manage`). |
| `apis_list` / `apis_fetch` | `readOnly` (list), `openWorld` (fetch) | List installed APIs with OAuth connection status; call one as yourself. |
| `secrets_request` | `readOnly: false` | One-time `/secrets/...` link (1 hour) for a person to type a `$secret` into a document field (`db:manage`). |
| `usage_report` | `readOnly` | Operation accounting breakdown by metric (`op.read`, `op.write`, `rt.event`, `asset.*`, `mcp.tool_call`), database, agent, and remaining quota. |
| `docs_get` | `readOnly` | Fetch any Flamingo agent Markdown doc by slug (`data-model`, `auth-and-sessions`, `assets`, `realtime`, `errors`) directly over MCP when offline from `/llms.txt`. |

## Agent Workflow Pattern (Recommended Loop)

1. Call `tenant_overview` → discover target `databaseId` and remaining quota.
2. Before modifying rules or bulk-writing production data, call `database_checkpoint` to obtain `chk_...`.
3. `rules_get` → draft Security Rules ([auth-and-sessions.md](auth-and-sessions.md)) → validate with `rules_plan` + `rules_test` → apply with `rules_apply` → verify with `security_audit`.
4. Read data with `records_query` using `select` and small `limit` values; write with `records_mutate` using deterministic `idempotencyKey` values so retries never duplicate records.
5. On any error, follow the structured `hint` and [docs/errors.md](errors.md) recovery action rather than retrying blindly.
