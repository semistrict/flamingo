import type {
  ActiveRulesBundle,
  AgentSessionInfo,
  AgentSessionRecord,
  AssetIntentRequest,
  AssetIntentResponse,
  AuditActor,
  AuditLogQueryInput,
  AuditLogQueryResponse,
  AuthContext,
  BatchOperation,
  BindingSchedule,
  BindingScheduleCreateInput,
  BindingScheduleRun,
  BindingScheduleUpdateInput,
  CheckpointRecord,
  CreateSessionInput,
  DatabaseAgentInfo,
  DatabaseCopyManifest,
  DatabaseCopyPage,
  DatabaseCopyResult,
  DatabaseSummary,
  EditRecordAssetInput,
  EditRecordAssetResult,
  IdentityValue,
  InheritedRoleGrant,
  LogsQueryInput,
  LogsQueryResponse,
  LogsWatchInput,
  LogsWatchResponse,
  PageApi,
  PageApiStatus,
  PageLogInput,
  QueryRequest,
  QueryResponse,
  ReadRecordAssetInput,
  ReadRecordAssetResult,
  RecordEnvelope,
  RecordsWatchRequest,
  RecordsWatchResponse,
  RulesApplyResult,
  RulesPlanResult,
  RulesTestInput,
  RulesTestResult,
  SecurityAuditReport,
  StoredObjectRef,
  ViewAction,
} from "@flamingo/protocol";
import type {
  CodeEnvGrant,
  CodeRunRecord,
  SealedIdentityPayload,
  StoredBinding,
} from "@flamingo/core";
import type { GitService } from "@flamingo/core/git";
import type { AssetTarget } from "../asset-urls.ts";
import type { WorkerBindings } from "../env.ts";
import { jsonError } from "../http.ts";
import type { UploadTarget } from "./asset-uploads.ts";
import type { AuditEntryInput } from "./audit-log.ts";
import type { Consumer } from "./connections.ts";
import type { SecretRequestInfo } from "./database-apis-runtime.ts";
import type { RollbackResult } from "./database-checkpoints.ts";
import type { StarterImportPayload } from "./database-copy.ts";
import type { GitDeployInfo, GitHttpReply, GitRepoStatus } from "./database-git.ts";
import type {
  DatabaseInspectorOverview,
  DatabaseSummarizeCatalog,
  InitializeDatabaseInput,
  InspectOverviewOptions,
  SuperadminRewritePlaintextOptions,
  SuperadminRewritePlaintextResult,
} from "./database-lifecycle.ts";
import type { DatabaseKeyring } from "./database-keyring.ts";
import type { DatabaseObjects, NewObject } from "./database-objects.ts";
import { initializeDatabaseSchemaSync } from "./database-schema.ts";
import type { DatabaseSiteSummary, ResolvedSitePage } from "./database-sites.ts";
import { createDatabaseStores, type DatabaseStores } from "./database-stores.ts";
import type { RecordStore } from "./record-store.ts";
import type { ScheduledTasks } from "./scheduled-tasks.ts";
import type {
  BatchWriteOptions,
  CreateRecordOptions,
  DeleteRecordOptions,
  UpdateRecordOptions,
} from "./database-writes.ts";
import { FlamingoDurableObject } from "./durable-object.ts";
import { defineEntryPoints, setUpDurableObject } from "./entry-points.ts";
import type { ApiOAuthClient, ApiOAuthStart, ApiTokens } from "./page-apis.ts";
import type { SharedApiCallPlan } from "./shared-api.ts";

export type {
  DatabaseInspectorOverview,
  DatabaseSiteSummary,
  InspectOverviewOptions,
  ResolvedSitePage,
  RollbackResult,
  SecretRequestInfo,
  StarterImportPayload,
};

const KEYLESS_ENTRIES = [
  "initialize",
  "purgeAllData",
  "importState",
  "cancelImport",
];

/**
 * 1 Database = 1 SQLite-backed Cloudflare Durable Object (`db:<orgId>:<databaseId>`).
 * Hosts schemaless nested documents, opt-in equality indexing, Security Rules, opt-in FTS5 full-text &
 * Float32 vector indexing, database-scoped roles, first-class AgentSessions (0..N humans),
 * R2 Assets, `flamingo:pages` static site hosting, hibernating LiveQuery WebSockets,
 * PITR bookmarks, and synchronous operation accounting with OrgDO quota leasing.
 */
export class DatabaseDO extends FlamingoDurableObject {
  private ftsAvailable = true;
  private readonly stores: DatabaseStores;
  private readonly tasks: ScheduledTasks;
  private readonly keyring: DatabaseKeyring;
  private readonly objects: DatabaseObjects;
  private readonly records: RecordStore;

  constructor(ctx: DurableObjectState, bindings: WorkerBindings) {
    super(ctx, bindings);
    ctx.setWebSocketAutoResponse(
      new WebSocketRequestResponsePair('{"op":"ping"}', '{"op":"pong"}'),
    );
    this.stores = createDatabaseStores({
      ctx,
      env: this.env,
      ftsAvailable: () => this.ftsAvailable,
      verifyStagingAssetsInR2: (ids) => this.verifyStagingAssetsInR2(ids),
      flushUsageOutbox: () => this.flushUsageOutbox(),
      runAssetGc: (now) => this.runAssetGc(now),
    });
    this.tasks = this.stores.tasks;
    this.keyring = this.stores.keyring;
    this.objects = this.stores.objects;
    this.records = this.stores.records;
    setUpDurableObject(ctx, async () => {
      const schema = initializeDatabaseSchemaSync({
        sql: this.ctx.storage.sql,
        transactionSync: (fn) => this.ctx.storage.transactionSync(fn),
        getMetaValue: (key) => this.stores.lifecycle.getMetaValue(key),
        setMetaValue: (key, value) => this.stores.lifecycle.setMetaValue(key, value),
        forgetDeclaredHashesSync: () => this.stores.assetsStore.forgetDeclaredHashesSync(),
        retireDeveloperRoleSync: () => this.stores.rolesStore.retireDeveloperRoleSync(),
        scheduleRoleSync: (runAt) => this.stores.scheduleTaskSync("role_sync", runAt),
      });
      this.ftsAvailable = schema.ftsAvailable;
      // Scheduled work survives a restart (or a restore to a point in time): make sure it runs.
      await this.stores.tasks.resume();
    });
  }

  /* ----------------------------- Lifecycle & Copy Import State ----------------------------- */

  /**
   * Where the copy holding `token` stands: still `pending`, `completed` (this database
   * recorded it), `cancelled`, or `unknown` (no record of it here).
   */
  async importState(token: string): Promise<"pending" | "completed" | "cancelled" | "unknown"> {
    return this.stores.copyStore.importState(token);
  }

  /**
   * Cancel the pending copy holding `token`, atomically: once this returns `true` the
   * database stays closed for good (the copy's own later writes are refused too), so it can be
   * removed without losing anything anyone was told was saved. `false`: it already completed or
   * belongs to another copy.
   */
  async cancelImport(token: string): Promise<boolean> {
    return this.stores.copyStore.cancelImport(token);
  }

  async initialize(input: InitializeDatabaseInput): Promise<{ initialized: true; databaseId: string }> {
    return this.stores.lifecycle.initialize(input);
  }

  /**
   * Delete everything the database holds (it is being deleted), its objects included. Its
   * checkpoints go with it, so no rollback can bring back a record naming an object deleted here.
   * Answers with the operations still leased to it (`returnedOps`, for the period ending
   * `quotaResetsAt`), which the organization takes back.
   */
  async purgeAllData(): Promise<{
    purged: true;
    returnedOps: number;
    returnedStorageBytes: number;
    freedUsedStorageBytes: number;
    quotaResetsAt: string | null;
  }> {
    this.stores.schedulesStore.purgeSync();
    return this.stores.lifecycle.purgeAllData();
  }

  /* ----------------------------- Database Add-ons & Active Agents ----------------------------- */

  async touchAgent(auth: AuthContext): Promise<{ recorded: boolean }> {
    return this.stores.sessions.touchAgent(auth);
  }

  async listActors(auth: AuthContext): Promise<DatabaseAgentInfo[]> {
    return this.stores.sessions.listActors(auth);
  }

  async getSiteContext(auth: AuthContext): Promise<{
    agents: DatabaseAgentInfo[];
    currentUser: {
      uid: string | null;
      name: string | null;
      handle: string | null;
      isOwner: boolean;
    };
  }> {
    return this.stores.observability.getSiteContext(auth);
  }

  /* ----------------------------- Database-Scoped Roles ----------------------------- */

  async getPrincipalRoles(
    principalId: string,
    teamIds?: string[],
    includeOrgMembers?: boolean,
  ): Promise<string[]> {
    return this.stores.rolesStore.getPrincipalRoles(principalId, teamIds, includeOrgMembers);
  }

  /** Only OrgDO calls this, from its durable deletion outbox. Team IDs are never reused. */
  async revokeDeletedTeam(teamId: string): Promise<void> {
    return this.stores.rolesStore.revokeDeletedTeam(teamId);
  }

  /** Atomically replace inherited folder & org-default role grants. Called by OrgDO. */
  async syncInheritedRoles(grants: InheritedRoleGrant[], generation?: number): Promise<void> {
    this.stores.rolesStore.syncInheritedRoles(grants, generation);
  }

  async setPrincipalRoles(
    auth: AuthContext,
    principalId: string,
    roles: string[],
  ): Promise<{ principalId: string; roles: string[] }> {
    return this.stores.rolesStore.setPrincipalRoles(auth, principalId, roles);
  }

  async listPrincipalRoles(
    auth: AuthContext,
  ): Promise<Array<{ principalId: string; roles: string[] }>> {
    return this.stores.rolesStore.listPrincipalRoles(auth);
  }

  async listInheritedRoles(auth: AuthContext): Promise<InheritedRoleGrant[]> {
    return this.stores.rolesStore.listInheritedRoles(auth);
  }

  /* ----------------------------- Quota Leasing & Metering ----------------------------- */

  async flushUsageOutbox(): Promise<{ flushed: number }> {
    return this.stores.lifecycle.flushUsageOutbox();
  }

  /* ----------------------------- Logs ----------------------------- */

  /** This database's log, newest first (owners only: it shows every caller's failures). */
  async queryLogs(auth: AuthContext, input: LogsQueryInput): Promise<LogsQueryResponse> {
    return this.stores.observability.queryLogs(auth, input);
  }

  /** Follow this database's log: entries after `afterSeq`, waiting up to `timeoutMs` for one. */
  async watchLogs(auth: AuthContext, input: LogsWatchInput): Promise<LogsWatchResponse> {
    return this.stores.observability.watchLogs(auth, input);
  }

  /** Record the console output and errors a hosted page reported while `auth` (its viewer) used it. */
  async recordPageLogs(auth: AuthContext, input: PageLogInput[]): Promise<{ accepted: number; dropped: number }> {
    return this.stores.observability.recordPageLogs(auth, input);
  }

  /**
   * Record an outside API call that failed upstream (the Worker sends it; calls this database
   * refused are logged where they are refused).
   */
  async recordApiFailure(
    auth: AuthContext,
    input: { apiId: string | null; method: string; url: string; status: number | null; message: string; body?: string },
  ): Promise<void> {
    return this.stores.observability.recordApiFailure(auth, input);
  }

  /**
   * Log a call someone made that failed (`preserveFlamingoErrors` hook). Static, so it is neither
   * an RPC method nor wrapped itself. Internal calls without a caller, calls to a database that
   * does not exist (logging would create it), and the log's own methods are not logged.
   */
  static logFailedCall(db: DatabaseDO, method: string, args: readonly unknown[], err: unknown): void {
    db.stores.observability.logFailedCall(method, args, err);
  }

  /* ----------------------------- Copies (templates & clones) ----------------------------- */

  /** Manifest for copying this database as a template (the Worker checks template visibility). */
  async exportTemplateManifest(): Promise<DatabaseCopyManifest> {
    return this.stores.copyStore.exportTemplateManifest();
  }

  /**
   * Manifest for cloning this database into `clone` in the same organization: all of it for an
   * owner, what Security Rules let them read for another member. Audited here.
   */
  async exportCloneManifest(
    auth: AuthContext,
    clone: { databaseId: string; name: string },
  ): Promise<DatabaseCopyManifest> {
    return this.stores.copyStore.exportCloneManifest(auth, clone);
  }

  /**
   * The page after `cursor` of this database's documents, read by a copy being filled from it
   * (only what `reader` may read, when given).
   */
  async exportCopyPage(cursor: string | null, reader: AuthContext | null = null): Promise<DatabaseCopyPage> {
    return this.stores.copyStore.exportCopyPage(cursor, reader);
  }

  async isPartialCopy(): Promise<boolean> {
    return this.stores.copyStore.isPartialCopy();
  }

  /**
   * Fill this (new, empty) database with a copy of the manifest's source: apply its rules bundle
   * (so documents are indexed under its field settings) and extensions, then read the source page
   * by page, copying each page's files in R2 and writing its documents through the normal write
   * path (indexes, refs, search, provenance, quotas). The caller must be this database's
   * owner, and the database opens only once the copy holding `importToken` completes.
   */
  async importCopy(
    auth: AuthContext,
    manifest: DatabaseCopyManifest,
    importToken: string,
  ): Promise<DatabaseCopyResult> {
    return this.stores.copyStore.importCopy(auth, manifest, importToken);
  }

  /**
   * Fill this (new, empty) database with a built-in starter: apply its rules & indexes (so seed
   * documents are indexed on insert), seed its initial documents in chunks, install its outside
   * APIs, stored bindings, and hosted site pages, and sync the site summary to OrgDO once at the
   * end. The caller must be this database's owner, and the database opens only once the import
   * holding `importToken` completes.
   */
  async importStarter(
    auth: AuthContext,
    payload: StarterImportPayload,
    importToken: string,
  ): Promise<void> {
    return this.stores.copyStore.importStarter(auth, payload, importToken);
  }

  /**
   * Superadmin-only (guarded by the Worker route): run SQL statements against this database's
   * SQLite storage in one transaction, e.g. for manual data maintenance. Returns each statement's rows.
   */
  async superadminExecSql(
    statements: ReadonlyArray<{ sql: string; params?: unknown[] }>,
  ): Promise<{ results: Array<Record<string, unknown>[]> }> {
    return this.stores.lifecycle.superadminExecSql(statements);
  }

  /**
   * Superadmin maintenance: decrypt any legacy sealed SQLite BLOB rows (records, change log,
   * checkpoints/parts, logs, audit log, etc.) back to plain text, and rebuild stale indexes/vectors
   * in plain format. Leaves R2 assets, `$secret`s, OAuth tokens, and `_keys` untouched.
   * Safe to call repeatedly until `done` is `true`.
   */
  async superadminRewritePlaintext(
    options?: SuperadminRewritePlaintextOptions,
  ): Promise<SuperadminRewritePlaintextResult> {
    return this.stores.lifecycle.superadminRewritePlaintext(options);
  }

  /* ----------------------------- Rules & Security Audit ----------------------------- */

  async rulesGet(auth: AuthContext): Promise<ActiveRulesBundle> {
    return this.stores.rulesStore.rulesGet(auth);
  }

  async rulesPlan(auth: AuthContext, bundle: unknown): Promise<RulesPlanResult> {
    return this.stores.rulesStore.rulesPlan(auth, bundle);
  }

  async rulesApply(auth: AuthContext, bundle: unknown, opts?: { idempotencyKey?: string }): Promise<RulesApplyResult> {
    return this.stores.rulesStore.rulesApply(auth, bundle, opts);
  }

  async rulesApplySource(auth: AuthContext, rulesSource: string): Promise<ActiveRulesBundle> {
    return this.stores.rulesStore.rulesApplySource(auth, rulesSource);
  }

  /**
   * Simulate a request against the active rules (or a draft `rules` source) with a
   * synthetic caller and document, returning the decision and the evaluated `allow` trace.
   */
  async rulesTest(auth: AuthContext, rawInput: RulesTestInput): Promise<RulesTestResult> {
    return this.stores.rulesStore.rulesTest(auth, rawInput);
  }

  async securityAudit(auth: AuthContext): Promise<SecurityAuditReport> {
    return this.stores.rulesStore.securityAudit(auth);
  }

  async inspectOverview(
    auth: AuthContext,
    opts?: InspectOverviewOptions,
  ): Promise<DatabaseInspectorOverview> {
    return this.stores.lifecycle.inspectOverview(auth, opts);
  }

  /* ----------------------------- First-Class Agent Sessions (0..N Humans) ----------------------------- */

  /** Called after a command has resolved its database, including for ordinary record operations. */
  async threadSession(auth: AuthContext, thread: string): Promise<AuthContext["session"]> {
    return this.stores.sessions.threadSession(auth, thread);
  }

  async threadStatus(auth: AuthContext, thread: string): Promise<AgentSessionInfo | null> {
    return this.stores.sessions.threadStatus(auth, thread);
  }

  async startThread(auth: AuthContext, thread: string, name?: string): Promise<AgentSessionInfo> {
    return this.stores.sessions.startThread(auth, thread, name);
  }

  async inviteView(auth: AuthContext, route: string, name?: string, control = false) {
    return this.stores.sessions.inviteView(auth, route, name, control);
  }

  async listViews(auth: AuthContext) {
    return this.stores.sessions.listViews(auth);
  }

  async directView(auth: AuthContext, name: string | undefined, request: ViewAction) {
    return this.stores.sessions.directView(auth, name, request);
  }

  async listAgentSessions(auth: AuthContext) {
    return this.stores.sessions.listAgentSessions(auth);
  }

  async createSession(auth: AuthContext, input: CreateSessionInput): Promise<AgentSessionRecord> {
    return this.stores.sessions.createSession(auth, input);
  }

  /* ----------------------------- Cryptographic `$identity` Sealing & Verification ----------------------------- */

  async verifyIdentity(
    auth: AuthContext,
    identity: IdentityValue,
    expected?: { path?: string; field?: string },
  ): Promise<{ valid: boolean; reason?: string; payload?: SealedIdentityPayload }> {
    return this.stores.identity.verifyIdentity(auth, identity, expected);
  }

  async getSession(auth: AuthContext, sessionId: string): Promise<AgentSessionRecord> {
    return this.stores.sessions.getSession(auth, sessionId);
  }

  async resolveSessionForCaller(
    sessionId: string,
    callerUid: string | null,
    isAdmin: boolean,
  ): Promise<Pick<AgentSessionRecord, "id" | "agentId" | "participants" | "status">> {
    return this.stores.sessions.resolveSessionForCaller(sessionId, callerUid, isAdmin);
  }

  async addSessionParticipant(
    auth: AuthContext,
    sessionId: string,
    participantId: string,
  ): Promise<AgentSessionRecord> {
    return this.stores.sessions.addSessionParticipant(auth, sessionId, participantId);
  }

  async removeSessionParticipant(
    auth: AuthContext,
    sessionId: string,
    participantId: string,
  ): Promise<AgentSessionRecord> {
    return this.stores.sessions.removeSessionParticipant(auth, sessionId, participantId);
  }

  async endThread(auth: AuthContext, thread: string): Promise<{ ended: boolean }> {
    return this.stores.sessions.endThread(auth, thread);
  }

  async closeSession(auth: AuthContext, sessionId: string): Promise<AgentSessionRecord> {
    return this.stores.sessions.closeSession(auth, sessionId);
  }

  /* ----------------------------- Assets (objects in asset storage) ----------------------------- */

  async assetObject(
    target: AssetTarget,
    purpose: "read" | "upload",
  ): Promise<{ ref: StoredObjectRef; contentType: string; sizeBytes: number; cacheControl: string }> {
    return this.stores.assetsStore.assetObject(target, purpose);
  }

  async assetUploadStored(target: AssetTarget, objectKey: string, sha256: string): Promise<void> {
    return this.stores.assetsStore.assetUploadStored(target, objectKey, sha256);
  }

  async assetUploadPart(
    target: UploadTarget,
    part: { partNumber: number; sizeBytes: number },
  ): Promise<{ ref: StoredObjectRef; storageUploadId: string }> {
    return this.stores.assetsStore.assetUploadPart(target, part);
  }

  async assetUploadPartStored(
    target: UploadTarget,
    part: { partNumber: number; sizeBytes: number; etag: string | null },
  ): Promise<void> {
    return this.stores.assetsStore.assetUploadPartStored(target, part);
  }

  async completeAssetUpload(target: UploadTarget): Promise<{ assetId: string; status: "staging"; sizeBytes: number }> {
    return this.stores.assetsStore.completeAssetUpload(target);
  }

  async abortAssetUpload(target: UploadTarget): Promise<{ assetId: string; aborted: true }> {
    return this.stores.assetsStore.abortAssetUpload(target);
  }

  async sitePreviewObject(): Promise<NewObject> {
    return this.stores.assetsStore.sitePreviewObject();
  }

  async storedSitePreviewObject(stored: { objectKey: string; keyId: string | null }): Promise<StoredObjectRef | null> {
    return this.stores.assetsStore.storedSitePreviewObject(stored);
  }

  async createAssetIntent(
    auth: AuthContext,
    req: AssetIntentRequest,
  ): Promise<AssetIntentResponse> {
    return this.stores.assetsStore.createAssetIntent(auth, req);
  }

  async uploadSmallAsset(
    auth: AuthContext,
    input: { filename: string; mimeType: string; bytes: Uint8Array },
  ): Promise<{ assetId: string; status: "staged_verified"; sizeBytes: number; sha256: string }> {
    return this.stores.assetsStore.uploadSmallAsset(auth, input);
  }

  async readRecordAssetText(
    auth: AuthContext,
    rawInput: ReadRecordAssetInput,
  ): Promise<ReadRecordAssetResult> {
    return this.stores.assetsStore.readRecordAssetText(auth, rawInput);
  }

  async editRecordAsset(
    auth: AuthContext,
    rawInput: EditRecordAssetInput,
  ): Promise<EditRecordAssetResult> {
    return this.stores.assetsStore.editRecordAsset(auth, rawInput);
  }

  private verifyStagingAssetsInR2(ids: string[]): Promise<void> {
    return this.stores.assetsStore.verifyStagingAssetsInR2(ids);
  }

  /* ----------------------------- Record CRUD, Querying & Atomic Batches ----------------------------- */

  async getRecord(auth: AuthContext, rawPath: string): Promise<RecordEnvelope | null> {
    return this.stores.queryRunner.getRecord(auth, rawPath);
  }

  async createRecord(
    auth: AuthContext,
    rawCollection: string,
    rawData: Record<string, unknown>,
    opts?: CreateRecordOptions,
  ): Promise<RecordEnvelope> {
    return this.stores.writes.createRecord(auth, rawCollection, rawData, opts);
  }

  async updateRecord(
    auth: AuthContext,
    rawPath: string,
    patch: Record<string, unknown>,
    opts?: UpdateRecordOptions,
  ): Promise<RecordEnvelope> {
    return this.stores.writes.updateRecord(auth, rawPath, patch, opts);
  }

  async deleteRecord(
    auth: AuthContext,
    rawPath: string,
    opts?: DeleteRecordOptions,
  ): Promise<{ deleted: true; path: string; commitSeq?: number }> {
    return this.stores.writes.deleteRecord(auth, rawPath, opts);
  }

  async queryRecords(auth: AuthContext, req: QueryRequest): Promise<QueryResponse> {
    return this.stores.queryRunner.queryRecords(auth, req);
  }

  /**
   * Perform a bounded free-text substring scan over a single collection inside the Durable Object
   * in ONE RPC, respecting Security Rules (`allow list`), `MAX_QUERY_SCAN_DOCUMENTS`, and cursor
   * pagination.
   */
  async searchRecords(
    auth: AuthContext,
    input: {
      collection: string;
      query: string;
      limit?: number;
      cursor?: string | null;
      explain?: boolean;
    },
  ): Promise<QueryResponse> {
    return this.stores.queryRunner.searchRecords(auth, input);
  }

  async batch(
    auth: AuthContext,
    operations: BatchOperation[],
    opts?: BatchWriteOptions,
  ): Promise<{ results: unknown[]; commitSeq?: number }> {
    return this.stores.writes.batch(auth, operations, opts);
  }

  /* ----------------------------- Code & bindings (`flamingo:bindings`) ----------------------------- */

  /** The stored bindings this caller may use from `code_execute` code (`allow invoke` on `/flamingo:bindings/{name}`), whole. */
  async listCodeBindings(auth: AuthContext): Promise<StoredBinding[]> {
    return this.stores.bindingsStore.listCodeBindings(auth);
  }

  /**
   * Authorize a `code_execute` run: the credential reads (`data:read`) and quota remains. Counts
   * one `code.execute`. Returns who it runs for, the bindings its code may use (`allow invoke`),
   * and every binding (what bindings themselves may use: they are trusted server code).
   */
  async prepareCodeExecution(auth: AuthContext): Promise<CodeEnvGrant> {
    return this.stores.bindingsStore.prepareCodeExecution(auth);
  }

  /**
   * Authorize a page's or client's `env` (`env()` on its database capability) as a run is
   * authorized, without counting one: each binding it starts counts (`prepareBinding`).
   */
  async prepareCodeConnection(auth: AuthContext): Promise<CodeEnvGrant> {
    return this.stores.bindingsStore.prepareCodeConnection(auth);
  }

  /**
   * Start binding `name` for a run of `auth`'s: it exists and quota remains (no rules: who may
   * use it from code was settled when the run started, and bindings are trusted). Counts one
   * `binding.open`.
   */
  async prepareBinding(auth: AuthContext, name: string): Promise<StoredBinding> {
    return this.stores.bindingsStore.prepareBinding(auth, name);
  }

  /** Add a finished run (of `code_execute` code, or of one binding instance) to the log: its console output, and its failure. */
  async recordCodeRun(auth: AuthContext, run: CodeRunRecord): Promise<void> {
    return this.stores.bindingsStore.recordCodeRun(auth, run);
  }

  /* ----------------------------- Scheduled Automations on Stored Bindings ----------------------------- */

  async listSchedules(auth: AuthContext): Promise<BindingSchedule[]> {
    return this.stores.schedulesStore.listSchedules(auth);
  }

  async createSchedule(
    auth: AuthContext,
    input: BindingScheduleCreateInput,
  ): Promise<BindingSchedule> {
    return this.stores.schedulesStore.createSchedule(auth, input);
  }

  async updateSchedule(
    auth: AuthContext,
    scheduleId: string,
    patch: BindingScheduleUpdateInput,
  ): Promise<BindingSchedule> {
    return this.stores.schedulesStore.updateSchedule(auth, scheduleId, patch);
  }

  async deleteSchedule(
    auth: AuthContext,
    scheduleId: string,
  ): Promise<{ deleted: true; id: string }> {
    return this.stores.schedulesStore.deleteSchedule(auth, scheduleId);
  }

  async listScheduleRuns(
    auth: AuthContext,
    scheduleId: string,
    limit?: number,
  ): Promise<BindingScheduleRun[]> {
    return this.stores.schedulesStore.listScheduleRuns(auth, scheduleId, limit);
  }

  async runScheduleNow(
    auth: AuthContext,
    scheduleId: string,
  ): Promise<{ schedule: BindingSchedule; run: BindingScheduleRun }> {
    return this.stores.schedulesStore.runScheduleNow(auth, scheduleId);
  }

  async runDueSchedules(nowMs = Date.now()): Promise<{ executed: number }> {
    return this.stores.schedulesStore.runDueSchedules(nowMs);
  }

  /* ----------------------------- Outside APIs (`flamingo:apis`) ----------------------------- */

  async connectionRequests(auth: AuthContext, maintained: string[]): Promise<Consumer[]> {
    return this.stores.apisRuntime.connectionRequests(auth, maintained);
  }

  /** Internal grant review sees only a credential-free declaration. */
  async connectionRequest(alias: string, orgId: string): Promise<Consumer> {
    return this.stores.apisRuntime.connectionRequest(alias, orgId);
  }

  async viewerConnection(auth: AuthContext, alias: string): Promise<Consumer | null> {
    return this.stores.apisRuntime.viewerConnection(auth, alias);
  }

  /** Inspect one installed API that this caller is authorized to invoke. */
  async inspectPageApi(
    auth: AuthContext,
    apiId: string,
  ): Promise<{
    id: string;
    api: PageApi;
    status: Omit<PageApiStatus, "connectUrl">;
    consumer: Consumer | null;
  }> {
    return this.stores.apisRuntime.inspectPageApi(auth, apiId);
  }

  /** APIs this caller may invoke, with OAuth connection status. */
  async listPageApis(auth: AuthContext): Promise<Array<Omit<PageApiStatus, "connectUrl">>> {
    return this.stores.apisRuntime.listPageApis(auth);
  }

  /** Authorize a request to an installed API and say how to send it (credentials included). */
  async planApiCall(
    auth: AuthContext,
    input: { host: string; path: string; method: string; api?: string; forceRefresh?: boolean },
  ): Promise<SharedApiCallPlan> {
    return this.stores.apisRuntime.planApiCall(auth, input);
  }

  /** Start connecting an OAuth API: where to send the viewer, and whose connection it becomes. */
  async apiOAuthStart(auth: AuthContext, apiId: string): Promise<ApiOAuthStart> {
    return this.stores.apisRuntime.apiOAuthStart(auth, apiId);
  }

  /** The OAuth client (with its secret) for exchanging a code for `principal`'s connection. */
  async apiOAuthClient(auth: AuthContext, apiId: string, principal: string): Promise<ApiOAuthClient> {
    return this.stores.apisRuntime.apiOAuthClient(auth, apiId, principal);
  }

  /**
   * Store a connection after the OAuth callback. `binding` is the API's binding the sign-in was
   * authorized for: tokens are encrypted first, then (synchronously, so no edit can interleave)
   * checked against the current installation and written.
   */
  async storeApiConnection(
    auth: AuthContext,
    apiId: string,
    principal: string,
    tokens: ApiTokens,
    binding: string,
  ): Promise<void> {
    return this.stores.apisRuntime.storeApiConnection(auth, apiId, principal, tokens, binding);
  }

  async disconnectApi(auth: AuthContext, apiId: string): Promise<{ disconnected: true; apiId: string }> {
    return this.stores.apisRuntime.disconnectApi(auth, apiId);
  }

  /* ----------------------------- Human-entered secrets ----------------------------- */

  /**
   * Ask a person to type a `$secret` value into a document field through a one-time page, so the
   * value never passes through an agent. Owners only; the document must exist.
   */
  async createSecretRequest(
    auth: AuthContext,
    input: { path: string; field: string; label?: string },
  ): Promise<SecretRequestInfo> {
    return this.stores.apisRuntime.createSecretRequest(auth, input);
  }

  async getSecretRequest(auth: AuthContext, id: string): Promise<SecretRequestInfo> {
    return this.stores.apisRuntime.getSecretRequest(auth, id);
  }

  async fulfillSecretRequest(auth: AuthContext, id: string, value: string): Promise<SecretRequestInfo> {
    return this.stores.apisRuntime.fulfillSecretRequest(auth, id, value);
  }

  /* ----------------------------- `flamingo:pages` Static Site Resolution ----------------------------- */

  /** The site summary for the organization. */
  async getSiteSummary(): Promise<DatabaseSiteSummary> {
    return this.stores.sitesStore.getSiteSummary();
  }

  /** The route the site opens at (for the Worker rendering its preview; never stored outside this database). */
  async siteEntryRoute(): Promise<string | null> {
    return this.stores.sitesStore.siteEntryRoute();
  }

  /** Wait for any in-flight background comment activity fanout scheduled via `ctx.waitUntil`. */
  async flushPendingWork(): Promise<void> {
    return this.stores.writes.flushPendingWork();
  }

  async resolveSitePage(
    auth: AuthContext,
    rawRoute: string,
  ): Promise<ResolvedSitePage | null> {
    return this.stores.sitesStore.resolveSitePage(auth, rawRoute);
  }

  /**
   * List prior-link redirect aliases (`_page_slug_aliases`) grouped by page ID, filtered to pages
   * the caller is allowed to `get` under Security Rules (never leaks aliases of private pages).
   */
  async listPageSlugAliases(auth: AuthContext, pageId?: string): Promise<Record<string, string[]>> {
    return this.stores.sitesStore.listPageSlugAliases(auth, pageId);
  }

  /* ----------------------------- Hosted Git Repository ----------------------------- */

  async gitInfoRefs(auth: AuthContext, service: GitService, gitProtocol?: string | null): Promise<GitHttpReply> {
    return this.stores.gitStore.gitInfoRefs(auth, service, gitProtocol);
  }

  async gitUploadPack(
    auth: AuthContext,
    requestBody: Uint8Array,
    gitProtocol?: string | null,
  ): Promise<GitHttpReply> {
    return this.stores.gitStore.gitUploadPack(auth, requestBody, gitProtocol);
  }

  async gitReceivePack(auth: AuthContext, requestBody: Uint8Array): Promise<GitHttpReply> {
    return this.stores.gitStore.gitReceivePack(auth, requestBody);
  }

  async getGitStatus(auth: AuthContext): Promise<GitRepoStatus> {
    return this.stores.gitStore.getGitStatus(auth);
  }

  async recordGitDeploy(
    auth: AuthContext,
    input: { commit: string; ref?: string; force?: boolean },
  ): Promise<GitDeployInfo> {
    return this.stores.gitStore.recordGitDeploy(auth, input);
  }

  /* ----------------------------- PITR Checkpoints & Rollback ----------------------------- */

  async createCheckpoint(auth: AuthContext, label?: string): Promise<CheckpointRecord> {
    return this.stores.checkpoints.createCheckpoint(auth, label);
  }

  async rollbackToCheckpoint(auth: AuthContext, checkpointId: string): Promise<RollbackResult> {
    const result = await this.stores.checkpoints.rollbackToCheckpoint(auth, checkpointId);
    if (!result.restart) {
      await this.stores.rolesStore.syncRoleCatalog({ forceInherited: true }).catch(() => {});
    }
    return result;
  }

  async recordRestoredRollback(auth: AuthContext, rollback: Omit<RollbackResult, "restart">): Promise<void> {
    await this.stores.checkpoints.recordRestoredRollback(auth, rollback);
    await this.stores.rolesStore.syncRoleCatalog({ forceInherited: true }).catch(() => {});
  }

  /* ----------------------------- Display Name, Summary & Per-DB Audit Log ----------------------------- */

  async setName(name: string, actor?: AuditActor | null): Promise<void> {
    return this.stores.lifecycle.setName(name, actor);
  }

  async recordExternalAudit(entry: AuditEntryInput): Promise<void> {
    await this.stores.observability.recordExternalAudit(entry);
    if (this.stores.lifecycle.getMetaSync()) {
      this.stores.liveQuery.broadcastInvalidation(["audit", "meta"]);
    }
  }

  async summarize(auth: AuthContext, catalog: DatabaseSummarizeCatalog): Promise<DatabaseSummary> {
    return this.stores.lifecycle.summarize(auth, catalog);
  }

  async queryAuditLog(
    auth: AuthContext,
    input?: AuditLogQueryInput,
  ): Promise<AuditLogQueryResponse> {
    return this.stores.observability.queryAuditLog(auth, input);
  }

  /* ----------------------------- LiveQuery & Long-Poll Watch ----------------------------- */

  async watchRecords(auth: AuthContext, req: RecordsWatchRequest): Promise<RecordsWatchResponse> {
    return this.stores.queryRunner.watchRecords(auth, req);
  }

  override fetch(request: Request): Promise<Response> {
    return this.stores.liveQuery.handleFetch(request);
  }

  override webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    return this.stores.liveQuery.handleMessage(ws, message);
  }

  override async webSocketClose(ws: WebSocket): Promise<void> {
    await this.stores.liveQuery.cleanupSocket(ws);
  }

  override async webSocketError(ws: WebSocket): Promise<void> {
    await this.stores.liveQuery.cleanupSocket(ws);
  }

  /* ----------------------------- Entry points & Scheduled Tasks ----------------------------- */

  /**
   * Before every entry (see `defineEntryPoints` below): restart the object if a restore is armed
   * for its next session, then load any existing data keys into memory (`null`, at no cost, when
   * none need loading).
   */
  static prepareEntry(db: DatabaseDO): Promise<void> | null {
    if (db.stores.checkpoints.isRestoreArmed()) db.ctx.abort("Restarting to restore a checkpoint.");
    if (!db.stores.lifecycle.getMetaValue("org_id")) return null;
    return db.stores.keyring.prepareAll();
  }

  /** A LiveQuery frame that arrived while the data keys could not be made usable. */
  static refuseFrame(db: DatabaseDO, args: readonly unknown[], err: unknown): void {
    db.stores.liveQuery.refuseFrame(args[0] as WebSocket, args[1] as string | ArrayBuffer, err);
  }

  /** A socket closed while the data keys could not be made usable: forget it without reading its caller. */
  static forgetSocket(db: DatabaseDO, args: readonly unknown[]): void {
    db.stores.liveQuery.cleanupSocket(args[0] as WebSocket, false);
  }

  /** The alarm could not make the data keys usable: run the due tasks that need no key. */
  static async alarmWithoutKeys(db: DatabaseDO, err: unknown): Promise<void> {
    await db.stores.tasks.runDue({ blocks: (kind) => db.stores.taskNeedsKeys(kind), error: err });
  }

  override async alarm(): Promise<void> {
    // A deleted database has nothing to continue. `purgeAllData` clears its tasks; one deleted
    // before it did still holds them, and each would fail and be retried forever.
    if (!this.stores.lifecycle.getMetaValue("org_id")) return this.stores.tasks.clear();
    await this.stores.tasks.runDue();
  }

  async runAssetGc(now = Date.now()): Promise<{ deletedAssets: number }> {
    return this.stores.assetsStore.runAssetGc(now);
  }
}

defineEntryPoints(DatabaseDO, {
  onError: (db, method, args, err) => DatabaseDO.logFailedCall(db, method, args, err),
  prepare: (db) => DatabaseDO.prepareEntry(db),
  unprepared: KEYLESS_ENTRIES,
  onPrepareFailed: {
    fetch: (_db, _args, err) => jsonError(err),
    webSocketMessage: (db, args, err) => DatabaseDO.refuseFrame(db, args, err),
    webSocketClose: (db, args) => DatabaseDO.forgetSocket(db, args),
    webSocketError: (db, args) => DatabaseDO.forgetSocket(db, args),
    alarm: (db, _args, err) => DatabaseDO.alarmWithoutKeys(db, err),
  },
});
