import { createServerFn } from "@tanstack/react-start";
import { getRequest, setResponseHeader } from "@tanstack/react-start/server";
import {
  doNames,
  resolveOrgTheme,
  type AuditActor,
  type DatabaseFolder,
  type DatabaseSurface,
  type DatabaseTemplateInfo,
  type InboxFilter,
  type InboxQueryResponse,
  type MemberDatabaseState,
  type MemberWorkspaceState,
  type OrgOverview,
  type OrgThemeRecord,
  type ResolvedOrgTheme,
  type Team,
} from "@flamingo/protocol";
import {
  resolveOrgMembersForSession,
  type ResolvedOrgMember,
} from "@/api/console-databases-api.ts";
import { mergeVisibleTemplates } from "@/templates.ts";
import {
  getBouncerClient,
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
import {
  isCanonicalSettingsSection,
  resolveSettingsSection,
  settingsSectionLoaderPlan,
  type SettingsSection,
} from "@/components/console-ux-helpers.ts";
import type { Env } from "@/env.ts";
import { normalizeSubdomainBase, resolveDatabaseSiteUrl } from "@/lib/site-url.ts";
import { serverFnEnv } from "./env.server.ts";
import { readServerFnSession, resolveServerFnAuth } from "./session.server.ts";

export type ConsoleSettingsSection = SettingsSection | "teams";
export type { ResolvedOrgMember };

export function isCanonicalConsoleSettingsSection(
  raw: string | undefined | null,
): raw is ConsoleSettingsSection {
  return raw === "teams" || isCanonicalSettingsSection(raw);
}

export function resolveConsoleSettingsSection(
  raw: string | undefined | null,
): ConsoleSettingsSection | null {
  if (raw?.trim() === "teams") return "teams";
  return resolveSettingsSection(raw);
}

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
  slug: string | null;
  ownerId: string | null;
  folderId: string | null;
  createdAt: string;
  updatedAt: string | null;
  lastEditedBy: AuditActor | null;
  lastEditSummary: string | null;
  hasSite: boolean;
  siteRoute: string | null;
  siteUrl: string | null;
  siteUpdatedAt: string | null;
  sitePreviewVersion: string | null;
  sitePreviewCached: boolean;
  starred: boolean;
  starredAt: string | null;
  lastOpenedAt: string | null;
  lastOpenedSurface: DatabaseSurface | null;
  openCount: number;
  lastEditedByMeAt: string | null;
  muted: boolean;
}

export interface ConsoleOverview {
  orgId: string;
  name: string;
  orgSlug: string | null;
  siteSubdomainBase: string | null;
  quota: {
    opsUsed: number;
    opsLimit: number;
  };
  databases: ConsoleDatabaseItem[];
  folders: DatabaseFolder[];
  /** Templates new databases can start from: the org's own plus featured public ones. */
  templates: DatabaseTemplateInfo[];
  /** Current user's unread inbox event count in this org. */
  unreadInboxCount: number;
  /** Latest inbox sequence number for live watching. */
  inboxLastSeq: number;
  /** Initial `OrgDO` event hub sequence cursor for gap-free live watching after SSR. */
  orgEventsSeq?: number;
  /** Initial `OrgDO` event hub epoch paired with `orgEventsSeq`. */
  orgEventsEpoch?: string;
  /** Server timestamp (ms) when the overview was loaded, keeping relative views hydration-safe. */
  loadedAt: number;
  /** Whether the signed-in user holds the organization admin role. */
  isOrgAdmin: boolean;
  /** Whether the signed-in user is a guest in this organization. */
  isGuest: boolean;
}

function buildConsoleOverview(
  rawOverview: OrgOverview | null,
  templates: DatabaseTemplateInfo[],
  workspace: MemberWorkspaceState | null,
  siteCtx: { env: Pick<Env, "SITE_SUBDOMAIN_BASE" | "PUBLIC_ORIGIN">; origin: string },
  access?: { isOrgAdmin: boolean; isGuest: boolean },
): ConsoleOverview | null {
  if (!rawOverview) return null;
  const byDbId = new Map<string, MemberDatabaseState>(
    (workspace?.databases ?? []).map((entry) => [entry.databaseId, entry]),
  );
  const orgSlug = rawOverview.orgSlug ?? null;
  const siteSubdomainBase = normalizeSubdomainBase(siteCtx.env.SITE_SUBDOMAIN_BASE);
  return {
    orgId: rawOverview.orgId,
    name: rawOverview.name,
    orgSlug,
    siteSubdomainBase,
    quota: {
      opsUsed: rawOverview.quota.opsUsed,
      opsLimit: rawOverview.quota.opsLimit,
    },
    databases: rawOverview.databases.map((db) => {
      const m = byDbId.get(db.id);
      const slug = db.slug ?? null;
      const hasSite = Boolean(db.hasSite);
      const siteRoute = db.siteRoute ?? null;
      const siteUrl = resolveDatabaseSiteUrl({
        origin: siteCtx.origin,
        subdomainBase: siteSubdomainBase,
        orgId: rawOverview.orgId,
        orgSlug,
        databaseId: db.id,
        databaseSlug: slug,
        siteRoute,
        hasSite,
      });
      return {
        id: db.id,
        name: db.name,
        slug,
        ownerId: db.ownerId,
        folderId: db.folderId ?? null,
        createdAt: db.createdAt,
        updatedAt: db.updatedAt ?? db.siteUpdatedAt ?? db.createdAt,
        lastEditedBy: db.lastEditedBy ?? null,
        lastEditSummary: db.lastEditSummary ?? null,
        hasSite,
        siteRoute,
        siteUrl,
        siteUpdatedAt: db.siteUpdatedAt ?? null,
        sitePreviewVersion: db.sitePreviewVersion ?? null,
        sitePreviewCached: Boolean(db.sitePreviewCached),
        starred: Boolean(m?.starred),
        starredAt: m?.starredAt ?? null,
        lastOpenedAt: m?.lastOpenedAt ?? null,
        lastOpenedSurface: m?.lastOpenedSurface ?? null,
        openCount: m?.openCount ?? 0,
        lastEditedByMeAt: m?.lastEditedAt ?? null,
        muted: Boolean(m?.muted),
      };
    }),
    folders: rawOverview.folders ?? [],
    templates,
    unreadInboxCount: workspace?.unreadCount ?? 0,
    inboxLastSeq: workspace?.inboxLastSeq ?? 0,
    ...(typeof rawOverview.eventsSeq === "number" ? { orgEventsSeq: rawOverview.eventsSeq } : {}),
    ...(typeof rawOverview.eventsEpoch === "string" ? { orgEventsEpoch: rawOverview.eventsEpoch } : {}),
    loadedAt: Date.now(),
    isOrgAdmin: Boolean(access?.isOrgAdmin),
    isGuest: Boolean(access?.isGuest),
  };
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
    const env = serverFnEnv();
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

    const auth = resolveServerFnAuth(request, env, session);
    const [caller, rawOverviewResult, workspace] = await Promise.all([
      auth,
      auth.then((c) => env.ORG_DO.getByName(doNames.org(session.orgId)).getOverview(c)),
      env.MEMBER_DO.getByName(doNames.member(session.orgId, session.userId))
        .getWorkspaceState()
        .catch(() => null),
    ]);
    const rawOverview = rawOverviewResult as unknown as OrgOverview | null;
    const templates = caller.isGuest
      ? []
      : await mergeVisibleTemplates(env, rawOverview?.templates ?? []);
    const overview = buildConsoleOverview(
      rawOverview,
      templates,
      workspace,
      { env, origin: url.origin },
      {
        isOrgAdmin: Boolean(!caller.isGuest && caller.member?.roles.includes("admin")),
        isGuest: Boolean(caller.isGuest),
      },
    );

    return {
      origin: url.origin,
      bouncerIssuer: getBouncerIssuerUrl(env),
      session: toPublicSessionUser(session),
      overview,
    };
  },
);

export type InitialInboxState = InboxQueryResponse & {
  filter: InboxFilter;
};

/**
 * SSR preload for `/inbox`: shares the deduplicated per-request session verification and fetches
 * the default inbox view (`"unread"` when unread > 0, else `"all"`) in a single MemberDO RPC.
 */
export const getInitialInboxState = createServerFn({ method: "GET" }).handler(
  async (): Promise<InitialInboxState | null> => {
    const env = serverFnEnv();
    const request = getRequest();
    setResponseHeader("Cache-Control", "no-store");

    const session = await readServerFnSession(request, env);
    if (!session) return null;

    return env.MEMBER_DO.getByName(doNames.member(session.orgId, session.userId))
      .listInitialInbox(40)
      .catch(() => null);
  },
);

export interface SettingsBaseState {
  origin: string;
  bouncerIssuer: string;
  session: PublicSessionUser | null;
  overview: ConsoleOverview | null;
}

/**
 * Shared Settings layout loader: local Workers RPC only (no Bouncer management calls
 * and no unused template listing). Section-specific data is loaded per route below.
 */
export const getSettingsBaseState = createServerFn({ method: "GET" }).handler(
  async (): Promise<SettingsBaseState> => {
    const env = serverFnEnv();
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

    const auth = resolveServerFnAuth(request, env, session);
    const [caller, rawOverviewResult, workspace] = await Promise.all([
      auth,
      auth.then((c) => env.ORG_DO.getByName(doNames.org(session.orgId)).getOverview(c)),
      env.MEMBER_DO.getByName(doNames.member(session.orgId, session.userId))
        .getWorkspaceState()
        .catch(() => null),
    ]);
    const rawOverview = rawOverviewResult as unknown as OrgOverview | null;
    const overview = buildConsoleOverview(
      rawOverview,
      [],
      workspace,
      { env, origin: url.origin },
      {
        isOrgAdmin: Boolean(!caller.isGuest && caller.member?.roles.includes("admin")),
        isGuest: Boolean(caller.isGuest),
      },
    );

    return {
      origin: url.origin,
      bouncerIssuer: getBouncerIssuerUrl(env),
      session: toPublicSessionUser(session),
      overview,
    };
  },
);

export interface SettingsSectionState {
  section: ConsoleSettingsSection;
  bouncerClients: ConsoleBouncerClient[];
  bouncerClientsError?: string;
  bouncerOrgs: BouncerOrgItem[];
  orgMembers: BouncerOrgMemberItem[];
  orgInvitations: BouncerOrgInvitationItem[];
  orgTheme: ResolvedOrgTheme | null;
  teams: Team[];
  resolvedMembers: ResolvedOrgMember[];
  isGuest?: boolean;
}

export function emptySettingsSectionState(section: ConsoleSettingsSection): SettingsSectionState {
  return {
    section,
    bouncerClients: [],
    bouncerOrgs: [],
    orgMembers: [],
    orgInvitations: [],
    orgTheme: null,
    teams: [],
    resolvedMembers: [],
  };
}

/**
 * Route-scoped Settings section loader: fetches ONLY the backend resources required
 * by the active section so fast routes like `/settings/connections` and
 * `/settings/appearance` avoid unrelated Bouncer management calls.
 */
export const getSettingsSectionState = createServerFn({ method: "GET" })
  .validator((input: { section: ConsoleSettingsSection }) => {
    const resolved = resolveConsoleSettingsSection(input?.section) ?? "general";
    return { section: resolved };
  })
  .handler(async ({ data }): Promise<SettingsSectionState> => {
    const section = data.section;
    setResponseHeader("Cache-Control", "no-store");

    if (section === "teams") {
      const env = serverFnEnv();
      const request = getRequest();
      const url = new URL(request.url);
      const session = await readServerFnSession(request, env);
      if (!session) {
        return emptySettingsSectionState(section);
      }
      const auth = await resolveServerFnAuth(request, env, session);
      if (auth.isGuest) {
        return { ...emptySettingsSectionState(section), isGuest: true };
      }
      const orgStub = env.ORG_DO.getByName(doNames.org(session.orgId));
      const [teams, resolvedMembers] = await Promise.all([
        orgStub.listTeams(),
        resolveOrgMembersForSession(env, url.origin, session),
      ]);
      return {
        ...emptySettingsSectionState(section),
        teams,
        resolvedMembers,
      };
    }

    const plan = settingsSectionLoaderPlan(section);

    if (
      !plan.fetchBouncerOrgs &&
      !plan.fetchOrgMembers &&
      !plan.fetchOrgInvitations &&
      !plan.fetchBouncerClients &&
      !plan.fetchOrgTheme
    ) {
      return emptySettingsSectionState(section);
    }

    const env = serverFnEnv();
    const request = getRequest();
    const url = new URL(request.url);
    const session = await readServerFnSession(request, env);
    if (!session) {
      return emptySettingsSectionState(section);
    }

    const auth = await resolveServerFnAuth(request, env, session);
    if (auth.isGuest) return { ...emptySettingsSectionState(section), isGuest: true };
    const orgStub = env.ORG_DO.getByName(doNames.org(session.orgId));

    const [rawOrgTheme, bouncerClientsRes, bouncerOrgsRes, orgMembersRes, orgInvitesRes] =
      await Promise.all([
        plan.fetchOrgTheme
          ? (orgStub.getOrgTheme() as Promise<OrgThemeRecord | null>)
          : Promise.resolve(null),
        plan.fetchBouncerClients
          ? listBouncerClients(env, url.origin, session)
          : Promise.resolve(null),
        plan.fetchBouncerOrgs ? listBouncerOrgs(env, url.origin, session) : Promise.resolve(null),
        plan.fetchOrgMembers
          ? listBouncerOrgMembers(env, url.origin, session)
          : Promise.resolve(null),
        plan.fetchOrgInvitations
          ? listBouncerOrgInvitations(env, url.origin, session)
          : Promise.resolve(null),
      ]);

    return {
      section,
      bouncerClients: bouncerClientsRes
        ? bouncerClientsRes.clients.map((c) => ({
            client_id: c.client_id,
            client_name: c.client_name,
            client_type: c.client_type,
            org_id: c.org_id ?? null,
            scopes: c.scopes,
            scope: c.scope,
            agent_name: c.agent_name ?? null,
            agent_kind: c.agent_kind ?? null,
          }))
        : [],
      bouncerClientsError: bouncerClientsRes?.error,
      bouncerOrgs: bouncerOrgsRes?.orgs ?? [],
      orgMembers: orgMembersRes?.members ?? [],
      orgInvitations: orgInvitesRes?.invitations ?? [],
      orgTheme: plan.fetchOrgTheme ? resolveOrgTheme(rawOrgTheme) : null,
      teams: [],
      resolvedMembers: [],
    };
  });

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
    const env = serverFnEnv();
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

/**
 * Lightweight optional viewer session ID lookup for public routes (such as `/docs`) so
 * authenticated actions can send `X-Flamingo-Session-Id` for the cross-tab session guard
 * with zero Durable Object or Bouncer calls when signed out.
 */
export const getOptionalSessionId = createServerFn({ method: "GET" }).handler(
  async (): Promise<string | null> => {
    const request = getRequest();
    const cookieHeader = request.headers.get("cookie") ?? "";
    if (!cookieHeader.includes("bouncer_session=")) return null;
    setResponseHeader("Cache-Control", "no-store");
    try {
      const env = serverFnEnv();
      const { user, sessionId } = await getBouncerClient(
        env,
        new URL(request.url).origin,
      ).getSession(request, { refresh: false });
      return user ? (sessionId ?? null) : null;
    } catch {
      return null;
    }
  },
);
