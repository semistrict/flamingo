import { RpcTarget } from "capnweb";
import { rollbackDatabase } from "./rollback.ts";
import {
  doNames,
  extensionCollectionFor,
  extensionIdFromPath,
  FlamingoError,
  hasScope,
  parseInput,
  QueryRequestSchema,
  isExtensionPath,
  type ActiveRulesBundle,
  type AgentSessionRecord,
  type AssetIntentRequest,
  type AssetIntentResponse,
  type AuditLogQueryInput,
  type AuditLogQueryResponse,
  type AuthContext,
  type BatchOperation,
  type CheckpointRecord,
  type CreateSessionInput,
  type DatabaseAdminRpcApi,
  type DatabaseFolder,
  type DatabaseAgentInfo,
  type DatabaseMeta,
  type DatabaseRpcApi,
  type DatabaseRulesBundle,
  type DatabaseSummary,
  type CloneDatabaseInput,
  type ClonedDatabase,
  type CreateDatabaseInput,
  type DatabaseTemplateInfo,
  type DatabaseTemplateInput,
  type EnvInfo,
  type EditRecordAssetInput,
  type EditRecordAssetResult,
  type ExtensionDatabaseRpcApi,
  type ExtensionPermission,
  type FlamingoRpcRootApi,
  isReservedPath,
  type SiteDatabaseRpcApi,
  type IdentityValue,
  type QueryRequest,
  type QueryRequestInput,
  type QueryResponse,
  type ReadRecordAssetInput,
  type ReadRecordAssetResult,
  type RecordEnvelope,
  type RulesTestInput,
  type SecurityAuditReport,
  type OrgOverview,
  type OrgRpcApi,
  type LogsQueryInput,
  type LogsQueryResponse,
  type LogsWatchInput,
  type LogsWatchResponse,
  type PageLogInput,
  type UsageReport,
} from "@flamingo/protocol";
import {
  assertDatabaseOwner,
  authorizedCatalog,
  createDatabase,
  listVisibleTemplates,
  setDatabaseTemplate,
  summarizeDatabase,
} from "./templates.ts";
import { cloneDatabase } from "./copies.ts";
import type { Env } from "./env.ts";
import { absolutizeAssetUrls } from "./asset-urls.ts";
import { auditActorFromAuth, currentMembership, databaseRoles, requireScope, orgMemberOnly, resolveAuthContext, resolveAuthFromBouncerSession } from "./auth.ts";
import type { FlamingoSession } from "./bouncer.ts";
import { currentSiteAuth, resolveSitePreviewCookie, siteViewerAuth } from "./sites/viewer.ts";
import { rpcGuard } from "./rpc-errors.ts";
import { listEffectiveExtensions } from "./extensions.ts";
import { ConnectionEnv } from "./code/connection.ts";
import { databaseCodeRunner } from "./code/service.ts";


export class DatabaseAdminCapability extends RpcTarget implements DatabaseAdminRpcApi {
  constructor(
    private readonly env: Env,
    private readonly auth: AuthContext,
    private readonly databaseId: string,
  ) {
    super();
  }

  #run<T>(scope: string, run: (auth: AuthContext) => Promise<T>): Promise<T> {
    return rpcGuard(async () => {
      requireScope(this.auth, scope);
      const auth = orgMemberOnly(await currentMembership(this.env, this.auth));
      await assertDatabaseOwner(this.env, auth, this.databaseId);
      return run(auth);
    });
  }

  #stub() {
    return this.env.DATABASE_DO.getByName(doNames.database(this.auth.orgId, this.databaseId));
  }

  rulesGet(): Promise<ActiveRulesBundle> {
    return this.#run("rules:read", (auth) => this.#stub().rulesGet(auth));
  }

  rulesPlan(bundle: DatabaseRulesBundle) {
    return this.#run("rules:read", (auth) => this.#stub().rulesPlan(auth, bundle));
  }

  rulesApply(bundle: DatabaseRulesBundle, opts?: { idempotencyKey?: string }) {
    return this.#run("rules:write", (auth) => this.#stub().rulesApply(auth, bundle, opts));
  }

  rulesTest(input: RulesTestInput) {
    return this.#run("rules:read", (auth) => this.#stub().rulesTest(auth, input));
  }

  securityAudit(): Promise<SecurityAuditReport> {
    return this.#run("rules:read", (auth) => this.#stub().securityAudit(auth));
  }

  templateGet(): Promise<DatabaseTemplateInfo | null> {
    return this.#run("org:read", (auth) =>
      this.env.ORG_DO.getByName(doNames.org(auth.orgId)).getDatabaseTemplate(this.databaseId),
    );
  }

  templateSet(template: DatabaseTemplateInput | null): Promise<DatabaseTemplateInfo | null> {
    return this.#run("db:manage", (auth) => {
      return setDatabaseTemplate(
        this.env,
        auth.orgId,
        this.databaseId,
        template,
        undefined,
        auditActorFromAuth(auth, "rpc"),
      );
    });
  }

  setRole(principalId: string, roles: string[]) {
    return this.#run("rules:write", (auth) => this.#stub().setPrincipalRoles(auth, principalId, roles));
  }

  listRoles() {
    return this.#run("rules:read", (auth) => this.#stub().listPrincipalRoles(auth));
  }

  checkpoint(label?: string): Promise<CheckpointRecord> {
    return this.#run("db:manage", (auth) => this.#stub().createCheckpoint(auth, label));
  }

  rollback(checkpointId: string) {
    return this.#run("db:manage", (auth) => rollbackDatabase(this.env, auth, this.databaseId, checkpointId));
  }

  listExtensions() {
    return this.#run("org:read", (auth) => this.#stub().listExtensions(auth));
  }

  removeExtension(extensionId: string) {
    return this.#run("db:manage", (auth) => this.#stub().removeExtension(auth, extensionId));
  }

  auditLog(input?: AuditLogQueryInput): Promise<AuditLogQueryResponse> {
    return this.#run("org:read", (auth) => this.#stub().queryAuditLog(auth, input));
  }

  logs(input?: LogsQueryInput): Promise<LogsQueryResponse> {
    return this.#run("data:read", (auth) => this.#stub().queryLogs(auth, input ?? {}));
  }

  watchLogs(input?: LogsWatchInput): Promise<LogsWatchResponse> {
    return this.#run("data:read", (auth) => this.#stub().watchLogs(auth, input ?? {}));
  }
}

export class DatabaseCapability extends RpcTarget implements DatabaseRpcApi {
  readonly #worker: Env;
  readonly #current: CurrentAuth;
  #code?: ConnectionEnv;
  #codeAuthority?: string;

  constructor(
    worker: Env,
    private readonly auth: AuthContext,
    private readonly databaseId: string,
    private readonly origin?: string,
    current: CurrentAuth = pageViewer(worker, auth, databaseId),
  ) {
    super();
    this.#worker = worker;
    this.#current = current;
  }

  #run<T>(scope: string, run: (auth: AuthContext) => Promise<T>): Promise<T> {
    return rpcGuard(async () => {
      requireScope(this.auth, scope);
      const auth = await this.#current();
      requireScope(auth, scope);
      return run(auth);
    });
  }

  #stub() {
    return this.#worker.DATABASE_DO.getByName(doNames.database(this.auth.orgId, this.databaseId));
  }

  // A binding instance captures its caller. Drop it when the caller's authority changes.
  async #connection(auth: AuthContext) {
    const roles = auth.roleSimulation ? auth.dbRoles : await databaseRoles(this.#worker, auth, this.databaseId);
    const authority = JSON.stringify([auth.member, roles, auth.teams, auth.isGuest, auth.session, auth.scopes]);
    if (!this.#code || this.#codeAuthority !== authority) {
      this.#code?.close();
      this.#codeAuthority = authority;
      this.#code = new ConnectionEnv(() =>
        databaseCodeRunner(this.#worker, this.origin, { orgId: auth.orgId, databaseId: this.databaseId }).connect(auth),
      );
    }
    return this.#code;
  }

  get(path: string): Promise<RecordEnvelope | null> {
    return this.#run("data:read", async (auth) => absolutizeAssetUrls(await this.#stub().getRecord(auth, path), this.origin));
  }

  create(
    collection: string,
    data: Record<string, unknown>,
    opts?: { id?: string; idempotencyKey?: string; ignoreHtmlErrors?: boolean; clientMutationId?: string },
  ): Promise<RecordEnvelope> {
    // Only public options cross the RPC boundary (internal ones carry callbacks).
    return this.#run("data:write", async (auth) =>
      absolutizeAssetUrls(
        await this.#stub().createRecord(auth, collection, data, {
          id: opts?.id,
          idempotencyKey: opts?.idempotencyKey,
          ignoreHtmlErrors: opts?.ignoreHtmlErrors,
          clientMutationId: opts?.clientMutationId,
        }),
        this.origin,
      ),
    );
  }

  update(
    path: string,
    patch: Record<string, unknown>,
    opts?: { ifVersion?: number; idempotencyKey?: string; ignoreHtmlErrors?: boolean; clientMutationId?: string },
  ): Promise<RecordEnvelope> {
    return this.#run("data:write", async (auth) =>
      absolutizeAssetUrls(
        await this.#stub().updateRecord(auth, path, patch, {
          ifVersion: opts?.ifVersion,
          idempotencyKey: opts?.idempotencyKey,
          ignoreHtmlErrors: opts?.ignoreHtmlErrors,
          clientMutationId: opts?.clientMutationId,
        }),
        this.origin,
      ),
    );
  }

  delete(
    path: string,
    opts?: { ifVersion?: number; idempotencyKey?: string; clientMutationId?: string },
  ): Promise<{ deleted: true; path: string; commitSeq?: number }> {
    return this.#run("data:write", (auth) =>
      this.#stub().deleteRecord(auth, path, {
        ifVersion: opts?.ifVersion,
        idempotencyKey: opts?.idempotencyKey,
        clientMutationId: opts?.clientMutationId,
      }),
    );
  }

  query(req: QueryRequestInput): Promise<QueryResponse> {
    return this.#run("data:read", async (auth) =>
      absolutizeAssetUrls(await this.#stub().queryRecords(auth, parseInput(QueryRequestSchema, req, "query()")), this.origin),
    );
  }

  batch(
    operations: BatchOperation[],
    opts?: { idempotencyKey?: string; ignoreHtmlErrors?: boolean; clientMutationId?: string },
  ): Promise<{ results: unknown[]; commitSeq?: number }> {
    return this.#run("data:write", async (auth) =>
      absolutizeAssetUrls(
        await this.#stub().batch(auth, operations, {
          idempotencyKey: opts?.idempotencyKey,
          ignoreHtmlErrors: opts?.ignoreHtmlErrors,
          clientMutationId: opts?.clientMutationId,
        }),
        this.origin,
      ),
    );
  }

  createAssetIntent(req: AssetIntentRequest): Promise<AssetIntentResponse> {
    return this.#run("assets:write", async (auth) =>
      absolutizeAssetUrls(await this.#stub().createAssetIntent(auth, req), this.origin),
    );
  }

  readAssetText(input: ReadRecordAssetInput): Promise<ReadRecordAssetResult> {
    return this.#run("data:read", (auth) => this.#stub().readRecordAssetText(auth, input));
  }

  editAsset(input: EditRecordAssetInput): Promise<EditRecordAssetResult> {
    return this.#run("assets:write", (auth) => {
      requireScope(auth, "data:write");
      return this.#stub().editRecordAsset(auth, input);
    });
  }

  createSession(input: CreateSessionInput): Promise<AgentSessionRecord> {
    return this.#run("sessions:write", (auth) => this.#stub().createSession(auth, input));
  }

  getSession(sessionId: string): Promise<AgentSessionRecord> {
    return this.#run("sessions:write", (auth) => this.#stub().getSession(auth, sessionId));
  }

  addSessionParticipant(sessionId: string, participantId: string): Promise<AgentSessionRecord> {
    return this.#run("sessions:write", (auth) => this.#stub().addSessionParticipant(auth, sessionId, participantId));
  }

  removeSessionParticipant(sessionId: string, participantId: string): Promise<AgentSessionRecord> {
    return this.#run("sessions:write", (auth) =>
      this.#stub().removeSessionParticipant(auth, sessionId, participantId),
    );
  }

  closeSession(sessionId: string): Promise<AgentSessionRecord> {
    return this.#run("sessions:write", (auth) => this.#stub().closeSession(auth, sessionId));
  }

  verifyIdentity(
    identity: IdentityValue,
    expected?: { path?: string; field?: string },
  ): ReturnType<DatabaseRpcApi["verifyIdentity"]> {
    return this.#run("data:read", async (auth) => {
      const res = await this.#stub().verifyIdentity(auth, identity, expected);
      return {
        valid: res.valid,
        ...(res.reason !== undefined ? { reason: res.reason } : {}),
        ...(res.payload !== undefined ? { payload: res.payload } : {}),
      };
    });
  }

  async admin(): Promise<DatabaseAdminRpcApi> {
    return rpcGuard(async () => {
      if (!["rules:read", "rules:write", "db:manage", "org:read"].some((scope) => hasScope(this.auth, scope))) {
        throw new FlamingoError("FORBIDDEN_SCOPE", "This credential lacks database administration scopes.");
      }
      const auth = orgMemberOnly(await this.#current());
      await assertDatabaseOwner(this.#worker, auth, this.databaseId);
      return new DatabaseAdminCapability(this.#worker, auth, this.databaseId);
    });
  }

  env(): Promise<EnvInfo> {
    return this.#run("data:read", async (auth) => (await this.#connection(auth)).info());
  }

  binding(name: string): Promise<unknown> {
    return this.#run("data:read", async (auth) => (await this.#connection(auth)).binding(name));
  }

  /** Released (the connection ended, or its holder let go): stop its bindings. */
  [Symbol.dispose](): void {
    this.#code?.close();
  }
}

/**
 * Who holds a capability now, asked on every call: it throws once they no longer may use it.
 */
export type CurrentAuth = () => AuthContext | Promise<AuthContext>;

/**
 * A hosted page's view of its database, acting as the page's viewer, and `code_execute` code's
 * `env.DB`, acting as its caller: the same data plane for both. No admin capability, and no
 * writes to the reserved `flamingo:` collections (a page must not rewrite itself or install
 * outside APIs, even when its viewer is the database owner). Security Rules apply as they do to
 * any direct access.
 */
export class SiteDatabaseCapability extends RpcTarget implements SiteDatabaseRpcApi {
  readonly #env: Env;
  readonly #current: CurrentAuth;
  readonly #databaseId: string;
  readonly #db: DatabaseCapability;

  /**
   * As `auth`, rechecked with `current` on every call: by default, a page viewer's sign-in
   * ({@link pageViewer}).
   */
  constructor(env: Env, auth: AuthContext, databaseId: string, origin?: string, current: CurrentAuth = pageViewer(env, auth, databaseId)) {
    super();
    this.#env = env;
    this.#current = current;
    this.#databaseId = databaseId;
    this.#db = new DatabaseCapability(env, auth, databaseId, origin, current);
  }

  get(path: string): Promise<RecordEnvelope | null> {
    return this.#db.get(path);
  }

  create(
    collection: string,
    data: Record<string, unknown>,
    opts?: { id?: string; idempotencyKey?: string; ignoreHtmlErrors?: boolean; clientMutationId?: string },
  ): Promise<RecordEnvelope> {
    return rpcGuard(async () => {
      assertSiteWritable(collection);
      return this.#db.create(collection, data, opts);
    });
  }

  update(
    path: string,
    patch: Record<string, unknown>,
    opts?: { ifVersion?: number; idempotencyKey?: string; ignoreHtmlErrors?: boolean; clientMutationId?: string },
  ): Promise<RecordEnvelope> {
    return rpcGuard(async () => {
      assertSiteWritable(path);
      return this.#db.update(path, patch, opts);
    });
  }

  delete(
    path: string,
    opts?: { ifVersion?: number; idempotencyKey?: string; clientMutationId?: string },
  ): Promise<{ deleted: true; path: string; commitSeq?: number }> {
    return rpcGuard(async () => {
      assertSiteWritable(path);
      return this.#db.delete(path, opts);
    });
  }

  query(req: QueryRequest): Promise<QueryResponse> {
    return this.#db.query(req);
  }

  batch(
    operations: BatchOperation[],
    opts?: { idempotencyKey?: string; ignoreHtmlErrors?: boolean; clientMutationId?: string },
  ): Promise<{ results: unknown[]; commitSeq?: number }> {
    return rpcGuard(async () => {
      for (const op of operations) assertSiteWritable(op.op === "create" ? op.collection : op.path);
      return this.#db.batch(operations, opts);
    });
  }

  createAssetIntent(req: AssetIntentRequest): Promise<AssetIntentResponse> {
    return this.#db.createAssetIntent(req);
  }

  readAssetText(input: ReadRecordAssetInput): Promise<ReadRecordAssetResult> {
    return this.#db.readAssetText(input);
  }

  editAsset(input: EditRecordAssetInput): Promise<EditRecordAssetResult> {
    return rpcGuard(async () => {
      assertSiteWritable(input.path);
      return this.#db.editAsset(input);
    });
  }

  verifyIdentity(
    identity: IdentityValue,
    expected?: { path?: string; field?: string },
  ): ReturnType<DatabaseRpcApi["verifyIdentity"]> {
    return this.#db.verifyIdentity(identity, expected);
  }

  reportLogs(entries: PageLogInput[]): Promise<{ accepted: number; dropped: number }> {
    return rpcGuard(async () => {
      const auth = await this.#current();
      requireScope(auth, "data:read");
      return this.#env.DATABASE_DO.getByName(doNames.database(auth.orgId, this.#databaseId)).recordPageLogs(
        auth,
        entries,
      );
    });
  }

  /**
   * `env.CALLER` (the viewer) and the bindings `allow invoke` admits the viewer to. `env.DB` is
   * this capability: the database as the viewer, Security Rules enforced.
   */
  env(): Promise<EnvInfo> {
    return this.#db.env();
  }

  /** `env.<NAME>`: the binding's instance for this page, as its viewer (trusted server code: it decides what the viewer may do). */
  binding(name: string): Promise<unknown> {
    return this.#db.binding(name);
  }

  /** The page went away (or let go of this capability): stop its bindings. */
  [Symbol.dispose](): void {
    this.#db[Symbol.dispose]();
  }

  /** Not available to pages; answers with a clear error instead of an unknown-method failure. */
  admin(): Promise<never> {
    return rpcGuard(async () => {
      throw new FlamingoError(
        "FORBIDDEN_SCOPE",
        "Pages and code_execute code cannot administer their database (rules, roles, checkpoints); use MCP or the Inspector.",
      );
    });
  }
}

/** Every retained viewer must still have a current membership and grant. */
function pageViewer(env: Env, auth: AuthContext, databaseId: string): CurrentAuth {
  return () => currentSiteAuth(env, auth, databaseId);
}

function assertSiteWritable(path: string): void {
  if (isReservedPath(path)) {
    throw new FlamingoError(
      "FORBIDDEN_SCOPE",
      `Pages and code_execute code cannot write to '${path}': the flamingo: collections are managed by database owners (MCP tools, Inspector).`,
    );
  }
  if (isExtensionPath(path)) {
    throw new FlamingoError(
      "FORBIDDEN_SCOPE",
      `Pages and code_execute code cannot write to '${path}': extension namespaces (ext:*) are isolated from them.`,
    );
  }
}

/**
 * Attenuated database capability minted for a mounted site extension.
 * Enforces collection isolation (`ext:<extensionId>/*` for writes, plus optional read-only app data
 * if `db:read` is granted) and stamps `auth.extensionId` for Security Rules evaluation.
 */
export class ExtensionDatabaseCapability extends RpcTarget implements ExtensionDatabaseRpcApi {
  readonly #db: DatabaseCapability;
  readonly #env: Env;
  readonly #auth: AuthContext;
  readonly #databaseId: string;
  readonly #extensionId: string;
  readonly #permissions: Set<ExtensionPermission>;

  constructor(
    env: Env,
    auth: AuthContext,
    databaseId: string,
    extensionId: string,
    permissions: readonly ExtensionPermission[],
    origin?: string,
  ) {
    super();
    this.#env = env;
    this.#auth = { ...auth, extensionId };
    this.#databaseId = databaseId;
    this.#extensionId = extensionId;
    this.#permissions = new Set(permissions);
    this.#db = new DatabaseCapability(env, this.#auth, databaseId, origin);
  }

  #assertReadable(path: string): void {
    const extId = extensionIdFromPath(path);
    if (extId === this.#extensionId) {
      if (!this.#permissions.has("db:namespace")) {
        throw new FlamingoError(
          "FORBIDDEN_SCOPE",
          `Extension '${this.#extensionId}' was not granted 'db:namespace' permission.`,
        );
      }
      return;
    }
    if (extId !== null || isReservedPath(path)) {
      throw new FlamingoError(
        "FORBIDDEN_SCOPE",
        `Extension '${this.#extensionId}' cannot access '${path}'.`,
      );
    }
    if (!this.#permissions.has("db:read")) {
      throw new FlamingoError(
        "FORBIDDEN_SCOPE",
        `Extension '${this.#extensionId}' can only read its own namespace '${extensionCollectionFor(this.#extensionId)}' (missing 'db:read' permission).`,
      );
    }
  }

  #assertWritable(path: string): void {
    const extId = extensionIdFromPath(path);
    if (extId !== this.#extensionId || !this.#permissions.has("db:namespace")) {
      throw new FlamingoError(
        "FORBIDDEN_SCOPE",
        `Extension '${this.#extensionId}' can only write inside '${extensionCollectionFor(this.#extensionId)}/*'.`,
      );
    }
  }

  get(path: string): Promise<RecordEnvelope | null> {
    return rpcGuard(async () => {
      requireScope(this.#auth, "data:read");
      this.#assertReadable(path);
      return this.#db.get(path);
    });
  }

  create(
    collection: string,
    data: Record<string, unknown>,
    opts?: { id?: string; idempotencyKey?: string; clientMutationId?: string },
  ): Promise<RecordEnvelope> {
    return rpcGuard(async () => {
      requireScope(this.#auth, "data:write");
      this.#assertWritable(collection);
      return this.#db.create(collection, data, opts);
    });
  }

  update(
    path: string,
    patch: Record<string, unknown>,
    opts?: { ifVersion?: number; idempotencyKey?: string; clientMutationId?: string },
  ): Promise<RecordEnvelope> {
    return rpcGuard(async () => {
      requireScope(this.#auth, "data:write");
      this.#assertWritable(path);
      return this.#db.update(path, patch, opts);
    });
  }

  delete(
    path: string,
    opts?: { ifVersion?: number; idempotencyKey?: string; clientMutationId?: string },
  ): Promise<{ deleted: true; path: string; commitSeq?: number }> {
    return rpcGuard(async () => {
      requireScope(this.#auth, "data:write");
      this.#assertWritable(path);
      return this.#db.delete(path, opts);
    });
  }

  query(req: QueryRequest): Promise<QueryResponse> {
    return rpcGuard(async () => {
      requireScope(this.#auth, "data:read");
      if (req.collectionGroup) {
        throw new FlamingoError(
          "FORBIDDEN_SCOPE",
          `Extension '${this.#extensionId}' cannot run unrestricted collectionGroup queries.`,
        );
      }
      this.#assertReadable(req.collection);
      return this.#db.query(req);
    });
  }

  batch(
    operations: BatchOperation[],
    opts?: { idempotencyKey?: string; clientMutationId?: string },
  ): Promise<{ results: unknown[]; commitSeq?: number }> {
    return rpcGuard(async () => {
      requireScope(this.#auth, "data:write");
      for (const op of operations) {
        this.#assertWritable(op.op === "create" ? op.collection : op.path);
      }
      return this.#db.batch(operations, opts);
    });
  }

  verifyIdentity(
    identity: IdentityValue,
    expected?: { path?: string; field?: string },
  ): ReturnType<DatabaseRpcApi["verifyIdentity"]> {
    return rpcGuard(async () => {
      requireScope(this.#auth, "data:read");
      return this.#db.verifyIdentity(identity, expected);
    });
  }

  actors(): Promise<DatabaseAgentInfo[]> {
    return rpcGuard(async () => {
      requireScope(this.#auth, "data:read");
      if (!this.#permissions.has("actors:read")) {
        throw new FlamingoError(
          "FORBIDDEN_SCOPE",
          `Extension '${this.#extensionId}' was not granted 'actors:read' permission.`,
        );
      }
      const auth = await currentSiteAuth(this.#env, this.#auth, this.#databaseId);
      return this.#env.DATABASE_DO.getByName(
        doNames.database(auth.orgId, this.#databaseId),
      ).listActors(auth);
    });
  }
}

export class OrgCapability extends RpcTarget implements OrgRpcApi {
  constructor(
    private readonly env: Env,
    private readonly auth: AuthContext,
    private readonly rawToken: string,
    private readonly origin?: string,
    private readonly cookieSession?: FlamingoSession | null,
  ) {
    super();
  }

  async #caller(scope: string) {
    requireScope(this.auth, scope);
    return currentMembership(this.env, this.auth);
  }

  #manage(databaseIds?: string[]) {
    return authorizedCatalog(this.env, this.auth, "db:manage", databaseIds);
  }

  overview(): Promise<OrgOverview> {
    return rpcGuard(async () => this.env.ORG_DO.getByName(doNames.org(this.auth.orgId))
      .getOverview(await this.#caller("org:read")));
  }

  createDatabase(input: CreateDatabaseInput): Promise<DatabaseMeta> {
    return rpcGuard(async () => createDatabase(this.env, await this.#caller("db:manage"), input, "rpc"));
  }

  cloneDatabase(input: CloneDatabaseInput): Promise<ClonedDatabase> {
    return rpcGuard(async () => cloneDatabase(this.env, orgMemberOnly(await this.#caller("db:manage")), input, "rpc"));
  }

  listTemplates(): Promise<DatabaseTemplateInfo[]> {
    return rpcGuard(async () => listVisibleTemplates(this.env, orgMemberOnly(await this.#caller("org:read")).orgId));
  }

  deleteDatabase(input: {
    databaseId: string;
    confirmDatabaseId: string;
  }): Promise<{ deleted: true; databaseId: string }> {
    return rpcGuard(async () =>
      (await this.#manage([input.databaseId])).deleteDatabase({ ...input, actor: auditActorFromAuth(this.auth, "rpc") }),
    );
  }

  renameDatabase(input: { databaseId: string; name: string }): Promise<DatabaseMeta> {
    return rpcGuard(async () =>
      (await this.#manage([input.databaseId])).renameDatabase({ ...input, actor: auditActorFromAuth(this.auth, "rpc") }),
    );
  }

  databaseSummary(input: { databaseId: string }): Promise<DatabaseSummary> {
    return rpcGuard(async () => summarizeDatabase(this.env, await this.#caller("org:read"), input.databaseId));
  }

  createFolder(input: { name: string }): Promise<DatabaseFolder> {
    return rpcGuard(async () =>
      (await this.#manage()).createFolder({ ...input, actor: auditActorFromAuth(this.auth, "rpc") }),
    );
  }

  renameFolder(input: { folderId: string; name: string }): Promise<DatabaseFolder> {
    return rpcGuard(async () =>
      (await this.#manage()).renameFolder({ ...input, actor: auditActorFromAuth(this.auth, "rpc") }),
    );
  }

  deleteFolder(input: { folderId: string }): Promise<{ deleted: true; folderId: string }> {
    return rpcGuard(async () =>
      (await this.#manage()).deleteFolder({ ...input, actor: auditActorFromAuth(this.auth, "rpc") }),
    );
  }

  moveDatabase(input: { databaseId: string; folderId: string | null }): Promise<DatabaseMeta> {
    return rpcGuard(async () =>
      (await this.#manage([input.databaseId])).moveDatabase({ ...input, actor: auditActorFromAuth(this.auth, "rpc") }),
    );
  }

  moveDatabases(input: {
    databaseIds: string[];
    folderId: string | null;
  }): Promise<{ moved: DatabaseMeta[]; folderId: string | null }> {
    return rpcGuard(async () =>
      (await this.#manage(input.databaseIds)).moveDatabases({ ...input, actor: auditActorFromAuth(this.auth, "rpc") }),
    );
  }

  auditLog(input?: AuditLogQueryInput): Promise<AuditLogQueryResponse> {
    return rpcGuard(async () => (await authorizedCatalog(this.env, this.auth, "org:read")).queryAuditLog(input));
  }

  usageReport(input?: { databaseId?: string }): Promise<UsageReport> {
    return rpcGuard(async () => {
      const ids = input?.databaseId ? [input.databaseId] : undefined;
      const org = await authorizedCatalog(this.env, this.auth, "billing:read", ids);
      return org.getUsageReport(input);
    });
  }

  database(databaseId: string, opts?: { sessionId?: string }): Promise<DatabaseRpcApi> {
    return rpcGuard(async () => {
      const dbAuth =
        !this.rawToken && this.cookieSession
          ? await resolveAuthFromBouncerSession(this.env, this.cookieSession, {
              orgId: this.auth.orgId,
              databaseId,
              sessionId: opts?.sessionId ?? this.auth.session?.id,
            })
          : await resolveAuthContext(this.env, {
              orgId: this.auth.orgId,
              token: this.rawToken,
              origin: this.origin,
              databaseId,
              sessionId: opts?.sessionId ?? this.auth.session?.id,
            });
      return new DatabaseCapability(this.env, dbAuth, databaseId, this.origin);
    });
  }
}

/**
 * Cap'n Web root RpcTarget exposed at `/rpc` (HTTP batch + WebSocket).
 * In-band capability authentication: callers invoke `authenticate()` and pipeline
 * `.database(dbId).create(...)` in a single network round-trip.
 */
export class FlamingoRpcRoot extends RpcTarget implements FlamingoRpcRootApi {
  constructor(
    private readonly env: Env,
    private readonly origin?: string,
    private readonly cookieSession?: FlamingoSession | null,
    private readonly previewCookie?: string | null,
  ) {
    super();
  }

  authenticate(input: {
    orgId: string;
    token: string;
    sessionId?: string;
  }): Promise<OrgRpcApi> {
    return rpcGuard(async () => {
      const useCookie = !input.token && this.cookieSession;
      const auth = useCookie
        ? await resolveAuthFromBouncerSession(this.env, this.cookieSession!, {
            orgId: input.orgId || this.cookieSession!.orgId,
            sessionId: input.sessionId,
          })
        : await resolveAuthContext(this.env, {
            orgId: input.orgId,
            token: input.token,
            origin: this.origin,
            sessionId: input.sessionId,
          });
      return new OrgCapability(this.env, auth, input.token, this.origin, this.cookieSession);
    });
  }

  site(input: { orgId: string; databaseId: string; enforceRules?: boolean }): Promise<SiteDatabaseRpcApi> {
    return rpcGuard(async () => {
      const preview = await resolveSitePreviewCookie(this.env, this.previewCookie, input);
      const baseAuth = preview?.auth ?? (await siteViewerAuth(this.env, this.cookieSession ?? null, input));
      const auth = input.enforceRules ? { ...baseAuth, enforceRules: true } : baseAuth;
      return new SiteDatabaseCapability(this.env, auth, input.databaseId, this.origin);
    });
  }

  extension(input: {
    orgId: string;
    databaseId: string;
    extensionId: string;
  }): Promise<ExtensionDatabaseRpcApi> {
    return rpcGuard(async () => {
      const preview = await resolveSitePreviewCookie(this.env, this.previewCookie, input);
      const auth = preview?.auth ?? (await siteViewerAuth(this.env, this.cookieSession ?? null, input));
      const installed = await listEffectiveExtensions(this.env, input.orgId, input.databaseId);
      const ext = installed.find((e) => e.id === input.extensionId);
      if (!ext) {
        throw new FlamingoError(
          "NOT_FOUND",
          `Extension '${input.extensionId}' is not installed on database '${input.databaseId}'.`,
        );
      }
      return new ExtensionDatabaseCapability(
        this.env,
        auth,
        input.databaseId,
        ext.id,
        ext.manifest.permissions,
        this.origin,
      );
    });
  }
}
