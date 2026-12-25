import type {
  AssetIntentRequest,
  AssetIntentResponse,
  AuthContext,
  EditRecordAssetInput,
  EditRecordAssetResult,
  ReadRecordAssetInput,
  ReadRecordAssetResult,
  RecordEnvelope,
  StoredObjectRef,
} from "@flamingo/protocol";
import type { UploadTarget } from "./asset-uploads.ts";
import type { NewObject, SitePreviewSource, StoredSitePreview } from "./database-objects.ts";
import type { PlainRecordRow } from "./record-store.ts";
import {
  adjustAssetRefCountsSync,
  expandRecordAssets,
  recountAssetReferencesSync,
  runAssetGc,
  verifyStagingAssetsInR2,
} from "./assets/refs-gc.ts";
import {
  forgetDeclaredHashesSync,
  listRecentAssetsSync,
  purgeAllAssets,
  summarizeAssetsSync,
} from "./assets/storage.ts";
import { editRecordAsset, readRecordAssetText } from "./assets/text-edit.ts";
import type { AssetStoreContext, DatabaseAssetsDependencies, RecentAssetSummary } from "./assets/types.ts";
import {
  abortAssetUpload,
  assetObject,
  assetUploadPart,
  assetUploadPartStored,
  assetUploadStored,
  completeAssetUpload,
  createAssetIntent,
  sitePreviewObject,
  storedSitePreviewObject,
  uploadSmallAsset,
} from "./assets/uploads.ts";

export {
  ASSET_TABLES_SQL,
  type DatabaseAssetsDependencies,
  type DatabaseAssetsMeta,
  type RecentAssetSummary,
} from "./assets/types.ts";

/**
 * Assets, upload/download intents, text inspection/editing, ref-counting, and orphan GC sub-store
 * for `DatabaseDO`: owns `_assets` table state while delegating object naming, per-object SSE-C
 * encryption keys, multipart upload sessions, and durable R2 deletion to {@link DatabaseObjects}.
 */
export class DatabaseAssetsStore {
  private readonly ctx: AssetStoreContext;

  constructor(deps: DatabaseAssetsDependencies) {
    this.ctx = { deps };
  }

  /* ----------------------------- Schema Migrations & Purge ----------------------------- */

  forgetDeclaredHashesSync(): void {
    forgetDeclaredHashesSync(this.ctx);
  }

  purgeAllAssets(): Promise<void> {
    return purgeAllAssets(this.ctx);
  }

  /* ----------------------------- Summary & Page Lookups ----------------------------- */

  listRecentAssetsSync(limit = 50): RecentAssetSummary[] {
    return listRecentAssetsSync(this.ctx, limit);
  }

  summarizeAssetsSync(): { count: number; totalBytes: number } {
    return summarizeAssetsSync(this.ctx);
  }

  /* ----------------------------- Worker-Signed Object & Multipart Handlers ----------------------------- */

  assetObject(
    assetId: string,
    purpose: "read" | "upload",
  ): Promise<{ ref: StoredObjectRef; contentType: string; sizeBytes: number; cacheControl: string }> {
    return assetObject(this.ctx, assetId, purpose);
  }

  assetUploadStored(assetId: string, objectKey: string, sha256: string): Promise<void> {
    return assetUploadStored(this.ctx, assetId, objectKey, sha256);
  }

  assetUploadPart(
    target: UploadTarget,
    part: { partNumber: number; sizeBytes: number },
  ): Promise<{ ref: StoredObjectRef; storageUploadId: string }> {
    return assetUploadPart(this.ctx, target, part);
  }

  assetUploadPartStored(
    target: UploadTarget,
    part: { partNumber: number; sizeBytes: number; etag: string | null },
  ): Promise<void> {
    return assetUploadPartStored(this.ctx, target, part);
  }

  completeAssetUpload(target: UploadTarget): Promise<{ assetId: string; status: "staging"; sizeBytes: number }> {
    return completeAssetUpload(this.ctx, target);
  }

  abortAssetUpload(target: UploadTarget): Promise<{ assetId: string; aborted: true }> {
    return abortAssetUpload(this.ctx, target);
  }

  sitePreviewObject(source: SitePreviewSource): Promise<NewObject> {
    return sitePreviewObject(this.ctx, source);
  }

  storedSitePreviewObject(stored: StoredSitePreview): Promise<StoredObjectRef | null> {
    return storedSitePreviewObject(this.ctx, stored);
  }

  /* ----------------------------- Upload Intents & Proxy Uploads ----------------------------- */

  createAssetIntent(auth: AuthContext, req: AssetIntentRequest): Promise<AssetIntentResponse> {
    return createAssetIntent(this.ctx, auth, req);
  }

  uploadSmallAsset(
    auth: AuthContext,
    input: { filename: string; mimeType: string; bytes: Uint8Array },
  ): Promise<{ assetId: string; status: "staged_verified"; sizeBytes: number; sha256: string }> {
    return uploadSmallAsset(this.ctx, auth, input);
  }

  /* ----------------------------- Text Asset Inspection & Partial Edits ----------------------------- */

  readRecordAssetText(auth: AuthContext, rawInput: ReadRecordAssetInput): Promise<ReadRecordAssetResult> {
    return readRecordAssetText(this.ctx, auth, rawInput);
  }

  editRecordAsset(auth: AuthContext, rawInput: EditRecordAssetInput): Promise<EditRecordAssetResult> {
    return editRecordAsset(this.ctx, auth, rawInput);
  }

  /* ----------------------------- Record Write Verification, Ref-Counting & Expansion ----------------------------- */

  verifyStagingAssetsInR2(assetIds: string[]): Promise<void> {
    return verifyStagingAssetsInR2(this.ctx, assetIds);
  }

  adjustAssetRefCountsSync(auth: AuthContext, addedIds: string[], removedIds: string[]): void {
    adjustAssetRefCountsSync(this.ctx, auth, addedIds, removedIds);
  }

  recountAssetReferencesSync(records: readonly PlainRecordRow[]): void {
    recountAssetReferencesSync(this.ctx, records);
  }

  expandRecordAssets(record: RecordEnvelope, auth: AuthContext, origin?: string): Promise<RecordEnvelope> {
    return expandRecordAssets(this.ctx, record, auth, origin);
  }

  /* ----------------------------- Orphan & Expired Upload GC ----------------------------- */

  runAssetGc(now = Date.now()): Promise<{ deletedAssets: number }> {
    return runAssetGc(this.ctx, now);
  }
}
