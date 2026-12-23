import { doNames, FlamingoError, type AuthContext } from "@flamingo/protocol";
import type { FlamingoSession } from "../bouncer.ts";
import type { Env } from "../env.ts";
import type { VerifiedIdentity } from "../sign-in/types.ts";
import { buildAuthFromVerified, type ResolveAuthOptions } from "./context.ts";

export async function resolveVerifiedSignInIdentity(
  env: Env,
  verified: VerifiedIdentity,
  opts: ResolveAuthOptions,
): Promise<AuthContext> {
  if (opts.orgId && opts.orgId !== verified.orgId) {
    throw new FlamingoError(
      "ORG_MISMATCH",
      "Your access token belongs to a different organization/workspace.",
    );
  }
  return buildAuthFromVerified(env, {
    orgId: verified.orgId,
    principalId: verified.principalId,
    principalType: verified.principalType,
    issuer: verified.issuer,
    scopes: verified.scopes,
    agentKind: verified.agentKind,
    extraRoles: verified.roles,
    databaseId: opts.databaseId,
    sessionId: opts.sessionId,
    skipDatabaseRoles: opts.skipDatabaseRoles,
    claims: verified.claims,
    agentHint: opts.agentHint,
    temporary: verified.temporary,
    temporaryExpiresAt: verified.temporaryExpiresAt ?? null,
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
    claims:
      verified.vouched?.claims ??
      (verified.principalName
        ? verified.principalType === "agent"
          ? { name: verified.principalName, agent_name: verified.principalName }
          : { name: verified.principalName }
        : {}),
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
    claims: verified.principalName
      ? verified.principalType === "agent"
        ? { name: verified.principalName, agent_name: verified.principalName }
        : { name: verified.principalName }
      : {},
    agentHint: opts.agentHint,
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
      "Your active organization does not match this workspace.",
      {
        hint: "Sign in with the organization that owns this site.",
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
