import {
  doNames,
  parseBindingDefinition,
  RESERVED_BINDINGS_COLLECTION,
  type AuthContext,
  type RecordEnvelope,
  type UsageMetric,
} from "@flamingo/protocol";
import type { Env } from "../env.ts";
import { DatabaseApisRuntimeStore } from "./database-apis-runtime.ts";
import { DatabaseAssetsStore } from "./database-assets.ts";
import { DatabaseBindingsStore } from "./database-bindings.ts";
import type { DatabaseCoreMetaAccess, DatabaseCoreStores } from "./database-core-stores.ts";
import { DatabaseIdentityStore } from "./database-identity.ts";
import type { DbMeta, StorageQuotaReservation } from "./database-lifecycle.ts";
import { DatabaseLiveQuery } from "./database-live-query.ts";
import { actorFromAuth, type DatabaseActivityInput } from "./database-observability.ts";
import { DatabaseQueryRunner } from "./database-query-runner.ts";
import { DatabaseRolesStore } from "./database-roles.ts";
import { DatabaseRulesStore } from "./database-rules.ts";
import { DatabaseSchedulesStore } from "./database-schedules.ts";
import { DatabaseSessionsStore } from "./database-sessions.ts";
import { DatabaseSitesStore } from "./database-sites.ts";
import { DatabaseWritesStore } from "./database-writes.ts";

export interface DatabaseRuntimeStoreHooks {
  ctx: DurableObjectState;
  env: Env;
  storage: {
    sql: SqlStorage;
    transactionSync<T>(fn: () => T): T;
  };
  meta: DatabaseCoreMetaAccess;
  core: DatabaseCoreStores;
  getMetaSync(): DbMeta | null;
  getMetaOrThrow(): DbMeta;
  assertOrg(auth: AuthContext): DbMeta;
  hydrateAuth(auth: AuthContext): AuthContext;
  assertNotImportingSync(auth: AuthContext | null): void;
  ensureQuota(dbMeta: Pick<DbMeta, "orgId" | "databaseId">, neededOps: number): Promise<void>;
  reserveStorageQuota(
    dbMeta: Pick<DbMeta, "orgId" | "databaseId">,
    neededBytes: number,
  ): Promise<StorageQuotaReservation>;
  creditStorageQuotaSync(bytes: number): void;
  recordStorageLeaseReturnSync(bytes: number, eventId?: string): void;
  recordStorageAddedSync(bytes: number): void;
  recordStorageFreedSync(bytes: number, eventId?: string): void;
  flushUsageOutbox(): Promise<{ flushed: number }>;
  chargeUsageSync(auth: AuthContext, metric: UsageMetric, units: number, deductFromOpLease?: boolean): number;
  scheduleAssetGcSync(runAt: number): void;
  scheduleRoleSync(runAt: number): void;
  scheduleBindingAlarmSync(runAt: number): void;
  startIndexRebuildSync(): void;
  verifyStagingAssetsInR2(ids: string[]): Promise<void>;
  emitActivity(
    dbMeta: Pick<DbMeta, "orgId" | "databaseId" | "name">,
    auth: AuthContext,
    input: DatabaseActivityInput,
  ): Promise<void>;
}

export interface DatabaseRuntimeStores {
  assetsStore: DatabaseAssetsStore;
  liveQuery: DatabaseLiveQuery;
  sessions: DatabaseSessionsStore;
  identity: DatabaseIdentityStore;
  rolesStore: DatabaseRolesStore;
  rulesStore: DatabaseRulesStore;
  apisRuntime: DatabaseApisRuntimeStore;
  bindingsStore: DatabaseBindingsStore;
  schedulesStore: DatabaseSchedulesStore;
  sitesStore: DatabaseSitesStore;
  queryRunner: DatabaseQueryRunner;
  writes: DatabaseWritesStore;
}

/**
 * Assemble the data-plane and governance runtime sub-stores for `DatabaseDO`:
 * assets, live queries, sessions, identity, roles, rules, outside APIs, bindings,
 * hosted sites, query execution, and transactional writes.
 */
export function createDatabaseRuntimeStores(hooks: DatabaseRuntimeStoreHooks): DatabaseRuntimeStores {
  const { ctx, env, storage, meta, core } = hooks;
  const orgDo = (orgId: string) => env.ORG_DO.getByName(doNames.org(orgId));
  const authDeps = { assertOrg: hooks.assertOrg, hydrateAuth: hooks.hydrateAuth };
  const quota = { ensureQuota: hooks.ensureQuota, chargeUsageSync: hooks.chargeUsageSync };

  let rolesStore!: DatabaseRolesStore;
  let rulesStore!: DatabaseRulesStore;
  let identity!: DatabaseIdentityStore;
  let sitesStore!: DatabaseSitesStore;
  let queryRunner!: DatabaseQueryRunner;
  let writes!: DatabaseWritesStore;

  const getRecordSync = (docPath: string): RecordEnvelope | null => {
    const record = core.records.getSync(docPath);
    return record ? identity.hydrateLiveParticipants(record) : null;
  };

  const assetsStore = new DatabaseAssetsStore({
    ...storage,
    objects: core.objects,
    codec: core.codec,
    publicOrigin: () => env.PUBLIC_ORIGIN,
    meta,
    scheduleAssetGcSync: hooks.scheduleAssetGcSync,
    assertInitialized: () => {
      hooks.getMetaOrThrow();
    },
    getMetaOrThrow: hooks.getMetaOrThrow,
    ...authDeps,
    ...quota,
    reserveStorageQuota: hooks.reserveStorageQuota,
    creditStorageQuotaSync: hooks.creditStorageQuotaSync,
    recordStorageLeaseReturnSync: hooks.recordStorageLeaseReturnSync,
    recordStorageAddedSync: hooks.recordStorageAddedSync,
    recordStorageFreedSync: hooks.recordStorageFreedSync,
    flushUsageOutbox: hooks.flushUsageOutbox,
    rules: () => rulesStore.rules(),
    getRecordSync,
    updateRecord: (auth, rawPath, patch, opts) => writes.updateRecord(auth, rawPath, patch, opts),
    validatePageHtmlIfNeeded: (collectionPath, data, opts) =>
      sitesStore.validatePageHtmlIfNeeded(collectionPath, data, opts),
  });

  const liveQuery = new DatabaseLiveQuery({
    sql: storage.sql,
    getWebSockets: () => ctx.getWebSockets(),
    acceptWebSocket: (ws, tags) => ctx.acceptWebSocket(ws, tags),
    env,
    codec: core.codec,
    changeLog: core.changeLog,
    query: core.query,
    views: core.views,
    getMetaSync: hooks.getMetaSync,
    getMetaOrThrow: hooks.getMetaOrThrow,
    ...authDeps,
    assertNotImportingSync: hooks.assertNotImportingSync,
    rolesForAuth: (auth) => rolesStore.rolesForAuth(auth),
    getPrincipalRolesSync: (principalId, teamIds) => rolesStore.getPrincipalRolesSync(principalId, teamIds),
    ...quota,
    rules: () => rulesStore.rules(),
    rulesForPath: (path) => rulesStore.rulesForPath(path),
    getRecordSync,
    hydrateLiveParticipants: (record) => identity.hydrateLiveParticipants(record),
    expandRecordAssets: (record, auth, origin) => assetsStore.expandRecordAssets(record, auth, origin),
    queryPageSync: (hydrated, req, onRead) => queryRunner.queryPageSync(hydrated, req, onRead),
    finishQueryPage: (hydrated, req, page, origin) => queryRunner.finishQueryPage(hydrated, req, page, origin),
    findAuthorizedQueryMatchesSync: (hydrated, req, onRead) =>
      queryRunner.findAuthorizedQueryMatchesSync(hydrated, req, onRead),
  });

  const sessions = new DatabaseSessionsStore({
    ...storage,
    codec: core.codec,
    keyMaterial: core.keyMaterial,
    views: core.views,
    ...authDeps,
    assertOwner: (auth, action) => rolesStore.assertOwner(auth, action),
    ...quota,
  });

  identity = new DatabaseIdentityStore({
    keyMaterial: core.keyMaterial,
    sessions,
    getMetaOrThrow: hooks.getMetaOrThrow,
    assertOrg: hooks.assertOrg,
  });

  rolesStore = new DatabaseRolesStore({
    ...storage,
    audit: core.audit,
    getMetaOrThrow: hooks.getMetaOrThrow,
    ...authDeps,
    actorFromAuth,
    scheduleRoleSync: hooks.scheduleRoleSync,
    replaceOrgDatabaseGrants: (orgId, databaseId, grants) => orgDo(orgId).replaceDatabaseGrants(databaseId, grants),
    getOrgInheritedRoles: (orgId, databaseId) => orgDo(orgId).getInheritedRolesForDatabase(databaseId),
    resolveOrgTeamSlug: (orgId, slug) => orgDo(orgId).resolveTeamSlug(slug),
    syncOrgDatabaseTeamRoles: (orgId, databaseId, teamId, roles) =>
      orgDo(orgId).syncDatabaseTeamRoles(databaseId, teamId, roles),
    syncOrgDatabaseUserGrant: (orgId, databaseId, userId, granted) =>
      orgDo(orgId).syncDatabaseUserGrant(databaseId, userId, granted),
    emitActivity: hooks.emitActivity,
    broadcastInvalidation: (areas) => liveQuery.broadcastInvalidation(areas),
  });

  rulesStore = new DatabaseRulesStore({
    ...storage,
    meta,
    indexRebuild: core.indexRebuild,
    audit: core.audit,
    getMetaSync: hooks.getMetaSync,
    ...authDeps,
    assertOwner: (auth, action) => rolesStore.assertOwner(auth, action),
    actorFromAuth,
    getRecordSync,
    canAccessCommentsPageSync: (auth, docPath, recordData, batchState) =>
      sitesStore.canAccessCommentsPageSync(
        auth,
        sitesStore.resolveCommentRouteSync(docPath, recordData, batchState),
      ),
    checkIdempotencySync: (auth, key, requestHash) => core.idempotency.checkSync(auth, key, requestHash),
    saveIdempotencySync: (auth, key, requestHash, response) =>
      core.idempotency.saveSync(auth, key, requestHash, response),
    startIndexRebuildSync: hooks.startIndexRebuildSync,
    emitActivity: hooks.emitActivity,
    broadcastInvalidation: (areas) => liveQuery.broadcastInvalidation(areas),
  });

  const apisRuntime = new DatabaseApisRuntimeStore({
    sql: storage.sql,
    env,
    pageApis: core.pageApis,
    rolesStore,
    rulesStore,
    secretRequestLabel: core.codec.column("_secret_requests", "label"),
    getMetaOrThrow: hooks.getMetaOrThrow,
    ...authDeps,
    ...quota,
    getRecordSync,
    updateRecord: (auth, rawPath, patch, opts) => writes.updateRecord(auth, rawPath, patch, opts),
  });

  const bindingsStore = new DatabaseBindingsStore({
    env,
    records: core.records,
    rulesStore,
    logs: core.logs,
    getMetaOrThrow: hooks.getMetaOrThrow,
    ...authDeps,
    actorFromAuth,
    getRecordSync,
    ...quota,
  });

  const schedulesStore = new DatabaseSchedulesStore({
    ...storage,
    env,
    audit: core.audit,
    getMetaSync: hooks.getMetaSync,
    assertOrg: hooks.assertOrg,
    assertOwner: (auth, action) => rolesStore.assertOwner(auth, action),
    actorFromAuth,
    hasStoredBindingSync: (bindingName) => {
      const record = getRecordSync(`${RESERVED_BINDINGS_COLLECTION}/${bindingName}`);
      if (!record) return false;
      try {
        parseBindingDefinition(record.id, record.data);
        return true;
      } catch {
        return false;
      }
    },
    listCodeBindings: (auth) => bindingsStore.listCodeBindings(auth),
    scheduleBindingAlarmSync: hooks.scheduleBindingAlarmSync,
    emitActivity: hooks.emitActivity,
    broadcastInvalidation: (areas) => liveQuery.broadcastInvalidation(areas),
  });

  sitesStore = new DatabaseSitesStore({
    env,
    records: core.records,
    assetsStore,
    pageSlugs: core.pageSlugs,
    rulesStore,
    logs: core.logs,
    bindingsStore,
    getMetaValue: meta.get,
    getMetaOrThrow: hooks.getMetaOrThrow,
    ...authDeps,
    actorFromAuth,
    hydrateLiveParticipants: (record) => identity.hydrateLiveParticipants(record),
    getRecordSync,
    ...quota,
  });

  queryRunner = new DatabaseQueryRunner({
    records: core.records,
    query: core.query,
    assetsStore,
    rulesStore,
    sitesStore,
    liveQuery,
    ...authDeps,
    hydrateLiveParticipants: (record) => identity.hydrateLiveParticipants(record),
    getRecordSync,
    ...quota,
  });

  writes = new DatabaseWritesStore({
    transactionSync: storage.transactionSync,
    waitUntil: (promise) => ctx.waitUntil(promise),
    env,
    meta,
    records: core.records,
    secretStore: core.secretStore,
    assetsStore,
    indexes: core.indexes,
    changeLog: core.changeLog,
    liveQuery,
    pageSlugs: core.pageSlugs,
    pageApis: core.pageApis,
    rulesStore,
    rolesStore,
    sitesStore,
    sessions,
    audit: core.audit,
    ...authDeps,
    ...quota,
    checkIdempotencySync: (auth, key, requestHash) => core.idempotency.checkSync(auth, key, requestHash),
    saveIdempotencySync: (auth, key, requestHash, response) =>
      core.idempotency.saveSync(auth, key, requestHash, response),
    verifyStagingAssetsInR2: hooks.verifyStagingAssetsInR2,
    getRecordSync,
    mintIdentityForCaller: (dbMeta, auth, recordPath, fieldPath, requireActiveSession) =>
      identity.mintIdentityForCaller(dbMeta, auth, recordPath, fieldPath, requireActiveSession),
    verifyIdentityCandidate: (dbMeta, id, recordPath, fieldPath) =>
      identity.verifyIdentityCandidate(dbMeta, id, recordPath, fieldPath),
    actorFromAuth,
    emitActivity: hooks.emitActivity,
  });

  return {
    assetsStore,
    liveQuery,
    sessions,
    identity,
    rolesStore,
    rulesStore,
    apisRuntime,
    bindingsStore,
    schedulesStore,
    sitesStore,
    queryRunner,
    writes,
  };
}
