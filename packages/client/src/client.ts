import { HttpTransport, normalizeRpcError, type FlamingoClientConfig, type FlamingoTransport, type RpcHandles } from "./transport.ts";
import { envOf, type FlamingoEnv } from "./env.ts";
import { createLiveQuery, type LiveQuery, type LiveQueryOptions, type LiveQueryState } from "./live.ts";
import { MutationLedger, type OptimisticOp } from "./mutations.ts";
import { canonicalizeQueryKey, validateQueryOptions } from "./query-eval.ts";
import {
  createId,
  DEFAULT_LIVE_QUERY_LIMIT,
  FlamingoError,
  type ActiveRulesBundle,
  type AgentSessionRecord,
  type AssetTextEdit,
  type AtomicOp,
  type AuditLogQueryInput,
  type AuditLogQueryResponse,
  type BatchOperation,
  type CheckpointRecord,
  type CloneDatabaseInput,
  type LogsQueryInput,
  type LogsQueryResponse,
  type LogsWatchInput,
  type LogsWatchResponse,
  type ClonedDatabase,
  type CreateDatabaseInput,
  type DatabaseFolder,
  type DatabaseMeta,
  type DatabaseRpcApi,
  type DatabaseRulesBundle,
  type DatabaseSummary,
  type DatabaseTemplateInfo,
  type DatabaseTemplateInput,
  type DbRefMarker,
  type EditRecordAssetResult,
  type FlamingoRpcRootApi,
  type FullTextSearch,
  type IdentityValue,
  type LiveQueryOverflowReason,
  type LiveQueryServerFrame,
  type OrderByClause,
  type QueryResponse,
  type QueryWhere,
  type ReadRecordAssetResult,
  type RecordEnvelope,
  type RefOnDelete,
  type RulesTestInput,
  type SecurityAuditReport,
  type OrgOverview,
  type OrgRpcApi,
  type UsageReport,
  type VectorSearch,
} from "@flamingo/protocol";

export interface StandardSchemaLike<TOutput = unknown> {
  readonly "~standard"?: {
    readonly validate: (value: unknown) => { value: TOutput } | { issues: readonly { message: string }[] };
  };
  parse?: (value: unknown) => TOutput;
}

/** Pending Asset wrapper resolved automatically by `@flamingo/client` on write. */
export class AssetUpload {
  readonly kind = "flamingo_asset_upload" as const;
  constructor(
    readonly data: Blob | Uint8Array,
    readonly filename: string,
    readonly mimeType: string,
  ) {}
}

export const Asset = {
  fromFile(file: File): AssetUpload {
    return new AssetUpload(file, file.name, file.type || "application/octet-stream");
  },
  fromBlob(blob: Blob, filename: string, mimeType?: string): AssetUpload {
    return new AssetUpload(blob, filename, mimeType ?? (blob.type || "application/octet-stream"));
  },
  fromBytes(bytes: Uint8Array, filename: string, mimeType = "application/octet-stream"): AssetUpload {
    return new AssetUpload(bytes, filename, mimeType);
  },
};

export const op = {
  inc: (n: number): AtomicOp => ({ $inc: n }),
  addUnique: (values: unknown[]): AtomicOp => ({ $addUnique: values }),
  remove: (values: unknown[]): AtomicOp => ({ $remove: values }),
  unset: (): AtomicOp => ({ $unset: true }),
  serverTimestamp: (): AtomicOp => ({ $serverTimestamp: true }),
  identity: (): AtomicOp => ({ $identity: true }),
};

export function ref(path: string, options?: { onDelete?: RefOnDelete }) {
  return options?.onDelete ? { $ref: path, $onDelete: options.onDelete } : { $ref: path };
}

export function dbRef(databaseId: string, options?: { path?: string }): DbRefMarker {
  return options?.path ? { $dbRef: databaseId, path: options.path } : { $dbRef: databaseId };
}

export function ts(date: Date | string) {
  return { $ts: typeof date === "string" ? date : date.toISOString() };
}

export interface SubscribeOverflowInfo {
  subId: string;
  seq: number;
  skipped: number;
  reason: LiveQueryOverflowReason;
  message: string;
  resyncRequired: true;
}

export interface SubscribeCallbacks<TData extends Record<string, unknown> = Record<string, unknown>> {
  onSnapshot?: (records: RecordEnvelope<TData>[], seq: number, meta?: { truncated?: boolean }) => void;
  onCreate?: (record: RecordEnvelope<TData>, seq: number) => void;
  onUpdate?: (record: RecordEnvelope<TData>, previous: RecordEnvelope<TData> | undefined, seq: number) => void;
  onDelete?: (record: RecordEnvelope<TData>, seq: number) => void;
  onEnter?: (record: RecordEnvelope<TData>, seq: number) => void;
  onLeave?: (record: RecordEnvelope<TData>, previous: RecordEnvelope<TData> | undefined, seq: number) => void;
  onOverflow?: (info: SubscribeOverflowInfo) => void;
  onError?: (err: FlamingoError) => void;
}

export interface QueryOptions {
  where?: QueryWhere;
  search?: FullTextSearch;
  vector?: VectorSearch;
  orderBy?: OrderByClause[];
  limit?: number;
  cursor?: string | null;
  select?: string[];
  explain?: boolean;
}

export interface SubscribeOptions {
  where?: QueryWhere;
  orderBy?: OrderByClause[];
  limit?: number;
  includeInitial?: boolean;
  afterSeq?: number;
  maxEventsPerSecond?: number;
}

function validateWithSchema<T>(schema: StandardSchemaLike<T> | undefined, data: unknown): T {
  if (!schema) return data as T;
  if (schema["~standard"]) {
    const res = schema["~standard"].validate(data);
    if ("issues" in res) {
      throw new FlamingoError(
        "INVALID_QUERY",
        `Client schema validation failed: ${res.issues.map((i) => i.message).join("; ")}`,
      );
    }
    return res.value;
  }
  if (typeof schema.parse === "function") {
    return schema.parse(data);
  }
  return data as T;
}

/**
 * Universal TypeScript client for one Flamingo database. Network access goes through a
 * {@link FlamingoTransport}: `createClient()` uses HTTP (Cap'n Web RPC, binary uploads, live
 * query WebSockets); `createSiteClient()` uses a hosted page's bridge to its shell.
 */
export class FlamingoClient {
  private readonly transport: FlamingoTransport;
  private readonly ledger = new MutationLedger();
  private readonly sharedLives = new Map<
    string,
    { live: LiveQuery<Record<string, unknown>>; refs: number }
  >();
  private readonly lastSnapshots = new Map<
    string,
    { records: readonly RecordEnvelope[]; seq: number }
  >();

  /** HTTP client config (as `createClient()`), or any {@link FlamingoTransport}. */
  constructor(configOrTransport: FlamingoClientConfig | FlamingoTransport) {
    this.transport =
      "withDatabase" in configOrTransport ? configOrTransport : new HttpTransport(configOrTransport);
  }

  /**
   * This database's `env`, held over one connection until `env.close()`: `env.CALLER` (who you
   * are), `env.DB` (the database as you, Security Rules enforced) and each stored binding `allow
   * invoke` admits you to, by name (`env.TRACKER`). A binding is a live object, one instance for
   * this connection: call its methods, and those of the objects they return, directly; calls on
   * a result you have not awaited are pipelined. Bindings are trusted server code: they decide
   * what you may do. If the connection breaks, get `env` again.
   *
   * ```ts
   * const env = await db.env<{ TRACKER: Tracker }>();
   * await env.TRACKER.issue("ENG-104").move("done");   // one round trip
   * ```
   */
  async env<Bindings extends object = {}>(): Promise<FlamingoEnv<Bindings>> {
    const connection = await this.transport.openDatabase();
    try {
      return envOf<Bindings>(connection, await connection.db.env());
    } catch (err) {
      connection.close();
      throw normalizeRpcError(err);
    }
  }

  /** Clear cached live-query snapshots (both in-memory and persistent IndexedDB / shell cache). */
  async clearCache(): Promise<void> {
    this.lastSnapshots.clear();
    await this.transport.cache?.clear();
  }

  /**
   * Execute pipelined Cap'n Web RPC calls in a single HTTP round trip (HTTP clients only; hosted
   * pages reach just their own database).
   */
  async withRpc<T>(fn: (handles: RpcHandles) => Promise<T>): Promise<T> {
    if (!(this.transport instanceof HttpTransport)) {
      throw new FlamingoError("FORBIDDEN_SCOPE", "withRpc() is only available on HTTP clients (createClient()).");
    }
    return this.transport.withRpc(fn);
  }

  /** Read a line range or search matches inside a text-based `$asset` field on a record. */
  async readAssetText(input: {
    path: string;
    field?: string;
    startLine?: number;
    endLine?: number;
    query?: string;
    caseSensitive?: boolean;
  }): Promise<ReadRecordAssetResult> {
    return this.transport.withDatabase((db) =>
      db.readAssetText({
        path: input.path,
        field: input.field ?? "asset",
        startLine: input.startLine,
        endLine: input.endLine,
        query: input.query,
        caseSensitive: input.caseSensitive,
      }),
    );
  }

  /**
   * Apply atomic find/replace partial edits directly to a text-based `$asset` field on a record.
   */
  async editAsset(input: {
    path: string;
    field?: string;
    edits: AssetTextEdit[];
    ifVersion?: number;
  }): Promise<EditRecordAssetResult> {
    return this.transport.withDatabase((db) =>
      db.editAsset({
        path: input.path,
        field: input.field ?? "asset",
        edits: input.edits,
        ifVersion: input.ifVersion,
      }),
    );
  }

  /**
   * Upload an AssetUpload: `<1 MiB` in one request; larger files as their upload intent says (one
   * `PUT`, or in parts with bounded concurrency and retries). A `File` or `Blob` is read part by
   * part, never into memory as a whole.
   */
  async uploadAsset(asset: AssetUpload): Promise<{ $asset: string }> {
    return this.transport.uploadAsset(asset.data, asset.filename, asset.mimeType);
  }

  private hasAssetUpload(node: unknown): boolean {
    if (node instanceof AssetUpload) return true;
    if (Array.isArray(node)) return node.some((item) => this.hasAssetUpload(item));
    if (node !== null && typeof node === "object") {
      for (const v of Object.values(node as Record<string, unknown>)) {
        if (this.hasAssetUpload(v)) return true;
      }
    }
    return false;
  }

  private async resolveAssets(node: unknown): Promise<unknown> {
    if (node instanceof AssetUpload) {
      return this.uploadAsset(node);
    }
    if (Array.isArray(node)) {
      return Promise.all(node.map((item) => this.resolveAssets(item)));
    }
    if (node !== null && typeof node === "object") {
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
        out[k] = await this.resolveAssets(v);
      }
      return out;
    }
    return node;
  }

  collection<TData extends Record<string, unknown> = Record<string, unknown>>(
    collectionPath: string,
    opts?: { schema?: StandardSchemaLike<TData> },
  ) {
    const cleanPath = collectionPath.replace(/^\/+|\/+$/g, "");
    return {
      get: async (id: string): Promise<RecordEnvelope<TData> | null> => {
        const rec = await this.transport.withDatabase((db) => db.get(`${cleanPath}/${id}`));
        if (!rec) return null;
        return { ...rec, data: validateWithSchema(opts?.schema, rec.data) };
      },

      create: async (
        data: Record<string, unknown>,
        options?: { id?: string; idempotencyKey?: string; ignoreHtmlErrors?: boolean },
      ): Promise<RecordEnvelope<TData>> => {
        const resolved = this.hasAssetUpload(data)
          ? ((await this.resolveAssets(data)) as Record<string, unknown>)
          : data;
        // Preserve deterministic idempotency hashes on retries: only synthesize a client ID
        // when no idempotencyKey is set (or when the caller passed an explicit id).
        const hasImplicitKeyedCreate = Boolean(options?.idempotencyKey && !options.id);
        const id = hasImplicitKeyedCreate ? undefined : (options?.id ?? createId("record"));
        const mutId = id
          ? this.ledger.begin([{ kind: "create", collection: cleanPath, id, path: `${cleanPath}/${id}`, data: resolved }])
          : null;
        try {
          const rec = await this.transport.withDatabase((db) =>
            db.create(cleanPath, resolved, {
              ...options,
              ...(id ? { id } : {}),
              ...(mutId ? { clientMutationId: mutId } : {}),
            }),
          );
          if (mutId) this.ledger.confirm(mutId, rec.commitSeq);
          return { ...rec, data: validateWithSchema(opts?.schema, rec.data) };
        } catch (err) {
          if (mutId) this.ledger.rollback(mutId);
          throw err;
        }
      },

      update: async (
        id: string,
        patch: Record<string, unknown>,
        options?: { ifVersion?: number; idempotencyKey?: string; ignoreHtmlErrors?: boolean },
      ): Promise<RecordEnvelope<TData>> => {
        const resolved = this.hasAssetUpload(patch)
          ? ((await this.resolveAssets(patch)) as Record<string, unknown>)
          : patch;
        const path = `${cleanPath}/${id}`;
        const mutId = this.ledger.begin([{ kind: "update", path, patch: resolved }]);
        try {
          const rec = await this.transport.withDatabase((db) =>
            db.update(path, resolved, { ...options, clientMutationId: mutId }),
          );
          this.ledger.confirm(mutId, rec.commitSeq);
          return { ...rec, data: validateWithSchema(opts?.schema, rec.data) };
        } catch (err) {
          this.ledger.rollback(mutId);
          throw err;
        }
      },

      delete: async (
        id: string,
        options?: { ifVersion?: number; idempotencyKey?: string },
      ): Promise<{ deleted: true; path: string; commitSeq?: number }> => {
        const path = `${cleanPath}/${id}`;
        const mutId = this.ledger.begin([{ kind: "delete", path }]);
        try {
          const res = await this.transport.withDatabase((db) =>
            db.delete(path, { ...options, clientMutationId: mutId }),
          );
          this.ledger.confirm(mutId, res.commitSeq);
          return res;
        } catch (err) {
          this.ledger.rollback(mutId);
          throw err;
        }
      },

      query: async (q: QueryOptions = {}): Promise<QueryResponse<TData>> => {
        const limit = validateQueryOptions(q);
        const res = await this.transport.withDatabase((db) =>
          db.query({
            collection: cleanPath,
            collectionGroup: false,
            recursive: false,
            where: q.where,
            search: q.search,
            vector: q.vector,
            orderBy: q.orderBy,
            limit,
            cursor: q.cursor ?? null,
            select: q.select,
            explain: q.explain ?? false,
          }),
        );
        return {
          ...res,
          records: res.records.map((rec) => ({
            ...rec,
            data: validateWithSchema(opts?.schema, rec.data),
          })),
        };
      },

      opCreate: (
        data: Record<string, unknown>,
        options?: { id?: string },
      ): BatchOperation => ({
        op: "create",
        collection: cleanPath,
        id: options?.id,
        data,
      }),

      opUpdate: (
        id: string,
        data: Record<string, unknown>,
        options?: { ifVersion?: number },
      ): BatchOperation => ({
        op: "update",
        path: `${cleanPath}/${id}`,
        data,
        ifVersion: options?.ifVersion,
      }),

      opDelete: (id: string, options?: { ifVersion?: number }): BatchOperation => ({
        op: "delete",
        path: `${cleanPath}/${id}`,
        ifVersion: options?.ifVersion,
      }),

      subscribe: (subOpts: SubscribeOptions, callbacks: SubscribeCallbacks<TData>): (() => void) =>
        this.subscribeInternal(cleanPath, false, false, subOpts, callbacks),

      live: (liveOpts: LiveQueryOptions = {}): LiveQuery<TData> =>
        this.acquireLiveQuery<TData>({
          collection: cleanPath,
          collectionGroup: false,
          recursive: false,
          options: liveOpts,
          validateData: opts?.schema ? (data) => validateWithSchema(opts.schema, data) : undefined,
        }),
    };
  }

  collectionGroup<TData extends Record<string, unknown> = Record<string, unknown>>(
    collectionName: string,
    opts?: { schema?: StandardSchemaLike<TData> },
  ) {
    return {
      query: async (q: QueryOptions = {}): Promise<QueryResponse<TData>> => {
        const limit = validateQueryOptions(q);
        const res = await this.transport.withDatabase((db) =>
          db.query({
            collection: collectionName,
            collectionGroup: true,
            recursive: false,
            where: q.where,
            search: q.search,
            vector: q.vector,
            orderBy: q.orderBy,
            limit,
            cursor: q.cursor ?? null,
            select: q.select,
            explain: q.explain ?? false,
          }),
        );
        return {
          ...res,
          records: res.records.map((rec) => ({
            ...rec,
            data: validateWithSchema(opts?.schema, rec.data),
          })),
        };
      },
      subscribe: (subOpts: SubscribeOptions, callbacks: SubscribeCallbacks<TData>): (() => void) =>
        this.subscribeInternal(collectionName, true, false, subOpts, callbacks),

      live: (liveOpts: LiveQueryOptions = {}): LiveQuery<TData> =>
        this.acquireLiveQuery<TData>({
          collection: collectionName,
          collectionGroup: true,
          recursive: false,
          options: liveOpts,
          validateData: opts?.schema ? (data) => validateWithSchema(opts.schema, data) : undefined,
        }),
    };
  }

  /**
   * Query a path prefix recursively (matching the document at `prefix` and all nested
   * subcollections/documents underneath it, or `"*"` for the whole database).
   */
  async queryTree<TData extends Record<string, unknown> = Record<string, unknown>>(
    prefix: string,
    q: QueryOptions = {},
  ): Promise<QueryResponse<TData>> {
    const limit = validateQueryOptions(q);
    const cleanPrefix = prefix.replace(/^\/+|\/+$/g, "") || "*";
    const res = await this.transport.withDatabase((db) =>
      db.query({
        collection: cleanPrefix,
        collectionGroup: false,
        recursive: true,
        where: q.where,
        search: q.search,
        vector: q.vector,
        orderBy: q.orderBy,
        limit,
        cursor: q.cursor ?? null,
        select: q.select,
        explain: q.explain ?? false,
      }),
    );
    return res as unknown as QueryResponse<TData>;
  }

  /**
   * Subscribe recursively to a document or collection prefix (e.g. `"boards/brd_1"` watches the board
   * document itself, all threads underneath it, and all replies underneath those threads).
   * Delivers `onOverflow` (or `onError` with `SUBSCRIPTION_OVERFLOW`) if updates are skipped.
   */
  subscribeTree<TData extends Record<string, unknown> = Record<string, unknown>>(
    prefix: string,
    subOpts: SubscribeOptions,
    callbacks: SubscribeCallbacks<TData>,
  ): () => void {
    const cleanPrefix = prefix.replace(/^\/+|\/+$/g, "") || "*";
    return this.subscribeInternal(cleanPrefix, false, true, subOpts, callbacks);
  }

  /**
   * Managed reactive live query over a document or collection prefix (e.g. `"issues/iss_1"`
   * watches the issue and all nested subcollections underneath it).
   */
  liveTree<TData extends Record<string, unknown> = Record<string, unknown>>(
    prefix: string,
    liveOpts: LiveQueryOptions = {},
  ): LiveQuery<TData> {
    const cleanPrefix = prefix.replace(/^\/+|\/+$/g, "") || "*";
    return this.acquireLiveQuery<TData>({
      collection: cleanPrefix,
      collectionGroup: false,
      recursive: true,
      options: liveOpts,
    });
  }

  async batch(
    operations: BatchOperation[],
    options?: { idempotencyKey?: string; ignoreHtmlErrors?: boolean },
  ): Promise<{ results: unknown[]; commitSeq?: number }> {
    // Do not inject random IDs when an idempotencyKey is set, or retries will hash differently.
    const preserveRequestHash = Boolean(options?.idempotencyKey);
    const normalizedOps: BatchOperation[] = operations.map((opItem) =>
      opItem.op === "create" && !opItem.id && !preserveRequestHash
        ? { ...opItem, id: createId("record") }
        : opItem,
    );
    const optimisticOps: OptimisticOp[] = [];
    for (const opItem of normalizedOps) {
      if (opItem.op === "create") {
        if (!opItem.id) continue;
        const cleanCol = opItem.collection.replace(/^\/+|\/+$/g, "");
        optimisticOps.push({
          kind: "create",
          collection: cleanCol,
          id: opItem.id,
          path: `${cleanCol}/${opItem.id}`,
          data: opItem.data,
        });
      } else if (opItem.op === "update") {
        optimisticOps.push({ kind: "update", path: opItem.path.replace(/^\/+|\/+$/g, ""), patch: opItem.data });
      } else {
        optimisticOps.push({ kind: "delete", path: opItem.path.replace(/^\/+|\/+$/g, "") });
      }
    }
    const mutId = optimisticOps.length > 0 ? this.ledger.begin(optimisticOps) : null;
    try {
      const res = await this.transport.withDatabase((db) =>
        db.batch(normalizedOps, { ...options, ...(mutId ? { clientMutationId: mutId } : {}) }),
      );
      if (mutId) this.ledger.confirm(mutId, res.commitSeq);
      return res;
    } catch (err) {
      if (mutId) this.ledger.rollback(mutId);
      throw err;
    }
  }

  async verifyIdentity(
    identity: IdentityValue,
    expected?: { path?: string; field?: string },
  ) {
    return this.transport.withDatabase((db) => db.verifyIdentity(identity, expected));
  }

  readonly org = {
    overview: (): Promise<OrgOverview> => this.transport.withOrg((org) => org.overview()),
    /** Create a database; `template` (featured slug or `orgId/databaseId`) copies a template into it. */
    createDatabase: (input: CreateDatabaseInput): Promise<DatabaseMeta> => this.transport.withOrg((org) => org.createDatabase(input)),
    /** Copy a database you develop into a new one in this organization (rules, documents, files, extensions). */
    cloneDatabase: (input: CloneDatabaseInput): Promise<ClonedDatabase> =>
      this.transport.withOrg((org) => org.cloneDatabase(input)),
    listTemplates: (): Promise<DatabaseTemplateInfo[]> => this.transport.withOrg((org) => org.listTemplates()),
    deleteDatabase: (input: {
      databaseId: string;
      confirmDatabaseId: string;
    }): Promise<{ deleted: true; databaseId: string }> =>
      this.transport.withOrg((org) => org.deleteDatabase(input)),
    renameDatabase: (input: { databaseId: string; name: string }): Promise<DatabaseMeta> =>
      this.transport.withOrg((org) => org.renameDatabase(input)),
    databaseSummary: (databaseId: string): Promise<DatabaseSummary> =>
      this.transport.withOrg((org) => org.databaseSummary({ databaseId })),
    createFolder: (input: { name: string }): Promise<DatabaseFolder> =>
      this.transport.withOrg((org) => org.createFolder(input)),
    renameFolder: (input: { folderId: string; name: string }): Promise<DatabaseFolder> =>
      this.transport.withOrg((org) => org.renameFolder(input)),
    deleteFolder: (input: { folderId: string }): Promise<{ deleted: true; folderId: string }> =>
      this.transport.withOrg((org) => org.deleteFolder(input)),
    moveDatabase: (input: { databaseId: string; folderId: string | null }): Promise<DatabaseMeta> =>
      this.transport.withOrg((org) => org.moveDatabase(input)),
    moveDatabases: (input: {
      databaseIds: string[];
      folderId: string | null;
    }): Promise<{ moved: DatabaseMeta[]; folderId: string | null }> =>
      this.transport.withOrg((org) => org.moveDatabases(input)),
    auditLog: (input?: AuditLogQueryInput): Promise<AuditLogQueryResponse> =>
      this.transport.withOrg((org) => org.auditLog(input)),
    usageReport: (databaseId?: string): Promise<UsageReport> =>
      this.transport.withOrg((org) => org.usageReport(databaseId ? { databaseId } : undefined)),
  };

  readonly admin = {
    rulesGet: (): Promise<ActiveRulesBundle> => this.transport.withDatabase((db) => db.admin().rulesGet()),
    rulesPlan: (bundle: DatabaseRulesBundle) =>
      this.transport.withDatabase((db) => db.admin().rulesPlan(bundle)),
    rulesApply: (bundle: DatabaseRulesBundle, opts?: { idempotencyKey?: string }) =>
      this.transport.withDatabase((db) => db.admin().rulesApply(bundle, opts)),
    rulesTest: (input: RulesTestInput) => this.transport.withDatabase((db) => db.admin().rulesTest(input)),
    securityAudit: (): Promise<SecurityAuditReport> =>
      this.transport.withDatabase((db) => db.admin().securityAudit()),
    templateGet: (): Promise<DatabaseTemplateInfo | null> => this.transport.withDatabase((db) => db.admin().templateGet()),
    /** Share this database as an organization template (`null` stops sharing). */
    templateSet: (template: DatabaseTemplateInput | null): Promise<DatabaseTemplateInfo | null> =>
      this.transport.withDatabase((db) => db.admin().templateSet(template)),
    setRole: (principalId: string, roles: string[]) =>
      this.transport.withDatabase((db) => db.admin().setRole(principalId, roles)),
    listRoles: () => this.transport.withDatabase((db) => db.admin().listRoles()),
    checkpoint: (label?: string): Promise<CheckpointRecord> =>
      this.transport.withDatabase((db) => db.admin().checkpoint(label)),
    rollback: (checkpointId: string) =>
      this.transport.withDatabase((db) => db.admin().rollback(checkpointId)),
    auditLog: (input?: AuditLogQueryInput): Promise<AuditLogQueryResponse> =>
      this.transport.withDatabase((db) => db.admin().auditLog(input)),
    /** This database's log (page console output, failed requests, outside API failures), newest first. */
    logs: (input?: LogsQueryInput): Promise<LogsQueryResponse> =>
      this.transport.withDatabase((db) => db.admin().logs(input)),
    /** Follow the log: entries after `afterSeq`, waiting up to `timeoutMs` for one. */
    watchLogs: (input?: LogsWatchInput): Promise<LogsWatchResponse> =>
      this.transport.withDatabase((db) => db.admin().watchLogs(input)),
  };

  readonly sessions = {
    create: (input: {
      id?: string;
      agentId: string;
      participants?: string[];
      metadata?: Record<string, unknown>;
    }): Promise<AgentSessionRecord> =>
      this.transport.withDatabase((db) =>
        db.createSession({
          id: input.id,
          agentId: input.agentId,
          participants: input.participants ?? [],
          metadata: input.metadata ?? {},
        }),
      ),
    get: (sessionId: string): Promise<AgentSessionRecord> =>
      this.transport.withDatabase((db) => db.getSession(sessionId)),
    addParticipant: (sessionId: string, participantId: string): Promise<AgentSessionRecord> =>
      this.transport.withDatabase((db) => db.addSessionParticipant(sessionId, participantId)),
    removeParticipant: (sessionId: string, participantId: string): Promise<AgentSessionRecord> =>
      this.transport.withDatabase((db) => db.removeSessionParticipant(sessionId, participantId)),
    close: (sessionId: string): Promise<AgentSessionRecord> =>
      this.transport.withDatabase((db) => db.closeSession(sessionId)),
  };

  private acquireLiveQuery<TData extends Record<string, unknown>>(params: {
    collection: string;
    collectionGroup: boolean;
    recursive: boolean;
    options: LiveQueryOptions;
    validateData?: (data: unknown) => TData;
  }): LiveQuery<TData> {
    const limit = validateQueryOptions(params.options, DEFAULT_LIVE_QUERY_LIMIT);
    const key = canonicalizeQueryKey({
      collection: params.collection,
      collectionGroup: params.collectionGroup,
      recursive: params.recursive,
      where: params.options.where,
      orderBy: params.options.orderBy,
      limit,
    });

    // Queries with custom Standard Schema validators keep an isolated instance so each schema runs.
    if (params.validateData) {
      return createLiveQuery({
        transport: this.transport,
        collection: params.collection,
        collectionGroup: params.collectionGroup,
        recursive: params.recursive,
        options: params.options,
        validateData: params.validateData,
        ledger: this.ledger,
        cache: this.transport.cache,
      });
    }

    let entry = this.sharedLives.get(key);
    if (!entry) {
      const prev = this.lastSnapshots.get(key);
      const live = createLiveQuery({
        transport: this.transport,
        collection: params.collection,
        collectionGroup: params.collectionGroup,
        recursive: params.recursive,
        options: params.options,
        ledger: this.ledger,
        cache: this.transport.cache,
        initialRecords: prev?.records,
        initialSeq: prev?.seq,
        onRevoked: () => {
          this.lastSnapshots.delete(key);
        },
      });
      entry = { live, refs: 0 };
      this.sharedLives.set(key, entry);
    }
    entry.refs += 1;

    const handleUnsubs = new Set<() => void>();
    let handleClosed = false;
    const shared = entry;

    const closeHandle = () => {
      if (handleClosed) return;
      handleClosed = true;
      for (const unsub of handleUnsubs) unsub();
      handleUnsubs.clear();
      shared.refs -= 1;
      if (shared.refs <= 0) {
        const snap = shared.live.getSnapshot();
        if (snap.status === "error" || snap.seq === 0) {
          this.lastSnapshots.delete(key);
        } else if (!snap.hasPending) {
          this.lastSnapshots.set(key, { records: snap.records, seq: snap.seq });
        }
        shared.live.close();
        if (this.sharedLives.get(key) === shared) {
          this.sharedLives.delete(key);
        }
      }
    };

    return {
      getSnapshot: () => {
        const snap = shared.live.getSnapshot() as LiveQueryState<TData>;
        return handleClosed ? { ...snap, status: "closed" } : snap;
      },
      subscribe: (listener, subOptions) => {
        if (handleClosed) return () => {};
        const unsub = shared.live.subscribe(
          listener as (state: LiveQueryState<Record<string, unknown>>) => void,
          subOptions,
        );
        handleUnsubs.add(unsub);
        return () => {
          handleUnsubs.delete(unsub);
          unsub();
        };
      },
      resync: () => {
        if (!handleClosed) shared.live.resync();
      },
      close: closeHandle,
      [Symbol.dispose]: closeHandle,
    };
  }

  private subscribeInternal<TData extends Record<string, unknown>>(
    collection: string,
    collectionGroup: boolean,
    recursive: boolean,
    subOpts: SubscribeOptions,
    callbacks: SubscribeCallbacks<TData>,
  ): () => void {
    const limit = validateQueryOptions(subOpts, DEFAULT_LIVE_QUERY_LIMIT);
    const subId = `sub_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
    return this.transport.subscribe(
      {
        op: "subscribe",
        subId,
        collection,
        collectionGroup,
        recursive,
        where: subOpts.where,
        orderBy: subOpts.orderBy,
        limit,
        includeInitial: subOpts.includeInitial ?? true,
        afterSeq: subOpts.afterSeq,
        maxEventsPerSecond: subOpts.maxEventsPerSecond,
      },
      (frame) => dispatchLiveQueryFrame(frame, callbacks),
    );
  }
}

/** Deliver one live query frame to subscription callbacks. */
function dispatchLiveQueryFrame<TData extends Record<string, unknown>>(
  frame: LiveQueryServerFrame,
  callbacks: SubscribeCallbacks<TData>,
): void {
  if (frame.op === "snapshot") {
    callbacks.onSnapshot?.(frame.records as RecordEnvelope<TData>[], frame.seq, { truncated: frame.truncated });
  } else if (frame.op === "event") {
    const rec = frame.record as RecordEnvelope<TData>;
    const prev = frame.previous as RecordEnvelope<TData> | undefined;
    if (frame.event === "create") callbacks.onCreate?.(rec, frame.seq);
    else if (frame.event === "update") callbacks.onUpdate?.(rec, prev, frame.seq);
    else if (frame.event === "delete") callbacks.onDelete?.(rec, frame.seq);
    else if (frame.event === "enter") callbacks.onEnter?.(rec, frame.seq);
    else if (frame.event === "leave") callbacks.onLeave?.(rec, prev, frame.seq);
  } else if (frame.op === "overflow") {
    const info: SubscribeOverflowInfo = {
      subId: frame.subId,
      seq: frame.seq,
      skipped: frame.skipped,
      reason: frame.reason,
      message: frame.message,
      resyncRequired: frame.resyncRequired,
    };
    if (callbacks.onOverflow) {
      callbacks.onOverflow(info);
      return;
    }
    const overflowErr = new FlamingoError("SUBSCRIPTION_OVERFLOW", frame.message, {
      details: {
        subId: frame.subId,
        seq: frame.seq,
        skipped: frame.skipped,
        reason: frame.reason,
        resyncRequired: frame.resyncRequired,
      },
    });
    if (callbacks.onError) {
      callbacks.onError(overflowErr);
    } else {
      queueMicrotask(() => {
        throw overflowErr;
      });
    }
  } else if (frame.op === "error") {
    callbacks.onError?.(
      new FlamingoError(frame.code as FlamingoError["code"], frame.message, { hint: frame.hint }),
    );
  }
}

export function createClient(config: FlamingoClientConfig): FlamingoClient {
  return new FlamingoClient(config);
}

export { createId, FlamingoError, isFlamingoError, toFlamingoError } from "@flamingo/protocol";
export type { DatabaseRpcApi };
