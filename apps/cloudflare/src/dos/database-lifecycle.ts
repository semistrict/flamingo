import type {
  AuditActor,
  AuthContext,
  DatabaseSummary,
  UsageMetric,
} from "@flamingo/protocol";
import { inspectOverview, summarizeDatabase } from "./lifecycle/inspection.ts";
import { superadminExecSql, superadminRewritePlaintext } from "./lifecycle/maintenance.ts";
import {
  deleteMetaValue,
  getMetaOrThrow,
  getMetaSync,
  getMetaValue,
  remainingOpsSync,
  remainingStorageBytesSync,
  setMetaValue,
} from "./lifecycle/meta.ts";
import { initializeDatabase, purgeAllData, setDatabaseName } from "./lifecycle/purge.ts";
import {
  acquireQuotaLease,
  beginRestoreRollback,
  creditStorageQuotaSync,
  discardOpsLeaseSync,
  discardStorageLeaseSync,
  drainAndDiscardStorageLease,
  endRestoreRollback,
  ensureQuota,
  refreshQuotaLease,
  reserveStorageQuota,
} from "./lifecycle/quota.ts";
import {
  chargeUsageSync,
  flushUsageOutbox,
  recordStorageAddedSync,
  recordStorageFreedSync,
  recordStorageLeaseReturnSync,
  returnUnusedOpsLeaseSync,
} from "./lifecycle/usage-outbox.ts";
import {
  createLifecycleRuntimeState,
  type DatabaseInspectorOverview,
  type DatabaseLifecycleDependencies,
  type DatabaseSummarizeCatalog,
  type DbMeta,
  type InitializeDatabaseInput,
  type InspectOverviewOptions,
  type LifecycleRuntimeState,
  type ReturnUnusedOpsLeaseOptions,
  type ReturnUnusedOpsLeaseResult,
  type StorageQuotaReservation,
  type SuperadminRewritePlaintextOptions,
  type SuperadminRewritePlaintextResult,
} from "./lifecycle/types.ts";

export {
  IDLE_OPS_LEASE_RETURN_MS,
  META_TABLE_SQL,
  STORAGE_LEASE_V2_META_KEY,
  USAGE_FLUSH_BATCH,
  USAGE_OUTBOX_TABLE_SQL,
  type DatabaseInspectorOverview,
  type DatabaseLifecycleDependencies,
  type DatabaseSummarizeCatalog,
  type DbMeta,
  type InitializeDatabaseInput,
  type InspectOverviewOptions,
  type ReturnUnusedOpsLeaseOptions,
  type ReturnUnusedOpsLeaseResult,
  type StorageQuotaReservation,
  type SuperadminRewritePlaintextOptions,
  type SuperadminRewritePlaintextResult,
} from "./lifecycle/types.ts";

/**
 * Database lifecycle, metadata, OrgDO quota leasing & usage outbox flushing, inspector overview,
 * catalog summary, and superadmin maintenance sub-store for `DatabaseDO`.
 */
export class DatabaseLifecycleStore {
  private readonly state: LifecycleRuntimeState = createLifecycleRuntimeState();

  constructor(private readonly deps: DatabaseLifecycleDependencies) {}

  getMetaValue(key: string): string | null {
    return getMetaValue(this.deps.sql, key);
  }

  setMetaValue(key: string, value: string): void {
    setMetaValue(this.deps.sql, key, value);
  }

  deleteMetaValue(key: string): void {
    deleteMetaValue(this.deps.sql, key);
  }

  getMetaSync(): DbMeta | null {
    return getMetaSync(this.deps.sql);
  }

  getMetaOrThrow(): DbMeta {
    return getMetaOrThrow(this.deps.sql);
  }

  async initialize(input: InitializeDatabaseInput): Promise<{ initialized: true; databaseId: string }> {
    return initializeDatabase(this.deps, this.state, input);
  }

  async purgeAllData(): Promise<{
    purged: true;
    returnedOps: number;
    returnedStorageBytes: number;
    freedUsedStorageBytes: number;
    quotaResetsAt: string | null;
  }> {
    return purgeAllData(this.deps, this.state);
  }

  async setName(name: string, actor?: AuditActor | null): Promise<void> {
    return setDatabaseName(this.deps, name, actor);
  }

  remainingOpsSync(resetsAt: string | null = this.getMetaValue("quota_resets_at")): number {
    return remainingOpsSync(this.deps.sql, resetsAt);
  }

  remainingStorageBytesSync(): number {
    return remainingStorageBytesSync(this.deps.sql);
  }

  refreshQuotaLease(orgId: string, databaseId: string, requestedOps: number, minOps?: number): Promise<void> {
    return refreshQuotaLease(this.deps, this.state, orgId, databaseId, requestedOps, minOps);
  }

  async acquireQuotaLease(
    orgId: string,
    databaseId: string,
    requestedOps: number,
    requestedStorageBytes = 0,
    minOps?: number,
  ): Promise<void> {
    return acquireQuotaLease(this.deps, orgId, databaseId, requestedOps, requestedStorageBytes, minOps);
  }

  async reserveStorageQuota(
    meta: Pick<DbMeta, "orgId" | "databaseId">,
    neededBytesRaw: number,
  ): Promise<StorageQuotaReservation> {
    return reserveStorageQuota(this.deps, this.state, meta, neededBytesRaw);
  }

  creditStorageQuotaSync(bytesRaw: number): void {
    creditStorageQuotaSync(this.deps.sql, bytesRaw);
  }

  discardStorageLeaseSync(): number {
    return discardStorageLeaseSync(this.deps);
  }

  discardOpsLeaseSync(): number {
    return discardOpsLeaseSync(this.deps);
  }

  async drainAndDiscardStorageLease(): Promise<number> {
    return drainAndDiscardStorageLease(this.deps, this.state);
  }

  async beginRestoreRollback(): Promise<number> {
    return beginRestoreRollback(this.deps, this.state);
  }

  endRestoreRollback(): void {
    endRestoreRollback(this.state);
  }

  recordStorageLeaseReturnSync(bytesRaw: number, eventId?: string): void {
    recordStorageLeaseReturnSync(this.deps, bytesRaw, eventId);
  }

  recordStorageAddedSync(bytesRaw: number): void {
    recordStorageAddedSync(this.deps, bytesRaw);
  }

  recordStorageFreedSync(bytesRaw: number, eventId?: string): void {
    recordStorageFreedSync(this.deps, bytesRaw, eventId);
  }

  async ensureQuota(meta: Pick<DbMeta, "orgId" | "databaseId">, neededOps: number): Promise<void> {
    return ensureQuota(this.deps, this.state, meta, neededOps);
  }

  chargeUsageSync(
    auth: AuthContext,
    metric: UsageMetric,
    units: number,
    deductFromOpLease = true,
  ): number {
    return chargeUsageSync(this.deps, this.state, auth, metric, units, deductFromOpLease);
  }

  returnUnusedOpsLeaseSync(opts?: ReturnUnusedOpsLeaseOptions): ReturnUnusedOpsLeaseResult {
    return returnUnusedOpsLeaseSync(this.deps, this.state, opts);
  }

  async flushUsageOutbox(): Promise<{ flushed: number }> {
    return flushUsageOutbox(this.deps, this.state);
  }

  async inspectOverview(
    auth: AuthContext,
    opts?: InspectOverviewOptions,
  ): Promise<DatabaseInspectorOverview> {
    return inspectOverview(this.deps, auth, opts);
  }

  async summarize(
    auth: AuthContext,
    catalog: DatabaseSummarizeCatalog,
  ): Promise<DatabaseSummary> {
    return summarizeDatabase(this.deps, auth, catalog);
  }

  async superadminExecSql(
    statements: ReadonlyArray<{ sql: string; params?: unknown[] }>,
  ): Promise<{ results: Array<Record<string, unknown>[]> }> {
    return superadminExecSql(this.deps, statements);
  }

  async superadminRewritePlaintext(
    options?: SuperadminRewritePlaintextOptions,
  ): Promise<SuperadminRewritePlaintextResult> {
    return superadminRewritePlaintext(this.deps, options);
  }
}
