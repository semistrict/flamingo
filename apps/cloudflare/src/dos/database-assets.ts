import {
  createId,
  EditRecordAssetInputSchema,
  FlamingoError,
  MAX_PROXY_ASSET_BYTES,
  parseDocumentPath,
  ReadRecordAssetInputSchema,
  RESTORE_WINDOW_MS,
  type AssetIntentRequest,
  type AssetIntentResponse,
  type AuthContext,
  type DatabaseCopyAsset,
  type EditRecordAssetInput,
  type EditRecordAssetResult,
  type ExpandedAsset,
  type ReadRecordAssetInput,
  type ReadRecordAssetResult,
  type RecordEnvelope,
  type StoredObjectRef,
  type UsageMetric,
} from "@flamingo/protocol";
import {
  applyAssetTextEdits,
  buildAssetFieldUpdatePatch,
  expandAssetsInData,
  extractAssetIds,
  getAssetIdAtField,
  isAuthenticatedOrgMember,
  isEditableTextMime,
  MAX_EDITABLE_ASSET_BYTES,
  readAssetTextSlice,
  sha256Hex,
  type DatabaseRules,
} from "@flamingo/core";
import { notAwaitingUploadError, uploadTargetMovedError, type AssetTarget } from "../asset-urls.ts";
import { contentCacheControl } from "../content-cache.ts";
import type { UploadTarget } from "./asset-uploads.ts";
import type { ColumnCodec, DataCodec } from "./data-codec.ts";
import type { CopyAssetSource } from "./database-copy.ts";
import type { AssetObjectRow, DatabaseObjects, NewObject } from "./database-objects.ts";
import type { PlainRecordRow } from "./record-store.ts";

export const ASSET_TABLES_SQL = `
  CREATE TABLE IF NOT EXISTS _assets (
    id TEXT PRIMARY KEY,
    object_key TEXT NOT NULL UNIQUE,
    object_key_id TEXT,
    uploaded_at INTEGER,
    status TEXT NOT NULL,
    filename TEXT NOT NULL,
    mime_type TEXT NOT NULL,
    size_bytes INTEGER NOT NULL,
    sha256 TEXT,
    ref_count INTEGER NOT NULL DEFAULT 0,
    expires_at INTEGER,
    orphan_since INTEGER,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_assets_gc ON _assets (status, expires_at, orphan_since);
`;

const ASSET_STAGING_TTL_MS = 15 * 60 * 1000;
/**
 * How long an orphaned file (no record references it any longer) keeps its row and object before
 * asset GC removes them: the whole restore window, so rolling back to any checkpoint that can still
 * be restored, from when a record referenced the file, brings back a file that is still there.
 */
const ASSET_ORPHAN_RETENTION_MS = RESTORE_WINDOW_MS;
/** Files asset GC claims per run at most (a full batch runs it again at once). */
const ASSET_GC_BATCH = 500;
/** Set once `_assets.sha256` holds only hashes Flamingo computed (`forgetDeclaredHashesSync`). */
const ASSET_HASHES_COMPUTED_META = "asset_sha256_computed_only";

export interface DatabaseAssetsMeta {
  orgId: string;
  databaseId: string;
}

export interface RecentAssetSummary {
  id: string;
  filename: string;
  mimeType: string;
  sizeBytes: number;
  status: string;
  refCount: number;
  createdAt: number;
}

export interface DatabaseAssetsDependencies {
  /** Durable Object SQLite & transaction primitives only (never full ctx or DatabaseDO). */
  sql: SqlStorage;
  transactionSync<T>(fn: () => T): T;
  /** Object-storage sub-store for naming, per-object SSE-C keys, multipart uploads, and durable deletes. */
  objects: DatabaseObjects;
  /** Data codec for `_assets.filename` (reads plain text and legacy sealed BLOBs). */
  codec: Pick<DataCodec, "column">;
  /** Public origin fallback for Worker-signed upload/download URLs. */
  publicOrigin(): string | undefined;
  /** Narrow metadata accessors for one-time asset migrations. */
  meta: {
    get(key: string): string | null;
    set(key: string, value: string): void;
  };
  /** Schedule the `asset_gc` alarm task at `runAt`. */
  scheduleAssetGcSync(runAt: number): void;
  /** Narrow DatabaseDO metadata, auth, rules, record, quota, and page-validation callbacks. */
  assertInitialized(): void;
  assertOrg(auth: AuthContext): DatabaseAssetsMeta;
  hydrateAuth(auth: AuthContext): AuthContext;
  ensureQuota(meta: DatabaseAssetsMeta, neededOps: number): Promise<void>;
  chargeUsageSync(auth: AuthContext, metric: UsageMetric, units: number, deductFromOpLease?: boolean): number;
  rules(): DatabaseRules;
  getRecordSync(docPath: string): RecordEnvelope | null;
  updateRecord(
    auth: AuthContext,
    rawPath: string,
    patch: Record<string, unknown>,
    opts?: { ifVersion?: number; ignoreHtmlErrors?: boolean },
  ): Promise<RecordEnvelope>;
  validatePageHtmlIfNeeded(
    collectionPath: string,
    data: Record<string, unknown>,
    opts?: { ignoreHtmlErrors?: boolean; assetText?: string; mimeType?: string },
  ): Promise<void>;
}

/** Staging files costs storage: only signed-in org members whose credential carries `assets:write`. */
function assertCanStageAssets(auth: AuthContext): void {
  if (!isAuthenticatedOrgMember(auth)) {
    throw new FlamingoError("UNAUTHENTICATED", "Sign in as a member of this organization to upload files.");
  }
  if (!auth.scopes.includes("*") && !auth.scopes.includes("assets:write")) {
    throw new FlamingoError("FORBIDDEN_SCOPE", "This token lacks the 'assets:write' scope.", {
      details: { requiredScope: "assets:write" },
    });
  }
}

/**
 * Assets, upload/download intents, text inspection/editing, ref-counting, and orphan GC sub-store
 * for `DatabaseDO`: owns `_assets` table state while delegating object naming, per-object SSE-C
 * encryption keys, multipart upload sessions, and durable R2 deletion to {@link DatabaseObjects}.
 */
export class DatabaseAssetsStore {
  private readonly assetFilename: ColumnCodec;

  constructor(private readonly deps: DatabaseAssetsDependencies) {
    this.assetFilename = deps.codec.column("_assets", "filename");
  }

  /* ----------------------------- Schema Migrations, Copy & Purge ----------------------------- */

  /**
   * `_assets.sha256` holds only hashes Flamingo computed from the bytes (see `ExpandedAsset.sha256`).
   * Earlier versions also stored the hash an upload intent declared, unchecked, and de-duplicated
   * intents on it (through `idx_assets_sha`); no row tells such a value apart from a computed one,
   * so every stored hash is forgotten once (a computed one is computed again with the file's next
   * version). Schema setup: runs in the constructor.
   */
  forgetDeclaredHashesSync(): void {
    if (this.deps.meta.get(ASSET_HASHES_COMPUTED_META) !== null) return;
    this.deps.sql.exec("DROP INDEX IF EXISTS idx_assets_sha");
    this.deps.sql.exec("UPDATE _assets SET sha256 = NULL WHERE sha256 IS NOT NULL");
    this.deps.meta.set(ASSET_HASHES_COMPUTED_META, "1");
  }

  /** Source handle for `readCopyPage` when exporting this database's referenced files. */
  copySource(): CopyAssetSource {
    return {
      sql: this.deps.sql,
      filenames: this.assetFilename,
      objects: this.deps.objects,
    };
  }

  /**
   * Copy a source file into this database's storage and register it, unreferenced until written:
   * read with the source's key, written under this database's.
   */
  async copyAsset(asset: DatabaseCopyAsset): Promise<void> {
    const source = await this.deps.objects.store.get(asset.object);
    if (!source?.body) {
      throw new FlamingoError("NOT_FOUND", `File '${asset.id}' (${asset.filename}) is missing from storage.`);
    }
    const target = await this.deps.objects.newAsset(asset.id);
    // Stream the object (files may be far larger than the Worker's memory).
    await this.deps.objects.store.put(target.ref, source.body, { contentType: asset.mimeType, sizeBytes: source.sizeBytes });
    this.deps.transactionSync(() =>
      this.insertAssetSync({
        id: asset.id,
        object: target,
        status: "committed",
        filename: asset.filename,
        mimeType: asset.mimeType,
        sizeBytes: asset.sizeBytes,
        sha256: asset.sha256,
        expiresAt: null,
      }),
    );
  }

  /**
   * Delete every asset object, queued delete, and in-flight multipart upload owned by this database,
   * then clear `_assets` and `_object_deletes`. Used only when purging an entire database.
   */
  async purgeAllAssets(): Promise<void> {
    const keys = [
      ...this.deps.sql
        .exec<{ object_key: string }>("SELECT object_key FROM _assets")
        .toArray()
        .map((r) => r.object_key),
      ...this.deps.objects.queuedDeletesSync(),
      // Aborted uploads still to clean up (their files' rows are gone).
      ...this.deps.objects.uploads.objectKeysSync(),
    ];
    await this.deps.objects.uploads.abortAll();
    for (let i = 0; i < keys.length; i += 1000) await this.deps.objects.store.delete(keys.slice(i, i + 1000));
    this.deps.objects.uploads.clearSync();
    this.deps.sql.exec(`
      DELETE FROM _object_deletes;
      DELETE FROM _assets;
    `);
  }

  /* ----------------------------- Summary & Page Lookups ----------------------------- */

  listRecentAssetsSync(limit = 50): RecentAssetSummary[] {
    return this.deps.sql
      .exec<{
        id: string;
        filename: SqlStorageValue;
        mime_type: string;
        size_bytes: number;
        status: string;
        ref_count: number;
        created_at: number;
      }>(
        "SELECT id, filename, mime_type, size_bytes, status, ref_count, created_at FROM _assets ORDER BY created_at DESC LIMIT ?",
        limit,
      )
      .toArray()
      .map((a) => ({
        id: a.id,
        filename: this.assetFilename.decodeText(a.id, a.filename) ?? "",
        mimeType: a.mime_type,
        sizeBytes: Number(a.size_bytes),
        status: a.status,
        refCount: Number(a.ref_count),
        createdAt: Number(a.created_at),
      }));
  }

  summarizeAssetsSync(): { count: number; totalBytes: number } {
    const assetRow = this.deps.sql
      .exec<{ cnt: number; total_bytes: number }>(
        "SELECT COUNT(*) AS cnt, COALESCE(SUM(size_bytes), 0) AS total_bytes FROM _assets WHERE status != 'deleted'",
      )
      .toArray()[0];
    return {
      count: Number(assetRow?.cnt ?? 0),
      totalBytes: Number(assetRow?.total_bytes ?? 0),
    };
  }

  getAssetMimeTypeSync(assetId: string): string | null {
    const row = this.deps.sql
      .exec<{ mime_type: string }>("SELECT mime_type FROM _assets WHERE id = ?", assetId)
      .toArray()[0];
    return row ? row.mime_type : null;
  }

  async resolveAssetForPage(assetId: string): Promise<{ mimeType: string; object: StoredObjectRef } | null> {
    const row = this.deps.sql
      .exec<AssetObjectRow & { mime_type: string }>(
        "SELECT object_key, object_key_id, mime_type FROM _assets WHERE id = ?",
        assetId,
      )
      .toArray()[0];
    if (!row) return null;
    return {
      mimeType: row.mime_type,
      object: await this.deps.objects.ref(row),
    };
  }

  async readTextIfEditable(assetId: string): Promise<string | null> {
    const row = this.deps.sql
      .exec<AssetObjectRow & { size_bytes: number }>(
        "SELECT object_key, object_key_id, size_bytes FROM _assets WHERE id = ?",
        assetId,
      )
      .toArray()[0];
    if (!row || row.size_bytes > MAX_EDITABLE_ASSET_BYTES) return null;
    return this.deps.objects.readText(row);
  }

  /* ----------------------------- Worker-Signed Object & Multipart Handlers ----------------------------- */

  /**
   * For the Worker serving a Worker-signed URL (`/v1/assets/get|put/...`): how to read (`"read"`)
   * or upload (`"upload"`, only while the file awaits its upload) a file's current object, with its
   * key. The URL names the file, not the object, so it keeps working when the object is renamed
   * (re-encryption). Fails like every entry once the database's key is revoked, so nothing is served.
   */
  async assetObject(
    target: AssetTarget,
    purpose: "read" | "upload",
  ): Promise<{ ref: StoredObjectRef; contentType: string; sizeBytes: number; cacheControl: string }> {
    this.deps.assertInitialized();
    const row = this.assetRowSync(target);
    if (purpose === "upload" && row?.status !== "staging") throw notAwaitingUploadError();
    if (!row) throw new FlamingoError("NOT_FOUND", "File not found.");
    if (purpose === "upload" && this.deps.objects.uploads.hasUploadSync(row.id)) {
      throw new FlamingoError("INVALID_QUERY", "This file is uploaded in parts, not in one request.", {
        details: { assetId: row.id },
        hint: "Upload each part to its URL in the intent's multipart description, then complete the upload.",
      });
    }
    return {
      ref: await this.deps.objects.ref(row),
      contentType: row.mime_type,
      sizeBytes: Number(row.size_bytes),
      cacheControl: contentCacheControl(),
    };
  }

  /**
   * For the Worker, once it has stored an upload where {@link assetObject} told it (`sha256`: of the
   * bytes it stored, computed as they passed through): confirm the file still has its object there.
   * The file may have expired while the upload ran, or moved to another object: then nothing may
   * stay under the name the upload wrote, which no file names, and the client is told to upload again.
   */
  async assetUploadStored(target: AssetTarget, objectKey: string, sha256: string): Promise<void> {
    this.deps.assertInitialized();
    const row = this.assetRowSync(target);
    // Recorded with the check: from here on re-encryption may not treat the file as having no bytes yet.
    if (row && this.deps.objects.noteUploadedSync(row.id, objectKey, sha256)) return;
    // No record references this object (its file still awaited its upload), so no checkpoint's
    // record can either: it is not restorable content.
    if (!this.assetRowSync({ objectKey })) await this.deps.objects.store.delete([objectKey]);
    throw row ? uploadTargetMovedError(row.id) : notAwaitingUploadError();
  }

  /**
   * For the Worker serving a multipart upload's part URL: where the part goes (with the object's
   * key), while the file awaits that upload and the part has that exact size.
   */
  async assetUploadPart(
    target: UploadTarget,
    part: { partNumber: number; sizeBytes: number },
  ): Promise<{ ref: StoredObjectRef; storageUploadId: string }> {
    this.deps.assertInitialized();
    return this.deps.objects.uploads.partTarget(target, part);
  }

  /** For the Worker, once storage took a part (`etag`) or refused it (`null`: no such upload any longer). */
  async assetUploadPartStored(
    target: UploadTarget,
    part: { partNumber: number; sizeBytes: number; etag: string | null },
  ): Promise<void> {
    this.deps.assertInitialized();
    return this.deps.objects.uploads.partStored(target, part);
  }

  /** For the Worker serving a multipart upload's `POST`: assemble its parts into the file. */
  async completeAssetUpload(target: UploadTarget): Promise<{ assetId: string; status: "staging"; sizeBytes: number }> {
    this.deps.assertInitialized();
    return this.deps.objects.uploads.complete(target);
  }

  /** For the Worker serving a multipart upload's `DELETE`: give it up, removing the file. */
  async abortAssetUpload(target: UploadTarget): Promise<{ assetId: string; aborted: true }> {
    this.deps.assertInitialized();
    return this.deps.objects.uploads.abort(target);
  }

  /** For the Worker rendering this database's site preview: where to write it, and under which key. */
  async sitePreviewObject(): Promise<NewObject> {
    this.deps.assertInitialized();
    return this.deps.objects.newSitePreview();
  }

  /**
   * For the Worker serving this database's stored site preview: how to read it, or `null` when it
   * must not be served (not this database's, or a legacy one stored without a customer key).
   */
  async storedSitePreviewObject(stored: { objectKey: string; keyId: string | null }): Promise<StoredObjectRef | null> {
    this.deps.assertInitialized();
    return this.deps.objects.storedSitePreview(stored);
  }

  /* ----------------------------- Upload Intents & Proxy Uploads ----------------------------- */

  async createAssetIntent(
    auth: AuthContext,
    req: AssetIntentRequest,
  ): Promise<AssetIntentResponse> {
    const meta = this.deps.assertOrg(auth);
    assertCanStageAssets(auth);
    this.deps.objects.assertAcceptsSize(req.sizeBytes);
    await this.deps.ensureQuota(meta, 1);

    // Every intent is a new file with its own object: nothing is shared between files.
    const assetId = createId("asset");
    const object = await this.deps.objects.newAsset(assetId);
    const intent = await this.deps.objects.uploadIntent(assetId, object.ref, {
      mimeType: req.mimeType,
      sizeBytes: req.sizeBytes,
      origin: this.deps.publicOrigin(),
    });

    try {
      this.deps.transactionSync(() => {
        this.insertAssetSync({
          id: assetId,
          object,
          status: "staging",
          filename: req.filename,
          mimeType: req.mimeType,
          sizeBytes: req.sizeBytes,
          // Computed if the bytes pass through the Worker in one request (`assetUploadStored`).
          sha256: null,
          // A multipart upload's URLs live longer: the file awaits its upload until they expire.
          expiresAt: Math.max(Date.now() + ASSET_STAGING_TTL_MS, intent.expiresAt),
        });
        if (intent.upload) this.deps.objects.uploads.openSync(assetId, intent.upload);
      });
    } catch (err) {
      // Not registered, so asset GC would never find it: abort the storage upload now.
      if (intent.upload) await this.deps.objects.uploads.discard(intent.upload);
      throw err;
    }

    return { assetId, status: "staging", ...intent.fields };
  }

  /**
   * Store a small file (`< 1 MiB`, uploaded in one request through the Worker) under this
   * database's key and register it, verified and unreferenced until a record points at it.
   */
  async uploadSmallAsset(
    auth: AuthContext,
    input: { filename: string; mimeType: string; bytes: Uint8Array },
  ): Promise<{ assetId: string; status: "staged_verified"; sizeBytes: number; sha256: string }> {
    const meta = this.deps.assertOrg(auth);
    assertCanStageAssets(auth);
    if (input.bytes.byteLength >= MAX_PROXY_ASSET_BYTES) {
      throw new FlamingoError("ASSET_TOO_LARGE", "Single-request uploads are limited to files < 1 MiB.", {
        hint: "Create an upload intent instead (assets_write({ action: 'upload', sizeBytes, ... })), then PUT the file to its uploadUrl.",
      });
    }
    await this.deps.ensureQuota(meta, 1);
    return this.storeVerifiedAsset(auth, { assetId: createId("asset"), ...input });
  }

  /* ----------------------------- Text Asset Inspection & Partial Edits ----------------------------- */

  /** Read a line slice and/or search matches inside a text-based `$asset` field on a record. */
  async readRecordAssetText(
    auth: AuthContext,
    rawInput: ReadRecordAssetInput,
  ): Promise<ReadRecordAssetResult> {
    const meta = this.deps.assertOrg(auth);
    const hydrated = this.deps.hydrateAuth(auth);
    await this.deps.ensureQuota(meta, 1);

    const parsedInput = ReadRecordAssetInputSchema.safeParse(rawInput);
    if (!parsedInput.success) {
      throw new FlamingoError(
        "INVALID_QUERY",
        `Invalid readRecordAssetText input: ${parsedInput.error.issues.map((i) => i.message).join("; ")}`,
      );
    }
    const input = parsedInput.data;
    const parsedPath = parseDocumentPath(input.path);
    const rec = this.deps.getRecordSync(parsedPath.documentPath);
    if (!rec) {
      throw new FlamingoError("NOT_FOUND", `Record '${parsedPath.documentPath}' not found.`);
    }
    this.deps.rules().assertAllowed({ method: "get", path: rec.path, auth: hydrated, resource: rec });

    const assetId = getAssetIdAtField(rec.data, input.field);
    if (!assetId) {
      throw new FlamingoError(
        "INVALID_QUERY",
        `Field '${input.field}' on '${rec.path}' does not hold an accessible { $asset } reference.`,
      );
    }

    const assetRow = this.editableAssetRowSync(assetId);
    if (!assetRow) {
      throw new FlamingoError("NOT_FOUND", `Asset '${assetId}' not found.`);
    }
    if (!isEditableTextMime(assetRow.mime_type)) {
      throw new FlamingoError(
        "INVALID_QUERY",
        `Asset '${assetRow.filename}' (${assetRow.mime_type}) is binary; only text-based assets support text inspection and partial edits.`,
      );
    }
    if (assetRow.size_bytes > MAX_EDITABLE_ASSET_BYTES) {
      throw new FlamingoError(
        "ASSET_TOO_LARGE",
        `Asset '${assetRow.filename}' (${assetRow.size_bytes} bytes) exceeds the 10 MiB limit for partial text operations.`,
      );
    }

    const text = await this.deps.objects.readText(assetRow);
    if (text === null) {
      throw new FlamingoError("NOT_FOUND", `The stored object of asset '${assetId}' is missing.`);
    }
    const slice = readAssetTextSlice(text, {
      startLine: input.startLine,
      endLine: input.endLine,
      query: input.query,
      caseSensitive: input.caseSensitive,
    });

    this.deps.chargeUsageSync(hydrated, "op.read", 1);

    return {
      assetId: assetRow.id,
      filename: assetRow.filename,
      mimeType: assetRow.mime_type,
      sizeBytes: assetRow.size_bytes,
      ...slice,
    };
  }

  /**
   * Atomically apply partial find/replace edits to a text-based `$asset` field on a record,
   * store the edited text as a new file (its own immutable object), and swap `{ $asset }` on the
   * record with Security Rules authorization, version checking, ref-counting, and LiveQuery dispatch.
   */
  async editRecordAsset(
    auth: AuthContext,
    rawInput: EditRecordAssetInput,
  ): Promise<EditRecordAssetResult> {
    const meta = this.deps.assertOrg(auth);
    const hydrated = this.deps.hydrateAuth(auth);
    await this.deps.ensureQuota(meta, 2);

    const parsedInput = EditRecordAssetInputSchema.safeParse(rawInput);
    if (!parsedInput.success) {
      throw new FlamingoError(
        "INVALID_QUERY",
        `Invalid editRecordAsset input: ${parsedInput.error.issues.map((i) => i.message).join("; ")}`,
      );
    }
    const input = parsedInput.data;
    const parsedPath = parseDocumentPath(input.path);

    const existingRec = this.deps.getRecordSync(parsedPath.documentPath);
    if (!existingRec) {
      throw new FlamingoError("NOT_FOUND", `Record '${parsedPath.documentPath}' not found.`);
    }
    if (input.ifVersion !== undefined && existingRec.version !== input.ifVersion) {
      throw new FlamingoError(
        "VERSION_CONFLICT",
        `Version mismatch on '${parsedPath.documentPath}': expected v${input.ifVersion}, found v${existingRec.version}.`,
      );
    }

    // Fail fast before uploading; `updateRecord` re-authorizes with the final document data.
    this.deps.rules().assertAllowed({
      method: "update",
      path: existingRec.path,
      auth: hydrated,
      resource: existingRec,
      requestData: existingRec.data,
    });

    const previousAssetId = getAssetIdAtField(existingRec.data, input.field);
    if (!previousAssetId) {
      throw new FlamingoError(
        "INVALID_QUERY",
        `Field '${input.field}' on '${existingRec.path}' does not hold a { $asset } reference.`,
      );
    }

    const assetRow = this.editableAssetRowSync(previousAssetId);
    if (!assetRow) {
      throw new FlamingoError("NOT_FOUND", `Asset '${previousAssetId}' not found.`);
    }
    if (!isEditableTextMime(assetRow.mime_type)) {
      throw new FlamingoError(
        "INVALID_QUERY",
        `Asset '${assetRow.filename}' (${assetRow.mime_type}) is binary; only text-based assets support partial find/replace edits.`,
      );
    }
    if (assetRow.size_bytes > MAX_EDITABLE_ASSET_BYTES) {
      throw new FlamingoError(
        "ASSET_TOO_LARGE",
        `Asset '${assetRow.filename}' (${assetRow.size_bytes} bytes) exceeds the 10 MiB limit for partial text edits.`,
      );
    }

    const sourceText = await this.deps.objects.readText(assetRow);
    if (sourceText === null) {
      throw new FlamingoError("NOT_FOUND", `The stored object of asset '${previousAssetId}' is missing.`);
    }
    const { content, replacements } = applyAssetTextEdits(sourceText, input.edits);

    // Lint/validate resulting HTML when partially editing a `flamingo:pages` HTML asset
    await this.deps.validatePageHtmlIfNeeded(existingRec.collection, existingRec.data, {
      ignoreHtmlErrors: input.ignoreHtmlErrors,
      assetText: content,
      mimeType: assetRow.mime_type,
    });

    const newBytes = new TextEncoder().encode(content);
    if (newBytes.byteLength > MAX_EDITABLE_ASSET_BYTES) {
      throw new FlamingoError(
        "ASSET_TOO_LARGE",
        `Edited asset (${newBytes.byteLength} bytes) exceeds the 10 MiB partial-edit limit.`,
      );
    }
    // The edited text is a new file with its own object.
    const newAssetId = createId("asset");
    await this.storeVerifiedAsset(hydrated, {
      assetId: newAssetId,
      filename: assetRow.filename,
      mimeType: assetRow.mime_type,
      bytes: newBytes,
    });

    const patch = buildAssetFieldUpdatePatch(existingRec.data, input.field, newAssetId);
    const updatedRecord = await this.deps.updateRecord(auth, existingRec.path, patch, {
      ifVersion: input.ifVersion ?? existingRec.version,
      // Already validated above against `content` (or explicitly overridden by caller)
      ignoreHtmlErrors: true,
    });

    return {
      record: updatedRecord,
      previousAssetId,
      assetId: newAssetId,
      filename: assetRow.filename,
      mimeType: assetRow.mime_type,
      sizeBytes: newBytes.byteLength,
      replacements,
    };
  }

  /* ----------------------------- Record Write Verification, Ref-Counting & Expansion ----------------------------- */

  /** Verify staging assets were uploaded (with the right size) before committing a record write. */
  async verifyStagingAssetsInR2(assetIds: string[]): Promise<void> {
    if (assetIds.length === 0) return;
    for (const assetId of assetIds) {
      const row = this.deps.sql
        .exec<AssetObjectRow & { id: string; status: string; size_bytes: number }>(
          "SELECT id, object_key, object_key_id, status, size_bytes FROM _assets WHERE id = ?",
          assetId,
        )
        .toArray()[0];

      if (!row) {
        throw new FlamingoError("ASSET_NOT_UPLOADED", `Referenced asset '${assetId}' does not exist.`);
      }
      if (row.status === "committed" || row.status === "staged_verified") {
        continue;
      }
      const head = await this.deps.objects.store.head(await this.deps.objects.ref(row));
      if (!head && this.deps.objects.uploads.hasUploadSync(assetId)) {
        throw new FlamingoError("ASSET_NOT_UPLOADED", `Asset '${assetId}' is uploaded in parts, and its upload has not been completed.`, {
          details: { assetId },
          hint: "Upload every part to its URL in the intent's multipart description, then POST to its complete URL before committing.",
        });
      }
      if (!head) {
        throw new FlamingoError(
          "ASSET_NOT_UPLOADED",
          `Asset '${assetId}' has not been uploaded yet.`,
          { details: { assetId } },
        );
      }
      if (head.sizeBytes !== row.size_bytes) {
        throw new FlamingoError(
          "ASSET_NOT_UPLOADED",
          `Asset '${assetId}' size mismatch: expected ${row.size_bytes} bytes, found ${head.sizeBytes}.`,
          { details: { assetId, expectedBytes: row.size_bytes, actualBytes: head.sizeBytes } },
        );
      }
    }
  }

  adjustAssetRefCountsSync(
    auth: AuthContext,
    addedIds: string[],
    removedIds: string[],
  ): void {
    const now = Date.now();
    for (const id of addedIds) {
      const row = this.deps.sql
        .exec<{ status: string; size_bytes: number; ref_count: number }>(
          "SELECT status, size_bytes, ref_count FROM _assets WHERE id = ?",
          id,
        )
        .toArray()[0];
      // Verified before the transaction, and removed since: asset GC claimed it (its upload expired,
      // or its retention as an orphan ended) while the write awaited storage.
      if (!row) {
        throw new FlamingoError("ASSET_NOT_UPLOADED", `Referenced asset '${id}' no longer exists (it expired, or was collected).`, {
          details: { assetId: id },
          hint: "Upload the file again and reference the new asset.",
        });
      }
      if (row.status === "staging") {
        this.deps.chargeUsageSync(auth, "asset.ingress_bytes", row.size_bytes, false);
        // Verified there (an interrupted completion may have left its upload looking open): no
        // request may abort or change it any longer.
        this.deps.objects.uploads.removeSync([id]);
      }
      this.deps.sql.exec(
        "UPDATE _assets SET status = 'committed', ref_count = ref_count + 1, expires_at = NULL, orphan_since = NULL WHERE id = ?",
        id,
      );
    }

    for (const id of removedIds) {
      const row = this.deps.sql
        .exec<{ ref_count: number }>("SELECT ref_count FROM _assets WHERE id = ?", id)
        .toArray()[0];
      if (!row) continue;
      const nextCount = Math.max(0, row.ref_count - 1);
      if (nextCount === 0) {
        this.deps.sql.exec(
          "UPDATE _assets SET ref_count = 0, status = 'orphan', orphan_since = ? WHERE id = ?",
          now,
          id,
        );
        this.deps.scheduleAssetGcSync(now + ASSET_ORPHAN_RETENTION_MS);
      } else {
        this.deps.sql.exec("UPDATE _assets SET ref_count = ? WHERE id = ?", nextCount, id);
      }
    }
  }

  /**
   * Set every file's reference count from these documents, which replaced the database's without
   * going through the writes that keep the counts (a snapshot restore). A file they reference is
   * committed again, however long it was an orphan; one they no longer reference is an orphan from now.
   */
  recountAssetReferencesSync(records: readonly PlainRecordRow[]): void {
    const sql = this.deps.sql;
    const counts = new Map<string, number>();
    for (const record of records) {
      for (const id of extractAssetIds(JSON.parse(record.data_json))) counts.set(id, (counts.get(id) ?? 0) + 1);
    }
    const now = Date.now();
    // Files awaiting their upload or commit have no references to count.
    const files = sql.exec<{ id: string; status: string }>("SELECT id, status FROM _assets WHERE status IN ('committed', 'orphan')").toArray();
    for (const file of files) {
      const count = counts.get(file.id) ?? 0;
      if (count > 0) {
        sql.exec("UPDATE _assets SET status = 'committed', ref_count = ?, expires_at = NULL, orphan_since = NULL WHERE id = ?", count, file.id);
      } else if (file.status === "committed") {
        sql.exec("UPDATE _assets SET ref_count = 0, status = 'orphan', orphan_since = ? WHERE id = ?", now, file.id);
        this.deps.scheduleAssetGcSync(now + ASSET_ORPHAN_RETENTION_MS);
      }
    }
  }

  async expandRecordAssets(
    record: RecordEnvelope,
    auth: AuthContext,
    origin?: string,
  ): Promise<RecordEnvelope> {
    const ids = extractAssetIds(record.data);
    if (ids.length === 0) return record;

    const assetOrigin = origin ?? this.deps.publicOrigin();
    const expandedData = await expandAssetsInData(record.data, async (assetId) => {
      const row = this.deps.sql
        .exec<{ id: string; mime_type: string; size_bytes: number; sha256: string | null }>(
          "SELECT id, mime_type, size_bytes, sha256 FROM _assets WHERE id = ?",
          assetId,
        )
        .toArray()[0];
      if (!row) return null;

      const signed = await this.deps.objects.downloadUrl(row.id, assetOrigin);

      this.deps.chargeUsageSync(auth, "asset.egress_ops", 1, false);
      return {
        $asset: row.id,
        url: signed.url,
        expiresAt: signed.expiresAt,
        sizeBytes: row.size_bytes,
        mimeType: row.mime_type,
        sha256: row.sha256,
      } satisfies ExpandedAsset;
    });

    return { ...record, data: expandedData };
  }

  /* ----------------------------- Orphan & Expired Upload GC ----------------------------- */

  /**
   * Asset GC (alarm task): remove files whose upload intent expired without a record committing
   * them (never referenced, so not restorable content), and orphaned files once the restore window
   * has passed since their last reference went (no restorable checkpoint references them then).
   *
   * Each file is claimed before anything of it is deleted: one transaction decides, at that moment,
   * which files are still collectable, removes their rows and queues their objects for deletion
   * (`claimCollectableAssetsSync`). Storage is only touched afterwards, from the durable queue. A
   * file a record references while GC waits on storage is no longer collectable when it is claimed,
   * and keeps its bytes; a record referencing a file once it is claimed is refused (its row is gone).
   */
  async runAssetGc(now = Date.now()): Promise<{ deletedAssets: number }> {
    // What earlier runs, re-encryption and aborted uploads left to storage.
    await this.deps.objects.drainDeletes(now);
    const claimed = this.deps.transactionSync(() => this.claimCollectableAssetsSync(now));
    if (claimed > 0) await this.deps.objects.drainDeletes(now);
    // A full batch: more may be collectable now.
    if (claimed === ASSET_GC_BATCH) this.deps.scheduleAssetGcSync(now);
    // Come back when the next upload expires or the next orphan's retention ends.
    const next = this.deps.sql
      .exec<{ at: number | null }>(
        `SELECT MIN(at) AS at FROM (
           SELECT expires_at AS at FROM _assets WHERE status IN ('staging', 'staged_verified') AND expires_at IS NOT NULL
           UNION ALL
           SELECT orphan_since + ? AS at FROM _assets WHERE status = 'orphan' AND orphan_since IS NOT NULL
         )`,
        ASSET_ORPHAN_RETENTION_MS,
      )
      .one().at;
    if (next !== null) this.deps.scheduleAssetGcSync(next);
    return { deletedAssets: claimed };
  }

  /* ----------------------------- Internal Helpers ----------------------------- */

  /** Register a file's row (inside a transaction), recording the data key its object is stored under. */
  private insertAssetSync(row: {
    id: string;
    object: NewObject;
    status: "staging" | "staged_verified" | "committed";
    filename: string;
    mimeType: string;
    sizeBytes: number;
    sha256: string | null;
    expiresAt: number | null;
  }): void {
    this.deps.sql.exec(
      `INSERT INTO _assets (id, object_key, object_key_id, status, filename, mime_type, size_bytes, sha256, ref_count, expires_at, orphan_since, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, NULL, ?)`,
      row.id,
      row.object.ref.objectKey,
      row.object.keyId,
      row.status,
      this.assetFilename.encodeText(row.id, row.filename),
      row.mimeType,
      row.sizeBytes,
      row.sha256,
      row.expiresAt,
      Date.now(),
    );
    if (row.expiresAt !== null) this.deps.scheduleAssetGcSync(row.expiresAt);
  }

  /**
   * A file's row as far as its object is concerned (`null` when there is no such file): by asset id,
   * or by the name of its current object (legacy URL tokens).
   */
  private assetRowSync(target: AssetTarget) {
    const [column, value] = "assetId" in target ? ["id", target.assetId] : ["object_key", target.objectKey];
    return (
      this.deps.sql
        .exec<AssetObjectRow & { id: string; status: string; mime_type: string; size_bytes: number }>(
          `SELECT id, object_key, object_key_id, status, mime_type, size_bytes FROM _assets WHERE ${column} = ?`,
          value,
        )
        .toArray()[0] ?? null
    );
  }

  /** Write a file's bytes to storage and register it as `staged_verified` (removing the object if that fails). */
  private async storeVerifiedAsset(
    auth: AuthContext,
    input: { assetId: string; filename: string; mimeType: string; bytes: Uint8Array },
  ): Promise<{ assetId: string; status: "staged_verified"; sizeBytes: number; sha256: string }> {
    const object = await this.deps.objects.newAsset(input.assetId);
    const sha256 = await sha256Hex(input.bytes);
    await this.deps.objects.store.put(object.ref, input.bytes, { contentType: input.mimeType });
    try {
      this.deps.transactionSync(() => {
        this.insertAssetSync({
          id: input.assetId,
          object,
          status: "staged_verified",
          filename: input.filename,
          mimeType: input.mimeType,
          sizeBytes: input.bytes.byteLength,
          sha256,
          expiresAt: Date.now() + ASSET_STAGING_TTL_MS,
        });
        this.deps.chargeUsageSync(auth, "asset.ingress_bytes", input.bytes.byteLength, false);
      });
    } catch (err) {
      // Not registered, so asset GC would never find it: remove the object now.
      await this.deps.objects.store.delete([object.ref.objectKey]);
      throw err;
    }
    return { assetId: input.assetId, status: "staged_verified", sizeBytes: input.bytes.byteLength, sha256 };
  }

  /** An asset's row for text inspection and edits (filename decoded), or `null`. */
  private editableAssetRowSync(
    assetId: string,
  ): (AssetObjectRow & { id: string; filename: string; mime_type: string; size_bytes: number }) | null {
    const row = this.deps.sql
      .exec<AssetObjectRow & { id: string; filename: SqlStorageValue; mime_type: string; size_bytes: number }>(
        "SELECT id, object_key, object_key_id, filename, mime_type, size_bytes FROM _assets WHERE id = ?",
        assetId,
      )
      .toArray()[0];
    return row ? { ...row, filename: this.assetFilename.decodeText(row.id, row.filename) ?? "" } : null;
  }

  /**
   * Claim the files collectable at `now` (at most {@link ASSET_GC_BATCH}; call in a transaction):
   * remove their rows, and queue their objects for deletion (an unfinished upload's object through
   * its abort, which aborts the storage upload first). Returns how many were claimed.
   */
  private claimCollectableAssetsSync(now: number): number {
    const claimed = this.deps.sql
      .exec<{ id: string; object_key: string }>(
        `SELECT id, object_key FROM _assets
         WHERE (status IN ('staging', 'staged_verified') AND expires_at IS NOT NULL AND expires_at <= ?)
            OR (status = 'orphan' AND orphan_since IS NOT NULL AND orphan_since <= ?)
         LIMIT ?`,
        now,
        now - ASSET_ORPHAN_RETENTION_MS,
        ASSET_GC_BATCH,
      )
      .toArray();
    if (claimed.length === 0) return 0;
    const ids = claimed.map((a) => a.id);
    const deletedByUploads = this.deps.objects.uploads.abortSync(ids);
    this.deps.sql.exec("DELETE FROM _assets WHERE id IN (SELECT value FROM json_each(?))", JSON.stringify(ids));
    for (const a of claimed) {
      if (!deletedByUploads.has(a.object_key)) this.deps.objects.queueDeleteSync(a.object_key, now);
    }
    return claimed.length;
  }
}
