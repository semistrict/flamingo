import {
  FlamingoError,
  parseApiKey,
  type AuthContext,
} from "@flamingo/protocol";
import { getBouncerIssuerUrl } from "./bouncer.ts";
import type { Env } from "./env.ts";
import type { ResolveAuthOptions } from "./auth/context.ts";
import {
  resolveApiKeyAuth,
  resolveBouncerAccessTokenAuth,
  resolveBouncerIdTokenAuth,
  resolveFlamingoOAuthAuth,
} from "./auth/credentials.ts";
import { resolveExternalOidcAuth } from "./auth/oidc.ts";
import {
  extractOrgFromOAuthToken,
  isBouncerAccessToken,
  isJwtFromIssuer,
} from "./auth/tokens.ts";

export {
  extractOrgFromOAuthToken,
  isAccessTokenJwt,
  isBouncerAccessToken,
  isPersonalCredential,
} from "./auth/tokens.ts";

export { requireOidcAudience } from "./auth/oidc.ts";

export {
  assertDatabaseGrant,
  assertGuestGrant,
  assertOrgAdmin,
  currentMember,
  currentMembership,
  databaseRoles,
  orgMemberOnly,
  refreshedMember,
  requireScope,
  threadAuth,
} from "./auth/guards.ts";

export {
  auditActorFromAuth,
  auditActorFromSession,
  type ResolveAuthOptions,
} from "./auth/context.ts";

export { resolveAuthFromBouncerSession } from "./auth/credentials.ts";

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
    return resolveBouncerAccessTokenAuth(env, token, bouncerIssuer, opts);
  }

  // 1b. Flamingo-native OAuth 2.1 access token (`flgo_<orgId>_<secret>`)
  const oauthOrg = extractOrgFromOAuthToken(token);
  if (oauthOrg) {
    return resolveFlamingoOAuthAuth(env, token, oauthOrg, opts);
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
    return resolveApiKeyAuth(env, parsedKey, opts);
  }

  // 3. First-party Bouncer OIDC ID token (https://bouncer.semistrict.com, ML-DSA-65 AKP JWKS)
  if (token.split(".").length === 3 && isJwtFromIssuer(token, bouncerIssuer)) {
    return resolveBouncerIdTokenAuth(env, token, bouncerIssuer, opts);
  }

  // 4. Delegated external OIDC/JWKS JWT (any standards-compliant issuer or custom JWT)
  return resolveExternalOidcAuth(env, token, opts);
}
