import {
  createId,
  FLAMINGO_MCP_SCOPES,
  FlamingoError,
  formatApiKey,
  generateSecret,
  normalizeScopes,
  type AuditActor,
  type OidcProviderConfig,
  type PrincipalType,
} from "@flamingo/protocol";
import {
  generateEd25519Keypair,
  sha256Hex,
  timingSafeEqualStrings,
} from "@flamingo/core";
import { requireOidcAudience } from "../auth.ts";
import type { AuditEntryInput } from "./audit-log.ts";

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

export interface VerifiedCredential {
  orgId: string;
  principalId: string;
  principalType: PrincipalType;
  scopes: string[];
  agentKind?: "coding" | "runtime";
  databaseId?: string;
  sessionId?: string;
  expiresAt?: number;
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
}

/**
 * Org-local Agent Registration, API Keys, OAuth 2.1 Clients / Auth Codes / Tokens,
 * and OIDC Providers store (`_agents`, `_api_keys`, `_oauth_clients`, `_oauth_auth_codes`,
 * `_oauth_tokens`, `_oidc_providers`).
 */
export class OrgOAuthStore {
  constructor(private readonly deps: OrgOAuthDependencies) {}

  /** Normalize tenant-era scope names in credential and OAuth client tables during migration. */
  migrateTenantScopesSync(): void {
    const { sql } = this.deps;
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
  pruneExpiredSync(now: number): void {
    this.deps.sql.exec("DELETE FROM _oauth_tokens WHERE expires_at < ?", now);
    this.deps.sql.exec("DELETE FROM _oauth_auth_codes WHERE expires_at < ?", now);
  }

  listAgentSummariesSync(): Array<{
    id: string;
    name: string;
    kind: "coding" | "runtime";
    scopes: string[];
    publicKeyJwk?: Record<string, unknown>;
  }> {
    return this.deps.sql
      .exec<{
        id: string;
        name: string;
        kind: string;
        scopes_json: string;
        public_key_jwk: string | null;
      }>("SELECT id, name, kind, scopes_json, public_key_jwk FROM _agents ORDER BY created_at ASC")
      .toArray()
      .map((a) => ({
        id: a.id,
        name: a.name,
        kind: a.kind as "coding" | "runtime",
        scopes: JSON.parse(a.scopes_json) as string[],
        ...(a.public_key_jwk
          ? { publicKeyJwk: JSON.parse(a.public_key_jwk) as Record<string, unknown> }
          : {}),
      }));
  }

  listOidcProviderSummariesSync(): Array<{ id: string; issuer: string }> {
    return this.deps.sql
      .exec<{ id: string; config_json: string }>("SELECT id, config_json FROM _oidc_providers")
      .toArray()
      .map((p) => {
        const cfg = JSON.parse(p.config_json) as OidcProviderConfig;
        return { id: p.id, issuer: cfg.issuer };
      });
  }

  async registerAgent(input: {
    name: string;
    kind: "coding" | "runtime";
    scopes: string[];
    roles?: string[];
    dbGrants?: string[];
    opsQuotaLimit?: number | null;
    actor?: AuditActor | null;
  }): Promise<{
    agentId: string;
    clientId: string;
    clientSecret: string;
    scopes: string[];
    publicKeyJwk: { kty?: string; crv?: string; x?: string; ext?: boolean; key_ops?: string[] };
  }> {
    const orgId = this.deps.getOrgId();
    const agentId = createId("agent");
    const clientSecret = generateSecret(24);
    const [secretHash, keypair] = await Promise.all([
      sha256Hex(clientSecret),
      generateEd25519Keypair(),
    ]);
    const now = new Date().toISOString();

    this.deps.transactionSync(() => {
      this.deps.sql.exec(
        `INSERT INTO _agents (id, name, kind, scopes_json, client_secret_hash, public_key_jwk, private_key_jwk, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        agentId,
        input.name,
        input.kind,
        JSON.stringify(input.scopes),
        secretHash,
        JSON.stringify(keypair.publicKeyJwk),
        JSON.stringify(keypair.privateKeyJwk),
        now,
      );
      this.deps.recordAuditSync({
        action: "agent.register",
        resourceType: "agent",
        resourceId: agentId,
        resourceName: input.name,
        actor: input.actor ?? this.deps.fallbackActor(null),
        details: { kind: input.kind, scopes: input.scopes },
        nowIso: now,
      });
    });

    // Register first-class MemberDO for this Agent via Workers RPC
    await this.deps.upsertAgentMember({
      orgId,
      principalId: agentId,
      principalType: "agent",
      roles: input.roles ?? ["agent"],
      dbGrants: input.dbGrants ?? ["*"],
      opsQuotaLimit: input.opsQuotaLimit ?? null,
    });

    return {
      agentId,
      clientId: agentId,
      clientSecret,
      scopes: input.scopes,
      publicKeyJwk: {
        kty: keypair.publicKeyJwk.kty,
        crv: keypair.publicKeyJwk.crv,
        x: keypair.publicKeyJwk.x,
        ext: keypair.publicKeyJwk.ext,
        key_ops: keypair.publicKeyJwk.key_ops,
      },
    };
  }

  async issueApiKey(input: {
    principalId: string;
    principalType: PrincipalType;
    scopes: string[];
    databaseId?: string;
    actor?: AuditActor | null;
  }): Promise<{ keyId: string; apiKey: string }> {
    const orgId = this.deps.getOrgId();
    const keyId = createId("key");
    const secret = generateSecret(24);
    const secretHash = await sha256Hex(secret);
    const now = new Date().toISOString();

    this.deps.transactionSync(() => {
      this.deps.sql.exec(
        `INSERT INTO _api_keys (key_id, secret_hash, principal_id, principal_type, scopes_json, database_id, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        keyId,
        secretHash,
        input.principalId,
        input.principalType,
        JSON.stringify(input.scopes),
        input.databaseId ?? null,
        now,
      );
      this.deps.recordAuditSync({
        action: "api_key.create",
        resourceType: "api_key",
        resourceId: keyId,
        resourceName: keyId,
        actor: input.actor ?? { id: input.principalId, type: input.principalType, source: "system" },
        details: {
          principalId: input.principalId,
          principalType: input.principalType,
          scopes: input.scopes,
          ...(input.databaseId ? { databaseId: input.databaseId } : {}),
        },
        nowIso: now,
      });
    });

    return {
      keyId,
      apiKey: formatApiKey(orgId, keyId, secret),
    };
  }

  async verifyApiKey(keyId: string, secret: string): Promise<VerifiedCredential | null> {
    const orgId = this.deps.getOrgId();
    const row = this.deps.sql
      .exec<{
        secret_hash: string;
        principal_id: string;
        principal_type: string;
        scopes_json: string;
        database_id: string | null;
        revoked_at: string | null;
      }>("SELECT * FROM _api_keys WHERE key_id = ?", keyId)
      .toArray()[0];

    if (!row || row.revoked_at) return null;
    const candidateHash = await sha256Hex(secret);
    const matches = await timingSafeEqualStrings(row.secret_hash, candidateHash);
    if (!matches) return null;

    let agentKind: "coding" | "runtime" | undefined;
    if (row.principal_type === "agent") {
      const agt = this.deps.sql
        .exec<{ kind: string }>("SELECT kind FROM _agents WHERE id = ?", row.principal_id)
        .toArray()[0];
      if (agt) agentKind = agt.kind as "coding" | "runtime";
    }

    return {
      orgId,
      principalId: row.principal_id,
      principalType: row.principal_type as PrincipalType,
      scopes: JSON.parse(row.scopes_json) as string[],
      agentKind,
      databaseId: row.database_id ?? undefined,
    };
  }

  /**
   * OAuth 2.1 Client Credentials token exchange for registered Agents (and M2M MCP clients).
   * Returns an org-prefixed opaque OAuth 2.1 bearer token (`flgo_<orgId>_<secret>`)
   * so the Edge Worker routes verification directly to this OrgDO with zero global lookup DO.
   */
  async exchangeAgentClientCredentials(input: {
    clientId: string;
    clientSecret: string;
    scope?: string;
    databaseId?: string;
    sessionId?: string;
    ttlSeconds?: number;
  }): Promise<{ access_token: string; token_type: "Bearer"; expires_in: number; scope: string }> {
    const orgId = this.deps.getOrgId();
    const agent = this.deps.sql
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

    const ttl = Math.min(Math.max(input.ttlSeconds ?? 3600, 60), 86400);
    const expiresAt = Date.now() + ttl * 1000;
    const rawSecret = generateSecret(24);
    const token = `flgo_${orgId}_${rawSecret}`;
    const tokenHash = await sha256Hex(token);

    this.deps.sql.exec(
      `INSERT INTO _oauth_tokens
       (token_hash, principal_id, principal_type, agent_kind, scopes_json, database_id, session_id, expires_at, created_at)
       VALUES (?, ?, 'agent', ?, ?, ?, ?, ?, ?)`,
      tokenHash,
      agent.id,
      agent.kind,
      JSON.stringify(grantedScopes),
      input.databaseId ?? null,
      input.sessionId ?? null,
      expiresAt,
      new Date().toISOString(),
    );

    return {
      access_token: token,
      token_type: "Bearer",
      expires_in: ttl,
      scope: grantedScopes.join(" "),
    };
  }

  /** Issue an OAuth 2.1 access token for an authenticated human user (interactive MCP PKCE flow). */
  async issueUserOAuthToken(input: {
    userId: string;
    scopes: string[];
    databaseId?: string;
    sessionId?: string;
    ttlSeconds?: number;
  }): Promise<{ access_token: string; token_type: "Bearer"; expires_in: number; scope: string }> {
    const orgId = this.deps.getOrgId();
    const ttl = Math.min(Math.max(input.ttlSeconds ?? 3600, 60), 86400);
    const expiresAt = Date.now() + ttl * 1000;
    const token = `flgo_${orgId}_${generateSecret(24)}`;
    const tokenHash = await sha256Hex(token);

    this.deps.sql.exec(
      `INSERT INTO _oauth_tokens
       (token_hash, principal_id, principal_type, agent_kind, scopes_json, database_id, session_id, expires_at, created_at)
       VALUES (?, ?, 'user', NULL, ?, ?, ?, ?, ?)`,
      tokenHash,
      input.userId,
      JSON.stringify(input.scopes),
      input.databaseId ?? null,
      input.sessionId ?? null,
      expiresAt,
      new Date().toISOString(),
    );

    return {
      access_token: token,
      token_type: "Bearer",
      expires_in: ttl,
      scope: input.scopes.join(" "),
    };
  }

  /** RFC 7591 Dynamic Client Registration for interactive MCP OAuth 2.1 clients. */
  async registerOAuthClient(input: {
    client_name?: string;
    redirect_uris: string[];
    token_endpoint_auth_method?: string;
    grant_types?: string[];
    scope?: string;
  }): Promise<{
    client_id: string;
    client_name: string;
    redirect_uris: string[];
    token_endpoint_auth_method: string;
    grant_types: string[];
    scope: string;
  }> {
    this.deps.getOrgId();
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
    const scope =
      input.scope ?? FLAMINGO_MCP_SCOPES.join(" ");
    const now = new Date().toISOString();

    this.deps.sql.exec(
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

  /** Issue a single-use OAuth 2.1 Authorization Code bound to an S256 PKCE code_challenge. */
  async createAuthorizationCode(input: {
    clientId: string;
    redirectUri: string;
    userId: string;
    codeChallenge: string;
    codeChallengeMethod: string;
    scopes: string[];
    resource?: string;
    databaseId?: string;
    sessionId?: string;
  }): Promise<{ code: string; expiresIn: number }> {
    this.deps.getOrgId();
    if (input.codeChallengeMethod !== "S256" || !input.codeChallenge) {
      throw new FlamingoError(
        "INVALID_QUERY",
        "OAuth 2.1 requires PKCE with code_challenge_method='S256' and non-empty code_challenge.",
      );
    }

    const client = this.deps.sql
      .exec<{ redirect_uris_json: string }>(
        "SELECT redirect_uris_json FROM _oauth_clients WHERE client_id = ?",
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

    const code = `flgc_${generateSecret(24)}`;
    const codeHash = await sha256Hex(code);
    const expiresIn = 300;
    const expiresAt = Date.now() + expiresIn * 1000;

    this.deps.sql.exec(
      `INSERT INTO _oauth_auth_codes
       (code_hash, client_id, redirect_uri, user_id, code_challenge, code_challenge_method, scopes_json, resource, database_id, session_id, expires_at, used_at)
       VALUES (?, ?, ?, ?, ?, 'S256', ?, ?, ?, ?, ?, NULL)`,
      codeHash,
      input.clientId,
      input.redirectUri,
      input.userId,
      input.codeChallenge,
      JSON.stringify(input.scopes),
      input.resource ?? null,
      input.databaseId ?? null,
      input.sessionId ?? null,
      expiresAt,
    );

    return { code, expiresIn };
  }

  /** Exchange a single-use PKCE S256 authorization code for an OAuth 2.1 bearer token. */
  async exchangeAuthorizationCode(input: {
    code: string;
    clientId: string;
    redirectUri: string;
    codeVerifier: string;
    ttlSeconds?: number;
  }): Promise<{ access_token: string; token_type: "Bearer"; expires_in: number; scope: string }> {
    const orgId = this.deps.getOrgId();
    const codeHash = await sha256Hex(input.code);

    const row = this.deps.sql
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

    this.deps.transactionSync(() => {
      const check = this.deps.sql
        .exec<{ used_at: number | null }>(
          "SELECT used_at FROM _oauth_auth_codes WHERE code_hash = ?",
          codeHash,
        )
        .toArray()[0];
      if (!check || check.used_at !== null) {
        throw new FlamingoError("UNAUTHENTICATED", "Authorization code has already been used.");
      }
      this.deps.sql.exec(
        "UPDATE _oauth_auth_codes SET used_at = ? WHERE code_hash = ?",
        now,
        codeHash,
      );
      this.deps.sql.exec(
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

  async verifyOAuthToken(token: string): Promise<VerifiedCredential | null> {
    const orgId = this.deps.getOrgId();
    const tokenHash = await sha256Hex(token);
    const row = this.deps.sql
      .exec<{
        principal_id: string;
        principal_type: string;
        agent_kind: string | null;
        scopes_json: string;
        database_id: string | null;
        session_id: string | null;
        expires_at: number;
      }>("SELECT * FROM _oauth_tokens WHERE token_hash = ?", tokenHash)
      .toArray()[0];

    if (!row) return null;
    if (row.expires_at <= Date.now()) {
      throw new FlamingoError("TOKEN_EXPIRED", "OAuth 2.1 access token has expired.");
    }
    return {
      orgId,
      principalId: row.principal_id,
      principalType: row.principal_type as PrincipalType,
      agentKind: (row.agent_kind as "coding" | "runtime" | null) ?? undefined,
      scopes: JSON.parse(row.scopes_json) as string[],
      databaseId: row.database_id ?? undefined,
      sessionId: row.session_id ?? undefined,
      expiresAt: row.expires_at,
    };
  }

  async addOidcProvider(config: OidcProviderConfig): Promise<OidcProviderConfig> {
    this.deps.getOrgId();
    const provider = { ...config, audience: requireOidcAudience(config, "INVALID_QUERY") };
    this.deps.sql.exec(
      "INSERT OR REPLACE INTO _oidc_providers (id, config_json) VALUES (?, ?)",
      provider.id,
      JSON.stringify(provider),
    );
    return provider;
  }

  async getOidcProviders(): Promise<OidcProviderConfig[]> {
    this.deps.getOrgId();
    return this.deps.sql
      .exec<{ config_json: string }>("SELECT config_json FROM _oidc_providers")
      .toArray()
      .map((r) => JSON.parse(r.config_json) as OidcProviderConfig);
  }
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
