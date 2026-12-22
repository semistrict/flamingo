import { createRemoteJWKSet, errors as joseErrors, jwtVerify } from "jose";
import { BouncerError, verifyIdToken } from "@bouncer/client";
import {
  doNames,
  FlamingoError,
  OidcAudienceSchema,
  type AuthContext,
  type OidcProviderConfig,
} from "@flamingo/protocol";
import { sha256Hex } from "@flamingo/core";
import type { Env } from "../env.ts";
import { buildAuthFromVerified, type ResolveAuthOptions } from "./context.ts";
import { decodeJwtHeaderUnsafe, ML_DSA_65_ALG } from "./tokens.ts";

const jwksCache = new Map<string, ReturnType<typeof createRemoteJWKSet>>();

function getRemoteJwks(uri: string) {
  let jwks = jwksCache.get(uri);
  if (!jwks) {
    jwks = createRemoteJWKSet(new URL(uri));
    jwksCache.set(uri, jwks);
  }
  return jwks;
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

/** Verify a delegated external OIDC/JWKS JWT and upsert its deterministic global `UserDO`. */
export async function resolveExternalOidcAuth(
  env: Env,
  token: string,
  opts: ResolveAuthOptions,
): Promise<AuthContext> {
  // The last kind of credential tried: a mistyped API key ends up here too.
  if (!decodeJwtHeaderUnsafe(token)) {
    throw new FlamingoError("UNAUTHENTICATED", "This is not a valid API key or token.", {
      hint: "Check that the whole key or token was copied.",
    });
  }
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
    skipDatabaseRoles: opts.skipDatabaseRoles,
    claims: verifiedJwt.claims,
  });
}
