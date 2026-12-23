import type {
  ActiveRulesBundle,
  ActorAgentContext,
  AuditActor,
  AuthContext,
  DatabaseAgentInfo,
  DatabaseCopyOrigin,
  PresenceViewer,
  QueryResponse,
  QuotaLease,
} from "@flamingo/protocol";
import type { AuditLogStore } from "../audit-log.ts";
import type { DataCodec } from "../data-codec.ts";
import type { DatabaseAssetsStore } from "../database-assets.ts";
import type { DatabaseCheckpointsStore } from "../database-checkpoints.ts";
import type { DatabaseIndexes } from "../database-indexes.ts";
import type { DatabaseKeyMaterial } from "../database-key-material.ts";
import type { DatabaseKeyring } from "../database-keyring.ts";
import type { DatabaseLiveQuery } from "../database-live-query.ts";
import type { DatabasePageSlugsStore } from "../database-page-slugs.ts";
import type { DatabaseQueryRunner } from "../database-query-runner.ts";
import type { DatabaseRolesStore } from "../database-roles.ts";
import type { DatabaseRulesStore } from "../database-rules.ts";
import type { DatabaseSessionsStore } from "../database-sessions.ts";
import type { DatabaseSitesStore } from "../database-sites.ts";
import type { IndexRebuild } from "../index-rebuild.ts";
import type { QuotaUsageEvent } from "../org-quota.ts";
import type { RecordStore } from "../record-store.ts";
import type { ScheduledTasks } from "../scheduled-tasks.ts";

export const META_TABLE_SQL = `
  CREATE TABLE IF NOT EXISTS _meta (
    k TEXT PRIMARY KEY,
    v TEXT NOT NULL
  );
`;

export const USAGE_OUTBOX_TABLE_SQL = `
  CREATE TABLE IF NOT EXISTS _usage_outbox (
    event_id TEXT PRIMARY KEY,
    principal_id TEXT,
    session_id TEXT,
    metric TEXT NOT NULL,
    units INTEGER NOT NULL,
    ts INTEGER NOT NULL
  );
`;

export const DEFAULT_LEASE_OPS = 5_000;
export const STORAGE_LEASE_CHUNK_BYTES = 5 * 1024 * 1024;
export const USAGE_FLUSH_INTERVAL_MS = 60_000;
/** Minimum idle duration since the last op charge before returning an unused ops lease to `OrgDO`. */
export const IDLE_OPS_LEASE_RETURN_MS = 5 * 60_000;
/** Usage events sent to the organization per flush (a full flush continues at once). */
export const USAGE_FLUSH_BATCH = 500;
/** `_meta` marker set once pre-v2 untracked `quota_storage_remaining` balances have been cleared. */
export const STORAGE_LEASE_V2_META_KEY = "storage_lease_v2";

export interface ReturnUnusedOpsLeaseOptions {
  now?: number;
  idleThresholdMs?: number;
}

export interface ReturnUnusedOpsLeaseResult {
  returned: number;
  nextCheckAt: number | null;
}

export interface StorageQuotaReservation {
  readonly bytes: number;
  assertActiveSync(): void;
  commit(): void;
  release(): void;
}

export interface StorageLeaseRefreshResult {
  minStorageBytes: number;
  grantedStorageBytes: number;
  hardLimit: boolean;
}

export interface InFlightStorageLeaseRefresh {
  minStorageBytes: number;
  promise: Promise<StorageLeaseRefreshResult>;
}

export interface LifecycleRuntimeState {
  leaseRefresh?: Promise<void>;
  storageLeaseRefresh?: InFlightStorageLeaseRefresh;
  activeUsageFlush?: Promise<{ flushed: number }>;
  purging: boolean;
  restoring: boolean;
  purgeGeneration: number;
  pendingReservedBytes: number;
  lastOpsChargeAt: number;
}

export function createLifecycleRuntimeState(): LifecycleRuntimeState {
  return {
    purging: false,
    restoring: false,
    purgeGeneration: 0,
    pendingReservedBytes: 0,
    lastOpsChargeAt: 0,
  };
}

export interface DbMeta {
  orgId: string;
  databaseId: string;
  name: string;
  ownerId: string | null;
  seq: number;
  quotaOpsRemaining: number;
  quotaStorageRemaining: number;
  quotaHardLimit: boolean;
  quotaResetsAt: string;
  rulesVersion: number;
}

export interface InitializeDatabaseInput {
  orgId: string;
  databaseId: string;
  name: string;
  ownerId: string | null;
  folderId?: string | null;
  folderName?: string | null;
  copiedFrom?: DatabaseCopyOrigin | null;
  /** Opens the database only once the copy holding this token completes. */
  importToken?: string;
  actorAgent?: ActorAgentContext | null;
  actor?: AuditActor | null;
}

export interface DatabaseSummarizeCatalog {
  ownerId: string | null;
  folderId: string | null;
  folderName: string | null;
  createdAt: string;
  isTemplate: boolean;
}

export interface SuperadminRewritePlaintextOptions {
  maxRows?: number;
  maxIndexBatches?: number;
}

export interface SuperadminRewritePlaintextResult {
  done: boolean;
  rewrittenRows: number;
  rewrittenCheckpoints: number;
  reindexedBatches: number;
  indexesCurrent: boolean;
}

export interface InspectOverviewOptions {
  initialCollection?: string | null;
  includeInitialRecords?: boolean;
  recordLimit?: number;
}

export interface DatabaseInspectorOverview {
  database: {
    id: string;
    orgId: string;
    name: string;
    seq: number;
    rulesVersion: number;
    quotaOpsRemaining: number;
    hasSite: boolean;
    siteRoute: string | null;
  };
  isOwner: boolean;
  agents: DatabaseAgentInfo[];
  totalRecords: number;
  openCommentCount: number;
  collections: Array<{
    path: string;
    count: number;
    lastUpdatedAt: string;
  }>;
  activePresence: PresenceViewer[];
  initialRecords?: {
    selectedCollection: string | null;
    response: QueryResponse | null;
    error: string | null;
  };
  rules?: ActiveRulesBundle;
  roles?: Array<{
    principalId: string;
    roles: string[];
    updatedAt: string;
  }>;
  checkpoints?: Array<{
    checkpointId: string;
    bookmark: string;
    label: string | null;
    createdAt: string;
  }>;
  assets?: Array<{
    id: string;
    filename: string;
    mimeType: string;
    sizeBytes: number;
    status: string;
    refCount: number;
    createdAt: number;
  }>;
  sessions?: Array<{
    id: string;
    agentId: string;
    status: string;
    participants: string[];
    createdAt: string;
  }>;
  indexes?: Array<{
    collectionPath: string;
    field: string;
    entries: number;
  }>;
}

export interface DatabaseLifecycleDependencies {
  /** Durable Object SQLite & transaction primitives only (never full ctx or DatabaseDO). */
  sql: SqlStorage;
  transactionSync<T>(fn: () => T): T;
  /** Sibling DO sub-stores touched by lifecycle, overview, summary, and maintenance. */
  keyMaterial: Pick<DatabaseKeyMaterial, "generate">;
  keyring: Pick<DatabaseKeyring, "purgeSync">;
  codec: Pick<DataCodec, "column">;
  records: Pick<RecordStore, "whereSync">;
  indexes: Pick<DatabaseIndexes, "summarySync">;
  indexRebuild: Pick<IndexRebuild, "markCurrentSync" | "currentSync" | "rebuildBatchSync">;
  assetsStore: Pick<DatabaseAssetsStore, "purgeAllAssets" | "listRecentAssetsSync" | "summarizeAssetsSync">;
  rolesStore: Pick<DatabaseRolesStore, "initializeSync" | "purgeSync" | "listRolesWithUpdatedAtSync">;
  rulesStore: Pick<DatabaseRulesStore, "initializeSync" | "purgeSync" | "invalidateCache" | "activeRulesBundle">;
  sessions: Pick<DatabaseSessionsStore, "upsertAgentSync" | "purgeSync" | "listAgentsSync" | "listRecentSessionsSync">;
  checkpoints: Pick<
    DatabaseCheckpointsStore,
    "purgeSync" | "rewritePlaintextPartsSync" | "listRecentCheckpointsSync"
  >;
  gitStore?: {
    purgeAllGitObjects(): Promise<void>;
    purgeSync(): void;
  };
  pageSlugs: Pick<DatabasePageSlugsStore, "purgeSync">;
  liveQuery: Pick<DatabaseLiveQuery, "purgeSync" | "listPresence" | "listPresenceSync" | "broadcastInvalidation">;
  sitesStore: Pick<DatabaseSitesStore, "computeSiteSummarySync">;
  queryRunner: Pick<DatabaseQueryRunner, "queryRecords">;
  audit: Pick<AuditLogStore, "recordSync">;
  tasks: Pick<ScheduledTasks, "clear">;
  /** Narrow DatabaseDO state, auth, scheduling, and OrgDO RPC callbacks. */
  ftsAvailable(): boolean;
  assertOrg(auth: AuthContext): DbMeta;
  hydrateAuth(auth: AuthContext): AuthContext;
  scheduleUsageFlush(runAt: number): void;
  scheduleReindex(runAt: number): void;
  requestOrgQuotaLease(
    orgId: string,
    input: {
      databaseId: string;
      requestedOps: number;
      minOps?: number;
      requestedStorageBytes?: number;
      minStorageBytes?: number;
    },
  ): Promise<QuotaLease>;
  ingestOrgUsageBatch(orgId: string, events: QuotaUsageEvent[]): Promise<{ ingested: number }>;
}
