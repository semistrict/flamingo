import {
  FlamingoError,
  isSecretRef,
  SiteApiSchema,
  resolveOAuthConfig,
  WEBHOOK_SECRET_FIELD,
  type ApiWebhook,
  type AuthContext,
  type SiteApi,
  type SiteApiOAuth,
  type SiteApiStatus,
  type RecordEnvelope,
  type SecretRef,
} from "@flamingo/protocol";
import type { DatabaseKeyring, SealedValue } from "./database-keyring.ts";
import type { SecretStore } from "./secret-store.ts";

/**
 * Outside APIs deployed from Git (`apis/*.jsonc` -> derived `_site_apis` table):
 * validation, credential lookup, anti-exfiltration rebind checks, and OAuth connections.
 * Virtual Security Rules paths remain `flamingo:apis/{apiId}` for `allow invoke`.
 */

export const API_VIRTUAL_COLLECTION = "flamingo:apis";

export function apiVirtualPath(apiId: string): string {
  return `${API_VIRTUAL_COLLECTION}/${apiId}`;
}

export const PAGE_API_TABLES_SQL = `
  CREATE TABLE IF NOT EXISTS _site_apis (
    id TEXT PRIMARY KEY,
    api_json TEXT NOT NULL,
    binding TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS _api_generations (alias TEXT PRIMARY KEY, generation TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS _api_connections (
    api_id TEXT NOT NULL,
    principal TEXT NOT NULL,
    key_id TEXT NOT NULL,
    iv TEXT NOT NULL,
    ct TEXT NOT NULL,
    expires_at INTEGER,
    scopes_json TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (api_id, principal)
  );
  CREATE TABLE IF NOT EXISTS _secret_requests (
    id TEXT PRIMARY KEY,
    record_path TEXT NOT NULL,
    field_path TEXT NOT NULL,
    label TEXT,
    requested_by TEXT,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    fulfilled_at INTEGER,
    binding TEXT
  );
`;

/** Columns added after a table first shipped: `[table, column, type]`. */
export const PAGE_API_COLUMN_MIGRATIONS: ReadonlyArray<readonly [string, string, string]> = [
  ["_secret_requests", "binding", "TEXT"],
];

/** Connection key of an OAuth API whose tokens are shared by everyone (`tokens: "installer"`). */
export const INSTALLER_PRINCIPAL = "installer";
/** Refresh access tokens this long before they expire. */
const TOKEN_REFRESH_MARGIN_MS = 60_000;

export interface InstalledApi {
  id: string;
  path: string;
  /** Synthetic document envelope exposed as `resource` to `allow invoke` Security Rules. */
  record: RecordEnvelope;
  api: SiteApi;
  updatedAt: string;
}

export interface ApiTokens {
  accessToken: string;
  refreshToken: string | null;
  /** Unix ms, or `null` if the provider did not say. */
  expiresAt: number | null;
  scopes: string[];
}

/** How the Worker should send a request to an installed API. */
export interface ApiCallPlan {
  shared?: boolean;
  tools?: string[];
  apiId: string;
  headers: Record<string, string>;
  query: Record<string, string>;
  /** Decrypted secret credential values injected into this call (never non-secret defaults). */
  secretValues?: string[];
  /** True when at least one query parameter carries a secret credential. */
  hasSecretQuery?: boolean;
}

/** A plan, or the OAuth connection that must be refreshed first (`DatabaseDO` does that). */
export type ApiCallStep =
  | ({ kind: "send" } & ApiCallPlan)
  | {
      kind: "refresh";
      apiId: string;
      principal: string;
      client: ApiOAuthClient;
      refreshToken: string;
      /** The connection row being refreshed (its ciphertext): it is replaced only if unchanged. */
      revision: string;
    };

/** A connection's tokens encrypted for storage. */
export interface SealedConnection extends SealedValue {
  expiresAt: number | null;
  scopes: string[];
}

export interface ApiOAuthClient {
  apiId: string;
  principal: string;
  /** {@link apiBinding} of the API when this client was read. */
  binding: string;
  tokenUrl: string;
  clientId: string;
  clientSecret: string;
  tokenResponsePath: string | null;
}

export interface ApiOAuthStart {
  apiId: string;
  principal: string;
  /** {@link apiBinding} of the API when the sign-in started; the callback must still match it. */
  binding: string;
  authorizeUrl: string;
  clientId: string;
  scopes: string[];
  scopeParam: string;
  scopeSeparator: string;
  authorizeParams: Record<string, string>;
}

/**
 * What credentials of an API are bound to: where they may be sent (hosts) and, for OAuth, which
 * client and endpoints issued them. Changing it invalidates stored secrets and connections, so a
 * owner editing an API cannot redirect credentials (theirs or viewers') to a new destination.
 */
export function apiBinding(api: SiteApi): string {
  const auth = api.auth;
  return JSON.stringify({
    hosts: [...api.hosts].sort(),
    type: auth.type,
    oauth:
      auth.type === "oauth2"
        ? {
            ...resolveOAuthConfig(auth),
            clientId: auth.clientId,
          }
        : null,
  });
}

export function parsePageApi(data: unknown): SiteApi {
  const parsed = SiteApiSchema.safeParse(data);
  if (!parsed.success) {
    throw new FlamingoError(
      "INVALID_QUERY",
      `Invalid outside API manifest: ${parsed.error.issues
        .map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`)
        .join("; ")}`,
      { details: { issues: parsed.error.issues } },
    );
  }
  return parsed.data;
}

/** Field paths on an API manifest that may hold a runtime-entered `$secret`. */
export function apiSecretFieldPaths(api: SiteApi): Set<string> {
  const fields = new Set<string>();
  if (api.auth.type === "oauth2") {
    fields.add("auth.clientSecret");
  } else if (api.auth.type === "headers") {
    for (const [name, value] of Object.entries(api.auth.headers)) {
      if (value === null || isSecretRef(value)) fields.add(`auth.headers.${name}`);
    }
    for (const [name, value] of Object.entries(api.auth.query)) {
      if (value === null || isSecretRef(value)) fields.add(`auth.query.${name}`);
    }
  }
  if (api.webhook) fields.add(WEBHOOK_SECRET_FIELD);
  return fields;
}

/** Replace secret-capable fields on `api` with masked `{ $secret: true, hint, setAt }` refs when set. */
function maskApiDataWithHints(
  api: SiteApi,
  hints: ReadonlyMap<string, { hint: string; setAt: string }>,
): Record<string, unknown> {
  const out = structuredClone(api) as unknown as Record<string, unknown>;
  const auth = out.auth as Record<string, unknown>;
  if (api.auth.type === "oauth2") {
    const stored = hints.get("auth.clientSecret");
    auth.clientSecret = stored ? ({ $secret: true, hint: stored.hint, setAt: stored.setAt } satisfies SecretRef) : null;
  } else if (api.auth.type === "headers") {
    const headers = auth.headers as Record<string, unknown>;
    for (const [name, val] of Object.entries(api.auth.headers)) {
      if (typeof val === "string") continue;
      const stored = hints.get(`auth.headers.${name}`);
      headers[name] = stored ? ({ $secret: true, hint: stored.hint, setAt: stored.setAt } satisfies SecretRef) : null;
    }
    const query = auth.query as Record<string, unknown>;
    for (const [name, val] of Object.entries(api.auth.query)) {
      if (typeof val === "string") continue;
      const stored = hints.get(`auth.query.${name}`);
      query[name] = stored ? ({ $secret: true, hint: stored.hint, setAt: stored.setAt } satisfies SecretRef) : null;
    }
  }
  if (api.webhook) {
    const stored = hints.get(WEBHOOK_SECRET_FIELD);
    out.webhook = { ...api.webhook, secret: stored ? ({ $secret: true, hint: stored.hint, setAt: stored.setAt } satisfies SecretRef) : null };
  }
  return out;
}

/** What an API connection's sealed tokens are bound to. */
export function connectionAad(apiId: string, principal: string): string {
  return `${apiVirtualPath(apiId)}#connection:${principal}`;
}

type SiteApiRow = {
  id: string;
  api_json: string;
  binding: string;
  updated_at: string;
};

export class PageApiStore {
  constructor(
    private readonly sql: SqlStorage,
    private readonly secrets: SecretStore,
    private readonly keyring: DatabaseKeyring,
  ) {}

  #rowToInstalled(row: SiteApiRow): InstalledApi {
    const api = parsePageApi(JSON.parse(row.api_json));
    const path = apiVirtualPath(row.id);
    const hints = this.secrets.hintsSync(path);
    const maskedData = maskApiDataWithHints(api, hints);
    const record: RecordEnvelope = {
      id: row.id,
      path,
      collection: API_VIRTUAL_COLLECTION,
      version: 1,
      createdAt: row.updated_at,
      updatedAt: row.updated_at,
      ownerId: null,
      sessionId: null,
      createdBy: null,
      updatedBy: null,
      data: maskedData,
    };
    return { id: row.id, path, record, api, updatedAt: row.updated_at };
  }

  listSync(): InstalledApi[] {
    return this.sql
      .exec<SiteApiRow>("SELECT id, api_json, binding, updated_at FROM _site_apis ORDER BY id ASC")
      .toArray()
      .map((row) => this.#rowToInstalled(row));
  }

  listIdsSync(): string[] {
    return this.sql
      .exec<{ id: string }>("SELECT id FROM _site_apis ORDER BY id ASC LIMIT 50")
      .toArray()
      .map((r) => r.id);
  }

  getSync(apiId: string): InstalledApi {
    const row = this.sql
      .exec<SiteApiRow>("SELECT id, api_json, binding, updated_at FROM _site_apis WHERE id = ?", apiId)
      .toArray()[0];
    if (!row) {
      throw new FlamingoError("NOT_FOUND", `No outside API '${apiId}' is installed.`, {
        hint: "List installed APIs with apis_manage({ action: 'list' }) (MCP) or site.apis.list() (pages). Declare APIs in apis/*.jsonc and push via Git.",
      });
    }
    return this.#rowToInstalled(row);
  }

  findByHostSync(host: string): InstalledApi | null {
    const matches = this.listSync().filter((a) => a.api.hosts.includes(host));
    if (matches.length > 1) throw new FlamingoError("INVALID_QUERY", "Multiple APIs use this host. Select one with site.apis.open(name).");
    return matches[0] ?? null;
  }

  /**
   * Reconcile derived `_site_apis` from a validated Git commit tree inside `transactionSync()`.
   * Preserves the anti-credential-exfiltration invariant: if an API's `apiBinding()` (hosts or
   * OAuth client/endpoints) changes, all `_api_connections`, `_api_generations`, and bound
   * `_secrets` for that API are immediately dropped.
   */
  syncFromGitSync(
    apis: ReadonlyArray<{ id: string; api: SiteApi }>,
    nowIso: string,
  ): { changed: boolean; reboundIds: string[]; removedIds: string[] } {
    const existingRows = this.sql
      .exec<SiteApiRow>("SELECT id, api_json, binding, updated_at FROM _site_apis")
      .toArray();
    const existingById = new Map(existingRows.map((row) => [row.id, row]));
    const nextIds = new Set(apis.map((a) => a.id));

    let changed = false;
    const reboundIds: string[] = [];
    const removedIds: string[] = [];

    for (const prev of existingRows) {
      if (!nextIds.has(prev.id)) {
        this.sql.exec("DELETE FROM _site_apis WHERE id = ?", prev.id);
        this.deleteApiSync(prev.id);
        this.secrets.deleteRecordSync(apiVirtualPath(prev.id));
        removedIds.push(prev.id);
        changed = true;
      }
    }

    for (const { id, api } of apis) {
      const nextJson = JSON.stringify(api);
      const nextBinding = apiBinding(api);
      const prev = existingById.get(id);
      if (prev) {
        if (prev.binding !== nextBinding) {
          // Anti-credential-exfiltration: host or OAuth client changed -> drop connections, generations, and bound secrets.
          this.deleteApiSync(id);
          this.secrets.deleteRecordSync(apiVirtualPath(id));
          if (api.auth.type === "connection") {
            this.newGeneration(id);
          }
          reboundIds.push(id);
          changed = true;
        } else {
          if (prev.api_json !== nextJson) {
            if (api.auth.type === "connection") {
              this.newGeneration(id);
            }
            changed = true;
          }
          // Prune any secret fields no longer declared on this API.
          this.secrets.pruneFieldsSync(apiVirtualPath(id), apiSecretFieldPaths(api));
        }
        if (prev.api_json !== nextJson || prev.binding !== nextBinding) {
          this.sql.exec(
            "UPDATE _site_apis SET api_json = ?, binding = ?, updated_at = ? WHERE id = ?",
            nextJson,
            nextBinding,
            nowIso,
            id,
          );
        }
      } else {
        this.sql.exec(
          "INSERT INTO _site_apis (id, api_json, binding, updated_at) VALUES (?, ?, ?, ?)",
          id,
          nextJson,
          nextBinding,
          nowIso,
        );
        if (api.auth.type === "connection") {
          this.newGeneration(id);
        }
        changed = true;
      }
    }

    return { changed, reboundIds, removedIds };
  }

  purgeSync(): void {
    this.sql.exec(`
      DELETE FROM _site_apis;
      DELETE FROM _api_generations;
      DELETE FROM _api_connections;
      DELETE FROM _secret_requests;
    `);
  }

  /**
   * Static headers and query parameters of a `headers` API, with secrets decrypted. Call it in
   * the same synchronous step that read `installed`: the secrets are snapshotted before any await.
   */
  async staticCredentials(installed: InstalledApi): Promise<{
    headers: Record<string, string>;
    query: Record<string, string>;
    secretValues: string[];
    hasSecretQuery: boolean;
  }> {
    const { auth } = installed.api;
    if (auth.type !== "headers") return { headers: {}, query: {}, secretValues: [], hasSecretQuery: false };
    const sealed = this.secrets.snapshotSync(installed.path);
    const secretValues: string[] = [];
    let hasSecretQuery = false;
    const resolve = async (group: "headers" | "query", values: Record<string, unknown>) => {
      const out: Record<string, string> = {};
      for (const [name, value] of Object.entries(values)) {
        const resolved = await this.credentialValue(installed, sealed, `auth.${group}.${name}`, value);
        out[name] = resolved.value;
        if (resolved.isSecret) {
          secretValues.push(resolved.value);
          if (group === "query") hasSecretQuery = true;
        }
      }
      return out;
    };
    return {
      headers: await resolve("headers", auth.headers),
      query: await resolve("query", auth.query),
      secretValues,
      hasSecretQuery,
    };
  }

  /** API `apiId`'s webhook, and the secret shared with its sender (`null` until entered). `null`: it has none. */
  async webhook(apiId: string): Promise<{ webhook: ApiWebhook; secret: string | null } | null> {
    const installed = this.getSync(apiId);
    if (!installed.api.webhook) return null;
    const sealed = this.secrets.snapshotSync(installed.path).get(WEBHOOK_SECRET_FIELD);
    return {
      webhook: installed.api.webhook,
      secret: sealed ? await this.secrets.decrypt(installed.path, WEBHOOK_SECRET_FIELD, sealed) : null,
    };
  }

  private async credentialValue(
    installed: InstalledApi,
    sealed: Map<string, SealedValue>,
    fieldPath: string,
    value: unknown,
  ): Promise<{ value: string; isSecret: boolean }> {
    if (typeof value === "string") return { value, isSecret: false };
    const stored = value === null || isSecretRef(value) ? sealed.get(fieldPath) : undefined;
    const secret = stored ? await this.secrets.decrypt(installed.path, fieldPath, stored) : null;
    if (secret === null) {
      throw new FlamingoError(
        "FORBIDDEN_SCOPE",
        `Outside API '${installed.id}' has no value for '${fieldPath}' (secrets are not stored in Git or copied with templates/clones).`,
        { hint: `A database owner must set it via apis_manage({ action: 'request_secret', path: '${installed.path}', field: '${fieldPath}' }).` },
      );
    }
    return { value: secret, isSecret: true };
  }

  /** The OAuth client of an API, with its secret decrypted (snapshotted like `staticCredentials`). */
  async oauthClient(installed: InstalledApi, principal: string): Promise<ApiOAuthClient> {
    const auth = oauthAuth(installed);
    const config = resolveOAuthConfig(auth);
    const sealed = this.secrets.snapshotSync(installed.path);
    return {
      apiId: installed.id,
      principal,
      binding: apiBinding(installed.api),
      tokenUrl: config.tokenUrl,
      clientId: auth.clientId,
      clientSecret: (await this.credentialValue(installed, sealed, "auth.clientSecret", auth.clientSecret)).value,
      tokenResponsePath: config.tokenResponsePath,
    };
  }

  oauthStart(installed: InstalledApi, principal: string): ApiOAuthStart {
    const auth = oauthAuth(installed);
    const config = resolveOAuthConfig(auth);
    return {
      apiId: installed.id,
      principal,
      binding: apiBinding(installed.api),
      authorizeUrl: config.authorizeUrl,
      clientId: auth.clientId,
      scopes: auth.scopes,
      scopeParam: config.scopeParam,
      scopeSeparator: config.scopeSeparator,
      authorizeParams: { ...config.authorizeParams },
    };
  }

  /** Whose connection an OAuth API uses for this signed-in caller. */
  principalFor(installed: InstalledApi, auth: AuthContext): string | null {
    return oauthAuth(installed).tokens === "installer" ? INSTALLER_PRINCIPAL : auth.uid;
  }

  /** The stored connection row (its ciphertext doubles as the connection's revision), or `null`. */
  connectionRowSync(apiId: string, principal: string): SealedValue | null {
    const row = this.sql
      .exec<{ key_id: string; iv: string; ct: string }>(
        "SELECT key_id, iv, ct FROM _api_connections WHERE api_id = ? AND principal = ?",
        apiId,
        principal,
      )
      .toArray()[0];
    return row ? { keyId: row.key_id, iv: row.iv, ct: row.ct } : null;
  }

  async decryptConnection(apiId: string, principal: string, row: SealedValue): Promise<ApiTokens> {
    return JSON.parse(await this.keyring.open("secrets", connectionAad(apiId, principal), row)) as ApiTokens;
  }

  hasConnectionSync(apiId: string, principal: string): boolean {
    return (
      this.sql
        .exec("SELECT 1 FROM _api_connections WHERE api_id = ? AND principal = ?", apiId, principal)
        .toArray().length > 0
    );
  }

  /** Encrypt tokens for storage (async: do it before the checks and the synchronous write). */
  async sealConnection(apiId: string, principal: string, tokens: ApiTokens): Promise<SealedConnection> {
    const sealed = await this.keyring.seal("secrets", connectionAad(apiId, principal), JSON.stringify(tokens));
    return { ...sealed, expiresAt: tokens.expiresAt, scopes: tokens.scopes };
  }

  writeConnectionSync(apiId: string, principal: string, sealed: SealedConnection): void {
    const now = new Date().toISOString();
    this.sql.exec(
      `INSERT INTO _api_connections (api_id, principal, key_id, iv, ct, expires_at, scopes_json, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(api_id, principal) DO UPDATE SET key_id = excluded.key_id, iv = excluded.iv, ct = excluded.ct,
         expires_at = excluded.expires_at, scopes_json = excluded.scopes_json, updated_at = excluded.updated_at`,
      apiId,
      principal,
      sealed.keyId,
      sealed.iv,
      sealed.ct,
      sealed.expiresAt,
      JSON.stringify(sealed.scopes),
      now,
      now,
    );
  }

  deleteConnectionSync(apiId: string, principal: string): void {
    this.sql.exec("DELETE FROM _api_connections WHERE api_id = ? AND principal = ?", apiId, principal);
  }

  newGeneration(alias: string) {
    this.sql.exec("INSERT OR REPLACE INTO _api_generations VALUES (?, ?)", alias, crypto.randomUUID());
  }

  generation(alias: string) {
    const read = () => this.sql.exec<{ generation: string }>("SELECT generation FROM _api_generations WHERE alias = ?", alias).toArray()[0];
    const current = read();
    if (current) return current.generation;
    this.newGeneration(alias);
    return read()!.generation;
  }

  /** Forget every connection and generation of an API (when removed or rebound). */
  deleteApiSync(apiId: string): void {
    this.sql.exec("DELETE FROM _api_generations WHERE alias = ?", apiId);
    this.sql.exec("DELETE FROM _api_connections WHERE api_id = ?", apiId);
  }

  /**
   * How to send a request to `installed` for `auth`, or which OAuth connection to refresh first.
   * Call it in the same synchronous step that read `installed` (state is snapshotted first).
   */
  async planCall(installed: InstalledApi, auth: AuthContext): Promise<ApiCallStep> {
    if (installed.api.auth.type === "connection") throw new FlamingoError("FORBIDDEN_SCOPE", "A connection grant is required.");
    if (installed.api.auth.type !== "oauth2") {
      return { kind: "send", apiId: installed.id, ...(await this.staticCredentials(installed)) };
    }
    const principal = this.principalFor(installed, auth);
    if (principal === null) {
      throw new FlamingoError("UNAUTHENTICATED", `Sign in to use outside API '${installed.id}'.`, {
        hint: "Each viewer connects their own account to this API, so a signed-in organization member is required.",
      });
    }
    const row = this.connectionRowSync(installed.id, principal);
    const clientPromise = this.oauthClient(installed, principal); // snapshots the client secret now
    // Only awaited for refreshes (it fails when the client secret is unset).
    clientPromise.catch(() => undefined);
    if (!row) throw notConnected(installed.id);
    const tokens = await this.decryptConnection(installed.id, principal, row);
    if (tokens.expiresAt !== null && tokens.expiresAt <= Date.now() + TOKEN_REFRESH_MARGIN_MS) {
      if (!tokens.refreshToken) throw notConnected(installed.id);
      return {
        kind: "refresh",
        apiId: installed.id,
        principal,
        client: await clientPromise,
        refreshToken: tokens.refreshToken,
        revision: row.ct,
      };
    }
    return {
      kind: "send",
      apiId: installed.id,
      headers: { Authorization: `Bearer ${tokens.accessToken}` },
      query: {},
      secretValues: [tokens.accessToken],
      hasSecretQuery: false,
    };
  }

  status(installed: InstalledApi, auth: AuthContext): Omit<SiteApiStatus, "connectUrl"> {
    const { api } = installed;
    if (api.auth.type !== "oauth2") {
      return { id: installed.id, name: api.name ?? null, hosts: api.hosts, auth: api.auth.type, tokens: null, connected: null };
    }
    const principal = this.principalFor(installed, auth);
    return {
      id: installed.id,
      name: api.name ?? null,
      hosts: api.hosts,
      auth: "oauth2",
      tokens: api.auth.tokens,
      connected: principal !== null && this.hasConnectionSync(installed.id, principal),
    };
  }
}

function oauthAuth(installed: InstalledApi): SiteApiOAuth {
  if (installed.api.auth.type !== "oauth2") {
    throw new FlamingoError("INVALID_QUERY", `Outside API '${installed.id}' does not sign in with OAuth.`);
  }
  return installed.api.auth;
}

export function notConnected(apiId: string): FlamingoError {
  return new FlamingoError("API_NOT_CONNECTED", `Outside API '${apiId}' is not connected.`, {
    details: { apiId },
  });
}
