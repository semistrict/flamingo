import { FLAMINGO_MCP_SCOPES, FlamingoError, generateSecret, normalizeScopes } from "@flamingo/protocol";
import { sha256Hex, timingSafeEqualStrings } from "@flamingo/core";
import { validateOAuthRedirectUri } from "./clients.ts";
import type {
  CreateAuthorizationCodeInput,
  ExchangeAuthorizationCodeInput,
  OAuthTokenResponse,
  OrgOAuthDependencies,
} from "./types.ts";

const ALLOWED_MCP_SCOPES = new Set<string>(FLAMINGO_MCP_SCOPES);

/** Issue a single-use OAuth 2.1 Authorization Code bound to an S256 PKCE code_challenge. */
export async function createAuthorizationCode(
  deps: OrgOAuthDependencies,
  input: CreateAuthorizationCodeInput,
): Promise<{ code: string; expiresIn: number }> {
  deps.getOrgId();
  if (input.codeChallengeMethod !== "S256" || !input.codeChallenge) {
    throw new FlamingoError(
      "INVALID_QUERY",
      "OAuth 2.1 requires PKCE with code_challenge_method='S256' and non-empty code_challenge.",
    );
  }

  const client = deps.sql
    .exec<{ redirect_uris_json: string; scope: string }>(
      "SELECT redirect_uris_json, scope FROM _oauth_clients WHERE client_id = ?",
      input.clientId,
    )
    .toArray()[0];
  if (!client) {
    throw new FlamingoError("UNAUTHENTICATED", `Unknown OAuth client_id '${input.clientId}'.`);
  }
  const allowedRedirects = JSON.parse(client.redirect_uris_json) as string[];
  if (!allowedRedirects.includes(input.redirectUri)) {
    throw new FlamingoError("INVALID_QUERY", "redirect_uri is not registered for this client_id.");
  }
  validateOAuthRedirectUri(input.redirectUri);

  // Intersect requested scopes with both the client's registered scopes and FLAMINGO_MCP_SCOPES (never '*').
  const clientScopes = new Set(
    normalizeScopes(client.scope.split(/\s+/).filter(Boolean)).filter((s) => ALLOWED_MCP_SCOPES.has(s)),
  );
  const requestedScopes = normalizeScopes(input.scopes);
  const grantedScopes = requestedScopes.filter((s) => clientScopes.has(s));
  if (grantedScopes.length === 0) {
    throw new FlamingoError(
      "FORBIDDEN_SCOPE",
      "None of the requested OAuth scopes are permitted for this client.",
      { details: { requestedScopes, allowedScopes: [...clientScopes] } },
    );
  }

  const code = `flgc_${generateSecret(24)}`;
  const codeHash = await sha256Hex(code);
  const expiresIn = 300;
  const expiresAt = Date.now() + expiresIn * 1000;

  deps.sql.exec(
    `INSERT INTO _oauth_auth_codes
       (code_hash, client_id, redirect_uri, user_id, code_challenge, code_challenge_method, scopes_json, resource, database_id, session_id, expires_at, used_at)
       VALUES (?, ?, ?, ?, ?, 'S256', ?, ?, ?, ?, ?, NULL)`,
    codeHash,
    input.clientId,
    input.redirectUri,
    input.userId,
    input.codeChallenge,
    JSON.stringify(grantedScopes),
    input.resource ?? null,
    input.databaseId ?? null,
    input.sessionId ?? null,
    expiresAt,
  );

  return { code, expiresIn };
}

/** Exchange a single-use PKCE S256 authorization code for an OAuth 2.1 bearer token. */
export async function exchangeAuthorizationCode(
  deps: OrgOAuthDependencies,
  input: ExchangeAuthorizationCodeInput,
): Promise<OAuthTokenResponse> {
  const orgId = deps.getOrgId();
  const codeHash = await sha256Hex(input.code);

  const row = deps.sql
    .exec<{
      client_id: string;
      redirect_uri: string;
      user_id: string;
      code_challenge: string;
      scopes_json: string;
      database_id: string | null;
      session_id: string | null;
      expires_at: number;
      used_at: number | null;
    }>("SELECT * FROM _oauth_auth_codes WHERE code_hash = ?", codeHash)
    .toArray()[0];

  if (!row) {
    throw new FlamingoError("UNAUTHENTICATED", "Invalid authorization code.");
  }
  if (row.used_at !== null) {
    throw new FlamingoError("UNAUTHENTICATED", "Authorization code has already been used.");
  }
  if (row.expires_at <= Date.now()) {
    throw new FlamingoError("TOKEN_EXPIRED", "Authorization code has expired.");
  }
  if (row.client_id !== input.clientId || row.redirect_uri !== input.redirectUri) {
    throw new FlamingoError("UNAUTHENTICATED", "client_id or redirect_uri mismatch.");
  }

  // Verify PKCE S256: BASE64URL(SHA256(ASCII(code_verifier))) === code_challenge
  const computedChallenge = await pkceS256Challenge(input.codeVerifier);
  if (!(await timingSafeEqualStrings(computedChallenge, row.code_challenge))) {
    throw new FlamingoError("UNAUTHENTICATED", "Invalid PKCE code_verifier.");
  }

  const ttl = Math.min(Math.max(input.ttlSeconds ?? 3600, 60), 86400);
  const expiresAt = Date.now() + ttl * 1000;
  const token = `flgo_${orgId}_${generateSecret(24)}`;
  const tokenHash = await sha256Hex(token);
  const scopes = JSON.parse(row.scopes_json) as string[];
  const now = Date.now();

  deps.transactionSync(() => {
    const check = deps.sql
      .exec<{ used_at: number | null }>(
        "SELECT used_at FROM _oauth_auth_codes WHERE code_hash = ?",
        codeHash,
      )
      .toArray()[0];
    if (!check || check.used_at !== null) {
      throw new FlamingoError("UNAUTHENTICATED", "Authorization code has already been used.");
    }
    deps.sql.exec(
      "UPDATE _oauth_auth_codes SET used_at = ? WHERE code_hash = ?",
      now,
      codeHash,
    );
    deps.sql.exec(
      `INSERT INTO _oauth_tokens
         (token_hash, principal_id, principal_type, agent_kind, scopes_json, database_id, session_id, expires_at, created_at)
         VALUES (?, ?, 'user', NULL, ?, ?, ?, ?, ?)`,
      tokenHash,
      row.user_id,
      row.scopes_json,
      row.database_id,
      row.session_id,
      expiresAt,
      new Date(now).toISOString(),
    );
  });

  return {
    access_token: token,
    token_type: "Bearer",
    expires_in: ttl,
    scope: scopes.join(" "),
  };
}

async function pkceS256Challenge(verifier: string): Promise<string> {
  const bytes = new TextEncoder().encode(verifier);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  let binary = "";
  for (const b of new Uint8Array(digest)) {
    binary += String.fromCharCode(b);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
