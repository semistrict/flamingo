# Data Model, Queries & Indexing

Each `DatabaseDO` stores **schemaless nested JSON documents** organized into **nested collections** with automatic single-field indexing, typed special values, atomic write operators, and built-in request idempotency.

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
- The same names appear in Security Rules (`match /crm:contacts/{contactId}`, `get(/crm:owners/$(request.auth.uid))`) and in `unindexedFields` / `fullTextFields` / `vectorFields` path templates (`flamingo:pages/{pageId}`).
- `flamingo:` is reserved for built-in **top-level** collections — `flamingo:pages` (the hosted site) and `flamingo:apis` (outside APIs pages may call; owner/developer-only writes, schema-validated, one API per host). Any other `flamingo:` collection, or `flamingo:pages` nested below the root, fails with `INVALID_QUERY`: "The 'flamingo:' namespace is reserved for built-in top-level collections (flamingo:pages)."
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
| **Database Reference (`$dbRef`)** | `{ "$dbRef": "db_01J...", "path"?: "tasks/rec_1" }` | Cross-database reference within the same org. Validated against `OrgDO` on write, auto-enriched with `{ orgId, name, linkedAt }`, and auto-indexed by target DB ID. Target DB deletion is unrestricted (existing refs remain cleanly dangling). |
| **Timestamp** | `{ "$ts": "2026-12-04T20:00:00.000Z" }` | Stored and indexed as numeric epoch milliseconds for accurate range queries and sorting. |
| **Actor (`$actor`)** | `{ "$actor": "caller" }` | Unforgeable server-stamped caller summary resolved before Security Rules run into `{ id, name, handle, type, isOwner, agentName?, agentHandle? }`. |
| **Secret (`$secret`)** | `{ "$secret": "<plaintext>" }` (write form) | Write-only. The plaintext is encrypted (AES-256-GCM, per-database HKDF key from `SECRETS_KEY`, AAD `recordPath#fieldPath`) into `_secrets`; the document stores only `{ "$secret": true, "hint", "setAt" }`, so every read path is redacted. Writing the marker back keeps the stored value (only at the same field); other `$secret` shapes are rejected. Stripped (`null`) from template snapshots. |
| **Identity (`$identity`)** | `{ "$identity": true }` (write sentinel) | Mints an AES-256-GCM sealed + Ed25519 signed `IdentityValue` bound via AAD to `(orgId, databaseId, recordPath, fieldPath)`, identifying `sessionId`, `agentId`, `actorId`, and the session's `0..N` human `participants`. Forged or transplanted values fail with `IDENTITY_FORGERY`. |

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
- **Atomic Batches / Transactions:** `POST /v1/orgs/:org/dbs/:db/batch` executes up to **100** `create`/`update`/`delete` operations atomically in one `transactionSync()`. Each sub-operation is individually authorized and metered.

## Querying

Queries accept a structured JSON AST (identical across HTTP, MCP `records_query`, LiveQuery, and `@flamingo/client`):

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
- Scalar comparisons: `$eq`, `$ne`, `$gt`, `$gte`, `$lt`, `$lte`
- Set membership: `$in` (max 30 items), `$nin` (max 30 items)
- Array matching: `$contains` (array contains scalar), `$containsAny` (max 30 items)
- Existence / prefix: `$exists` (`true`/`false`), `$startsWith`
- Logical combinators: `$and`, `$or` (max 10 branches)

### Pagination & Context-Window Guardrails
- Default `limit`: **25**; max `limit`: **100** per page (protects agent context windows).
- Always use opaque `nextCursor` (keyset pagination) rather than numeric offsets.
- Pass `explain: true` to receive `{ indexUsed, rowsScanned, rulesChecked, opsCharged }` alongside results (`rulesChecked` = documents checked against `allow list`).
- Rules are not filters: a query fails with `RULE_DENIED` if any document matching its `where` fails `allow list`, so filter on the fields your rules check (see [auth-and-sessions.md](auth-and-sessions.md)).

## Indexing Strategy Inside `DatabaseDO`

1. **Automatic Single-Field Indexing:** On every write inside `transactionSync()`, Flamingo extracts top-level scalar fields, `$ts` timestamps, `$ref` targets, and scalar array elements into `_index_entries(collection_path, collection_name, field, val_type, val_num, val_text, record_id)`. Single-field equality, range, array-contains, and sort queries work out of the box with zero index setup.
2. **Unindexed Field Opt-Out:** Exclude large text fields (e.g. transcripts, markdown bodies) from auto-indexing via the rules bundle's `unindexedFields: [{ "match": "transcripts/{id}", "fields": ["body", "rawLog"] }]` to cut write amplification and storage cost.
3. **Full-Text & Vector Opt-In:** Index string fields in SQLite FTS5 (BM25) with `fullTextFields: [{ "match": "articles/{id}", "fields": ["title", "body"] }]` and numeric-array fields as Float32 vectors with `vectorFields: [{ "match": "articles/{id}", "fields": { "embedding": { "dimensions": 384, "metric": "cosine" } } }]`; changing either re-indexes existing records. Search results obey Security Rules like any query (rules are not filters).
4. **Declarative Composite Indexes:** Queries combining equality/range filters on one field with range/sort on a *different* field require a composite index entry in `_collections.indexes_json`. When missing, Flamingo returns `INDEX_REQUIRED` (`400`) with the exact ready-to-apply composite index payload in `details.requiredIndex` so agents can create it in one step.
