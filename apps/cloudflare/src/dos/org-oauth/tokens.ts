import {
  FlamingoError,
  generateSecret,
  type PrincipalType,
} from "@flamingo/protocol";
import { sha256Hex, timingSafeEqualStrings } from "@flamingo/core";
import type {
  ExchangeAgentClientCredentialsInput,
  IssueUserOAuthTokenInput,
  OAuthTokenResponse,
  OrgOAuthDependencies,
  VerifiedCredential,
  Vouched,
} from "./types.ts";

const DEFAULT_ACCESS_TOKEN_TTL_SECONDS = 3_600;

interface AccessTokenGrant {
  principalId: string;
  principalType: "user" | "agent";
  agentKind?: string;
  scopes: string[];
  databaseId?: string | null;
  sessionId?: string | null;
  /** The device login the token belongs to, revoked with it. */
  deviceLoginId?: string;
  /** Who vouched for the user, for a token given for an assertion. */
  vouched?: Vouched;
  ttlSeconds?: number;
}

/**
 * Make an access token (`flgo_<orgId>_<secret>`, routed by its own prefix). `storeSync` records it,
 * so callers can do that in one transaction with consuming whatever the token was exchanged for.
 */
export async function mintAccessToken(
  deps: OrgOAuthDependencies,
  grant: AccessTokenGrant,
): Promise<{ response: OAuthTokenResponse; storeSync(): void }> {
  const ttl = Math.min(Math.max(grant.ttlSeconds ?? DEFAULT_ACCESS_TOKEN_TTL_SECONDS, 60), 86400);
  const token = `flgo_${deps.getOrgId()}_${generateSecret(24)}`;
  const tokenHash = await sha256Hex(token);
  return {
    response: { access_token: token, token_type: "Bearer", expires_in: ttl, scope: grant.scopes.join(" ") },
    storeSync() {
      const now = Date.now();
      deps.sql.exec(
        `INSERT INTO _oauth_tokens
           (token_hash, principal_id, principal_type, agent_kind, scopes_json, database_id, session_id, device_login_id, issuer, claims_json, expires_at, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        tokenHash,
        grant.principalId,
        grant.principalType,
        grant.agentKind ?? null,
        JSON.stringify(grant.scopes),
        grant.databaseId ?? null,
        grant.sessionId ?? null,
        grant.deviceLoginId ?? null,
        grant.vouched?.issuer ?? null,
        grant.vouched ? JSON.stringify(grant.vouched.claims) : null,
        now + ttl * 1000,
        new Date(now).toISOString(),
      );
    },
  };
}

/**
 * OAuth 2.1 Client Credentials token exchange for registered Agents (and M2M MCP clients).
 * Returns an org-prefixed opaque OAuth 2.1 bearer token (`flgo_<orgId>_<secret>`)
 * so the Edge Worker routes verification directly to this OrgDO with zero global lookup DO.
 */
export async function exchangeAgentClientCredentials(
  deps: OrgOAuthDependencies,
  input: ExchangeAgentClientCredentialsInput,
): Promise<OAuthTokenResponse> {
  deps.getOrgId();
  const agent = deps.sql
    .exec<{
      id: string;
      kind: string;
      scopes_json: string;
      client_secret_hash: string;
    }>("SELECT id, kind, scopes_json, client_secret_hash FROM _agents WHERE id = ?", input.clientId)
    .toArray()[0];

  if (!agent) {
    throw new FlamingoError("UNAUTHENTICATED", "Unknown OAuth client_id.");
  }
  const candidateHash = await sha256Hex(input.clientSecret);
  if (!(await timingSafeEqualStrings(agent.client_secret_hash, candidateHash))) {
    throw new FlamingoError("UNAUTHENTICATED", "Invalid OAuth client_secret.");
  }

  const allowedScopes = JSON.parse(agent.scopes_json) as string[];
  const requestedScopes = input.scope ? input.scope.split(/\s+/).filter(Boolean) : allowedScopes;
  const grantedScopes = allowedScopes.includes("*")
    ? requestedScopes
    : requestedScopes.filter((s) => allowedScopes.includes(s));

  const token = await mintAccessToken(deps, {
    principalId: agent.id,
    principalType: "agent",
    agentKind: agent.kind,
    scopes: grantedScopes,
    databaseId: input.databaseId,
    sessionId: input.sessionId,
    ttlSeconds: input.ttlSeconds,
  });
  token.storeSync();
  return token.response;
}

/** The live tokens a user may hold from assertions: past this, the oldest go. */
const MAX_VOUCHED_TOKENS = 200;

/** Issue an OAuth 2.1 access token for an authenticated human user (interactive MCP PKCE flow, or an assertion). */
export async function issueUserOAuthToken(
  deps: OrgOAuthDependencies,
  input: IssueUserOAuthTokenInput,
): Promise<OAuthTokenResponse> {
  const { userId, ...grant } = input;
  const token = await mintAccessToken(deps, { ...grant, principalId: userId, principalType: "user" });
  token.storeSync();
  if (input.vouched) pruneVouchedTokensSync(deps, userId);
  return token.response;
}

/** These are replaced every few minutes, by many agents at once: keep no more than are of use. */
function pruneVouchedTokensSync(deps: OrgOAuthDependencies, userId: string): void {
  deps.sql.exec("DELETE FROM _oauth_tokens WHERE expires_at <= ?", Date.now());
  deps.sql.exec(
    `DELETE FROM _oauth_tokens WHERE principal_id = ?1 AND issuer IS NOT NULL AND token_hash NOT IN (
       SELECT token_hash FROM _oauth_tokens WHERE principal_id = ?1 AND issuer IS NOT NULL
       ORDER BY expires_at DESC, rowid DESC LIMIT ?2)`,
    userId,
    MAX_VOUCHED_TOKENS,
  );
}

export async function verifyOAuthToken(
  deps: OrgOAuthDependencies,
  token: string,
): Promise<VerifiedCredential | null> {
  const orgId = deps.getOrgId();
  const tokenHash = await sha256Hex(token);
  const row = deps.sql
    .exec<{
      principal_id: string;
      principal_type: string;
      agent_kind: string | null;
      scopes_json: string;
      database_id: string | null;
      session_id: string | null;
      expires_at: number;
      issuer: string | null;
      claims_json: string | null;
      user_name: string | null;
      agent_name: string | null;
    }>(
      `SELECT t.*, d.user_name, a.name AS agent_name FROM _oauth_tokens t
         LEFT JOIN _device_logins d ON d.id = t.device_login_id
         LEFT JOIN _agents a ON t.principal_type = 'agent' AND a.id = t.principal_id
         WHERE t.token_hash = ?`,
      tokenHash,
    )
    .toArray()[0];

  if (!row) return null;
  if (row.expires_at <= Date.now()) {
    throw new FlamingoError("TOKEN_EXPIRED", "OAuth 2.1 access token has expired.");
  }
  return {
    orgId,
    principalId: row.principal_id,
    principalType: row.principal_type as PrincipalType,
    principalName: row.user_name ?? row.agent_name ?? undefined,
    agentKind: (row.agent_kind as "coding" | "runtime" | null) ?? undefined,
    scopes: JSON.parse(row.scopes_json) as string[],
    databaseId: row.database_id ?? undefined,
    sessionId: row.session_id ?? undefined,
    expiresAt: row.expires_at,
    ...(row.issuer !== null && row.claims_json !== null
      ? { vouched: { issuer: row.issuer, claims: JSON.parse(row.claims_json) as Vouched["claims"] } }
      : {}),
  };
}
