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
  ApiWebhook,
  BindingScheduleRun,
  BindingScheduleUpdateInput,
  CheckpointRecord,
  CreateSessionInput,
  SiteAgentInfo,
  SiteBuildCreated,
  SiteBuildInfo,
  SiteBuildList,
  SiteBuildOfCommit,
  SiteSummary,
  EditRecordAssetInput,
  EditRecordAssetResult,
  IdentityValue,
  InheritedRoleGrant,
  LogsQueryInput,
  LogsQueryResponse,
  LogsWatchInput,
  LogsWatchResponse,
  SiteApi,
  SiteApiStatus,
  SiteLogInput,
  QueryRequest,
  QueryResponse,
  ReadRecordAssetInput,
  ReadRecordAssetResult,
  RecordEnvelope,
  RecordsWatchRequest,
  RecordsWatchResponse,
  RulesTestInput,
  RulesTestResult,
  SecurityAuditReport,
  StoredObjectRef,
  TransactionCommit,
  ViewAction,
  InstalledBinding,
  TriggerStatus,
} from "@flamingo/protocol";
import type {
  CodeEnvGrant,
  CodeRunRecord,
  SealedIdentityPayload,
  StoredBinding,
} from "@flamingo/core";
import type { GitService } from "@flamingo/core/git";
import type { WorkerBindings } from "../env.ts";
import { jsonError } from "../http.ts";
import type { UploadTarget } from "./asset-uploads.ts";
import type { AuditEntryInput } from "./audit-log.ts";
import type { Consumer } from "./connections.ts";
import type { SecretRequestInfo } from "./database-apis-runtime.ts";
import type { SiteBindingRecord } from "./database-bindings.ts";
import type { RollbackResult } from "./database-checkpoints.ts";
import type { GitHttpReply, GitImportOutcome, GitRepoStatus } from "./database-git.ts";
import type { GitCommitChanges, GitLogPage, GitPathContent, GitTreeListing } from "./git-browse.ts";
import type {
  DatabaseInspectorOverview,
  DatabaseSummarizeCatalog,
  InitializeDatabaseInput,
  InspectOverviewOptions,
} from "./database-lifecycle.ts";
import type { DatabaseKeyring } from "./database-keyring.ts";
import type { DatabaseObjects, NewObject, SitePreviewSource, StoredSitePreview } from "./database-objects.ts";
import { initializeDatabaseSchemaSync } from "./database-schema.ts";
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
import type { SiteBuildRequest } from "./site-builds.ts";
import { importSite, type SiteImportInput } from "./site-import.ts";
import type { SiteManifest, SiteVersion } from "../site-files/manifest.ts";
import type { DatabaseSiteSummary, ResolvedSitePage } from "./site-serving.ts";

export type {
  DatabaseInspectorOverview,
  DatabaseSiteSummary,
  InspectOverviewOptions,
  ResolvedSitePage,
  RollbackResult,
  SecretRequestInfo,
};

const KEYLESS_ENTRIES = [
  "initialize",
  "purgeAllData",
];

/**
 * 1 Database = 1 SQLite-backed Cloudflare Durable Object (`db:<orgId>:<databaseId>`).
 * Hosts schemaless nested documents, opt-in equality indexing, Security Rules, opt-in FTS5 full-text &
 * Float32 vector indexing, database-scoped roles, first-class AgentSessions (0..N humans),
 * R2 Assets, Git-deployed static site hosting, hibernating LiveQuery WebSockets,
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
        scheduleRoleSync: (runAt) => this.stores.scheduleTaskSync("role_sync", runAt),
      });
      this.ftsAvailable = schema.ftsAvailable;
      // Scheduled work survives a restart (or a restore to a point in time): make sure it runs.
      await this.stores.tasks.resume();
    });
  }

  /* ----------------------------- Lifecycle ----------------------------- */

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
    this.stores.triggersStore.purgeSync();
    return this.stores.lifecycle.purgeAllData();
  }

  /* ----------------------------- Database Add-ons & Active Agents ----------------------------- */

  async touchAgent(auth: AuthContext): Promise<{ recorded: boolean }> {
    return this.stores.sessions.touchAgent(auth);
  }

  async listActors(auth: AuthContext): Promise<SiteAgentInfo[]> {
    return this.stores.sessions.listActors(auth);
  }

  async getSiteContext(auth: AuthContext): Promise<{
    agents: SiteAgentInfo[];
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
  async recordPageLogs(auth: AuthContext, input: SiteLogInput[]): Promise<{ accepted: number; dropped: number }> {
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

  async exportGitSiteSnapshots(): Promise<Array<{ ref: string; files: Array<{ path: string; body: Uint8Array }> }>> {
    return this.stores.gitStore.exportSiteSnapshots();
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

  /* ----------------------------- Rules & Security Audit ----------------------------- */

  async rulesGet(auth: AuthContext): Promise<ActiveRulesBundle> {
    return this.stores.rulesStore.rulesGet(auth);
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
    assetId: string,
    purpose: "read" | "upload",
  ): Promise<{ ref: StoredObjectRef; contentType: string; sizeBytes: number; cacheControl: string }> {
    return this.stores.assetsStore.assetObject(assetId, purpose);
  }

  async assetUploadStored(assetId: string, objectKey: string, sha256: string): Promise<void> {
    return this.stores.assetsStore.assetUploadStored(assetId, objectKey, sha256);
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

  async sitePreviewObject(source: SitePreviewSource): Promise<NewObject> {
    return this.stores.assetsStore.sitePreviewObject(source);
  }

  async storedSitePreviewObject(stored: StoredSitePreview): Promise<StoredObjectRef | null> {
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

  /** Commit a stored binding's `this.env.DB.transaction()`. */
  async commitTransaction(auth: AuthContext, transaction: TransactionCommit): Promise<void> {
    await this.stores.writes.commitTransaction(auth, transaction);
  }

  /* ----------------------------- Code & bindings (`flamingo:bindings`) ----------------------------- */

  async listBindings(auth: AuthContext): Promise<SiteBindingRecord[]> {
    return this.stores.bindingsStore.listBindings(auth);
  }

  async getBinding(auth: AuthContext, name: string): Promise<InstalledBinding & { path: string }> {
    return this.stores.bindingsStore.getBinding(auth, name);
  }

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

  /** The triggers its Git repository declares, and how they are doing. */
  async listTriggers(auth: AuthContext): Promise<TriggerStatus[]> {
    return this.stores.triggersStore.list(auth);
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
    api: SiteApi;
    status: Omit<SiteApiStatus, "connectUrl">;
    consumer: Consumer | null;
  }> {
    return this.stores.apisRuntime.inspectPageApi(auth, apiId);
  }

  /** Installed API declarations visible to this caller (masked secret hints). */
  async listInstalledApis(
    auth: AuthContext,
  ): Promise<Array<{ id: string; path: string; data: Record<string, unknown>; updatedAt: string }>> {
    return this.stores.apisRuntime.listInstalledApis(auth);
  }

  /** APIs this caller may invoke, with OAuth connection status. */
  async listPageApis(auth: AuthContext): Promise<Array<Omit<SiteApiStatus, "connectUrl">>> {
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

  /** An outside API's webhook and its secret, for the Worker to check what is posted to it. */
  async getApiWebhook(apiId: string): Promise<{ webhook: ApiWebhook; secret: string | null } | null> {
    return this.stores.apisRuntime.webhook(apiId);
  }

  async setApiSecret(
    auth: AuthContext,
    apiId: string,
    field: string,
    value: string,
  ): Promise<{ path: string; field: string; hint: string }> {
    return this.stores.apisRuntime.setApiSecret(auth, apiId, field, value);
  }

  /* ----------------------------- What the Site Serves ----------------------------- */

  /** The site summary for the organization. */
  async getSiteSummary(): Promise<DatabaseSiteSummary> {
    return this.stores.siteStore.getSummary();
  }

  /** The route the site opens at (for the Worker rendering its preview; never stored outside this database). */
  async siteEntryRoute(): Promise<string | null> {
    return this.stores.siteStore.entryRoute();
  }

  /** Wait for any in-flight background comment activity fanout scheduled via `ctx.waitUntil`. */
  async flushPendingWork(): Promise<void> {
    return this.stores.writes.flushPendingWork();
  }

  async resolveSitePage(
    auth: AuthContext,
    rawRoute: string,
  ): Promise<ResolvedSitePage | null> {
    return this.stores.siteStore.resolvePage(auth, rawRoute);
  }

  /** The version of the site visitors get now. */
  async liveSiteVersion(): Promise<SiteVersion | null> {
    return this.stores.siteStore.liveVersion();
  }

  /** What the Worker serves a version of the site from, for when KV does not have it. */
  async siteManifest(version: SiteVersion): Promise<SiteManifest | null> {
    return this.stores.siteStore.manifest(version);
  }

  /* ----------------------------- Site Builds ----------------------------- */

  async createSiteBuild(auth: AuthContext, request: SiteBuildRequest): Promise<SiteBuildCreated> {
    return this.stores.siteBuilds.create(auth, request);
  }

  /** The build that a push of `commit` would put live, if it has nothing uncommitted in it. */
  async siteBuildOfCommit(auth: AuthContext, commit: string): Promise<SiteBuildOfCommit> {
    return this.stores.siteBuilds.ofCommit(auth, commit);
  }

  /** `body` as `encodeSiteBuildFiles` makes it. */
  async uploadSiteBuildFiles(auth: AuthContext, buildId: string, body: Uint8Array): Promise<{ stored: number }> {
    return this.stores.siteBuilds.upload(auth, buildId, body);
  }

  /** Make an uploaded build live, unless that would undo someone's deploy. */
  async publishSiteBuild(auth: AuthContext, buildId: string): Promise<SiteBuildInfo> {
    return this.stores.siteBuilds.publish(auth, buildId);
  }

  /** Go back, or forward, to a build that has been live. */
  async publishKeptSiteBuild(auth: AuthContext, buildId: string): Promise<SiteBuildInfo> {
    return this.stores.siteBuilds.publishKept(auth, buildId);
  }

  async listSiteBuilds(auth: AuthContext): Promise<SiteBuildList> {
    return this.stores.siteBuilds.list(auth);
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

  async gitReceivePack(
    auth: AuthContext,
    requestBody: Uint8Array,
    options?: { buildFollows?: boolean },
  ): Promise<GitHttpReply> {
    return this.stores.gitStore.gitReceivePack(auth, requestBody, options);
  }

  async getGitStatus(auth: AuthContext): Promise<GitRepoStatus> {
    return this.stores.gitStore.getGitStatus(auth);
  }

  async readGitPath(auth: AuthContext, input: { revision?: string; path: string }): Promise<GitPathContent> {
    return this.stores.gitStore.readGitPath(auth, input);
  }

  async readGitTree(auth: AuthContext, input: { revision?: string }): Promise<GitTreeListing> {
    return this.stores.gitStore.readGitTree(auth, input);
  }

  async readGitLog(auth: AuthContext, input: { revision?: string; cursor?: string; limit?: number }): Promise<GitLogPage> {
    return this.stores.gitStore.readGitLog(auth, input);
  }

  async readGitChanges(auth: AuthContext, revision: string): Promise<GitCommitChanges> {
    return this.stores.gitStore.readGitChanges(auth, revision);
  }

  async commitSiteFiles(input: {
    ref?: string;
    files: ReadonlyMap<string, Uint8Array | string> | Readonly<Record<string, Uint8Array | string>>;
    message?: string;
    syncOrg?: boolean;
    actor?: AuditActor;
    isOrgAdmin?: boolean;
  }): Promise<{ commitOid: string; treeOid: string }> {
    return this.stores.gitStore.commitSiteFiles(input);
  }

  /** Bring the site to a commit of a project Flamingo ships (see `site-import.ts`), for `OrgDO`. */
  async importSite(input: SiteImportInput): Promise<GitImportOutcome> {
    return importSite(
      {
        gitStore: this.stores.gitStore,
        writes: this.stores.writes,
        records: this.records,
        getOrgId: () => this.stores.lifecycle.getMetaOrThrow().orgId,
      },
      input,
    );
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

  async summarize(auth: AuthContext, catalog: DatabaseSummarizeCatalog): Promise<SiteSummary> {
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
   * for its next session.
   */
  static prepareEntry(db: DatabaseDO): Promise<void> | null {
    if (db.stores.checkpoints.isRestoreArmed()) db.ctx.abort("Restarting to restore a checkpoint.");
    return null;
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
