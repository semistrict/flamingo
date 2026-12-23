import { errors as joseErrors, jwtVerify } from "jose";
import { FlamingoError, isValidSlug } from "@flamingo/protocol";
import type {
  OidcGrantRecord,
  OidcGrantSnapshot,
  UpstreamOidcGrantRefreshOutcome,
} from "../dos/oidc-grant-store.ts";
import type { Env } from "../env.ts";
import { sealJson, unsealJson } from "../sealed.ts";
import {
  parseOidcConfig,
  readRolesClaim,
  readStringClaim,
  type OidcProviderConfig,
  type OidcTokenClaimMap,
} from "./oidc-config.ts";
import { getOidcDiscovery, getOidcJwks } from "./oidc-discovery.ts";

const TOKEN_REQUEST_TIMEOUT_MS = 10_000;
const DEFAULT_SESSION_TTL_MS = 60 * 60 * 1000;

interface SealedRefreshTokenPayload {
  v: 1;
  refreshToken: string;
}

export interface TokenEndpointResponse {
  access_token?: unknown;
  id_token?: unknown;
  refresh_token?: unknown;
  expires_in?: unknown;
  error?: unknown;
}

const REVOCATION_OAUTH_ERRORS = new Set([
  "invalid_grant",
  "unauthorized_client",
  "invalid_client",
  "access_denied",
]);

/**
 * Validate a parsed HTTP 200 JSON payload from an OAuth token endpoint.
 * Rejects empty objects, non-objects, and error envelopes so proxy/outage glitches never
 * extend sessions or approve device refreshes.
 */
export function validateTokenRefreshBody(
  raw: unknown,
  providerName: string,
):
  | {
      status: "ok";
      accessToken: string | null;
      idToken: string | null;
      refreshToken: string | null;
      expiresIn: number | undefined;
    }
  | { status: "revoked" }
  | { status: "unreachable"; message: string } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return {
      status: "unreachable",
      message: `${providerName} returned a malformed token response while refreshing session.`,
    };
  }
  const obj = raw as TokenEndpointResponse;
  if (typeof obj.error === "string" && obj.error.trim()) {
    const code = obj.error.trim().toLowerCase();
    if (REVOCATION_OAUTH_ERRORS.has(code)) {
      return { status: "revoked" };
    }
    return {
      status: "unreachable",
      message: `${providerName} returned token error '${obj.error.trim()}' while refreshing session.`,
    };
  }
  const accessToken =
    typeof obj.access_token === "string" && obj.access_token.trim().length > 0
      ? obj.access_token.trim()
      : null;
  const idToken =
    typeof obj.id_token === "string" && obj.id_token.trim().length > 0 ? obj.id_token.trim() : null;
  if (!accessToken && !idToken) {
    return {
      status: "unreachable",
      message: `${providerName} returned an empty token response (missing access_token and id_token).`,
    };
  }
  const refreshToken =
    typeof obj.refresh_token === "string" && obj.refresh_token.trim().length > 0
      ? obj.refresh_token.trim()
      : null;
  const expiresIn =
    typeof obj.expires_in === "number" && Number.isFinite(obj.expires_in) && obj.expires_in > 0
      ? obj.expires_in
      : undefined;
  return { status: "ok", accessToken, idToken, refreshToken, expiresIn };
}

/**
 * Classify errors from `jwtVerify(idToken, remoteJwks, ...)`:
 * cryptographic/claim rejections mean the token is invalid (`false`), whereas remote JWKS
 * fetch/timeout/network failures are transient and retryable (`true`).
 */
export function isRetryableJwtVerificationError(err: unknown): boolean {
  if (err instanceof FlamingoError && err.code === "TOKEN_EXPIRED") {
    return false;
  }
  const inner = err instanceof FlamingoError && err.cause ? err.cause : err;
  if (
    inner instanceof joseErrors.JWTExpired ||
    inner instanceof joseErrors.JWTClaimValidationFailed ||
    inner instanceof joseErrors.JWSSignatureVerificationFailed ||
    inner instanceof joseErrors.JWSInvalid ||
    inner instanceof joseErrors.JWTInvalid ||
    inner instanceof joseErrors.JOSEAlgNotAllowed ||
    inner instanceof joseErrors.JWKSNoMatchingKey
  ) {
    return false;
  }
  // JWKSTimeout, network TypeError, AbortError/TimeoutError, and transient JWKS HTTP failures
  // are all retryable outages rather than proof the user was revoked.
  return true;
}

function normalizeClaimOrgSlug(raw: string | null): string | null {
  if (!raw) return null;
  const lower = raw.trim().toLowerCase();
  return isValidSlug(lower) ? lower : null;
}

function extractRolesFromClaims(
  claims: Record<string, unknown>,
  map: OidcTokenClaimMap,
  providerOrgId: string | null,
  defaultRoles: string[],
): string[] {
  const roles = readRolesClaim(claims, map.roles);
  if (roles.length > 0) return roles;
  if (defaultRoles.length > 0) return [...defaultRoles];
  return providerOrgId ? ["member"] : ["admin"];
}

function computeExpiryMs(claims: Record<string, unknown>, expiresInSec?: number): number {
  const now = Date.now();
  if (typeof expiresInSec === "number" && Number.isFinite(expiresInSec) && expiresInSec > 0) {
    return now + expiresInSec * 1000;
  }
  if (typeof claims.exp === "number" && Number.isFinite(claims.exp) && claims.exp > 0) {
    return claims.exp * 1000;
  }
  return now + DEFAULT_SESSION_TTL_MS;
}

function isOrgAllowed(config: OidcProviderConfig, providerOrgId: string | null): boolean {
  if (!config.allowedOrgs) return true;
  return Boolean(providerOrgId && config.allowedOrgs.has(providerOrgId));
}

export function sealOidcRefreshToken(env: Env, refreshToken: string): Promise<string> {
  const payload: SealedRefreshTokenPayload = { v: 1, refreshToken };
  return sealJson(env, "oidc-grant", payload);
}

export async function unsealOidcRefreshToken(env: Env, sealed: string): Promise<string | null> {
  const payload = await unsealJson<SealedRefreshTokenPayload>(env, "oidc-grant", sealed);
  if (!payload || payload.v !== 1 || !payload.refreshToken) return null;
  return payload.refreshToken;
}

/**
 * Perform one upstream OIDC `refresh_token` exchange for a `UserDO`-owned grant record.
 * Called inside `OidcGrantStore.refreshGrant` under its per-grant in-flight lock.
 */
export async function performOidcGrantRefresh(
  env: Env,
  record: OidcGrantRecord,
): Promise<UpstreamOidcGrantRefreshOutcome> {
  const config = parseOidcConfig(env);
  if (!config || !config.clientId || config.issuer !== record.issuer) {
    return { status: "revoked" };
  }
  if (!isOrgAllowed(config, record.providerOrgId)) {
    return { status: "revoked" };
  }

  const refreshToken = await unsealOidcRefreshToken(env, record.sealedRefreshToken);
  if (!refreshToken) {
    return { status: "revoked" };
  }

  let response: Response;
  let discovery;
  try {
    discovery = await getOidcDiscovery(config.issuer);
    const body = new URLSearchParams({
      grant_type: "refresh_token",
      refresh_token: refreshToken,
      client_id: config.clientId,
    });
    if (config.clientSecret) {
      body.set("client_secret", config.clientSecret);
    }
    response = await fetch(discovery.tokenEndpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Accept: "application/json",
      },
      body,
      signal: AbortSignal.timeout(TOKEN_REQUEST_TIMEOUT_MS),
    });
  } catch (err) {
    const detail = err instanceof Error ? err.message : "network error";
    return {
      status: "unreachable",
      message: `${config.name} is temporarily unreachable while refreshing session (${detail}).`,
    };
  }

  if (response.status >= 500 || response.status === 429) {
    return {
      status: "unreachable",
      message: `${config.name} returned HTTP ${response.status} while refreshing session.`,
    };
  }
  if (response.status === 400 || response.status === 401 || response.status === 403) {
    return { status: "revoked" };
  }
  if (!response.ok) {
    return {
      status: "unreachable",
      message: `${config.name} returned unexpected HTTP ${response.status} while refreshing session.`,
    };
  }

  const rawBody = await response.json().catch(() => null);
  const parsed = validateTokenRefreshBody(rawBody, config.name);
  if (parsed.status !== "ok") {
    return parsed;
  }

  // Seal any rotated refresh token immediately so even if JWKS verification experiences a
  // transient outage below, the store can persist the rotated token without publishing
  // unverified claims or losing the token family on retry.
  const rotatedSealedRefreshToken = parsed.refreshToken
    ? await sealOidcRefreshToken(env, parsed.refreshToken)
    : undefined;

  let nextSnapshot: OidcGrantSnapshot = {
    ...record.snapshot,
    expiresAt: computeExpiryMs({}, parsed.expiresIn),
  };

  if (parsed.idToken) {
    try {
      const jwks = getOidcJwks(discovery.jwksUri);
      const { payload } = await jwtVerify(parsed.idToken, jwks, {
        issuer: config.issuer,
        audience: config.clientId,
      });
      const claims = payload as Record<string, unknown>;
      const map = config.claims.idToken;
      const sub = readStringClaim(claims, map.sub, "sub");
      if (!sub || sub !== record.sub) {
        return { status: "revoked" };
      }
      const providerOrgId = readStringClaim(claims, map.orgId, "org_id") ?? record.snapshot.providerOrgId;
      if (!isOrgAllowed(config, providerOrgId)) {
        return { status: "revoked" };
      }
      const username = readStringClaim(claims, map.username, "preferred_username") ?? record.snapshot.username;
      const name = readStringClaim(claims, map.name, "name") ?? username ?? record.snapshot.name;
      nextSnapshot = {
        providerOrgId,
        orgName: readStringClaim(claims, map.orgName, "org_name") ?? record.snapshot.orgName,
        orgSlug: normalizeClaimOrgSlug(readStringClaim(claims, map.orgSlug, "org_slug")) ?? record.snapshot.orgSlug,
        name,
        username,
        email: readStringClaim(claims, map.email, "email") ?? record.snapshot.email,
        roles: extractRolesFromClaims(claims, map, providerOrgId, config.defaultRoles),
        expiresAt: computeExpiryMs(claims, parsed.expiresIn),
      };
    } catch (err) {
      if (isRetryableJwtVerificationError(err)) {
        const detail = err instanceof Error ? err.message : "JWKS unavailable";
        return {
          status: "unreachable",
          message: `${config.name} JWKS verification temporarily unavailable (${detail}).`,
          ...(rotatedSealedRefreshToken ? { updatedSealedRefreshToken: rotatedSealedRefreshToken } : {}),
        };
      }
      return { status: "revoked" };
    }
  }

  const nextSealedRefreshToken =
    rotatedSealedRefreshToken ?? (await sealOidcRefreshToken(env, refreshToken));
  return {
    status: "ok",
    sealedRefreshToken: nextSealedRefreshToken,
    snapshot: nextSnapshot,
  };
}
