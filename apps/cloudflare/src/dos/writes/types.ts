import {
  FlamingoError,
  type AuditActor,
  type AuthContext,
  type IdentityValue,
  type InboxDetailValue,
  type InboxEventKind,
  type parseCollectionPath,
  type parseDocumentPath,
  type RecordEnvelope,
  type UsageMetric,
} from "@flamingo/protocol";
import type { SealedIdentityPayload } from "@flamingo/core";
import type { Env } from "../../env.ts";
import type { AuditLogStore } from "../audit-log.ts";
import type { ChangeLog } from "../change-log.ts";
import type { DatabaseAssetsStore } from "../database-assets.ts";
import type { DatabaseIndexes } from "../database-indexes.ts";
import type { DatabaseLiveQuery } from "../database-live-query.ts";
import type { DatabasePageSlugsStore, PageAliasChange } from "../database-page-slugs.ts";
import type { DatabaseRolesStore } from "../database-roles.ts";
import type { DatabaseRulesStore } from "../database-rules.ts";
import type { DatabaseSessionsStore } from "../database-sessions.ts";
import type { DatabaseSitesStore } from "../database-sites.ts";
import type { PageApiStore } from "../page-apis.ts";
import type { RecordStore } from "../record-store.ts";
import type { SealedFieldSecret, SecretStore } from "../secret-store.ts";

export interface DatabaseWritesMeta {
  orgId: string;
  databaseId: string;
  name: string;
}

export interface DatabaseWritesActivityInput {
  kind: InboxEventKind;
  title: string;
  body?: string | null;
  href?: string | null;
  details?: Record<string, InboxDetailValue>;
  forceUnreadForUserIds?: string[];
  dedupeKey?: string | null;
  throttleKey?: string;
  throttleMs?: number;
  nowIso?: string;
}

export interface CreateRecordOptions {
  id?: string;
  idempotencyKey?: string;
  ignoreHtmlErrors?: boolean;
  clientMutationId?: string;
  _deferSiteSync?: boolean;
  /** The document is a copy (`importCopy`): it was accepted once, so HTML lint is skipped and
   *  the `$dbRef`s it carries are kept even where their target database is gone. */
  _copy?: boolean;
}

export interface UpdateRecordOptions {
  ifVersion?: number;
  idempotencyKey?: string;
  ignoreHtmlErrors?: boolean;
  clientMutationId?: string;
  _deferSiteSync?: boolean;
  /** Runs inside the write transaction (after version checks); throwing aborts the update. */
  _inTransaction?: (current: RecordEnvelope) => void;
}

export interface DeleteRecordOptions {
  ifVersion?: number;
  idempotencyKey?: string;
  clientMutationId?: string;
  _deferSiteSync?: boolean;
}

export interface BatchWriteOptions {
  idempotencyKey?: string;
  ignoreHtmlErrors?: boolean;
  clientMutationId?: string;
}

export interface PreparedDocumentWrite {
  data: Record<string, unknown>;
  sealedSecrets: SealedFieldSecret[];
  secretFieldPaths: string[];
  /** An `flamingo:apis` update that changes where its credentials go (drop its connections). */
  rebindsApi: boolean;
}

export interface PreparedRecordWrite {
  prepared: PreparedDocumentWrite;
  dataJson: string;
  assetIds: string[];
  createdBy: RecordEnvelope["createdBy"];
  updatedBy: RecordEnvelope["updatedBy"];
}

export interface WriteBatchOptions {
  idempotencyKey?: string;
  ignoreHtmlErrors?: boolean;
  clientMutationId?: string;
  _deferSiteSync?: boolean;
  _copy?: boolean;
  _inTransaction?: (current: RecordEnvelope) => void;
  _idempotencyPayload?: unknown;
}

export type PreparedBatchOp =
  | {
      op: "create";
      col: ReturnType<typeof parseCollectionPath>;
      id: string;
      path: string;
      createdBy: RecordEnvelope["createdBy"];
      updatedBy: RecordEnvelope["updatedBy"];
      prepared: PreparedDocumentWrite;
      dataJson: string;
      assetIds: string[];
    }
  | {
      op: "update";
      parsedDoc: ReturnType<typeof parseDocumentPath>;
      path: string;
      ifVersion?: number;
      rawData: Record<string, unknown>;
      updatedBy: RecordEnvelope["updatedBy"];
      prepared: PreparedDocumentWrite;
      dataJson: string;
      assetIds: string[];
    }
  | {
      op: "delete";
      parsedDoc: ReturnType<typeof parseDocumentPath>;
      path: string;
      ifVersion?: number;
    };

export interface StagedBatchOp {
  op: PreparedBatchOp;
  before: RecordEnvelope | null;
  after: RecordEnvelope | null;
  dataJson?: string;
  pageAliasChange?: PageAliasChange;
}

export interface CommentWriteChange {
  collectionPath: string;
  op: "create" | "update" | "delete";
  before: RecordEnvelope | null;
  record: RecordEnvelope | null;
}

export interface DatabaseWritesDependencies {
  /** Durable Object transaction and waitUntil primitives only (never full ctx or DatabaseDO). */
  transactionSync<T>(fn: () => T): T;
  waitUntil(promise: Promise<unknown>): void;
  /** Worker bindings for cross-DB `$dbRef` resolution and comment activity fanout. */
  env: Pick<Env, "ORG_DO" | "MEMBER_DO" | "USER_DO">;
  /** Narrow `_meta` key-value access for `seq` and `import_token`. */
  meta: {
    get(key: string): string | null;
    set(key: string, value: string): void;
  };
  /** Narrowed sub-store dependencies. */
  records: Pick<RecordStore, "insertSync" | "updateSync" | "deleteSync" | "whereSync">;
  secretStore: Pick<SecretStore, "seal" | "storeSync" | "deleteRecordSync">;
  assetsStore: Pick<DatabaseAssetsStore, "adjustAssetRefCountsSync" | "expandRecordAssets">;
  indexes: Pick<DatabaseIndexes, "writeRecordSync" | "deleteRecordSync" | "incomingDeleteActionsSync">;
  changeLog: Pick<ChangeLog, "appendSync">;
  liveQuery: Pick<DatabaseLiveQuery, "dispatchChanges">;
  pageSlugs: Pick<
    DatabasePageSlugsStore,
    "beginBatchSync" | "normalizePageWriteSync" | "commitAliasChangeSync" | "deletePageSync"
  >;
  pageApis: Pick<PageApiStore, "validateSync" | "deleteApiSync" | "newGeneration">;
  rulesStore: Pick<
    DatabaseRulesStore,
    "rulesForPath" | "assertReservedDeleteAllowed" | "assertIdempotentRecordReplayAllowedSync"
  >;
  rolesStore: Pick<DatabaseRolesStore, "assertOwner" | "getPrincipalRolesSync" | "listStakeholderUserIdsSync">;
  sitesStore: Pick<
    DatabaseSitesStore,
    | "assertBindingLoads"
    | "validatePageHtmlIfNeeded"
    | "resolveCommentRouteSync"
    | "assertCommentsPageAccessSync"
    | "canAccessCommentsPageSync"
    | "syncSiteSummaryToOrg"
  >;
  sessions: Pick<DatabaseSessionsStore, "touchAgentFromAuthSync">;
  audit: Pick<AuditLogStore, "recordSync">;
  /** Narrow DatabaseDO auth, quota, idempotency, identity, and activity callbacks. */
  assertOrg(auth: AuthContext): DatabaseWritesMeta;
  hydrateAuth(auth: AuthContext): AuthContext;
  ensureQuota(meta: Pick<DatabaseWritesMeta, "orgId" | "databaseId">, neededOps: number): Promise<void>;
  chargeUsageSync(auth: AuthContext, metric: UsageMetric, units: number, deductFromOpLease?: boolean): number;
  checkIdempotencySync<T>(auth: AuthContext, key: string, requestHash: string): T | null;
  saveIdempotencySync(auth: AuthContext, key: string, requestHash: string, response: unknown): void;
  verifyStagingAssetsInR2(ids: string[]): Promise<void>;
  getRecordSync(docPath: string): RecordEnvelope | null;
  mintIdentityForCaller(
    meta: DatabaseWritesMeta,
    auth: AuthContext,
    recordPath: string,
    fieldPath: string,
    requireActiveSession: boolean,
  ): Promise<IdentityValue>;
  verifyIdentityCandidate(
    meta: DatabaseWritesMeta,
    identity: IdentityValue,
    recordPath: string,
    fieldPath: string,
  ): Promise<{ valid: boolean; reason?: string; payload?: SealedIdentityPayload }>;
  actorFromAuth(auth: AuthContext): AuditActor;
  emitActivity(meta: DatabaseWritesMeta, auth: AuthContext, input: DatabaseWritesActivityInput): Promise<void>;
}

// Only pre-commit drift is retryable. Never retry a failed precondition or a post-commit error.
export class PreparationDrift extends FlamingoError {}
