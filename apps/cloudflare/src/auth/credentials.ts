import { doNames, FlamingoError, type AuthContext } from "@flamingo/protocol";
import {
  syncBouncerAccessTokenToDos,
  syncBouncerIdentityToDos,
  verifyBouncerAccessToken,
  verifyBouncerIdToken,
  type FlamingoSession,
} from "../bouncer.ts";
import type { Env } from "../env.ts";
import { buildAuthFromVerified, type ResolveAuthOptions } from "./context.ts";

export async function resolveBouncerAccessTokenAuth(
  env: Env,
  token: string,
  bouncerIssuer: string,
  opts: ResolveAuthOptions,
): Promise<AuthContext> {
  const expectedResource = opts.resource || (opts.origin ? `${opts.origin}/mcp` : "");
  const resolvedOrigin = opts.origin || (expectedResource ? new URL(expectedResource).origin : undefined);
  let claims;
  try {
    claims = await verifyBouncerAccessToken(env, token, expectedResource);
  } catch (err) {
    // Non-/mcp endpoints also accept Bouncer tokens minted directly for Flamingo's origin
    // audience (e.g. direct `POST /oauth/temporary` without an explicit RFC 8707 `resource`).
    if (
      !opts.requireOAuthOnly &&
      !opts.resource &&
      resolvedOrigin &&
      expectedResource !== resolvedOrigin &&
      err instanceof FlamingoError &&
      err.code === "UNAUTHENTICATED"
    ) {
      claims = await verifyBouncerAccessToken(env, token, resolvedOrigin);
    } else {
      throw err;
    }
  }
  const synced = await syncBouncerAccessTokenToDos(env, claims, resolvedOrigin);
  if (opts.orgId && opts.orgId !== synced.orgId) {
    throw new FlamingoError(
      "ORG_MISMATCH",
      "Your Bouncer access token belongs to a different organization/workspace.",
    );
  }
  return buildAuthFromVerified(env, {
    orgId: synced.orgId,
    principalId: synced.principalId,
    principalType: synced.principalType,
    issuer: bouncerIssuer,
    scopes: synced.scopes,
    agentKind: synced.agentKind,
    extraRoles: synced.roles,
    databaseId: opts.databaseId,
    sessionId: opts.sessionId,
    skipDatabaseRoles: opts.skipDatabaseRoles,
    claims,
    agentHint: opts.agentHint,
    temporary: synced.temporary,
    temporaryExpiresAt: synced.temporaryExpiresAt !== null ? synced.temporaryExpiresAt * 1000 : null,
  });
}

export async function resolveFlamingoOAuthAuth(
  env: Env,
  token: string,
  oauthOrg: string,
  opts: ResolveAuthOptions,
): Promise<AuthContext> {
  if (opts.orgId && opts.orgId !== oauthOrg) {
    throw new FlamingoError("ORG_MISMATCH", "OAuth token belongs to a different org.");
  }
  const orgStub = env.ORG_DO.getByName(doNames.org(oauthOrg));
  const verified = await orgStub.verifyOAuthToken(token);
  if (!verified) {
    throw new FlamingoError("UNAUTHENTICATED", "Invalid OAuth 2.1 access token.");
  }
  return buildAuthFromVerified(env, {
    orgId: verified.orgId,
    principalId: verified.principalId,
    principalType: verified.principalType,
    issuer: verified.vouched?.issuer ?? null,
    scopes: verified.scopes,
    agentKind: verified.agentKind,
    databaseId: opts.databaseId ?? verified.databaseId,
    sessionId: opts.sessionId ?? verified.sessionId,
    skipDatabaseRoles: opts.skipDatabaseRoles,
    claims: verified.vouched?.claims ?? (verified.principalName ? { name: verified.principalName } : {}),
    expiresAt: verified.expiresAt ?? null,
    agentHint: opts.agentHint,
  });
}

export async function resolveApiKeyAuth(
  env: Env,
  parsedKey: { orgId: string; keyId: string; secret: string },
  opts: ResolveAuthOptions,
): Promise<AuthContext> {
  if (opts.orgId && opts.orgId !== parsedKey.orgId) {
    throw new FlamingoError("ORG_MISMATCH", "API key belongs to a different org.");
  }
  const orgStub = env.ORG_DO.getByName(doNames.org(parsedKey.orgId));
  const verified = await orgStub.verifyApiKey(parsedKey.keyId, parsedKey.secret);
  if (!verified) {
    throw new FlamingoError("UNAUTHENTICATED", "Invalid or revoked API key.");
  }
  return buildAuthFromVerified(env, {
    orgId: verified.orgId,
    principalId: verified.principalId,
    principalType: verified.principalType,
    issuer: null,
    scopes: verified.scopes,
    agentKind: verified.agentKind,
    databaseId: opts.databaseId ?? verified.databaseId,
    sessionId: opts.sessionId,
    skipDatabaseRoles: opts.skipDatabaseRoles,
    claims: {},
  });
}

export async function resolveBouncerIdTokenAuth(
  env: Env,
  token: string,
  bouncerIssuer: string,
  opts: ResolveAuthOptions,
): Promise<AuthContext> {
  if (!opts.origin) {
    throw new FlamingoError(
      "UNAUTHENTICATED",
      "Request origin is required to verify Bouncer ID token audience.",
    );
  }
  const claims = await verifyBouncerIdToken(env, token, opts.origin);
  const synced = await syncBouncerIdentityToDos(env, claims, opts.origin);
  if (opts.orgId && opts.orgId !== synced.orgId) {
    throw new FlamingoError(
      "ORG_MISMATCH",
      "Your Bouncer ID token belongs to a different organization/workspace.",
    );
  }
  return buildAuthFromVerified(env, {
    orgId: synced.orgId,
    principalId: synced.userId,
    principalType: "user",
    issuer: bouncerIssuer,
    scopes: ["*"],
    extraRoles: synced.roles,
    databaseId: opts.databaseId,
    sessionId: opts.sessionId,
    skipDatabaseRoles: opts.skipDatabaseRoles,
    claims,
    temporary: synced.temporary,
    temporaryExpiresAt: synced.temporaryExpiresAt !== null ? synced.temporaryExpiresAt * 1000 : null,
  });
}

export async function resolveAuthFromBouncerSession(
  env: Env,
  session: FlamingoSession,
  opts?: { orgId?: string; databaseId?: string; sessionId?: string; skipDatabaseRoles?: boolean },
): Promise<AuthContext> {
  if (opts?.orgId && opts.orgId !== session.orgId) {
    throw new FlamingoError(
      "ORG_MISMATCH",
      "Your active Bouncer organization does not match this workspace.",
      {
        hint: "Sign in with Bouncer and choose the organization that owns this database.",
      },
    );
  }
  const orgId = session.orgId;
  return buildAuthFromVerified(env, {
    orgId,
    principalId: session.userId,
    principalType: "user",
    issuer: session.issuer,
    scopes: ["*"],
    extraRoles: session.roles,
    databaseId: opts?.databaseId,
    sessionId: opts?.sessionId,
    skipDatabaseRoles: opts?.skipDatabaseRoles,
    claims: {
      sub: session.bouncerSub,
      name: session.name,
      preferred_username: session.username,
      org_id: session.bouncerOrgId,
      org_name: session.orgName,
      roles: session.roles,
      permissions: session.permissions,
      ...(session.impersonating ? { act: { sub: session.impersonating.actorSub, app_role: "admin" } } : {}),
      ...(session.temporary
        ? { temporary: true, ...(session.temporaryExpiresAt !== null ? { temporary_expires_at: session.temporaryExpiresAt } : {}) }
        : {}),
    },
    temporary: session.temporary,
    temporaryExpiresAt: session.temporaryExpiresAt !== null ? session.temporaryExpiresAt * 1000 : null,
  });
}
