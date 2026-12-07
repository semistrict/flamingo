import { createServerFn } from "@tanstack/react-start";
import { getRequest, setResponseHeader } from "@tanstack/react-start/server";
import { env as workerEnv } from "cloudflare:workers";
import {
  doNames,
  resolveOrgTheme,
  type DatabaseFolder,
  type DatabaseTemplateInfo,
  type OrgOverview,
  type OrgThemeRecord,
  type ResolvedOrgTheme,
} from "@flamingo/protocol";
import type { Env } from "@/env.ts";
import { listVisibleTemplates } from "@/templates.ts";
import {
  getBouncerIssuerUrl,
  listBouncerClients,
  listBouncerOrgInvitations,
  listBouncerOrgMembers,
  listBouncerOrgs,
  type BouncerOrgInvitationItem,
  type BouncerOrgItem,
  type BouncerOrgMemberItem,
  type FlamingoImpersonation,
  type FlamingoSession,
} from "@/bouncer.ts";
import { readServerFnSession } from "./session.server.ts";

export interface PublicSessionUser {
  userId: string;
  orgId: string;
  bouncerSub: string;
  issuer: string;
  name: string | null;
  username: string | null;
  roles: string[];
  permissions: string[];
  bouncerOrgId: string | null;
  orgName: string | null;
  superadmin: boolean;
  sessionId: string | null;
  impersonating: FlamingoImpersonation | null;
}

/** The parts of a session the browser may see. */
export function toPublicSessionUser(session: FlamingoSession): PublicSessionUser {
  return {
    userId: session.userId,
    orgId: session.orgId,
    bouncerSub: session.bouncerSub,
    issuer: session.issuer,
    name: session.name,
    username: session.username,
    roles: session.roles,
    permissions: session.permissions,
    bouncerOrgId: session.bouncerOrgId,
    orgName: session.orgName,
    superadmin: session.appAdmin,
    sessionId: session.sessionId,
    impersonating: session.impersonating,
  };
}

export interface ConsoleDatabaseItem {
  id: string;
  name: string;
  ownerId: string | null;
  folderId: string | null;
  createdAt: string;
  hasSite: boolean;
  siteRoute: string | null;
  siteUpdatedAt: string | null;
  sitePreviewVersion: string | null;
  sitePreviewCached: boolean;
}

export interface ConsoleOverview {
  orgId: string;
  name: string;
  quota: {
    opsUsed: number;
    opsLimit: number;
  };
  databases: ConsoleDatabaseItem[];
  folders: DatabaseFolder[];
  /** Templates new databases can start from: the org's own plus featured public ones. */
  templates: DatabaseTemplateInfo[];
  /** Server timestamp (ms) when the overview was loaded, keeping relative views hydration-safe. */
  loadedAt: number;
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

export interface HomePageState {
  origin: string;
  bouncerIssuer: string;
  session: PublicSessionUser | null;
  overview: ConsoleOverview | null;
}

/** Lean home loader: local Workers RPC only (no Bouncer management calls on `/`). */
export const getHomeState = createServerFn({ method: "GET" }).handler(
  async (): Promise<HomePageState> => {
    const env = workerEnv as unknown as Env;
    const request = getRequest();
    const url = new URL(request.url);

    setResponseHeader("Cache-Control", "no-store");

    const session = await readServerFnSession(request, env);
    if (!session) {
      return {
        origin: url.origin,
        bouncerIssuer: getBouncerIssuerUrl(env),
        session: null,
        overview: null,
      };
    }

    const [rawOverviewResult, templates] = await Promise.all([
      env.ORG_DO.getByName(doNames.org(session.orgId)).getOverview(),
      listVisibleTemplates(env, session.orgId),
    ]);
    const rawOverview = rawOverviewResult as unknown as OrgOverview;

    const overview: ConsoleOverview | null = rawOverview
      ? {
          orgId: rawOverview.orgId,
          name: rawOverview.name,
          quota: {
            opsUsed: rawOverview.quota.opsUsed,
            opsLimit: rawOverview.quota.opsLimit,
          },
          databases: rawOverview.databases.map((db) => ({
            id: db.id,
            name: db.name,
            ownerId: db.ownerId,
            folderId: db.folderId ?? null,
            createdAt: db.createdAt,
            hasSite: Boolean(db.hasSite),
            siteRoute: db.siteRoute ?? null,
            siteUpdatedAt: db.siteUpdatedAt ?? null,
            sitePreviewVersion: db.sitePreviewVersion ?? null,
            sitePreviewCached: Boolean(db.sitePreviewCached),
          })),
          folders: rawOverview.folders ?? [],
          templates,
          loadedAt: Date.now(),
        }
      : null;

    return {
      origin: url.origin,
      bouncerIssuer: getBouncerIssuerUrl(env),
      session: toPublicSessionUser(session),
      overview,
    };
  },
);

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
  orgTheme: ResolvedOrgTheme | null;
}

export const getConsoleState = createServerFn({ method: "GET" }).handler(
  async (): Promise<ConsolePageState> => {
    const env = workerEnv as unknown as Env;
    const request = getRequest();
    const url = new URL(request.url);

    setResponseHeader("Cache-Control", "no-store");

    const session = await readServerFnSession(request, env);
    if (!session) {
      return {
        origin: url.origin,
        bouncerIssuer: getBouncerIssuerUrl(env),
        session: null,
        overview: null,
        bouncerClients: [],
        bouncerOrgs: [],
        orgMembers: [],
        orgInvitations: [],
        orgTheme: null,
      };
    }

    const orgStub = env.ORG_DO.getByName(doNames.org(session.orgId));
    const [
      rawOverviewResult,
      rawOrgTheme,
      templates,
      bouncerClientsRes,
      bouncerOrgsRes,
      orgMembersRes,
      orgInvitesRes,
    ] = await Promise.all([
      orgStub.getOverview(),
      orgStub.getOrgTheme() as Promise<OrgThemeRecord | null>,
      listVisibleTemplates(env, session.orgId),
      listBouncerClients(env, url.origin, session),
      listBouncerOrgs(env, url.origin, session),
      listBouncerOrgMembers(env, url.origin, session),
      listBouncerOrgInvitations(env, url.origin, session),
    ]);
    const rawOverview = rawOverviewResult as unknown as OrgOverview;

    const overview: ConsoleOverview | null = rawOverview
      ? {
          orgId: rawOverview.orgId,
          name: rawOverview.name,
          quota: {
            opsUsed: rawOverview.quota.opsUsed,
            opsLimit: rawOverview.quota.opsLimit,
          },
          databases: rawOverview.databases.map((db) => ({
            id: db.id,
            name: db.name,
            ownerId: db.ownerId,
            folderId: db.folderId ?? null,
            createdAt: db.createdAt,
            hasSite: Boolean(db.hasSite),
            siteRoute: db.siteRoute ?? null,
            siteUpdatedAt: db.siteUpdatedAt ?? null,
            sitePreviewVersion: db.sitePreviewVersion ?? null,
            sitePreviewCached: Boolean(db.sitePreviewCached),
          })),
          folders: rawOverview.folders ?? [],
          templates,
          loadedAt: Date.now(),
        }
      : null;

    return {
      origin: url.origin,
      bouncerIssuer: getBouncerIssuerUrl(env),
      session: toPublicSessionUser(session),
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
      orgTheme: resolveOrgTheme(rawOrgTheme),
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

    const session = await readServerFnSession(request, env);

    return {
      orgId: params.get("org_id") ?? session?.orgId ?? "",
      clientId: params.get("client_id") ?? "",
      redirectUri: params.get("redirect_uri") ?? "",
      state: params.get("state") ?? "",
      scope: params.get("scope") ?? "org:read data:read data:write",
      codeChallenge: params.get("code_challenge") ?? "",
      codeChallengeMethod: params.get("code_challenge_method") ?? "S256",
      loginUrl: `/auth/login?return_to=${encodeURIComponent(url.pathname + url.search)}`,
      session: session ? toPublicSessionUser(session) : null,
    };
  },
);
