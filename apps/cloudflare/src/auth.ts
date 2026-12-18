import { createRemoteJWKSet, errors as joseErrors, jwtVerify } from "jose";
import { BouncerError, decodeBase64UrlJson, isOpaqueAccessToken, verifyIdToken } from "@bouncer/client";
import {
  doNames,
  hasScope,
  FlamingoError,
  isGenericAgentDisplayName,
  OidcAudienceSchema,
  parseApiKey,
  slugifyMentionHandle,
  type ActorAgentContext,
  type AuditActor,
  type AuditSource,
  type AuthContext,
  type MemberContext,
  type OidcProviderConfig,
} from "@flamingo/protocol";
import { holdsOwnerRole, sha256Hex } from "@flamingo/core";
import type { Env } from "./env.ts";
import {
  getBouncerIssuerUrl,
  syncBouncerAccessTokenToDos,
  syncBouncerIdentityToDos,
  verifyBouncerAccessToken,
  verifyBouncerIdToken,
  type FlamingoSession,
} from "./bouncer.ts";

/** The JWS `alg` of Post-Quantum ML-DSA-65 (FIPS 204) tokens, which `jose` cannot verify. */
const ML_DSA_65_ALG = "ML-DSA-65";

const jwksCache = new Map<string, ReturnType<typeof createRemoteJWKSet>>();

function getRemoteJwks(uri: string) {
  let jwks = jwksCache.get(uri);
  if (!jwks) {
    jwks = createRemoteJWKSet(new URL(uri));
    jwksCache.set(uri, jwks);
  }
  return jwks;
}

export function extractOrgFromOAuthToken(token: string): string | null {
  const match = /^flgo_((?:org|tnt)_[A-Za-z0-9]+)_[a-fA-F0-9]{16,128}$/.exec(token);
  return match ? match[1]! : null;
}

export interface ResolveAuthOptions {
  orgId?: string;
  token: string | null;
  /** Expected audience origin for first-party Bouncer ID tokens (e.g. https://flamingo.semistrict.com). */
  origin?: string;
  /** Expected RFC 8707 resource URI for Bouncer OAuth 2.1 `at+jwt` access tokens (e.g. https://flamingo.semistrict.com/mcp). */
  resource?: string;
  databaseId?: string;
  sessionId?: string;
  /** When true (used by `/mcp`), ONLY OAuth 2.1 bearer tokens (Bouncer `at+jwt` or Flamingo `flgo_`) are accepted. */
  requireOAuthOnly?: boolean;
  /** Optional agent identity hint (e.g. from MCP `clientInfo.name` or `X-Flamingo-Agent-Name`). */
  agentHint?: { id?: string; name: string; kind?: "coding" | "runtime"; explicit?: boolean } | null;
}

/**
 * Resolve an incoming credential into a verified `AuthContext` using exclusively
 * Workers RPC (`OrgDO`, `UserDO`, `MemberDO`, `DatabaseDO`), Post-Quantum `ML-DSA-65`
 * (`kty: "AKP"`) verification for Bouncer tokens, and `jose` JWKS verification for external OIDC IdPs.
 */
export async function resolveAuthContext(
  env: Env,
  opts: ResolveAuthOptions,
): Promise<AuthContext> {
  const token = opts.token?.trim() || null;

  if (!token) {
    throw new FlamingoError("UNAUTHENTICATED", "Missing bearer credential.");
  }

  // 1a. Bouncer OAuth 2.1 access token (RFC 8707 resource-bound): opaque (`bat_...` or 12-char
  //     Crockford Base32 short token, introspected) or an ML-DSA-65 `at+jwt` (verified offline).
  const bouncerIssuer = getBouncerIssuerUrl(env);
  if (isBouncerAccessToken(token, bouncerIssuer)) {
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
      claims,
      agentHint: opts.agentHint,
      temporary: synced.temporary,
      temporaryExpiresAt: synced.temporaryExpiresAt !== null ? synced.temporaryExpiresAt * 1000 : null,
    });
  }

  // 1b. Flamingo-native OAuth 2.1 access token (`flgo_<orgId>_<secret>`)
  const oauthOrg = extractOrgFromOAuthToken(token);
  if (oauthOrg) {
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
      issuer: null,
      scopes: verified.scopes,
      agentKind: verified.agentKind,
      databaseId: opts.databaseId ?? verified.databaseId,
      sessionId: opts.sessionId ?? verified.sessionId,
      claims: {},
      expiresAt: verified.expiresAt ?? null,
      agentHint: opts.agentHint,
    });
  }

  if (opts.requireOAuthOnly) {
    throw new FlamingoError(
      "UNAUTHENTICATED",
      "The /mcp endpoint requires an OAuth 2.1 access token (Bouncer at+jwt or Flamingo OAuth token).",
      {
        hint: "Authenticate via Bouncer OAuth 2.1 (discoverable at /.well-known/oauth-protected-resource/mcp) and pass Authorization: Bearer <access_token>.",
      },
    );
  }

  // 2. Prefix-routed API key (`flg_<orgId>_<keyId>_<secret>`)
  const parsedKey = parseApiKey(token);
  if (parsedKey) {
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
      claims: {},
    });
  }

  // 3. First-party Bouncer OIDC ID token (https://bouncer.semistrict.com, ML-DSA-65 AKP JWKS)
  if (token.split(".").length === 3 && isJwtFromIssuer(token, bouncerIssuer)) {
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
      claims,
      temporary: synced.temporary,
      temporaryExpiresAt: synced.temporaryExpiresAt !== null ? synced.temporaryExpiresAt * 1000 : null,
    });
  }

  // 4. Delegated external OIDC/JWKS JWT (any standards-compliant issuer or custom JWT)
  if (!opts.orgId) {
    throw new FlamingoError(
      "UNAUTHENTICATED",
      "orgId is required when authenticating with a delegated OIDC JWT.",
    );
  }
  const orgStub = env.ORG_DO.getByName(doNames.org(opts.orgId));
  const providers = await orgStub.getOidcProviders();
  if (providers.length === 0) {
    throw new FlamingoError("UNAUTHENTICATED", "No OIDC providers configured for this org.");
  }

  const verifiedJwt = await verifyWithOidcProviders(token, providers);
  const externalSub = String(verifiedJwt.claims[verifiedJwt.provider.claimMap.uid ?? "sub"] ?? "");
  if (!externalSub) {
    throw new FlamingoError("UNAUTHENTICATED", "OIDC token is missing subject claim.");
  }

  // Deterministic global UserDO ID derived from (issuer, sub) so zero global lookup DO is needed
  const userHash = (await sha256Hex(`${verifiedJwt.provider.issuer}|${externalSub}`)).slice(0, 24);
  const userId = `usr_${userHash}`;

  const userStub = env.USER_DO.getByName(doNames.user(userId));
  await userStub.upsertUser({
    userId,
    issuer: verifiedJwt.provider.issuer,
    externalSub,
    email:
      verifiedJwt.provider.claimMap.email &&
      typeof verifiedJwt.claims[verifiedJwt.provider.claimMap.email] === "string"
        ? (verifiedJwt.claims[verifiedJwt.provider.claimMap.email] as string)
        : null,
  });
  await userStub.linkOrg(opts.orgId);

  const claimRolesRaw = verifiedJwt.provider.claimMap.roles
    ? verifiedJwt.claims[verifiedJwt.provider.claimMap.roles]
    : undefined;
  const claimRoles = Array.isArray(claimRolesRaw)
    ? claimRolesRaw.filter((r): r is string => typeof r === "string")
    : [];

  return buildAuthFromVerified(env, {
    orgId: opts.orgId,
    principalId: userId,
    principalType: "user",
    issuer: verifiedJwt.provider.issuer,
    scopes: ["data:read", "data:write", "assets:write", "sessions:write"],
    extraRoles: claimRoles,
    databaseId: opts.databaseId,
    sessionId: opts.sessionId,
    claims: verifiedJwt.claims,
  });
}

export function requireOidcAudience(
  provider: OidcProviderConfig,
  code: "INVALID_QUERY" | "UNAUTHENTICATED",
): string | string[] {
  const audience = OidcAudienceSchema.safeParse(provider.audience);
  if (!audience.success) {
    throw new FlamingoError(code, `OIDC provider '${provider.issuer}' requires a non-empty audience.`, {
      hint: "Set the provider's audience to the client ID its tokens are issued for.",
    });
  }
  return audience.data;
}

async function verifyWithOidcProviders(
  jwt: string,
  providers: OidcProviderConfig[],
): Promise<{ provider: OidcProviderConfig; claims: Record<string, unknown> }> {
  const isMlDsa65 = decodeJwtHeaderUnsafe(jwt)?.alg === ML_DSA_65_ALG;
  let lastError: unknown;
  for (const provider of providers) {
    try {
      const audience = requireOidcAudience(provider, "UNAUTHENTICATED");
      const issuer = provider.issuer;
      if (isMlDsa65) {
        const claims = await verifyIdToken(jwt, { issuer, audience, jwksUri: provider.jwksUri });
        return { provider, claims };
      }
      const { payload } = await jwtVerify(jwt, getRemoteJwks(provider.jwksUri), { issuer, audience });
      return { provider, claims: payload as Record<string, unknown> };
    } catch (err) {
      lastError = err;
    }
  }
  if (lastError instanceof FlamingoError) {
    throw lastError;
  }
  if (
    lastError instanceof joseErrors.JWTExpired ||
    (lastError instanceof BouncerError && lastError.code === "token_expired")
  ) {
    throw new FlamingoError("TOKEN_EXPIRED", "OIDC JWT has expired.");
  }
  const msg = lastError instanceof Error ? lastError.message : "JWT verification failed";
  throw new FlamingoError("UNAUTHENTICATED", `OIDC JWT verification failed: ${msg}`);
}

/** Read team authority at its source, even while a MemberDO update is pending retry. */
export async function currentMember(env: Env, orgId: string, uid: string): Promise<MemberContext | null> {
  const [member, teams] = await Promise.all([
    env.MEMBER_DO.getByName(doNames.member(orgId, uid)).getMemberContext(),
    env.ORG_DO.getByName(doNames.org(orgId)).memberTeams(uid),
  ]);
  return member && { ...member, teams };
}

async function buildAuthFromVerified(
  env: Env,
  input: {
    orgId: string;
    principalId: string;
    principalType: AuthContext["principalType"];
    issuer: string | null;
    scopes: string[];
    agentKind?: "coding" | "runtime";
    extraRoles?: string[];
    databaseId?: string;
    sessionId?: string;
    claims: Record<string, unknown>;
    expiresAt?: number | null;
    temporary?: boolean;
    temporaryExpiresAt?: number | null;
    agentHint?: { id?: string; name: string; kind?: "coding" | "runtime"; explicit?: boolean } | null;
  },
): Promise<AuthContext> {
  const memberStub = env.MEMBER_DO.getByName(doNames.member(input.orgId, input.principalId));
  const existingMember = await currentMember(env, input.orgId, input.principalId);
  let member: MemberContext;
  if (!existingMember) {
    const created = await memberStub.upsertMember({
      orgId: input.orgId,
      principalId: input.principalId,
      principalType: input.principalType,
      roles: input.extraRoles && input.extraRoles.length > 0 ? input.extraRoles : ["member"],
      dbGrants: ["*"],
    });
    member = { id: created.memberId, roles: [...created.roles], dbGrants: [...created.dbGrants] };
  } else {
    member = {
      ...existingMember,
      roles:
        input.extraRoles && input.extraRoles.length > 0
          ? [...new Set([...existingMember.roles, ...input.extraRoles])]
          : [...existingMember.roles],
      dbGrants: [...existingMember.dbGrants],
    };
  }

  const teams = member.teams ?? [];
  const isGuest = member.isGuest || member.roles.includes("guest");
  let dbRoles: string[] = [];
  let session: AuthContext["session"] = null;
  if (input.databaseId) {
    dbRoles = await databaseRoles(env, { orgId: input.orgId, uid: input.principalId, member, teams, isGuest }, input.databaseId);
    if (input.sessionId) {
      const dbStub = env.DATABASE_DO.getByName(doNames.database(input.orgId, input.databaseId));
      const isAdmin = input.principalType === "service" || holdsOwnerRole([...member.roles, ...dbRoles]);
      session = await dbStub.resolveSessionForCaller(input.sessionId, input.principalId, isAdmin);
    }
  }

  const claimAgentName =
    (typeof input.claims.agent_name === "string" && input.claims.agent_name.trim()) ||
    (typeof input.claims.client_name === "string" && input.claims.client_name.trim()) ||
    null;
  const hintName = input.agentHint?.name?.trim() || null;
  const resolvedAgentName =
    (input.agentHint?.explicit && hintName && !isGenericAgentDisplayName(hintName) ? hintName : null) ??
    (claimAgentName && !isGenericAgentDisplayName(claimAgentName) ? claimAgentName : null) ??
    (hintName && !isGenericAgentDisplayName(hintName) ? hintName : null) ??
    claimAgentName ??
    hintName ??
    null;
  const resolvedAgentHandle = resolvedAgentName ? slugifyMentionHandle(resolvedAgentName) : null;
  const claimClientId =
    typeof input.claims.client_id === "string" && input.claims.client_id.trim()
      ? input.claims.client_id.trim()
      : null;

  let actorAgent: ActorAgentContext | null = null;
  if (input.principalType === "agent") {
    const name = resolvedAgentName || input.principalId;
    const handle = slugifyMentionHandle(name);
    const id =
      input.agentHint?.explicit || isGenericAgentDisplayName(claimAgentName)
        ? `mcp_${handle}`
        : input.principalId;
    actorAgent = {
      id,
      name,
      handle,
      kind: input.agentKind ?? "runtime",
    };
  } else if (resolvedAgentName) {
    actorAgent = {
      id:
        input.agentHint?.id ||
        (isGenericAgentDisplayName(claimAgentName) ? null : claimClientId) ||
        `mcp_${resolvedAgentHandle}`,
      name: resolvedAgentName,
      handle: resolvedAgentHandle!,
      kind: input.agentHint?.kind ?? "coding",
    };
  }

  const claimExpMs =
    typeof input.claims.exp === "number" && Number.isFinite(input.claims.exp)
      ? Math.floor(input.claims.exp * 1000)
      : null;
  const expiresAt = input.expiresAt !== undefined ? input.expiresAt : claimExpMs;

  const auth: AuthContext & { credentialGuest: boolean } = {
    orgId: input.orgId,
    principalType: input.principalType,
    uid: input.principalId,
    issuer: input.issuer,
    member: { ...member, teams, isGuest },
    teams,
    isGuest,
    credentialGuest: input.extraRoles?.includes("guest") ?? false,
    dbRoles,
    agent:
      input.principalType === "agent"
        ? {
            id: input.principalId,
            kind: input.agentKind ?? "runtime",
            scopes: input.scopes,
            name: resolvedAgentName,
            handle: resolvedAgentHandle,
          }
        : null,
    actorAgent,
    session,
    claims: input.claims,
    scopes: input.scopes,
    ...(expiresAt !== null ? { expiresAt } : {}),
    ...(input.temporary ? { temporary: true, temporaryExpiresAt: input.temporaryExpiresAt ?? null } : {}),
  };
  return auth;
}

/** A thread only correlates calls within this authenticated principal and database. */
export function threadAuth(env: Env, auth: AuthContext, thread: string | null) {
  if (!thread) return undefined;
  return async (databaseId: string): Promise<AuthContext> => {
    assertDatabaseGrant(auth, databaseId);
    const db = env.DATABASE_DO.getByName(doNames.database(auth.orgId, databaseId));
    const session = await db.threadSession(auth, thread);
    if (auth.session && auth.session.id !== session?.id) {
      throw new FlamingoError("SESSION_FORBIDDEN", "This credential is bound to another session.");
    }
    return session ? { ...auth, session } : auth;
  };
}

export function requireScope(auth: AuthContext, scope: string): void {
  if (auth.expiresAt != null && auth.expiresAt <= Date.now()) {
    throw new FlamingoError("TOKEN_EXPIRED", "Authentication token has expired.");
  }
  if (!hasScope(auth, scope)) {
    throw new FlamingoError("FORBIDDEN_SCOPE", `This token lacks the '${scope}' scope.`, {
      details: { requiredScope: scope },
    });
  }
}

/** Keep a verified credential restriction separate from membership changes between refreshes.
 * Older sealed viewers only have the effective flag, so preserve their restriction until reauthentication.
 */
export function refreshedMember(snapshot: AuthContext & { credentialGuest?: boolean }, member: MemberContext) {
  const credentialGuest = snapshot.credentialGuest ?? Boolean(snapshot.isGuest || snapshot.member?.isGuest);
  const teams = member.teams ?? [];
  const isGuest = credentialGuest || Boolean(member.isGuest) || member.roles.includes("guest");
  return { member: { ...member, teams, isGuest }, teams, isGuest, credentialGuest };
}

/** Refresh retained credentials without manufacturing membership or losing token restrictions. */
export async function currentMembership(env: Env, snapshot: AuthContext): Promise<AuthContext> {
  if (snapshot.expiresAt != null && snapshot.expiresAt <= Date.now()) {
    throw new FlamingoError("TOKEN_EXPIRED", "Authentication token has expired.");
  }
  if (snapshot.principalType === "service") return snapshot;
  const member = snapshot.uid && await currentMember(env, snapshot.orgId, snapshot.uid);
  if (!member) throw new FlamingoError("FORBIDDEN_SCOPE", "You are no longer a member of this organization.");
  return { ...snapshot, ...refreshedMember(snapshot, member), dbRoles: [] };
}

export async function databaseRoles(
  env: Env,
  auth: Pick<AuthContext, "orgId" | "uid" | "member" | "teams" | "isGuest">,
  databaseId: string,
): Promise<string[]> {
  assertDatabaseGrant(auth, databaseId);
  const teams = auth.teams ?? auth.member?.teams ?? [];
  const roles = auth.uid
    ? await env.DATABASE_DO.getByName(doNames.database(auth.orgId, databaseId))
        .getPrincipalRoles(auth.uid, teams.map((team) => team.id))
    : [];
  if (auth.isGuest || auth.member?.isGuest) assertGuestGrant(auth.member, roles, databaseId);
  return roles;
}

/** Guests have database access only. They cannot manage the shared catalog or inspect org-wide logs. */
export function orgMemberOnly(auth: AuthContext): AuthContext {
  if (auth.isGuest || auth.member?.isGuest || auth.member?.roles.includes("guest")) {
    throw new FlamingoError("FORBIDDEN_SCOPE", "Guests cannot manage or inspect organization-wide resources.");
  }
  return auth;
}

/** A wildcard grant alone never opens a database to a guest, even with permissive rules. */
export function assertGuestGrant(member: MemberContext | null, dbRoles: string[], databaseId: string): void {
  if (!dbRoles.length && !member?.dbGrants.includes(databaseId)) {
    throw new FlamingoError("FORBIDDEN_SCOPE", "Guests need an explicit grant to this database.", {
      details: { databaseId },
      hint: "Ask a database owner to grant you or one of your teams a database role.",
    });
  }
}

/** Org members reach a database only through their grants (`*` or its id); others are checked by the caller. */
export function assertDatabaseGrant(auth: Pick<AuthContext, "uid" | "member">, databaseId: string): void {
  if (auth.member && !auth.member.dbGrants.includes("*") && !auth.member.dbGrants.includes(databaseId)) {
    throw new FlamingoError("FORBIDDEN_SCOPE", `Principal '${auth.uid}' lacks access grant for database '${databaseId}'.`, {
      details: { databaseId },
    });
  }
}

/**
 * Require the caller to currently hold the organization `admin` role (checked fresh against
 * `MemberDO`), or be a `service` principal.
 */
export async function assertOrgAdmin(
  env: Env,
  auth: AuthContext,
  action = "manage organization settings",
): Promise<void> {
  if (auth.principalType === "service") return;
  if (!auth.uid || !auth.member) {
    throw new FlamingoError("UNAUTHENTICATED", `Authentication is required to ${action}.`);
  }
  const member = await env.MEMBER_DO.getByName(doNames.member(auth.orgId, auth.uid)).getMemberContext();
  if (auth.isGuest || member?.isGuest || !member?.roles.includes("admin")) {
    throw new FlamingoError("FORBIDDEN_SCOPE", `Only organization admins can ${action}.`, {
      details: { requiredRole: "admin" },
      hint: "Ask an organization admin to perform this action, or switch to an organization where you have the admin role.",
    });
  }
}

export async function resolveAuthFromBouncerSession(
  env: Env,
  session: FlamingoSession,
  opts?: { orgId?: string; databaseId?: string; sessionId?: string },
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

function decodeJwtSegmentJsonUnsafe<T>(jwt: string, index: 0 | 1): T | null {
  const parts = jwt.split(".");
  if (parts.length !== 3) return null;
  try {
    return decodeBase64UrlJson<T>(parts[index]!);
  } catch {
    // Not a JWT segment: the caller falls through to the next credential type.
    return null;
  }
}

function decodeJwtHeaderUnsafe(jwt: string): { alg?: string; typ?: string; kid?: string } | null {
  return decodeJwtSegmentJsonUnsafe<{ alg?: string; typ?: string; kid?: string }>(jwt, 0);
}

function decodeJwtPayloadUnsafe(jwt: string): Record<string, unknown> | null {
  return decodeJwtSegmentJsonUnsafe<Record<string, unknown>>(jwt, 1);
}

function isJwtFromIssuer(jwt: string, issuer: string): boolean {
  const payload = decodeJwtPayloadUnsafe(jwt);
  if (!payload || typeof payload.iss !== "string") return false;
  return payload.iss.replace(/\/+$/, "") === issuer.replace(/\/+$/, "");
}

/**
 * Whether a bearer token is a Bouncer access token: opaque (`bat_...` or 12-char Crockford Base32
 * short token), or an `at+jwt` from Bouncer's issuer.
 */
export function isBouncerAccessToken(token: string, bouncerIssuer: string): boolean {
  if (isOpaqueAccessToken(token)) return true;
  return token.split(".").length === 3 && isJwtFromIssuer(token, bouncerIssuer) && isAccessTokenJwt(token);
}

/** Build an immutable AuditActor stamp from a verified AuthContext and transport source. */
export function auditActorFromAuth(auth: AuthContext, source: AuditSource): AuditActor {
  const claimName =
    typeof auth.claims.name === "string"
      ? auth.claims.name
      : typeof auth.claims.preferred_username === "string"
        ? auth.claims.preferred_username
        : typeof auth.claims.email === "string"
          ? auth.claims.email
          : null;
  const actClaim =
    auth.claims.act && typeof auth.claims.act === "object" && !Array.isArray(auth.claims.act)
      ? (auth.claims.act as { sub?: unknown })
      : null;
  const impersonatedBy = typeof actClaim?.sub === "string" && actClaim.sub.trim() ? actClaim.sub.trim() : null;
  const agent = auth.actorAgent ?? auth.agent;
  return {
    id: auth.uid,
    type: auth.principalType,
    ...(claimName ? { name: claimName } : {}),
    ...(impersonatedBy ? { impersonatedBy } : {}),
    ...(agent?.id ? { agentId: agent.id } : {}),
    ...(agent?.name ? { agentName: agent.name } : {}),
    ...(agent?.kind ? { agentKind: agent.kind } : {}),
    ...(auth.session?.id ? { sessionId: auth.session.id } : {}),
    ...(auth.session?.participants?.length ? { participants: auth.session.participants } : {}),
    source,
  };
}

/** Build an AuditActor stamp for a signed-in Flamingo Console user. */
export function auditActorFromSession(session: FlamingoSession): AuditActor {
  return {
    id: session.userId,
    type: "user",
    ...(session.name || session.username ? { name: session.name ?? session.username } : {}),
    ...(session.impersonating ? { impersonatedBy: session.impersonating.actorSub } : {}),
    source: "console",
  };
}

/** Whether a JWT declares itself an OAuth access token (`typ: "at+jwt"`). */
export function isAccessTokenJwt(jwt: string): boolean {
  const header = decodeJwtHeaderUnsafe(jwt);
  const typ = typeof header?.typ === "string" ? header.typ.toLowerCase() : "";
  return typ === "at+jwt" || typ === "application/at+jwt";
}
