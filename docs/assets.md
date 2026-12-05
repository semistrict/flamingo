# Assets (Object Storage on R2)

Flamingo models binary files as **first-class document fields** (`{ "$asset": "ast_..." }`) backed by **Cloudflare R2** (S3-compatible via `aws4fetch` for future self-host portability). Assets inherit their owning record's Security Rules permissions and are automatically garbage-collected when unreferenced.

## Object Key Layout

```
tenants/{tenantId}/dbs/{databaseId}/assets/{assetId}
```

Per-database SHA-256 deduplication is optional and strictly scoped to a single `DatabaseDO` (never cross-tenant or cross-database).

## Upload Modes

### Mode A: Two-Phase Direct-to-R2 Upload (Default — Any Size)
Used by browsers, `@flamingo/client`, and agents handling files ≥ 1 MiB. Binary bytes never pass through Worker or DO memory.

1. **Create Upload Intent:** `POST /v1/tenants/:tnt/dbs/:db/assets/intents`
   ```json
   {
     "filename": "report.pdf",
     "mimeType": "application/pdf",
     "sizeBytes": 4194304,
     "sha256": "e3b0c442..."
   }
   ```
   - `DatabaseDO` checks tenant/database storage quota lease, inserts a `staging` row in `_assets` (`expires_at = now + 15m`), arms the GC alarm, and mints a SigV4 presigned `PUT` URL via **`aws4fetch`** bound to exact `Content-Length`, `Content-Type`, and optional `x-amz-checksum-sha256`.
   - Response:
     ```json
     {
       "assetId": "ast_01J9X...",
       "status": "staging",
       "uploadUrl": "https://<acct>.r2.cloudflarestorage.com/...",
       "uploadHeaders": { "Content-Type": "application/pdf", "Content-Length": "4194304" },
       "expiresAt": "2026-12-04T21:15:00.000Z"
     }
     ```
     *(If `sha256` matches an existing `committed` asset in the same `DatabaseDO`, Flamingo returns `{ assetId, status: "deduplicated" }` with no `uploadUrl`.)*

2. **Upload Bytes Directly to R2:** `PUT <uploadUrl>` with exact `uploadHeaders`.

3. **Bind to a Record (Commit):** Include `{ "$asset": "ast_01J9X..." }` anywhere in a `create` or `update` document payload (including inside arrays).
   - Before opening `transactionSync()`, `DatabaseDO` verifies the object exists and its byte size matches via native R2 binding `env.ASSETS_BUCKET.head(objectKey)`.
   - Inside `transactionSync()`: writes the record, transitions `_assets.status = 'committed'`, increments `ref_count`, decrements any replaced asset's `ref_count`, and meters `asset.ingress_bytes` + storage delta.

### Mode B: Single-Step Proxy Upload (Small Artifacts `< 1 MiB`)
Designed for runtime agents and MCP tool workflows uploading small artifacts (JSON outputs, screenshots, patches) in one round-trip:

- `POST /v1/tenants/:tnt/dbs/:db/assets/upload` (raw bytes or `multipart/form-data`, max **1,048,576 bytes**; larger payloads fail with `ASSET_TOO_LARGE` and hint Mode A).
- Worker streams directly to `env.ASSETS_BUCKET.put(objectKey, body, { httpMetadata: { contentType } })`, records the verified staging row in `DatabaseDO`, and returns `{ assetId, status: "staged_verified", sizeBytes, sha256 }` ready to bind to any record (or bind inline via `?attachPath=...&attachField=...`).

## Automatic Presigned GET Expansion on Read

On every `get`, `list`, `records_query`, and LiveQuery event push, Flamingo walks the authorized document **after** Security Rules checks, expanding every `{ "$asset": "ast_..." }` into:

```json
{
  "$asset": "ast_01J9X...",
  "url": "https://<acct>.r2.cloudflarestorage.com/...?X-Amz-Signature=...",
  "expiresAt": "2026-12-04T21:55:00.000Z",
  "sizeBytes": 4194304,
  "mimeType": "application/pdf",
  "sha256": "e3b0c442..."
}
```

- Presigned GET URLs are minted via `aws4fetch` with default TTL **15 minutes** (configurable per tenant, max 60m).
- Asset read authorization is strictly derived from record read authorization; unreferenced or unauthorized assets never receive a signed GET URL.

## Reference Counting & Orphan Garbage Collection

`_assets` tracks `status` (`staging` | `committed` | `orphan`), `ref_count`, `expires_at`, and `orphan_since`:

- Record creation referencing `ast_X`: `ref_count += 1`.
- Record update replacing `ast_X` with `ast_Y` (or removing `ast_X`): `ast_Y.ref_count += 1`, `ast_X.ref_count -= 1`.
- Record deletion (including `$ref` cascade deletes): decrements `ref_count` for all assets in the deleted record.
- When `ref_count` reaches `0`: `status = 'orphan'`, `orphan_since = now()`, and the DO alarm is armed for `now() + graceTTL` (default **1 hour**).
- `DatabaseDO.alarm()` sweeps:
  1. `status = 'staging' AND expires_at < now()`
  2. `status = 'orphan' AND orphan_since < now() - graceTTL`
  Deletes keys via `env.ASSETS_BUCKET.delete(keys)` first, then deletes the `_assets` rows inside `transactionSync()` and credits back the tenant's storage usage.
