import { RpcTarget } from "capnweb";
import {
  doNames,
  type AuditLogQueryInput,
  type AuditLogQueryResponse,
  type AuthContext,
  type CommentsDatabaseRpcApi,
  type CreateSiteInput,
  type SiteFolder,
  type SiteMeta,
  type SiteRpcApi,
  type SiteSummary,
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
  summarizeDatabase,
} from "../site-catalog.ts";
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

  #manage(siteIds?: string[]) {
    return authorizedCatalog(this.env, this.auth, "site:manage", siteIds);
  }

  overview(): Promise<OrgOverview> {
    return rpcGuard(async () => this.env.ORG_DO.getByName(doNames.org(this.auth.orgId))
      .getOverview(await this.#caller("org:read")));
  }

  createSite(input: CreateSiteInput): Promise<SiteMeta> {
    return rpcGuard(async () => createDatabase(this.env, await this.#caller("site:manage"), input, "rpc"));
  }

  deleteSite(input: {
    siteId: string;
    confirmSiteId: string;
  }): Promise<{ deleted: true; siteId: string }> {
    return rpcGuard(async () => {
      const res = await (await this.#manage([input.siteId])).deleteDatabase({
        databaseId: input.siteId,
        confirmDatabaseId: input.confirmSiteId,
        actor: auditActorFromAuth(this.auth, "rpc"),
      });
      return { deleted: true as const, siteId: res.databaseId };
    });
  }

  renameSite(input: { siteId: string; name: string }): Promise<SiteMeta> {
    return rpcGuard(async () =>
      (await this.#manage([input.siteId])).renameDatabase({
        databaseId: input.siteId,
        name: input.name,
        actor: auditActorFromAuth(this.auth, "rpc"),
      }),
    );
  }

  siteSummary(input: { siteId: string }): Promise<SiteSummary> {
    return rpcGuard(async () => summarizeDatabase(this.env, await this.#caller("org:read"), input.siteId));
  }

  createFolder(input: { name: string }): Promise<SiteFolder> {
    return rpcGuard(async () =>
      (await this.#manage()).createFolder({ ...input, actor: auditActorFromAuth(this.auth, "rpc") }),
    );
  }

  renameFolder(input: { folderId: string; name: string }): Promise<SiteFolder> {
    return rpcGuard(async () =>
      (await this.#manage()).renameFolder({ ...input, actor: auditActorFromAuth(this.auth, "rpc") }),
    );
  }

  deleteFolder(input: { folderId: string }): Promise<{ deleted: true; folderId: string }> {
    return rpcGuard(async () =>
      (await this.#manage()).deleteFolder({ ...input, actor: auditActorFromAuth(this.auth, "rpc") }),
    );
  }

  moveSite(input: { siteId: string; folderId: string | null }): Promise<SiteMeta> {
    return rpcGuard(async () =>
      (await this.#manage([input.siteId])).moveDatabase({
        databaseId: input.siteId,
        folderId: input.folderId,
        actor: auditActorFromAuth(this.auth, "rpc"),
      }),
    );
  }

  moveSites(input: {
    siteIds: string[];
    folderId: string | null;
  }): Promise<{ moved: SiteMeta[]; folderId: string | null }> {
    return rpcGuard(async () =>
      (await this.#manage(input.siteIds)).moveDatabases({
        databaseIds: input.siteIds,
        folderId: input.folderId,
        actor: auditActorFromAuth(this.auth, "rpc"),
      }),
    );
  }

  auditLog(input?: AuditLogQueryInput): Promise<AuditLogQueryResponse> {
    return rpcGuard(async () => (await authorizedCatalog(this.env, this.auth, "org:read")).queryAuditLog(input));
  }

  usageReport(input?: { siteId?: string }): Promise<UsageReport> {
    return rpcGuard(async () => {
      const ids = input?.siteId ? [input.siteId] : undefined;
      const org = await authorizedCatalog(this.env, this.auth, "billing:read", ids);
      return org.getUsageReport(input?.siteId ? { siteId: input.siteId } : undefined);
    });
  }

  site(siteId: string, opts?: { sessionId?: string }): Promise<SiteRpcApi> {
    return rpcGuard(async () => {
      const dbAuth =
        !this.rawToken && this.cookieSession
          ? await resolveAuthFromBouncerSession(this.env, this.cookieSession, {
              orgId: this.auth.orgId,
              databaseId: siteId,
              sessionId: opts?.sessionId ?? this.auth.session?.id,
            })
          : await resolveAuthContext(this.env, {
              orgId: this.auth.orgId,
              token: this.rawToken,
              origin: this.origin,
              databaseId: siteId,
              sessionId: opts?.sessionId ?? this.auth.session?.id,
            });
      return new DatabaseCapability(this.env, dbAuth, siteId, this.origin);
    });
  }
}

/**
 * Cap'n Web root RpcTarget exposed at `/rpc` (HTTP batch + WebSocket).
 * In-band capability authentication: callers invoke `authenticate()` and pipeline
 * `.site(siteId).create(...)` in a single network round-trip.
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

  site(input: { orgId: string; siteId: string; enforceRules?: boolean }): Promise<SiteDatabaseRpcApi> {
    return rpcGuard(async () => {
      const target = { orgId: input.orgId, databaseId: input.siteId };
      const preview = await resolveSitePreviewCookie(this.env, this.previewCookie, target);
      const baseAuth = preview?.auth ?? (await siteViewerAuth(this.env, this.cookieSession ?? null, target));
      const auth: AuthContext = {
        ...baseAuth,
        surface: null,
        ...(input.enforceRules ? { enforceRules: true } : {}),
      };
      return new SiteDatabaseCapability(this.env, auth, input.siteId, this.origin);
    });
  }

  embeddedSite(input: { orgId: string; siteId: string; credential: string }): Promise<EmbeddedSiteRpcApi> {
    return rpcGuard(async () => {
      const { orgId, siteId, credential } = input;
      return new EmbeddedSiteCapability(this.env, { orgId, databaseId: siteId }, String(credential), this.origin ?? "");
    });
  }

  comments(input: {
    orgId: string;
    siteId: string;
  }): Promise<CommentsDatabaseRpcApi> {
    return rpcGuard(async () => {
      const target = { orgId: input.orgId, databaseId: input.siteId };
      const preview = await resolveSitePreviewCookie(this.env, this.previewCookie, target);
      const auth = preview?.auth ?? (await siteViewerAuth(this.env, this.cookieSession ?? null, target));
      return new CommentsDatabaseCapability(this.env, auth, input.siteId, this.origin);
    });
  }
}
