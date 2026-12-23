import { jwtVerify } from "jose";
import { isValidSlug } from "@flamingo/protocol";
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

interface TokenEndpointResponse {
  access_token?: string;
  id_token?: string;
  refresh_token?: string;
  expires_in?: number;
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

  const tokenRes = (await response.json().catch(() => null)) as TokenEndpointResponse | null;
  if (!tokenRes) {
    return {
      status: "unreachable",
      message: `${config.name} returned a malformed token response while refreshing session.`,
    };
  }

  let nextSnapshot: OidcGrantSnapshot = {
    ...record.snapshot,
    expiresAt: computeExpiryMs({}, tokenRes.expires_in),
  };

  if (tokenRes.id_token) {
    try {
      const jwks = getOidcJwks(discovery.jwksUri);
      const { payload } = await jwtVerify(tokenRes.id_token, jwks, {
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
        expiresAt: computeExpiryMs(claims, tokenRes.expires_in),
      };
    } catch {
      return { status: "revoked" };
    }
  }

  const nextSealedRefreshToken = await sealOidcRefreshToken(env, tokenRes.refresh_token ?? refreshToken);
  return {
    status: "ok",
    sealedRefreshToken: nextSealedRefreshToken,
    snapshot: nextSnapshot,
  };
}
