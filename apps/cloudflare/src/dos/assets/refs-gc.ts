import {
  FlamingoError,
  type AuthContext,
  type ExpandedAsset,
  type RecordEnvelope,
} from "@flamingo/protocol";
import { expandAssetsInData, extractAssetIds } from "@flamingo/core";
import type { AssetObjectRow } from "../database-objects.ts";
import type { PlainRecordRow } from "../record-store.ts";
import { ASSET_GC_BATCH, ASSET_ORPHAN_RETENTION_MS, type AssetStoreContext } from "./types.ts";

/** Verify staging assets were uploaded (with the right size) before committing a record write. */
export async function verifyStagingAssetsInR2(ctx: AssetStoreContext, assetIds: string[]): Promise<void> {
  if (assetIds.length === 0) return;
  for (const assetId of assetIds) {
    const row = ctx.deps.sql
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
    const head = await ctx.deps.objects.store.head(await ctx.deps.objects.ref(row));
    if (!head && ctx.deps.objects.uploads.hasUploadSync(assetId)) {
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

export function adjustAssetRefCountsSync(
  ctx: AssetStoreContext,
  auth: AuthContext,
  addedIds: string[],
  removedIds: string[],
): void {
  const now = Date.now();
  for (const id of addedIds) {
    const row = ctx.deps.sql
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
      ctx.deps.chargeUsageSync(auth, "asset.ingress_bytes", row.size_bytes, false);
      // Verified there (an interrupted completion may have left its upload looking open): no
      // request may abort or change it any longer.
      ctx.deps.objects.uploads.removeSync([id]);
    }
    ctx.deps.sql.exec(
      "UPDATE _assets SET status = 'committed', ref_count = ref_count + 1, expires_at = NULL, orphan_since = NULL WHERE id = ?",
      id,
    );
  }

  for (const id of removedIds) {
    const row = ctx.deps.sql
      .exec<{ ref_count: number }>("SELECT ref_count FROM _assets WHERE id = ?", id)
      .toArray()[0];
    if (!row) continue;
    const nextCount = Math.max(0, row.ref_count - 1);
    if (nextCount === 0) {
      ctx.deps.sql.exec(
        "UPDATE _assets SET ref_count = 0, status = 'orphan', orphan_since = ? WHERE id = ?",
        now,
        id,
      );
      ctx.deps.scheduleAssetGcSync(now + ASSET_ORPHAN_RETENTION_MS);
    } else {
      ctx.deps.sql.exec("UPDATE _assets SET ref_count = ? WHERE id = ?", nextCount, id);
    }
  }
}

/**
 * Set every file's reference count from these documents, which replaced the database's without
 * going through the writes that keep the counts (a snapshot restore). A file they reference is
 * committed again, however long it was an orphan; one they no longer reference is an orphan from now.
 */
export function recountAssetReferencesSync(ctx: AssetStoreContext, records: readonly PlainRecordRow[]): void {
  const sql = ctx.deps.sql;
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
      ctx.deps.scheduleAssetGcSync(now + ASSET_ORPHAN_RETENTION_MS);
    }
  }
}

export async function expandRecordAssets(
  ctx: AssetStoreContext,
  record: RecordEnvelope,
  auth: AuthContext,
  origin?: string,
): Promise<RecordEnvelope> {
  const ids = extractAssetIds(record.data);
  if (ids.length === 0) return record;

  const assetOrigin = origin ?? ctx.deps.publicOrigin();
  const expandedData = await expandAssetsInData(record.data, async (assetId) => {
    const row = ctx.deps.sql
      .exec<{ id: string; mime_type: string; size_bytes: number; sha256: string | null }>(
        "SELECT id, mime_type, size_bytes, sha256 FROM _assets WHERE id = ?",
        assetId,
      )
      .toArray()[0];
    if (!row) return null;

    const signed = await ctx.deps.objects.downloadUrl(row.id, assetOrigin);

    ctx.deps.chargeUsageSync(auth, "asset.egress_ops", 1, false);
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

/**
 * Claim the files collectable at `now` (at most {@link ASSET_GC_BATCH}; call in a transaction):
 * remove their rows, and queue their objects for deletion (an unfinished upload's object through
 * its abort, which aborts the storage upload first). Returns how many were claimed.
 */
function claimCollectableAssetsSync(
  ctx: AssetStoreContext,
  now: number,
): { claimed: number; stagingBytes: number; meteredBytes: number } {
  const claimed = ctx.deps.sql
    .exec<{ id: string; object_key: string; status: string; size_bytes: number }>(
      `SELECT id, object_key, status, size_bytes FROM _assets
       WHERE (status IN ('staging', 'staged_verified') AND expires_at IS NOT NULL AND expires_at <= ?)
          OR (status = 'orphan' AND orphan_since IS NOT NULL AND orphan_since <= ?)
       LIMIT ?`,
      now,
      now - ASSET_ORPHAN_RETENTION_MS,
      ASSET_GC_BATCH,
    )
    .toArray();
  if (claimed.length === 0) return { claimed: 0, stagingBytes: 0, meteredBytes: 0 };
  const meta = ctx.deps.getMetaOrThrow();
  const ids = claimed.map((a) => a.id);
  let stagingBytes = 0;
  let meteredBytes = 0;
  const deletedByUploads = ctx.deps.objects.uploads.abortSync(ids);
  ctx.deps.sql.exec("DELETE FROM _assets WHERE id IN (SELECT value FROM json_each(?))", JSON.stringify(ids));
  ctx.deps.objects.queueDeletesSync(
    claimed.map((a) => a.object_key).filter((key) => !deletedByUploads.has(key)),
    now,
  );
  for (const a of claimed) {
    const size = Math.max(0, Number(a.size_bytes));
    if (size <= 0) continue;
    if (a.status === "staging") {
      stagingBytes += size;
      ctx.deps.recordStorageLeaseReturnSync(size, `lease_return:${meta.databaseId}:asset:${a.id}`);
    } else {
      meteredBytes += size;
      ctx.deps.recordStorageFreedSync(size, `storage_freed:${meta.databaseId}:asset:${a.id}`);
    }
  }
  return { claimed: claimed.length, stagingBytes, meteredBytes };
}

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
export async function runAssetGc(ctx: AssetStoreContext, now = Date.now()): Promise<{ deletedAssets: number }> {
  // What earlier runs, re-encryption and aborted uploads left to storage.
  await ctx.deps.objects.drainDeletes(now);
  const { claimed, stagingBytes, meteredBytes } = ctx.deps.transactionSync(() =>
    claimCollectableAssetsSync(ctx, now),
  );
  if (claimed > 0) await ctx.deps.objects.drainDeletes(now);
  if (stagingBytes > 0 || meteredBytes > 0) await ctx.deps.flushUsageOutbox().catch(() => {});
  // A full batch: more may be collectable now.
  if (claimed === ASSET_GC_BATCH) ctx.deps.scheduleAssetGcSync(now);
  // Come back when the next upload expires or the next orphan's retention ends.
  const next = ctx.deps.sql
    .exec<{ at: number | null }>(
      `SELECT MIN(at) AS at FROM (
         SELECT expires_at AS at FROM _assets WHERE status IN ('staging', 'staged_verified') AND expires_at IS NOT NULL
         UNION ALL
         SELECT orphan_since + ? AS at FROM _assets WHERE status = 'orphan' AND orphan_since IS NOT NULL
       )`,
      ASSET_ORPHAN_RETENTION_MS,
    )
    .one().at;
  if (next !== null) ctx.deps.scheduleAssetGcSync(next);
  return { deletedAssets: claimed };
}
