import {
  monotonicIdFactory,
  RESERVED_APIS_COLLECTION,
  RESERVED_PAGES_COLLECTION,
  type RecordEnvelope,
} from "@flamingo/protocol";
import type { PreparedRulesBundle } from "@flamingo/core";
import { assetStore } from "../asset-store.ts";
import type { Env } from "../env.ts";
import { AuditLogStore, databaseAuditColumns } from "./audit-log.ts";
import { ChangeLog } from "./change-log.ts";
import { DataCodec } from "./data-codec.ts";
import { DatabaseIdempotencyStore } from "./database-idempotency.ts";
import { DatabaseIndexes } from "./database-indexes.ts";
import { DatabaseKeyMaterial } from "./database-key-material.ts";
import { DatabaseKeyring } from "./database-keyring.ts";
import { DatabaseLogStore } from "./database-logs.ts";
import { DatabaseObjects } from "./database-objects.ts";
import { DatabasePageSlugsStore } from "./database-page-slugs.ts";
import { IndexRebuild } from "./index-rebuild.ts";
import { DatabaseQuery } from "./database-query.ts";
import { PageApiStore } from "./page-apis.ts";
import { PageViews } from "./page-views.ts";
import { RecordStore } from "./record-store.ts";
import { ScheduledTasks } from "./scheduled-tasks.ts";
import { SecretStore } from "./secret-store.ts";

/** Audit entries written in the same millisecond keep their order. */
const createAuditId = monotonicIdFactory("audit");

export interface DatabaseCoreMetaAccess {
  get(key: string): string | null;
  set(key: string, value: string): void;
  delete(key: string): void;
}

export interface DatabaseCoreStoreHooks {
  ctx: DurableObjectState;
  env: Env;
  storage: {
    sql: SqlStorage;
    transactionSync<T>(fn: () => T): T;
  };
  meta: DatabaseCoreMetaAccess;
  ftsAvailable(): boolean;
  getMetaOrThrow(): { orgId: string; databaseId: string };
  loadRulesBundleSync(): PreparedRulesBundle;
  hydrateLiveParticipants(record: RecordEnvelope): RecordEnvelope;
  scheduleAssetGcSync(runAt: number): void;
  scheduleIdempotencyGcSync(runAt: number): void;
  scheduleReindexUnless(current: boolean): boolean;
  runTask(kind: string, now: number): Promise<void>;
}

export interface DatabaseCoreStores {
  tasks: ScheduledTasks;
  keyring: DatabaseKeyring;
  keyMaterial: DatabaseKeyMaterial;
  objects: DatabaseObjects;
  codec: DataCodec;
  records: RecordStore;
  indexes: DatabaseIndexes;
  indexRebuild: IndexRebuild;
  query: DatabaseQuery;
  changeLog: ChangeLog;
  secretStore: SecretStore;
  views: PageViews;
  logs: DatabaseLogStore;
  audit: AuditLogStore;
  idempotency: DatabaseIdempotencyStore;
  pageSlugs: DatabasePageSlugsStore;
  pageApis: PageApiStore;
}

/**
 * Assemble the foundational storage, crypto, indexing, logging, audit, idempotency,
 * slug, and scheduled-task stores for `DatabaseDO`.
 */
export function createDatabaseCoreStores(hooks: DatabaseCoreStoreHooks): DatabaseCoreStores {
  const { ctx, env, storage, meta } = hooks;
  const tasks = new ScheduledTasks({
    sql: storage.sql,
    setAlarm: (at) => ctx.storage.setAlarm(at),
    deleteAlarm: () => ctx.storage.deleteAlarm(),
    run: (kind, now) => hooks.runTask(kind, now),
  });
  const keyring = new DatabaseKeyring({
    ...storage,
    scope: () => hooks.getMetaOrThrow(),
    masterSecret: env.SECRETS_KEY,
  });
  const keyMaterial = new DatabaseKeyMaterial({
    ...storage,
    keyring,
    meta,
  });
  const objects = new DatabaseObjects({
    env,
    store: assetStore(env),
    ...storage,
    keyring,
    scope: () => hooks.getMetaOrThrow(),
    scheduleDeletesSync: (at) => hooks.scheduleAssetGcSync(at),
  });
  const codec = new DataCodec(keyring);
  const records = new RecordStore(storage.sql, codec);
  const indexDeps = {
    sql: storage.sql,
    codec,
    rules: () => hooks.loadRulesBundleSync(),
    ftsAvailable: () => hooks.ftsAvailable(),
  };
  const indexes = new DatabaseIndexes(indexDeps);
  const indexRebuild = new IndexRebuild({
    meta,
    transactionSync: storage.transactionSync,
    records,
    expectedFormat: () => indexes.expectedIndexFormatSync(),
    expectedFullText: () => indexes.expectedFullTextSync(),
    reindexRecordSync: (stored) => indexes.reindexRecordSync(stored),
    deleteEntriesSync: () => indexes.deleteIndexEntriesSync(),
  });
  const query = new DatabaseQuery({
    ...indexDeps,
    records,
    indexesCurrentSync: () => hooks.scheduleReindexUnless(indexRebuild.currentSync()),
    fullTextCurrentSync: () => hooks.scheduleReindexUnless(indexRebuild.fullTextCurrentSync()),
  });
  const changeLog = new ChangeLog(storage.sql, codec);
  const secretStore = new SecretStore(storage.sql, keyring);
  const views = new PageViews(ctx);
  const logs = new DatabaseLogStore(storage.sql, codec);
  const audit = new AuditLogStore(storage.sql, createAuditId, databaseAuditColumns(codec));
  const idempotency = new DatabaseIdempotencyStore({
    sql: storage.sql,
    codec,
    scheduleGcSync: (runAt) => hooks.scheduleIdempotencyGcSync(runAt),
  });
  const pageSlugs = new DatabasePageSlugsStore({
    sql: storage.sql,
    listPagesSync: () => records.whereSync("collection_path = ?", [RESERVED_PAGES_COLLECTION]),
  });
  const pageApis = new PageApiStore(storage.sql, secretStore, keyring, () =>
    records
      .whereSync("collection_path = ?", [RESERVED_APIS_COLLECTION], { orderBy: "path" })
      .map((record) => hooks.hydrateLiveParticipants(record)),
  );

  return {
    tasks,
    keyring,
    keyMaterial,
    objects,
    codec,
    records,
    indexes,
    indexRebuild,
    query,
    changeLog,
    secretStore,
    views,
    logs,
    audit,
    idempotency,
    pageSlugs,
    pageApis,
  };
}
