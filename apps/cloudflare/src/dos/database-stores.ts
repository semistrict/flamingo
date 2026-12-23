import { doNames, FlamingoError, type AuthContext, type UsageMetric } from "@flamingo/protocol";
import { isAuthenticatedOrgMember } from "@flamingo/core";
import { assertGuestGrant } from "../auth.ts";
import type { Env } from "../env.ts";
import { DatabaseCheckpointsStore } from "./database-checkpoints.ts";
import { DatabaseCopyStore } from "./database-copy.ts";
import { createDatabaseCoreStores, type DatabaseCoreStores } from "./database-core-stores.ts";
import { DatabaseGitStore } from "./database-git.ts";
import { DatabaseLifecycleStore, USAGE_FLUSH_BATCH, type DbMeta } from "./database-lifecycle.ts";
import { actorFromAuth, DatabaseObservabilityStore } from "./database-observability.ts";
import { createDatabaseRuntimeStores, type DatabaseRuntimeStores } from "./database-runtime-stores.ts";

/** The kinds of scheduled task run from `DatabaseDO.alarm()`. */
export type DatabaseTaskKind =
  | "role_sync"
  | "usage_flush"
  | "idempotency_gc"
  | "asset_gc"
  | "reindex"
  | "binding_schedules";

export interface DatabaseStores extends DatabaseCoreStores, DatabaseRuntimeStores {
  checkpoints: DatabaseCheckpointsStore;
  copyStore: DatabaseCopyStore;
  gitStore: DatabaseGitStore;
  observability: DatabaseObservabilityStore;
  lifecycle: DatabaseLifecycleStore;
  scheduleTaskSync(kind: DatabaseTaskKind, runAt: number): void;
  taskNeedsKeys(kind: string): boolean;
  runTask(kind: string, now: number): Promise<void>;
}

/**
 * Assemble the complete dependency-injected sub-store graph for `DatabaseDO`.
 * Every sub-store receives narrow explicit dependencies — never a reference to `DatabaseDO`.
 */
export function createDatabaseStores(input: {
  ctx: DurableObjectState;
  env: Env;
  ftsAvailable: () => boolean;
  verifyStagingAssetsInR2: (ids: string[]) => Promise<void>;
  flushUsageOutbox: () => Promise<{ flushed: number }>;
  runAssetGc: (now: number) => Promise<{ deletedAssets: number }>;
}): DatabaseStores {
  const { ctx, env, ftsAvailable } = input;
  const storage = {
    sql: ctx.storage.sql,
    transactionSync: <T>(fn: () => T) => ctx.storage.transactionSync(fn),
  };
  const orgDo = (orgId: string) => env.ORG_DO.getByName(doNames.org(orgId));

  // Late-bound store references captured only inside callbacks invoked after construction.
  let core!: DatabaseCoreStores;
  let runtime!: DatabaseRuntimeStores;
  let copyStore!: DatabaseCopyStore;
  let observability!: DatabaseObservabilityStore;
  let lifecycle!: DatabaseLifecycleStore;

  const meta = {
    get: (key: string) => lifecycle.getMetaValue(key),
    set: (key: string, value: string) => lifecycle.setMetaValue(key, value),
    delete: (key: string) => lifecycle.deleteMetaValue(key),
  };

  const assertOrg = (auth: AuthContext): DbMeta => {
    const dbMeta = lifecycle.getMetaOrThrow();
    if (auth.orgId !== dbMeta.orgId) {
      throw new FlamingoError(
        "ORG_MISMATCH",
        `Caller org '${auth.orgId}' does not match database owner '${dbMeta.orgId}'.`,
      );
    }
    if (!isAuthenticatedOrgMember(auth)) {
      throw new FlamingoError(
        "UNAUTHENTICATED",
        "A signed-in member of this organization is required to access this database.",
      );
    }
    copyStore.assertNotImportingSync(auth);
    if (auth.isGuest || auth.member?.isGuest || auth.member?.roles.includes("guest")) {
      assertGuestGrant(auth.member, runtime.rolesStore.rolesForAuth(auth), dbMeta.databaseId);
    }
    return dbMeta;
  };

  const hydrateAuth = (auth: AuthContext): AuthContext => {
    if (auth.roleSimulation) {
      const simulated = { ...auth, dbRoles: [...auth.roleSimulation.roles] };
      return { ...simulated, session: runtime.sessions.currentSessionSync(simulated) };
    }
    const withRoles = { ...auth, dbRoles: runtime.rolesStore.rolesForAuth(auth) };
    return { ...withRoles, session: runtime.sessions.currentSessionSync(withRoles) };
  };

  const authDeps = { assertOrg, hydrateAuth };

  const scheduleTaskSync = (kind: DatabaseTaskKind, runAt: number): void => {
    core.tasks.scheduleSync(kind, runAt);
  };
  const scheduleReindexUnless = (current: boolean): boolean => {
    if (!current) scheduleTaskSync("reindex", Date.now());
    return current;
  };
  const rebuildStaleIndexesSync = (): void => {
    if (!core.indexRebuild.rebuildBatchSync()) scheduleTaskSync("reindex", Date.now());
  };
  const startIndexRebuildSync = (): void => {
    try {
      rebuildStaleIndexesSync();
    } catch (err) {
      console.error("An index rebuild batch failed; the alarm retries it.", err);
      scheduleTaskSync("reindex", Date.now());
    }
  };

  const taskKinds: Record<DatabaseTaskKind, { needsKeys: boolean; run(now: number): unknown }> = {
    role_sync: { needsKeys: false, run: () => runtime.rolesStore.syncRoleCatalog() },
    usage_flush: {
      needsKeys: false,
      run: async (now) => {
        const idle = lifecycle.returnUnusedOpsLeaseSync({ now });
        const { flushed } = await input.flushUsageOutbox();
        if (flushed === USAGE_FLUSH_BATCH) {
          scheduleTaskSync("usage_flush", now);
        } else if (idle.nextCheckAt !== null) {
          scheduleTaskSync("usage_flush", idle.nextCheckAt);
        }
      },
    },
    idempotency_gc: { needsKeys: false, run: (now) => core.idempotency.collectExpiredSync(now) },
    asset_gc: { needsKeys: false, run: (now) => input.runAssetGc(now) },
    reindex: { needsKeys: true, run: () => rebuildStaleIndexesSync() },
    binding_schedules: { needsKeys: true, run: (now) => runtime.schedulesStore.runDueSchedules(now) },
  };
  const taskKind = (kind: string) =>
    Object.hasOwn(taskKinds, kind) ? taskKinds[kind as DatabaseTaskKind] : null;
  const runTask = async (kind: string, now: number): Promise<void> => {
    const task = taskKind(kind);
    if (!task) {
      console.error(`Unknown scheduled task '${kind}' dropped.`);
      return;
    }
    await task.run(now);
  };

  core = createDatabaseCoreStores({
    ctx,
    env,
    storage,
    meta,
    ftsAvailable,
    getMetaOrThrow: () => lifecycle.getMetaOrThrow(),
    loadRulesBundleSync: () => runtime.rulesStore.loadRulesSync().bundle,
    hydrateLiveParticipants: (record) => runtime.identity.hydrateLiveParticipants(record),
    scheduleAssetGcSync: (at) => scheduleTaskSync("asset_gc", at),
    scheduleIdempotencyGcSync: (at) => scheduleTaskSync("idempotency_gc", at),
    scheduleReindexUnless,
    runTask,
  });

  runtime = createDatabaseRuntimeStores({
    ctx,
    env,
    storage,
    meta,
    core,
    getMetaSync: () => lifecycle.getMetaSync(),
    getMetaOrThrow: () => lifecycle.getMetaOrThrow(),
    ...authDeps,
    assertNotImportingSync: (auth) => copyStore.assertNotImportingSync(auth),
    ensureQuota: (dbMeta: Pick<DbMeta, "orgId" | "databaseId">, neededOps: number) =>
      lifecycle.ensureQuota(dbMeta, neededOps),
    reserveStorageQuota: (dbMeta: Pick<DbMeta, "orgId" | "databaseId">, neededBytes: number) =>
      lifecycle.reserveStorageQuota(dbMeta, neededBytes),
    creditStorageQuotaSync: (bytes: number) => lifecycle.creditStorageQuotaSync(bytes),
    recordStorageLeaseReturnSync: (bytes: number, eventId?: string) =>
      lifecycle.recordStorageLeaseReturnSync(bytes, eventId),
    recordStorageAddedSync: (bytes: number) => lifecycle.recordStorageAddedSync(bytes),
    recordStorageFreedSync: (bytes: number, eventId?: string) =>
      lifecycle.recordStorageFreedSync(bytes, eventId),
    flushUsageOutbox: input.flushUsageOutbox,
    chargeUsageSync: (auth: AuthContext, metric: UsageMetric, units: number, deductFromOpLease?: boolean) =>
      lifecycle.chargeUsageSync(auth, metric, units, deductFromOpLease),
    scheduleAssetGcSync: (at) => scheduleTaskSync("asset_gc", at),
    scheduleRoleSync: (runAt) => scheduleTaskSync("role_sync", runAt),
    scheduleBindingAlarmSync: (runAt) => scheduleTaskSync("binding_schedules", runAt),
    startIndexRebuildSync,
    verifyStagingAssetsInR2: input.verifyStagingAssetsInR2,
    emitActivity: (dbMeta, auth, act) => observability.emitActivity(dbMeta, auth, act),
  });

  const gitStore = new DatabaseGitStore({
    ...storage,
    objects: core.objects,
    audit: core.audit,
    rulesStore: runtime.rulesStore,
    pageApis: core.pageApis,
    bindingsStore: runtime.bindingsStore,
    schedulesStore: runtime.schedulesStore,
    startIndexRebuildSync,
    ...authDeps,
    actorFromAuth,
    getMetaValue: meta.get,
    getMetaOrThrow: () => lifecycle.getMetaOrThrow(),
    ensureQuota: (dbMeta: Pick<DbMeta, "orgId" | "databaseId">, neededOps: number) =>
      lifecycle.ensureQuota(dbMeta, neededOps),
    chargeUsageSync: (auth: AuthContext, metric: UsageMetric, units: number, deductFromOpLease?: boolean) =>
      lifecycle.chargeUsageSync(auth, metric, units, deductFromOpLease),
    reserveStorageQuota: (dbMeta: Pick<DbMeta, "orgId" | "databaseId">, neededBytes: number) =>
      lifecycle.reserveStorageQuota(dbMeta, neededBytes),
    creditStorageQuotaSync: (bytes: number) => lifecycle.creditStorageQuotaSync(bytes),
    recordStorageAddedSync: (bytes: number) => lifecycle.recordStorageAddedSync(bytes),
    recordStorageFreedSync: (bytes: number, eventId?: string) =>
      lifecycle.recordStorageFreedSync(bytes, eventId),
    flushUsageOutbox: input.flushUsageOutbox,
    setOrgDatabaseSiteInfo: (dbMeta, summary) =>
      orgDo(dbMeta.orgId).setDatabaseSiteInfo({
        databaseId: dbMeta.databaseId,
        hasSite: summary.hasSite,
        siteRoute: summary.siteRoute,
        siteUpdatedAt: summary.siteUpdatedAt,
        siteRevision: summary.siteRevision,
      }),
    broadcastInvalidation: (areas) => runtime.liveQuery.broadcastInvalidation(areas as never),
  });

  const checkpoints = new DatabaseCheckpointsStore({
    ...storage,
    getCurrentBookmark: () => ctx.storage.getCurrentBookmark(),
    onNextSessionRestoreBookmark: (bookmark) => ctx.storage.onNextSessionRestoreBookmark(bookmark),
    records: core.records,
    indexes: core.indexes,
    indexRebuild: core.indexRebuild,
    assetsStore: runtime.assetsStore,
    liveQuery: runtime.liveQuery,
    audit: core.audit,
    ...authDeps,
    actorFromAuth,
    startIndexRebuildSync,
    scheduleRoleSync: (runAt) => scheduleTaskSync("role_sync", runAt),
    beginRestoreRollback: () => lifecycle.beginRestoreRollback(),
    endRestoreRollback: () => lifecycle.endRestoreRollback(),
    discardStorageLeaseSync: () => lifecycle.discardStorageLeaseSync(),
    discardOpsLeaseSync: () => lifecycle.discardOpsLeaseSync(),
    flushUsageOutbox: input.flushUsageOutbox,
    clearConnectionGrants: (dbMeta) => orgDo(dbMeta.orgId).clearConnectionGrants(dbMeta.databaseId),
    syncSiteSummaryToOrg: (dbMeta) => gitStore.syncSiteSummaryToOrg(dbMeta),
    resetDatabaseSiteInfo: (dbMeta) => orgDo(dbMeta.orgId).resetDatabaseSiteInfo(dbMeta.databaseId).catch(() => {}),
    emitActivity: (dbMeta, auth, act) => observability.emitActivity(dbMeta, auth, act),
  });

  copyStore = new DatabaseCopyStore({
    ...storage,
    meta,
    records: core.records,
    assetsStore: runtime.assetsStore,
    audit: core.audit,
    getMetaOrThrow: () => lifecycle.getMetaOrThrow(),
    assertOrg,
    assertOwner: (auth, action) => runtime.rolesStore.assertOwner(auth, action),
    hydrateAuth: authDeps.hydrateAuth,
    queryRunner: runtime.queryRunner,
    actorFromAuth,
    loadRulesBundleSync: () => runtime.rulesStore.loadRulesBundleSync(),
    activateRulesFromGitSync: (bundle, actor, nowIso) =>
      runtime.rulesStore.activateFromGitSync(bundle, actor, nowIso),
    openCopySource: (orgId, databaseId) => {
      const source = env.DATABASE_DO.getByName(doNames.database(orgId, databaseId));
      return {
        exportCopyPage: (cursor, reader) => source.exportCopyPage(cursor, reader),
        exportGitSiteSnapshots: () => source.exportGitSiteSnapshots(),
      };
    },
    createRecord: (auth, rawCollection, rawData, opts) => runtime.writes.createRecord(auth, rawCollection, rawData, opts),
    batch: (auth, operations) => runtime.writes.batch(auth, operations),
    commitSiteFiles: async (input) => {
      await gitStore.commitSiteFiles(input);
    },
    syncSiteSummaryToOrg: (dbMeta) => gitStore.syncSiteSummaryToOrg(dbMeta),
  });

  observability = new DatabaseObservabilityStore({
    env,
    logs: core.logs,
    audit: core.audit,
    rolesStore: runtime.rolesStore,
    sessions: runtime.sessions,
    getMetaValue: meta.get,
    hasMetaSync: () => Boolean(lifecycle.getMetaSync()),
    ...authDeps,
  });

  lifecycle = new DatabaseLifecycleStore({
    ...storage,
    keyMaterial: core.keyMaterial,
    keyring: core.keyring,
    records: core.records,
    indexes: core.indexes,
    indexRebuild: core.indexRebuild,
    assetsStore: runtime.assetsStore,
    rolesStore: runtime.rolesStore,
    rulesStore: runtime.rulesStore,
    pageApis: core.pageApis,
    bindingsStore: runtime.bindingsStore,
    sessions: runtime.sessions,
    checkpoints,
    gitStore,
    liveQuery: runtime.liveQuery,
    queryRunner: runtime.queryRunner,
    audit: core.audit,
    tasks: core.tasks,
    ftsAvailable,
    ...authDeps,
    scheduleUsageFlush: (runAt) => scheduleTaskSync("usage_flush", runAt),
    scheduleReindex: (runAt) => scheduleTaskSync("reindex", runAt),
    requestOrgQuotaLease: (orgId, req) => orgDo(orgId).requestQuotaLease(req),
    ingestOrgUsageBatch: (orgId, events) => orgDo(orgId).ingestUsageBatch(events),
  });

  return {
    ...core,
    ...runtime,
    checkpoints,
    copyStore,
    gitStore,
    observability,
    lifecycle,
    scheduleTaskSync,
    taskNeedsKeys: (kind) => taskKind(kind)?.needsKeys ?? false,
    runTask,
  };
}
