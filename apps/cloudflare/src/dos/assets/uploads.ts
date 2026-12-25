import {
  createId,
  FlamingoError,
  MAX_PROXY_ASSET_BYTES,
  type AssetIntentRequest,
  type AssetIntentResponse,
  type AuthContext,
  type StoredObjectRef,
} from "@flamingo/protocol";
import { notAwaitingUploadError, uploadTargetMovedError } from "../../asset-urls.ts";
import { contentCacheControl } from "../../content-cache.ts";
import type { NewUpload, UploadTarget } from "../asset-uploads.ts";
import type { NewObject, SitePreviewSource, StoredSitePreview } from "../database-objects.ts";
import { assertCanStageAssets, assetRowSync, insertAssetSync, storeVerifiedAsset } from "./storage.ts";
import { ASSET_STAGING_TTL_MS, type AssetStoreContext } from "./types.ts";

/**
 * For the Worker serving a Worker-signed URL (`/v1/assets/get|put/...`): how to read (`"read"`)
 * or upload (`"upload"`, only while the file awaits its upload) a file's current object, with its
 * key. The URL names the file, not the object, so it keeps working when the object is renamed
 * (re-encryption). Fails like every entry once the database's key is revoked, so nothing is served.
 */
export async function assetObject(
  ctx: AssetStoreContext,
  assetId: string,
  purpose: "read" | "upload",
): Promise<{ ref: StoredObjectRef; contentType: string; sizeBytes: number; cacheControl: string }> {
  ctx.deps.assertInitialized();
  const row = assetRowSync(ctx, assetId);
  if (purpose === "upload" && row?.status !== "staging") throw notAwaitingUploadError();
  if (!row) throw new FlamingoError("NOT_FOUND", "File not found.");
  if (purpose === "upload" && ctx.deps.objects.uploads.hasUploadSync(row.id)) {
    throw new FlamingoError("INVALID_QUERY", "This file is uploaded in parts, not in one request.", {
      details: { assetId: row.id },
      hint: "Upload each part to its URL in the intent's multipart description, then complete the upload.",
    });
  }
  return {
    ref: await ctx.deps.objects.ref(row),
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
export async function assetUploadStored(
  ctx: AssetStoreContext,
  assetId: string,
  objectKey: string,
  sha256: string,
): Promise<void> {
  ctx.deps.assertInitialized();
  const row = assetRowSync(ctx, assetId);
  if (row && ctx.deps.objects.noteUploadedSync(row.id, objectKey, sha256)) return;
  // No record references this object (its file still awaited its upload), so no checkpoint's
  // record can either: it is not restorable content.
  const referenced =
    ctx.deps.sql.exec("SELECT 1 FROM _assets WHERE object_key = ?", objectKey).toArray().length > 0;
  if (!referenced) await ctx.deps.objects.store.delete([objectKey]);
  throw row ? uploadTargetMovedError(row.id) : notAwaitingUploadError();
}

/**
 * For the Worker serving a multipart upload's part URL: where the part goes (with the object's
 * key), while the file awaits that upload and the part has that exact size.
 */
export async function assetUploadPart(
  ctx: AssetStoreContext,
  target: UploadTarget,
  part: { partNumber: number; sizeBytes: number },
): Promise<{ ref: StoredObjectRef; storageUploadId: string }> {
  ctx.deps.assertInitialized();
  return ctx.deps.objects.uploads.partTarget(target, part);
}

/** For the Worker, once storage took a part (`etag`) or refused it (`null`: no such upload any longer). */
export async function assetUploadPartStored(
  ctx: AssetStoreContext,
  target: UploadTarget,
  part: { partNumber: number; sizeBytes: number; etag: string | null },
): Promise<void> {
  ctx.deps.assertInitialized();
  return ctx.deps.objects.uploads.partStored(target, part);
}

/** For the Worker serving a multipart upload's `POST`: assemble its parts into the file. */
export async function completeAssetUpload(
  ctx: AssetStoreContext,
  target: UploadTarget,
): Promise<{ assetId: string; status: "staging"; sizeBytes: number }> {
  ctx.deps.assertInitialized();
  return ctx.deps.objects.uploads.complete(target);
}

/** For the Worker serving a multipart upload's `DELETE`: give it up, removing the file. */
export async function abortAssetUpload(
  ctx: AssetStoreContext,
  target: UploadTarget,
): Promise<{ assetId: string; aborted: true }> {
  const meta = ctx.deps.getMetaOrThrow();
  let abortedBytes = 0;
  // Record the idempotent storage lease return in `_usage_outbox` inside the same transaction
  // that deletes the staging row (before any async R2 abort I/O) to eliminate crash windows.
  const res = await ctx.deps.objects.uploads.abort(target, (sizeBytes) => {
    abortedBytes = sizeBytes;
    if (sizeBytes > 0) {
      ctx.deps.recordStorageLeaseReturnSync(
        sizeBytes,
        `lease_return:${meta.databaseId}:asset:${target.assetId}`,
      );
    }
  });
  if (abortedBytes > 0) {
    await ctx.deps.flushUsageOutbox().catch(() => {});
  }
  return res;
}

/** For the Worker storing this database's site preview: where to write it, and under which key. */
export async function sitePreviewObject(ctx: AssetStoreContext, source: SitePreviewSource): Promise<NewObject> {
  ctx.deps.assertInitialized();
  return ctx.deps.objects.newSitePreview(source);
}

/**
 * For the Worker serving this database's stored site preview: how to read it, or `null` when it
 * must not be served (not this database's, or a legacy one stored without a customer key).
 */
export async function storedSitePreviewObject(
  ctx: AssetStoreContext,
  stored: StoredSitePreview,
): Promise<StoredObjectRef | null> {
  ctx.deps.assertInitialized();
  return ctx.deps.objects.storedSitePreview(stored);
}

export async function createAssetIntent(
  ctx: AssetStoreContext,
  auth: AuthContext,
  req: AssetIntentRequest,
): Promise<AssetIntentResponse> {
  const meta = ctx.deps.assertOrg(auth);
  assertCanStageAssets(auth);
  ctx.deps.objects.assertAcceptsSize(req.sizeBytes);
  await ctx.deps.ensureQuota(meta, 1);
  const reservation = await ctx.deps.reserveStorageQuota(meta, req.sizeBytes);

  let createdUpload: NewUpload | null = null;
  try {
    // Every intent is a new file with its own object: nothing is shared between files.
    const assetId = createId("asset");
    const object = await ctx.deps.objects.newAsset(assetId);
    const intent = await ctx.deps.objects.uploadIntent(assetId, object.ref, {
      mimeType: req.mimeType,
      sizeBytes: req.sizeBytes,
      origin: ctx.deps.publicOrigin(),
    });
    createdUpload = intent.upload;

    ctx.deps.transactionSync(() => {
      reservation.assertActiveSync();
      insertAssetSync(ctx, {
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
      if (intent.upload) ctx.deps.objects.uploads.openSync(assetId, intent.upload);
    });
    reservation.commit();

    return { assetId, status: "staging", ...intent.fields };
  } catch (err) {
    reservation.release();
    // Not registered, so asset GC would never find it: abort the storage upload now.
    if (createdUpload) await ctx.deps.objects.uploads.discard(createdUpload);
    throw err;
  }
}

/**
 * Store a small file (`< 1 MiB`, uploaded in one request through the Worker) under this
 * database's key and register it, verified and unreferenced until a record points at it.
 */
export async function uploadSmallAsset(
  ctx: AssetStoreContext,
  auth: AuthContext,
  input: { filename: string; mimeType: string; bytes: Uint8Array },
): Promise<{ assetId: string; status: "staged_verified"; sizeBytes: number; sha256: string }> {
  const meta = ctx.deps.assertOrg(auth);
  assertCanStageAssets(auth);
  if (input.bytes.byteLength >= MAX_PROXY_ASSET_BYTES) {
    throw new FlamingoError("ASSET_TOO_LARGE", "Single-request uploads are limited to files < 1 MiB.", {
      hint: "Create an upload intent instead (assets_write({ action: 'upload', sizeBytes, ... })), then PUT the file to its uploadUrl.",
    });
  }
  await ctx.deps.ensureQuota(meta, 1);
  return storeVerifiedAsset(ctx, auth, { assetId: createId("asset"), ...input });
}
