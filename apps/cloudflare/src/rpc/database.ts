import { RpcTarget } from "capnweb";
import {
  doNames,
  FlamingoError,
  hasScope,
  type ActiveRulesBundle,
  type AgentSessionRecord,
  type AuditLogQueryInput,
  type AuditLogQueryResponse,
  type AuthContext,
  type CheckpointRecord,
  type CreateSessionInput,
  type DatabaseAdminRpcApi,
  type DatabaseRpcApi,
  type DatabaseRulesBundle,
  type DatabaseTemplateInfo,
  type DatabaseTemplateInput,
  type LogsQueryInput,
  type LogsQueryResponse,
  type LogsWatchInput,
  type LogsWatchResponse,
  type RulesTestInput,
  type SecurityAuditReport,
} from "@flamingo/protocol";
import { rollbackDatabase } from "../rollback.ts";
import { assertDatabaseOwner, setDatabaseTemplate } from "../templates.ts";
import type { Env } from "../env.ts";
import { auditActorFromAuth, currentMembership, orgMemberOnly, requireScope } from "../auth.ts";
import { rpcGuard } from "../rpc-errors.ts";
import { ConnectedDatabaseCapability, DB_INTERNAL, pageViewer, type CurrentAuth } from "./guards.ts";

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
