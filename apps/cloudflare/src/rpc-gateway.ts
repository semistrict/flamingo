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
import { isDatabaseOwner } from "@flamingo/core";
import {
  assertDatabaseOwner,
  createDatabase,
  listVisibleTemplates,
  setDatabaseTemplate,
  summarizeDatabase,
} from "./templates.ts";
import { cloneDatabase } from "./copies.ts";
import type { Env } from "./env.ts";
import { absolutizeAssetUrls } from "./asset-urls.ts";
import { auditActorFromAuth, orgMemberOnly, resolveAuthContext, resolveAuthFromBouncerSession } from "./auth.ts";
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

  private stub() {
    return this.env.DATABASE_DO.getByName(doNames.database(this.auth.orgId, this.databaseId));
  }

  rulesGet(): Promise<ActiveRulesBundle> {
    return rpcGuard(() => this.stub().rulesGet(this.auth));
  }

  rulesPlan(bundle: DatabaseRulesBundle) {
    return rpcGuard(() => this.stub().rulesPlan(this.auth, bundle));
  }

  rulesApply(bundle: DatabaseRulesBundle, opts?: { idempotencyKey?: string }) {
    return rpcGuard(() => this.stub().rulesApply(this.auth, bundle, opts));
  }

  rulesTest(input: RulesTestInput) {
    return rpcGuard(() => this.stub().rulesTest(this.auth, input));
  }

  securityAudit(): Promise<SecurityAuditReport> {
    return rpcGuard(() => this.stub().securityAudit(this.auth));
  }

  templateGet(): Promise<DatabaseTemplateInfo | null> {
    return rpcGuard(() =>
      this.env.ORG_DO.getByName(doNames.org(this.auth.orgId)).getDatabaseTemplate(this.databaseId),
    );
  }

  templateSet(template: DatabaseTemplateInput | null): Promise<DatabaseTemplateInfo | null> {
    return rpcGuard(async () => {
      // The capability outlives the role check that granted it: re-check before changing sharing.
      await assertDatabaseOwner(this.env, this.auth, this.databaseId);
      return setDatabaseTemplate(
        this.env,
        this.auth.orgId,
        this.databaseId,
        template,
        undefined,
        auditActorFromAuth(this.auth, "rpc"),
      );
    });
  }

  setRole(principalId: string, roles: string[]) {
    return rpcGuard(() => this.stub().setPrincipalRoles(this.auth, principalId, roles));
  }

  listRoles() {
    return rpcGuard(() => this.stub().listPrincipalRoles(this.auth));
  }

  checkpoint(label?: string): Promise<CheckpointRecord> {
    return rpcGuard(() => this.stub().createCheckpoint(this.auth, label));
  }

  rollback(checkpointId: string) {
    return rpcGuard(() => rollbackDatabase(this.env, this.auth, this.databaseId, checkpointId));
  }

  listExtensions() {
    return rpcGuard(() => this.stub().listExtensions(this.auth));
  }

  removeExtension(extensionId: string) {
    return rpcGuard(() => this.stub().removeExtension(this.auth, extensionId));
  }

  auditLog(input?: AuditLogQueryInput): Promise<AuditLogQueryResponse> {
    return rpcGuard(() => this.stub().queryAuditLog(this.auth, input));
  }

  logs(input?: LogsQueryInput): Promise<LogsQueryResponse> {
    return rpcGuard(() => this.stub().queryLogs(this.auth, input ?? {}));
  }

  watchLogs(input?: LogsWatchInput): Promise<LogsWatchResponse> {
    return rpcGuard(() => this.stub().watchLogs(this.auth, input ?? {}));
  }
}

export class DatabaseCapability extends RpcTarget implements DatabaseRpcApi {
  readonly #worker: Env;
  /** `env` for this capability's connection: its bindings live as long as it does. */
  readonly #code: ConnectionEnv;

  constructor(
    worker: Env,
    private readonly auth: AuthContext,
    private readonly databaseId: string,
    private readonly origin?: string,
  ) {
    super();
    this.#worker = worker;
    this.#code = new ConnectionEnv(() =>
      databaseCodeRunner(worker, origin, { orgId: auth.orgId, databaseId }).connect(auth),
    );
  }

  private stub() {
    return this.#worker.DATABASE_DO.getByName(doNames.database(this.auth.orgId, this.databaseId));
  }

  get(path: string): Promise<RecordEnvelope | null> {
    return rpcGuard(async () => absolutizeAssetUrls(await this.stub().getRecord(this.auth, path), this.origin));
  }

  create(
    collection: string,
    data: Record<string, unknown>,
    opts?: { id?: string; idempotencyKey?: string; ignoreHtmlErrors?: boolean; clientMutationId?: string },
  ): Promise<RecordEnvelope> {
    // Only public options cross the RPC boundary (internal ones carry callbacks).
    return rpcGuard(async () =>
      absolutizeAssetUrls(
        await this.stub().createRecord(this.auth, collection, data, {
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
    return rpcGuard(async () =>
      absolutizeAssetUrls(
        await this.stub().updateRecord(this.auth, path, patch, {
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
    return rpcGuard(() =>
      this.stub().deleteRecord(this.auth, path, {
        ifVersion: opts?.ifVersion,
        idempotencyKey: opts?.idempotencyKey,
        clientMutationId: opts?.clientMutationId,
      }),
    );
  }

  query(req: QueryRequestInput): Promise<QueryResponse> {
    return rpcGuard(async () =>
      absolutizeAssetUrls(await this.stub().queryRecords(this.auth, parseInput(QueryRequestSchema, req, "query()")), this.origin),
    );
  }

  batch(
    operations: BatchOperation[],
    opts?: { idempotencyKey?: string; ignoreHtmlErrors?: boolean; clientMutationId?: string },
  ): Promise<{ results: unknown[]; commitSeq?: number }> {
    return rpcGuard(async () =>
      absolutizeAssetUrls(
        await this.stub().batch(this.auth, operations, {
          idempotencyKey: opts?.idempotencyKey,
          ignoreHtmlErrors: opts?.ignoreHtmlErrors,
          clientMutationId: opts?.clientMutationId,
        }),
        this.origin,
      ),
    );
  }

  createAssetIntent(req: AssetIntentRequest): Promise<AssetIntentResponse> {
    return rpcGuard(async () =>
      absolutizeAssetUrls(await this.stub().createAssetIntent(this.auth, req), this.origin),
    );
  }

  readAssetText(input: ReadRecordAssetInput): Promise<ReadRecordAssetResult> {
    return rpcGuard(() => this.stub().readRecordAssetText(this.auth, input));
  }

  editAsset(input: EditRecordAssetInput): Promise<EditRecordAssetResult> {
    return rpcGuard(() => this.stub().editRecordAsset(this.auth, input));
  }

  createSession(input: CreateSessionInput): Promise<AgentSessionRecord> {
    return rpcGuard(() => this.stub().createSession(this.auth, input));
  }

  getSession(sessionId: string): Promise<AgentSessionRecord> {
    return rpcGuard(() => this.stub().getSession(this.auth, sessionId));
  }

  addSessionParticipant(sessionId: string, participantId: string): Promise<AgentSessionRecord> {
    return rpcGuard(() => this.stub().addSessionParticipant(this.auth, sessionId, participantId));
  }

  removeSessionParticipant(sessionId: string, participantId: string): Promise<AgentSessionRecord> {
    return rpcGuard(() =>
      this.stub().removeSessionParticipant(this.auth, sessionId, participantId),
    );
  }

  closeSession(sessionId: string): Promise<AgentSessionRecord> {
    return rpcGuard(() => this.stub().closeSession(this.auth, sessionId));
  }

  verifyIdentity(
    identity: IdentityValue,
    expected?: { path?: string; field?: string },
  ): ReturnType<DatabaseRpcApi["verifyIdentity"]> {
    return rpcGuard(async () => {
      const res = await this.stub().verifyIdentity(this.auth, identity, expected);
      return {
        valid: res.valid,
        ...(res.reason !== undefined ? { reason: res.reason } : {}),
        ...(res.payload !== undefined ? { payload: res.payload } : {}),
      };
    });
  }

  async admin(): Promise<DatabaseAdminRpcApi> {
    return rpcGuard(async () => {
      const dbRoles = this.auth.uid ? await this.stub().getPrincipalRoles(this.auth.uid, this.auth.teams?.map((team) => team.id)) : [];
      const hydrated: AuthContext = { ...this.auth, dbRoles };
      if (!isDatabaseOwner(hydrated)) {
        throw new FlamingoError(
          "FORBIDDEN_SCOPE",
          "Database admin capability requires the database-scoped 'owner' role.",
          { details: { databaseId: this.databaseId, requiredRole: "owner" } },
        );
      }
      return new DatabaseAdminCapability(this.#worker, hydrated, this.databaseId);
    });
  }

  env(): Promise<EnvInfo> {
    return rpcGuard(() => this.#code.info());
  }

  binding(name: string): Promise<unknown> {
    return rpcGuard(() => this.#code.binding(name));
  }

  /** Released (the connection ended, or its holder let go): stop its bindings. */
  [Symbol.dispose](): void {
    this.#code.close();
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
  readonly #auth: AuthContext;
  readonly #current: CurrentAuth;
  readonly #databaseId: string;
  readonly #origin?: string;
  readonly #db: DatabaseCapability;
  /** `env` for the page's connection, as its viewer: its bindings live as long as this capability. */
  readonly #code: ConnectionEnv;

  /**
   * As `auth`, rechecked with `current` on every call: by default, a page viewer's sign-in
   * ({@link pageViewer}).
   */
  constructor(env: Env, auth: AuthContext, databaseId: string, origin?: string, current: CurrentAuth = pageViewer(env, auth, databaseId)) {
    super();
    this.#env = env;
    this.#auth = auth;
    this.#current = current;
    this.#databaseId = databaseId;
    this.#origin = origin;
    this.#db = new DatabaseCapability(env, auth, databaseId, origin);
    this.#code = new ConnectionEnv(async () => {
      const { auth: viewer } = await this.#liveDb();
      return databaseCodeRunner(env, origin, { orgId: viewer.orgId, databaseId }).connect(viewer);
    });
  }

  #assertScope(scope: string): void {
    if (!hasScope(this.#auth, scope)) {
      throw new FlamingoError("FORBIDDEN_SCOPE", `This token lacks the '${scope}' scope.`, {
        details: { requiredScope: scope },
      });
    }
  }

  async #liveDb(): Promise<{ db: DatabaseCapability; auth: AuthContext }> {
    const auth = await this.#current();
    return {
      db: auth === this.#auth ? this.#db : new DatabaseCapability(this.#env, auth, this.#databaseId, this.#origin),
      auth,
    };
  }

  get(path: string): Promise<RecordEnvelope | null> {
    return rpcGuard(async () => {
      this.#assertScope("data:read");
      const { db } = await this.#liveDb();
      return db.get(path);
    });
  }

  create(
    collection: string,
    data: Record<string, unknown>,
    opts?: { id?: string; idempotencyKey?: string; ignoreHtmlErrors?: boolean; clientMutationId?: string },
  ): Promise<RecordEnvelope> {
    return rpcGuard(async () => {
      this.#assertScope("data:write");
      assertSiteWritable(collection);
      const { db } = await this.#liveDb();
      return db.create(collection, data, opts);
    });
  }

  update(
    path: string,
    patch: Record<string, unknown>,
    opts?: { ifVersion?: number; idempotencyKey?: string; ignoreHtmlErrors?: boolean; clientMutationId?: string },
  ): Promise<RecordEnvelope> {
    return rpcGuard(async () => {
      this.#assertScope("data:write");
      assertSiteWritable(path);
      const { db } = await this.#liveDb();
      return db.update(path, patch, opts);
    });
  }

  delete(
    path: string,
    opts?: { ifVersion?: number; idempotencyKey?: string; clientMutationId?: string },
  ): Promise<{ deleted: true; path: string; commitSeq?: number }> {
    return rpcGuard(async () => {
      this.#assertScope("data:write");
      assertSiteWritable(path);
      const { db } = await this.#liveDb();
      return db.delete(path, opts);
    });
  }

  query(req: QueryRequest): Promise<QueryResponse> {
    return rpcGuard(async () => {
      this.#assertScope("data:read");
      const { db } = await this.#liveDb();
      return db.query(req);
    });
  }

  batch(
    operations: BatchOperation[],
    opts?: { idempotencyKey?: string; ignoreHtmlErrors?: boolean; clientMutationId?: string },
  ): Promise<{ results: unknown[]; commitSeq?: number }> {
    return rpcGuard(async () => {
      this.#assertScope("data:write");
      for (const op of operations) assertSiteWritable(op.op === "create" ? op.collection : op.path);
      const { db } = await this.#liveDb();
      return db.batch(operations, opts);
    });
  }

  createAssetIntent(req: AssetIntentRequest): Promise<AssetIntentResponse> {
    return rpcGuard(async () => {
      this.#assertScope("assets:write");
      const { db } = await this.#liveDb();
      return db.createAssetIntent(req);
    });
  }

  readAssetText(input: ReadRecordAssetInput): Promise<ReadRecordAssetResult> {
    return rpcGuard(async () => {
      this.#assertScope("data:read");
      const { db } = await this.#liveDb();
      return db.readAssetText(input);
    });
  }

  editAsset(input: EditRecordAssetInput): Promise<EditRecordAssetResult> {
    return rpcGuard(async () => {
      this.#assertScope("assets:write");
      this.#assertScope("data:write");
      assertSiteWritable(input.path);
      const { db } = await this.#liveDb();
      return db.editAsset(input);
    });
  }

  verifyIdentity(
    identity: IdentityValue,
    expected?: { path?: string; field?: string },
  ): ReturnType<DatabaseRpcApi["verifyIdentity"]> {
    return rpcGuard(async () => {
      this.#assertScope("data:read");
      const { db } = await this.#liveDb();
      return db.verifyIdentity(identity, expected);
    });
  }

  reportLogs(entries: PageLogInput[]): Promise<{ accepted: number; dropped: number }> {
    return rpcGuard(async () => {
      this.#assertScope("data:read");
      const { auth } = await this.#liveDb();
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
    return rpcGuard(async () => {
      this.#assertScope("data:read");
      return this.#code.info();
    });
  }

  /** `env.<NAME>`: the binding's instance for this page, as its viewer (trusted server code: it decides what the viewer may do). */
  binding(name: string): Promise<unknown> {
    return rpcGuard(async () => {
      this.#assertScope("data:read");
      return this.#code.binding(name);
    });
  }

  /** The page went away (or let go of this capability): stop its bindings. */
  [Symbol.dispose](): void {
    this.#code.close();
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

/**
 * Who a page's viewer is now: as they signed in, or, when their sign-in can lapse (it expires, or
 * simulates roles), checked again on each call (still a member, still granted the database).
 */
function pageViewer(env: Env, auth: AuthContext, databaseId: string): CurrentAuth {
  if (auth.expiresAt == null && !auth.roleSimulation) return () => auth;
  return async () => {
    const fresh = await currentSiteAuth(env, auth, databaseId);
    return auth.enforceRules ? { ...fresh, enforceRules: true } : fresh;
  };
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
  readonly #origin?: string;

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
    this.#origin = origin;
    this.#db = new DatabaseCapability(env, this.#auth, databaseId, origin);
  }

  #assertScope(scope: string): void {
    if (!hasScope(this.#auth, scope)) {
      throw new FlamingoError("FORBIDDEN_SCOPE", `This token lacks the '${scope}' scope.`, {
        details: { requiredScope: scope },
      });
    }
  }

  async #liveDb(): Promise<{ db: DatabaseCapability; auth: AuthContext }> {
    if (this.#auth.expiresAt == null && !this.#auth.roleSimulation) {
      return { db: this.#db, auth: this.#auth };
    }
    const fresh = await currentSiteAuth(this.#env, this.#auth, this.#databaseId);
    const effective: AuthContext = {
      ...fresh,
      extensionId: this.#extensionId,
      ...(this.#auth.enforceRules ? { enforceRules: true } : {}),
    };
    return {
      db: new DatabaseCapability(this.#env, effective, this.#databaseId, this.#origin),
      auth: effective,
    };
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
      this.#assertScope("data:read");
      this.#assertReadable(path);
      const { db } = await this.#liveDb();
      return db.get(path);
    });
  }

  create(
    collection: string,
    data: Record<string, unknown>,
    opts?: { id?: string; idempotencyKey?: string; clientMutationId?: string },
  ): Promise<RecordEnvelope> {
    return rpcGuard(async () => {
      this.#assertScope("data:write");
      this.#assertWritable(collection);
      const { db } = await this.#liveDb();
      return db.create(collection, data, opts);
    });
  }

  update(
    path: string,
    patch: Record<string, unknown>,
    opts?: { ifVersion?: number; idempotencyKey?: string; clientMutationId?: string },
  ): Promise<RecordEnvelope> {
    return rpcGuard(async () => {
      this.#assertScope("data:write");
      this.#assertWritable(path);
      const { db } = await this.#liveDb();
      return db.update(path, patch, opts);
    });
  }

  delete(
    path: string,
    opts?: { ifVersion?: number; idempotencyKey?: string; clientMutationId?: string },
  ): Promise<{ deleted: true; path: string; commitSeq?: number }> {
    return rpcGuard(async () => {
      this.#assertScope("data:write");
      this.#assertWritable(path);
      const { db } = await this.#liveDb();
      return db.delete(path, opts);
    });
  }

  query(req: QueryRequest): Promise<QueryResponse> {
    return rpcGuard(async () => {
      this.#assertScope("data:read");
      if (req.collectionGroup) {
        throw new FlamingoError(
          "FORBIDDEN_SCOPE",
          `Extension '${this.#extensionId}' cannot run unrestricted collectionGroup queries.`,
        );
      }
      this.#assertReadable(req.collection);
      const { db } = await this.#liveDb();
      return db.query(req);
    });
  }

  batch(
    operations: BatchOperation[],
    opts?: { idempotencyKey?: string; clientMutationId?: string },
  ): Promise<{ results: unknown[]; commitSeq?: number }> {
    return rpcGuard(async () => {
      this.#assertScope("data:write");
      for (const op of operations) {
        this.#assertWritable(op.op === "create" ? op.collection : op.path);
      }
      const { db } = await this.#liveDb();
      return db.batch(operations, opts);
    });
  }

  verifyIdentity(
    identity: IdentityValue,
    expected?: { path?: string; field?: string },
  ): ReturnType<DatabaseRpcApi["verifyIdentity"]> {
    return rpcGuard(async () => {
      this.#assertScope("data:read");
      const { db } = await this.#liveDb();
      return db.verifyIdentity(identity, expected);
    });
  }

  actors(): Promise<DatabaseAgentInfo[]> {
    return rpcGuard(async () => {
      this.#assertScope("data:read");
      if (!this.#permissions.has("actors:read")) {
        throw new FlamingoError(
          "FORBIDDEN_SCOPE",
          `Extension '${this.#extensionId}' was not granted 'actors:read' permission.`,
        );
      }
      const { auth } = await this.#liveDb();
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

  private stub() {
    return this.env.ORG_DO.getByName(doNames.org(orgMemberOnly(this.auth).orgId));
  }

  overview(): Promise<OrgOverview> {
    return rpcGuard(() => this.env.ORG_DO.getByName(doNames.org(this.auth.orgId))
      .getOverview(this.auth.isGuest ? this.auth : undefined));
  }

  createDatabase(input: CreateDatabaseInput): Promise<DatabaseMeta> {
    return rpcGuard(() => createDatabase(this.env, orgMemberOnly(this.auth), input, "rpc"));
  }

  cloneDatabase(input: CloneDatabaseInput): Promise<ClonedDatabase> {
    return rpcGuard(() => cloneDatabase(this.env, orgMemberOnly(this.auth), input, "rpc"));
  }

  listTemplates(): Promise<DatabaseTemplateInfo[]> {
    return rpcGuard(() => listVisibleTemplates(this.env, orgMemberOnly(this.auth).orgId));
  }

  deleteDatabase(input: {
    databaseId: string;
    confirmDatabaseId: string;
  }): Promise<{ deleted: true; databaseId: string }> {
    return rpcGuard(() =>
      this.stub().deleteDatabase({ ...input, actor: auditActorFromAuth(this.auth, "rpc") }),
    );
  }

  renameDatabase(input: { databaseId: string; name: string }): Promise<DatabaseMeta> {
    return rpcGuard(() =>
      this.stub().renameDatabase({ ...input, actor: auditActorFromAuth(this.auth, "rpc") }),
    );
  }

  databaseSummary(input: { databaseId: string }): Promise<DatabaseSummary> {
    return rpcGuard(() => summarizeDatabase(this.env, this.auth, input.databaseId));
  }

  createFolder(input: { name: string }): Promise<DatabaseFolder> {
    return rpcGuard(() =>
      this.stub().createFolder({ ...input, actor: auditActorFromAuth(this.auth, "rpc") }),
    );
  }

  renameFolder(input: { folderId: string; name: string }): Promise<DatabaseFolder> {
    return rpcGuard(() =>
      this.stub().renameFolder({ ...input, actor: auditActorFromAuth(this.auth, "rpc") }),
    );
  }

  deleteFolder(input: { folderId: string }): Promise<{ deleted: true; folderId: string }> {
    return rpcGuard(() =>
      this.stub().deleteFolder({ ...input, actor: auditActorFromAuth(this.auth, "rpc") }),
    );
  }

  moveDatabase(input: { databaseId: string; folderId: string | null }): Promise<DatabaseMeta> {
    return rpcGuard(() =>
      this.stub().moveDatabase({ ...input, actor: auditActorFromAuth(this.auth, "rpc") }),
    );
  }

  moveDatabases(input: {
    databaseIds: string[];
    folderId: string | null;
  }): Promise<{ moved: DatabaseMeta[]; folderId: string | null }> {
    return rpcGuard(() =>
      this.stub().moveDatabases({ ...input, actor: auditActorFromAuth(this.auth, "rpc") }),
    );
  }

  auditLog(input?: AuditLogQueryInput): Promise<AuditLogQueryResponse> {
    return rpcGuard(() => this.stub().queryAuditLog(input));
  }

  usageReport(input?: { databaseId?: string }): Promise<UsageReport> {
    return rpcGuard(() => this.stub().getUsageReport(input));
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
