# Assets (Object Storage on R2)

Flamingo models binary files as **first-class document fields** (`{ "$asset": "ast_..." }`) backed by **Cloudflare R2** (S3-compatible via `aws4fetch` for future self-host portability). Assets inherit their owning record's Security Rules permissions and are automatically garbage-collected when unreferenced.

## Object Key Layout

```
orgs/{orgId}/dbs/{databaseId}/assets/{assetId}            stored without a customer key
orgs/{orgId}/dbs/{databaseId}/assets/{assetId}.{keyId}    stored under a key derived from data key {keyId}
site-previews/{orgId}/{databaseId}.png                    the console's screenshot of the database's site
site-previews/{orgId}/{databaseId}.{keyId}.png
```

Every file has its own object: nothing is shared between files, so no upload can stand in for another file's bytes.

## One Storage Seam

Every read, write, head and delete of an object a database owns (its files in every state, which include hosted page files, and its site preview) goes through the `AssetStore` adapter (`packages/core/src/adapters.ts`; `R2AssetStore` in `apps/cloudflare/src/asset-store.ts`). Each call names a `StoredObjectRef` (`{ objectKey, encryption }`), and `encryption` is never optional: a caller states `null` for an object stored without a customer key. `DatabaseObjects` (`apps/cloudflare/src/dos/database-objects.ts`) decides every object's name and key; the Worker gets a ref from the owning `DatabaseDO` over Workers RPC at request time and never derives a key itself.

Extension bundles (`extensions/...`: content-addressed code shared by every installation) are not database content: `extensions.ts` reads and writes them directly, unencrypted.

## Encryption Under the Database's Key

A database that encrypts its data ([encryption](../apps/cloudflare/src/docs/encryption.md): its data key is wrapped by the organization's own KMS key) stores every new object with an R2 **customer-supplied key** (SSE-C, `ssecKey` on the binding). Each object's key is `HMAC-SHA-256(assets subkey of data key K, "flamingo-object-v1\0" + objectKey)`: unique to the object, so one object's key opens nothing else, and derivable only with the data key.

- `_assets.object_key_id` records the data key an object is stored under (`NULL`: stored without a customer key). Plaintext objects, objects under older data keys and current ones coexist; every read dispatches on its row.
- R2 keeps only the key's MD5 and returns nothing without the key. R2's `head()` takes no key, so the metadata of an encrypted object is read with a keyed `get()` whose body is discarded.
- **No presigned URLs**: a presigned R2 URL would have to carry the object's key to the browser. An encrypting database always mints Worker-signed URLs (below), for uploads and downloads, whatever credentials are configured. The sealed tokens name the database and the object, never a key.
- **Revocation**: every Worker-signed request asks the owning `DatabaseDO` (`assetObject`) for the object's ref, and every `DatabaseDO` entry first makes its data keys usable. Once the customer key is revoked (within the 5-minute revalidation window) downloads, uploads, page serving and previews fail with `ENCRYPTION_KEY_ACCESS_DENIED` (or `ENCRYPTION_KEY_UNAVAILABLE`) in the canonical envelope, and nothing is served.
- **Size limit**: the same 5 GiB (`MAX_ASSET_BYTES`) as every database. Uploads pass through the Worker, where one request is bounded by the zone plan's request body limit (100 MB on Free and Pro), so a file larger than one part (32 MiB) is uploaded in parts ([Mode C](#mode-c-multipart-upload-through-the-worker-files-larger-than-one-part)), each part sent with the object's key.
- **Copies** (clone, template): the source hands the copy a ref with its key; the copy streams the object into its own storage under its own key (or without one, if it does not encrypt).
- **Turning it on** for a database that already has files: the `encrypt_data` alarm task, after the rows, copies each plaintext object to an encrypted one (`{assetId}.{keyId}`), switches the row in one transaction, and queues the old object in `_object_deletes` (deleted after a 15-minute grace period, so direct presigned URLs issued earlier stay valid until they expire, or 1 hour for a file still awaiting its upload, so a direct upload URL minted earlier cannot leave plaintext behind). Worker-signed URL tokens name the file (`asset` id), not the object, so the Worker resolves the file's current object at request time: download and upload URLs issued before the switch keep working against the encrypted object. An upload already streaming to the old name when the row switches is discarded (`assetUploadStored` deletes it) and answered `VERSION_CONFLICT` (`details.reason: "upload_target_moved"`). A multipart upload of a file awaiting its upload cannot follow it (its parts are under the old name): the switch marks it moved and aborts it in storage (discarding its parts; a failed abort is retried by asset GC), and every later part, completion or abort request for it is answered `VERSION_CONFLICT` (`upload_target_moved`), so the client creates a new intent. Interrupting at any point loses nothing: before the switch the old object is still in use (the copy is rewritten next time), after it the deletion is queued durably. The plaintext site preview is deleted last, and rendered again (encrypted) when next shown. `org_encryption_get` counts each file still to re-encrypt in `remainingRows`.
- **What stays visible** in object storage: object names (org, database and asset ids, and the data key id), sizes, content types and upload times. `_assets.sha256` stays readable in the database: only ever computed by Flamingo from the bytes (see [below](#automatic-presigned-get-expansion-on-read)).

## Upload Modes

Every file is limited to **5 GiB** (`MAX_ASSET_BYTES`, `packages/protocol/src/limits.ts`): a larger intent fails up front with `ASSET_TOO_LARGE`.

| Mode | When | Requests |
| :--- | :--- | :--- |
| A, direct | presigning credentials configured and the database does not encrypt its data | one `PUT` straight to R2 (up to 5 GiB) |
| A, through the Worker | otherwise, up to one part (32 MiB) | one Worker-signed `PUT` |
| C, multipart through the Worker | otherwise, larger than one part | one Worker-signed `PUT` per part, then `POST` to complete |
| B, proxy | `< 1 MiB` | one `POST` with the bytes |

### Mode A: Two-Phase Upload (Default)
Used by browsers, `@flamingo/client`, and agents handling files ≥ 1 MiB. With a direct presigned URL the bytes never pass through Worker or DO memory; a Worker-signed upload streams them through the Worker into R2.

1. **Create Upload Intent:** `POST /v1/orgs/:org/dbs/:db/assets/intents`
   ```json
   {
     "filename": "report.pdf",
     "mimeType": "application/pdf",
     "sizeBytes": 4194304
   }
   ```
   - `DatabaseDO` checks org/database storage quota lease, inserts a `staging` row in `_assets` (`expires_at = now + 15m`), arms the GC alarm, and mints an upload URL for the declared size and type that can only **create** the file's object, never replace it: a SigV4 presigned R2 `PUT` carrying a signed `If-None-Match: *` (a repeat gets `412 PreconditionFailed`; `Content-Type` and `Content-Length` are sent but not signed, and the commit checks the size) via **`aws4fetch`** when R2 S3 credentials are configured and the database does not encrypt its data, otherwise a Worker-signed `PUT /v1/assets/put/:token` (the Worker streams the body into R2 only while the file awaits its upload, create-only as well, under the object's key for an encrypting database; a repeat fails with `NOT_FOUND`, a body of another size with `INVALID_QUERY` (`details.reason: "body_size_mismatch"`), a storage failure with the retryable `INTERNAL_ERROR` (`storage_failed`)).
   - **A file's bytes are written once.** The commit below verifies the object (its size, and a hosted page's HTML), so no upload URL may change it afterwards: a repeated `PUT` of the same URL, even one that passed the "awaiting its upload" check just before the record committed, cannot replace what is stored. To change a file, upload a new one. A browser uploading directly to R2 needs the bucket's CORS policy to allow the `If-None-Match` request header.
   - A Worker-signed upload larger than one part gets a `multipart` description instead of `uploadUrl` ([Mode C](#mode-c-multipart-upload-through-the-worker-files-larger-than-one-part)).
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
     *(Every intent is a new file with its own object. An intent takes no hash: an earlier `sha256` field is ignored.)*

2. **Upload Bytes Directly to R2:** `PUT <uploadUrl>` with exact `uploadHeaders`.

3. **Bind to a Record (Commit):** Include `{ "$asset": "ast_01J9X..." }` anywhere in a `create` or `update` document payload (including inside arrays).
   - Before opening `transactionSync()`, `DatabaseDO` verifies the object exists and its byte size matches (`AssetStore.head`, with the object's key when it has one).
   - Inside `transactionSync()`: writes the record, transitions `_assets.status = 'committed'`, increments `ref_count`, decrements any replaced asset's `ref_count`, and meters `asset.ingress_bytes` + storage delta.

### Mode C: Multipart Upload Through the Worker (Files Larger Than One Part)
A file that uploads through the Worker (its database encrypts its data, or the deployment has no presigning credentials) and is larger than one part (`UPLOAD_PART_BYTES`, 32 MiB, `apps/cloudflare/src/asset-urls.ts`) is uploaded in parts, since one request through the Worker is bounded by the zone plan's request body limit (100 MB on Free and Pro, 200 MB on Business). 32 MiB is a third of the smallest, well above R2's 5 MiB minimum part size, and puts a 5 GiB file at 160 parts (R2 allows 10,000). The client needs nothing but the intent:

```json
{
  "assetId": "ast_01J9X...",
  "status": "staging",
  "expiresAt": "2026-12-04T23:54:00.000Z",
  "multipart": {
    "partSizeBytes": 33554432,
    "parts": [
      { "partNumber": 1, "sizeBytes": 33554432, "url": "https://<origin>/v1/assets/part/<token>", "headers": { "Content-Length": "33554432" } },
      { "partNumber": 2, "sizeBytes": 33554432, "url": "https://<origin>/v1/assets/part/<token>", "headers": { "Content-Length": "33554432" } },
      { "partNumber": 3, "sizeBytes": 8388608, "url": "https://<origin>/v1/assets/part/<token>", "headers": { "Content-Length": "8388608" } }
    ],
    "complete": { "method": "POST", "url": "https://<origin>/v1/assets/multipart/<token>" },
    "abort": { "method": "DELETE", "url": "https://<origin>/v1/assets/multipart/<token>" }
  }
}
```

1. **Parts:** `PUT` part `n` (the file's bytes from `(n - 1) * partSizeBytes`, exactly `sizeBytes` of them) to its `url`. Parts go in any order and concurrently; a part sent again replaces it (a failed part is simply retried). Each part URL's token (sealed, purpose `asset-upload-part`) binds the organization, database, asset id, the upload (Flamingo's `upl_...` id, never the storage's), the part number and its exact size; a body of another size stores nothing and fails with `INVALID_QUERY` (`details.reason: "part_size_mismatch"`; `AssetStore` writes count a streamed body's bytes and throw `ObjectBodySizeError` for exactly this case), a part number the file does not have with `unknown_part`. Any other storage failure stores nothing and is answered `INTERNAL_ERROR` (`500`, retryable, `details.reason: "storage_failed"`): the client sends that part again, and every accepted part is kept. A storage upload that no longer exists is answered `NOT_FOUND`. The Worker asks the owning `DatabaseDO` (`assetUploadPart`) where the part goes and under which key (so revoking the key stops parts at once), streams the body into R2 (`AssetStore.uploadPart`, with the object's key on every part), then reports the part's entity tag (`assetUploadPartStored`).
2. **Complete:** `POST` to `complete.url` (token purpose `asset-multipart`: organization, database, asset id, upload). `DatabaseDO` checks that every part is there with its exact size and that they add up to the declared size (else `ASSET_NOT_UPLOADED`, `details.reason: "parts_missing"`, `details.missingParts`), has R2 assemble them (`AssetStore.completeMultipartUpload`), and answers `{ assetId, status: "staging", sizeBytes }`. The file then awaits its commit exactly as after a single-request upload (step 3 of Mode A).
3. **Abort:** `DELETE` to `abort.url` removes the file at once (one transaction marks the upload `aborting`), then aborts the storage upload (`AssetStore.abortMultipartUpload`, discarding its parts) and only then deletes the file's object, in case an interrupted completion assembled it. Asked again, it answers the same; a storage step that fails is retried by asset GC, the upload's row naming what is left until it is done. An upload that moved answers `VERSION_CONFLICT` (`upload_target_moved`).

- **State** lives in `DatabaseDO` with the file's row (`dos/asset-uploads.ts`): `_asset_uploads` (the storage's upload id, the object it assembles, the part size, `open` or `moved`) and `_asset_upload_parts` (each received part's number, size and entity tag), written in `transactionSync()`; every R2 call happens outside a transaction.
- **Written once:** completing removes the upload's rows, so a late part, a second completion, an abort or any request once the file is committed fails with `NOT_FOUND`, and storage refuses a part or completion for an upload that is no longer in progress. The single-request `PUT` path refuses a file uploaded in parts. A completion that loses a race (the file moved, expired or was aborted while R2 assembled it) deletes the assembled object and fails.
- **Interrupted completion:** R2 assembling the object and the transaction recording it are separate steps. If the object restarts between them the upload still looks open: a retried completion finds the storage upload gone and the object there with the file's exact size (only this upload writes the file's object), and completes with it; an abort deletes it (above); a record committing the file verifies it and ends the upload. No object is ever left that no row or queued deletion names.
- **Expiry:** the URLs and the file's staging row live 15 minutes plus 1 minute per part beyond the first (about 3 hours for 5 GiB, a sustained rate of at least about 0.5 MB/s). An upload left unfinished is aborted with its file by asset GC when the intent expires.
- **Clients:** `uploadIntentBody` (`packages/protocol/src/asset-upload.ts`) carries out any intent; `@flamingo/client`, the hosted-site shell (`createSiteClient()`) and the `flamingo` CLI use it. It sends 4 parts at a time, retries a part up to 3 times when its request fails in a way that may pass (network error, `408`, `429`, `5xx`, which includes `storage_failed`; never a `4xx` such as `part_size_mismatch`), aborts the upload when one cannot be sent, and reads a `Blob` (a browser `File`, or a local file the CLI opens with `openAsBlob`) part by part.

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
- `sha256` is the SHA-256 Flamingo computed from the bytes it stored: for a single-request upload (proxy, or a Worker-signed `PUT`, digested as it streams through), an edit, or a copy. It is `null` when the whole file never passed through Flamingo in one piece (an upload in parts, or a direct presigned `PUT`, or a file stored before hashes were only ever computed). It is never a value a client declared.
- Asset read authorization is strictly derived from record read authorization; unreferenced or unauthorized assets never receive a signed GET URL.

## Reference Counting & Orphan Garbage Collection

`_assets` tracks `status` (`staging` | `committed` | `orphan`), `ref_count`, `expires_at`, and `orphan_since`:

- Record creation referencing `ast_X`: `ref_count += 1`.
- Record update replacing `ast_X` with `ast_Y` (or removing `ast_X`): `ast_Y.ref_count += 1`, `ast_X.ref_count -= 1`.
- Record deletion (including `$ref` cascade deletes): decrements `ref_count` for all assets in the deleted record.
- When `ref_count` reaches `0`: `status = 'orphan'`, `orphan_since = now()`, and the DO alarm is armed for the end of the file's retention: `now() + ASSET_ORPHAN_RETENTION_MS`, the whole **restore window** (`RESTORE_WINDOW_MS`, 30 days, `packages/protocol/src/restore-window.ts`). A record referencing the file again makes it `committed` once more.
- `DatabaseDO.alarm()` runs asset GC (`runAssetGc`), which collects:
  1. `status IN ('staging', 'staged_verified') AND expires_at <= now()` (an upload no record committed)
  2. `status = 'orphan' AND orphan_since <= now() - ASSET_ORPHAN_RETENTION_MS`

  **It claims what it deletes.** One `transactionSync()` decides, at that moment, which files are still collectable (at most 500 per run), removes their rows and queues their objects in `_object_deletes` (an unfinished multipart upload's object through its `aborting` upload row instead, which aborts the storage upload before deleting the object). Only then is storage touched, from the durable queue (`AssetStore.abortMultipartUpload`, `AssetStore.delete`; neither needs a key), along with what re-encryption queued (its grace period passed) and aborts still to succeed. A record referencing a file while GC waits on storage makes it `committed` again, so it is not claimed and keeps its bytes; a write referencing a file GC has already claimed is refused (`ASSET_NOT_UPLOADED`), so no record ever names a deleted file.

**Rollbacks find their files.** A rollback (`database_rollback`) restores the database's SQLite state as it was at the checkpoint, `_assets` rows included, but not object storage, and it reaches back the restore window at most (an older checkpoint is refused: `INVALID_QUERY`, `details.reason: "checkpoint_expired"`). Every object a record of a restorable checkpoint can reference is kept for that long (the invariant and how each deletion keeps to it are stated in `apps/cloudflare/src/dos/database-objects.ts`): an orphaned file keeps its row and object for the whole window after its last reference went, so rolling back to a checkpoint from when a record still referenced it brings back the reference and a file that is still there. Files never committed to a record (expired intents, aborted uploads) are not restorable content and go when they expire. Objects that re-encryption replaces are named only by checkpoints that cannot be restored (see [encryption](../apps/cloudflare/src/docs/encryption.md)). Should a restored record still reference a file whose object is gone (e.g. deleted from the bucket by hand), downloads of it answer `NOT_FOUND`, and a hosted page backed by it answers `NOT_FOUND` with a hint to publish it again, never an internal error.
