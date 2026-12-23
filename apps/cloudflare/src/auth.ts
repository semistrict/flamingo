import {
  FlamingoError,
  parseApiKey,
  type AuthContext,
} from "@flamingo/protocol";
import type { Env } from "./env.ts";
import { getSignInProvider } from "./sign-in/index.ts";
import type { ResolveAuthOptions } from "./auth/context.ts";
import {
  resolveApiKeyAuth,
  resolveFlamingoOAuthAuth,
  resolveVerifiedSignInIdentity,
} from "./auth/credentials.ts";
import { resolveExternalOidcAuth } from "./auth/oidc.ts";
import { extractOrgFromOAuthToken } from "./auth/tokens.ts";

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

  const provider = getSignInProvider(env);

  // 1a. Active sign-in provider OAuth 2.1 access token (Bouncer bat_/at+jwt or configured OIDC JWT).
  // Pass opts.resource verbatim (not synthesized) so providers can distinguish explicit resource
  // checks (e.g. /mcp) from non-MCP origin-audience fallback credentials.
  const verifiedAccess = await provider.verifyAccessToken(token, opts.resource ?? "", env, {
    origin: opts.origin,
    requireOAuthOnly: opts.requireOAuthOnly,
  });
  if (verifiedAccess) {
    return resolveVerifiedSignInIdentity(env, verifiedAccess, opts);
  }

  // 1b. Flamingo-native OAuth 2.1 access token (`flgo_<orgId>_<secret>`)
  const oauthOrg = extractOrgFromOAuthToken(token);
  if (oauthOrg) {
    return resolveFlamingoOAuthAuth(env, token, oauthOrg, opts);
  }

  if (opts.requireOAuthOnly) {
    throw new FlamingoError(
      "UNAUTHENTICATED",
      "The /mcp endpoint requires an OAuth 2.1 access token.",
      {
        hint: "Authenticate via OAuth 2.1 (discoverable at /.well-known/oauth-protected-resource/mcp) and pass Authorization: Bearer <access_token>.",
      },
    );
  }

  // 2. Prefix-routed API key (`flg_<orgId>_<keyId>_<secret>`)
  const parsedKey = parseApiKey(token);
  if (parsedKey) {
    return resolveApiKeyAuth(env, parsedKey, opts);
  }

  // 3. First-party sign-in provider OIDC ID token
  if (provider.verifyIdToken) {
    const verifiedId = await provider.verifyIdToken(token, opts.origin ?? "", env);
    if (verifiedId) {
      return resolveVerifiedSignInIdentity(env, verifiedId, opts);
    }
  }

  // 4. Delegated external OIDC/JWKS JWT (any standards-compliant issuer or custom JWT)
  return resolveExternalOidcAuth(env, token, opts);
}
