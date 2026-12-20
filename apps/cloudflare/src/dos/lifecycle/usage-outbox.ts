import { createId, FlamingoError, type AuthContext, type UsageMetric } from "@flamingo/protocol";
import {
  OPS_LEASE_RETURN_METRIC,
  STORAGE_LEASE_RETURN_METRIC,
  type QuotaUsageEvent,
  type QuotaUsageMetric,
} from "../org-quota.ts";
import { getMetaOrThrow, getMetaSync, remainingOpsSync, setMetaValue } from "./meta.ts";
import {
  USAGE_FLUSH_BATCH,
  USAGE_FLUSH_INTERVAL_MS,
  type DatabaseLifecycleDependencies,
  type LifecycleRuntimeState,
} from "./types.ts";

/**
 * Durably enqueue an idempotent storage lease return in `_usage_outbox` inside `transactionSync()`
 * (e.g., atomically with deleting an aborted or expired staging intent) so OrgDO frees
 * `storage_leased_bytes` cleanly without double-credits or crash windows.
 */
export function recordStorageLeaseReturnSync(
  deps: DatabaseLifecycleDependencies,
  bytesRaw: number,
  eventId?: string,
): void {
  const bytes = Math.max(0, Math.floor(bytesRaw));
  if (bytes <= 0) return;
  deps.sql.exec(
    `INSERT OR IGNORE INTO _usage_outbox (event_id, principal_id, session_id, metric, units, ts)
     VALUES (?, NULL, NULL, ?, ?, ?)`,
    eventId ?? createId("event"),
    STORAGE_LEASE_RETURN_METRIC,
    bytes,
    Date.now(),
  );
  deps.scheduleUsageFlush(Date.now() + USAGE_FLUSH_INTERVAL_MS);
}

export function recordStorageAddedSync(deps: DatabaseLifecycleDependencies, bytesRaw: number): void {
  const bytes = Math.max(0, Math.floor(bytesRaw));
  if (bytes <= 0) return;
  deps.sql.exec(
    `INSERT INTO _usage_outbox (event_id, principal_id, session_id, metric, units, ts)
     VALUES (?, NULL, NULL, 'asset.ingress_bytes', ?, ?)`,
    createId("event"),
    bytes,
    Date.now(),
  );
  deps.scheduleUsageFlush(Date.now() + USAGE_FLUSH_INTERVAL_MS);
}

export function recordStorageFreedSync(
  deps: DatabaseLifecycleDependencies,
  bytesRaw: number,
  eventId?: string,
): void {
  const bytes = Math.max(0, Math.floor(bytesRaw));
  if (bytes <= 0) return;
  deps.sql.exec(
    `INSERT OR IGNORE INTO _usage_outbox (event_id, principal_id, session_id, metric, units, ts)
     VALUES (?, NULL, NULL, 'asset.ingress_bytes', ?, ?)`,
    eventId ?? createId("event"),
    -bytes,
    Date.now(),
  );
  deps.scheduleUsageFlush(Date.now() + USAGE_FLUSH_INTERVAL_MS);
}

export function chargeUsageSync(
  deps: DatabaseLifecycleDependencies,
  auth: AuthContext,
  metric: UsageMetric,
  units: number,
  deductFromOpLease = true,
): number {
  if (units <= 0) return remainingOpsSync(deps.sql);
  deps.sql.exec(
    `INSERT INTO _usage_outbox (event_id, principal_id, session_id, metric, units, ts)
     VALUES (?, ?, ?, ?, ?, ?)`,
    createId("event"),
    auth.uid,
    auth.session?.id ?? null,
    metric,
    units,
    Date.now(),
  );
  let remaining = remainingOpsSync(deps.sql);
  if (deductFromOpLease) {
    remaining = Math.max(0, remaining - units);
    setMetaValue(deps.sql, "quota_ops_remaining", String(remaining));
  }
  deps.scheduleUsageFlush(Date.now() + USAGE_FLUSH_INTERVAL_MS);
  return remaining;
}

/**
 * Zero the local unused ops lease inside `transactionSync()` and durably enqueue an
 * idempotent `ops.lease_return` event in `_usage_outbox` so `OrgDO` reclaims idle capacity.
 * Returns the number of ops enqueued for return.
 */
export function returnUnusedOpsLeaseSync(
  deps: DatabaseLifecycleDependencies,
  state?: LifecycleRuntimeState,
): number {
  if (state?.purging || state?.restoring || state?.leaseRefresh) return 0;
  return deps.transactionSync(() => {
    if (!getMetaSync(deps.sql)) return 0;
    const remaining = Math.max(0, Math.floor(remainingOpsSync(deps.sql)));
    if (remaining <= 0) return 0;
    setMetaValue(deps.sql, "quota_ops_remaining", "0");
    deps.sql.exec(
      `INSERT INTO _usage_outbox (event_id, principal_id, session_id, metric, units, ts)
       VALUES (?, NULL, NULL, ?, ?, ?)`,
      createId("event"),
      OPS_LEASE_RETURN_METRIC,
      remaining,
      Date.now(),
    );
    return remaining;
  });
}

export async function flushUsageOutbox(
  deps: DatabaseLifecycleDependencies,
  state: LifecycleRuntimeState,
): Promise<{ flushed: number }> {
  if (state.purging) return { flushed: 0 };
  if (state.activeUsageFlush) {
    await state.activeUsageFlush.catch(() => {});
    if (state.purging) return { flushed: 0 };
  }
  const run = flushUsageOutboxOnce(deps);
  state.activeUsageFlush = run;
  try {
    return await run;
  } finally {
    if (state.activeUsageFlush === run) state.activeUsageFlush = undefined;
  }
}

/**
 * Unconditionally drain every row in `_usage_outbox` in sequential batches until empty.
 * Throws if flushing stops making progress so a rollback never drops unbilled usage or lease returns.
 */
export async function flushAllUsageOutbox(
  deps: DatabaseLifecycleDependencies,
  state: LifecycleRuntimeState,
): Promise<number> {
  let total = 0;
  while (true) {
    const pending = Number(
      deps.sql.exec<{ cnt: number }>("SELECT COUNT(*) AS cnt FROM _usage_outbox").one().cnt ?? 0,
    );
    if (pending <= 0) return total;
    const { flushed } = await flushUsageOutbox(deps, state);
    if (flushed <= 0) {
      throw new FlamingoError(
        "VERSION_CONFLICT",
        "Failed to flush pending usage events before checkpoint rollback.",
      );
    }
    total += flushed;
  }
}

async function flushUsageOutboxOnce(deps: DatabaseLifecycleDependencies): Promise<{ flushed: number }> {
  const meta = getMetaOrThrow(deps.sql);
  const rows = deps.sql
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

  await deps.ingestOrgUsageBatch(meta.orgId, events);

  deps.transactionSync(() => {
    for (const r of rows) {
      deps.sql.exec("DELETE FROM _usage_outbox WHERE event_id = ?", r.event_id);
    }
  });
  return { flushed: rows.length };
}
