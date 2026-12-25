import { createServerFn } from "@tanstack/react-start";
import { appendResponseHeader, getRequest, setResponseHeader } from "@tanstack/react-start/server";
import {
  doNames,
  type InboxFilter,
  type InboxQueryResponse,
  type SiteTemplate,
} from "@flamingo/protocol";
import { TEMPLATES } from "@flamingo/templates";
import type { ResolvedOrgMember } from "@/api/console-databases-api.ts";
import type { FlamingoImpersonation, FlamingoSession } from "@/bouncer.ts";
import {
  getPublicSignInInfo,
  getSignInProvider,
  type PublicSignInInfo,
} from "@/sign-in/index.ts";
import {
  isCanonicalSettingsSection,
  resolveSettingsSection,
  settingsSectionLoaderPlan,
} from "@/components/console-ux-helpers.ts";
import {
  buildConsoleOverview,
  loadConsoleOverviewBundle,
  type ConsoleDatabaseItem,
  type ConsoleOverview,
} from "./console-overview-loader.ts";
import { serverFnEnv } from "./env.server.ts";
import { readServerFnSession, resolveServerFnAuth } from "./session.server.ts";
import {
  emptySettingsSectionState,
  loadSettingsSectionState,
  type ConsoleBouncerClient,
  type ConsoleSettingsSection,
  type SettingsSectionState,
} from "./settings-loader.ts";

export {
  emptySettingsSectionState,
  type ConsoleBouncerClient,
  type ConsoleDatabaseItem,
  type ConsoleOverview,
  type ConsoleSettingsSection,
  type PublicSignInInfo,
  type ResolvedOrgMember,
  type SettingsSectionState,
};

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

export interface LandingPageState {
  origin: string;
  signIn: PublicSignInInfo;
  signedIn: boolean;
}

/**
 * Lightweight landing loader for `/`: returns immediately with zero DO or provider calls when
 * no session cookie is present; verifies an active session so signed-in browsers redirect to `/console`.
 */
export const getLandingState = createServerFn({ method: "GET" }).handler(
  async (): Promise<LandingPageState> => {
    const env = serverFnEnv();
    const request = getRequest();
    const url = new URL(request.url);
    const origin = url.origin;
    const provider = getSignInProvider(env);
    const signIn = getPublicSignInInfo(env);

    if (env.EMULATOR?.readSession) {
      setResponseHeader("Cache-Control", "no-store");
      const { session } = await env.EMULATOR.readSession(request);
      return { origin, signIn, signedIn: Boolean(session) };
    }

    if (!provider.configured || !provider.hasSessionCookie(request)) {
      return { origin, signIn, signedIn: false };
    }

    setResponseHeader("Cache-Control", "no-store");
    try {
      const { session, setCookie } = await provider.readSession(request, env, { refresh: "if-expired" });
      if (setCookie.length > 0) appendResponseHeader("Set-Cookie", setCookie);
      return { origin, signIn, signedIn: Boolean(session) };
    } catch {
      return { origin, signIn, signedIn: false };
    }
  },
);

export interface HomePageState {
  origin: string;
  signIn: PublicSignInInfo;
  session: PublicSessionUser | null;
  overview: ConsoleOverview | null;
  /** What a new site can start from. */
  templates: SiteTemplate[];
}

/** Lean home loader: local Workers RPC only (no provider management calls on `/console`). */
export const getHomeState = createServerFn({ method: "GET" }).handler(
  async (): Promise<HomePageState> => {
    const env = serverFnEnv();
    const request = getRequest();
    const url = new URL(request.url);
    const signIn = getPublicSignInInfo(env);

    setResponseHeader("Cache-Control", "no-store");

    const session = await readServerFnSession(request, env);
    if (!session) {
      return {
        origin: url.origin,
        signIn,
        session: null,
        overview: null,
        templates: [],
      };
    }

    const bundle = await loadConsoleOverviewBundle({
      request,
      env,
      session,
      resolveAuth: resolveServerFnAuth,
    });
    const overview = buildConsoleOverview(
      bundle.rawOverview,
      bundle.workspace,
      { env, origin: url.origin },
      {
        isOrgAdmin: bundle.isOrgAdmin,
        isGuest: bundle.isGuest,
      },
    );

    return {
      origin: url.origin,
      signIn,
      session: toPublicSessionUser(session),
      overview,
      templates: TEMPLATES.map(({ name, title, description }) => ({ name, title, description })),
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
  signIn: PublicSignInInfo;
  session: PublicSessionUser | null;
  overview: ConsoleOverview | null;
}

/**
 * Shared Settings layout loader: local Workers RPC only (no provider management calls).
 * Section-specific data is loaded per route below.
 */
export const getSettingsBaseState = createServerFn({ method: "GET" }).handler(
  async (): Promise<SettingsBaseState> => {
    const env = serverFnEnv();
    const request = getRequest();
    const url = new URL(request.url);
    const signIn = getPublicSignInInfo(env);

    setResponseHeader("Cache-Control", "no-store");

    const session = await readServerFnSession(request, env);
    if (!session) {
      return {
        origin: url.origin,
        signIn,
        session: null,
        overview: null,
      };
    }

    const bundle = await loadConsoleOverviewBundle({
      request,
      env,
      session,
      resolveAuth: resolveServerFnAuth,
    });
    const overview = buildConsoleOverview(
      bundle.rawOverview,
      bundle.workspace,
      { env, origin: url.origin },
      {
        isOrgAdmin: bundle.isOrgAdmin,
        isGuest: bundle.isGuest,
      },
    );

    return {
      origin: url.origin,
      signIn,
      session: toPublicSessionUser(session),
      overview,
    };
  },
);

/**
 * Route-scoped Settings section loader: fetches ONLY the backend resources required
 * by the active section so fast routes like `/console/settings/connections` and
 * `/console/settings/appearance` avoid unrelated Bouncer management calls.
 */
export const getSettingsSectionState = createServerFn({ method: "GET" })
  .validator((input: { section: ConsoleSettingsSection }) => {
    const resolved = resolveConsoleSettingsSection(input?.section) ?? "general";
    return { section: resolved };
  })
  .handler(async ({ data }): Promise<SettingsSectionState> => {
    const section = data.section;
    setResponseHeader("Cache-Control", "no-store");

    if (section !== "teams") {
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
    }

    const env = serverFnEnv();
    const request = getRequest();
    const url = new URL(request.url);
    const session = await readServerFnSession(request, env);
    return loadSettingsSectionState({
      request,
      env,
      url,
      session,
      section,
      resolveAuth: resolveServerFnAuth,
    });
  });

/**
 * Lightweight optional viewer session ID lookup for public routes (such as `/docs`) so
 * authenticated actions can send `X-Flamingo-Session-Id` for the cross-tab session guard
 * with zero Durable Object or Bouncer calls when signed out.
 */
export const getOptionalSessionId = createServerFn({ method: "GET" }).handler(
  async (): Promise<string | null> => {
    const env = serverFnEnv();
    const request = getRequest();
    const provider = getSignInProvider(env);
    if (!provider.configured || !provider.hasSessionCookie(request)) return null;
    setResponseHeader("Cache-Control", "no-store");
    try {
      const { session } = await provider.readSession(request, env, { refresh: false });
      return session?.sessionId ?? null;
    } catch {
      return null;
    }
  },
);
