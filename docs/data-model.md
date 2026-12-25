# Data Model, Queries & Indexing

Each `DatabaseDO` stores **schemaless nested JSON documents** organized into **nested collections** with opt-in equality and ordered indexes, a hard per-query scan cap, typed special values, atomic write operators, and built-in request idempotency.

## Document Paths

Paths alternate `collection/docId` segments of arbitrary depth:

- Top-level document: `posts/rec_01J...`
- Subcollection document: `users/usr_01J.../posts/rec_01J.../comments/rec_01K...`
- Session-scoped document: `sessions/ses_01J.../artifacts/rec_01J...`

### Path & Size Constraints
- Collection names: `name` or `namespace:name` (see below); `name` matches `^[a-zA-Z][a-zA-Z0-9_-]{0,63}$` (names prefixed `_` are reserved for system collections such as `_users`, `_sessions`).
- Document IDs: `^[a-zA-Z0-9._-]{1,128}$` — never `:`, `.`, or `..` (supports natural keys like `v0.13.142`; omit on `create` to auto-generate a time-sortable `rec_` ID).
- Max document JSON size: **1 MiB** (store larger binaries as `$asset` fields).

### Collection Namespaces
- A collection segment may be `namespace:name` (e.g. `crm:contacts`, nested `crm:contacts/c1/crm:notes/n1`). The namespace matches `^[a-zA-Z][a-zA-Z0-9_-]{0,31}$`; validation lives in `packages/protocol/src/paths.ts`.
- The same names appear in Security Rules (`match /crm:contacts/{contactId}`, `get(/crm:owners/$(request.auth.uid))`) and in `indexedFields` / `fullTextFields` / `vectorFields` path templates (`crm:contacts/{contactId}`).
- `flamingo:` is reserved for built-in **top-level** system paths — `flamingo:comments` (the only reserved runtime data collection, storing built-in hosted-page comments), plus `flamingo:apis/<id>` (Git-deployed outside APIs pages may call) and `flamingo:bindings/<NAME>` (Git-deployed stored bindings exposed as `env.<NAME>` in `code_execute` and `db.env()`), which are referenced in Security Rules (`allow invoke`). Writing to any other `flamingo:` collection, or a built-in collection nested below the root, fails with `INVALID_QUERY`.
- Internally, `_records` stores both `collection_path` (e.g. `users/usr_1/posts`) and leaf `collection_name` (`posts`), enabling fast **collection-group queries** across all subcollections sharing a name.

## Record Envelope

Every stored document returns system metadata alongside user fields:

```json
{
  "id": "rec_01J9X...",
  "path": "users/usr_1/posts/rec_01J9X...",
  "collection": "users/usr_1/posts",
  "version": 3,
  "createdAt": "2026-12-04T20:00:00.000Z",
  "updatedAt": "2026-12-04T20:05:12.000Z",
  "ownerId": "usr_1",
  "sessionId": "ses_01J9W...",
  "createdBy": { "$identity": "idn_01J9X...", "sealed": "v1...", "sig": "...", "keyId": "ses_01J9W...", "verified": true, "sessionId": "ses_01J9W...", "agentId": "agt_planner", "actorId": "agt_planner", "actorType": "agent", "participants": ["usr_1"], "issuedAt": "2026-12-04T20:00:00.000Z" },
  "updatedBy": { "$identity": "idn_01J9Y...", "sealed": "v1...", "sig": "...", "keyId": "ses_01J9W...", "verified": true, "sessionId": "ses_01J9W...", "agentId": "agt_planner", "actorId": "agt_planner", "actorType": "agent", "participants": ["usr_1"], "issuedAt": "2026-12-04T20:05:12.000Z" },
  "data": {
    "title": "Launch checklist",
    "views": 42,
    "cover": {
      "$asset": "ast_01J9X...",
      "url": "https://r2.../signed-get...",
      "expiresAt": "2026-12-04T21:05:12.000Z",
      "sizeBytes": 184320,
      "mimeType": "image/webp",
      "sha256": "9f86d08..."
    }
  }
}
```

## Reserved Tagged Value Objects

Because documents are schemaless, Flamingo recognizes special semantics via `$`-prefixed tagged objects anywhere in `data` (including nested objects and arrays):

| Marker | Write Shape | Behavior |
| :--- | :--- | :--- |
| **Asset** | `{ "$asset": "ast_01J..." }` | Verified against R2 on commit, ref-counted in `_assets`, auto-expanded with signed GET URL on read. See [assets.md](assets.md). |
| **Reference** | `{ "$ref": "users/usr_1/posts/p1", "$onDelete"?: "none" \| "cascade" \| "restrict" \| "nullify" }` | Indexed in `_refs`. Enforces referential actions when the target document is deleted (default `"none"`). |
| **Site Reference (`$siteRef`)** | `{ "$siteRef": "site_01J...", "path"?: "tasks/rec_1" }` | Cross-site reference within the same org. Validated against `OrgDO` on write, auto-enriched with `{ orgId, name, linkedAt }`, and indexed by target site ID when its field is declared in `indexedFields`. Target site deletion is unrestricted (existing refs remain cleanly dangling). |
| **Person (`$user`)** | `{ "$user": "usr_01J..." }` or `{ "$user": "caller" }` | A person of the organization: an assignee, a reviewer, an author. Resolved before Security Rules run into `{ "$user": id, "name": "Ada Lovelace" }`: `OrgDO` gives the name, whatever the client sent, and a person who never signed in to the org is refused (`NOT_FOUND`). Those already in the stored document are not looked up again, so a record stays editable after someone has left. Two of them are the same when their IDs are. |
| **Timestamp** | `{ "$ts": "2026-12-04T20:00:00.000Z" }` | Stored and indexed as numeric epoch milliseconds for accurate range queries and sorting. |
| **Actor (`$actor`)** | `{ "$actor": "caller" }` | Unforgeable server-stamped caller summary resolved before Security Rules run into `{ id, name, handle, type, isOwner, agentName?, agentHandle? }`. |
| **Secret (`$secret`)** | `{ "$secret": "<plaintext>" }` (write form) | Write-only. The plaintext is encrypted (AES-256-GCM under the `secrets` subkey of the database's data key, AAD `recordPath#fieldPath`) into `_secrets` with the id of the data key that sealed it (values sealed before data keys existed carry key id `legacy`: the old per-database HKDF key from `SECRETS_KEY`, still readable); see [architecture.md](architecture.md#key-hierarchy); the document stores only `{ "$secret": true, "hint", "setAt" }`, so every read path is redacted. Writing the marker back keeps the stored value (only at the same field); other `$secret` shapes are rejected. Stripped (`null`) from template snapshots. |
| **Identity (`$identity`)** | `{ "$identity": true }` (write sentinel) | Mints an AES-256-GCM sealed + Ed25519 signed `IdentityValue` bound via AAD to `(orgId, databaseId, recordPath, fieldPath)`, identifying `sessionId`, `agentId`, `actorId`, and the session's `0..N` human `participants`. Forged or transplanted values fail with `IDENTITY_FORGERY`. |

References (`$user`, `$ref`, `$siteRef`) are compared by what they point at (`packages/protocol/src/references.ts`), never by the names Flamingo adds. So `where: { assignee: { "$user": "usr_1" } }` finds a person's records, also as an operand of `$eq`, `$ne`, `$in`, `$nin` and `$contains`; `$addUnique` and `$remove` treat a person as one element; and an index in `indexedFields` holds the ID. In Security Rules the ID is `resource.data.assignee['$user']`.

`db.people()` lists whom a `$user` can be, as `{ id, name }` and never with an email address: those who have signed in to the organization. It takes `org:read` and a member of the organization, so guests, services and stored bindings cannot call it (`FORBIDDEN_SCOPE`); bindings can still write a `$user`, `"caller"` included.

## Atomic Write Operators

Use `$op` values inside `update` / `patch` mutations to avoid read-modify-write races:

```json
{
  "views": { "$inc": 1 },
  "tags": { "$addUnique": ["agent", "urgent"] },
  "pending": { "$remove": ["step_1"] },
  "legacyNote": { "$unset": true },
  "lastTouchedAt": { "$serverTimestamp": true }
}
```

### Optimistic Concurrency & Idempotency
- **Compare-and-swap:** Pass `ifVersion: 3` on `update` or `delete`; mismatches fail with `VERSION_CONFLICT` (`409`).
- **Idempotency:** Pass `Idempotency-Key: <unique-key>` on any `POST`/`PUT`/`PATCH`/`DELETE` or `batch` call. `DatabaseDO` persists `(key, request_hash, status_code, response_json)` inside the same `transactionSync()` for 24 hours. Identical retries replay the exact stored response; same key with a different payload fails with `IDEMPOTENCY_CONFLICT` (`409`).
- **Atomic Batches / Transactions:** `POST /v1/orgs/:org/sites/:site/batch` (and RPC `batch` / MCP `records_mutate`) executes up to **100** `create`/`update`/`delete` operations atomically in one `transactionSync()`. Each sub-operation is individually authorized and metered.

## Querying

Queries accept a structured JSON AST (identical across HTTP, MCP `records_query`, LiveQuery, and `@semistrict/flamingo-client`):

```json
{
  "collection": "users/usr_1/posts",
  "collectionGroup": false,
  "where": {
    "status": { "$eq": "open" },
    "priority": { "$gte": 2 },
    "tags": { "$contains": "ai" }
  },
  "orderBy": [{ "field": "priority", "dir": "desc" }, { "field": "createdAt", "dir": "desc" }],
  "limit": 25,
  "cursor": null,
  "select": ["title", "status", "priority", "cover"],
  "explain": false
}
```

### Supported Filter Operators
- Scalar comparisons: `$eq`, `$ne`, `$gt`, `$gte`, `$lt`, `$lte` (a range matches only values of its bound's type, a number or a string; a `$ts` compares as epoch milliseconds)
- Set membership: `$in` (max 30 items), `$nin` (max 30 items)
- Array matching: `$contains` (array contains scalar), `$containsAny` (max 30 items)
- Existence / prefix: `$exists` (`true`/`false`), `$startsWith`
- Logical combinators: `$and`, `$or` (max 10 branches)

### Pagination & Context-Window Guardrails
- Default `limit`: **25**; max `limit`: **100** per page (protects agent context windows).
- Always use opaque `nextCursor` (keyset pagination) rather than numeric offsets.
- Pass `explain: true` to receive `{ indexUsed, rowsScanned, scanLimit, bytesScanned, scanLimitBytes, rulesChecked, opsCharged }` alongside results (`rowsScanned` = candidate documents read before `where` filtering, `scanLimit` = `MAX_QUERY_SCAN_DOCUMENTS`, `bytesScanned` = the candidates' stored bytes counted against `scanLimitBytes` = `MAX_QUERY_SCAN_BYTES`, `rulesChecked` = documents checked against `allow list`).
- Rules are not filters: a query fails with `RULE_DENIED` if any document matching its `where` fails `allow list`, so filter on the fields your rules check (see [auth-and-sessions.md](auth-and-sessions.md)).

## Indexing Strategy Inside `DatabaseDO`

A query reads its **candidate documents** (narrowed by an index when one applies, otherwise every document in its scope), decodes each one inside the `DatabaseDO`, filters them with `where`, checks `allow list` on every match (rules are not filters), then sorts and paginates in memory. A query an **ordered index** serves instead reads its results in order, and only as far as its page (point 6).

1. **Hard Scan Cap:** A query may read at most **`MAX_QUERY_SCAN_DOCUMENTS` = 5000** candidate documents (for vector search: 5000 vector entries to score), and those candidates may hold at most **`MAX_QUERY_SCAN_BYTES` = 16 MiB** as stored: each document body's stored size (`octet_length(data_json)`: UTF-8 JSON for a plaintext row, the envelope for a sealed one, a constant few dozen bytes more), plus each vector entry's blob for vector search. One document of the largest allowed size (1 MiB) always fits. Both are measured by one pre-read that loads no body, vector or rank (`RecordStore.measureWhereSync` / `measureCandidatesSync`), on every path that loads candidates: collection, collection-group and subtree scans, equality-index lookups, the documents full-text and vector search load, and the stale-index fallbacks. A query over either fails before any candidate is loaded or decoded with `SCAN_LIMIT_EXCEEDED` (`400`); it never returns partial results, since ordering and the rules check need every match. The SQL itself reads at most 5001 rows, so a `DatabaseDO` never loads an unbounded collection, nor more than the byte budget of it. LiveQuery subscriptions and `records_watch` are queries and are capped the same way. Point reads (`get`, rules `get()` / `exists()`) and internal maintenance (re-indexing, database copies, checkpoints, GC) are not queries and are not capped.
2. **Opt-In Equality Indexes (`indexedFields`):** Nothing is indexed unless `flamingo.jsonc` declares it (activated on Git push): `indexedFields: [{ "match": "tasks/{taskId}", "fields": ["status", "address.city"] }]` (same `match` templates as `fullTextFields`). Fields may be dotted paths into nested maps; an array value indexes each scalar element; `$ts` timestamps index as epoch milliseconds and `$ref` / `$siteRef` markers as their target. Git push validation rejects (`INVALID_RULES` diagnostics) empty path segments, `$`-prefixed segments, system fields (`id`, `path`, `createdAt`, …) and fields also declared in `vectorFields`. Applying a rules/index bundle whose `indexedFields`, `fullTextFields` or `vectorFields` changed deletes every index entry in the same transaction (`IndexRebuild.resetSync`, one statement per table, whatever the database's size), so nothing indexed under settings no longer in force outlives it, and re-indexes every existing document (`IndexRebuild`, `dos/index-rebuild.ts`): 250 records per transaction in path order behind a durable cursor (`_meta.index_rebuild`), the first batch at once and the rest from the `reindex` alarm task (a failed batch is retried with the scheduler's backoff: 15 s, doubling up to 15 min), so even a large database never needs one transaction over everything. The same happens on a checkpoint restore and for an older `INDEX_FORMAT_VERSION` (whose entries are only rewritten). A write meanwhile indexes its own record in the new format, so nothing written during the rebuild is lost from it; `_meta.index_format` is set only when a full pass has completed. Until then no query uses the stale entries, since they could miss matches: equality filters scan, vector queries score the scope's documents from their data (same field settings, within the scan cap), and full-text queries fail with the retryable `INDEX_REBUILDING`, as does a scan over either limit that the rebuilt index would narrow (instead of `SCAN_LIMIT_EXCEEDED`, whose fix would be to declare an index that is already declared).
3. **Which Queries Are Index-Served:** An equality filter (`field: value` or `field: { $eq: value }`, at the top level or inside `$and`, never inside `$or`) narrows the candidates when its field is indexed for **every** document the query could match, so no protected document can escape the rules check:
   - **Collection queries:** served when a declared template matches every document of the collection (e.g. `users/{userId}/notes/{noteId}` serves `users/u1/notes`; `tasks/pinned` does not serve `tasks`). An equality on `id` is always a direct point read.
   - **Collection-group queries:** served only by a template that reaches the group at every depth (`{document=**}` or `{any}/{rest=**}`).
   - **Recursive subtree queries:** never index-served; they scan their prefix (capped).
   - **Range filters, `$in`, `$contains`, ordering, full-text and vector search** never use equality indexes; ranges and ordering use ordered ones (point 6), and full-text and vector search narrow through their own indexes.
4. **Self-Healing Scan Errors:** `SCAN_LIMIT_EXCEEDED` carries `details: { reason, limit, limitBytes, scope, indexUsed, indexableFields, suggestedIndexedFields?, suggestedIndex? }` (`reason`: `documents` or `bytes`, the limit hit; the document limit is checked first). When the `where` clause has an equality on an undeclared field, `suggestedIndexedFields` is a `{ match, fields }` entry ready to add to `indexedFields` in `flamingo.jsonc` and deploy via Git; `suggestedIndex` is the `indexes` entry with which the query would read only the page it returns. Otherwise add an equality filter on one of `indexableFields`, or query a narrower (sub)collection. Over the byte limit the hint adds: move large values out of the documents into files (`$asset`).
5. **Full-Text & Vector Opt-In:** Index string fields in SQLite FTS5 (BM25) with `fullTextFields: [{ "match": "articles/{id}", "fields": ["title", "body"] }]` and numeric-array fields as Float32 vectors with `vectorFields: [{ "match": "articles/{id}", "fields": { "embedding": { "dimensions": 384, "metric": "cosine" } } }]`; changing either re-indexes existing records. Search results obey Security Rules like any query (rules are not filters).
6. **Ordered Indexes (`indexes`):** `{ name, collection, collectionGroup?, fields: [{ field, dir? }] }`, 1 to 6 fields, over a collection path (`channels/{channelId}/messages`) or, with `collectionGroup: true`, a collection name. `dos/ordered-index.ts` keeps one `_ordered_entries` row per document and index, whatever fields the document has, under a key (`packages/core/src/ordered-index.ts`) whose bytes sort exactly as `orderedRecords` sorts: type by type, missing first, `desc` fields inverted, equal keys by ascending path.
   - **Served:** queries, `records_watch` and LiveQuery subscriptions whose equality filters pin the leading fields and whose order is the remaining ones, or their exact reverse; range filters on the first of those narrow the keys read. The index that pins the most filters wins. An equality index on a field that the ordered index does not pin is preferred (reading the few documents that equal a value beats going through all in order to find them), as is a point read by `id`.
   - **Stopping early is sound** because `assertQueryAllowed` proves a query allowed from its filters before any document is read. Each document read is still checked against `allow list`; unread ones are never returned nor their number revealed.
   - **Limits:** entries are read in batches (`limit + 1`, then doubling up to 500 while other filters drop what is read), counted against the same document and byte limits. A resumed subscription (`afterSeq`) tracks as many of its first matches as the limits allow.
   - **Rebuilds** are those of point 2. `_meta.index_format` names `ORDERED_INDEX_FORMAT_VERSION` only where `indexes` is not empty, so a new format rebuilds no other database.
7. **Storage Model (Plain-Text SQLite vs. Encrypted R2 Assets & `$secret`s):** Documents, indexes, vectors, logs, change history, and checkpoints in `DatabaseDO` SQLite are stored in plain text. R2 assets (`$asset` files, hosted page assets, and site previews) are encrypted at rest under per-object SSE-C keys derived from the platform-wrapped database data key, and `$secret` values (plus outside-API OAuth tokens and `$identity` keys) are sealed with AES-256-GCM (see [security.md](../apps/cloudflare/src/docs/security.md) and [privacy.md](../apps/cloudflare/src/docs/privacy.md)).
