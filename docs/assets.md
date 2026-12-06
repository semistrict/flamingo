# Assets (Object Storage on R2)

Flamingo models binary files as **first-class document fields** (`{ "$asset": "ast_..." }`) backed by **Cloudflare R2** (S3-compatible via `aws4fetch` for future self-host portability). Assets inherit their owning record's Security Rules permissions and are automatically garbage-collected when unreferenced.

## Object Key Layout

```
orgs/{orgId}/dbs/{databaseId}/assets/{assetId}            stored without a customer key
orgs/{orgId}/dbs/{databaseId}/assets/{assetId}.{keyId}    stored under a key derived from data key {keyId}
site-previews/{orgId}/{databaseId}.png                    the console's screenshot of the database's site
site-previews/{orgId}/{databaseId}.{keyId}.png
```

Per-database SHA-256 deduplication is optional and strictly scoped to a single `DatabaseDO` (never cross-organization or cross-database).

## One Storage Seam

Every read, write, head and delete of an object a database owns (its files in every state, which include hosted page files, and its site preview) goes through the `AssetStore` adapter (`packages/core/src/adapters.ts`; `R2AssetStore` in `apps/cloudflare/src/asset-store.ts`). Each call names a `StoredObjectRef` (`{ objectKey, encryption }`), and `encryption` is never optional: a caller states `null` for an object stored without a customer key. `DatabaseObjects` (`apps/cloudflare/src/dos/database-objects.ts`) decides every object's name and key; the Worker gets a ref from the owning `DatabaseDO` over Workers RPC at request time and never derives a key itself.

Extension bundles (`extensions/...`: content-addressed code shared by every installation) are not database content: `extensions.ts` reads and writes them directly, unencrypted.

## Encryption Under the Database's Key

A database that encrypts its data ([encryption](../apps/cloudflare/src/docs/encryption.md): its data key is wrapped by the organization's own KMS key) stores every new object with an R2 **customer-supplied key** (SSE-C, `ssecKey` on the binding). Each object's key is `HMAC-SHA-256(assets subkey of data key K, "flamingo-object-v1\0" + objectKey)`: unique to the object, so one object's key opens nothing else, and derivable only with the data key.

- `_assets.object_key_id` records the data key an object is stored under (`NULL`: stored without a customer key). Plaintext objects, objects under older data keys and current ones coexist; every read dispatches on its row.
- R2 keeps only the key's MD5 and returns nothing without the key. R2's `head()` takes no key, so the metadata of an encrypted object is read with a keyed `get()` whose body is discarded.
- **No presigned URLs**: a presigned R2 URL would have to carry the object's key to the browser. An encrypting database always mints Worker-signed URLs (below), for uploads and downloads, whatever credentials are configured. The sealed tokens name the database and the object, never a key.
- **Revocation**: every Worker-signed request asks the owning `DatabaseDO` (`assetObject`) for the object's ref, and every `DatabaseDO` entry first makes its data keys usable. Once the customer key is revoked (within the 5-minute revalidation window) downloads, uploads, page serving and previews fail with `ENCRYPTION_KEY_ACCESS_DENIED` (or `ENCRYPTION_KEY_UNAVAILABLE`) in the canonical envelope, and nothing is served.
- **Size limit**: uploads to an encrypting database pass through the Worker, so they are bounded by the smallest request body Cloudflare accepts on any plan, 100 MB (Free and Pro; Business 200 MB, Enterprise configurable). `MAX_ENCRYPTED_ASSET_BYTES` (`packages/protocol/src/limits.ts`) is 100,000,000 bytes: a larger intent fails up front with `ASSET_TOO_LARGE`, whose hint says why. Multipart upload through the Worker (which would lift the limit) is not built.
- **Copies** (clone, template): the source hands the copy a ref with its key; the copy streams the object into its own storage under its own key (or without one, if it does not encrypt).
- **Turning it on** for a database that already has files: the `encrypt_data` alarm task, after the rows, copies each plaintext object to an encrypted one (`{assetId}.{keyId}`), switches the row in one transaction, and queues the old object in `_object_deletes` (deleted after a 15-minute grace period, so direct presigned URLs issued earlier stay valid until they expire, or 1 hour for a file still awaiting its upload, so a direct upload URL minted earlier cannot leave plaintext behind). Worker-signed URL tokens name the file (`asset` id), not the object, so the Worker resolves the file's current object at request time: download and upload URLs issued before the switch keep working against the encrypted object. An upload already streaming to the old name when the row switches is discarded (`assetUploadStored` deletes it) and answered `VERSION_CONFLICT` (`details.reason: "upload_target_moved"`). Interrupting at any point loses nothing: before the switch the old object is still in use (the copy is rewritten next time), after it the deletion is queued durably. The plaintext site preview is deleted last, and rendered again (encrypted) when next shown. `org_encryption_get` counts each file still to re-encrypt in `remainingRows`.
- **What stays visible** in object storage: object names (org, database and asset ids, and the data key id), sizes, content types and upload times. `_assets.sha256` (used for de-duplication) stays readable in the database: computed by Flamingo for single-step uploads, edits and copies, but for an upload intent the client's declared value, never checked against the bytes.

## Upload Modes

### Mode A: Two-Phase Direct-to-R2 Upload (Default — Any Size)
Used by browsers, `@flamingo/client`, and agents handling files ≥ 1 MiB. Binary bytes never pass through Worker or DO memory.

1. **Create Upload Intent:** `POST /v1/orgs/:org/dbs/:db/assets/intents`
   ```json
   {
     "filename": "report.pdf",
     "mimeType": "application/pdf",
     "sizeBytes": 4194304,
     "sha256": "e3b0c442..."
   }
   ```
   - `DatabaseDO` checks org/database storage quota lease, inserts a `staging` row in `_assets` (`expires_at = now + 15m`), arms the GC alarm, and mints an upload URL for the declared size and type that can only **create** the file's object, never replace it: a SigV4 presigned R2 `PUT` carrying a signed `If-None-Match: *` (a repeat gets `412 PreconditionFailed`; `Content-Type` and `Content-Length` are sent but not signed, and the commit checks the size) via **`aws4fetch`** when R2 S3 credentials are configured and the database does not encrypt its data, otherwise a Worker-signed `PUT /v1/assets/put/:token` (the Worker streams the body into R2 only while the file awaits its upload, create-only as well, under the object's key for an encrypting database; a repeat fails with `NOT_FOUND`).
   - **A file's bytes are written once.** The commit below verifies the object (its size, and a hosted page's HTML), so no upload URL may change it afterwards: a repeated `PUT` of the same URL, even one that passed the "awaiting its upload" check just before the record committed, cannot replace what is stored. To change a file, upload a new one. A browser uploading directly to R2 needs the bucket's CORS policy to allow the `If-None-Match` request header.
   - An encrypting database refuses intents over `MAX_ENCRYPTED_ASSET_BYTES` (100 MB) with `ASSET_TOO_LARGE`.
   - Response:
     ```json
     {
       "assetId": "ast_01J9X...",
       "status": "staging",
       "uploadUrl": "https://<acct>.r2.cloudflarestorage.com/...",
       "uploadHeaders": { "Content-Type": "application/pdf", "Content-Length": "4194304", "If-None-Match": "*" },
       "expiresAt": "2026-12-04T21:15:00.000Z"
     }
     ```
     *(If `sha256` matches an existing `committed` asset in the same `DatabaseDO`, Flamingo returns `{ assetId, status: "deduplicated" }` with no `uploadUrl`. The `sha256` of an intent is the client's claim and is not verified against the uploaded bytes.)*

2. **Upload Bytes Directly to R2:** `PUT <uploadUrl>` with exact `uploadHeaders`.

3. **Bind to a Record (Commit):** Include `{ "$asset": "ast_01J9X..." }` anywhere in a `create` or `update` document payload (including inside arrays).
   - Before opening `transactionSync()`, `DatabaseDO` verifies the object exists and its byte size matches (`AssetStore.head`, with the object's key when it has one).
   - Inside `transactionSync()`: writes the record, transitions `_assets.status = 'committed'`, increments `ref_count`, decrements any replaced asset's `ref_count`, and meters `asset.ingress_bytes` + storage delta.

### Mode B: Single-Step Proxy Upload (Small Artifacts `< 1 MiB`)
Designed for runtime agents and MCP tool workflows uploading small artifacts (JSON outputs, screenshots, patches) in one round-trip:

- `POST /v1/orgs/:org/dbs/:db/assets/upload` (raw bytes or `multipart/form-data`, max **1,048,576 bytes**; larger payloads fail with `ASSET_TOO_LARGE` and hint Mode A).
- The Worker hands the bytes to `DatabaseDO.uploadSmallAsset`, which stores the object (under its key, for an encrypting database), records the verified staging row, and returns `{ assetId, status: "staged_verified", sizeBytes, sha256 }` ready to bind to any record. The inline MCP upload (`assets_upload` with `contentBase64`) and partial text edits (`assets_edit`) write through the same path.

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

- Download URLs are valid for **15 minutes**: presigned R2 GETs via `aws4fetch` when credentials are configured and the object is stored without a customer key, otherwise Worker-signed `GET /v1/assets/get/:token` URLs. The Worker serves those with the object's `Content-Type`, `ETag`, `Last-Modified`, `Accept-Ranges`, single `Range` requests (`206`, or `416` with `Content-Range: bytes */<size>` for a range starting at or beyond the end) and conditional requests, evaluated in HTTP's order (`If-Match` / `If-Unmodified-Since` failing: `412`; then `If-None-Match` / `If-Modified-Since`: `304`; then `Range`, honoured with `If-Range` only while its validator still matches: a strong `ETag` or the exact `Last-Modified`, else the whole object with `200`), identically whether or not the object is encrypted. `Cache-Control` is `private, max-age=300` for a plain database and `private, no-cache` for one that encrypts its data, so browsers revalidate every use and revoking its key reaches cached copies too (see `content-cache.ts`; hosted pages and the site preview follow the same rule).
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
  3. objects queued in `_object_deletes` whose grace period has passed (replaced by re-encryption)
  Deletes objects through `AssetStore.delete(keys)` first (deleting needs no key), then deletes the `_assets` rows inside `transactionSync()` and credits back the org's storage usage.

**Rollbacks do not bring files back.** A rollback (`database_rollback`) restores the database's SQLite state as it was at the checkpoint, `_assets` rows included, but not object storage. Asset GC deletes an orphaned file's object one hour (`graceTTL`) after its last reference is removed, so rolling back to a checkpoint from when a record still referenced that file restores the reference and the file's row without its object: downloads of it answer `NOT_FOUND`, and a hosted page backed by it answers `NOT_FOUND` with a hint to publish it again. Within the hour, nothing is lost. Re-upload the file and point the record at the new one. (Objects that re-encryption replaces are covered differently: a checkpoint that could name them is refused, see [encryption](../apps/cloudflare/src/docs/encryption.md).)
