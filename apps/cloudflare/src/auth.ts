import { createRemoteJWKSet, errors as joseErrors, jwtVerify } from "jose";
import { BouncerError, decodeBase64UrlJson, verifyIdToken } from "@bouncer/client";
import {
  doNames,
  FlamingoError,
  isGenericAgentDisplayName,
  parseApiKey,
  slugifyMentionHandle,
  type ActorAgentContext,
  type AuditActor,
  type AuditSource,
  type AuthContext,
  type OidcProviderConfig,
} from "@flamingo/protocol";
import { sha256Hex } from "@flamingo/core";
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

export function extractTenantFromOAuthToken(token: string): string | null {
  const match = /^flgo_((?:org|tnt)_[A-Za-z0-9]+)_[a-fA-F0-9]{16,128}$/.exec(token);
  return match ? match[1]! : null;
}

export interface ResolveAuthOptions {
  tenantId?: string;
  token: string | null;
  /** Expected audience origin for first-party Bouncer ID tokens (e.g. https://flamingo.semistrict.com). */
  origin?: string;
  /** Expected RFC 8707 resource URI for Bouncer OAuth 2.1 `at+jwt` access tokens (e.g. https://flamingo.semistrict.com/mcp). */
  resource?: string;
  databaseId?: string;
  sessionId?: string;
  /** When true (used by `/mcp`), ONLY OAuth 2.1 bearer tokens (Bouncer `at+jwt` or Flamingo `flgo_`) are accepted. */
  requireOAuthOnly?: boolean;
  allowAnonymous?: boolean;
  /** Optional agent identity hint (e.g. from MCP `clientInfo.name` or `X-Flamingo-Agent-Name`). */
  agentHint?: { id?: string; name: string; kind?: "coding" | "runtime"; explicit?: boolean } | null;
}

/**
 * Resolve an incoming credential into a verified `AuthContext` using exclusively
 * Workers RPC (`TenantDO`, `UserDO`, `MemberDO`, `DatabaseDO`), Post-Quantum `ML-DSA-65`
 * (`kty: "AKP"`) verification for Bouncer tokens, and `jose` JWKS verification for external OIDC IdPs.
 */
export async function resolveAuthContext(
  env: Env,
  opts: ResolveAuthOptions,
): Promise<AuthContext> {
  const token = opts.token?.trim() || null;

  if (!token) {
    if (opts.allowAnonymous && opts.tenantId) {
      return {
        tenantId: opts.tenantId,
        principalType: "anonymous",
        uid: null,
        issuer: null,
        member: null,
        dbRoles: [],
        agent: null,
        session: null,
        claims: {},
        scopes: [],
      };
    }
    throw new FlamingoError("UNAUTHENTICATED", "Missing bearer credential.");
  }

  // 1a. Bouncer OAuth 2.1 access token (RFC 8707 resource-bound): opaque `bat_...` (introspected)
  //     or an ML-DSA-65 `at+jwt` (verified offline).
  const bouncerIssuer = getBouncerIssuerUrl(env);
  if (isBouncerAccessToken(token, bouncerIssuer)) {
    const expectedResource = opts.resource || (opts.origin ? `${opts.origin}/mcp` : "");
    const claims = await verifyBouncerAccessToken(env, token, expectedResource);
    const synced = await syncBouncerAccessTokenToDos(env, claims);
    if (opts.tenantId && opts.tenantId !== synced.tenantId) {
      throw new FlamingoError(
        "TENANT_MISMATCH",
        "Your Bouncer access token belongs to a different organization/workspace.",
      );
    }
    return buildAuthFromVerified(env, {
      tenantId: synced.tenantId,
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
    });
  }

  // 1b. Flamingo-native OAuth 2.1 access token (`flgo_<tenantId>_<secret>`)
  const oauthTenant = extractTenantFromOAuthToken(token);
  if (oauthTenant) {
    if (opts.tenantId && opts.tenantId !== oauthTenant) {
      throw new FlamingoError("TENANT_MISMATCH", "OAuth token belongs to a different tenant.");
    }
    const tenantStub = env.ORG_DO.getByName(doNames.org(oauthTenant));
    const verified = await tenantStub.verifyOAuthToken(token);
    if (!verified) {
      throw new FlamingoError("UNAUTHENTICATED", "Invalid OAuth 2.1 access token.");
    }
    return buildAuthFromVerified(env, {
      tenantId: verified.tenantId,
      principalId: verified.principalId,
      principalType: verified.principalType,
      issuer: null,
      scopes: verified.scopes,
      agentKind: verified.agentKind,
      databaseId: opts.databaseId ?? verified.databaseId,
      sessionId: opts.sessionId ?? verified.sessionId,
      claims: {},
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

  // 2. Prefix-routed API key (`flg_<tenantId>_<keyId>_<secret>`)
  const parsedKey = parseApiKey(token);
  if (parsedKey) {
    if (opts.tenantId && opts.tenantId !== parsedKey.tenantId) {
      throw new FlamingoError("TENANT_MISMATCH", "API key belongs to a different tenant.");
    }
    const tenantStub = env.ORG_DO.getByName(doNames.org(parsedKey.tenantId));
    const verified = await tenantStub.verifyApiKey(parsedKey.keyId, parsedKey.secret);
    if (!verified) {
      throw new FlamingoError("UNAUTHENTICATED", "Invalid or revoked API key.");
    }
    return buildAuthFromVerified(env, {
      tenantId: verified.tenantId,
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
    const synced = await syncBouncerIdentityToDos(env, claims);
    if (opts.tenantId && opts.tenantId !== synced.tenantId) {
      throw new FlamingoError(
        "TENANT_MISMATCH",
        "Your Bouncer ID token belongs to a different organization/workspace.",
      );
    }
    return buildAuthFromVerified(env, {
      tenantId: synced.tenantId,
      principalId: synced.userId,
      principalType: "user",
      issuer: bouncerIssuer,
      scopes: ["*"],
      extraRoles: synced.roles,
      databaseId: opts.databaseId,
      sessionId: opts.sessionId,
      claims,
    });
  }

  // 4. Delegated external OIDC/JWKS JWT (any standards-compliant issuer or custom JWT)
  if (!opts.tenantId) {
    throw new FlamingoError(
      "UNAUTHENTICATED",
      "tenantId is required when authenticating with a delegated OIDC JWT.",
    );
  }
  const tenantStub = env.ORG_DO.getByName(doNames.org(opts.tenantId));
  const providers = await tenantStub.getOidcProviders();
  if (providers.length === 0) {
    throw new FlamingoError("UNAUTHENTICATED", "No OIDC providers configured for this tenant.");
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
  await userStub.linkTenant(opts.tenantId);

  const claimRolesRaw = verifiedJwt.provider.claimMap.roles
    ? verifiedJwt.claims[verifiedJwt.provider.claimMap.roles]
    : undefined;
  const claimRoles = Array.isArray(claimRolesRaw)
    ? claimRolesRaw.filter((r): r is string => typeof r === "string")
    : [];

  return buildAuthFromVerified(env, {
    tenantId: opts.tenantId,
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

async function verifyWithOidcProviders(
  jwt: string,
  providers: OidcProviderConfig[],
): Promise<{ provider: OidcProviderConfig; claims: Record<string, unknown> }> {
  const isMlDsa65 = decodeJwtHeaderUnsafe(jwt)?.alg === ML_DSA_65_ALG;
  let lastError: unknown;
  for (const provider of providers) {
    try {
      if (isMlDsa65) {
        return { provider, claims: await verifyMlDsa65OidcJwt(jwt, provider) };
      }
      const { payload } = await jwtVerify(jwt, getRemoteJwks(provider.jwksUri), {
        issuer: provider.issuer,
        audience: provider.audience,
      });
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

/**
 * Verify a Post-Quantum `ML-DSA-65` (`kty: "AKP"`) ID token from a tenant-configured OIDC provider
 * (`jose` cannot verify ML-DSA-65). Audience checks are mandatory for ML-DSA-65 providers.
 */
async function verifyMlDsa65OidcJwt(
  jwt: string,
  provider: OidcProviderConfig,
): Promise<Record<string, unknown>> {
  if (provider.audience === undefined || provider.audience.length === 0) {
    throw new FlamingoError(
      "UNAUTHENTICATED",
      `OIDC provider '${provider.issuer}' has no audience configured; ML-DSA-65 tokens require one.`,
      { hint: "Set the provider's audience to the client ID its tokens are issued for." },
    );
  }
  return verifyIdToken(jwt, {
    issuer: provider.issuer,
    audience: provider.audience,
    jwksUri: provider.jwksUri,
  });
}

async function buildAuthFromVerified(
  env: Env,
  input: {
    tenantId: string;
    principalId: string;
    principalType: AuthContext["principalType"];
    issuer: string | null;
    scopes: string[];
    agentKind?: "coding" | "runtime";
    extraRoles?: string[];
    databaseId?: string;
    sessionId?: string;
    claims: Record<string, unknown>;
    agentHint?: { id?: string; name: string; kind?: "coding" | "runtime"; explicit?: boolean } | null;
  },
): Promise<AuthContext> {
  const memberStub = env.MEMBER_DO.getByName(doNames.member(input.tenantId, input.principalId));
  const existingMember = await memberStub.getMemberContext();
  let member: { id: string; roles: string[]; dbGrants: string[] };
  if (!existingMember) {
    const created = await memberStub.upsertMember({
      tenantId: input.tenantId,
      principalId: input.principalId,
      principalType: input.principalType,
      roles: input.extraRoles && input.extraRoles.length > 0 ? input.extraRoles : ["member"],
      dbGrants: ["*"],
    });
    member = { id: created.memberId, roles: [...created.roles], dbGrants: [...created.dbGrants] };
  } else {
    member = {
      id: existingMember.id,
      roles:
        input.extraRoles && input.extraRoles.length > 0
          ? [...new Set([...existingMember.roles, ...input.extraRoles])]
          : [...existingMember.roles],
      dbGrants: [...existingMember.dbGrants],
    };
  }

  let dbRoles: string[] = [];
  let session: AuthContext["session"] = null;
  if (input.databaseId) {
    assertDatabaseGrant({ uid: input.principalId, member }, input.databaseId);
    const dbStub = env.DATABASE_DO.getByName(doNames.database(input.tenantId, input.databaseId));
    dbRoles = await dbStub.getPrincipalRoles(input.principalId);
    if (input.sessionId) {
      const isAdmin =
        input.principalType === "service" ||
        member.roles.includes("admin") ||
        dbRoles.includes("owner") ||
        dbRoles.includes("developer");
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

  return {
    tenantId: input.tenantId,
    principalType: input.principalType,
    uid: input.principalId,
    issuer: input.issuer,
    member,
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
  };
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
  if (auth.principalType === "anonymous" || !auth.uid) {
    throw new FlamingoError("UNAUTHENTICATED", `Authentication is required to ${action}.`);
  }
  const member = await env.MEMBER_DO.getByName(doNames.member(auth.tenantId, auth.uid)).getMemberContext();
  const roles = member?.roles ?? auth.member?.roles ?? [];
  if (!roles.includes("admin")) {
    throw new FlamingoError("FORBIDDEN_SCOPE", `Only organization admins can ${action}.`, {
      details: { requiredRole: "admin" },
      hint: "Ask an organization admin to perform this action, or switch to an organization where you have the admin role.",
    });
  }
}

export async function resolveAuthFromBouncerSession(
  env: Env,
  session: FlamingoSession,
  opts?: { tenantId?: string; databaseId?: string; sessionId?: string },
): Promise<AuthContext> {
  if (opts?.tenantId && opts.tenantId !== session.tenantId) {
    throw new FlamingoError(
      "TENANT_MISMATCH",
      "Your active Bouncer organization does not match this workspace.",
      {
        hint: "Sign in with Bouncer and choose the organization that owns this database.",
      },
    );
  }
  const tenantId = session.tenantId;
  return buildAuthFromVerified(env, {
    tenantId,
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
      org_id: session.orgId,
      org_name: session.orgName,
      roles: session.roles,
      permissions: session.permissions,
    },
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

/** Bouncer's opaque access tokens: `bat_` and 43 base64url characters. */
const OPAQUE_BOUNCER_ACCESS_TOKEN = /^bat_[A-Za-z0-9_-]{43}$/;

/** Whether a bearer token is a Bouncer access token: opaque `bat_...`, or an `at+jwt` from Bouncer's issuer. */
export function isBouncerAccessToken(token: string, bouncerIssuer: string): boolean {
  if (OPAQUE_BOUNCER_ACCESS_TOKEN.test(token)) return true;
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
  const agent = auth.actorAgent ?? auth.agent;
  return {
    id: auth.uid,
    type: auth.principalType,
    ...(claimName ? { name: claimName } : {}),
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
    source: "console",
  };
}

/** Whether a JWT declares itself an OAuth access token (`typ: "at+jwt"`). */
export function isAccessTokenJwt(jwt: string): boolean {
  const header = decodeJwtHeaderUnsafe(jwt);
  const typ = typeof header?.typ === "string" ? header.typ.toLowerCase() : "";
  return typ === "at+jwt" || typ === "application/at+jwt";
}
