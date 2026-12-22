import {
  FLAMINGO_MCP_SCOPES,
  FlamingoError,
  generateSecret,
  normalizeScopes,
  type OidcProviderConfig,
} from "@flamingo/protocol";
import { requireOidcAudience } from "../../auth.ts";
import type {
  OrgOAuthDependencies,
  RegisterOAuthClientInput,
  RegisterOAuthClientResult,
} from "./types.ts";

/** Normalize tenant-era scope names in credential and OAuth client tables during migration. */
export function migrateTenantScopesSync(deps: OrgOAuthDependencies): void {
  const { sql } = deps;
  for (const table of ["_agents", "_api_keys", "_oauth_tokens", "_oauth_auth_codes"]) {
    const rows = sql.exec<{ rowid: number; scopes_json: string }>(`SELECT rowid, scopes_json FROM ${table}`).toArray();
    for (const row of rows) {
      const scopes = JSON.stringify(normalizeScopes(JSON.parse(row.scopes_json) as string[]));
      if (scopes !== row.scopes_json) sql.exec(`UPDATE ${table} SET scopes_json = ? WHERE rowid = ?`, scopes, row.rowid);
    }
  }
  for (const client of sql.exec<{ client_id: string; scope: string }>("SELECT client_id, scope FROM _oauth_clients").toArray()) {
    const scope = normalizeScopes(client.scope.split(" ").filter(Boolean)).join(" ");
    if (scope !== client.scope) sql.exec("UPDATE _oauth_clients SET scope = ? WHERE client_id = ?", scope, client.client_id);
  }
}

/** Prune expired OAuth tokens, device logins and single-use PKCE authorization codes. */
export function pruneExpiredSync(deps: OrgOAuthDependencies, now: number): void {
  deps.sql.exec("DELETE FROM _oauth_tokens WHERE expires_at < ?", now);
  deps.sql.exec("DELETE FROM _oauth_auth_codes WHERE expires_at < ?", now);
  deps.sql.exec("DELETE FROM _device_logins WHERE expires_at < ?", now);
}

const ALLOWED_OAUTH_SCOPES = new Set<string>(FLAMINGO_MCP_SCOPES);
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);

export interface OAuthClientPublicInfo {
  clientId: string;
  clientName: string;
  redirectUris: string[];
  scope: string;
}

/**
 * Validate an OAuth 2.1 `redirect_uri`: allow only `https:` with a non-empty host, or `http:` on
 * loopback (`localhost`, `127.0.0.1`, `[::1]`). Rejects `javascript:`, `data:`, `file:`, etc.
 */
export function validateOAuthRedirectUri(uri: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(uri);
  } catch {
    throw new FlamingoError("INVALID_QUERY", `Invalid redirect_uri '${uri}'.`);
  }
  const protocol = parsed.protocol.toLowerCase();
  if (protocol === "https:") {
    if (!parsed.hostname) {
      throw new FlamingoError("INVALID_QUERY", `Invalid redirect_uri '${uri}': missing hostname.`);
    }
    return parsed;
  }
  if (protocol === "http:" && LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())) {
    return parsed;
  }
  throw new FlamingoError(
    "INVALID_QUERY",
    `Disallowed redirect_uri '${uri}': only HTTPS or loopback HTTP redirect URIs are allowed.`,
  );
}

/** Public metadata for a registered OAuth client (used by the consent screen). */
export function getOAuthClientPublicInfoSync(
  deps: OrgOAuthDependencies,
  clientId: string,
): OAuthClientPublicInfo | null {
  const row = deps.sql
    .exec<{
      client_id: string;
      client_name: string;
      redirect_uris_json: string;
      scope: string;
    }>(
      "SELECT client_id, client_name, redirect_uris_json, scope FROM _oauth_clients WHERE client_id = ?",
      clientId,
    )
    .toArray()[0];
  if (!row) return null;
  return {
    clientId: row.client_id,
    clientName: row.client_name,
    redirectUris: JSON.parse(row.redirect_uris_json) as string[],
    scope: row.scope,
  };
}

/** RFC 7591 Dynamic Client Registration for interactive MCP OAuth 2.1 clients. */
export async function registerOAuthClient(
  deps: OrgOAuthDependencies,
  input: RegisterOAuthClientInput,
): Promise<RegisterOAuthClientResult> {
  deps.getOrgId();
  if (!Array.isArray(input.redirect_uris) || input.redirect_uris.length === 0) {
    throw new FlamingoError("INVALID_QUERY", "redirect_uris must be a non-empty array of URLs.");
  }
  for (const uri of input.redirect_uris) {
    if (typeof uri !== "string") {
      throw new FlamingoError("INVALID_QUERY", "Each redirect_uri must be a string.");
    }
    validateOAuthRedirectUri(uri);
  }

  let scope: string;
  if (input.scope === undefined) {
    scope = FLAMINGO_MCP_SCOPES.join(" ");
  } else {
    const requested = normalizeScopes(input.scope.split(/\s+/).filter(Boolean));
    const invalid = requested.filter((s) => !ALLOWED_OAUTH_SCOPES.has(s));
    if (requested.length === 0 || invalid.length > 0) {
      throw new FlamingoError(
        "INVALID_QUERY",
        invalid.length > 0
          ? `Disallowed OAuth scope(s): ${invalid.join(", ")}.`
          : "OAuth client scope must include at least one allowed scope.",
        { hint: `Allowed scopes: ${FLAMINGO_MCP_SCOPES.join(", ")}.` },
      );
    }
    scope = requested.join(" ");
  }

  const clientId = `clt_${generateSecret(12)}`;
  const clientName = input.client_name?.trim() || "MCP Client";
  const authMethod = input.token_endpoint_auth_method ?? "none";
  const grantTypes = input.grant_types ?? ["authorization_code"];
  const now = new Date().toISOString();

  deps.sql.exec(
    `INSERT INTO _oauth_clients
       (client_id, client_name, redirect_uris_json, token_endpoint_auth_method, grant_types_json, scope, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    clientId,
    clientName,
    JSON.stringify(input.redirect_uris),
    authMethod,
    JSON.stringify(grantTypes),
    scope,
    now,
  );

  return {
    client_id: clientId,
    client_name: clientName,
    redirect_uris: input.redirect_uris,
    token_endpoint_auth_method: authMethod,
    grant_types: grantTypes,
    scope,
  };
}

export function listOidcProviderSummariesSync(
  deps: OrgOAuthDependencies,
): Array<{ id: string; issuer: string }> {
  return deps.sql
    .exec<{ id: string; config_json: string }>("SELECT id, config_json FROM _oidc_providers")
    .toArray()
    .map((p) => {
      const cfg = JSON.parse(p.config_json) as OidcProviderConfig;
      return { id: p.id, issuer: cfg.issuer };
    });
}

export async function addOidcProvider(
  deps: OrgOAuthDependencies,
  config: OidcProviderConfig,
): Promise<OidcProviderConfig> {
  deps.getOrgId();
  const provider = { ...config, audience: requireOidcAudience(config, "INVALID_QUERY") };
  deps.sql.exec(
    "INSERT OR REPLACE INTO _oidc_providers (id, config_json) VALUES (?, ?)",
    provider.id,
    JSON.stringify(provider),
  );
  return provider;
}

export async function getOidcProviders(deps: OrgOAuthDependencies): Promise<OidcProviderConfig[]> {
  deps.getOrgId();
  return deps.sql
    .exec<{ config_json: string }>("SELECT config_json FROM _oidc_providers")
    .toArray()
    .map((r) => JSON.parse(r.config_json) as OidcProviderConfig);
}
