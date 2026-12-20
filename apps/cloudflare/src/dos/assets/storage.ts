import {
  FlamingoError,
  type AuthContext,
  type DatabaseCopyAsset,
  type StoredObjectRef,
} from "@flamingo/protocol";
import { isAuthenticatedOrgMember, MAX_EDITABLE_ASSET_BYTES, sha256Hex } from "@flamingo/core";
import type { AssetTarget } from "../../asset-urls.ts";
import type { CopyAssetSource } from "../database-copy.ts";
import type { StorageQuotaReservation } from "../database-lifecycle.ts";
import type { AssetObjectRow, NewObject } from "../database-objects.ts";
import {
  ASSET_HASHES_COMPUTED_META,
  ASSET_STAGING_TTL_MS,
  type AssetStoreContext,
  type EditableAssetRow,
  type RecentAssetSummary,
} from "./types.ts";

/** Staging files costs storage: only signed-in org members whose credential carries `assets:write`. */
export function assertCanStageAssets(auth: AuthContext): void {
  if (!isAuthenticatedOrgMember(auth)) {
    throw new FlamingoError("UNAUTHENTICATED", "Sign in as a member of this organization to upload files.");
  }
  if (!auth.scopes.includes("*") && !auth.scopes.includes("assets:write")) {
    throw new FlamingoError("FORBIDDEN_SCOPE", "This token lacks the 'assets:write' scope.", {
      details: { requiredScope: "assets:write" },
    });
  }
}

/** Register a file's row (inside a transaction), recording the data key its object is stored under. */
export function insertAssetSync(
  ctx: AssetStoreContext,
  row: {
    id: string;
    object: NewObject;
    status: "staging" | "staged_verified" | "committed";
    filename: string;
    mimeType: string;
    sizeBytes: number;
    sha256: string | null;
    expiresAt: number | null;
  },
): void {
  ctx.deps.sql.exec(
    `INSERT INTO _assets (id, object_key, object_key_id, status, filename, mime_type, size_bytes, sha256, ref_count, expires_at, orphan_since, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, NULL, ?)`,
    row.id,
    row.object.ref.objectKey,
    row.object.keyId,
    row.status,
    ctx.assetFilename.encodeText(row.id, row.filename),
    row.mimeType,
    row.sizeBytes,
    row.sha256,
    row.expiresAt,
    Date.now(),
  );
  if (row.expiresAt !== null) ctx.deps.scheduleAssetGcSync(row.expiresAt);
}

/**
 * A file's row as far as its object is concerned (`null` when there is no such file): by asset id,
 * or by the name of its current object (legacy URL tokens).
 */
export function assetRowSync(ctx: AssetStoreContext, target: AssetTarget) {
  const [column, value] = "assetId" in target ? ["id", target.assetId] : ["object_key", target.objectKey];
  return (
    ctx.deps.sql
      .exec<AssetObjectRow & { id: string; status: string; mime_type: string; size_bytes: number }>(
        `SELECT id, object_key, object_key_id, status, mime_type, size_bytes FROM _assets WHERE ${column} = ?`,
        value,
      )
      .toArray()[0] ?? null
  );
}

/** An asset's row for text inspection and edits (filename decoded), or `null`. */
export function editableAssetRowSync(ctx: AssetStoreContext, assetId: string): EditableAssetRow | null {
  const row = ctx.deps.sql
    .exec<AssetObjectRow & { id: string; filename: SqlStorageValue; mime_type: string; size_bytes: number }>(
      "SELECT id, object_key, object_key_id, filename, mime_type, size_bytes FROM _assets WHERE id = ?",
      assetId,
    )
    .toArray()[0];
  return row ? { ...row, filename: ctx.assetFilename.decodeText(row.id, row.filename) ?? "" } : null;
}

/** Write a file's bytes to storage and register it as `staged_verified` (removing the object if that fails). */
export async function storeVerifiedAsset(
  ctx: AssetStoreContext,
  auth: AuthContext,
  input: { assetId: string; filename: string; mimeType: string; bytes: Uint8Array },
): Promise<{ assetId: string; status: "staged_verified"; sizeBytes: number; sha256: string }> {
  const meta = ctx.deps.getMetaOrThrow();
  const reservation = await ctx.deps.reserveStorageQuota(meta, input.bytes.byteLength);
  let objectKey: string | null = null;
  try {
    const object = await ctx.deps.objects.newAsset(input.assetId);
    const sha256 = await sha256Hex(input.bytes);
    await ctx.deps.objects.store.put(object.ref, input.bytes, { contentType: input.mimeType });
    objectKey = object.ref.objectKey;
    ctx.deps.transactionSync(() => {
      reservation.assertActiveSync();
      insertAssetSync(ctx, {
        id: input.assetId,
        object,
        status: "staged_verified",
        filename: input.filename,
        mimeType: input.mimeType,
        sizeBytes: input.bytes.byteLength,
        sha256,
        expiresAt: Date.now() + ASSET_STAGING_TTL_MS,
      });
      ctx.deps.chargeUsageSync(auth, "asset.ingress_bytes", input.bytes.byteLength, false);
    });
    reservation.commit();
    return { assetId: input.assetId, status: "staged_verified", sizeBytes: input.bytes.byteLength, sha256 };
  } catch (err) {
    reservation.release();
    // Not registered, so asset GC would never find it: remove the object now.
    if (objectKey) await ctx.deps.objects.store.delete([objectKey]);
    throw err;
  }
}

/**
 * `_assets.sha256` holds only hashes Flamingo computed from the bytes (see `ExpandedAsset.sha256`).
 * Earlier versions also stored the hash an upload intent declared, unchecked, and de-duplicated
 * intents on it (through `idx_assets_sha`); no row tells such a value apart from a computed one,
 * so every stored hash is forgotten once (a computed one is computed again with the file's next
 * version). Schema setup: runs in the constructor.
 */
export function forgetDeclaredHashesSync(ctx: AssetStoreContext): void {
  if (ctx.deps.meta.get(ASSET_HASHES_COMPUTED_META) !== null) return;
  ctx.deps.sql.exec("DROP INDEX IF EXISTS idx_assets_sha");
  ctx.deps.sql.exec("UPDATE _assets SET sha256 = NULL WHERE sha256 IS NOT NULL");
  ctx.deps.meta.set(ASSET_HASHES_COMPUTED_META, "1");
}

/** Source handle for `readCopyPage` when exporting this database's referenced files. */
export function copySource(ctx: AssetStoreContext): CopyAssetSource {
  return {
    sql: ctx.deps.sql,
    filenames: ctx.assetFilename,
    objects: ctx.deps.objects,
  };
}

/**
 * Copy a source file into this database's storage and register it, unreferenced until written:
 * read with the source's key, written under this database's.
 */
export async function copyAsset(ctx: AssetStoreContext, asset: DatabaseCopyAsset): Promise<void> {
  const meta = ctx.deps.getMetaOrThrow();
  const reservation = await ctx.deps.reserveStorageQuota(meta, asset.sizeBytes);
  let extraReservation: StorageQuotaReservation | null = null;
  let targetObjectKey: string | null = null;
  try {
    const source = await ctx.deps.objects.store.get(asset.object);
    if (!source?.body) {
      throw new FlamingoError("NOT_FOUND", `File '${asset.id}' (${asset.filename}) is missing from storage.`);
    }
    const actualSize = source.sizeBytes ?? asset.sizeBytes;
    if (actualSize > asset.sizeBytes) {
      extraReservation = await ctx.deps.reserveStorageQuota(meta, actualSize - asset.sizeBytes);
    }
    const target = await ctx.deps.objects.newAsset(asset.id);
    // Stream the object (files may be far larger than the Worker's memory).
    await ctx.deps.objects.store.put(target.ref, source.body, {
      contentType: asset.mimeType,
      sizeBytes: source.sizeBytes,
    });
    targetObjectKey = target.ref.objectKey;
    ctx.deps.transactionSync(() => {
      reservation.assertActiveSync();
      extraReservation?.assertActiveSync();
      insertAssetSync(ctx, {
        id: asset.id,
        object: target,
        status: "committed",
        filename: asset.filename,
        mimeType: asset.mimeType,
        sizeBytes: actualSize,
        sha256: asset.sha256,
        expiresAt: null,
      });
      if (actualSize < asset.sizeBytes) {
        ctx.deps.creditStorageQuotaSync(asset.sizeBytes - actualSize);
      }
      ctx.deps.recordStorageAddedSync(actualSize);
    });
    reservation.commit();
    extraReservation?.commit();
  } catch (err) {
    extraReservation?.release();
    reservation.release();
    if (targetObjectKey) await ctx.deps.objects.store.delete([targetObjectKey]);
    throw err;
  }
}

/**
 * Delete every asset object, queued delete, and in-flight multipart upload owned by this database,
 * then clear `_object_deletes` and upload rows. `_assets` is cleared atomically by `purgeAllData()`
 * after snapshotting asset sizes and `_usage_outbox` for quota reconciliation.
 */
export async function purgeAllAssets(ctx: AssetStoreContext): Promise<void> {
  const keys = [
    ...ctx.deps.sql
      .exec<{ object_key: string }>("SELECT object_key FROM _assets")
      .toArray()
      .map((r) => r.object_key),
    ...ctx.deps.objects.queuedDeletesSync(),
    // Aborted uploads still to clean up (their files' rows are gone).
    ...ctx.deps.objects.uploads.objectKeysSync(),
  ];
  await ctx.deps.objects.uploads.abortAll();
  for (let i = 0; i < keys.length; i += 1000) await ctx.deps.objects.store.delete(keys.slice(i, i + 1000));
  ctx.deps.objects.uploads.clearSync();
  ctx.deps.sql.exec("DELETE FROM _object_deletes");
}

export function listRecentAssetsSync(ctx: AssetStoreContext, limit = 50): RecentAssetSummary[] {
  return ctx.deps.sql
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
      filename: ctx.assetFilename.decodeText(a.id, a.filename) ?? "",
      mimeType: a.mime_type,
      sizeBytes: Number(a.size_bytes),
      status: a.status,
      refCount: Number(a.ref_count),
      createdAt: Number(a.created_at),
    }));
}

export function summarizeAssetsSync(ctx: AssetStoreContext): { count: number; totalBytes: number } {
  const assetRow = ctx.deps.sql
    .exec<{ cnt: number; total_bytes: number }>(
      "SELECT COUNT(*) AS cnt, COALESCE(SUM(size_bytes), 0) AS total_bytes FROM _assets WHERE status != 'deleted'",
    )
    .toArray()[0];
  return {
    count: Number(assetRow?.cnt ?? 0),
    totalBytes: Number(assetRow?.total_bytes ?? 0),
  };
}

export function getAssetMimeTypeSync(ctx: AssetStoreContext, assetId: string): string | null {
  const row = ctx.deps.sql
    .exec<{ mime_type: string }>("SELECT mime_type FROM _assets WHERE id = ?", assetId)
    .toArray()[0];
  return row ? row.mime_type : null;
}

export async function resolveAssetForPage(
  ctx: AssetStoreContext,
  assetId: string,
): Promise<{ mimeType: string; object: StoredObjectRef } | null> {
  const row = ctx.deps.sql
    .exec<AssetObjectRow & { mime_type: string }>(
      "SELECT object_key, object_key_id, mime_type FROM _assets WHERE id = ?",
      assetId,
    )
    .toArray()[0];
  if (!row) return null;
  return {
    mimeType: row.mime_type,
    object: await ctx.deps.objects.ref(row),
  };
}

export async function readTextIfEditable(ctx: AssetStoreContext, assetId: string): Promise<string | null> {
  const row = ctx.deps.sql
    .exec<AssetObjectRow & { size_bytes: number }>(
      "SELECT object_key, object_key_id, size_bytes FROM _assets WHERE id = ?",
      assetId,
    )
    .toArray()[0];
  if (!row || row.size_bytes > MAX_EDITABLE_ASSET_BYTES) return null;
  return ctx.deps.objects.readText(row);
}
