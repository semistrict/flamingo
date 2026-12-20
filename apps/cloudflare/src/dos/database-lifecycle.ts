import {
  createId,
  databaseCopyAuditDetails,
  FlamingoError,
  isReservedPath,
  parseCollectionPath,
  RESERVED_APIS_COLLECTION,
  RESERVED_COMMENTS_COLLECTION,
  RESERVED_PAGES_COLLECTION,
  toFlamingoError,
  validateQueryLimit,
  type ActiveRulesBundle,
  type ActorAgentContext,
  type AuditActor,
  type AuthContext,
  type DatabaseAgentInfo,
  type DatabaseCopyOrigin,
  type DatabaseSummary,
  type PresenceViewer,
  type QueryResponse,
  type QuotaLease,
  type UsageMetric,
} from "@flamingo/protocol";
import { isDatabaseOwner } from "@flamingo/core";
import { buildCollectionIndex } from "../lib/collection-tree.ts";
import type { AuditLogStore } from "./audit-log.ts";
import { STORED_TABLES, type DataCodec } from "./data-codec.ts";
import type { DatabaseAssetsStore } from "./database-assets.ts";
import type { DatabaseCheckpointsStore } from "./database-checkpoints.ts";
import type { DatabaseIndexes } from "./database-indexes.ts";
import type { DatabaseKeyMaterial } from "./database-key-material.ts";
import type { DatabaseKeyring } from "./database-keyring.ts";
import type { DatabaseLiveQuery } from "./database-live-query.ts";
import type { DatabasePageSlugsStore } from "./database-page-slugs.ts";
import type { DatabaseQueryRunner } from "./database-query-runner.ts";
import type { DatabaseRolesStore } from "./database-roles.ts";
import type { DatabaseRulesStore } from "./database-rules.ts";
import type { DatabaseSessionsStore } from "./database-sessions.ts";
import type { DatabaseSitesStore } from "./database-sites.ts";
import type { IndexRebuild } from "./index-rebuild.ts";
import { STORAGE_LEASE_RETURN_METRIC, type QuotaUsageEvent, type QuotaUsageMetric } from "./org-quota.ts";
import type { RecordStore } from "./record-store.ts";
import type { ScheduledTasks } from "./scheduled-tasks.ts";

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

const DEFAULT_LEASE_OPS = 5_000;
const STORAGE_LEASE_CHUNK_BYTES = 5 * 1024 * 1024;
const USAGE_FLUSH_INTERVAL_MS = 60_000;
/** Usage events sent to the organization per flush (a full flush continues at once). */
export const USAGE_FLUSH_BATCH = 500;
/** `_meta` marker set once pre-v2 untracked `quota_storage_remaining` balances have been cleared. */
export const STORAGE_LEASE_V2_META_KEY = "storage_lease_v2";

export interface StorageQuotaReservation {
  readonly bytes: number;
  assertActiveSync(): void;
  commit(): void;
  release(): void;
}

interface StorageLeaseRefreshResult {
  minStorageBytes: number;
  grantedStorageBytes: number;
  hardLimit: boolean;
}

interface InFlightStorageLeaseRefresh {
  minStorageBytes: number;
  promise: Promise<StorageLeaseRefreshResult>;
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
  pageSlugs: Pick<DatabasePageSlugsStore, "purgeSync">;
  liveQuery: Pick<DatabaseLiveQuery, "purgeSync" | "listPresenceSync" | "broadcastInvalidation">;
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
      requestedStorageBytes?: number;
      minStorageBytes?: number;
    },
  ): Promise<QuotaLease>;
  ingestOrgUsageBatch(orgId: string, events: QuotaUsageEvent[]): Promise<{ ingested: number }>;
}

/**
 * Database lifecycle, metadata, OrgDO quota leasing & usage outbox flushing, inspector overview,
 * catalog summary, and superadmin maintenance sub-store for `DatabaseDO`.
 */
export class DatabaseLifecycleStore {
  private leaseRefresh?: Promise<void>;
  private storageLeaseRefresh?: InFlightStorageLeaseRefresh;
  private activeUsageFlush?: Promise<{ flushed: number }>;
  private purging = false;
  private pendingReservedBytes = 0;

  constructor(private readonly deps: DatabaseLifecycleDependencies) {}

  /* ----------------------------- Metadata ----------------------------- */

  getMetaValue(key: string): string | null {
    const row = this.deps.sql
      .exec<{ v: string }>("SELECT v FROM _meta WHERE k = ?", key)
      .toArray()[0];
    return row?.v ?? null;
  }

  setMetaValue(key: string, value: string): void {
    this.deps.sql.exec("INSERT OR REPLACE INTO _meta (k, v) VALUES (?, ?)", key, value);
  }

  deleteMetaValue(key: string): void {
    this.deps.sql.exec("DELETE FROM _meta WHERE k = ?", key);
  }

  getMetaSync(): DbMeta | null {
    if (!this.getMetaValue("org_id") || !this.getMetaValue("database_id")) return null;
    return this.getMetaOrThrow();
  }

  getMetaOrThrow(): DbMeta {
    const orgId = this.getMetaValue("org_id");
    const databaseId = this.getMetaValue("database_id");
    if (!orgId || !databaseId) {
      throw new FlamingoError("NOT_FOUND", "Database has not been initialized.");
    }
    const quotaResetsAt = this.getMetaValue("quota_resets_at") ?? new Date().toISOString();
    return {
      orgId,
      databaseId,
      name: this.getMetaValue("name") ?? databaseId,
      ownerId: this.getMetaValue("owner_id") || null,
      seq: Number(this.getMetaValue("seq") ?? "0"),
      quotaOpsRemaining: this.remainingOpsSync(quotaResetsAt),
      quotaStorageRemaining: this.remainingStorageBytesSync(),
      quotaHardLimit: this.getMetaValue("quota_hard_limit") !== "0",
      quotaResetsAt,
      rulesVersion: Number(this.getMetaValue("rules_version") ?? "1"),
    };
  }

  /* ----------------------------- Initialization, Purge & Rename ----------------------------- */

  async initialize(input: InitializeDatabaseInput): Promise<{ initialized: true; databaseId: string }> {
    // A retry (the database exists): nothing to create, so no call to the key provider either.
    if (this.getMetaValue("org_id")) return { initialized: true, databaseId: input.databaseId };
    const now = new Date().toISOString();
    // Creates the database's data key with its organization's provider (external I/O: before the transaction).
    const identityKeys = await this.deps.keyMaterial.generate({ orgId: input.orgId, databaseId: input.databaseId });
    const created = this.deps.transactionSync(() => {
      // A concurrent call initialized it meanwhile.
      if (this.getMetaValue("org_id")) return false;
      this.setMetaValue("org_id", input.orgId);
      this.setMetaValue("database_id", input.databaseId);
      this.setMetaValue("name", input.name);
      this.setMetaValue("owner_id", input.ownerId ?? "");
      this.setMetaValue("role_catalog", "1");
      this.setMetaValue("seq", "0");
      this.setMetaValue("quota_ops_remaining", "0");
      this.setMetaValue("quota_storage_remaining", "0");
      this.setMetaValue(STORAGE_LEASE_V2_META_KEY, "1");
      this.setMetaValue("quota_hard_limit", "1");
      this.setMetaValue("quota_resets_at", now);
      this.setMetaValue("rules_version", "1");
      this.deps.indexRebuild.markCurrentSync();
      if (input.importToken) this.setMetaValue("import_token", input.importToken);
      for (const [key, value] of identityKeys) this.setMetaValue(key, value);

      this.deps.rolesStore.initializeSync(input.ownerId, now);
      this.deps.rulesStore.initializeSync(now);

      if (input.actorAgent) {
        this.deps.sessions.upsertAgentSync(input.actorAgent, now);
      }

      this.deps.audit.recordSync({
        action: "database.create",
        resourceType: "database",
        resourceId: input.databaseId,
        resourceName: input.name,
        actor: input.actor ?? {
          id: input.ownerId,
          type: input.ownerId ? "user" : "system",
          ...(input.actorAgent
            ? {
                agentId: input.actorAgent.id,
                agentName: input.actorAgent.name,
                agentKind: input.actorAgent.kind,
              }
            : {}),
          source: "system",
        },
        details: {
          ...(input.folderId ? { folderId: input.folderId, folderName: input.folderName ?? null } : {}),
          ...databaseCopyAuditDetails(input.copiedFrom),
        },
        nowIso: now,
      });
      return true;
    });

    // Request initial quota lease from OrgDO via Workers RPC (a database without one leases on first use).
    if (created) await this.refreshQuotaLease(input.orgId, input.databaseId, DEFAULT_LEASE_OPS);
    return { initialized: true, databaseId: input.databaseId };
  }

  /**
   * Delete everything the database holds (it is being deleted), its objects included. Its
   * checkpoints go with it, so no rollback can bring back a record naming an object deleted here.
   * Answers with the operations still leased to it (`returnedOps`, for the period ending
   * `quotaResetsAt`), which the organization takes back.
   */
  async purgeAllData(): Promise<{
    purged: true;
    returnedOps: number;
    returnedStorageBytes: number;
    freedUsedStorageBytes: number;
    quotaResetsAt: string | null;
  }> {
    this.purging = true;
    try {
      while (this.storageLeaseRefresh) {
        await this.storageLeaseRefresh.promise.catch(() => {});
      }
      while (this.activeUsageFlush) {
        await this.activeUsageFlush.catch(() => {});
      }
      await this.deps.assetsStore.purgeAllAssets();
      const { returnedOps, returnedStorageBytes, freedUsedStorageBytes, quotaResetsAt } =
        this.deps.transactionSync(() => {
          const returnedOps = Math.max(0, Math.floor(this.remainingOpsSync() || 0));
          const remainingStorage =
            Math.max(0, Math.floor(this.remainingStorageBytesSync() || 0)) + this.pendingReservedBytes;
          const stagingBytes = Number(
            this.deps.sql
              .exec<{ total: number }>(
                "SELECT COALESCE(SUM(size_bytes), 0) AS total FROM _assets WHERE status = 'staging'",
              )
              .toArray()[0]?.total ?? 0,
          );
          const meteredBytes = Number(
            this.deps.sql
              .exec<{ total: number }>(
                "SELECT COALESCE(SUM(size_bytes), 0) AS total FROM _assets WHERE status IN ('staged_verified', 'committed', 'orphan')",
              )
              .toArray()[0]?.total ?? 0,
          );
          const outbox = this.deps.sql
            .exec<{ pos_ingress: number; neg_ingress: number; pending_lease_returns: number }>(
              `SELECT
                 COALESCE(SUM(CASE WHEN metric = 'asset.ingress_bytes' AND units > 0 THEN units ELSE 0 END), 0) AS pos_ingress,
                 COALESCE(SUM(CASE WHEN metric = 'asset.ingress_bytes' AND units < 0 THEN -units ELSE 0 END), 0) AS neg_ingress,
                 COALESCE(SUM(CASE WHEN metric = ? AND units > 0 THEN units ELSE 0 END), 0) AS pending_lease_returns
               FROM _usage_outbox`,
              STORAGE_LEASE_RETURN_METRIC,
            )
            .one();
          const posIngress = Number(outbox.pos_ingress ?? 0);
          const negIngress = Number(outbox.neg_ingress ?? 0);
          const pendingLeaseReturns = Number(outbox.pending_lease_returns ?? 0);
          const returnedStorageBytes =
            remainingStorage + stagingBytes + meteredBytes + negIngress + pendingLeaseReturns;
          const freedUsedStorageBytes = Math.max(0, meteredBytes - posIngress + negIngress);
          const quotaResetsAt = this.getMetaValue("quota_resets_at");

          this.deps.sql.exec(`
            DELETE FROM _assets;
            DELETE FROM _records;
            DELETE FROM _index_entries;
            DELETE FROM _vector_entries;
            DELETE FROM _refs;
            DELETE FROM _view_invitations;
            DELETE FROM _change_log;
            DELETE FROM _idempotency;
            DELETE FROM _usage_outbox;
            DELETE FROM _secrets;
            DELETE FROM _api_connections;
            DELETE FROM _secret_requests;
            DELETE FROM _audit_log;
            DELETE FROM _meta;
          `);
          this.deps.rolesStore.purgeSync();
          this.deps.rulesStore.purgeSync();
          this.deps.sessions.purgeSync();
          this.deps.checkpoints.purgeSync();
          this.deps.pageSlugs.purgeSync();
          this.deps.liveQuery.purgeSync();
          this.deps.keyring.purgeSync();
          if (this.deps.ftsAvailable()) {
            this.deps.sql.exec("DELETE FROM _fts_entries");
          }
          return { returnedOps, returnedStorageBytes, freedUsedStorageBytes, quotaResetsAt };
        });
      // Its scheduled tasks have nothing left to work on (and would fail: the database's metadata is gone).
      await this.deps.tasks.clear();
      return { purged: true, returnedOps, returnedStorageBytes, freedUsedStorageBytes, quotaResetsAt };
    } finally {
      this.purging = false;
    }
  }

  async setName(name: string, actor?: AuditActor | null): Promise<void> {
    const changed = this.deps.transactionSync(() => {
      const dbMeta = this.getMetaSync();
      if (!dbMeta) return false;
      const previousName = dbMeta.name;
      if (previousName === name) return false;
      this.setMetaValue("name", name);
      this.deps.audit.recordSync({
        action: "database.rename",
        resourceType: "database",
        resourceId: dbMeta.databaseId,
        resourceName: name,
        actor: actor ?? { id: null, type: "system", source: "system" },
        details: { previousName, name },
      });
      return true;
    });
    if (changed) {
      this.deps.liveQuery.broadcastInvalidation(["meta", "audit"]);
    }
  }

  /* ----------------------------- Quota Leasing & Metering ----------------------------- */

  remainingOpsSync(resetsAt = this.getMetaValue("quota_resets_at")): number {
    return resetsAt && Date.parse(resetsAt) > Date.now()
      ? Number(this.getMetaValue("quota_ops_remaining") ?? "0")
      : 0;
  }

  /** Storage quota is cumulative across billing periods and never expires at `quota_resets_at`. */
  remainingStorageBytesSync(): number {
    if (this.getMetaValue(STORAGE_LEASE_V2_META_KEY) !== "1") {
      // One-time migration: pre-v2 databases may carry an untracked local balance up to 50 MiB
      // that OrgDO never counted in `storage_leased_bytes`. Zero it once rather than spending or returning it.
      if (this.getMetaValue("org_id")) {
        this.setMetaValue("quota_storage_remaining", "0");
        this.setMetaValue(STORAGE_LEASE_V2_META_KEY, "1");
      }
      return 0;
    }
    return Math.max(0, Number(this.getMetaValue("quota_storage_remaining") ?? "0"));
  }

  private applyQuotaLeaseSync(lease: QuotaLease): void {
    const curOps = this.getMetaValue("quota_resets_at") === lease.resetsAt ? this.remainingOpsSync() : 0;
    const curStorage = this.remainingStorageBytesSync();
    this.setMetaValue("quota_ops_remaining", String(curOps + lease.grantedOps));
    this.setMetaValue("quota_storage_remaining", String(curStorage + lease.grantedStorageBytes));
    this.setMetaValue(STORAGE_LEASE_V2_META_KEY, "1");
    this.setMetaValue("quota_hard_limit", lease.hardLimit ? "1" : "0");
    this.setMetaValue("quota_resets_at", lease.resetsAt);
  }

  refreshQuotaLease(orgId: string, databaseId: string, requestedOps: number): Promise<void> {
    return (this.leaseRefresh ??= this.acquireQuotaLease(orgId, databaseId, requestedOps, 0).finally(() => {
      this.leaseRefresh = undefined;
    }));
  }

  async acquireQuotaLease(
    orgId: string,
    databaseId: string,
    requestedOps: number,
    requestedStorageBytes = 0,
  ): Promise<void> {
    const lease = await this.deps.requestOrgQuotaLease(orgId, {
      databaseId,
      requestedOps,
      requestedStorageBytes,
    });
    if (this.getMetaSync()) {
      this.deps.transactionSync(() => this.applyQuotaLeaseSync(lease));
    }
  }

  private async acquireStorageLease(
    orgId: string,
    databaseId: string,
    requestedStorageBytes: number,
    minStorageBytes: number,
  ): Promise<StorageLeaseRefreshResult> {
    const lease = await this.deps.requestOrgQuotaLease(orgId, {
      databaseId,
      requestedOps: 0,
      requestedStorageBytes,
      minStorageBytes,
    });
    if (this.getMetaSync()) {
      this.deps.transactionSync(() => this.applyQuotaLeaseSync(lease));
    }
    return {
      minStorageBytes,
      grantedStorageBytes: lease.grantedStorageBytes,
      hardLimit: lease.hardLimit,
    };
  }

  private storageQuotaExceededError(remaining: number, needed: number, resetsAt: string): FlamingoError {
    return new FlamingoError("QUOTA_EXCEEDED", "Organization storage quota exhausted.", {
      details: {
        metric: "storage",
        remaining,
        needed,
        scope: "org",
        resetsAt,
      },
      hint: "Delete unused files or databases to free storage, or upgrade your organization's storage limit.",
    });
  }

  private createStorageReservation(deducted: number): StorageQuotaReservation {
    let settled = false;
    return {
      bytes: deducted,
      assertActiveSync: () => {
        if (this.purging) {
          throw new FlamingoError("VERSION_CONFLICT", "Database is being deleted.");
        }
      },
      commit: () => {
        if (settled) return;
        settled = true;
        this.pendingReservedBytes = Math.max(0, this.pendingReservedBytes - deducted);
      },
      release: () => {
        if (settled) return;
        settled = true;
        this.pendingReservedBytes = Math.max(0, this.pendingReservedBytes - deducted);
        if (deducted > 0 && this.getMetaSync()) {
          this.creditStorageQuotaSync(deducted);
        }
      },
    };
  }

  /**
   * Atomically reserve storage bytes from the local lease (refreshing from `OrgDO` as needed)
   * before starting R2 / multipart I/O. Deducts synchronously in the same turn so parallel uploads
   * never race past the local lease and throw spurious `QUOTA_EXCEEDED` errors.
   */
  async reserveStorageQuota(
    meta: Pick<DbMeta, "orgId" | "databaseId">,
    neededBytesRaw: number,
  ): Promise<StorageQuotaReservation> {
    if (this.purging) {
      throw new FlamingoError("VERSION_CONFLICT", "Database is being deleted.");
    }
    const neededBytes = Math.max(0, Math.floor(neededBytesRaw));
    if (neededBytes <= 0) return this.createStorageReservation(0);

    let refreshedOnce = false;
    while (true) {
      if (this.purging) {
        throw new FlamingoError("VERSION_CONFLICT", "Database is being deleted.");
      }
      const remaining = this.remainingStorageBytesSync();
      const hardLimit = this.getMetaValue("quota_hard_limit") !== "0";
      if (remaining >= neededBytes || (!hardLimit && refreshedOnce)) {
        const deducted = Math.min(remaining, neededBytes);
        if (deducted > 0) {
          this.setMetaValue("quota_storage_remaining", String(remaining - deducted));
          this.pendingReservedBytes += deducted;
        }
        return this.createStorageReservation(deducted);
      }

      let result: StorageLeaseRefreshResult;
      if (this.storageLeaseRefresh) {
        result = await this.storageLeaseRefresh.promise;
      } else {
        const shortfall = neededBytes - remaining;
        const requested = Math.max(STORAGE_LEASE_CHUNK_BYTES, shortfall);
        const promise = this.acquireStorageLease(meta.orgId, meta.databaseId, requested, shortfall);
        const inflight: InFlightStorageLeaseRefresh = { minStorageBytes: shortfall, promise };
        this.storageLeaseRefresh = inflight;
        try {
          result = await promise;
        } finally {
          if (this.storageLeaseRefresh === inflight) this.storageLeaseRefresh = undefined;
        }
      }
      refreshedOnce = true;

      if (this.purging) {
        throw new FlamingoError("VERSION_CONFLICT", "Database is being deleted.");
      }
      const updatedRemaining = this.remainingStorageBytesSync();
      const updatedHardLimit = this.getMetaValue("quota_hard_limit") !== "0";
      if (updatedRemaining >= neededBytes || !updatedHardLimit) {
        continue;
      }
      const updatedShortfall = neededBytes - updatedRemaining;
      if (
        result.hardLimit &&
        result.grantedStorageBytes < result.minStorageBytes &&
        result.minStorageBytes <= updatedShortfall
      ) {
        const resetsAt = this.getMetaValue("quota_resets_at") ?? new Date().toISOString();
        throw this.storageQuotaExceededError(updatedRemaining, neededBytes, resetsAt);
      }
    }
  }

  /** Credit unused leased storage bytes back to this database inside `transactionSync()`. */
  creditStorageQuotaSync(bytesRaw: number): void {
    const bytes = Math.max(0, Math.floor(bytesRaw));
    if (bytes <= 0) return;
    const cur = this.remainingStorageBytesSync();
    this.setMetaValue("quota_storage_remaining", String(cur + bytes));
  }

  /**
   * Durably enqueue an idempotent storage lease return in `_usage_outbox` inside `transactionSync()`
   * (e.g., atomically with deleting an aborted or expired staging intent) so OrgDO frees
   * `storage_leased_bytes` cleanly without double-credits or crash windows.
   */
  recordStorageLeaseReturnSync(bytesRaw: number): void {
    const bytes = Math.max(0, Math.floor(bytesRaw));
    if (bytes <= 0) return;
    this.deps.sql.exec(
      `INSERT INTO _usage_outbox (event_id, principal_id, session_id, metric, units, ts)
       VALUES (?, NULL, NULL, ?, ?, ?)`,
      createId("event"),
      STORAGE_LEASE_RETURN_METRIC,
      bytes,
      Date.now(),
    );
    this.deps.scheduleUsageFlush(Date.now() + USAGE_FLUSH_INTERVAL_MS);
  }

  recordStorageAddedSync(bytesRaw: number): void {
    const bytes = Math.max(0, Math.floor(bytesRaw));
    if (bytes <= 0) return;
    this.deps.sql.exec(
      `INSERT INTO _usage_outbox (event_id, principal_id, session_id, metric, units, ts)
       VALUES (?, NULL, NULL, 'asset.ingress_bytes', ?, ?)`,
      createId("event"),
      bytes,
      Date.now(),
    );
    this.deps.scheduleUsageFlush(Date.now() + USAGE_FLUSH_INTERVAL_MS);
  }

  recordStorageFreedSync(bytesRaw: number): void {
    const bytes = Math.max(0, Math.floor(bytesRaw));
    if (bytes <= 0) return;
    this.deps.sql.exec(
      `INSERT INTO _usage_outbox (event_id, principal_id, session_id, metric, units, ts)
       VALUES (?, NULL, NULL, 'asset.ingress_bytes', ?, ?)`,
      createId("event"),
      -bytes,
      Date.now(),
    );
    this.deps.scheduleUsageFlush(Date.now() + USAGE_FLUSH_INTERVAL_MS);
  }

  async ensureQuota(meta: Pick<DbMeta, "orgId" | "databaseId">, neededOps: number): Promise<void> {
    // Other requests may have spent or renewed the lease since this caller read its metadata.
    if (this.remainingOpsSync() >= neededOps) return;
    await this.refreshQuotaLease(
      meta.orgId,
      meta.databaseId,
      Math.max(DEFAULT_LEASE_OPS, neededOps * 2),
    );
    const updated = this.getMetaOrThrow();
    if (updated.quotaHardLimit && updated.quotaOpsRemaining < neededOps) {
      throw new FlamingoError("QUOTA_EXCEEDED", "Organization operation quota exhausted.", {
        details: {
          metric: "ops",
          remaining: updated.quotaOpsRemaining,
          needed: neededOps,
          scope: "org",
          resetsAt: updated.quotaResetsAt,
        },
      });
    }
  }

  chargeUsageSync(
    auth: AuthContext,
    metric: UsageMetric,
    units: number,
    deductFromOpLease = true,
  ): number {
    if (units <= 0) return this.remainingOpsSync();
    this.deps.sql.exec(
      `INSERT INTO _usage_outbox (event_id, principal_id, session_id, metric, units, ts)
       VALUES (?, ?, ?, ?, ?, ?)`,
      createId("event"),
      auth.uid,
      auth.session?.id ?? null,
      metric,
      units,
      Date.now(),
    );
    let remaining = this.remainingOpsSync();
    if (deductFromOpLease) {
      remaining = Math.max(0, remaining - units);
      this.setMetaValue("quota_ops_remaining", String(remaining));
    }
    this.deps.scheduleUsageFlush(Date.now() + USAGE_FLUSH_INTERVAL_MS);
    return remaining;
  }

  async flushUsageOutbox(): Promise<{ flushed: number }> {
    if (this.purging) return { flushed: 0 };
    if (this.activeUsageFlush) {
      await this.activeUsageFlush.catch(() => {});
      if (this.purging) return { flushed: 0 };
    }
    const run = this.flushUsageOutboxOnce();
    this.activeUsageFlush = run;
    try {
      return await run;
    } finally {
      if (this.activeUsageFlush === run) this.activeUsageFlush = undefined;
    }
  }

  private async flushUsageOutboxOnce(): Promise<{ flushed: number }> {
    const meta = this.getMetaOrThrow();
    const rows = this.deps.sql
      .exec<{
        event_id: string;
        principal_id: string | null;
        session_id: string | null;
        metric: string;
        units: number;
        ts: number;
      }>("SELECT * FROM _usage_outbox LIMIT ?", USAGE_FLUSH_BATCH)
      .toArray();
    if (rows.length === 0) return { flushed: 0 };

    const events: QuotaUsageEvent[] = rows.map((r) => ({
      eventId: r.event_id,
      orgId: meta.orgId,
      databaseId: meta.databaseId,
      principalId: r.principal_id,
      sessionId: r.session_id,
      metric: r.metric as QuotaUsageMetric,
      units: r.units,
      ts: r.ts,
    }));

    await this.deps.ingestOrgUsageBatch(meta.orgId, events);

    this.deps.transactionSync(() => {
      for (const r of rows) {
        this.deps.sql.exec("DELETE FROM _usage_outbox WHERE event_id = ?", r.event_id);
      }
    });
    return { flushed: rows.length };
  }

  /* ----------------------------- Inspector Overview & Summary ----------------------------- */

  async inspectOverview(
    auth: AuthContext,
    opts?: InspectOverviewOptions,
  ): Promise<DatabaseInspectorOverview> {
    const meta = this.deps.assertOrg(auth);
    const hydrated = this.deps.hydrateAuth(auth);
    const isOwner = isDatabaseOwner(hydrated);

    const collectionRows = this.deps.sql
      .exec<{ collection_path: string; cnt: number; last_updated: string }>(
        `SELECT collection_path, COUNT(*) AS cnt, MAX(updated_at) AS last_updated
         FROM _records
         GROUP BY collection_path
         ORDER BY collection_path ASC`,
      )
      .toArray();

    const collections = collectionRows.map((r) => ({
      path: r.collection_path,
      count: Number(r.cnt),
      lastUpdatedAt: r.last_updated,
    }));
    const totalRecords = collections.reduce((acc, c) => acc + c.count, 0);
    const hasComments = collections.some((c) => c.path === RESERVED_COMMENTS_COLLECTION);
    const openCommentCount = hasComments
      ? Number(
          this.deps.sql
            .exec<{ cnt: number }>(
              `SELECT COUNT(*) AS cnt
               FROM _records
               WHERE collection_path = ?
                 AND json_valid(data_json)
                 AND COALESCE(json_extract(data_json, '$.status'), 'open') != 'resolved'`,
              RESERVED_COMMENTS_COLLECTION,
            )
            .toArray()[0]?.cnt ?? 0,
        )
      : 0;

    const activePresence = this.deps.liveQuery.listPresenceSync();

    const siteSummary = this.deps.sitesStore.computeSiteSummarySync();
    let initialRecords: DatabaseInspectorOverview["initialRecords"];
    if (opts?.includeInitialRecords) {
      const sorted = [...collections].sort((a, b) => {
        const aIsSys = isReservedPath(a.path);
        const bIsSys = isReservedPath(b.path);
        if (aIsSys !== bIsSys) return aIsSys ? 1 : -1;
        return a.path.localeCompare(b.path);
      });
      let selectedCollection: string | null = opts.initialCollection?.trim() || null;
      if (selectedCollection) {
        try {
          parseCollectionPath(selectedCollection);
        } catch {
          selectedCollection = null;
        }
      }
      if (!selectedCollection) {
        selectedCollection =
          buildCollectionIndex(sorted).roots.find((c) => !isReservedPath(c.path))?.path ??
          sorted[0]?.path ??
          null;
      }
      if (!selectedCollection) {
        initialRecords = { selectedCollection: null, response: null, error: null };
      } else {
        try {
          const response = await this.deps.queryRunner.queryRecords(auth, {
            collection: selectedCollection,
            collectionGroup: false,
            recursive: false,
            limit: validateQueryLimit(opts.recordLimit, 100),
            explain: true,
          });
          initialRecords = { selectedCollection, response, error: null };
        } catch (err) {
          const flg = toFlamingoError(err);
          initialRecords = {
            selectedCollection,
            response: null,
            error: flg.hint ? `${flg.message} (${flg.hint})` : flg.message,
          };
        }
      }
    }

    const base: DatabaseInspectorOverview = {
      database: {
        id: meta.databaseId,
        orgId: meta.orgId,
        name: meta.name,
        seq: meta.seq,
        rulesVersion: meta.rulesVersion,
        quotaOpsRemaining: meta.quotaOpsRemaining,
        hasSite: siteSummary.hasSite,
        siteRoute: siteSummary.siteRoute,
      },
      isOwner,
      agents: this.deps.sessions.listAgentsSync(),
      totalRecords,
      openCommentCount,
      collections,
      activePresence,
      ...(initialRecords ? { initialRecords } : {}),
    };

    if (!isOwner) {
      return base;
    }

    const roles = this.deps.rolesStore.listRolesWithUpdatedAtSync();

    const checkpoints = this.deps.checkpoints.listRecentCheckpointsSync(25);
    const assets = this.deps.assetsStore.listRecentAssetsSync(50);
    const sessions = this.deps.sessions.listRecentSessionsSync(30);
    const indexes = this.deps.indexes.summarySync();

    return {
      ...base,
      rules: this.deps.rulesStore.activeRulesBundle(),
      roles,
      checkpoints,
      assets,
      sessions,
      indexes,
    };
  }

  async summarize(
    auth: AuthContext,
    catalog: DatabaseSummarizeCatalog,
  ): Promise<DatabaseSummary> {
    const meta = this.deps.assertOrg(auth);
    this.deps.hydrateAuth(auth);

    const totalRow = this.deps.sql
      .exec<{ cnt: number }>("SELECT COUNT(*) AS cnt FROM _records")
      .toArray()[0];

    const collectionRows = this.deps.sql
      .exec<{ collection_path: string; cnt: number; last_updated: string }>(
        `SELECT collection_path, COUNT(*) AS cnt, MAX(updated_at) AS last_updated
         FROM _records
         GROUP BY collection_path
         ORDER BY cnt DESC, collection_path ASC
         LIMIT 100`,
      )
      .toArray();

    const pages: Array<{ route: string; contentType: string }> = [];
    for (const { data } of this.deps.records.whereSync("collection_path = ?", [RESERVED_PAGES_COLLECTION], { orderBy: "id ASC", limit: 100 })) {
      if (typeof data.route === "string") {
        pages.push({ route: data.route, contentType: typeof data.contentType === "string" ? data.contentType : "text/html" });
      }
    }
    pages.sort((a, b) => a.route.localeCompare(b.route));

    const apis = this.deps.sql
      .exec<{ id: string }>(
        "SELECT id FROM _records WHERE collection_path = ? ORDER BY id ASC LIMIT 50",
        RESERVED_APIS_COLLECTION,
      )
      .toArray()
      .map((r) => r.id);

    return {
      database: {
        id: meta.databaseId,
        orgId: meta.orgId,
        name: meta.name,
        ownerId: catalog.ownerId,
        folderId: catalog.folderId,
        folderName: catalog.folderName,
        createdAt: catalog.createdAt,
        rulesVersion: meta.rulesVersion,
        isTemplate: catalog.isTemplate,
      },
      totalRecords: Number(totalRow?.cnt ?? 0),
      collections: collectionRows.map((r) => ({
        path: r.collection_path,
        count: Number(r.cnt),
        lastUpdatedAt: r.last_updated,
      })),
      pages,
      apis,
      assets: this.deps.assetsStore.summarizeAssetsSync(),
    };
  }

  /* ----------------------------- Superadmin Maintenance ----------------------------- */

  /**
   * Superadmin-only (guarded by the Worker route): run SQL statements against this database's
   * SQLite storage in one transaction, e.g. for manual data maintenance. Returns each statement's rows.
   */
  async superadminExecSql(
    statements: ReadonlyArray<{ sql: string; params?: unknown[] }>,
  ): Promise<{ results: Array<Record<string, unknown>[]> }> {
    const results = this.deps.transactionSync(() =>
      statements.map(({ sql, params }) =>
        this.deps.sql.exec<Record<string, SqlStorageValue>>(sql, ...((params ?? []) as SqlStorageValue[])).toArray(),
      ),
    );
    // Rules and their compiled form may have changed underneath the cache.
    this.deps.rulesStore.invalidateCache();
    return { results };
  }

  /**
   * Superadmin maintenance: decrypt any legacy sealed SQLite BLOB rows (records, change log,
   * checkpoints/parts, logs, audit log, etc.) back to plain text, and rebuild stale indexes/vectors
   * in plain format. Leaves R2 assets, `$secret`s, OAuth tokens, and `_keys` untouched.
   * Safe to call repeatedly until `done` is `true`.
   */
  async superadminRewritePlaintext(
    options?: SuperadminRewritePlaintextOptions,
  ): Promise<SuperadminRewritePlaintextResult> {
    this.getMetaOrThrow();
    const maxRows = Math.max(1, Math.min(2000, Math.floor(options?.maxRows ?? 500)));
    const maxIndexBatches = Math.max(1, Math.min(50, Math.floor(options?.maxIndexBatches ?? 10)));
    let rewrittenRows = 0;
    let rewrittenCheckpoints = 0;
    let moreRows = false;

    this.deps.transactionSync(() => {
      for (const { table, rowKey, columns } of STORED_TABLES) {
        if (table === "_checkpoint_parts") continue;
        if (rewrittenRows >= maxRows) {
          moreRows = true;
          break;
        }
        const blobPredicate = columns.map((c) => `typeof(${c}) = 'blob'`).join(" OR ");
        const limit = maxRows - rewrittenRows + 1;
        const rows = this.deps.sql
          .exec<Record<string, SqlStorageValue>>(
            `SELECT rowid AS _rowid, ${[...rowKey, ...columns].join(", ")} FROM ${table} WHERE ${blobPredicate} ORDER BY rowid LIMIT ?`,
            limit,
          )
          .toArray();
        if (rows.length > maxRows - rewrittenRows) {
          moreRows = true;
          rows.pop();
        }
        for (const row of rows) {
          const key = rowKey.map((c) => row[c] as string | number);
          const blobCols = columns.filter((c) => row[c] instanceof ArrayBuffer);
          if (blobCols.length === 0) continue;
          const decoded = blobCols.map((c) => this.deps.codec.column(table, c).decodeText(key, row[c]));
          this.deps.sql.exec(
            `UPDATE ${table} SET ${blobCols.map((c) => `${c} = ?`).join(", ")} WHERE rowid = ?`,
            ...decoded,
            row._rowid!,
          );
          rewrittenRows++;
        }
      }

      if (!moreRows) {
        const rewritten = this.deps.checkpoints.rewritePlaintextPartsSync(10);
        rewrittenCheckpoints += rewritten.rewrittenCheckpoints;
        if (rewritten.hasMore) moreRows = true;
      }
    });

    let reindexedBatches = 0;
    let indexesCurrent = this.deps.indexRebuild.currentSync();
    if (!moreRows && !indexesCurrent) {
      for (let i = 0; i < maxIndexBatches && !indexesCurrent; i++) {
        indexesCurrent = this.deps.indexRebuild.rebuildBatchSync();
        reindexedBatches++;
      }
      if (!indexesCurrent) this.deps.scheduleReindex(Date.now());
    }

    return {
      done: !moreRows && indexesCurrent,
      rewrittenRows,
      rewrittenCheckpoints,
      reindexedBatches,
      indexesCurrent,
    };
  }
}
