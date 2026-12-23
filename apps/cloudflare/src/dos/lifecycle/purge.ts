import { databaseCopyAuditDetails, type AuditActor } from "@flamingo/protocol";
import { billingPeriod, OPS_LEASE_RETURN_METRIC, STORAGE_LEASE_RETURN_METRIC } from "../org-quota.ts";
import {
  getMetaSync,
  getMetaValue,
  remainingOpsSync,
  remainingStorageBytesSync,
  setMetaValue,
} from "./meta.ts";
import {
  STORAGE_LEASE_V2_META_KEY,
  type DatabaseLifecycleDependencies,
  type InitializeDatabaseInput,
  type LifecycleRuntimeState,
} from "./types.ts";

export async function initializeDatabase(
  deps: DatabaseLifecycleDependencies,
  _state: LifecycleRuntimeState,
  input: InitializeDatabaseInput,
): Promise<{ initialized: true; databaseId: string }> {
  // A retry (the database exists): nothing to create, so no call to the key provider either.
  if (getMetaValue(deps.sql, "org_id")) return { initialized: true, databaseId: input.databaseId };
  const now = new Date().toISOString();
  // Creates the database's data key with its organization's provider (external I/O: before the transaction).
  const identityKeys = await deps.keyMaterial.generate({ orgId: input.orgId, databaseId: input.databaseId });
  deps.transactionSync(() => {
    // A concurrent call initialized it meanwhile.
    if (getMetaValue(deps.sql, "org_id")) return;
    setMetaValue(deps.sql, "org_id", input.orgId);
    setMetaValue(deps.sql, "database_id", input.databaseId);
    setMetaValue(deps.sql, "name", input.name);
    setMetaValue(deps.sql, "owner_id", input.ownerId ?? "");
    setMetaValue(deps.sql, "role_catalog", "1");
    setMetaValue(deps.sql, "seq", "0");
    setMetaValue(deps.sql, "quota_ops_remaining", "0");
    setMetaValue(deps.sql, "quota_storage_remaining", "0");
    setMetaValue(deps.sql, STORAGE_LEASE_V2_META_KEY, "1");
    setMetaValue(deps.sql, "quota_hard_limit", "1");
    setMetaValue(deps.sql, "quota_resets_at", now);
    setMetaValue(deps.sql, "rules_version", "1");
    deps.indexRebuild.markCurrentSync();
    if (input.importToken) setMetaValue(deps.sql, "import_token", input.importToken);
    for (const [key, value] of identityKeys) setMetaValue(deps.sql, key, value);

    deps.rolesStore.initializeSync(input.ownerId, now);
    deps.rulesStore.initializeSync(now);

    if (input.actorAgent) {
      deps.sessions.upsertAgentSync(input.actorAgent, now);
    }

    deps.audit.recordSync({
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
  });

  // Ops and storage leases are acquired lazily on first actual use in `ensureQuota` / `reserveStorageQuota`.
  return { initialized: true, databaseId: input.databaseId };
}

/**
 * Delete everything the database holds (it is being deleted), its objects included. Its
 * checkpoints go with it, so no rollback can bring back a record naming an object deleted here.
 * Answers with the operations still leased to it (`returnedOps`, for the period ending
 * `quotaResetsAt`), which the organization takes back.
 */
export async function purgeAllData(
  deps: DatabaseLifecycleDependencies,
  state: LifecycleRuntimeState,
): Promise<{
  purged: true;
  returnedOps: number;
  returnedStorageBytes: number;
  freedUsedStorageBytes: number;
  quotaResetsAt: string | null;
}> {
  state.purging = true;
  state.purgeGeneration += 1;
  try {
    while (state.leaseRefresh) {
      await state.leaseRefresh.catch(() => {});
    }
    while (state.storageLeaseRefresh) {
      await state.storageLeaseRefresh.promise.catch(() => {});
    }
    while (state.activeUsageFlush) {
      await state.activeUsageFlush.catch(() => {});
    }
    await deps.assetsStore.purgeAllAssets();
    await deps.gitStore?.purgeAllGitObjects();
    const { returnedOps, returnedStorageBytes, freedUsedStorageBytes, quotaResetsAt } =
      deps.transactionSync(() => {
        const quotaResetsAt = getMetaValue(deps.sql, "quota_resets_at");
        const endMs = quotaResetsAt ? Date.parse(quotaResetsAt) : Number.NaN;
        const periodActive = Number.isFinite(endMs) && endMs > Date.now();
        const startMs = periodActive ? Date.parse(billingPeriod(new Date(endMs - 1)).periodStart) : 0;
        const remainingStorage =
          Math.max(0, Math.floor(remainingStorageBytesSync(deps.sql) || 0)) + state.pendingReservedBytes;
        const stagingBytes = Number(
          deps.sql
            .exec<{ total: number }>(
              "SELECT COALESCE(SUM(size_bytes), 0) AS total FROM _assets WHERE status = 'staging'",
            )
            .toArray()[0]?.total ?? 0,
        );
        const meteredBytes = Number(
          deps.sql
            .exec<{ total: number }>(
              "SELECT COALESCE(SUM(size_bytes), 0) AS total FROM _assets WHERE status IN ('staged_verified', 'committed', 'orphan')",
            )
            .toArray()[0]?.total ?? 0,
        );
        const outbox = deps.sql
          .exec<{
            pos_ingress: number;
            neg_ingress: number;
            pending_lease_returns: number;
            pending_ops_lease_returns: number;
          }>(
            `SELECT
               COALESCE(SUM(CASE WHEN metric = 'asset.ingress_bytes' AND units > 0 THEN units ELSE 0 END), 0) AS pos_ingress,
               COALESCE(SUM(CASE WHEN metric = 'asset.ingress_bytes' AND units < 0 THEN -units ELSE 0 END), 0) AS neg_ingress,
               COALESCE(SUM(CASE WHEN metric = ? AND units > 0 THEN units ELSE 0 END), 0) AS pending_lease_returns,
               COALESCE(SUM(CASE WHEN metric = ? AND units > 0 AND ? = 1 AND ts >= ? AND ts < ? THEN units ELSE 0 END), 0) AS pending_ops_lease_returns
             FROM _usage_outbox`,
            STORAGE_LEASE_RETURN_METRIC,
            OPS_LEASE_RETURN_METRIC,
            periodActive ? 1 : 0,
            startMs,
            periodActive ? endMs : 0,
          )
          .one();
        const posIngress = Number(outbox.pos_ingress ?? 0);
        const negIngress = Number(outbox.neg_ingress ?? 0);
        const pendingLeaseReturns = Number(outbox.pending_lease_returns ?? 0);
        const pendingOpsLeaseReturns = Number(outbox.pending_ops_lease_returns ?? 0);
        const returnedOps =
          Math.max(0, Math.floor(remainingOpsSync(deps.sql, quotaResetsAt) || 0)) + pendingOpsLeaseReturns;
        const returnedStorageBytes =
          remainingStorage + stagingBytes + meteredBytes + negIngress + pendingLeaseReturns;
        const freedUsedStorageBytes = Math.max(0, meteredBytes - posIngress + negIngress);

        deps.sql.exec(`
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
        deps.rolesStore.purgeSync();
        deps.rulesStore.purgeSync();
        deps.pageApis.purgeSync();
        deps.bindingsStore.purgeSync();
        deps.sessions.purgeSync();
        deps.checkpoints.purgeSync();
        deps.gitStore.purgeSync();
        deps.liveQuery.purgeSync();
        deps.keyring.purgeSync();
        if (deps.ftsAvailable()) {
          deps.sql.exec("DELETE FROM _fts_entries");
        }
        state.pendingReservedBytes = 0;
        return { returnedOps, returnedStorageBytes, freedUsedStorageBytes, quotaResetsAt };
      });
    // Its scheduled tasks have nothing left to work on (and would fail: the database's metadata is gone).
    await deps.tasks.clear();
    return { purged: true, returnedOps, returnedStorageBytes, freedUsedStorageBytes, quotaResetsAt };
  } finally {
    state.purging = false;
  }
}

export async function setDatabaseName(
  deps: DatabaseLifecycleDependencies,
  name: string,
  actor?: AuditActor | null,
): Promise<void> {
  const changed = deps.transactionSync(() => {
    const dbMeta = getMetaSync(deps.sql);
    if (!dbMeta) return false;
    const previousName = dbMeta.name;
    if (previousName === name) return false;
    setMetaValue(deps.sql, "name", name);
    deps.audit.recordSync({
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
    deps.liveQuery.broadcastInvalidation(["meta", "audit"]);
  }
}
