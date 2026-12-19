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

/**
 * Who holds a capability now, asked on every call: it throws once they no longer may use it.
 */
export type CurrentAuth = () => AuthContext | Promise<AuthContext>;

interface DatabaseGuardPolicy {
  assertReadable?(path: string): void;
  assertQuery?(req: QueryRequestInput): void;
  assertWritable(path: string): void;
}

/** Non-exported symbol holding capability internals off the Cap'n Web prototype surface. */
const DB_INTERNAL = Symbol("dbInternal");

interface DatabaseCapabilityContext {
  readonly worker: Env;
  readonly auth: AuthContext;
  readonly databaseId: string;
  readonly origin?: string;
  readonly current: CurrentAuth;
  readonly policy?: DatabaseGuardPolicy;
  stub(orgId?: string): ReturnType<Env["DATABASE_DO"]["getByName"]>;
  run<T>(scope: string, fn: (auth: AuthContext) => Promise<T>, check?: () => void): Promise<T>;
}

/**
 * Shared Cap'n Web base for database capabilities (`DatabaseCapability`, `SiteDatabaseCapability`,
 * `ExtensionDatabaseCapability`). Exposes only the core data-plane RPC methods on its prototype;
 * internal state and helpers live under the module-private {@link DB_INTERNAL} symbol.
 */
abstract class GuardedDatabaseCapability extends RpcTarget {
  readonly [DB_INTERNAL]: DatabaseCapabilityContext;

  constructor(
    worker: Env,
    auth: AuthContext,
    databaseId: string,
    origin?: string,
    current: CurrentAuth = pageViewer(worker, auth, databaseId),
    policy?: DatabaseGuardPolicy,
  ) {
    super();
    this[DB_INTERNAL] = {
      worker,
      auth,
      databaseId,
      origin,
      current,
      policy,
      stub: (orgId = auth.orgId) => worker.DATABASE_DO.getByName(doNames.database(orgId, databaseId)),
      run: <T>(scope: string, fn: (resolved: AuthContext) => Promise<T>, check?: () => void): Promise<T> =>
        rpcGuard(async () => {
          requireScope(auth, scope);
          check?.();
          const resolved = await current();
          requireScope(resolved, scope);
          return fn(resolved);
        }),
    };
  }

  get(path: string): Promise<RecordEnvelope | null> {
    const ctx = this[DB_INTERNAL];
    return ctx.run(
      "data:read",
      async (auth) => absolutizeAssetUrls(await ctx.stub(auth.orgId).getRecord(auth, path), ctx.origin),
      () => ctx.policy?.assertReadable?.(path),
    );
  }

  create(
    collection: string,
    data: Record<string, unknown>,
    opts?: { id?: string; idempotencyKey?: string; ignoreHtmlErrors?: boolean; clientMutationId?: string },
  ): Promise<RecordEnvelope> {
    const ctx = this[DB_INTERNAL];
    // Only public options cross the RPC boundary (internal ones carry callbacks).
    return ctx.run(
      "data:write",
      async (auth) =>
        absolutizeAssetUrls(
          await ctx.stub(auth.orgId).createRecord(auth, collection, data, {
            id: opts?.id,
            idempotencyKey: opts?.idempotencyKey,
            ignoreHtmlErrors: opts?.ignoreHtmlErrors,
            clientMutationId: opts?.clientMutationId,
          }),
          ctx.origin,
        ),
      () => ctx.policy?.assertWritable(collection),
    );
  }

  update(
    path: string,
    patch: Record<string, unknown>,
    opts?: { ifVersion?: number; idempotencyKey?: string; ignoreHtmlErrors?: boolean; clientMutationId?: string },
  ): Promise<RecordEnvelope> {
    const ctx = this[DB_INTERNAL];
    return ctx.run(
      "data:write",
      async (auth) =>
        absolutizeAssetUrls(
          await ctx.stub(auth.orgId).updateRecord(auth, path, patch, {
            ifVersion: opts?.ifVersion,
            idempotencyKey: opts?.idempotencyKey,
            ignoreHtmlErrors: opts?.ignoreHtmlErrors,
            clientMutationId: opts?.clientMutationId,
          }),
          ctx.origin,
        ),
      () => ctx.policy?.assertWritable(path),
    );
  }

  delete(
    path: string,
    opts?: { ifVersion?: number; idempotencyKey?: string; clientMutationId?: string },
  ): Promise<{ deleted: true; path: string; commitSeq?: number }> {
    const ctx = this[DB_INTERNAL];
    return ctx.run(
      "data:write",
      (auth) =>
        ctx.stub(auth.orgId).deleteRecord(auth, path, {
          ifVersion: opts?.ifVersion,
          idempotencyKey: opts?.idempotencyKey,
          clientMutationId: opts?.clientMutationId,
        }),
      () => ctx.policy?.assertWritable(path),
    );
  }

  query(req: QueryRequestInput): Promise<QueryResponse> {
    const ctx = this[DB_INTERNAL];
    return ctx.run(
      "data:read",
      async (auth) =>
        absolutizeAssetUrls(
          await ctx.stub(auth.orgId).queryRecords(auth, parseInput(QueryRequestSchema, req, "query()")),
          ctx.origin,
        ),
      () => {
        ctx.policy?.assertQuery?.(req);
        ctx.policy?.assertReadable?.(req.collection);
      },
    );
  }

  batch(
    operations: BatchOperation[],
    opts?: { idempotencyKey?: string; ignoreHtmlErrors?: boolean; clientMutationId?: string },
  ): Promise<{ results: unknown[]; commitSeq?: number }> {
    const ctx = this[DB_INTERNAL];
    return ctx.run(
      "data:write",
      async (auth) =>
        absolutizeAssetUrls(
          await ctx.stub(auth.orgId).batch(auth, operations, {
            idempotencyKey: opts?.idempotencyKey,
            ignoreHtmlErrors: opts?.ignoreHtmlErrors,
            clientMutationId: opts?.clientMutationId,
          }),
          ctx.origin,
        ),
      () => {
        if (!ctx.policy) return;
        for (const op of operations) ctx.policy.assertWritable(op.op === "create" ? op.collection : op.path);
      },
    );
  }

  verifyIdentity(
    identity: IdentityValue,
    expected?: { path?: string; field?: string },
  ): ReturnType<DatabaseRpcApi["verifyIdentity"]> {
    const ctx = this[DB_INTERNAL];
    return ctx.run("data:read", async (auth) => {
      const res = await ctx.stub(auth.orgId).verifyIdentity(auth, identity, expected);
      return {
        valid: res.valid,
        ...(res.reason !== undefined ? { reason: res.reason } : {}),
        ...(res.payload !== undefined ? { payload: res.payload } : {}),
      };
    });
  }
}

/**
 * Adds asset operations and live stored-binding connections (`env()`, `binding()`) shared by
 * direct clients (`DatabaseCapability`) and hosted sites (`SiteDatabaseCapability`), but never
 * exposed to mounted extensions (`ExtensionDatabaseCapability`).
 */
abstract class ConnectedDatabaseCapability extends GuardedDatabaseCapability {
  #code?: ConnectionEnv;
  #codeAuthority?: string;

  // A binding instance captures its caller. Drop it when the caller's authority changes.
  async #connection(auth: AuthContext) {
    const ctx = this[DB_INTERNAL];
    const roles = auth.roleSimulation ? auth.dbRoles : await databaseRoles(ctx.worker, auth, ctx.databaseId);
    const authority = JSON.stringify([auth.member, roles, auth.teams, auth.isGuest, auth.session, auth.scopes]);
    if (!this.#code || this.#codeAuthority !== authority) {
      this.#code?.close();
      this.#codeAuthority = authority;
      this.#code = new ConnectionEnv(() =>
        databaseCodeRunner(ctx.worker, ctx.origin, { orgId: auth.orgId, databaseId: ctx.databaseId }).connect(auth),
      );
    }
    return this.#code;
  }

  createAssetIntent(req: AssetIntentRequest): Promise<AssetIntentResponse> {
    const ctx = this[DB_INTERNAL];
    return ctx.run("assets:write", async (auth) =>
      absolutizeAssetUrls(await ctx.stub(auth.orgId).createAssetIntent(auth, req), ctx.origin),
    );
  }

  readAssetText(input: ReadRecordAssetInput): Promise<ReadRecordAssetResult> {
    const ctx = this[DB_INTERNAL];
    return ctx.run("data:read", (auth) => ctx.stub(auth.orgId).readRecordAssetText(auth, input));
  }

  editAsset(input: EditRecordAssetInput): Promise<EditRecordAssetResult> {
    const ctx = this[DB_INTERNAL];
    return ctx.run(
      "assets:write",
      (auth) => {
        requireScope(auth, "data:write");
        return ctx.stub(auth.orgId).editRecordAsset(auth, input);
      },
      () => ctx.policy?.assertWritable(input.path),
    );
  }

  /**
   * `env.CALLER` (the viewer) and the bindings `allow invoke` admits the viewer to.
   */
  env(): Promise<EnvInfo> {
    return this[DB_INTERNAL].run("data:read", async (auth) => (await this.#connection(auth)).info());
  }

  /** `env.<NAME>`: the binding's instance for this connection, as its caller. */
  binding(name: string): Promise<unknown> {
    return this[DB_INTERNAL].run("data:read", async (auth) => (await this.#connection(auth)).binding(name));
  }

  /** Released (the connection ended, or its holder let go): stop its bindings. */
  [Symbol.dispose](): void {
    this.#code?.close();
  }
}

export class DatabaseCapability extends ConnectedDatabaseCapability implements DatabaseRpcApi {
  constructor(
    worker: Env,
    auth: AuthContext,
    databaseId: string,
    origin?: string,
    current: CurrentAuth = pageViewer(worker, auth, databaseId),
  ) {
    super(worker, auth, databaseId, origin, current);
  }

  createSession(input: CreateSessionInput): Promise<AgentSessionRecord> {
    const ctx = this[DB_INTERNAL];
    return ctx.run("sessions:write", (auth) => ctx.stub(auth.orgId).createSession(auth, input));
  }

  getSession(sessionId: string): Promise<AgentSessionRecord> {
    const ctx = this[DB_INTERNAL];
    return ctx.run("sessions:write", (auth) => ctx.stub(auth.orgId).getSession(auth, sessionId));
  }

  addSessionParticipant(sessionId: string, participantId: string): Promise<AgentSessionRecord> {
    const ctx = this[DB_INTERNAL];
    return ctx.run("sessions:write", (auth) => ctx.stub(auth.orgId).addSessionParticipant(auth, sessionId, participantId));
  }

  removeSessionParticipant(sessionId: string, participantId: string): Promise<AgentSessionRecord> {
    const ctx = this[DB_INTERNAL];
    return ctx.run("sessions:write", (auth) =>
      ctx.stub(auth.orgId).removeSessionParticipant(auth, sessionId, participantId),
    );
  }

  closeSession(sessionId: string): Promise<AgentSessionRecord> {
    const ctx = this[DB_INTERNAL];
    return ctx.run("sessions:write", (auth) => ctx.stub(auth.orgId).closeSession(auth, sessionId));
  }

  async admin(): Promise<DatabaseAdminRpcApi> {
    return rpcGuard(async () => {
      const ctx = this[DB_INTERNAL];
      if (!["rules:read", "rules:write", "db:manage", "org:read"].some((scope) => hasScope(ctx.auth, scope))) {
        throw new FlamingoError("FORBIDDEN_SCOPE", "This credential lacks database administration scopes.");
      }
      const auth = orgMemberOnly(await ctx.current());
      await assertDatabaseOwner(ctx.worker, auth, ctx.databaseId);
      return new DatabaseAdminCapability(ctx.worker, auth, ctx.databaseId);
    });
  }
}

/**
 * A hosted page's view of its database, acting as the page's viewer, and `code_execute` code's
 * `env.DB`, acting as its caller: the same data plane for both. No admin capability, and no
 * writes to the reserved `flamingo:` collections (a page must not rewrite itself or install
 * outside APIs, even when its viewer is the database owner). Security Rules apply as they do to
 * any direct access.
 */
export class SiteDatabaseCapability extends ConnectedDatabaseCapability implements SiteDatabaseRpcApi {
  /**
   * As `auth`, rechecked with `current` on every call: by default, a page viewer's sign-in
   * ({@link pageViewer}).
   */
  constructor(
    env: Env,
    auth: AuthContext,
    databaseId: string,
    origin?: string,
    current: CurrentAuth = pageViewer(env, auth, databaseId),
  ) {
    super(env, auth, databaseId, origin, current, { assertWritable: assertSiteWritable });
  }

  reportLogs(entries: PageLogInput[]): Promise<{ accepted: number; dropped: number }> {
    const ctx = this[DB_INTERNAL];
    return ctx.run("data:read", (auth) => ctx.stub(auth.orgId).recordPageLogs(auth, entries));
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

function extensionGuardPolicy(
  extensionId: string,
  permissions: Set<ExtensionPermission>,
): DatabaseGuardPolicy {
  return {
    assertReadable(path) {
      const extId = extensionIdFromPath(path);
      if (extId === extensionId) {
        if (!permissions.has("db:namespace")) {
          throw new FlamingoError(
            "FORBIDDEN_SCOPE",
            `Extension '${extensionId}' was not granted 'db:namespace' permission.`,
          );
        }
        return;
      }
      if (extId !== null || isReservedPath(path)) {
        throw new FlamingoError("FORBIDDEN_SCOPE", `Extension '${extensionId}' cannot access '${path}'.`);
      }
      if (!permissions.has("db:read")) {
        throw new FlamingoError(
          "FORBIDDEN_SCOPE",
          `Extension '${extensionId}' can only read its own namespace '${extensionCollectionFor(extensionId)}' (missing 'db:read' permission).`,
        );
      }
    },
    assertQuery(req) {
      if (req.collectionGroup) {
        throw new FlamingoError(
          "FORBIDDEN_SCOPE",
          `Extension '${extensionId}' cannot run unrestricted collectionGroup queries.`,
        );
      }
    },
    assertWritable(path) {
      if (extensionIdFromPath(path) !== extensionId || !permissions.has("db:namespace")) {
        throw new FlamingoError(
          "FORBIDDEN_SCOPE",
          `Extension '${extensionId}' can only write inside '${extensionCollectionFor(extensionId)}/*'.`,
        );
      }
    },
  };
}

/**
 * Attenuated database capability minted for a mounted site extension.
 * Enforces collection isolation (`ext:<extensionId>/*` for writes, plus optional read-only app data
 * if `db:read` is granted) and stamps `auth.extensionId` for Security Rules evaluation.
 */
export class ExtensionDatabaseCapability extends GuardedDatabaseCapability implements ExtensionDatabaseRpcApi {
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
    const extAuth: AuthContext = { ...auth, extensionId };
    const perms = new Set(permissions);
    super(env, extAuth, databaseId, origin, pageViewer(env, extAuth, databaseId), extensionGuardPolicy(extensionId, perms));
    this.#extensionId = extensionId;
    this.#permissions = perms;
  }

  actors(): Promise<DatabaseAgentInfo[]> {
    const ctx = this[DB_INTERNAL];
    return ctx.run(
      "data:read",
      (auth) => ctx.stub(auth.orgId).listActors(auth),
      () => {
        if (!this.#permissions.has("actors:read")) {
          throw new FlamingoError(
            "FORBIDDEN_SCOPE",
            `Extension '${this.#extensionId}' was not granted 'actors:read' permission.`,
          );
        }
      },
    );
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
