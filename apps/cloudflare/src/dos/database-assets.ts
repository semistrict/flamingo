import type {
  AssetIntentRequest,
  AssetIntentResponse,
  AuthContext,
  DatabaseCopyAsset,
  EditRecordAssetInput,
  EditRecordAssetResult,
  ReadRecordAssetInput,
  ReadRecordAssetResult,
  RecordEnvelope,
  StoredObjectRef,
} from "@flamingo/protocol";
import type { AssetTarget } from "../asset-urls.ts";
import type { UploadTarget } from "./asset-uploads.ts";
import type { CopyAssetSource } from "./database-copy.ts";
import type { NewObject } from "./database-objects.ts";
import type { PlainRecordRow } from "./record-store.ts";
import {
  adjustAssetRefCountsSync,
  expandRecordAssets,
  recountAssetReferencesSync,
  runAssetGc,
  verifyStagingAssetsInR2,
} from "./assets/refs-gc.ts";
import {
  copyAsset,
  copySource,
  forgetDeclaredHashesSync,
  getAssetMimeTypeSync,
  listRecentAssetsSync,
  purgeAllAssets,
  readTextIfEditable,
  resolveAssetForPage,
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
    this.ctx = { deps, assetFilename: deps.codec.column("_assets", "filename") };
  }

  /* ----------------------------- Schema Migrations, Copy & Purge ----------------------------- */

  forgetDeclaredHashesSync(): void {
    forgetDeclaredHashesSync(this.ctx);
  }

  copySource(): CopyAssetSource {
    return copySource(this.ctx);
  }

  copyAsset(asset: DatabaseCopyAsset): Promise<void> {
    return copyAsset(this.ctx, asset);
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

  getAssetMimeTypeSync(assetId: string): string | null {
    return getAssetMimeTypeSync(this.ctx, assetId);
  }

  resolveAssetForPage(assetId: string): Promise<{ mimeType: string; object: StoredObjectRef } | null> {
    return resolveAssetForPage(this.ctx, assetId);
  }

  readTextIfEditable(assetId: string): Promise<string | null> {
    return readTextIfEditable(this.ctx, assetId);
  }

  /* ----------------------------- Worker-Signed Object & Multipart Handlers ----------------------------- */

  assetObject(
    target: AssetTarget,
    purpose: "read" | "upload",
  ): Promise<{ ref: StoredObjectRef; contentType: string; sizeBytes: number; cacheControl: string }> {
    return assetObject(this.ctx, target, purpose);
  }

  assetUploadStored(target: AssetTarget, objectKey: string, sha256: string): Promise<void> {
    return assetUploadStored(this.ctx, target, objectKey, sha256);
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

  sitePreviewObject(): Promise<NewObject> {
    return sitePreviewObject(this.ctx);
  }

  storedSitePreviewObject(stored: { objectKey: string; keyId: string | null }): Promise<StoredObjectRef | null> {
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
