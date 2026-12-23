import type { AuditActor, PrincipalType } from "@flamingo/protocol";
import type { SignInEnvOverrides } from "../../sign-in/types.ts";
import type { AuditEntryInput } from "../audit-log.ts";

export const OAUTH_TABLES_SQL = `
  CREATE TABLE IF NOT EXISTS _agents (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    kind TEXT NOT NULL,
    scopes_json TEXT NOT NULL,
    client_secret_hash TEXT NOT NULL,
    public_key_jwk TEXT,
    private_key_jwk TEXT,
    created_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS _api_keys (
    key_id TEXT PRIMARY KEY,
    secret_hash TEXT NOT NULL,
    principal_id TEXT NOT NULL,
    principal_type TEXT NOT NULL,
    scopes_json TEXT NOT NULL,
    database_id TEXT,
    created_at TEXT NOT NULL,
    revoked_at TEXT
  );

  CREATE TABLE IF NOT EXISTS _oauth_tokens (
    token_hash TEXT PRIMARY KEY,
    principal_id TEXT NOT NULL,
    principal_type TEXT NOT NULL,
    agent_kind TEXT,
    scopes_json TEXT NOT NULL,
    database_id TEXT,
    session_id TEXT,
    device_login_id TEXT,
    expires_at INTEGER NOT NULL,
    created_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS _device_logins (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    user_name TEXT,
    device_name TEXT NOT NULL,
    scopes_json TEXT NOT NULL,
    family_hash TEXT,
    refresh_hash TEXT NOT NULL,
    previous_refresh_hash TEXT,
    upstream_grant TEXT,
    refreshed_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    created_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS _oauth_clients (
    client_id TEXT PRIMARY KEY,
    client_name TEXT NOT NULL,
    redirect_uris_json TEXT NOT NULL,
    token_endpoint_auth_method TEXT NOT NULL DEFAULT 'none',
    grant_types_json TEXT NOT NULL,
    scope TEXT NOT NULL,
    created_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS _oauth_auth_codes (
    code_hash TEXT PRIMARY KEY,
    client_id TEXT NOT NULL,
    redirect_uri TEXT NOT NULL,
    user_id TEXT NOT NULL,
    code_challenge TEXT NOT NULL,
    code_challenge_method TEXT NOT NULL,
    scopes_json TEXT NOT NULL,
    resource TEXT,
    database_id TEXT,
    session_id TEXT,
    expires_at INTEGER NOT NULL,
    used_at INTEGER
  );

  CREATE TABLE IF NOT EXISTS _oidc_providers (
    id TEXT PRIMARY KEY,
    config_json TEXT NOT NULL
  );
`;

export const OAUTH_COLUMN_MIGRATIONS: ReadonlyArray<[table: string, column: string, definition: string]> = [
  ["_oauth_tokens", "device_login_id", "TEXT"],
  ["_device_logins", "family_hash", "TEXT"],
  ["_device_logins", "upstream_grant", "TEXT"],
  // Tokens given for a trusted issuer's assertion: who said so, and what it said of the user.
  ["_oauth_tokens", "issuer", "TEXT"],
  ["_oauth_tokens", "claims_json", "TEXT"],
];

/** Who vouched for a user, and what it said of them (`src/trusted-issuers/`). */
export interface Vouched {
  issuer: string;
  claims: { sub: string; name?: string };
}

export interface VerifiedCredential {
  orgId: string;
  principalId: string;
  principalType: PrincipalType;
  /** The person's display name, when the credential recorded it (device logins). */
  principalName?: string;
  scopes: string[];
  agentKind?: "coding" | "runtime";
  databaseId?: string;
  sessionId?: string;
  expiresAt?: number;
  /** For a token given for a trusted issuer's assertion. */
  vouched?: Vouched;
}

export interface OrgOAuthDependencies {
  sql: SqlStorage;
  transactionSync<T>(fn: () => T): T;
  getOrgId(): string;
  fallbackActor(ownerId: string | null): AuditActor;
  recordAuditSync(entry: AuditEntryInput): void;
  upsertAgentMember(input: {
    orgId: string;
    principalId: string;
    principalType: "agent";
    roles: string[];
    dbGrants: string[];
    opsQuotaLimit: number | null;
  }): Promise<unknown>;
  /**
   * Optional upstream provider revalidation hook for device logins carrying a sealed upstream grant.
   * Returns the next sealed grant to store, `null` when the user has lost access, or throws
   * `UPSTREAM_UNAVAILABLE` when the provider cannot be reached (failing refresh without ending login).
   */
  revalidateDeviceLoginGrant?(
    sealedGrant: string,
    envOverrides?: SignInEnvOverrides,
  ): Promise<string | null>;
}

export interface OAuthTokenResponse {
  access_token: string;
  token_type: "Bearer";
  expires_in: number;
  scope: string;
}

export interface AgentSummary {
  id: string;
  name: string;
  kind: "coding" | "runtime";
  scopes: string[];
  publicKeyJwk?: Record<string, unknown>;
}

export interface RegisterAgentInput {
  name: string;
  kind: "coding" | "runtime";
  scopes: string[];
  roles?: string[];
  dbGrants?: string[];
  opsQuotaLimit?: number | null;
  actor?: AuditActor | null;
}

export interface RegisterAgentResult {
  agentId: string;
  clientId: string;
  clientSecret: string;
  scopes: string[];
  publicKeyJwk: { kty?: string; crv?: string; x?: string; ext?: boolean; key_ops?: string[] };
}

export interface IssueApiKeyInput {
  principalId: string;
  principalType: PrincipalType;
  scopes: string[];
  databaseId?: string;
  actor?: AuditActor | null;
}

export interface RegisterOAuthClientInput {
  client_name?: string;
  redirect_uris: string[];
  token_endpoint_auth_method?: string;
  grant_types?: string[];
  scope?: string;
}

export interface RegisterOAuthClientResult {
  client_id: string;
  client_name: string;
  redirect_uris: string[];
  token_endpoint_auth_method: string;
  grant_types: string[];
  scope: string;
}

export interface CreateAuthorizationCodeInput {
  clientId: string;
  redirectUri: string;
  userId: string;
  codeChallenge: string;
  codeChallengeMethod: string;
  scopes: string[];
  resource?: string;
  databaseId?: string;
  sessionId?: string;
}

export interface ExchangeAuthorizationCodeInput {
  code: string;
  clientId: string;
  redirectUri: string;
  codeVerifier: string;
  ttlSeconds?: number;
}

export interface ExchangeAgentClientCredentialsInput {
  clientId: string;
  clientSecret: string;
  scope?: string;
  databaseId?: string;
  sessionId?: string;
  ttlSeconds?: number;
}

export interface IssueUserOAuthTokenInput {
  userId: string;
  scopes: string[];
  databaseId?: string;
  sessionId?: string;
  ttlSeconds?: number;
  /** The trusted issuer whose assertion the token is given for, and what it said of the user. */
  vouched?: Vouched;
}

export interface CreateDeviceLoginInput {
  userId: string;
  userName: string | null;
  deviceName: string;
  scopes: string[];
  upstreamGrant?: string | null;
}
