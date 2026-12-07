# Assets & Partial Text Edits

Flamingo models binary and text files as first-class document fields (`{ "$asset": "ast_..." }`). Files inherit the access control of the records that reference them and are automatically cleaned up once no record references them.

## Uploading Assets

### 1. From `@flamingo/client`

Pass `Asset.fromFile()` or `Asset.fromBytes()` directly inside any `create()` or `update()` payload — the SDK handles upload and commits the `{ "$asset": "ast_..." }` pointer automatically:

```ts
import { Asset } from "@flamingo/client";

await db.collection("posts").create({
  title: "Product Screenshot",
  cover: Asset.fromFile(file),
});
```

- Files under **1 MiB** upload in a single request (`POST /v1/orgs/:orgId/dbs/:dbId/assets/upload`).
- Larger files (up to **5 GiB**, in every database) use a 2-phase upload: `createAssetIntent`, then the upload it describes (one `PUT`, or the file in parts, below), then attach `{ "$asset": "ast_..." }` to a record. The SDK does all of it for you, and reads a `File` or `Blob` part by part instead of loading it into memory.
- Every upload is a file of its own, even when its content matches another file's.
- An intent describes the upload one of two ways. With `uploadUrl`, `PUT` the whole file there. With `multipart` instead (a file larger than 32 MiB whose upload goes through Flamingo: always in a database encrypted with your organization's key), upload it in parts, as in the example below. Either way the intent is all you need.
- An upload URL stores the file once: send the returned `uploadHeaders` exactly (a direct storage URL includes `If-None-Match: *`). Once the file is uploaded, the URL cannot replace it, even before the file is attached to a record; to change a file, upload a new one.
- Unreferenced files are kept for **30 days** after the last record referencing them stops doing so, then deleted. That is as far back as a rollback (`database_rollback`) reaches, so rolling a database back never brings back a record whose file is gone. (A file you upload but never attach to a record is discarded when its upload URL expires.)

### Uploading in parts

A `multipart` intent lists every part with its exact size and its own signed URL, plus one URL to complete the upload and the same URL to abort it:

```json
{
  "assetId": "ast_01J...",
  "status": "staging",
  "expiresAt": "2026-12-05T04:10:00.000Z",
  "multipart": {
    "partSizeBytes": 33554432,
    "parts": [
      { "partNumber": 1, "sizeBytes": 33554432, "url": "https://.../v1/assets/part/...", "headers": { "Content-Length": "33554432" } },
      { "partNumber": 2, "sizeBytes": 12582912, "url": "https://.../v1/assets/part/...", "headers": { "Content-Length": "12582912" } }
    ],
    "complete": { "method": "POST", "url": "https://.../v1/assets/multipart/..." },
    "abort": { "method": "DELETE", "url": "https://.../v1/assets/multipart/..." }
  }
}
```

```ts
const { multipart } = intent;
for (const part of multipart.parts) {
  const start = (part.partNumber - 1) * multipart.partSizeBytes;
  const res = await fetch(part.url, { method: "PUT", headers: part.headers, body: file.slice(start, start + part.sizeBytes) });
  if (!res.ok) throw new Error(`part ${part.partNumber}: HTTP ${res.status}`);
}
await fetch(multipart.complete.url, { method: multipart.complete.method });
```

- Parts can be sent in any order and several at once; sending a part again replaces it, so a part whose request failed is simply retried. A part of the wrong size is refused (`INVALID_QUERY`, `details.reason: "part_size_mismatch"`); a part storage failed to store answers `500` (`INTERNAL_ERROR`, `details.reason: "storage_failed"`): send that part again, the others are kept.
- Completing checks that every part arrived (otherwise `ASSET_NOT_UPLOADED` with `details.missingParts`). Then attach the file to a record as usual. Once completed, nothing can change the file: more parts or completions answer `NOT_FOUND`.
- `DELETE` the abort URL to give up; an unfinished upload is also discarded when its URLs expire (15 minutes, plus a minute per part beyond the first).
- If the database starts encrypting its data while you upload, the upload is discarded and its requests answer `VERSION_CONFLICT` (`details.reason: "upload_target_moved"`): create a new intent and upload again.
- `@flamingo/client`, hosted pages (`createSiteClient()`) and `flamingo assets put` do all of this for you: 4 parts at a time, a failed part retried up to 3 times, the upload aborted if a part cannot be sent.

### Files in a database encrypted with your organization's key

A database whose data your own KMS key protects ([encryption](/docs/encryption)) also stores its files under that key: each file gets its own key, derived from the database's data key, and object storage cannot return a file's contents without it. This covers every file (uploaded, awaiting commit, or unreferenced), hosted page files, and the console's preview image of the site.

- Uploads and downloads go through Flamingo instead of straight to object storage (a direct URL would hand out the file's key). The URLs you get look the same and are used the same way; downloads support `Range` (with `If-Range`) and conditional (`If-None-Match`, `If-Match`) requests as before.
- Files can be up to **5 GiB**, as in any database. Since one request through Flamingo is limited by the hosting platform (100 MB on some plans), a file larger than 32 MiB is uploaded [in parts](#uploading-in-parts), each sent with the file's key.
- Once access to your key is revoked, downloads, uploads and pages fail with `ENCRYPTION_KEY_ACCESS_DENIED` and serve nothing. Browsers are told to check back on every use (`Cache-Control: private, no-cache`; a page that asks for `no-store` keeps it), so no cached copy outlives the revocation; the `ETag` keeps that check cheap (`304`).
- File names in storage (which contain the organization, database and file ids), sizes and content types stay readable, and so do the SHA-256 hashes Flamingo computed of files.

### 2. Automatic Signed Download URLs

When you read or query a record containing `{ "$asset": "ast_..." }` (after Security Rules checks), Flamingo automatically expands it with a short-lived signed download URL:

```json
{
  "$asset": "ast_01J...",
  "url": "https://...",
  "expiresAt": "2026-12-05T02:00:00.000Z",
  "sizeBytes": 48210,
  "mimeType": "image/png",
  "sha256": "e3b0c44..."
}
```

`sha256` is the SHA-256 of the file's bytes as Flamingo computed it when they passed through it in one request (an upload under 1 MiB, an upload URL used with a single `PUT` through Flamingo, an edit, a copy). It is `null` for a file uploaded in parts or straight to object storage. It is never a value a client declared.

## Atomic Partial Edits on Text Assets

For large text files stored as `$asset` values (such as JS bundles, HTML, CSS, Markdown, JSON, YAML, or SVG up to **5 MiB**), you can search, slice, and apply atomic find/replace edits without downloading and re-uploading the entire file.

### Read a Line Range or Search Matches

```ts
const slice = await db.readAssetText({
  path: "flamingo:pages/pg_app",
  field: "asset",
  query: "Welcome",
  startLine: 1,
  endLine: 80,
});
```

### Apply Atomic Find/Replace Edits

```ts
const result = await db.editAsset({
  path: "flamingo:pages/pg_app",
  field: "asset",
  edits: [
    { target: "const title = 'Draft';", replacement: "const title = 'Live';" },
    { target: "TODO", replacement: "DONE", replaceAll: true },
  ],
  ifVersion: 4,
});
```

- **Strict uniqueness by default:** If `target` matches more than one occurrence and `replaceAll: true` is **not** set, the edit fails cleanly without modifying the record.
- **All-or-nothing:** Every edit is validated for existence, uniqueness, and non-overlap before writing the new asset version and bumping the record's `version`.
- **Available everywhere:** Use `db.readAssetText()` / `db.editAsset()` in `@flamingo/client`, `assets_read_text` / `assets_edit` over MCP, or the **Find & Replace** modal in the Database Inspector.
