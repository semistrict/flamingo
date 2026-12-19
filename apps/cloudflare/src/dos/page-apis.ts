import {
  FlamingoError,
  isSecretRef,
  PageApiSchema,
  RESERVED_APIS_COLLECTION,
  resolveOAuthConfig,
  type AuthContext,
  type PageApi,
  type PageApiOAuth,
  type PageApiStatus,
  type RecordEnvelope,
} from "@flamingo/protocol";
import { LEGACY_KEY_ID, type DatabaseKeyring, type SealedValue } from "./database-keyring.ts";
import type { SecretStore } from "./secret-store.ts";

/**
 * Outside APIs installed in a database (`flamingo:apis`): validation, credential lookup, and
 * OAuth connections. Pure storage logic; `DatabaseDO` does authorization (rules, roles).
 */

export const PAGE_API_TABLES_SQL = `
  CREATE TABLE IF NOT EXISTS _api_generations (alias TEXT PRIMARY KEY, generation TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS _api_connections (
    api_id TEXT NOT NULL,
    principal TEXT NOT NULL,
    key_id TEXT NOT NULL DEFAULT '${LEGACY_KEY_ID}',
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
  ["_api_connections", "key_id", `TEXT NOT NULL DEFAULT '${LEGACY_KEY_ID}'`],
];

/** Connection key of an OAuth API whose tokens are shared by everyone (`tokens: "installer"`). */
export const INSTALLER_PRINCIPAL = "installer";
/** Refresh access tokens this long before they expire. */
const TOKEN_REFRESH_MARGIN_MS = 60_000;

export interface InstalledApi {
  id: string;
  path: string;
  record: RecordEnvelope;
  api: PageApi;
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
export function apiBinding(api: PageApi): string {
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

export function parsePageApi(data: unknown): PageApi {
  const parsed = PageApiSchema.safeParse(data);
  if (!parsed.success) {
    throw new FlamingoError(
      "INVALID_QUERY",
      `Invalid ${RESERVED_APIS_COLLECTION} document: ${parsed.error.issues
        .map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`)
        .join("; ")}`,
      { details: { issues: parsed.error.issues } },
    );
  }
  return parsed.data;
}

/** What an API connection's sealed tokens are bound to. */
export function connectionAad(apiId: string, principal: string): string {
  return `${RESERVED_APIS_COLLECTION}/${apiId}#connection:${principal}`;
}

export class PageApiStore {
  constructor(
    private readonly sql: SqlStorage,
    private readonly secrets: SecretStore,
    private readonly keyring: DatabaseKeyring,
    /** The documents of `flamingo:apis`, in path order. */
    private readonly apiRecords: () => RecordEnvelope[],
  ) {}

  listSync(): InstalledApi[] {
    return this.apiRecords().map((record) => ({ id: record.id, path: record.path, record, api: parsePageApi(record.data) }));
  }

  getSync(apiId: string): InstalledApi {
    const found = this.listSync().find((a) => a.id === apiId);
    if (!found) {
      throw new FlamingoError("NOT_FOUND", `No outside API '${apiId}' is installed in ${RESERVED_APIS_COLLECTION}.`, {
        hint: "List installed APIs with apis_manage({ action: 'list' }) (MCP) or site.apis.list() (pages).",
      });
    }
    return found;
  }

  findByHostSync(host: string): InstalledApi | null {
    const matches = this.listSync().filter((a) => a.api.hosts.includes(host));
    if (matches.length > 1) throw new FlamingoError("INVALID_QUERY", "Multiple APIs use this host. Select one with site.apis.open(name).");
    return matches[0] ?? null;
  }

  /** Validate an API document about to be written at `path`: schema, and hosts unclaimed by other APIs. */
  validateSync(path: string, data: Record<string, unknown>): PageApi {
    const api = parsePageApi(data);
    for (const other of this.listSync()) {
      if (other.path === path || (api.auth.type === "connection" && other.api.auth.type === "connection")) continue;
      const clash = api.hosts.find((h) => other.api.hosts.includes(h));
      if (clash) {
        throw new FlamingoError(
          "INVALID_QUERY",
          `Host '${clash}' is already served by outside API '${other.id}'; each host belongs to one API.`,
          { details: { host: clash, apiId: other.id } },
        );
      }
    }
    return api;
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

  private async credentialValue(
    installed: InstalledApi,
    sealed: Map<string, SealedValue>,
    fieldPath: string,
    value: unknown,
  ): Promise<{ value: string; isSecret: boolean }> {
    if (typeof value === "string") return { value, isSecret: false };
    const stored = isSecretRef(value) ? sealed.get(fieldPath) : undefined;
    const secret = stored ? await this.secrets.decrypt(installed.path, fieldPath, stored) : null;
    if (secret === null) {
      throw new FlamingoError(
        "FORBIDDEN_SCOPE",
        `Outside API '${installed.id}' has no value for '${fieldPath}' (secrets are not copied with templates or clones).`,
        { hint: `A database owner must set it: write { "$secret": "<value>" } to ${installed.path} field '${fieldPath}'.` },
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

  /** Forget every connection of an API (when its document is deleted). */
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

  status(installed: InstalledApi, auth: AuthContext): Omit<PageApiStatus, "connectUrl"> {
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

function oauthAuth(installed: InstalledApi): PageApiOAuth {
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
