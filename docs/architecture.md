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
- Every new R2 object key is prefixed `orgs/{orgId}/dbs/{databaseId}/assets/{assetId}` (suffixed `.{keyId}` when stored under a customer key derived from data key `keyId`; each asset's key is stored in `_assets`, so objects written before the org rename keep their `tenants/...` keys).

## Resource ID Prefixes

All IDs are lexicographically sortable UUIDv7/ULID strings with fixed prefixes so agents can identify entity types on sight:

| Prefix | Entity | Prefix | Entity |
| :--- | :--- | :--- | :--- |
| `org_`, `tnt_` | Org (`tnt_` when derived from a Bouncer workspace) | `agt_` | First-class Agent |
| `db_` | Database | `ses_` | First-class Agent Session |
| `usr_` | Global User | `ast_` | Asset |
| `mem_` | Org Member | `chk_` | PITR Checkpoint Bookmark |
| `dk_` | Database data key (`_keys`) | | |

## Durable Object Operational Rules

1. **Constructor-only `blockConcurrencyWhile()`:** Initialize SQLite tables once in the DO constructor. Run request handlers without global locks and keep external I/O (`R2`, `fetch`, cross-DO RPC) outside `transactionSync()`.
2. **Atomic SQLite transactions:** Execute record writes, `_index_entries` updates, `_refs` updates, `_assets` ref-count updates, `_idempotency` writes, and `_usage_counters` deductions inside a single synchronous `ctx.storage.transactionSync()`.
3. **Unified Alarm Multiplexer:** Each DO has one alarm slot (`ctx.storage.setAlarm`). `DatabaseDO` keeps one `_scheduled_tasks` row per task kind (`apps/cloudflare/src/dos/scheduled-tasks.ts`) and always arms the alarm to `MIN(run_at)` for:
   - Asset orphan & expired staging GC
   - Usage ledger flush (`DatabaseDO → OrgDO`)
   - Idempotency key expiry
   - Index rebuilds, re-encryption of existing data, re-sealing legacy secrets

   No task is lost by failing: a due task is claimed (moved to a retry time with exponential backoff) before it runs, removed only after it succeeds (and only if it was not scheduled again meanwhile), and a failure is recorded on its row and never stops the other due tasks. Tasks continue unfinished work by scheduling themselves again. (`OrgDO` drives billing export and key rewraps from its own alarm.)
4. **PITR Checkpoints & Rollback (`DatabaseDO`):** SQLite-backed DOs support 30-day Point-In-Time Recovery via `ctx.storage.getCurrentBookmark()`. Agents can call `database_checkpoint` before risky rules changes or bulk mutations and `database_rollback` to restore a bookmark.
5. **10 GB Storage Limit Behavior:** On `SQLITE_FULL`, `DatabaseDO` rejects new writes with `STORAGE_LIMIT_EXCEEDED` (`507`) while allowing `GET`, `LIST`, `DELETE`, and asset/record GC to reclaim space.

## Key Hierarchy

```
Key provider (per org, OrgDO)            platform: AES-256-GCM KEK = HKDF(SECRETS_KEY, "flamingo-kek-v1", "org:<orgId>")
  │  wrap / unwrap, bound to              aws-kms:  customer's KMS key (Encrypt / Decrypt), reached via OIDC federation
  │  { flamingo:org, flamingo:database, flamingo:key }  (AAD for platform, KMS encryption context for aws-kms)
  ▼
Data key (per database, 256-bit random, DatabaseDO `_keys`: key_id, provider, key_ref, wrapped, state)
  │  HKDF-SHA256(data key, "flamingo-data-key-v1", purpose ‖ orgId ‖ databaseId ‖ keyId)
  ▼
Purpose subkeys: secrets · records · index (record data of encrypting databases) · assets (objects of encrypting databases)
```

- **Always sealed** (AES-256-GCM, `secrets` subkey, AAD naming the value): `_secrets` (`$secret` values), `_api_connections` (outside API OAuth tokens), the `$identity` seal key and database signing key (`_meta` `identity_seal_key_sealed` / `db_signing_priv_sealed`), and each session's signing key (`_sessions.private_key_sealed`). Each ciphertext stores the `key_id` that sealed it, so rotating a data key is a new `_keys` row. Ciphertext written before data keys existed carries key id `legacy` (the old per-database HKDF key of `SECRETS_KEY`, which no provider governs): `LegacySecrets` (`dos/legacy-secrets.ts`) re-seals it under the current data key from the `reseal_secrets` alarm task, scheduled when the database starts and after a checkpoint fallback restore: 100 values per batch behind a durable rowid cursor, sealed outside the transaction, verified to open to the same plaintext, and written back compare-and-swap on the stored ciphertext; once a pass finds none, `_meta.legacy_secrets_resealed` stops the check. Until then the keyring opens a `legacy` value only after confirming access to the current data key through the provider. Plaintext identity/session JWKs left by earlier versions are sealed on first use (verified round trip, plaintext removed in the same transaction).
- **Providers** (`@flamingo/core`, runtime-agnostic): `KeyProvider { wrap, unwrap }` with `PlatformKeyProvider` and `AwsKmsKeyProvider` (STS `AssumeRoleWithWebIdentity` with a 5-minute RS256 token, `iss` = public origin, `sub` = `org:<orgId>`, signed with `WORKLOAD_IDENTITY_KEY` and published at `/.well-known/openid-configuration` + `/.well-known/jwks.json`; then KMS JSON 1.1 calls signed with `aws4fetch`). Temporary credentials (15-minute sessions) are cached in memory per provider until a minute before expiry. Access denied / disabled / pending deletion / not found map to `ENCRYPTION_KEY_ACCESS_DENIED`; throttling, timeouts (10 s) and 5xx to `ENCRYPTION_KEY_UNAVAILABLE`.
- **`OrgDO` (`OrgKeyService`, `dos/org-encryption.ts`)** keeps the org's provider configurations (`_key_providers`: the current one plus retired ones still able to unwrap keys they wrapped) and serves `generateDataKey` / `unwrapDataKey` to its databases over Workers RPC. When a key comes in wrapped by a non-current provider, `unwrapDataKey` also returns it rewrapped by the current one. Changing the provider enqueues every database in `_key_rewraps`; the alarm rewraps up to 10 databases per run (`rewrapDatabase`: list wrapped keys, unwrap with the old provider, wrap with the current one, compare-and-swap into `_keys`), retrying failures with backoff (30 s doubling, max 1 h). Two gaps around a database's first key are closed: a database whose first key is wrapped but not yet stored (`listWrappedKeys` returns `firstKeyPending`) stays queued and is looked at again 5 s later, instead of being dropped with no key to move; and a database being created is not in the catalog when the change enqueues every database, so `provisionDatabase` reads `providerGenerationSync()` (bumped by every `set` / `remove`) before `initialize` and enqueues the database in the transaction that adds it to `_databases` if the generation moved meanwhile.
- **`DatabaseDO` (`DatabaseKeyring`, `dos/database-keyring.ts`)** creates the data key on first use (at `initialize`, since the identity keys are sealed then), caches unwrapped keys in memory, and unwraps again through `OrgDO` after `KEY_REVALIDATE_MS` (5 minutes; getting a key ready revalidates it once less than `KEY_REVALIDATE_MARGIN_MS`, 1 minute, is left, so every entry starts with that much headroom, and an unreachable provider does not cut a window short): revoking a customer key takes effect within that window, and a database in use picks up a provider change within it. All external I/O happens before `transactionSync()`. API for synchronous consumers: `await keyring.ensureReady({ keyIds })`, then inside the transaction `keyring.currentSync()` / `keySync(keyId)` / `subkeySync(purpose, keyId?)` (raw bytes for `node:crypto`); async code uses `DataKey.cryptoKey(purpose)` or `keyring.seal` / `keyring.open`.
- **Record data** (`dos/data-encryption.ts`, `dos/data-codec.ts`, `dos/record-cipher.ts`). A database **encrypts its data** once its data key is wrapped by a provider `encryptsDataUnder(provider)` names (today: any customer-managed provider): one sticky `_meta.data_encryption` flag, set in the transaction that stores the key (`DatabaseKeyring` `onKeyStoredSync`: key creation and every rewrap) and never cleared; `DataEncryption.encryptsSync()` is the only predicate. Every column holding document content or user-supplied text is listed in `ENCRYPTED_TABLES` and read and written only through `DataCodec` (`RecordStore` for `_records`, `ChangeLog` for `_change_log`, column codecs elsewhere); no SQL inspects document content. With the flag on, new values are sealed with synchronous `node:crypto` AES-256-GCM under the `records` subkey into a BLOB envelope `version | keyIdLen | keyId | nonce(12) | ct | tag(16)` with AAD = header ‖ `table \0 column \0 rowKey`; plaintext TEXT and envelopes coexist and each read dispatches on the stored type (vectors: by length against `dimensions * 4`). Random 96-bit nonces, safe to 2^32 values per data key. Index values become `valType 0` entries holding HMAC-SHA-256 (`index` subkey) of the canonical `[field, valType, valNum, valText]`, injected into `@flamingo/core`'s `indexKeyFor`; `index_format` becomes `<INDEX_FORMAT_VERSION>:hmac:<keyId>`, so turning encryption on (or a new data key) makes the index stale and queries scan until it is rebuilt. FTS5 is unavailable (entries deleted on turn-on, `fullTextFields` refused, `search` fails). Turning on for a populated database stores a rowid cursor (`_meta.data_encryption_migration`) and the `encrypt_data` alarm task re-encrypts up to 250 rows / 4 MiB per run across `ENCRYPTED_TABLES`, then rebuilds the index; progress goes to `OrgDO` (`reportDataEncryption`, `_data_encryption`, `org_encryption_get` `dataEncryption.pending`). Turning on deletes `_index_entries`, `_vector_entries` and `_fts_entries` in the same transaction, so no plain value outlives it. `_idempotency.request_hash` is a sealed column. Each checkpoint records `encryption_state` (`plain` / `reencrypting` / `encrypted`, read before its bookmark), and an encrypting database refuses to roll back to a checkpoint not `encrypted` (`DataEncryption.assertRestorableSync`), since object storage is not rolled back and re-encryption deletes the plaintext objects such a checkpoint's rows name (the invariant is stated in `database-objects.ts`). A copy manifest carries `encryptsData`; a copy in the source's organization turns encryption on before it is filled (`DataEncryption.turnOnSync`). An encrypting database sends its org no content-derived value (site entry route only when `/`; `lastError` only for Flamingo's own errors).
- **Objects in R2** (`dos/database-objects.ts`, `asset-store.ts`). Every read, write, head and delete of an object a database owns (files in every state, which include hosted page files, and its site preview) goes through the `AssetStore` seam with a `StoredObjectRef { objectKey, encryption }` that `DatabaseObjects` builds; nothing else touches the bucket for database objects (extension bundles, shared code, are not database content and stay outside it). In an encrypting database each new object is written with an R2 customer-supplied key (SSE-C, `ssecKey`) = HMAC-SHA-256(`assets` subkey, `"flamingo-object-v1\0" ‖ objectKey`), and `_assets.object_key_id` (or `_databases.site_preview_key_id` in `OrgDO` for the preview) records the data key; `NULL` = plaintext, and reads dispatch per object. Such objects are never presigned: the Worker serves Worker-signed URLs (`/v1/assets/get|put/:token`, tokens naming org, database and file (asset id), never a key nor the object's current name, so a URL follows the file across re-encryption) by asking the owning `DatabaseDO` for the ref at request time (`assetObject`, `sitePreviewObject`, `resolveSitePage`), so revocation applies through the entry discipline below. Uploads to an encrypting database are capped at `MAX_ENCRYPTED_ASSET_BYTES` (100 MB, the smallest Workers request body limit across plans). Turning encryption on sets `_meta.file_encryption`; after the rows, the `encrypt_data` task copies up to 25 objects / 256 MiB per run to encrypted names, switches each row in a transaction and queues the old object in `_object_deletes` (drained by `asset_gc` after a grace period), then has `OrgDO` drop a plaintext preview. A committed file whose source object is missing is left untouched and named in the task's error (a pass cursor in `_meta.file_encryption` keeps such files from blocking the rest); a plaintext object registered after the turn-on (its name chosen before an await) schedules `encrypt_data` again from `insertAssetSync`; pending files count in the reported `remainingRows`.
- **One entry discipline** (`dos/entry-points.ts`): `defineEntryPoints` wraps every RPC method and runtime handler (`fetch`, `alarm`, `webSocket*`) of `DatabaseDO`; before each entry, `DataEncryption.prepare()` applies the policy and, for an encrypting database, makes **all** its data keys ready (`keyring.prepareAll()`; `null` = nothing to await, so the entry stays synchronous). Keyless entries (`initialize`, `purgeAllData`, `listWrappedKeys`, `replaceWrappedKey`, `dataEncryptionStatus`, `importState`, `cancelImport`) are listed explicitly; a failed preparation becomes the canonical error envelope (RPC), an HTTP error (`fetch`), a LiveQuery `error` frame (`webSocketMessage`), a keyless socket cleanup (`webSocketClose` / `webSocketError`) or a reported, retried alarm failure. The keyring's synchronous accessors throw if a path ever skips it (`INTERNAL_ERROR`), and when a key's window ends under a running call they throw the refusal last seen (`ENCRYPTION_KEY_ACCESS_DENIED`) or a retryable `ENCRYPTION_KEY_UNAVAILABLE`.
- **PITR**: `_keys` rolls back with the database. `rollbackToCheckpoint` first queues the database in its organization's `_key_rewraps` (`OrgDO.enqueueKeyRewrap`), so a restored row wrapped by a retired provider is rewrapped even if nobody uses the database (and `org_encryption_get` shows `rewrapping` until it is); until the restored session starts, the pre-restore session refuses `listWrappedKeys` (retryable `VERSION_CONFLICT`), so the pass waits for the restored keys. Retired configurations are kept, so the restored row still unwraps, which needs the retired key itself to work: keys from before a provider change must stay usable while checkpoints from before the change exist (30 days of PITR); a database restored to before it encrypted its data starts encrypting again at that rewrap (the policy applies to the restored key). The checkpoint fallback restores documents from a decoded snapshot, encoded as the database encodes data now, and rebuilds the index.

## Runtime-Agnostic Adapter Seams (`@flamingo/core`)

All business logic lives in `@flamingo/core` behind four narrow interfaces so a future self-hosted Node + Postgres (+ optional Redis) runtime (`apps/server-node`) reuses the exact same engine:

- `StorageAdapter`: Transactional document/index/ref/asset/idempotency store (DO SQLite in v1; Postgres RLS + JSONB later).
- `RealtimeBus`: Mutation fan-out (`(before, after)` envelopes) to LiveQuery matchers (in-DO hibernating WS hub in v1; `EventEmitter` / Postgres `LISTEN/NOTIFY` / optional Redis Pub/Sub later).
- `AssetStore`: `head()`, `get()` (range and conditional), `put()`, `delete()` and presign PUT/GET (`aws4fetch`) of a `StoredObjectRef`, whose `encryption` (a per-object customer-supplied key, or explicitly `null`) every call must state; presigning returns `null` for an encrypted object (R2 binding + `aws4fetch` in v1; S3/MinIO with SSE-C later).
- `MeterSink`: Durable batch ingestion of `UsageEvent[]` (`DatabaseDO → OrgDO` RPC in v1; Postgres/Stripe/OpenMeter/Lago later).
