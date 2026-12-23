import { FlamingoError } from "@flamingo/protocol";
import type { Env } from "../env.ts";
import type { SignInEnvOverrides } from "./types.ts";

export interface OidcTokenClaimMap {
  sub?: string;
  orgId?: string;
  orgName?: string;
  orgSlug?: string;
  roles?: string;
  name?: string;
  username?: string;
  email?: string;
  clientId?: string;
}

export interface OidcClaimsConfig {
  idToken: OidcTokenClaimMap;
  accessToken: OidcTokenClaimMap;
}

export interface OidcProviderConfig {
  name: string;
  issuer: string;
  clientId: string;
  clientSecret: string | null;
  scopes: string[];
  allowedOrgs: ReadonlySet<string> | null;
  mcpClientIds: ReadonlySet<string> | "*";
  cliClientId: string | null;
  mcpScopes: string[];
  claims: OidcClaimsConfig;
  defaultRoles: string[];
}

const DEFAULT_BROWSER_SCOPES = ["openid", "profile", "email", "offline_access"];
const DEFAULT_MCP_SCOPES = ["openid", "offline_access"];

function splitList(raw: string | undefined): string[] {
  if (!raw) return [];
  return raw
    .split(/[\s,]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

function splitCommaList(raw: string | undefined): string[] {
  if (!raw) return [];
  return raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

function normalizeClaimMap(raw: unknown): OidcTokenClaimMap {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const src = raw as Record<string, unknown>;
  const out: OidcTokenClaimMap = {};
  for (const key of [
    "sub",
    "orgId",
    "orgName",
    "orgSlug",
    "roles",
    "name",
    "username",
    "email",
    "clientId",
  ] as const) {
    const value = src[key];
    if (typeof value === "string" && value.trim()) {
      out[key] = value.trim();
    }
  }
  return out;
}

function parseClaimsConfig(raw: string | undefined): OidcClaimsConfig {
  const trimmed = raw?.trim();
  if (!trimmed) return { idToken: {}, accessToken: {} };
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch (err) {
    throw new FlamingoError("INTERNAL_ERROR", "OIDC_CLAIMS is not valid JSON.", {
      cause: err,
      hint: 'Set OIDC_CLAIMS to a JSON object like {"idToken":{"orgId":"..."},"accessToken":{"orgId":"..."}}.',
    });
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new FlamingoError("INTERNAL_ERROR", "OIDC_CLAIMS must be a JSON object.");
  }
  const obj = parsed as Record<string, unknown>;
  return {
    idToken: normalizeClaimMap(obj.idToken),
    accessToken: normalizeClaimMap(obj.accessToken),
  };
}

function defaultProviderName(issuer: string): string {
  try {
    return new URL(issuer).hostname;
  } catch {
    return "SSO";
  }
}

/** Preserve the exact OIDC issuer identifier (including any trailing slash, per OIDC Core §2). */
export function parseIssuerIdentifier(raw: string): string {
  return raw.trim();
}

export function parseOidcConfig(env: Env): OidcProviderConfig | null {
  const rawIssuer = env.OIDC_ISSUER?.trim();
  if (!rawIssuer) return null;
  const issuer = parseIssuerIdentifier(rawIssuer);
  const clientId = env.OIDC_CLIENT_ID?.trim() ?? "";
  const clientSecret = env.OIDC_CLIENT_SECRET?.trim() || null;
  const name = env.OIDC_NAME?.trim() || defaultProviderName(issuer);
  const scopes = splitList(env.OIDC_SCOPES);
  const allowedOrgEntries = splitCommaList(env.OIDC_ALLOWED_ORGS);
  const allowedOrgs = allowedOrgEntries.length > 0 ? new Set(allowedOrgEntries) : null;
  const cliClientId = env.OIDC_CLI_CLIENT_ID?.trim() || null;

  const rawMcpClients = env.OIDC_MCP_CLIENT_IDS?.trim();
  let mcpClientIds: ReadonlySet<string> | "*";
  if (rawMcpClients === "*") {
    mcpClientIds = "*";
  } else if (rawMcpClients) {
    const entries = splitCommaList(rawMcpClients);
    mcpClientIds = entries.includes("*") ? "*" : new Set(entries);
  } else {
    mcpClientIds = new Set([clientId, cliClientId].filter((v): v is string => Boolean(v)));
  }

  const mcpScopes = splitList(env.OIDC_MCP_SCOPES);
  const claims = parseClaimsConfig(env.OIDC_CLAIMS);
  const defaultRoles = splitCommaList(env.OIDC_DEFAULT_ROLES);

  return {
    name,
    issuer,
    clientId,
    clientSecret,
    scopes: scopes.length > 0 ? scopes : DEFAULT_BROWSER_SCOPES,
    allowedOrgs,
    mcpClientIds,
    cliClientId,
    mcpScopes: mcpScopes.length > 0 ? mcpScopes : DEFAULT_MCP_SCOPES,
    claims,
    defaultRoles,
  };
}

/**
 * Read a claim value by exact property name first, then dotted path (e.g. `"org.id"`).
 */
export function readClaimPath(claims: Record<string, unknown>, path: string): unknown {
  if (Object.prototype.hasOwnProperty.call(claims, path)) {
    return claims[path];
  }
  if (!path.includes(".")) return undefined;
  let cur: unknown = claims;
  for (const part of path.split(".")) {
    if (!cur || typeof cur !== "object" || Array.isArray(cur)) return undefined;
    cur = (cur as Record<string, unknown>)[part];
  }
  return cur;
}

export function readStringClaim(
  claims: Record<string, unknown>,
  configuredPath: string | undefined,
  fallbackPath: string,
): string | null {
  const value = readClaimPath(claims, configuredPath ?? fallbackPath);
  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed ? trimmed : null;
  }
  if (typeof value === "number" && Number.isFinite(value)) {
    return String(value);
  }
  return null;
}

export function readRolesClaim(
  claims: Record<string, unknown>,
  configuredPath: string | undefined,
): string[] {
  const raw = configuredPath
    ? readClaimPath(claims, configuredPath)
    : readClaimPath(claims, "roles") ?? readClaimPath(claims, "role");
  if (Array.isArray(raw)) {
    return raw
      .filter((item): item is string => typeof item === "string")
      .map((item) => item.trim())
      .filter(Boolean);
  }
  if (typeof raw === "string") {
    return raw
      .split(/[\s,]+/)
      .map((item) => item.trim())
      .filter(Boolean);
  }
  return [];
}

export function readAccessTokenClientId(
  claims: Record<string, unknown>,
  map: OidcTokenClaimMap,
): string | null {
  if (map.clientId) {
    return readStringClaim(claims, map.clientId, map.clientId);
  }
  return (
    readStringClaim(claims, undefined, "client_id") ??
    readStringClaim(claims, undefined, "azp") ??
    readStringClaim(claims, undefined, "cid")
  );
}

/**
 * Extract the narrow serializable OIDC / sign-in fields from `env` so `OrgDO` and `UserDO`
 * can honor per-request test environments when revalidating or refreshing OIDC grants.
 */
export function extractSignInEnvOverrides(env: Env): SignInEnvOverrides | undefined {
  if (!env.SIGN_IN_PROVIDER && !env.OIDC_ISSUER) return undefined;
  return {
    ...(env.SIGN_IN_PROVIDER !== undefined ? { SIGN_IN_PROVIDER: env.SIGN_IN_PROVIDER } : {}),
    ...(env.OIDC_NAME !== undefined ? { OIDC_NAME: env.OIDC_NAME } : {}),
    ...(env.OIDC_ISSUER !== undefined ? { OIDC_ISSUER: env.OIDC_ISSUER } : {}),
    ...(env.OIDC_CLIENT_ID !== undefined ? { OIDC_CLIENT_ID: env.OIDC_CLIENT_ID } : {}),
    ...(env.OIDC_CLIENT_SECRET !== undefined ? { OIDC_CLIENT_SECRET: env.OIDC_CLIENT_SECRET } : {}),
    ...(env.OIDC_SCOPES !== undefined ? { OIDC_SCOPES: env.OIDC_SCOPES } : {}),
    ...(env.OIDC_ALLOWED_ORGS !== undefined ? { OIDC_ALLOWED_ORGS: env.OIDC_ALLOWED_ORGS } : {}),
    ...(env.OIDC_MCP_CLIENT_IDS !== undefined ? { OIDC_MCP_CLIENT_IDS: env.OIDC_MCP_CLIENT_IDS } : {}),
    ...(env.OIDC_CLI_CLIENT_ID !== undefined ? { OIDC_CLI_CLIENT_ID: env.OIDC_CLI_CLIENT_ID } : {}),
    ...(env.OIDC_MCP_SCOPES !== undefined ? { OIDC_MCP_SCOPES: env.OIDC_MCP_SCOPES } : {}),
    ...(env.OIDC_CLAIMS !== undefined ? { OIDC_CLAIMS: env.OIDC_CLAIMS } : {}),
    ...(env.OIDC_DEFAULT_ROLES !== undefined ? { OIDC_DEFAULT_ROLES: env.OIDC_DEFAULT_ROLES } : {}),
    ...(env.SESSION_SECRET !== undefined ? { SESSION_SECRET: env.SESSION_SECRET } : {}),
    ...(env.PUBLIC_ORIGIN !== undefined ? { PUBLIC_ORIGIN: env.PUBLIC_ORIGIN } : {}),
  };
}
