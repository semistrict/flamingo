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
- Larger files (up to **5 GiB**) use a 2-phase presigned upload (`createAssetIntent` → direct `PUT` → attach `{ "$asset": "ast_..." }` to a record).
- Identical content (matching SHA-256 hash) is automatically deduplicated. For a 2-phase upload the hash is the one you declare in `createAssetIntent`; Flamingo does not check it against the bytes you upload.
- An upload URL stores the file once: send the returned `uploadHeaders` exactly (a direct storage URL includes `If-None-Match: *`). Once the file is uploaded, the URL cannot replace it, even before the file is attached to a record; to change a file, upload a new one.
- Unreferenced files are deleted one hour after the last record referencing them stops doing so. A rollback (`database_rollback`) restores records but not files: rolling back past that point brings back a reference to a file that is gone (downloads answer `NOT_FOUND`).

### Files in a database encrypted with your organization's key

A database whose data your own KMS key protects ([encryption](/docs/encryption)) also stores its files under that key: each file gets its own key, derived from the database's data key, and object storage cannot return a file's contents without it. This covers every file (uploaded, awaiting commit, or unreferenced), hosted page files, and the console's preview image of the site.

- Uploads and downloads go through Flamingo instead of straight to object storage (a direct URL would hand out the file's key). The URLs you get look the same and are used the same way; downloads support `Range` (with `If-Range`) and conditional (`If-None-Match`, `If-Match`) requests as before.
- Files are limited to **100 MB** (100,000,000 bytes), the largest request body the hosting platform accepts on every plan. A larger `createAssetIntent` fails up front with `ASSET_TOO_LARGE`.
- Once access to your key is revoked, downloads, uploads and pages fail with `ENCRYPTION_KEY_ACCESS_DENIED` and serve nothing. Browsers are told to check back on every use (`Cache-Control: private, no-cache`; a page that asks for `no-store` keeps it), so no cached copy outlives the revocation; the `ETag` keeps that check cheap (`304`).
- File names in storage (which contain the organization, database and file ids), sizes, content types and SHA-256 hashes stay readable.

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
