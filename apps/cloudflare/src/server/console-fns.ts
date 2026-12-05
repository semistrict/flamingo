import { createServerFn } from "@tanstack/react-start";
import { getRequest, setResponseHeader } from "@tanstack/react-start/server";
import { env as workerEnv } from "cloudflare:workers";
import { doNames, type DatabaseTemplateInfo, type OrgOverview } from "@flamingo/protocol";
import type { Env } from "@/env.ts";
import { listVisibleTemplates } from "@/templates.ts";
import {
  getBouncerIssuerUrl,
  listBouncerClients,
  listBouncerOrgInvitations,
  listBouncerOrgMembers,
  listBouncerOrgs,
  readBouncerSession,
  type BouncerOrgInvitationItem,
  type BouncerOrgItem,
  type BouncerOrgMemberItem,
} from "@/bouncer.ts";

export interface PublicSessionUser {
  userId: string;
  orgWorkspaceId: string;
  bouncerSub: string;
  issuer: string;
  name: string | null;
  username: string | null;
  roles: string[];
  permissions: string[];
  bouncerOrgId: string | null;
  orgName: string | null;
}

export interface ConsoleDatabaseItem {
  id: string;
  name: string;
  createdAt: string;
}

export interface ConsoleOverview {
  orgId: string;
  name: string;
  quota: {
    opsUsed: number;
    opsLimit: number;
  };
  databases: ConsoleDatabaseItem[];
  /** Templates new databases can start from: the org's own plus featured public ones. */
  templates: DatabaseTemplateInfo[];
}

export interface ConsoleBouncerClient {
  client_id: string;
  client_name: string;
  client_type: "public" | "confidential";
  org_id?: string | null;
  scopes: string[];
  scope: string;
  agent_name?: string | null;
  agent_kind?: string | null;
}

export interface ConsolePageState {
  origin: string;
  bouncerIssuer: string;
  session: PublicSessionUser | null;
  overview: ConsoleOverview | null;
  bouncerClients: ConsoleBouncerClient[];
  bouncerClientsError?: string;
  bouncerOrgs: BouncerOrgItem[];
  orgMembers: BouncerOrgMemberItem[];
  orgInvitations: BouncerOrgInvitationItem[];
}

export const getConsoleState = createServerFn({ method: "GET" }).handler(
  async (): Promise<ConsolePageState> => {
    const env = workerEnv as unknown as Env;
    const request = getRequest();
    const url = new URL(request.url);

    setResponseHeader("Cache-Control", "no-store");

    const bouncerSess = await readBouncerSession(request, env);
    if (bouncerSess?.refreshedCookieHeader) {
      setResponseHeader("Set-Cookie", bouncerSess.refreshedCookieHeader);
    }

    if (!bouncerSess) {
      return {
        origin: url.origin,
        bouncerIssuer: getBouncerIssuerUrl(env),
        session: null,
        overview: null,
        bouncerClients: [],
        bouncerOrgs: [],
        orgMembers: [],
        orgInvitations: [],
      };
    }

    const [
      rawOverviewResult,
      templates,
      bouncerClientsRes,
      bouncerOrgsRes,
      orgMembersRes,
      orgInvitesRes,
    ] = await Promise.all([
      env.ORG_DO.getByName(doNames.org(bouncerSess.session.tenantId)).getOverview(),
      listVisibleTemplates(env, bouncerSess.session.tenantId),
      listBouncerClients(env, url.origin, bouncerSess.session.accessToken, bouncerSess.session.orgId),
      listBouncerOrgs(env, url.origin, bouncerSess.session.accessToken),
      listBouncerOrgMembers(env, url.origin, bouncerSess.session.accessToken, bouncerSess.session.orgId),
      listBouncerOrgInvitations(
        env,
        url.origin,
        bouncerSess.session.accessToken,
        bouncerSess.session.orgId,
      ),
    ]);
    const rawOverview = rawOverviewResult as unknown as OrgOverview;

    const overview: ConsoleOverview | null = rawOverview
      ? {
          orgId: rawOverview.tenantId,
          name: rawOverview.name,
          quota: {
            opsUsed: rawOverview.quota.opsUsed,
            opsLimit: rawOverview.quota.opsLimit,
          },
          databases: rawOverview.databases.map((db) => ({
            id: db.id,
            name: db.name,
            createdAt: db.createdAt,
          })),
          templates,
        }
      : null;

    return {
      origin: url.origin,
      bouncerIssuer: getBouncerIssuerUrl(env),
      session: {
        userId: bouncerSess.session.userId,
        orgWorkspaceId: bouncerSess.session.tenantId,
        bouncerSub: bouncerSess.session.bouncerSub,
        issuer: bouncerSess.session.issuer,
        name: bouncerSess.session.name ?? null,
        username: bouncerSess.session.username ?? null,
        roles: bouncerSess.session.roles,
        permissions: bouncerSess.session.permissions,
        bouncerOrgId: bouncerSess.session.orgId ?? null,
        orgName: bouncerSess.session.orgName ?? null,
      },
      overview,
      bouncerClients: bouncerClientsRes.clients.map((c) => ({
        client_id: c.client_id,
        client_name: c.client_name,
        client_type: c.client_type,
        org_id: c.org_id ?? null,
        scopes: c.scopes,
        scope: c.scope,
        agent_name: c.agent_name ?? null,
        agent_kind: c.agent_kind ?? null,
      })),
      bouncerClientsError: bouncerClientsRes.error,
      bouncerOrgs: bouncerOrgsRes.orgs,
      orgMembers: orgMembersRes.members,
      orgInvitations: orgInvitesRes.invitations,
    };
  },
);

export interface OAuthAuthorizePageState {
  orgId: string;
  clientId: string;
  redirectUri: string;
  state: string;
  scope: string;
  codeChallenge: string;
  codeChallengeMethod: string;
  loginUrl: string;
  session: PublicSessionUser | null;
}

export const getOAuthAuthorizeState = createServerFn({ method: "GET" }).handler(
  async (): Promise<OAuthAuthorizePageState> => {
    const env = workerEnv as unknown as Env;
    const request = getRequest();
    const url = new URL(request.url);
    const params = url.searchParams;

    setResponseHeader("Cache-Control", "no-store");

    const bouncerSess = await readBouncerSession(request, env);
    if (bouncerSess?.refreshedCookieHeader) {
      setResponseHeader("Set-Cookie", bouncerSess.refreshedCookieHeader);
    }

    return {
      orgId: params.get("org_id") ?? params.get("tenant_id") ?? bouncerSess?.session.tenantId ?? "",
      clientId: params.get("client_id") ?? "",
      redirectUri: params.get("redirect_uri") ?? "",
      state: params.get("state") ?? "",
      scope: params.get("scope") ?? "org:read data:read data:write",
      codeChallenge: params.get("code_challenge") ?? "",
      codeChallengeMethod: params.get("code_challenge_method") ?? "S256",
      loginUrl: `/auth/login?return_to=${encodeURIComponent(url.pathname + url.search)}`,
      session: bouncerSess
        ? {
            userId: bouncerSess.session.userId,
            orgWorkspaceId: bouncerSess.session.tenantId,
            bouncerSub: bouncerSess.session.bouncerSub,
            issuer: bouncerSess.session.issuer,
            name: bouncerSess.session.name ?? null,
            username: bouncerSess.session.username ?? null,
            roles: bouncerSess.session.roles,
            permissions: bouncerSess.session.permissions,
            bouncerOrgId: bouncerSess.session.orgId ?? null,
            orgName: bouncerSess.session.orgName ?? null,
          }
        : null,
    };
  },
);
