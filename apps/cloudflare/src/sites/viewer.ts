import {
  doNames,
  FlamingoError,
  toFlamingoError,
  type AuthContext,
  type AuthRoleSimulation,
  type BrowserRoleInfo,
  type PreviewRoleUserInput,
} from "@flamingo/protocol";
import { getEffectiveRoles, isDatabaseDeveloper } from "@flamingo/core";
import type { Env } from "../env.ts";
import { assertDatabaseGrant, resolveAuthContext, resolveAuthFromBouncerSession } from "../auth.ts";
import { readBouncerSession, type FlamingoSession } from "../bouncer.ts";
import { bearerTokenFrom, isSameOriginRequest } from "../http.ts";
import { assertDatabaseDeveloper } from "../templates.ts";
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
 * Database roles are left for the DatabaseDO to read fresh, except when a server-verified
 * `roleSimulation` is active (in which case the real authorizing owner/developer is re-verified).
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
      const member = await env.MEMBER_DO.getByName(doNames.member(snapshot.orgId, actorUid)).getMemberContext();
      if (!member) {
        throw new FlamingoError("FORBIDDEN_SCOPE", "You are no longer a member of this organization.");
      }
      if (!member.dbGrants.includes("*") && !member.dbGrants.includes(databaseId)) {
        throw new FlamingoError("FORBIDDEN_SCOPE", `Principal '${actorUid}' lacks access grant for database '${databaseId}'.`, {
          details: { databaseId },
        });
      }
      const dbRoles = await env.DATABASE_DO.getByName(doNames.database(snapshot.orgId, databaseId)).getPrincipalRoles(actorUid);
      const realAuth: AuthContext = {
        orgId: snapshot.orgId,
        principalType: actorType,
        uid: actorUid,
        issuer: snapshot.issuer,
        member: { id: member.id, roles: [...member.roles], dbGrants: [...member.dbGrants] },
        dbRoles,
        agent: null,
        session: null,
        claims: {},
        scopes: snapshot.scopes,
      };
      if (!isDatabaseDeveloper(realAuth)) {
        throw new FlamingoError(
          "FORBIDDEN_SCOPE",
          "Role simulation requires the 'owner' or 'developer' role on this database.",
          { details: { databaseId, requiredRoles: ["owner", "developer"] } },
        );
      }
    }
    return {
      ...snapshot,
      member: { id: `mem_${snapshot.orgId}:${snapshot.uid}`, roles: [], dbGrants: [databaseId] },
      dbRoles: [...snapshot.roleSimulation.roles],
      session: null,
    };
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

/**
 * Resolve the effective `AuthContext` and `BrowserRoleInfo` for a preview or interactive browser
 * session:
 * - By default (no `asRoles` / `asUser`), acts as the logged-in caller with their real roles.
 * - When `asRoles` or `asUser` is provided, requires the logged-in caller to hold the database's
 *   `owner` or `developer` role (or org `admin` / `service`), and constructs a server-sealed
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
      assertDatabaseGrant(callerAuth, databaseId);
      const dbRoles = callerAuth.uid
        ? await env.DATABASE_DO.getByName(doNames.database(callerAuth.orgId, databaseId)).getPrincipalRoles(callerAuth.uid)
        : [];
      hydrated = { ...callerAuth, dbRoles };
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
        isDeveloper: isDatabaseDeveloper(hydrated),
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

  await assertDatabaseDeveloper(env, callerAuth, databaseId, "preview or interact as other roles");

  // Default to ["member"] when simulating another user without explicit roles so owner/developer privileges never leak.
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
    member: { id: `mem_${callerAuth.orgId}:${simUid}`, roles: [], dbGrants: [databaseId] },
    dbRoles: cleanRoles,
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
      isDeveloper: isDatabaseDeveloper(simulatedAuth),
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
