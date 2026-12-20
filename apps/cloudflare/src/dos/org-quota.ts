import {
  FlamingoError,
  USAGE_METRICS,
  type QuotaLease,
  type UsageEvent,
  type UsageMetric,
  type UsageReport,
} from "@flamingo/protocol";

export const DEFAULT_OPS_LIMIT = 1_000_000;
export const DEFAULT_STORAGE_LIMIT_BYTES = 10 * 1024 * 1024 * 1024; // 10 GiB
/** Tight bounds enforced while an organization is an unclaimed temporary ("burner") workspace. */
export const TEMPORARY_OPS_LIMIT = 10_000;
export const TEMPORARY_STORAGE_LIMIT_BYTES = 50 * 1024 * 1024; // 50 MiB
export const TEMPORARY_MAX_DATABASES = 5;
export const PROMOTED_TEMPORARY_OPS_LIMIT = 250_000;

const DEFAULT_LEASE_STORAGE_BYTES = 50 * 1024 * 1024;
const SOFT_CAP_WARNING_RATIO = 0.8;

/** Internal outbox metric returning unused leased storage bytes back to `OrgDO` idempotently. */
export const STORAGE_LEASE_RETURN_METRIC = "storage.lease_return" as const;
/** Internal outbox metric returning unused leased ops back to `OrgDO` idempotently. */
export const OPS_LEASE_RETURN_METRIC = "ops.lease_return" as const;
export type QuotaUsageMetric =
  | UsageMetric
  | typeof STORAGE_LEASE_RETURN_METRIC
  | typeof OPS_LEASE_RETURN_METRIC;
export type QuotaUsageEvent = Omit<UsageEvent, "metric"> & { metric: QuotaUsageMetric };

export const QUOTA_TABLES_SQL = `
  CREATE TABLE IF NOT EXISTS _usage_events (
    event_id TEXT PRIMARY KEY,
    database_id TEXT,
    principal_id TEXT,
    session_id TEXT,
    metric TEXT NOT NULL,
    units INTEGER NOT NULL,
    ts INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_usage_events_ts ON _usage_events (ts);
  CREATE INDEX IF NOT EXISTS idx_usage_events_db ON _usage_events (database_id, metric);

  CREATE TABLE IF NOT EXISTS _usage_rollups (
    bucket_hour TEXT NOT NULL,
    database_id TEXT NOT NULL,
    metric TEXT NOT NULL,
    units INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (bucket_hour, database_id, metric)
  );
`;

export function billingPeriod(now: Date): { periodStart: string; periodEnd: string } {
  const periodStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)).toISOString();
  const periodEnd = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1)).toISOString();
  return { periodStart, periodEnd };
}

export interface OrgQuotaMetaRow {
  org_id: string;
  plan: string;
  ops_limit: number;
  ops_leased: number;
  ops_used: number;
  storage_limit_bytes: number;
  storage_leased_bytes: number;
  storage_used_bytes: number;
  hard_limit: number;
  period_start: string;
  period_end: string;
  temporary: number;
}

export interface OrgQuotaDependencies {
  sql: SqlStorage;
  transaction<T>(fn: () => T): T;
  getQuotaMetaOrNull(): OrgQuotaMetaRow | null;
  getQuotaMetaOrThrow(): OrgQuotaMetaRow;
}

/**
 * Org-wide quota leasing, monthly billing-cycle rollover, plan limit checks, and
 * idempotent usage ledger (`_usage_events`, `_usage_rollups`).
 */
export class OrgQuotaStore {
  constructor(private readonly deps: OrgQuotaDependencies) {}

  /**
   * Called inside a transaction reading or updating the current month's counters.
   * Advances `period_start`/`period_end` and zeroes `ops_used`/`ops_leased` once `period_end` passes.
   */
  rolloverIfNeededSync<T extends OrgQuotaMetaRow>(meta: T, now = new Date()): T {
    if (now.getTime() < Date.parse(meta.period_end)) return meta;
    const { periodStart, periodEnd } = billingPeriod(now);
    this.deps.sql.exec(
      "UPDATE _org_meta SET period_start = ?, period_end = ?, ops_used = 0, ops_leased = 0 WHERE org_id = ?",
      periodStart,
      periodEnd,
      meta.org_id,
    );
    return { ...meta, period_start: periodStart, period_end: periodEnd, ops_used: 0, ops_leased: 0 };
  }

  /** Roll over the billing period when the org has been initialized (e.g. during alarm runs). */
  rolloverIfInitializedSync(now = new Date()): void {
    const meta = this.deps.getQuotaMetaOrNull();
    if (meta) this.rolloverIfNeededSync(meta, now);
  }

  private currentQuotaMetaSync(now = new Date()): OrgQuotaMetaRow {
    return this.rolloverIfNeededSync(this.deps.getQuotaMetaOrThrow(), now);
  }

  formatQuotaSummary(
    meta: Pick<
      OrgQuotaMetaRow,
      "ops_limit" | "ops_used" | "storage_limit_bytes" | "storage_used_bytes" | "period_end"
    >,
  ): UsageReport["quota"] {
    return {
      opsLimit: meta.ops_limit,
      opsUsed: meta.ops_used,
      opsRemaining: Math.max(0, meta.ops_limit - meta.ops_used),
      storageBytesLimit: meta.storage_limit_bytes,
      storageBytesUsed: meta.storage_used_bytes,
      resetsAt: meta.period_end,
    };
  }

  /** Enforce plan database-count bounds (currently unclaimed temporary workspaces). */
  assertCanCreateDatabaseSync(meta: Pick<OrgQuotaMetaRow, "temporary">): void {
    if (meta.temporary !== 1) return;
    const dbCount =
      this.deps.sql.exec<{ cnt: number }>("SELECT COUNT(*) AS cnt FROM _databases").toArray()[0]?.cnt ?? 0;
    if (dbCount >= TEMPORARY_MAX_DATABASES) {
      throw new FlamingoError(
        "QUOTA_EXCEEDED",
        `Temporary workspaces can hold at most ${TEMPORARY_MAX_DATABASES} databases.`,
        {
          details: { limit: TEMPORARY_MAX_DATABASES, current: dbCount },
          hint: "Claim your temporary workspace via your Bouncer claim URL to lift temporary limits, or delete an unused database.",
        },
      );
    }
  }

  /** Return unused leased ops from a deleted database to the org (current period only). */
  returnLeasedOpsSync(returnedOpsRaw: number | undefined, quotaResetsAt: string | null | undefined): void {
    const currentMeta = this.currentQuotaMetaSync();
    const returnedOps = Math.max(0, Math.floor(returnedOpsRaw ?? 0));
    if (returnedOps > 0 && (!quotaResetsAt || quotaResetsAt === currentMeta.period_end)) {
      this.deps.sql.exec(
        "UPDATE _org_meta SET ops_leased = MAX(ops_used, ops_leased - ?) WHERE org_id = ?",
        returnedOps,
        currentMeta.org_id,
      );
    }
  }

  /** Return unused or purged leased storage (and optionally freed used storage) from a database to the org. */
  returnLeasedStorageSync(returnedStorageRaw: number | undefined, freedUsedStorageRaw = 0): void {
    const currentMeta = this.deps.getQuotaMetaOrThrow();
    const returnedStorage = Math.max(0, Math.floor(returnedStorageRaw ?? 0));
    const freedUsed = Math.max(0, Math.floor(freedUsedStorageRaw ?? 0));
    if (returnedStorage <= 0 && freedUsed <= 0) return;
    const nextUsed = Math.max(0, currentMeta.storage_used_bytes - freedUsed);
    const currentLeased = Math.max(currentMeta.storage_used_bytes, currentMeta.storage_leased_bytes ?? 0);
    const nextLeased = Math.max(nextUsed, currentLeased - returnedStorage);
    this.deps.sql.exec(
      "UPDATE _org_meta SET storage_used_bytes = ?, storage_leased_bytes = ? WHERE org_id = ?",
      nextUsed,
      nextLeased,
      currentMeta.org_id,
    );
  }

  /** One-time migration from legacy `__tenant__` rollup bucket to `__org__`. */
  migrateTenantRollupBucketSync(): void {
    this.deps.sql.exec("UPDATE _usage_rollups SET database_id = '__org__' WHERE database_id = '__tenant__'");
  }

  /**
   * Grant an op/storage quota lease to an active DatabaseDO so it can deduct
   * synchronously inside transactionSync() with zero per-request cross-DO latency.
   */
  leaseQuota(input: {
    databaseId: string;
    requestedOps: number;
    minOps?: number;
    requestedStorageBytes?: number;
    minStorageBytes?: number;
  }): QuotaLease {
    return this.deps.transaction(() => {
      const meta = this.currentQuotaMetaSync();
      const requestedOps = Math.max(0, Math.floor(input.requestedOps));
      const minOps = Math.max(0, Math.floor(input.minOps ?? 0));
      const remainingOps = Math.max(0, meta.ops_limit - meta.ops_leased);
      let grantedOps: number;
      if (meta.hard_limit === 1) {
        if (minOps > 0 && remainingOps < minOps) {
          // Never hoard a partial lease that cannot satisfy the caller's immediate op.
          grantedOps = 0;
        } else {
          const cappedOps =
            minOps > 0
              ? Math.min(requestedOps, Math.max(minOps, Math.floor(meta.ops_limit * 0.1)))
              : Math.min(requestedOps, Math.max(1, Math.floor(meta.ops_limit * 0.1)));
          grantedOps = Math.min(cappedOps, remainingOps);
        }
      } else {
        grantedOps = requestedOps;
      }

      const leasedOrUsed = Math.max(meta.storage_used_bytes, meta.storage_leased_bytes ?? 0);
      const remainingStorage = Math.max(0, meta.storage_limit_bytes - leasedOrUsed);
      const requestedStorage = Math.max(
        0,
        Math.floor(input.requestedStorageBytes ?? DEFAULT_LEASE_STORAGE_BYTES),
      );
      const minStorage = Math.max(0, Math.floor(input.minStorageBytes ?? 0));
      let grantedStorageBytes: number;
      if (meta.hard_limit === 1) {
        if (minStorage > 0 && remainingStorage < minStorage) {
          // Never hoard a partial lease that cannot satisfy the caller's immediate need.
          grantedStorageBytes = 0;
        } else {
          const cappedRequest =
            minStorage > 0
              ? Math.min(
                  requestedStorage,
                  Math.max(minStorage, Math.floor(meta.storage_limit_bytes * 0.1)),
                )
              : requestedStorage;
          grantedStorageBytes = Math.min(cappedRequest, remainingStorage);
        }
      } else {
        grantedStorageBytes = requestedStorage;
      }

      if (grantedOps > 0) {
        this.deps.sql.exec(
          "UPDATE _org_meta SET ops_leased = ops_leased + ? WHERE org_id = ?",
          grantedOps,
          meta.org_id,
        );
      }
      if (grantedStorageBytes > 0) {
        this.deps.sql.exec(
          "UPDATE _org_meta SET storage_leased_bytes = MAX(storage_used_bytes, storage_leased_bytes) + ? WHERE org_id = ?",
          grantedStorageBytes,
          meta.org_id,
        );
      }

      const softCapWarning = meta.ops_leased + grantedOps >= meta.ops_limit * SOFT_CAP_WARNING_RATIO;
      return {
        databaseId: input.databaseId,
        grantedOps,
        grantedStorageBytes,
        hardLimit: meta.hard_limit === 1,
        softCapWarning,
        resetsAt: meta.period_end,
      };
    });
  }

  /** Idempotent ingestion of batched UsageEvents flushed from DatabaseDOs. */
  reportUsage(events: readonly QuotaUsageEvent[]): { ingested: number } {
    const ingested = this.deps.transaction(() => {
      const meta = this.currentQuotaMetaSync();
      let count = 0;
      const start = Date.parse(meta.period_start);
      const end = Date.parse(meta.period_end);
      let opDelta = 0;
      let opsLeaseReturn = 0;
      let storageDelta = 0;
      let freedStorageBytes = 0;
      let leaseReturnBytes = 0;

      const hasDbScopedLeaseEvent = events.some(
        (ev) =>
          ev.databaseId !== null &&
          (ev.metric === "asset.ingress_bytes" ||
            ev.metric === STORAGE_LEASE_RETURN_METRIC ||
            ev.metric === OPS_LEASE_RETURN_METRIC),
      );
      const liveDatabaseIds = hasDbScopedLeaseEvent
        ? new Set(
            this.deps.sql
              .exec<{ id: string }>("SELECT id FROM _databases")
              .toArray()
              .map((r) => r.id),
          )
        : null;

      for (const ev of events) {
        const isDbScopedLeaseEvent =
          ev.metric === "asset.ingress_bytes" ||
          ev.metric === STORAGE_LEASE_RETURN_METRIC ||
          ev.metric === OPS_LEASE_RETURN_METRIC;
        // Ignore late in-flight storage or lease-return flushes from databases that have already been deleted.
        if (isDbScopedLeaseEvent && ev.databaseId !== null && liveDatabaseIds && !liveDatabaseIds.has(ev.databaseId)) {
          continue;
        }
        const res = this.deps.sql.exec(
          `INSERT OR IGNORE INTO _usage_events (event_id, database_id, principal_id, session_id, metric, units, ts)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
          ev.eventId,
          ev.databaseId,
          ev.principalId,
          ev.sessionId,
          ev.metric,
          ev.units,
          ev.ts,
        );
        if (res.rowsWritten > 0) {
          count++;
          if (
            ev.units > 0 &&
            ev.metric !== STORAGE_LEASE_RETURN_METRIC &&
            ev.metric !== OPS_LEASE_RETURN_METRIC
          ) {
            const hour = new Date(ev.ts).toISOString().slice(0, 13);
            this.deps.sql.exec(
              `INSERT INTO _usage_rollups (bucket_hour, database_id, metric, units)
               VALUES (?, ?, ?, ?)
               ON CONFLICT(bucket_hour, database_id, metric) DO UPDATE SET units = units + excluded.units`,
              hour,
              ev.databaseId ?? "__org__",
              ev.metric,
              ev.units,
            );
          }
          if (
            ev.metric === "op.read" ||
            ev.metric === "op.write" ||
            ev.metric === "op.delete" ||
            ev.metric === "rt.event" ||
            ev.metric === "mcp.tool_call"
          ) {
            // Late outbox deliveries still belong in the ledger and their original hourly bucket.
            if (ev.ts >= start && ev.ts < end) opDelta += ev.units;
          } else if (ev.metric === OPS_LEASE_RETURN_METRIC) {
            if (ev.units > 0 && ev.ts >= start && ev.ts < end) opsLeaseReturn += ev.units;
          } else if (ev.metric === "asset.ingress_bytes") {
            storageDelta += ev.units;
            if (ev.units < 0) freedStorageBytes += -ev.units;
          } else if (ev.metric === STORAGE_LEASE_RETURN_METRIC) {
            if (ev.units > 0) leaseReturnBytes += ev.units;
          }
        }
      }

      if (
        opDelta !== 0 ||
        opsLeaseReturn !== 0 ||
        storageDelta !== 0 ||
        freedStorageBytes !== 0 ||
        leaseReturnBytes !== 0
      ) {
        const nextOpsUsed = meta.ops_used + opDelta;
        const nextOpsLeased = Math.max(nextOpsUsed, meta.ops_leased - opsLeaseReturn);
        const nextUsed = Math.max(0, meta.storage_used_bytes + storageDelta);
        const currentLeased = Math.max(meta.storage_used_bytes, meta.storage_leased_bytes ?? 0);
        const nextLeased = Math.max(nextUsed, currentLeased - freedStorageBytes - leaseReturnBytes);
        this.deps.sql.exec(
          `UPDATE _org_meta
           SET ops_used = ?,
               ops_leased = ?,
               storage_used_bytes = ?,
               storage_leased_bytes = ?
           WHERE org_id = ?`,
          nextOpsUsed,
          nextOpsLeased,
          nextUsed,
          nextLeased,
          meta.org_id,
        );
      }
      return count;
    });

    return { ingested };
  }

  getUsageSummary(input?: { databaseId?: string }): UsageReport {
    const meta = this.deps.transaction(() => this.currentQuotaMetaSync());
    const totals = Object.fromEntries(USAGE_METRICS.map((m) => [m, 0])) as Record<
      UsageMetric,
      number
    >;

    const rows = this.deps.sql
      .exec<{ metric: string; total: number }>(
        `SELECT metric, SUM(units) as total FROM _usage_rollups
         WHERE bucket_hour >= ? AND bucket_hour < ? ${input?.databaseId ? "AND database_id = ?" : ""}
         GROUP BY metric`,
        meta.period_start.slice(0, 13),
        meta.period_end.slice(0, 13),
        ...(input?.databaseId ? [input.databaseId] : []),
      )
      .toArray();

    for (const r of rows) {
      if (r.metric in totals) {
        totals[r.metric as UsageMetric] = r.total;
      }
    }

    return {
      orgId: meta.org_id,
      databaseId: input?.databaseId,
      periodStart: meta.period_start,
      periodEnd: meta.period_end,
      totals,
      quota: this.formatQuotaSummary(meta),
    };
  }
}
