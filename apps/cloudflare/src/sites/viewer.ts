import { doNames, FlamingoError, toFlamingoError, type AuthContext } from "@flamingo/protocol";
import type { Env } from "../env.ts";
import { resolveAuthContext, resolveAuthFromBouncerSession } from "../auth.ts";
import { readBouncerSession, type FlamingoSession } from "../bouncer.ts";
import { bearerTokenFrom, isSameOriginRequest } from "../http.ts";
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
  scope: { orgId: string; databaseId: string; sessionId?: string },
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
 * {@link siteViewerAuth} for a request; a bearer token, when sent, authenticates instead of the
 * cookie. With `refresh: true` the response must carry `setCookie` (see `readBouncerSession`),
 * including when auth fails with `setCookie` attached on `SiteViewerAuthFailure`.
 */
export async function resolveSiteViewer(
  env: Env,
  request: Request,
  scope: { orgId: string; databaseId: string; sessionId?: string },
  options: { refresh: boolean } = { refresh: false },
): Promise<{ auth: AuthContext; session: FlamingoSession | null; setCookie: string[]; previewHideChrome?: boolean }> {
  const bearer = bearerTokenFrom(request);
  if (bearer) {
    const auth = await resolveAuthContext(env, {
      ...scope,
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
  const { session, setCookie } = sameOrigin
    ? await readBouncerSession(request, env, options)
    : { session: null, setCookie: [] };
  try {
    return { auth: await siteViewerAuth(env, session, scope), session, setCookie };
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
 * Database roles are left for the DatabaseDO to read fresh.
 */
export async function currentSiteAuth(env: Env, snapshot: AuthContext, databaseId: string): Promise<AuthContext> {
  if (!snapshot.uid || (snapshot.principalType as string) === "anonymous") {
    throw new FlamingoError("UNAUTHENTICATED", "Sign in as a member of this organization to access this site.");
  }
  if (snapshot.principalType === "service") {
    return { ...snapshot, dbRoles: [], session: null };
  }
  const member = await env.MEMBER_DO.getByName(doNames.member(snapshot.orgId, snapshot.uid)).getMemberContext();
  if (!member) {
    throw new FlamingoError("FORBIDDEN_SCOPE", "You are no longer a member of this organization.");
  }
  if (!member.dbGrants.includes("*") && !member.dbGrants.includes(databaseId)) {
    throw new FlamingoError("FORBIDDEN_SCOPE", `Principal '${snapshot.uid}' lacks access grant for database '${databaseId}'.`, {
      details: { databaseId },
    });
  }
  return {
    ...snapshot,
    member: { id: member.id, roles: [...member.roles], dbGrants: [...member.dbGrants] },
    dbRoles: [],
    session: snapshot.session ? await currentSession(env, snapshot, member.roles, databaseId) : null,
  };
}

/** The viewer's AgentSession if it still exists and still includes them, else `null`. */
async function currentSession(
  env: Env,
  snapshot: AuthContext,
  memberRoles: string[],
  databaseId: string,
): Promise<AuthContext["session"]> {
  const db = env.DATABASE_DO.getByName(doNames.database(snapshot.orgId, databaseId));
  const dbRoles = await db.getPrincipalRoles(snapshot.uid!);
  const isAdmin =
    snapshot.principalType === "service" ||
    memberRoles.includes("admin") ||
    dbRoles.includes("owner") ||
    dbRoles.includes("developer");
  try {
    return await db.resolveSessionForCaller(snapshot.session!.id, snapshot.uid, isAdmin);
  } catch (err) {
    const flg = toFlamingoError(err);
    if (flg.code === "NOT_FOUND" || flg.code === "SESSION_FORBIDDEN") return null;
    throw err;
  }
}
