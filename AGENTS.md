# AGENTS.md

Flamingo is an agent-native, reactive document BaaS built as a TypeScript `pnpm` monorepo targeting Cloudflare Workers, SQLite-backed Durable Objects (Workers RPC only; zero D1), and R2, with adapter seams for a future Node + Postgres (+ optional Redis) runtime.

## Non-Negotiable Invariants

- **Package manager:** Use `pnpm` for all installs, scripts, and workspace commands.
- **No competitor names:** Never name other BaaS products or their rules languages anywhere (code, comments, docs, UI strings, tests). Flamingo's rules language is "Security Rules" (top-level `function` and `match` blocks with database-relative paths).
- **4-DO actor topology:** Exactly one SQLite-backed Durable Object per `Org` (`OrgDO`), global `User` (`UserDO`), org-user `Member` (`MemberDO`), and `Database` (`DatabaseDO`). Keep routing deterministic via prefix-routed keys and Workers RPC; keep zero global registry DOs and zero D1 bindings.
- **DO concurrency & atomicity:** Call `blockConcurrencyWhile()` only in DO constructors (through `setUpDurableObject`) for one-time SQLite schema setup, never per request and never across external I/O. Wrap multi-statement SQLite mutations + quota deductions + idempotency writes in `ctx.storage.transactionSync()`.
- **Workers-safe runtime:** Use native `fetch` + `URLPattern` (zero web framework), the Dynamic Worker Loader (`LOADER`, behind `@flamingo/core`'s `ToolRuntime`) to run database tools (`flamingo:tools`) and `tools_run` code in isolates of their own with no network or bindings (never in the Worker's or a Durable Object's own isolate), `capnweb` (`newWorkersRpcResponse` / `RpcTarget`) for external client-to-edge object-capability RPC with promise pipelining, Flamingo Security Rules via the in-house lexer/parser/tree-walking interpreter in `packages/core/src/rules/` (zero `eval`/`new Function`, zero third-party expression runtime), `aws4fetch` (Web Crypto SigV4) for the STS/KMS calls of a customer-managed key (never to presign storage URLs: every file goes through Worker-signed URLs), `jose` for third-party OIDC/JWKS verification, `@bouncer/client` (from Bouncer's own registry, scoped in `.npmrc`; never the `@bouncer` scope on npmjs.org) for all Bouncer OIDC/PKCE, ML-DSA-65 ID/`at+jwt` token verification, the ML-DSA-65 origin key and sealed policy in `/.well-known/bouncer.json`, and Bouncer org/client APIs (app token acting for the signed-in user), and `createMcpHandler` (`agents/mcp/server`) + `@modelcontextprotocol/server` (MCP SDK v2) for `/mcp` (never the deprecated `McpAgent`).
- **Database-scoped roles & `flamingo:pages`:** Users share one unified identity (`UserDO` / `MemberDO`); whoever creates a `Database` automatically receives the database-scoped `owner`/`developer` role (`_db_roles` in `DatabaseDO`). Every database also exposes the reserved `flamingo:pages` collection served as a live site at `/sites/:orgId/:databaseId/*`: a Flamingo shell frames the page in an opaque-origin, network-less sandbox (never `allow-same-origin`), and `createSiteClient()` (`/__flamingo/client.js`) reaches the database only through the shell's Cap'n Web MessagePort bridge, acting as the viewer (data plane only, no `flamingo:` writes). Pages call outside APIs only via `flamingo:apis` (write-only `$secret` credentials, Flamingo-run OAuth, `allow invoke` rules). The reserved `flamingo:tools` collection holds database tools: server-side functions (`query` / `mutation` / `action`) that always act as their caller (Security Rules see `request.auth.token.flamingo.tool`), never write `flamingo:*`, and are gated by `allow invoke`.
- **OAuth 2.1 on `/mcp`:** Require OAuth 2.1 bearer tokens for all `/mcp` callers (both interactive coding agents and headless runtime agents).
- **First-class agents & sessions:** Model `Agent` and `AgentSession` (with `0..N` human participants) as first-class primitives across auth, Security Rules evaluation (`request.auth.token.flamingo`), accounting, and audit logs.
- **Self-healing errors:** Every HTTP and MCP failure must return the canonical error envelope `{ code, message, details, hint }` from [docs/errors.md](docs/errors.md).
- **Adapter seams:** Keep `@flamingo/core` runtime-agnostic behind `StorageAdapter`, `RealtimeBus`, `AssetStore`, `MeterSink`, and `ToolRuntime` interfaces so `apps/server-node` can plug in later without core rewrites.

## Planned Monorepo Layout

- `packages/protocol`: Shared wire schemas, query AST, error envelopes, Zod/Standard Schema types.
- `packages/core`: Runtime-agnostic engine (Security Rules parser/interpreter, `queryHash` matcher, asset state machine, quota engine, Security Rules audit).
- `packages/commands`: `@flamingo/commands`, the single definition of every Flamingo command (name, description, Zod input, scopes, annotations) run against a runtime's `FlamingoBackend`. Add or change an operation here, never in an entrypoint.
- `packages/mcp`: The `/mcp` entrypoint: registers each command the caller's scopes permit as an MCP tool (progressive disclosure).
- `packages/client`: `@flamingo/client` zero-dependency universal TypeScript SDK.
- `packages/cli`: `flamingo` CLI, an MCP client of `/mcp` (OAuth 2.1 `login`): every command is a subcommand (`records_query` → `flamingo records query`), plus local-file workflows (`pages push`, `rules pull/push`). Standalone binary: `pnpm --filter @flamingo/cli build:bin` (Bun `--compile`; pnpm stays the package manager).
- `apps/cloudflare`: Cloudflare Worker entrypoint, 4 SQLite Durable Objects, R2 bindings, OAuth 2.1 `/mcp`.
- `apps/server-node`: Future self-hosted Node + Postgres (+ optional Redis) runtime.

## Context Pointers (Read On Demand)

Read only the doc matching the branch you are working on:

- **DO topology, routing, PITR, Alarms, or adapter seams** → [docs/architecture.md](docs/architecture.md)
- **Collections, nested paths, `$asset`/`$ref`/`$ts` markers, atomic ops, queries, opt-in indexing, the query scan cap, or idempotency** → [docs/data-model.md](docs/data-model.md)
- **OIDC/JWKS user delegation, `UserDO`/`MemberDO`, first-class `Agent`/`AgentSession`, or Security Rules (`request.auth`, `resource`, rules are not filters)** → [docs/auth-and-sessions.md](docs/auth-and-sessions.md)
- **R2 object-storage assets, Worker-signed upload/download URLs (multipart above 32 MiB), `<1MB` proxy uploads, ref-counting, orphan GC, or the `AssetStore` seam and per-object encryption keys** → [docs/assets.md](docs/assets.md), `apps/cloudflare/src/dos/database-objects.ts`, `apps/cloudflare/src/asset-store.ts`
- **LiveQuery WebSockets, DO hibernation, `queryHash`, or 5-event delivery** → [docs/realtime.md](docs/realtime.md)
- **Operation units, `OrgDO`→`DatabaseDO` quota leasing, `X-Flamingo-Ops`, or billing export** → [docs/accounting.md](docs/accounting.md)
- **MCP `/mcp` endpoint, OAuth 2.1 flows, tool schemas, annotations, or progressive disclosure** → [docs/mcp.md](docs/mcp.md)
- **`@flamingo/client` TypeScript SDK API, Standard Schema typing, or examples** → [docs/client-sdk.md](docs/client-sdk.md)
- **Error codes, HTTP/MCP status mapping, or recovery hints** → [docs/errors.md](docs/errors.md)
- **Encryption (every database's data encrypted under its own data key, `platform` / `aws-kms` key providers, OIDC workload identity, `org_inspect`/`org_manage` encryption, rewrap, upgrading databases that stored plaintext)** → [docs/architecture.md](docs/architecture.md#key-hierarchy), [apps/cloudflare/src/docs/encryption.md](apps/cloudflare/src/docs/encryption.md), `apps/cloudflare/src/dos/data-encryption.ts`, `apps/cloudflare/src/dos/database-keyring.ts`, `apps/cloudflare/src/dos/org-encryption.ts`
- **Database tools (`flamingo:tools`, `tools_call` / `tools_run`, `ToolRunner` kinds and mutation commits, batch `assert` / `assertQuery` preconditions, the Worker Loader runtime)** → [docs/architecture.md](docs/architecture.md#database-tools-flamingotools), [apps/cloudflare/src/docs/tools.md](apps/cloudflare/src/docs/tools.md), `packages/core/src/tools/`, `apps/cloudflare/src/tools/`
- **Database logs (page console capture, failed-request logging, `logs_read`)** → [apps/cloudflare/src/docs/logs.md](apps/cloudflare/src/docs/logs.md), `apps/cloudflare/src/dos/database-logs.ts`
- **Consumer-facing agent index (served at `/llms.txt`)** → [llms.txt](llms.txt)
