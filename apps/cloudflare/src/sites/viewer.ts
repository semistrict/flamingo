import {
  EMBED_CREDENTIAL_HEADER,
  doNames,
  FlamingoError,
  toFlamingoError,
  type AuthContext,
  type AuthRoleSimulation,
  type BrowserRoleInfo,
  type PreviewRoleUserInput,
} from "@flamingo/protocol";
import { getEffectiveRoles, isDatabaseOwner } from "@flamingo/core";
import type { Env } from "../env.ts";
import { assertDatabaseGrant, currentMembership, databaseRoles, resolveAuthContext, resolveAuthFromBouncerSession } from "../auth.ts";
import type { BrowserSession, FlamingoSession } from "../bouncer.ts";
import { readSignInSession, SignInSessionError, type ReadSessionOptions } from "../sign-in/index.ts";
import { resolveEmbedAuth } from "../embed/grants.ts";
import { bearerTokenFrom, isSameOriginRequest } from "../http.ts";
import { assertDatabaseOwner } from "../site-catalog.ts";
import { readSitePreviewToken, sitePreviewCookieFrom } from "./preview-token.ts";

export function viewerDisplayNameFromAuth(auth: AuthContext, explicitName?: string | null): string | null {
  if (explicitName && explicitName.trim()) return explicitName.trim();
  const claimName =
    (typeof auth.claims?.name === "string" && auth.claims.name.trim()) ||
    (typeof auth.claims?.preferred_username === "string" && auth.claims.preferred_username.trim()) ||
    (typeof auth.claims?.email === "string" && auth.claims.email.trim()) ||
    null;
  if (claimName) return claimName;
  if (auth.agent?.name && auth.agent.name.trim()) return auth.agent.name.trim();
  return null;
}

/** Resolve a hosted site viewer's display name (claims, session, or UserDO fallback) so previews match `$actor`. */
export async function resolveViewerName(
  env: Env,
  auth: AuthContext,
  explicitName?: string | null,
): Promise<string | null> {
  const immediate = viewerDisplayNameFromAuth(auth, explicitName);
  if (immediate) return immediate;
  if (auth.uid && auth.principalType === "user") {
    const user = await env.USER_DO.getByName(doNames.user(auth.uid))
      .getUser()
      .catch(() => null);
    const fromUser = user?.displayName?.trim() || user?.email?.trim() || null;
    if (fromUser) return fromUser;
  }
  return null;
}

/**
 * Who a hosted site's visitor is inside the site's database: must be a signed-in member of the
 * site's organization. Unauthenticated visitors and users signed in to another organization are
 * always rejected — nothing in a database can be made accessible outside its organization.
 */
export async function siteViewerAuth(
  env: Env,
  session: FlamingoSession | null,
  scope: { orgId: string; databaseId: string; sessionId?: string; skipDatabaseRoles?: boolean },
): Promise<AuthContext> {
  if (!session) {
    throw new FlamingoError("UNAUTHENTICATED", "Sign in as a member of this organization to access this site.", {
      hint: "Sign in at /auth/login or pass an Authorization: Bearer token for this organization.",
    });
  }
  if (session.orgId !== scope.orgId) {
    throw new FlamingoError(
      "ORG_MISMATCH",
      "Your active organization does not match this site's organization.",
      {
        hint: "Switch to the organization that owns this database in Flamingo Console, or sign in with an account in that organization.",
      },
    );
  }
  return resolveAuthFromBouncerSession(env, session, scope);
}

export async function resolveSitePreviewCookie(
  env: Env,
  rawToken: string | null | undefined,
  scope: { orgId: string; databaseId: string },
): Promise<{ auth: AuthContext; hideChrome: boolean } | null> {
  const preview = await readSitePreviewToken(env, rawToken, scope);
  if (!preview) return null;
  const auth = await currentSiteAuth(env, preview.auth, scope.databaseId);
  return { auth, hideChrome: preview.hideChrome };
}

/**
 * {@link siteViewerAuth} for a request; an embedded page's credential or a bearer token, when sent,
 * authenticates instead of the cookie. Unless `refresh` is `false` the response must carry `setCookie` (see `readBouncerSession`),
 * including when auth fails with `setCookie` attached on `SiteViewerAuthFailure`.
 */
export async function resolveSiteViewer(
  env: Env,
  request: Request,
  scope: { orgId: string; databaseId: string; sessionId?: string },
  options: {
    refresh: ReadSessionOptions["refresh"];
    skipDatabaseRoles?: boolean;
    preloadedSession?: Promise<BrowserSession>;
  } = { refresh: false },
): Promise<{ auth: AuthContext; session: FlamingoSession | null; setCookie: string[]; previewHideChrome?: boolean }> {
  const embed = request.headers.get(EMBED_CREDENTIAL_HEADER);
  if (embed !== null) {
    return { auth: await resolveEmbedAuth(env, embed, scope), session: null, setCookie: [] };
  }
  const bearer = bearerTokenFrom(request);
  if (bearer) {
    const auth = await resolveAuthContext(env, {
      ...scope,
      skipDatabaseRoles: options.skipDatabaseRoles,
      token: bearer,
      origin: new URL(request.url).origin,
    });
    return { auth, session: null, setCookie: [] };
  }
  const sameOrigin = isSameOriginRequest(request, new URL(request.url));
  if (sameOrigin) {
    const preview = await resolveSitePreviewCookie(env, sitePreviewCookieFrom(request), scope);
    if (preview) {
      return { auth: preview.auth, session: null, setCookie: [], previewHideChrome: preview.hideChrome };
    }
  }
  // A cross-site request (e.g. a form post from another site) must not carry the viewer's authority.
  let session: FlamingoSession | null = null;
  let setCookie: string[] = [];
  if (sameOrigin) {
    try {
      ({ session, setCookie } = await (options.preloadedSession ?? readSignInSession(request, env, options)));
    } catch (err) {
      if (err instanceof SignInSessionError && err.setCookie.length > 0) {
        throw new SiteViewerAuthError(toFlamingoError(err.cause), err.setCookie);
      }
      throw err;
    }
  }
  try {
    return {
      auth: await siteViewerAuth(env, session, { ...scope, skipDatabaseRoles: options.skipDatabaseRoles }),
      session,
      setCookie,
    };
  } catch (err) {
    if (setCookie.length > 0) {
      throw new SiteViewerAuthError(toFlamingoError(err), setCookie);
    }
    throw err;
  }
}

/** Carries refreshed/cleared session cookies when {@link resolveSiteViewer} rejects an unauthenticated or wrong-org viewer. */
export class SiteViewerAuthError extends Error {
  constructor(
    readonly error: FlamingoError,
    readonly setCookie: string[],
  ) {
    super(error.message);
  }
}

/**
 * Re-check a viewer captured earlier (in a sandbox token or preview cookie) against their current
 * membership: someone removed from the organization or from this database loses access immediately.
 * Database roles are left for the DatabaseDO to read fresh, except when a server-verified
 * `roleSimulation` is active (in which case the real authorizing owner is re-verified).
 */
export async function currentSiteAuth(env: Env, snapshot: AuthContext, databaseId: string): Promise<AuthContext> {
  if (!snapshot.uid || (snapshot.principalType as string) === "anonymous") {
    throw new FlamingoError("UNAUTHENTICATED", "Sign in as a member of this organization to access this site.");
  }
  if (snapshot.expiresAt != null && snapshot.expiresAt <= Date.now()) {
    throw new FlamingoError("TOKEN_EXPIRED", "Preview authentication token has expired.");
  }
  if (snapshot.roleSimulation) {
    const actorUid = snapshot.roleSimulation.authorizedByUid;
    if (!actorUid) {
      throw new FlamingoError("FORBIDDEN_SCOPE", "Invalid role simulation token.");
    }
    const actorType = snapshot.roleSimulation.authorizedByPrincipalType ?? "user";
    if (actorType !== "service") {
      const actor = await currentMembership(env, {
        ...snapshot, principalType: actorType, uid: actorUid, roleSimulation: undefined, enforceRules: false,
      });
      await assertDatabaseOwner(env, actor, databaseId, "simulate database roles");
    }
    return {
      ...snapshot,
      member: { id: `mem_${snapshot.orgId}:${snapshot.uid}`, roles: [], siteGrants: [databaseId] },
      siteRoles: [...snapshot.roleSimulation.roles],
      session: null,
    };
  }
  if (snapshot.principalType === "service") {
    return { ...snapshot, siteRoles: [], session: null };
  }
  const auth = await currentMembership(env, snapshot);
  assertDatabaseGrant(auth, databaseId);
  if (auth.isGuest || auth.session) auth.siteRoles = await databaseRoles(env, auth, databaseId);
  if (auth.session) auth.session = await currentSession(env, auth, databaseId);
  return auth;
}

/**
 * Resolve the effective `AuthContext` and `BrowserRoleInfo` for a preview or interactive browser
 * session:
 * - By default (no `asRoles` / `asUser`), acts as the logged-in caller with their real roles.
 * - When `asRoles` or `asUser` is provided, requires the logged-in caller to hold the site's
 *   `owner` role (or org `admin` / `service`), and constructs a server-sealed
 *   `roleSimulation` auth context so Security Rules, `site.info().viewer`, and `$actor` behave
 *   identically to a real user holding those roles.
 */
export async function resolvePreviewAuth(
  env: Env,
  callerAuth: AuthContext,
  databaseId: string | undefined,
  override?: { asRoles?: string[]; asUser?: PreviewRoleUserInput },
): Promise<{ auth: AuthContext; roleInfo: BrowserRoleInfo }> {
  const wantsSimulation = override?.asRoles !== undefined || override?.asUser !== undefined;

  if (!wantsSimulation) {
    let hydrated = callerAuth;
    if (databaseId) {
      const siteRoles = await databaseRoles(env, callerAuth, databaseId);
      hydrated = { ...callerAuth, siteRoles };
    }
    const displayName = await resolveViewerName(env, hydrated);
    return {
      auth: hydrated,
      roleInfo: {
        simulated: false,
        uid: hydrated.uid,
        displayName,
        principalType: hydrated.principalType,
        roles: getEffectiveRoles(hydrated),
        isOwner: isDatabaseOwner(hydrated),
      },
    };
  }

  if (!databaseId) {
    throw new FlamingoError(
      "INVALID_QUERY",
      "'asRoles' and 'asUser' require a 'databaseId' because roles are scoped to a database.",
      { hint: "Pass databaseId alongside asRoles/asUser, or omit role overrides for standalone HTML previews." },
    );
  }
  if (!callerAuth.uid) {
    throw new FlamingoError("UNAUTHENTICATED", "Sign in to preview or test a database as other roles.");
  }

  await assertDatabaseOwner(env, callerAuth, databaseId, "preview or interact as other roles");

  // Default to ["member"] when simulating another user without explicit roles so owner privileges never leak.
  const rawRoles = override.asRoles ?? ["member"];
  const cleanRoles = [...new Set(rawRoles.map((r) => r.trim()).filter(Boolean))];
  const simUid = override.asUser?.uid?.trim() || callerAuth.uid;
  const simPrincipalType =
    override.asUser?.principalType ??
    (override.asUser?.uid ? "user" : callerAuth.principalType === "service" ? "user" : callerAuth.principalType);
  const simDisplayName =
    override.asUser?.displayName?.trim() ||
    (override.asUser?.uid ? null : await resolveViewerName(env, callerAuth));

  const roleSimulation: AuthRoleSimulation = {
    roles: cleanRoles,
    ...(override.asUser?.uid ? { uid: simUid } : {}),
    ...(simDisplayName ? { displayName: simDisplayName } : {}),
    ...(override.asUser?.principalType ? { principalType: override.asUser.principalType } : {}),
    authorizedByUid: callerAuth.uid,
    authorizedByPrincipalType: callerAuth.principalType,
  };

  const simClaims: Record<string, unknown> = override.asUser?.uid
    ? simDisplayName
      ? { name: simDisplayName }
      : {}
    : simDisplayName
      ? { ...callerAuth.claims, name: simDisplayName }
      : { ...callerAuth.claims };

  const simulatedAuth: AuthContext = {
    orgId: callerAuth.orgId,
    principalType: simPrincipalType,
    uid: simUid,
    issuer: callerAuth.issuer,
    member: { id: `mem_${callerAuth.orgId}:${simUid}`, roles: [], siteGrants: [databaseId] },
    siteRoles: cleanRoles,
    agent:
      simPrincipalType === "agent"
        ? {
            id: simUid,
            kind: "runtime",
            scopes: callerAuth.scopes,
            ...(simDisplayName ? { name: simDisplayName } : {}),
          }
        : null,
    actorAgent: null,
    session: null,
    claims: simClaims,
    scopes: callerAuth.scopes,
    ...(callerAuth.expiresAt !== undefined ? { expiresAt: callerAuth.expiresAt } : {}),
    roleSimulation,
  };

  return {
    auth: simulatedAuth,
    roleInfo: {
      simulated: true,
      uid: simulatedAuth.uid,
      displayName: simDisplayName,
      principalType: simulatedAuth.principalType,
      roles: getEffectiveRoles(simulatedAuth),
      isOwner: isDatabaseOwner(simulatedAuth),
    },
  };
}

/** Stable IndexedDB cache partition key when role simulation is active. */
export function shellCachePartition(auth: AuthContext): string | undefined {
  if (!auth.roleSimulation) return undefined;
  return `sim:${auth.uid ?? "anon"}:${auth.roleSimulation.roles.join(",")}`;
}

/** The viewer's AgentSession if it still exists and still includes them, else `null`. */
async function currentSession(
  env: Env,
  snapshot: AuthContext,
  databaseId: string,
): Promise<AuthContext["session"]> {
  const db = env.DATABASE_DO.getByName(doNames.site(snapshot.orgId, databaseId));
  const isAdmin = isDatabaseOwner(snapshot);
  try {
    return await db.resolveSessionForCaller(snapshot.session!.id, snapshot.uid, isAdmin);
  } catch (err) {
    const flg = toFlamingoError(err);
    if (flg.code === "NOT_FOUND" || flg.code === "SESSION_FORBIDDEN") return null;
    throw err;
  }
}
