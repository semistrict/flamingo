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

/** Prune expired OAuth tokens and single-use PKCE authorization codes. */
export function pruneExpiredSync(deps: OrgOAuthDependencies, now: number): void {
  deps.sql.exec("DELETE FROM _oauth_tokens WHERE expires_at < ?", now);
  deps.sql.exec("DELETE FROM _oauth_auth_codes WHERE expires_at < ?", now);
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
    try {
      new URL(uri);
    } catch {
      throw new FlamingoError("INVALID_QUERY", `Invalid redirect_uri '${uri}'.`);
    }
  }

  const clientId = `clt_${generateSecret(12)}`;
  const clientName = input.client_name?.trim() || "MCP Client";
  const authMethod = input.token_endpoint_auth_method ?? "none";
  const grantTypes = input.grant_types ?? ["authorization_code"];
  const scope = input.scope ?? FLAMINGO_MCP_SCOPES.join(" ");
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
