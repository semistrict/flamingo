# Architecture & Durable Object Topology

Flamingo maps every top-level state boundary to a dedicated **SQLite-backed Cloudflare Durable Object** communicating over **Workers RPC** (zero D1, zero global coordinator DO).

## Actor Topology (4 Durable Objects)

| Durable Object | Routing Key (`getByName`) | Scope & Responsibility |
| :--- | :--- | :--- |
| **`OrgDO`** | `tnt:<orgId>` | Top-level org config, billing plan, database catalog, OIDC/JWKS IdP configs, registered `Agent`s, org-wide quota leases, durable SQLite usage ledger, and Alarm-driven billing export. |
| **`UserDO`** | `usr:<userId>` (lookup via `idp:<sha256(issuer|sub)>` alias DO or deterministic ID) | Global human user identity mapping from external OIDC `(issuer, sub)`, global user profile, and index of `orgId`s the user belongs to. |
| **`MemberDO`** | `mem:<orgId>:<principalId>` | Per-org membership for a human `User` or first-class `Agent`: roles, scoped database grants, per-principal quota caps, and per-principal usage attribution. |
| **`DatabaseDO`** | `db:<orgId>:<databaseId>` | Isolated reactive BaaS (up to 10 GB embedded SQLite): schemaless collections/records, opt-in equality indexes with a 5000-document query scan cap, Security Rules, `AgentSession`s, asset ledger/GC, `$ref` links, hibernating LiveQuery WebSockets, PITR checkpoints, and local op-quota lease. |

The `tnt:` routing prefix keeps the name the org Durable Object was created under (as `TenantDO`): the name selects the stored instance, so it never changes.

## Request & Routing Flow

```
Client / Agent (HTTP, WebSocket, or /mcp)
  │
  ▼
Stateless Edge Worker (native fetch + capnweb /rpc + createMcpHandler /mcp + /sites/*)
  ├── /rpc: Cap'n Web object-capability RPC with promise pipelining (authenticate -> database -> admin/CRUD)
  ├── /mcp: OAuth 2.1-only Streamable HTTP MCP server
  ├── /sites/:orgId/:databaseId/*: Hosted site shell (holds the viewer's session) framing `flamingo:pages` in an opaque-origin, network-less sandbox (`/sandbox/<sealed token>/*`); the page reaches its database via a Cap'n Web MessagePort bridge to the shell -> `root.site()`
  ├── /npm/*, /fonts/*: jsDelivr npm and Google Fonts proxies for sandboxed pages; /__flamingo/{shell,client}.js browser bundles
  ├── /v1/orgs/:org/dbs/:d/apis/*: Outside API proxy (`flamingo:apis`, `$secret` credentials, OAuth connections) + /oauth/apis/callback
  ├── Verifies OAuth 2.1 tokens (`flgo_<orgId>_...`), API keys (`flg_<orgId>_...`), or OIDC/JWKS JWTs (`jose`)
  ├── Resolves membership via Workers RPC -> MemberDO.getByName("mem:<orgId>:<principalId>")
  └── Routes database calls via Workers RPC -> DatabaseDO.getByName("db:<orgId>:<databaseId>")
```

### Defense-in-Depth Isolation
- Every `DatabaseDO` stamps its owning `org_id` and `database_id` into `_meta` at creation and rejects any RPC whose verified caller `orgId` differs (`ORG_MISMATCH`).
- Every new R2 object key is prefixed `orgs/{orgId}/dbs/{databaseId}/assets/{assetId}` (each asset's key is stored in `_assets`, so objects written before the org rename keep their `tenants/...` keys).

## Resource ID Prefixes

All IDs are lexicographically sortable UUIDv7/ULID strings with fixed prefixes so agents can identify entity types on sight:

| Prefix | Entity | Prefix | Entity |
| :--- | :--- | :--- | :--- |
| `org_`, `tnt_` | Org (`tnt_` when derived from a Bouncer workspace) | `agt_` | First-class Agent |
| `db_` | Database | `ses_` | First-class Agent Session |
| `usr_` | Global User | `ast_` | Asset |
| `mem_` | Org Member | `chk_` | PITR Checkpoint Bookmark |

## Durable Object Operational Rules

1. **Constructor-only `blockConcurrencyWhile()`:** Initialize SQLite tables once in the DO constructor. Run request handlers without global locks and keep external I/O (`R2`, `fetch`, cross-DO RPC) outside `transactionSync()`.
2. **Atomic SQLite transactions:** Execute record writes, `_index_entries` updates, `_refs` updates, `_assets` ref-count updates, `_idempotency` writes, and `_usage_counters` deductions inside a single synchronous `ctx.storage.transactionSync()`.
3. **Unified Alarm Multiplexer:** Each DO has one alarm slot (`ctx.storage.setAlarm`). Maintain a `_scheduled_tasks(id, kind, payload_json, run_at)` table and always arm the DO alarm to `MIN(run_at)` for:
   - Asset orphan & expired staging GC (`DatabaseDO`)
   - Usage ledger flush (`DatabaseDO → OrgDO`)
   - Idempotency key expiry (`DatabaseDO`)
   - Billing export to Stripe Meters / OpenMeter / webhooks (`OrgDO`)
4. **PITR Checkpoints & Rollback (`DatabaseDO`):** SQLite-backed DOs support 30-day Point-In-Time Recovery via `ctx.storage.getCurrentBookmark()`. Agents can call `database_checkpoint` before risky rules changes or bulk mutations and `database_rollback` to restore a bookmark.
5. **10 GB Storage Limit Behavior:** On `SQLITE_FULL`, `DatabaseDO` rejects new writes with `STORAGE_LIMIT_EXCEEDED` (`507`) while allowing `GET`, `LIST`, `DELETE`, and asset/record GC to reclaim space.

## Runtime-Agnostic Adapter Seams (`@flamingo/core`)

All business logic lives in `@flamingo/core` behind four narrow interfaces so a future self-hosted Node + Postgres (+ optional Redis) runtime (`apps/server-node`) reuses the exact same engine:

- `StorageAdapter`: Transactional document/index/ref/asset/idempotency store (DO SQLite in v1; Postgres RLS + JSONB later).
- `RealtimeBus`: Mutation fan-out (`(before, after)` envelopes) to LiveQuery matchers (in-DO hibernating WS hub in v1; `EventEmitter` / Postgres `LISTEN/NOTIFY` / optional Redis Pub/Sub later).
- `AssetStore`: Presign PUT/GET (`aws4fetch`), `head()`, `put()`, `delete()` (R2 binding + `aws4fetch` in v1; S3/MinIO later).
- `MeterSink`: Durable batch ingestion of `UsageEvent[]` (`DatabaseDO → OrgDO` RPC in v1; Postgres/Stripe/OpenMeter/Lago later).
