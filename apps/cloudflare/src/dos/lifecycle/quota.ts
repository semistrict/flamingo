import { FlamingoError, type QuotaLease } from "@flamingo/protocol";
import {
  getMetaOrThrow,
  getMetaSync,
  getMetaValue,
  remainingOpsSync,
  remainingStorageBytesSync,
  setMetaValue,
} from "./meta.ts";
import {
  flushAllUsageOutbox,
  flushUsageOutbox,
  recordOpsLeaseReturnSync,
  recordStorageLeaseReturnSync,
} from "./usage-outbox.ts";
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

type OrgQuotaLeaseRequest = Parameters<DatabaseLifecycleDependencies["requestOrgQuotaLease"]>[1] & {
  minOps?: number;
};

export function refreshQuotaLease(
  deps: DatabaseLifecycleDependencies,
  state: LifecycleRuntimeState,
  orgId: string,
  databaseId: string,
  requestedOps: number,
  minOps?: number,
): Promise<void> {
  if (state.purging || state.restoring) return Promise.resolve();
  return (state.leaseRefresh ??= acquireQuotaLease(deps, orgId, databaseId, requestedOps, 0, minOps).finally(() => {
    state.leaseRefresh = undefined;
  }));
}

export async function acquireQuotaLease(
  deps: DatabaseLifecycleDependencies,
  orgId: string,
  databaseId: string,
  requestedOps: number,
  requestedStorageBytes = 0,
  minOps?: number,
): Promise<void> {
  const request: OrgQuotaLeaseRequest = {
    databaseId,
    requestedOps,
    ...(minOps !== undefined ? { minOps } : {}),
    requestedStorageBytes,
  };
  const lease = await deps.requestOrgQuotaLease(orgId, request);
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

function assertWritableForQuotaSync(
  deps: DatabaseLifecycleDependencies,
  state: LifecycleRuntimeState,
  expectedGeneration?: number,
): void {
  if (state.restoring) {
    throw new FlamingoError("VERSION_CONFLICT", "Database is rolling back to a checkpoint.");
  }
  if (
    state.purging ||
    (expectedGeneration !== undefined && state.purgeGeneration !== expectedGeneration) ||
    !getMetaSync(deps.sql)
  ) {
    throw new FlamingoError("VERSION_CONFLICT", "Database is being deleted.");
  }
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
      assertWritableForQuotaSync(deps, state, generation);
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
  assertWritableForQuotaSync(deps, state, startGeneration);
  const neededBytes = Math.max(0, Math.floor(neededBytesRaw));
  if (neededBytes <= 0) return createStorageReservation(deps, state, 0, startGeneration);

  let refreshedOnce = false;
  while (true) {
    assertWritableForQuotaSync(deps, state, startGeneration);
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

    assertWritableForQuotaSync(deps, state, startGeneration);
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
 * Zero the local ops lease inside `transactionSync()` and durably enqueue any unused
 * leased ops for return to `OrgDO`. Returns the number of ops returned.
 */
export function discardOpsLeaseSync(deps: DatabaseLifecycleDependencies): number {
  const previous = Math.max(0, Math.floor(remainingOpsSync(deps.sql)));
  setMetaValue(deps.sql, "quota_ops_remaining", "0");
  if (previous > 0) {
    recordOpsLeaseReturnSync(deps, previous);
  }
  return previous;
}

/**
 * Fence new leases/reservations/writes, invalidate in-flight storage reservations, drain
 * in-flight refreshes, return unused local storage + pending reserved bytes AND unused ops lease,
 * and flush the ENTIRE usage outbox unconditionally before a checkpoint rollback.
 */
export async function beginRestoreRollback(
  deps: DatabaseLifecycleDependencies,
  state: LifecycleRuntimeState,
): Promise<number> {
  if (state.purging) {
    throw new FlamingoError("VERSION_CONFLICT", "Database is being deleted.");
  }
  state.restoring = true;
  state.purgeGeneration += 1;
  while (state.storageLeaseRefresh) {
    await state.storageLeaseRefresh.promise.catch(() => {});
  }
  while (state.leaseRefresh) {
    await state.leaseRefresh.catch(() => {});
  }
  while (state.activeUsageFlush) {
    await state.activeUsageFlush.catch(() => {});
  }
  const returnedBytes = deps.transactionSync(() => {
    const localRemaining = remainingStorageBytesSync(deps.sql);
    const totalReturn = localRemaining + state.pendingReservedBytes;
    state.pendingReservedBytes = 0;
    setMetaValue(deps.sql, "quota_storage_remaining", "0");
    setMetaValue(deps.sql, STORAGE_LEASE_V2_META_KEY, "1");
    if (totalReturn > 0) {
      recordStorageLeaseReturnSync(deps, totalReturn);
    }
    const remainingOps = Math.max(0, Math.floor(remainingOpsSync(deps.sql)));
    setMetaValue(deps.sql, "quota_ops_remaining", "0");
    if (remainingOps > 0) {
      recordOpsLeaseReturnSync(deps, remainingOps);
    }
    return totalReturn;
  });
  await flushAllUsageOutbox(deps, state);
  return returnedBytes;
}

export function endRestoreRollback(state: LifecycleRuntimeState): void {
  state.restoring = false;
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
  assertWritableForQuotaSync(deps, state);
  // Other requests may have spent or renewed the lease since this caller read its metadata.
  const current = remainingOpsSync(deps.sql);
  if (current >= neededOps) return;
  const joined = Boolean(state.leaseRefresh);
  await refreshQuotaLease(
    deps,
    state,
    meta.orgId,
    meta.databaseId,
    Math.max(DEFAULT_LEASE_OPS, neededOps * 2),
    Math.max(1, neededOps - current),
  );
  if (state.purging) {
    throw new FlamingoError("VERSION_CONFLICT", "Database is being deleted.");
  }
  // If we joined a smaller in-flight refresh that could not satisfy our larger batch, try once more with our shortfall.
  const afterFirst = remainingOpsSync(deps.sql);
  if (joined && afterFirst < neededOps) {
    await refreshQuotaLease(
      deps,
      state,
      meta.orgId,
      meta.databaseId,
      Math.max(DEFAULT_LEASE_OPS, neededOps * 2),
      Math.max(1, neededOps - afterFirst),
    );
    if (state.purging) {
      throw new FlamingoError("VERSION_CONFLICT", "Database is being deleted.");
    }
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
