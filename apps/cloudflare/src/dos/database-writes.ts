import {
  createId,
  doNames,
  FlamingoError,
  isCommentsPath,
  isGenericAgentDisplayName,
  isReservedPath,
  MAX_BATCH_OPS,
  MAX_DOCUMENT_BYTES,
  parseCollectionPath,
  parseDocumentPath,
  RESERVED_APIS_COLLECTION,
  RESERVED_BINDINGS_COLLECTION,
  RESERVED_COMMENTS_COLLECTION,
  RESERVED_PAGES_COLLECTION,
  slugifyMentionHandle,
  type AuditActor,
  type AuthContext,
  type BatchOperation,
  type IdentityValue,
  type InboxDetailValue,
  type InboxEventKind,
  type RecordEnvelope,
  type UsageMetric,
} from "@flamingo/protocol";
import {
  applyAtomicPatch,
  collectSecretRefs,
  extractAssetIds,
  extractRefs,
  isDatabaseOwner,
  nullifyRefsToTarget,
  planSecretWrites,
  processDbRefsForWrite,
  processIdentityFieldsForWrite,
  resolveInlineServerTimestamps,
  sha256Hex,
  type SealedIdentityPayload,
} from "@flamingo/core";
import {
  COMMENT_REPLY_REACTION_COL_RE,
  COMMENT_THREAD_REACTION_COL_RE,
  tryNormalizeStoredCommentRoute,
} from "../comments-shared.ts";
import type { Env } from "../env.ts";
import type { AuditLogStore } from "./audit-log.ts";
import type { ChangeLog } from "./change-log.ts";
import type { DatabaseAssetsStore } from "./database-assets.ts";
import { emitCommentWriteActivity } from "./database-comment-activity.ts";
import type { DatabaseIndexes } from "./database-indexes.ts";
import type { DatabaseLiveQuery, LiveQueryChange } from "./database-live-query.ts";
import type { DatabasePageSlugsStore, PageAliasChange, PageSlugBatchState } from "./database-page-slugs.ts";
import type { DatabaseRolesStore } from "./database-roles.ts";
import type { DatabaseRulesStore } from "./database-rules.ts";
import type { DatabaseSessionsStore } from "./database-sessions.ts";
import type { DatabaseSitesStore } from "./database-sites.ts";
import { apiBinding, parsePageApi, type PageApiStore } from "./page-apis.ts";
import type { RecordStore } from "./record-store.ts";
import type { SealedFieldSecret, SecretStore } from "./secret-store.ts";

const MAX_COMMENT_EVENTS_PER_BATCH = 10;
const MAX_PREPARATION_RETRIES = 5;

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

interface PreparedDocumentWrite {
  data: Record<string, unknown>;
  sealedSecrets: SealedFieldSecret[];
  secretFieldPaths: string[];
  /** An `flamingo:apis` update that changes where its credentials go (drop its connections). */
  rebindsApi: boolean;
}

interface WriteBatchOptions {
  idempotencyKey?: string;
  ignoreHtmlErrors?: boolean;
  clientMutationId?: string;
  _deferSiteSync?: boolean;
  _copy?: boolean;
  _inTransaction?: (current: RecordEnvelope) => void;
  _idempotencyPayload?: unknown;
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
class PreparationDrift extends FlamingoError {}

async function retryPreparation<T>(attempt: () => Promise<T>): Promise<T> {
  for (let retries = 0; ; retries++) {
    try {
      return await attempt();
    } catch (err) {
      if (!(err instanceof PreparationDrift) || retries >= MAX_PREPARATION_RETRIES) throw err;
    }
  }
}

function assertPreparedVersion(
  path: string,
  before: RecordEnvelope | null,
  current: RecordEnvelope | null,
  conditional: boolean,
): void {
  // A delete and recreate can share a millisecond and restart at the same version.
  if (
    before?.version === current?.version &&
    before?.createdAt === current?.createdAt &&
    before?.createdBy?.$identity === current?.createdBy?.$identity
  ) return;
  const Conflict = conditional ? FlamingoError : PreparationDrift;
  throw new Conflict("VERSION_CONFLICT", `'${path}' changed during write preparation.`, {
    details: { expectedVersion: before?.version ?? null, actualVersion: current?.version ?? null },
  });
}

function replayedRecordPaths(
  operations: BatchOperation[],
  results: unknown[],
): Array<{ op: "create" | "update"; path: string; record: RecordEnvelope }> {
  const entries: Array<{ op: "create" | "update"; path: string; record: RecordEnvelope }> = [];
  for (let i = 0; i < operations.length; i++) {
    const opItem = operations[i]!;
    const resItem = results[i];
    if (
      (opItem.op === "create" || opItem.op === "update") &&
      resItem &&
      typeof resItem === "object" &&
      typeof (resItem as RecordEnvelope).path === "string"
    ) {
      const record = resItem as RecordEnvelope;
      entries.push({ op: opItem.op, path: record.path, record });
    }
  }
  return entries;
}

export function resolveCallerDisplayName(auth: AuthContext): string | null {
  if (auth.principalType === "agent") {
    const agentName =
      auth.agent?.name ??
      auth.actorAgent?.name ??
      (typeof auth.claims.agent_name === "string" ? auth.claims.agent_name : null);
    if (agentName && agentName.trim()) return agentName.trim();
  }
  const claimName =
    (typeof auth.claims.name === "string" && auth.claims.name.trim()) ||
    (typeof auth.claims.preferred_username === "string" && auth.claims.preferred_username.trim()) ||
    (typeof auth.claims.email === "string" && auth.claims.email.trim()) ||
    null;
  if (claimName) return claimName;
  if (auth.actorAgent?.name) return auth.actorAgent.name;
  return auth.uid;
}

/**
 * Unified document write & atomic batch pipeline sub-store for `DatabaseDO`:
 * actor/$dbRef/$identity/$secret preparation, Security Rules authorization (including `getAfter`),
 * transactional SQLite writes, `$onDelete` cascades/nullifies, idempotency replay,
 * LiveQuery change dispatch, reserved-collection audit entries, and write/comment activity emission.
 */
export class DatabaseWritesStore {
  private readonly pendingCommentActivity = new Set<Promise<unknown>>();

  constructor(private readonly deps: DatabaseWritesDependencies) {}

  /* ----------------------------- Inline Actor & Cross-DB Markers ----------------------------- */

  /**
   * Generic `{ "$actor": "caller" }` inline marker resolution (works in any collection or extension).
   * Stamps a verified caller snapshot `{ id, name, handle, type, isOwner, agentName?, agentHandle? }`.
   */
  private buildCallerActorStamp(hydrated: AuthContext): Record<string, unknown> {
    const displayName = resolveCallerDisplayName(hydrated) ?? hydrated.uid ?? "Member";
    const isOwner = isDatabaseOwner(hydrated);
    const resolvedAgentName =
      hydrated.actorAgent?.name ||
      hydrated.agent?.name ||
      (typeof hydrated.claims.agent_name === "string" && hydrated.claims.agent_name.trim()
        ? hydrated.claims.agent_name.trim()
        : null);
    const agentName =
      resolvedAgentName && !isGenericAgentDisplayName(resolvedAgentName)
        ? resolvedAgentName.slice(0, 80)
        : null;
    const agentHandle = agentName ? slugifyMentionHandle(agentName) : null;
    return {
      id: hydrated.uid ?? "member",
      name: displayName,
      handle: slugifyMentionHandle(displayName),
      type: hydrated.principalType,
      isOwner,
      ...(agentName ? { agentName, agentHandle } : {}),
    };
  }

  private resolveInlineActorMarkers(
    hydrated: AuthContext,
    data: Record<string, unknown>,
  ): Record<string, unknown> {
    let stamp: Record<string, unknown> | null = null;
    const getStamp = () => (stamp ??= this.buildCallerActorStamp(hydrated));
    const walk = (value: unknown): unknown => {
      if (Array.isArray(value)) return value.map(walk);
      if (value && typeof value === "object") {
        const obj = value as Record<string, unknown>;
        const keys = Object.keys(obj);
        if (keys.length === 1 && obj.$actor === "caller") {
          return { ...getStamp() };
        }
        const out: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(obj)) out[k] = walk(v);
        return out;
      }
      return value;
    };
    return walk(data) as Record<string, unknown>;
  }

  private async resolveDbRefsForWrite(
    meta: DatabaseWritesMeta,
    data: Record<string, unknown>,
    nowIso: string,
    existingData?: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const orgStub = this.deps.env.ORG_DO.getByName(doNames.org(meta.orgId));
    const cache = new Map<string, { orgId: string; databaseId: string; name: string }>();

    // Map existing $dbRef entries by (fieldPath, targetDatabaseId) so an unchanged dangling ref
    // does not block unrelated updates on a record after the target DB is deleted.
    const existingByField = new Map<string, { databaseId: string; orgId: string; name: string }>();
    if (existingData) {
      const collectExisting = (node: unknown, prefix: string): void => {
        if (Array.isArray(node)) {
          for (let i = 0; i < node.length; i++) {
            collectExisting(node[i], prefix ? `${prefix}[${i}]` : `[${i}]`);
          }
          return;
        }
        if (!node || typeof node !== "object") return;
        const obj = node as Record<string, unknown>;
        if (typeof obj.$dbRef === "string" && obj.$dbRef.length > 0) {
          existingByField.set(`${prefix}|${obj.$dbRef}`, {
            databaseId: obj.$dbRef,
            orgId: typeof obj.orgId === "string" ? obj.orgId : meta.orgId,
            name: typeof obj.name === "string" ? obj.name : obj.$dbRef,
          });
          return;
        }
        for (const [k, v] of Object.entries(obj)) {
          collectExisting(v, prefix ? `${prefix}.${k}` : k);
        }
      };
      collectExisting(existingData, "");
    }

    return processDbRefsForWrite(
      data,
      async (ref) => {
        if (ref.targetOrgId && ref.targetOrgId !== meta.orgId) {
          throw new FlamingoError(
            "ORG_MISMATCH",
            `Cross-org $dbRef to org '${ref.targetOrgId}' is not permitted.`,
          );
        }
        const hit = cache.get(ref.targetDatabaseId);
        if (hit) return hit;
        const dbMeta = await orgStub.getDatabaseMeta(ref.targetDatabaseId);
        if (!dbMeta) {
          const prev = existingByField.get(`${ref.fieldPath}|${ref.targetDatabaseId}`);
          if (prev) return prev;
          throw new FlamingoError(
            "NOT_FOUND",
            `Referenced database '${ref.targetDatabaseId}' not found in org '${meta.orgId}'.`,
          );
        }
        const resolved = { orgId: dbMeta.orgId, databaseId: dbMeta.id, name: dbMeta.name };
        cache.set(ref.targetDatabaseId, resolved);
        return resolved;
      },
      nowIso,
    );
  }

  /* ----------------------------- Write Preparation & Commit Helpers ----------------------------- */

  /**
   * Per-write processing shared by creates and updates, done before the write transaction:
   * `flamingo:apis` and `flamingo:bindings` documents need an owner and a valid definition (a
   * binding's module must load and export a class with methods), and `$secret` plaintexts are
   * replaced by markers and encrypted.
   */
  private async prepareDocumentWrite(
    hydrated: AuthContext,
    docPath: string,
    collectionPath: string,
    data: Record<string, unknown>,
    existing: RecordEnvelope | null,
    nowIso: string,
  ): Promise<PreparedDocumentWrite> {
    let rebindsApi = false;
    if (collectionPath === RESERVED_APIS_COLLECTION) {
      this.deps.rolesStore.assertOwner(hydrated, `install outside APIs (${RESERVED_APIS_COLLECTION})`);
      const api = parsePageApi(data);
      rebindsApi = existing !== null && apiBinding(parsePageApi(existing.data)) !== apiBinding(api);
      if (rebindsApi && collectSecretRefs(data).size > 0) {
        throw new FlamingoError(
          "INVALID_QUERY",
          `Changing the hosts or OAuth client of outside API '${existing!.id}' requires entering its secrets again: write { "$secret": "<value>" } (or null) for ${[...collectSecretRefs(data).keys()].join(", ")}.`,
        );
      }
    }
    if (collectionPath === RESERVED_BINDINGS_COLLECTION) {
      this.deps.rolesStore.assertOwner(hydrated, `install bindings (${RESERVED_BINDINGS_COLLECTION})`);
      await this.deps.sitesStore.assertBindingLoads(parseDocumentPath(docPath).id, data);
    }
    if (isReservedPath(collectionPath)) {
      // Deleting another document must never change a built-in one (pages delete data as viewers).
      const cascading = extractRefs(data).find((r) => r.onDelete === "cascade" || r.onDelete === "nullify");
      if (cascading) {
        throw new FlamingoError(
          "INVALID_QUERY",
          `Documents in ${collectionPath} cannot use $onDelete '${cascading.onDelete}' (field '${cascading.fieldPath}'); use 'none' or 'restrict'.`,
        );
      }
    }
    const plan = planSecretWrites(data, existing?.data ?? null, nowIso);
    return {
      data: plan.data,
      sealedSecrets: await this.deps.secretStore.seal(docPath, plan.writes),
      secretFieldPaths: plan.fieldPaths,
      rebindsApi,
    };
  }

  /** Inside the write transaction: checks needing current state, and storing the document's secrets. */
  private commitDocumentWriteSync(
    docPath: string,
    collectionPath: string,
    prepared: PreparedDocumentWrite,
    nowIso: string,
  ): void {
    if (collectionPath === RESERVED_APIS_COLLECTION) {
      const installed = this.deps.pageApis.validateSync(docPath, prepared.data);
      // Connections were authorized for the old destinations: viewers must connect again.
      if (prepared.rebindsApi) this.deps.pageApis.deleteApiSync(parseDocumentPath(docPath).id);
      if (installed.auth.type === "connection") this.deps.pageApis.newGeneration(parseDocumentPath(docPath).id);
    }
    this.deps.secretStore.storeSync(docPath, prepared.sealedSecrets, prepared.secretFieldPaths, nowIso);
  }

  private recordChangeLogSync(
    collectionPath: string,
    collectionName: string,
    before: RecordEnvelope | null,
    after: RecordEnvelope | null,
  ): number {
    const nextSeq = Number(this.deps.meta.get("seq") ?? "0") + 1;
    this.deps.meta.set("seq", String(nextSeq));
    this.deps.changeLog.appendSync({ seq: nextSeq, collectionPath, collectionName, before, after });
    return nextSeq;
  }

  /**
   * Async pre-transaction preparation shared by creates and updates: resolves actor markers,
   * server timestamps / atomic patches, `$dbRef`s, `$identity` fields, `$secret` sealing,
   * document size, R2 staging assets, HTML linting, and `_createdBy`/`_updatedBy` envelopes.
   */
  private async prepareRecordWrite(
    meta: DatabaseWritesMeta,
    hydrated: AuthContext,
    docPath: string,
    collectionPath: string,
    rawData: Record<string, unknown>,
    existing: RecordEnvelope | null,
    nowIso: string,
    opts?: { ignoreHtmlErrors?: boolean; _copy?: boolean },
  ): Promise<{
    prepared: PreparedDocumentWrite;
    dataJson: string;
    assetIds: string[];
    createdBy: RecordEnvelope["createdBy"];
    updatedBy: RecordEnvelope["updatedBy"];
  }> {
    const withActors = existing
      ? this.resolveInlineActorMarkers(hydrated, applyAtomicPatch(existing.data, rawData, nowIso))
      : resolveInlineServerTimestamps(this.resolveInlineActorMarkers(hydrated, rawData), nowIso);
    if (isCommentsPath(docPath)) {
      const segs = docPath.split("/");
      const isThread = segs.length === 2;
      const isReply = segs.length === 4 && segs[2] === "replies";
      if (isThread && (!existing || rawData.route !== undefined) && typeof withActors.route === "string") {
        const normalizedRoute = tryNormalizeStoredCommentRoute(withActors.route);
        if (normalizedRoute !== null) {
          withActors.route = normalizedRoute;
        }
      }
      if (!existing && (isThread || isReply)) {
        withActors.author = this.buildCallerActorStamp(hydrated);
        if (isThread) {
          if (withActors.status === "resolved") {
            withActors.resolvedBy = this.buildCallerActorStamp(hydrated);
            withActors.resolvedAt = nowIso;
          } else if (
            withActors.status === "open" ||
            (rawData.resolvedBy !== undefined && rawData.resolvedBy !== null)
          ) {
            withActors.resolvedBy = null;
            withActors.resolvedAt = null;
          }
        }
      } else if (existing && isThread) {
        if (withActors.status === "open") {
          withActors.resolvedBy = null;
          withActors.resolvedAt = null;
        } else if (
          (withActors.status === "resolved" && existing.data.status !== "resolved") ||
          (rawData.resolvedBy !== undefined && rawData.resolvedBy !== null)
        ) {
          withActors.resolvedBy = this.buildCallerActorStamp(hydrated);
          withActors.resolvedAt = nowIso;
        }
      }
    }
    const withDbRefs = await this.resolveDbRefsForWrite(
      meta,
      withActors,
      nowIso,
      existing ? existing.data : opts?._copy ? rawData : undefined,
    );
    const identityResolved = await processIdentityFieldsForWrite(withDbRefs, {
      mintForField: (fieldPath) =>
        this.deps.mintIdentityForCaller(meta, hydrated, docPath, fieldPath, true),
      verifyExisting: (candidate, fieldPath) =>
        this.deps.verifyIdentityCandidate(meta, candidate, docPath, fieldPath),
    });
    const prepared = await this.prepareDocumentWrite(
      hydrated,
      docPath,
      collectionPath,
      identityResolved,
      existing,
      nowIso,
    );
    const dataJson = JSON.stringify(prepared.data);
    if (new TextEncoder().encode(dataJson).byteLength > MAX_DOCUMENT_BYTES) {
      throw new FlamingoError(
        "DOCUMENT_TOO_LARGE",
        existing ? "Updated document JSON exceeds 1 MiB limit." : "Document JSON exceeds 1 MiB limit.",
      );
    }
    const assetIds = extractAssetIds(prepared.data);
    await this.deps.verifyStagingAssetsInR2(assetIds);
    await this.deps.sitesStore.validatePageHtmlIfNeeded(collectionPath, prepared.data, {
      ignoreHtmlErrors: opts?.ignoreHtmlErrors || (!existing && opts?._copy),
    });
    const [updatedBy, createdBy] = await Promise.all([
      this.deps.mintIdentityForCaller(meta, hydrated, docPath, "_updatedBy", false),
      existing ? Promise.resolve(null) : this.deps.mintIdentityForCaller(meta, hydrated, docPath, "_createdBy", false),
    ]);
    return { prepared, dataJson, assetIds, createdBy, updatedBy };
  }

  /* ----------------------------- Public Write Entrypoints ----------------------------- */

  async createRecord(
    auth: AuthContext,
    rawCollection: string,
    rawData: Record<string, unknown>,
    opts?: CreateRecordOptions,
  ): Promise<RecordEnvelope> {
    this.deps.assertOrg(auth);
    const col = parseCollectionPath(rawCollection);
    const id = opts?.id ?? createId("record");
    const { results } = await this.executeWrites(
      auth,
      [{ op: "create", collection: col.collectionPath, id, data: rawData }],
      {
        idempotencyKey: opts?.idempotencyKey,
        ignoreHtmlErrors: opts?.ignoreHtmlErrors,
        clientMutationId: opts?.clientMutationId,
        _deferSiteSync: opts?._deferSiteSync,
        _copy: opts?._copy,
        ...(opts?.idempotencyKey
          ? { _idempotencyPayload: { op: "create", col: col.collectionPath, id, rawData } }
          : {}),
      },
    );
    return results[0] as RecordEnvelope;
  }

  async updateRecord(
    auth: AuthContext,
    rawPath: string,
    patch: Record<string, unknown>,
    opts?: UpdateRecordOptions,
  ): Promise<RecordEnvelope> {
    this.deps.assertOrg(auth);
    const parsedDoc = parseDocumentPath(rawPath);
    const { results } = await this.executeWrites(
      auth,
      [
        {
          op: "update",
          path: parsedDoc.documentPath,
          data: patch,
          ...(opts?.ifVersion !== undefined ? { ifVersion: opts.ifVersion } : {}),
        },
      ],
      {
        idempotencyKey: opts?.idempotencyKey,
        ignoreHtmlErrors: opts?.ignoreHtmlErrors,
        clientMutationId: opts?.clientMutationId,
        _deferSiteSync: opts?._deferSiteSync,
        _inTransaction: opts?._inTransaction,
        ...(opts?.idempotencyKey
          ? {
              _idempotencyPayload: {
                op: "update",
                path: parsedDoc.documentPath,
                patch,
                ifVersion: opts.ifVersion,
              },
            }
          : {}),
      },
    );
    return results[0] as RecordEnvelope;
  }

  private nullifyReferenceSync(before: RecordEnvelope, target: string, updatedAt: string): LiveQueryChange {
    const data = nullifyRefsToTarget(before.data, target);
    const version = before.version + 1;
    const after = { ...before, version, updatedAt, data };
    const { collectionPath, collectionName, id } = parseDocumentPath(before.path);
    this.deps.records.updateSync(before.path, { version, json: JSON.stringify(data), updatedAt });
    this.deps.indexes.writeRecordSync(collectionPath, collectionName, id, before.path, data);
    const seq = this.recordChangeLogSync(collectionPath, collectionName, before, after);
    return { collectionPath, collectionName, seq, before, after };
  }

  async deleteRecord(
    auth: AuthContext,
    rawPath: string,
    opts?: DeleteRecordOptions,
  ): Promise<{ deleted: true; path: string; commitSeq?: number }> {
    this.deps.assertOrg(auth);
    const parsedDoc = parseDocumentPath(rawPath);
    const { results } = await this.executeWrites(
      auth,
      [
        {
          op: "delete",
          path: parsedDoc.documentPath,
          ...(opts?.ifVersion !== undefined ? { ifVersion: opts.ifVersion } : {}),
        },
      ],
      {
        idempotencyKey: opts?.idempotencyKey,
        clientMutationId: opts?.clientMutationId,
        _deferSiteSync: opts?._deferSiteSync,
        ...(opts?.idempotencyKey
          ? { _idempotencyPayload: { op: "delete", path: parsedDoc.documentPath, ifVersion: opts.ifVersion } }
          : {}),
      },
    );
    return results[0] as { deleted: true; path: string; commitSeq?: number };
  }

  async batch(
    auth: AuthContext,
    operations: BatchOperation[],
    opts?: BatchWriteOptions,
  ): Promise<{ results: unknown[]; commitSeq?: number }> {
    return this.executeWrites(auth, operations, opts);
  }

  /* ----------------------------- Atomic Batch Execution Pipeline ----------------------------- */

  private executeWrites(
    auth: AuthContext,
    operations: BatchOperation[],
    opts?: WriteBatchOptions,
  ): Promise<{ results: unknown[]; commitSeq?: number }> {
    return retryPreparation(() => this.batchAttempt(auth, operations, opts));
  }

  private checkBatchIdempotencySync(
    hydrated: AuthContext,
    key: string,
    requestHash: string,
  ): { results: unknown[]; commitSeq?: number } | null {
    const hit = this.deps.checkIdempotencySync<unknown>(hydrated, key, requestHash);
    if (!hit) return null;
    if (typeof hit === "object" && "results" in hit && Array.isArray((hit as { results: unknown[] }).results)) {
      return hit as { results: unknown[]; commitSeq?: number };
    }
    return { results: [hit] };
  }

  private assertBatchReplayAllowedSync(
    hydrated: AuthContext,
    operations: BatchOperation[],
    results: unknown[],
  ): void {
    for (const { op, path, record } of replayedRecordPaths(operations, results)) {
      const current = this.deps.getRecordSync(path);
      this.deps.rulesStore.assertIdempotentRecordReplayAllowedSync(
        this.deps.rulesStore.rulesForPath(path),
        hydrated,
        record,
        op,
        current,
      );
    }
  }

  private async expandWriteResults(
    hydrated: AuthContext,
    out: { results: unknown[]; commitSeq?: number },
  ): Promise<{ results: unknown[]; commitSeq?: number }> {
    const expandedResults = await Promise.all(
      out.results.map(async (item) => {
        if (item && typeof item === "object" && "data" in item && "path" in item) {
          const rec = item as RecordEnvelope;
          const expanded = await this.deps.assetsStore.expandRecordAssets(rec, hydrated);
          return rec.commitSeq ? { ...expanded, commitSeq: rec.commitSeq } : expanded;
        }
        return item;
      }),
    );
    return out.commitSeq ? { results: expandedResults, commitSeq: out.commitSeq } : { results: expandedResults };
  }

  private async batchAttempt(
    auth: AuthContext,
    operations: BatchOperation[],
    opts?: WriteBatchOptions,
  ): Promise<{ results: unknown[]; commitSeq?: number }> {
    const meta = this.deps.assertOrg(auth);
    if (operations.length === 0 || operations.length > MAX_BATCH_OPS) {
      throw new FlamingoError("INVALID_QUERY", `Batch must contain 1..${MAX_BATCH_OPS} operations.`);
    }
    await this.deps.ensureQuota(meta, operations.length);

    const hydrated = this.deps.hydrateAuth(auth);
    const reqHash = opts?.idempotencyKey
      ? await sha256Hex(JSON.stringify(opts._idempotencyPayload ?? { op: "batch", operations }))
      : null;

    if (opts?.idempotencyKey && reqHash) {
      const hit = this.checkBatchIdempotencySync(hydrated, opts.idempotencyKey, reqHash);
      if (hit) {
        this.assertBatchReplayAllowedSync(hydrated, operations, hit.results);
        return this.expandWriteResults(hydrated, hit);
      }
    }

    const nowIso = new Date().toISOString();
    const nowDate = new Date(nowIso);
    let touchedPages = false;

    type PreparedBatchOp =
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

    // Phase 1: Async preparation (identity minting, $dbRef, $secret encryption, R2/HTML checks).
    // No SQLite mutations occur until Phase 2's single atomic transactionSync().
    const preparedOps: PreparedBatchOp[] = [];
    const previewState = new Map<string, RecordEnvelope | null>();
    // Only the first read of each path comes from storage. Later operations see staged writes.
    const preReads = new Map<string, RecordEnvelope | null>();
    const readPreview = (path: string): RecordEnvelope | null => {
      if (previewState.has(path)) return previewState.get(path)!;
      const stored = this.deps.getRecordSync(path);
      preReads.set(path, stored);
      return stored;
    };

    for (const opItem of operations) {
      if (opItem.op === "create") {
        const col = parseCollectionPath(opItem.collection);
        if (col.collectionPath === RESERVED_PAGES_COLLECTION) touchedPages = true;
        const id = opItem.id ?? createId("record");
        const parsedDoc = parseDocumentPath(`${col.collectionPath}/${id}`);
        if (readPreview(parsedDoc.documentPath)) {
          throw new FlamingoError("VERSION_CONFLICT", `Document '${parsedDoc.documentPath}' already exists.`);
        }
        const prep = await this.prepareRecordWrite(
          meta,
          hydrated,
          parsedDoc.documentPath,
          col.collectionPath,
          opItem.data,
          null,
          nowIso,
          opts,
        );
        previewState.set(parsedDoc.documentPath, {
          id,
          path: parsedDoc.documentPath,
          collection: col.collectionPath,
          version: 1,
          createdAt: nowIso,
          updatedAt: nowIso,
          ownerId: hydrated.uid,
          sessionId: hydrated.session?.id ?? null,
          createdBy: prep.createdBy,
          updatedBy: prep.updatedBy,
          data: prep.prepared.data,
        });
        preparedOps.push({
          op: "create",
          col,
          id,
          path: parsedDoc.documentPath,
          createdBy: prep.createdBy,
          updatedBy: prep.updatedBy,
          prepared: prep.prepared,
          dataJson: prep.dataJson,
          assetIds: prep.assetIds,
        });
      } else if (opItem.op === "update") {
        const parsedDoc = parseDocumentPath(opItem.path);
        if (parsedDoc.collectionPath === RESERVED_PAGES_COLLECTION) touchedPages = true;
        const existingBefore = readPreview(parsedDoc.documentPath);
        if (!existingBefore) {
          throw new FlamingoError("NOT_FOUND", `Document '${parsedDoc.documentPath}' not found.`);
        }
        const prep = await this.prepareRecordWrite(
          meta,
          hydrated,
          parsedDoc.documentPath,
          parsedDoc.collectionPath,
          opItem.data,
          existingBefore,
          nowIso,
          opts,
        );
        previewState.set(parsedDoc.documentPath, {
          ...existingBefore,
          version: existingBefore.version + 1,
          updatedAt: nowIso,
          updatedBy: prep.updatedBy,
          data: prep.prepared.data,
        });
        preparedOps.push({
          op: "update",
          parsedDoc,
          path: parsedDoc.documentPath,
          ifVersion: opItem.ifVersion,
          rawData: opItem.data,
          updatedBy: prep.updatedBy,
          prepared: prep.prepared,
          dataJson: prep.dataJson,
          assetIds: prep.assetIds,
        });
      } else {
        const parsedDoc = parseDocumentPath(opItem.path);
        if (parsedDoc.collectionPath === RESERVED_PAGES_COLLECTION) touchedPages = true;
        const existingBefore = readPreview(parsedDoc.documentPath);
        if (!existingBefore) {
          throw new FlamingoError("NOT_FOUND", `Document '${parsedDoc.documentPath}' not found.`);
        }
        previewState.set(parsedDoc.documentPath, null);
        preparedOps.push({
          op: "delete",
          parsedDoc,
          path: parsedDoc.documentPath,
          ifVersion: opItem.ifVersion,
        });
      }
    }

    // Phase 2: Atomic validation, cross-op Security Rules authorization (`getAfter` sees all ops
    // in the batch regardless of input order), and SQLite commit inside one transactionSync().
    const txOut = this.deps.transactionSync(() => {
      if (opts?.idempotencyKey && reqHash) {
        const hit = this.checkBatchIdempotencySync(hydrated, opts.idempotencyKey, reqHash);
        if (hit) {
          this.assertBatchReplayAllowedSync(hydrated, operations, hit.results);
          return { replayed: true as const, out: hit, changes: [] as LiveQueryChange[] };
        }
      }

      const batchBefore = new Map<string, RecordEnvelope | null>();
      // Check conditional paths first so a retry on another path cannot hide a failed condition.
      const conditional = new Set<string>();
      for (const item of preparedOps) {
        if (item.op !== "create" && item.ifVersion !== undefined) conditional.add(item.path);
      }
      for (const path of [...conditional, ...preReads.keys()]) {
        if (batchBefore.has(path)) continue;
        const stored = this.deps.getRecordSync(path);
        assertPreparedVersion(path, preReads.get(path)!, stored, conditional.has(path));
        batchBefore.set(path, stored);
      }
      const batchAfter = new Map<string, RecordEnvelope | null>();
      const getCurrent = (path: string) => (batchAfter.has(path) ? batchAfter.get(path)! : batchBefore.get(path)!);

      const stagedOps: Array<{
        op: PreparedBatchOp;
        before: RecordEnvelope | null;
        after: RecordEnvelope | null;
        dataJson?: string;
        pageAliasChange?: PageAliasChange;
      }> = [];
      let pageSlugBatch: PageSlugBatchState | null = null;
      const ensurePageSlugBatch = (): PageSlugBatchState => {
        pageSlugBatch ??= this.deps.pageSlugs.beginBatchSync();
        return pageSlugBatch;
      };

      const normalizePageStage = (
        docId: string,
        data: Record<string, unknown>,
        before: RecordEnvelope | null,
        rawPatch?: Record<string, unknown>,
      ): { data: Record<string, unknown>; dataJson: string; pageAliasChange?: PageAliasChange } => {
        const normalized = this.deps.pageSlugs.normalizePageWriteSync({
          pageId: docId,
          data,
          before,
          ...(rawPatch ? { rawPatch } : {}),
          batchState: ensurePageSlugBatch(),
        });
        const dataJson = JSON.stringify(normalized.data);
        if (new TextEncoder().encode(dataJson).byteLength > MAX_DOCUMENT_BYTES) {
          throw new FlamingoError(
            "DOCUMENT_TOO_LARGE",
            before ? "Updated document JSON exceeds 1 MiB limit." : "Document JSON exceeds 1 MiB limit.",
          );
        }
        const pageAliasChange =
          normalized.oldRouteToAlias || normalized.reclaimedRoute
            ? {
                ...(normalized.oldRouteToAlias ? { oldRouteToAlias: normalized.oldRouteToAlias } : {}),
                ...(normalized.reclaimedRoute ? { reclaimedRoute: normalized.reclaimedRoute } : {}),
              }
            : undefined;
        return { data: normalized.data, dataJson, ...(pageAliasChange ? { pageAliasChange } : {}) };
      };

      for (const item of preparedOps) {
        const current = getCurrent(item.path);
        if (item.op === "create") {
          if (current) {
            throw new FlamingoError("VERSION_CONFLICT", `Document '${item.path}' already exists.`);
          }
          let data = item.prepared.data;
          let dataJson = item.dataJson;
          let pageAliasChange: PageAliasChange | undefined;
          if (item.col.collectionPath === RESERVED_PAGES_COLLECTION) {
            const norm = normalizePageStage(item.id, data, null);
            data = norm.data;
            dataJson = norm.dataJson;
            pageAliasChange = norm.pageAliasChange;
          }
          const created: RecordEnvelope = {
            id: item.id,
            path: item.path,
            collection: item.col.collectionPath,
            version: 1,
            createdAt: nowIso,
            updatedAt: nowIso,
            ownerId: hydrated.uid,
            sessionId: hydrated.session?.id ?? null,
            createdBy: item.createdBy,
            updatedBy: item.updatedBy,
            data,
          };
          batchAfter.set(item.path, created);
          stagedOps.push({
            op: item,
            before: null,
            after: created,
            dataJson,
            ...(pageAliasChange ? { pageAliasChange } : {}),
          });
        } else if (item.op === "update") {
          if (!current) {
            throw new FlamingoError("NOT_FOUND", `Document '${item.path}' not found.`);
          }
          if (item.ifVersion !== undefined && current.version !== item.ifVersion) {
            throw new FlamingoError(
              "VERSION_CONFLICT",
              `Version mismatch on '${item.path}': expected ${item.ifVersion}, found ${current.version}.`,
              { details: { expectedVersion: item.ifVersion, actualVersion: current.version } },
            );
          }
          opts?._inTransaction?.(current);
          let data = item.prepared.data;
          let dataJson = item.dataJson;
          let pageAliasChange: PageAliasChange | undefined;
          if (item.parsedDoc.collectionPath === RESERVED_PAGES_COLLECTION) {
            const norm = normalizePageStage(item.parsedDoc.id, data, current, item.rawData);
            data = norm.data;
            dataJson = norm.dataJson;
            pageAliasChange = norm.pageAliasChange;
          }
          const updated: RecordEnvelope = {
            ...current,
            version: current.version + 1,
            updatedAt: nowIso,
            updatedBy: item.updatedBy,
            data,
          };
          batchAfter.set(item.path, updated);
          stagedOps.push({
            op: item,
            before: current,
            after: updated,
            dataJson,
            ...(pageAliasChange ? { pageAliasChange } : {}),
          });
        } else {
          if (!current) {
            throw new FlamingoError("NOT_FOUND", `Document '${item.path}' not found.`);
          }
          if (item.ifVersion !== undefined && current.version !== item.ifVersion) {
            throw new FlamingoError("VERSION_CONFLICT", `Version mismatch on '${item.path}'.`, {
              details: { expectedVersion: item.ifVersion, actualVersion: current.version },
            });
          }
          if (item.parsedDoc.collectionPath === RESERVED_PAGES_COLLECTION) {
            ensurePageSlugBatch().stageDelete(item.parsedDoc.id);
          }
          batchAfter.set(item.path, null);
          stagedOps.push({ op: item, before: current, after: null });
        }
      }

      // Authorize every operation with full visibility of both pre-batch (`get`/`exists`) and
      // final post-batch (`getAfter`/`existsAfter`) document states.
      for (const staged of stagedOps) {
        if (isCommentsPath(staged.op.path)) {
          if (staged.before) {
            const beforeRoute = this.deps.sitesStore.resolveCommentRouteSync(
              staged.op.path,
              staged.before.data,
              batchBefore,
            );
            this.deps.sitesStore.assertCommentsPageAccessSync(hydrated, beforeRoute, {
              path: staged.op.path,
              method: staged.op.op,
            });
          }
          if (staged.after) {
            const afterRoute = this.deps.sitesStore.resolveCommentRouteSync(
              staged.op.path,
              staged.after.data,
              batchAfter,
            );
            this.deps.sitesStore.assertCommentsPageAccessSync(hydrated, afterRoute, {
              path: staged.op.path,
              method: staged.op.op,
            });
          }
        }
        this.deps.rulesStore.rulesForPath(staged.op.path).assertAllowed({
          method: staged.op.op,
          path: staged.op.path,
          auth: hydrated,
          resource: staged.before,
          ...(staged.after ? { requestData: staged.after.data } : {}),
          time: nowDate,
          batchBefore,
          batchAfter,
        });
        if (staged.op.op === "delete") {
          this.deps.rulesStore.assertReservedDeleteAllowed(hydrated, staged.op.parsedDoc.collectionPath);
        }
      }

      // Commit all operations atomically inside this transaction.
      const rawResults: Array<RecordEnvelope | { deleted: true; path: string; commitSeq: number }> = [];
      const changes: LiveQueryChange[] = [];
      let commitSeq = 0;

      const deleteOneInBatchSync = (docPath: string, alreadyAuthorized: boolean): number => {
        const existing = this.deps.getRecordSync(docPath);
        if (!existing) {
          throw new FlamingoError("NOT_FOUND", `Document '${docPath}' not found.`);
        }
        const parsedTarget = parseDocumentPath(docPath);
        if (!alreadyAuthorized) {
          if (isCommentsPath(docPath)) {
            const route = this.deps.sitesStore.resolveCommentRouteSync(docPath, existing.data, batchBefore);
            this.deps.sitesStore.assertCommentsPageAccessSync(hydrated, route, { path: docPath, method: "delete" });
          }
          this.deps.rulesStore.rulesForPath(docPath).assertAllowed({
            method: "delete",
            path: docPath,
            auth: hydrated,
            resource: existing,
            time: nowDate,
            batchBefore,
            batchAfter,
          });
          this.deps.rulesStore.assertReservedDeleteAllowed(hydrated, parsedTarget.collectionPath);
        }

        const incoming = this.deps.indexes.incomingDeleteActionsSync(docPath);

        this.deps.records.deleteSync(docPath);
        this.deps.indexes.deleteRecordSync(docPath);
        this.deps.secretStore.deleteRecordSync(docPath);
        if (parsedTarget.collectionPath === RESERVED_APIS_COLLECTION) {
          this.deps.pageApis.deleteApiSync(parsedTarget.id);
        }
        if (parsedTarget.collectionPath === RESERVED_PAGES_COLLECTION) {
          this.deps.pageSlugs.deletePageSync(parsedTarget.id);
        }
        this.deps.assetsStore.adjustAssetRefCountsSync(hydrated, [], extractAssetIds(existing.data));
        this.deps.chargeUsageSync(hydrated, "op.delete", 1);

        const delSeq = this.recordChangeLogSync(
          parsedTarget.collectionPath,
          parsedTarget.collectionName,
          existing,
          null,
        );
        this.recordReservedDeleteAuditSync(hydrated, parsedTarget.collectionPath, parsedTarget.id, existing.data);
        changes.push({
          collectionPath: parsedTarget.collectionPath,
          collectionName: parsedTarget.collectionName,
          seq: delSeq,
          before: existing,
          after: null,
        });
        let maxSeq = delSeq;

        for (const { from_path, policy } of incoming) {
          const source = this.deps.getRecordSync(from_path);
          if (!source) continue;
          if (policy === "cascade") {
            maxSeq = Math.max(maxSeq, deleteOneInBatchSync(from_path, false));
          } else {
            const change = this.nullifyReferenceSync(source, docPath, nowIso);
            changes.push(change);
            maxSeq = Math.max(maxSeq, change.seq);
          }
        }
        return maxSeq;
      };

      let lastOpChangeIndex = -1;
      for (const staged of stagedOps) {
        const opStartIndex = changes.length;
        if (staged.op.op === "delete") {
          const item = staged.op;
          const delSeq = deleteOneInBatchSync(item.path, true);
          commitSeq = Math.max(commitSeq, delSeq);
          rawResults.push({ deleted: true, path: item.path, commitSeq: delSeq });
        } else {
          const item = staged.op;
          const after = staged.after!;
          const collectionPath = item.op === "create" ? item.col.collectionPath : item.parsedDoc.collectionPath;
          const collectionName = item.op === "create" ? item.col.collectionName : item.parsedDoc.collectionName;
          const docId = item.op === "create" ? item.id : item.parsedDoc.id;

          const dataJson = staged.dataJson ?? item.dataJson;
          if (item.op === "create") {
            this.deps.records.insertSync(after, collectionName, dataJson);
            this.deps.assetsStore.adjustAssetRefCountsSync(hydrated, item.assetIds, []);
          } else {
            const current = staged.before!;
            this.deps.records.updateSync(item.path, {
              version: after.version,
              json: dataJson,
              updatedBy: item.updatedBy,
              updatedAt: nowIso,
            });
            const oldAssets = new Set(extractAssetIds(current.data));
            const newAssets = new Set(item.assetIds);
            const added = [...newAssets].filter((a) => !oldAssets.has(a));
            const removed = [...oldAssets].filter((a) => !newAssets.has(a));
            this.deps.assetsStore.adjustAssetRefCountsSync(hydrated, added, removed);
          }

          if (collectionPath === RESERVED_PAGES_COLLECTION && staged.pageAliasChange) {
            this.deps.pageSlugs.commitAliasChangeSync(docId, staged.pageAliasChange, nowIso);
          }
          this.commitDocumentWriteSync(item.path, collectionPath, item.prepared, nowIso);
          this.deps.indexes.writeRecordSync(collectionPath, collectionName, docId, item.path, after.data);
          this.deps.chargeUsageSync(hydrated, "op.write", 1);
          const nextSeq = this.recordChangeLogSync(collectionPath, collectionName, staged.before, after);
          this.recordReservedWriteAuditSync(hydrated, collectionPath, docId, after.data, item.op, nowIso);
          commitSeq = Math.max(commitSeq, nextSeq);
          changes.push({
            collectionPath,
            collectionName,
            seq: nextSeq,
            before: staged.before,
            after,
          });
          rawResults.push({ ...after, commitSeq: nextSeq });
        }
        if (changes.length > opStartIndex) {
          lastOpChangeIndex = opStartIndex;
        }
      }

      this.deps.sessions.touchAgentFromAuthSync(hydrated, nowIso);
      if (opts?.clientMutationId && lastOpChangeIndex >= 0) {
        changes[lastOpChangeIndex]!.clientMutationId = opts.clientMutationId;
      }

      const out = commitSeq > 0 ? { results: rawResults, commitSeq } : { results: rawResults };
      if (opts?.idempotencyKey && reqHash) {
        this.deps.saveIdempotencySync(hydrated, opts.idempotencyKey, reqHash, out);
      }
      return { replayed: false as const, out, changes };
    });

    if (txOut.replayed) {
      return this.expandWriteResults(hydrated, txOut.out);
    }

    if (txOut.changes.length > 0) {
      await this.deps.liveQuery.dispatchChanges(txOut.changes);
    }
    if (
      !opts?._deferSiteSync &&
      (touchedPages || txOut.changes.some((ch) => ch.collectionPath === RESERVED_PAGES_COLLECTION))
    ) {
      await this.deps.sitesStore.syncSiteSummaryToOrg(meta);
    }
    if (!opts?._deferSiteSync && txOut.changes.length > 0) {
      const grouped = new Map<
        string,
        { op: "create" | "update" | "delete"; record: RecordEnvelope | null; count: number }
      >();
      const commentChanges: Array<{
        collectionPath: string;
        op: "create" | "update" | "delete";
        before: RecordEnvelope | null;
        record: RecordEnvelope | null;
      }> = [];
      for (const ch of txOut.changes) {
        const op: "create" | "update" | "delete" =
          ch.before === null ? "create" : ch.after === null ? "delete" : "update";
        if (isCommentsPath(ch.collectionPath)) {
          if (
            op !== "delete" &&
            !COMMENT_THREAD_REACTION_COL_RE.test(ch.collectionPath) &&
            !COMMENT_REPLY_REACTION_COL_RE.test(ch.collectionPath) &&
            commentChanges.length < MAX_COMMENT_EVENTS_PER_BATCH
          ) {
            commentChanges.push({
              collectionPath: ch.collectionPath,
              op,
              before: ch.before,
              record: ch.after,
            });
          }
          continue;
        }
        const existing = grouped.get(ch.collectionPath);
        if (existing) {
          existing.count += 1;
          existing.record = ch.after ?? ch.before ?? existing.record;
        } else {
          grouped.set(ch.collectionPath, { op, record: ch.after ?? ch.before, count: 1 });
        }
      }
      if (commentChanges.length > 0) {
        this.scheduleCommentWriteActivity(meta, hydrated, commentChanges);
      }
      for (const [colPath, summary] of grouped) {
        await this.emitRecordWriteActivity(
          meta,
          hydrated,
          colPath,
          summary.op,
          summary.record,
          summary.count,
        );
      }
    }

    return this.expandWriteResults(hydrated, txOut.out);
  }

  /* ----------------------------- Write Activity & Reserved Audit ----------------------------- */

  /** Wait for any in-flight background comment activity fanout scheduled via `waitUntil`. */
  async flushPendingWork(): Promise<void> {
    while (this.pendingCommentActivity.size > 0) {
      await Promise.allSettled([...this.pendingCommentActivity]);
    }
  }

  private canUserReadCommentPageSync(
    meta: Pick<DatabaseWritesMeta, "orgId">,
    userId: string,
    route: string,
    cachedPages?: readonly RecordEnvelope[],
  ): boolean {
    const recipientAuth: AuthContext = {
      orgId: meta.orgId,
      principalType: "user",
      uid: userId,
      issuer: null,
      member: {
        id: `mem_${meta.orgId}:${userId}`,
        roles: ["member"],
        dbGrants: ["*"],
      },
      dbRoles: this.deps.rolesStore.getPrincipalRolesSync(userId),
      teams: [],
      agent: null,
      actorAgent: null,
      session: null,
      claims: {},
      scopes: ["data:read"],
    };
    return this.deps.sitesStore.canAccessCommentsPageSync(
      recipientAuth,
      route,
      cachedPages ? { cachedPages } : undefined,
    );
  }

  private scheduleCommentWriteActivity(
    meta: DatabaseWritesMeta,
    hydrated: AuthContext,
    changes: ReadonlyArray<{
      collectionPath: string;
      op: "create" | "update" | "delete";
      before: RecordEnvelope | null;
      record: RecordEnvelope | null;
    }>,
  ): void {
    if (hydrated.roleSimulation || changes.length === 0) return;
    const cachedPages = this.deps.records.whereSync("collection_path = ?", [RESERVED_PAGES_COLLECTION]);
    const deps = {
      env: this.deps.env,
      getRecordSync: (docPath: string) => this.deps.getRecordSync(docPath),
      listRepliesSync: (threadId: string) =>
        this.deps.records.whereSync(
          "collection_path = ?",
          [`${RESERVED_COMMENTS_COLLECTION}/${threadId}/replies`],
          { orderBy: "created_at DESC", limit: 200 },
        ),
      listStakeholderUserIdsSync: (auth?: AuthContext) => this.deps.rolesStore.listStakeholderUserIdsSync(auth),
      canUserReadCommentPageSync: (userId: string, route: string) =>
        this.canUserReadCommentPageSync(meta, userId, route, cachedPages),
      actorFromAuth: (auth: AuthContext) => this.deps.actorFromAuth(auth),
    };
    const tasks = changes.map((ch) =>
      emitCommentWriteActivity(deps, {
        meta,
        auth: hydrated,
        collectionPath: ch.collectionPath,
        op: ch.op,
        before: ch.before,
        record: ch.record,
      }),
    );
    const settled = Promise.allSettled(tasks)
      .catch(() => undefined)
      .finally(() => {
        this.pendingCommentActivity.delete(settled);
      });
    this.pendingCommentActivity.add(settled);
    this.deps.waitUntil(settled);
  }

  private async emitRecordWriteActivity(
    meta: DatabaseWritesMeta,
    hydrated: AuthContext,
    collectionPath: string,
    op: "create" | "update" | "delete",
    record: RecordEnvelope | null,
    count = 1,
  ): Promise<void> {
    if (hydrated.roleSimulation) return;
    const dbHref = `/databases/${encodeURIComponent(meta.databaseId)}`;
    if (collectionPath === RESERVED_PAGES_COLLECTION) {
      const rawRoute = typeof record?.data?.route === "string" ? record.data.route : null;
      const route = rawRoute
        ? rawRoute.startsWith("/")
          ? rawRoute
          : `/${rawRoute}`
        : "/";
      const siteHref = `/sites/${encodeURIComponent(meta.orgId)}/${encodeURIComponent(meta.databaseId)}${route}`;
      await this.deps.emitActivity(meta, hydrated, {
        kind: op === "delete" ? "pages.delete" : "pages.publish",
        title: op === "delete" ? `Deleted page ${route}` : `Published ${route}`,
        href: op === "delete" ? `${dbHref}?collection=${encodeURIComponent(RESERVED_PAGES_COLLECTION)}` : siteHref,
        details: { route, op },
      });
      return;
    }
    if (collectionPath === RESERVED_APIS_COLLECTION) {
      const apiId = record?.id ?? "api";
      await this.deps.emitActivity(meta, hydrated, {
        kind: op === "delete" ? "apis.remove" : "apis.install",
        title: op === "delete" ? `Removed API "${apiId}"` : `Updated API "${apiId}"`,
        href: `${dbHref}?collection=${encodeURIComponent(RESERVED_APIS_COLLECTION)}`,
        details: { apiId, op },
      });
      return;
    }
    if (collectionPath === RESERVED_BINDINGS_COLLECTION) {
      const bindingId = record?.id ?? "binding";
      await this.deps.emitActivity(meta, hydrated, {
        kind: op === "delete" ? "bindings.remove" : "bindings.install",
        title: op === "delete" ? `Removed binding "${bindingId}"` : `Updated binding "${bindingId}"`,
        href: `${dbHref}?collection=${encodeURIComponent(RESERVED_BINDINGS_COLLECTION)}`,
        details: { bindingId, op },
      });
      return;
    }
    const actorKey = hydrated.actorAgent?.id ?? hydrated.uid ?? "system";
    const verb = op === "create" ? "Added" : op === "delete" ? "Deleted" : "Updated";
    const title =
      count > 1
        ? `${verb} ${count} records in ${collectionPath}`
        : `${verb} ${collectionPath}`;
    await this.deps.emitActivity(meta, hydrated, {
      kind: "records.write",
      title,
      body: record ? `Document ${record.id}` : null,
      href: `${dbHref}?collection=${encodeURIComponent(collectionPath)}`,
      details: { collection: collectionPath, op, count },
      dedupeKey: `records:${meta.databaseId}:${actorKey}:${collectionPath}`,
      throttleKey: `${actorKey}:${collectionPath}`,
      throttleMs: 15_000,
    });
  }

  private recordReservedWriteAuditSync(
    auth: AuthContext,
    collectionPath: string,
    id: string,
    data: Record<string, unknown>,
    op: "create" | "update",
    nowIso: string,
  ): void {
    // Skip noisy per-record audit logs while a copy fills this database.
    if (this.deps.meta.get("import_token")) return;
    if (collectionPath === RESERVED_PAGES_COLLECTION) {
      const route = typeof data.route === "string" ? data.route : id;
      const contentType = typeof data.contentType === "string" ? data.contentType : null;
      const hasAsset = Boolean(
        data.asset && typeof data.asset === "object" && "$asset" in (data.asset as Record<string, unknown>),
      );
      this.deps.audit.recordSync({
        action: "pages.publish",
        resourceType: "page",
        resourceId: `${RESERVED_PAGES_COLLECTION}/${id}`,
        resourceName: route,
        actor: this.deps.actorFromAuth(auth),
        details: {
          op,
          route,
          ...(contentType ? { contentType } : {}),
          storage: hasAsset ? "asset" : "inline",
        },
        nowIso,
      });
    } else if (collectionPath === RESERVED_BINDINGS_COLLECTION) {
      this.deps.audit.recordSync({
        action: "bindings.install",
        resourceType: "binding",
        resourceId: id,
        resourceName: id,
        actor: this.deps.actorFromAuth(auth),
        details: { op },
        nowIso,
      });
    } else if (collectionPath === RESERVED_APIS_COLLECTION) {
      const name = typeof data.name === "string" ? data.name : id;
      const baseUrl = typeof data.baseUrl === "string" ? data.baseUrl : null;
      const authType =
        data.auth && typeof data.auth === "object" && typeof (data.auth as { type?: unknown }).type === "string"
          ? ((data.auth as { type: string }).type)
          : null;
      this.deps.audit.recordSync({
        action: "apis.install",
        resourceType: "api",
        resourceId: id,
        resourceName: name,
        actor: this.deps.actorFromAuth(auth),
        details: {
          op,
          ...(baseUrl ? { baseUrl } : {}),
          ...(authType ? { authType } : {}),
        },
        nowIso,
      });
    }
  }

  private recordReservedDeleteAuditSync(
    auth: AuthContext,
    collectionPath: string,
    id: string,
    data: Record<string, unknown>,
  ): void {
    if (this.deps.meta.get("import_token")) return;
    if (collectionPath === RESERVED_PAGES_COLLECTION) {
      const route = typeof data.route === "string" ? data.route : id;
      this.deps.audit.recordSync({
        action: "pages.delete",
        resourceType: "page",
        resourceId: `${RESERVED_PAGES_COLLECTION}/${id}`,
        resourceName: route,
        actor: this.deps.actorFromAuth(auth),
        details: { route },
      });
    } else if (collectionPath === RESERVED_BINDINGS_COLLECTION) {
      this.deps.audit.recordSync({
        action: "bindings.remove",
        resourceType: "binding",
        resourceId: id,
        resourceName: id,
        actor: this.deps.actorFromAuth(auth),
        details: {},
      });
    } else if (collectionPath === RESERVED_APIS_COLLECTION) {
      const name = typeof data.name === "string" ? data.name : id;
      this.deps.audit.recordSync({
        action: "apis.remove",
        resourceType: "api",
        resourceId: id,
        resourceName: name,
        actor: this.deps.actorFromAuth(auth),
        details: {},
      });
    }
  }
}
