import { RESTORE_WINDOW_MS, type AuthContext, type RecordEnvelope, type UsageMetric } from "@flamingo/protocol";
import type { DatabaseRules } from "@flamingo/core";
import type { ColumnCodec, DataCodec } from "../data-codec.ts";
import type { StorageQuotaReservation } from "../database-lifecycle.ts";
import type { AssetObjectRow, DatabaseObjects } from "../database-objects.ts";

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

export const ASSET_STAGING_TTL_MS = 15 * 60 * 1000;
/**
 * How long an orphaned file (no record references it any longer) keeps its row and object before
 * asset GC removes them: the whole restore window, so rolling back to any checkpoint that can still
 * be restored, from when a record referenced the file, brings back a file that is still there.
 */
export const ASSET_ORPHAN_RETENTION_MS = RESTORE_WINDOW_MS;
/** Files asset GC claims per run at most (a full batch runs it again at once). */
export const ASSET_GC_BATCH = 500;
/** Set once `_assets.sha256` holds only hashes Flamingo computed (`forgetDeclaredHashesSync`). */
export const ASSET_HASHES_COMPUTED_META = "asset_sha256_computed_only";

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
  getMetaOrThrow(): DatabaseAssetsMeta;
  assertOrg(auth: AuthContext): DatabaseAssetsMeta;
  hydrateAuth(auth: AuthContext): AuthContext;
  ensureQuota(meta: DatabaseAssetsMeta, neededOps: number): Promise<void>;
  reserveStorageQuota(meta: DatabaseAssetsMeta, neededBytes: number): Promise<StorageQuotaReservation>;
  creditStorageQuotaSync(bytes: number): void;
  recordStorageLeaseReturnSync(bytes: number, eventId?: string): void;
  recordStorageAddedSync(bytes: number): void;
  recordStorageFreedSync(bytes: number, eventId?: string): void;
  flushUsageOutbox(): Promise<{ flushed: number }>;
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

/** Narrow internal context passed to `assets/` submodule helpers. */
export interface AssetStoreContext {
  readonly deps: DatabaseAssetsDependencies;
  readonly assetFilename: ColumnCodec;
}

export type EditableAssetRow = AssetObjectRow & {
  id: string;
  filename: string;
  mime_type: string;
  size_bytes: number;
};
