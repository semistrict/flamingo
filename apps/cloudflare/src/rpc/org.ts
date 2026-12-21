import { RpcTarget } from "capnweb";
import {
  doNames,
  type AuditLogQueryInput,
  type AuditLogQueryResponse,
  type AuthContext,
  type CloneDatabaseInput,
  type ClonedDatabase,
  type CommentsDatabaseRpcApi,
  type CreateDatabaseInput,
  type DatabaseFolder,
  type DatabaseMeta,
  type DatabaseRpcApi,
  type DatabaseSummary,
  type DatabaseTemplateInfo,
  type EmbeddedSiteRpcApi,
  type FlamingoRpcRootApi,
  type OrgOverview,
  type OrgRpcApi,
  type SiteDatabaseRpcApi,
  type UsageReport,
} from "@flamingo/protocol";
import {
  authorizedCatalog,
  createDatabase,
  listVisibleTemplates,
  summarizeDatabase,
} from "../templates.ts";
import { cloneDatabase } from "../copies.ts";
import type { Env } from "../env.ts";
import {
  auditActorFromAuth,
  currentMembership,
  orgMemberOnly,
  requireScope,
  resolveAuthContext,
  resolveAuthFromBouncerSession,
} from "../auth.ts";
import type { FlamingoSession } from "../bouncer.ts";
import { resolveSitePreviewCookie, siteViewerAuth } from "../sites/viewer.ts";
import { rpcGuard } from "../rpc-errors.ts";
import { DatabaseCapability } from "./database.ts";
import { EmbeddedSiteCapability } from "./embed.ts";
import { CommentsDatabaseCapability, SiteDatabaseCapability } from "./site.ts";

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
      const auth: AuthContext = {
        ...baseAuth,
        surface: null,
        ...(input.enforceRules ? { enforceRules: true } : {}),
      };
      return new SiteDatabaseCapability(this.env, auth, input.databaseId, this.origin);
    });
  }

  embeddedSite(input: { orgId: string; databaseId: string; credential: string }): Promise<EmbeddedSiteRpcApi> {
    return rpcGuard(async () => {
      const { orgId, databaseId, credential } = input;
      return new EmbeddedSiteCapability(this.env, { orgId, databaseId }, String(credential), this.origin ?? "");
    });
  }

  comments(input: {
    orgId: string;
    databaseId: string;
  }): Promise<CommentsDatabaseRpcApi> {
    return rpcGuard(async () => {
      const preview = await resolveSitePreviewCookie(this.env, this.previewCookie, input);
      const auth = preview?.auth ?? (await siteViewerAuth(this.env, this.cookieSession ?? null, input));
      return new CommentsDatabaseCapability(this.env, auth, input.databaseId, this.origin);
    });
  }
}
