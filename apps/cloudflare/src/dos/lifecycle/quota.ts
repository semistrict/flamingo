import { FlamingoError, type QuotaLease } from "@flamingo/protocol";
import {
  getMetaOrThrow,
  getMetaSync,
  getMetaValue,
  remainingOpsSync,
  remainingStorageBytesSync,
  setMetaValue,
} from "./meta.ts";
import { flushUsageOutbox, recordStorageLeaseReturnSync } from "./usage-outbox.ts";
import {
  DEFAULT_LEASE_OPS,
  STORAGE_LEASE_CHUNK_BYTES,
  STORAGE_LEASE_V2_META_KEY,
  type DatabaseLifecycleDependencies,
  type DbMeta,
  type InFlightStorageLeaseRefresh,
  type LifecycleRuntimeState,
  type StorageLeaseRefreshResult,
  type StorageQuotaReservation,
} from "./types.ts";

function applyQuotaLeaseSync(sql: SqlStorage, lease: QuotaLease): void {
  const curOps = getMetaValue(sql, "quota_resets_at") === lease.resetsAt ? remainingOpsSync(sql) : 0;
  const curStorage = remainingStorageBytesSync(sql);
  setMetaValue(sql, "quota_ops_remaining", String(curOps + lease.grantedOps));
  setMetaValue(sql, "quota_storage_remaining", String(curStorage + lease.grantedStorageBytes));
  setMetaValue(sql, STORAGE_LEASE_V2_META_KEY, "1");
  setMetaValue(sql, "quota_hard_limit", lease.hardLimit ? "1" : "0");
  setMetaValue(sql, "quota_resets_at", lease.resetsAt);
}

export function refreshQuotaLease(
  deps: DatabaseLifecycleDependencies,
  state: LifecycleRuntimeState,
  orgId: string,
  databaseId: string,
  requestedOps: number,
): Promise<void> {
  if (state.purging) return Promise.resolve();
  return (state.leaseRefresh ??= acquireQuotaLease(deps, orgId, databaseId, requestedOps, 0).finally(() => {
    state.leaseRefresh = undefined;
  }));
}

export async function acquireQuotaLease(
  deps: DatabaseLifecycleDependencies,
  orgId: string,
  databaseId: string,
  requestedOps: number,
  requestedStorageBytes = 0,
): Promise<void> {
  const lease = await deps.requestOrgQuotaLease(orgId, {
    databaseId,
    requestedOps,
    requestedStorageBytes,
  });
  if (getMetaSync(deps.sql)) {
    deps.transactionSync(() => applyQuotaLeaseSync(deps.sql, lease));
  }
}

async function acquireStorageLease(
  deps: DatabaseLifecycleDependencies,
  orgId: string,
  databaseId: string,
  requestedStorageBytes: number,
  minStorageBytes: number,
): Promise<StorageLeaseRefreshResult> {
  const lease = await deps.requestOrgQuotaLease(orgId, {
    databaseId,
    requestedOps: 0,
    requestedStorageBytes,
    minStorageBytes,
  });
  if (getMetaSync(deps.sql)) {
    deps.transactionSync(() => applyQuotaLeaseSync(deps.sql, lease));
  }
  return {
    minStorageBytes,
    grantedStorageBytes: lease.grantedStorageBytes,
    hardLimit: lease.hardLimit,
  };
}

function storageQuotaExceededError(remaining: number, needed: number, resetsAt: string): FlamingoError {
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

function createStorageReservation(
  deps: DatabaseLifecycleDependencies,
  state: LifecycleRuntimeState,
  deducted: number,
  generation = state.purgeGeneration,
): StorageQuotaReservation {
  let settled = false;
  return {
    bytes: deducted,
    assertActiveSync: () => {
      if (state.purging || state.purgeGeneration !== generation || !getMetaSync(deps.sql)) {
        throw new FlamingoError("VERSION_CONFLICT", "Database is being deleted.");
      }
    },
    commit: () => {
      if (settled) return;
      settled = true;
      if (state.purgeGeneration === generation) {
        state.pendingReservedBytes = Math.max(0, state.pendingReservedBytes - deducted);
      }
    },
    release: () => {
      if (settled) return;
      settled = true;
      if (state.purgeGeneration !== generation) return;
      state.pendingReservedBytes = Math.max(0, state.pendingReservedBytes - deducted);
      if (deducted > 0 && getMetaSync(deps.sql)) {
        creditStorageQuotaSync(deps.sql, deducted);
      }
    },
  };
}

/**
 * Atomically reserve storage bytes from the local lease (refreshing from `OrgDO` as needed)
 * before starting R2 / multipart I/O. Deducts synchronously in the same turn so parallel uploads
 * never race past the local lease and throw spurious `QUOTA_EXCEEDED` errors.
 */
export async function reserveStorageQuota(
  deps: DatabaseLifecycleDependencies,
  state: LifecycleRuntimeState,
  meta: Pick<DbMeta, "orgId" | "databaseId">,
  neededBytesRaw: number,
): Promise<StorageQuotaReservation> {
  const startGeneration = state.purgeGeneration;
  if (state.purging || !getMetaSync(deps.sql)) {
    throw new FlamingoError("VERSION_CONFLICT", "Database is being deleted.");
  }
  const neededBytes = Math.max(0, Math.floor(neededBytesRaw));
  if (neededBytes <= 0) return createStorageReservation(deps, state, 0, startGeneration);

  let refreshedOnce = false;
  while (true) {
    if (state.purging || state.purgeGeneration !== startGeneration || !getMetaSync(deps.sql)) {
      throw new FlamingoError("VERSION_CONFLICT", "Database is being deleted.");
    }
    const remaining = remainingStorageBytesSync(deps.sql);
    const hardLimit = getMetaValue(deps.sql, "quota_hard_limit") !== "0";
    if (remaining >= neededBytes || (!hardLimit && refreshedOnce)) {
      const deducted = Math.min(remaining, neededBytes);
      if (deducted > 0) {
        setMetaValue(deps.sql, "quota_storage_remaining", String(remaining - deducted));
        state.pendingReservedBytes += deducted;
      }
      return createStorageReservation(deps, state, deducted, startGeneration);
    }

    let result: StorageLeaseRefreshResult;
    if (state.storageLeaseRefresh) {
      result = await state.storageLeaseRefresh.promise;
    } else {
      const shortfall = neededBytes - remaining;
      const requested = Math.max(STORAGE_LEASE_CHUNK_BYTES, shortfall);
      const promise = acquireStorageLease(deps, meta.orgId, meta.databaseId, requested, shortfall);
      const inflight: InFlightStorageLeaseRefresh = { minStorageBytes: shortfall, promise };
      state.storageLeaseRefresh = inflight;
      try {
        result = await promise;
      } finally {
        if (state.storageLeaseRefresh === inflight) state.storageLeaseRefresh = undefined;
      }
    }
    refreshedOnce = true;

    if (state.purging || state.purgeGeneration !== startGeneration || !getMetaSync(deps.sql)) {
      throw new FlamingoError("VERSION_CONFLICT", "Database is being deleted.");
    }
    const updatedRemaining = remainingStorageBytesSync(deps.sql);
    const updatedHardLimit = getMetaValue(deps.sql, "quota_hard_limit") !== "0";
    if (updatedRemaining >= neededBytes || !updatedHardLimit) {
      continue;
    }
    const updatedShortfall = neededBytes - updatedRemaining;
    if (
      result.hardLimit &&
      result.grantedStorageBytes < result.minStorageBytes &&
      result.minStorageBytes <= updatedShortfall
    ) {
      const resetsAt = getMetaValue(deps.sql, "quota_resets_at") ?? new Date().toISOString();
      throw storageQuotaExceededError(updatedRemaining, neededBytes, resetsAt);
    }
  }
}

/**
 * Zero the local storage lease inside `transactionSync()` and durably enqueue any unused
 * leased bytes for return to `OrgDO`. Returns the number of bytes returned.
 */
export function discardStorageLeaseSync(deps: DatabaseLifecycleDependencies): number {
  const previous = remainingStorageBytesSync(deps.sql);
  setMetaValue(deps.sql, "quota_storage_remaining", "0");
  setMetaValue(deps.sql, STORAGE_LEASE_V2_META_KEY, "1");
  if (previous > 0) {
    recordStorageLeaseReturnSync(deps, previous);
  }
  return previous;
}

/**
 * Wait for any in-flight storage lease refresh, atomically zero the local storage lease,
 * enqueue its unused balance for return, and flush the usage outbox to `OrgDO` before a
 * checkpoint rollback rewinds or replaces SQLite state.
 */
export async function drainAndDiscardStorageLease(
  deps: DatabaseLifecycleDependencies,
  state: LifecycleRuntimeState,
): Promise<number> {
  while (state.storageLeaseRefresh) {
    await state.storageLeaseRefresh.promise.catch(() => {});
  }
  const previous = deps.transactionSync(() => discardStorageLeaseSync(deps));
  if (previous > 0) {
    await flushUsageOutbox(deps, state);
  }
  return previous;
}

/** Credit unused leased storage bytes back to this database inside `transactionSync()`. */
export function creditStorageQuotaSync(sql: SqlStorage, bytesRaw: number): void {
  const bytes = Math.max(0, Math.floor(bytesRaw));
  if (bytes <= 0) return;
  const cur = remainingStorageBytesSync(sql);
  setMetaValue(sql, "quota_storage_remaining", String(cur + bytes));
}

export async function ensureQuota(
  deps: DatabaseLifecycleDependencies,
  state: LifecycleRuntimeState,
  meta: Pick<DbMeta, "orgId" | "databaseId">,
  neededOps: number,
): Promise<void> {
  if (state.purging) {
    throw new FlamingoError("VERSION_CONFLICT", "Database is being deleted.");
  }
  // Other requests may have spent or renewed the lease since this caller read its metadata.
  if (remainingOpsSync(deps.sql) >= neededOps) return;
  await refreshQuotaLease(
    deps,
    state,
    meta.orgId,
    meta.databaseId,
    Math.max(DEFAULT_LEASE_OPS, neededOps * 2),
  );
  if (state.purging) {
    throw new FlamingoError("VERSION_CONFLICT", "Database is being deleted.");
  }
  const updated = getMetaOrThrow(deps.sql);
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
