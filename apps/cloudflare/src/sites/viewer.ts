import { doNames, toFlamingoError, type AuthContext } from "@flamingo/protocol";
import type { Env } from "../env.ts";
import { resolveAuthContext, resolveAuthFromBouncerSession } from "../auth.ts";
import { readBouncerSession, type FlamingoSession } from "../bouncer.ts";
import { bearerTokenFrom, isSameOriginRequest } from "../http.ts";
import { readSitePreviewToken, sitePreviewCookieFrom } from "./preview-token.ts";

/**
 * Who a hosted site's visitor is inside the site's database: their browser session when it
 * belongs to the site's organization, otherwise anonymous (Security Rules decide what anonymous
 * visitors may do). Signing in to another organization does not make someone a member here.
 */
export async function siteViewerAuth(
  env: Env,
  session: FlamingoSession | null,
  scope: { tenantId: string; databaseId: string; sessionId?: string },
): Promise<AuthContext> {
  if (session && session.tenantId === scope.tenantId) {
    return resolveAuthFromBouncerSession(env, session, scope);
  }
  return resolveAuthContext(env, {
    tenantId: scope.tenantId,
    databaseId: scope.databaseId,
    token: null,
    allowAnonymous: true,
  });
}

export async function resolveSitePreviewCookie(
  env: Env,
  rawToken: string | null | undefined,
  scope: { tenantId: string; databaseId: string },
): Promise<{ auth: AuthContext; hideChrome: boolean } | null> {
  const preview = await readSitePreviewToken(env, rawToken, scope);
  if (!preview) return null;
  const auth = await currentSiteAuth(env, preview.auth, scope.databaseId);
  return { auth, hideChrome: preview.hideChrome };
}

/**
 * {@link siteViewerAuth} for a request; a bearer token, when sent, authenticates instead of the
 * cookie. With `refresh: true` the response must carry `setCookie` (see `readBouncerSession`).
 */
export async function resolveSiteViewer(
  env: Env,
  request: Request,
  scope: { tenantId: string; databaseId: string; sessionId?: string },
  options: { refresh: boolean } = { refresh: false },
): Promise<{ auth: AuthContext; session: FlamingoSession | null; setCookie: string[]; previewHideChrome?: boolean }> {
  const bearer = bearerTokenFrom(request);
  if (bearer) {
    const auth = await resolveAuthContext(env, {
      ...scope,
      token: bearer,
      origin: new URL(request.url).origin,
      allowAnonymous: true,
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
  return { auth: await siteViewerAuth(env, session, scope), session, setCookie };
}

/**
 * Re-check a viewer captured earlier (in a sandbox token) against their current membership:
 * someone removed from the organization or from this database is anonymous now. Database roles
 * are left for the DatabaseDO to read fresh.
 */
export async function currentSiteAuth(env: Env, snapshot: AuthContext, databaseId: string): Promise<AuthContext> {
  const anonymous = () =>
    resolveAuthContext(env, { tenantId: snapshot.tenantId, databaseId, token: null, allowAnonymous: true });
  if (snapshot.principalType === "anonymous" || !snapshot.uid) return anonymous();
  const member = await env.MEMBER_DO.getByName(doNames.member(snapshot.tenantId, snapshot.uid)).getMemberContext();
  if (!member || (!member.dbGrants.includes("*") && !member.dbGrants.includes(databaseId))) return anonymous();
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
  const db = env.DATABASE_DO.getByName(doNames.database(snapshot.tenantId, databaseId));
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
