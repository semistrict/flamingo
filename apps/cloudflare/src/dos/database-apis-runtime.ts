import {
  createId,
  doNames,
  findProviderById,
  FlamingoError,
  isPublicHostname,
  matchApiPath,
  matchProviderByHosts,
  parseDocumentPath,
  RESERVED_APIS_COLLECTION,
  type AuthContext,
  type PageApi,
  type PageApiGrantState,
  type PageApiStatus,
  type RecordEnvelope,
  type UsageMetric,
} from "@flamingo/protocol";
import { getAtFieldPath, isDatabaseOwner, setAtFieldPath } from "@flamingo/core";
import type { Env } from "../env.ts";
import { refreshTokens } from "../oauth-tokens.ts";
import { denied, type Consumer } from "./connections.ts";
import type { ColumnCodec } from "./data-codec.ts";
import type { DatabaseRolesStore } from "./database-roles.ts";
import type { DatabaseRulesStore } from "./database-rules.ts";
import {
  apiBinding,
  INSTALLER_PRINCIPAL,
  notConnected,
  parsePageApi,
  type ApiCallPlan,
  type ApiCallStep,
  type ApiOAuthClient,
  type ApiOAuthStart,
  type ApiTokens,
  type InstalledApi,
  type PageApiStore,
} from "./page-apis.ts";
import { hostsCover, type PersonalConnectionLookupInput } from "./personal-connections.ts";
import {
  accountOwner,
  canUsePersonalConnection,
  oauthSettings,
  providerFor,
  sharedApi,
  type SharedApiCallPlan,
} from "./shared-api.ts";

/** A one-time request for a person to enter a `$secret` value. */
export interface SecretRequestInfo {
  id: string;
  path: string;
  field: string;
  label: string | null;
  expiresAt: number;
  fulfilledAt: number | null;
}

const SECRET_REQUEST_TTL_MS = 60 * 60 * 1000;

function bearerPlan(apiId: string, accessToken: string): ApiCallPlan {
  return {
    apiId,
    headers: { Authorization: `Bearer ${accessToken}` },
    query: {},
    secretValues: [accessToken],
    hasSecretQuery: false,
  };
}

export interface DatabaseApisRuntimeMeta {
  orgId: string;
  databaseId: string;
}

export interface DatabaseApisRuntimeDependencies {
  /** Durable Object SQLite primitive only (never full ctx or DatabaseDO). */
  sql: SqlStorage;
  /** Worker bindings for OrgDO connection inspection and shared OAuth accounts. */
  env: Env;
  /** Installed outside APIs and OAuth connection storage sub-store. */
  pageApis: Pick<
    PageApiStore,
    | "principalFor"
    | "listSync"
    | "getSync"
    | "findByHostSync"
    | "generation"
    | "status"
    | "planCall"
    | "sealConnection"
    | "connectionRowSync"
    | "writeConnectionSync"
    | "oauthStart"
    | "oauthClient"
    | "deleteConnectionSync"
  >;
  /** Database-scoped roles sub-store for owner checks on secret requests. */
  rolesStore: Pick<DatabaseRolesStore, "assertOwner">;
  /** Security Rules sub-store for `allow invoke` checks. */
  rulesStore: Pick<DatabaseRulesStore, "rules">;
  /** Column codec for `_secret_requests.label` (reads plain text and legacy sealed BLOBs). */
  secretRequestLabel: ColumnCodec;
  /** Narrow DatabaseDO metadata, auth, quota, metering, and record callbacks. */
  getMetaOrThrow(): DatabaseApisRuntimeMeta;
  assertOrg(auth: AuthContext): DatabaseApisRuntimeMeta;
  hydrateAuth(auth: AuthContext): AuthContext;
  ensureQuota(meta: DatabaseApisRuntimeMeta, neededOps: number): Promise<void>;
  chargeUsageSync(auth: AuthContext, metric: UsageMetric, units: number, deductFromOpLease?: boolean): number;
  getRecordSync(docPath: string): RecordEnvelope | null;
  updateRecord(
    auth: AuthContext,
    rawPath: string,
    patch: Record<string, unknown>,
    opts?: {
      ifVersion?: number;
      _inTransaction?: (current: RecordEnvelope) => void;
    },
  ): Promise<RecordEnvelope>;
}

/**
 * Outside APIs (`flamingo:apis`) runtime authorization, OAuth connection lifecycle,
 * and human-entered one-time `$secret` requests sub-store for `DatabaseDO`.
 */
export class DatabaseApisRuntimeStore {
  private readonly apiRefreshes = new Map<string, Promise<ApiCallPlan | null>>();

  constructor(private readonly deps: DatabaseApisRuntimeDependencies) {}

  /* ----------------------------- Outside APIs (`flamingo:apis`) ----------------------------- */

  private assertInvokeAllowedSync(hydrated: AuthContext, installed: InstalledApi): void {
    this.deps.rulesStore
      .rules()
      .assertAllowed({ method: "invoke", path: installed.path, auth: hydrated, resource: installed.record });
  }

  /** Whether `hydrated` may inspect/invoke an installed API (`allow invoke` on `flamingo:apis/{apiId}`). */
  private canInspectPageApi(hydrated: AuthContext, installed: InstalledApi): boolean {
    return this.deps.rulesStore
      .rules()
      .authorize({ method: "invoke", path: installed.path, auth: hydrated, resource: installed.record }).allowed;
  }

  /** Whose OAuth connection `hydrated` uses for an API, enforcing who may manage the shared one. */
  private connectionPrincipalSync(hydrated: AuthContext, installed: InstalledApi, manage: boolean): string {
    const principal = this.deps.pageApis.principalFor(installed, hydrated);
    if (principal === null) {
      throw new FlamingoError("UNAUTHENTICATED", `Sign in to connect outside API '${installed.id}'.`);
    }
    if (manage && principal === INSTALLER_PRINCIPAL && !isDatabaseOwner(hydrated)) {
      throw new FlamingoError(
        "FORBIDDEN_SCOPE",
        `Only a database owner can connect or disconnect the shared account of outside API '${installed.id}'.`,
      );
    }
    return principal;
  }

  async connectionRequests(auth: AuthContext, maintained: string[]): Promise<Consumer[]> {
    this.deps.assertOrg(auth);
    const owner = isDatabaseOwner(this.deps.hydrateAuth(auth));
    return this.deps.pageApis
      .listSync()
      .filter(({ api }) => api.auth.type === "connection" && (owner || maintained.includes(api.auth.name)))
      .map((installed) => this.consumer(installed));
  }

  /** Internal grant review sees only a credential-free declaration. */
  async connectionRequest(alias: string, orgId: string): Promise<Consumer> {
    if (this.deps.getMetaOrThrow().orgId !== orgId) denied();
    const installed = this.deps.pageApis.getSync(alias);
    if (installed.api.auth.type !== "connection") denied("Install a connection declaration first.");
    return this.consumer(installed);
  }

  private consumer(installed: InstalledApi): Consumer {
    return {
      db: this.deps.getMetaOrThrow().databaseId,
      alias: installed.id,
      api: installed.api,
      generation: this.deps.pageApis.generation(installed.id),
    };
  }

  async viewerConnection(auth: AuthContext, alias: string): Promise<Consumer | null> {
    this.deps.assertOrg(auth);
    const installed = this.deps.pageApis.getSync(alias);
    if (installed.api.auth.type !== "connection") return null;
    this.assertInvokeAllowedSync(this.deps.hydrateAuth(auth), installed);
    return this.consumer(installed);
  }

  /** Inspect one installed API that this caller is authorized to invoke. */
  async inspectPageApi(
    auth: AuthContext,
    apiId: string,
  ): Promise<{
    id: string;
    api: PageApi;
    status: Omit<PageApiStatus, "connectUrl">;
    consumer: Consumer | null;
  }> {
    this.deps.assertOrg(auth);
    const hydrated = this.deps.hydrateAuth(auth);
    const installed = this.deps.pageApis.getSync(apiId);
    this.assertInvokeAllowedSync(hydrated, installed);
    return {
      id: installed.id,
      api: installed.api,
      status: this.deps.pageApis.status(installed, hydrated),
      consumer: installed.api.auth.type === "connection" ? this.consumer(installed) : null,
    };
  }

  /** APIs this caller may invoke, with OAuth connection status. */
  async listPageApis(auth: AuthContext): Promise<Array<Omit<PageApiStatus, "connectUrl">>> {
    this.deps.assertOrg(auth);
    const hydrated = this.deps.hydrateAuth(auth);
    const allowed = this.deps.pageApis.listSync().filter((a) => this.canInspectPageApi(hydrated, a));
    const consumers = allowed.filter((a) => a.api.auth.type === "connection").map((a) => this.consumer(a));
    const canUsePersonal = canUsePersonalConnection(hydrated) && Boolean(hydrated.uid);
    const personalLookups: PersonalConnectionLookupInput[] =
      consumers.length && canUsePersonal
        ? consumers.map((c) => ({
            name: (c.api.auth as Extract<PageApi["auth"], { type: "connection" }>).name,
            databaseId: c.db,
            apiAlias: c.alias,
            generation: c.generation,
            hosts: c.api.hosts,
            paths: c.api.paths,
            methods: c.api.methods,
          }))
        : [];
    const [inspected, personalStatuses] = consumers.length
      ? await Promise.all([
          this.deps.env.ORG_DO.getByName(doNames.org(hydrated.orgId)).inspectConnectionsForConsumers(
            consumers,
            hydrated,
          ),
          personalLookups.length
            ? accountOwner(this.deps.env, hydrated)
                .getPersonalConnectionStatuses(personalLookups)
                .catch(() => null)
            : Promise.resolve(null),
        ])
      : [[], null];
    const inspectedByAlias = new Map(inspected.map((item) => [item.alias, item]));
    const personalByAlias = new Map(
      personalStatuses ? personalLookups.map((req, idx) => [req.apiAlias, personalStatuses[idx] ?? null]) : [],
    );

    return Promise.all(
      allowed.map(async (a) => {
        const baseStatus = this.deps.pageApis.status(a, hydrated);
        if (a.api.auth.type !== "connection") {
          const providerEntry = matchProviderByHosts(a.api.hosts);
          const grantState: PageApiGrantState =
            baseStatus.auth === "oauth2" && baseStatus.connected === false ? "needs_connect" : "ready";
          return {
            ...baseStatus,
            ...(providerEntry ? { provider: providerEntry.id } : {}),
            connectionName: null,
            grantState,
            credentialSource: a.api.auth.type === "none" ? ("none" as const) : ("database" as const),
            personalSupported: false,
          };
        }
        const info = inspectedByAlias.get(a.id);
        const providerEntry =
          (info?.registration ? providerFor(info.registration) : undefined) ?? matchProviderByHosts(a.api.hosts);
        const common = {
          ...baseStatus,
          ...(providerEntry ? { provider: providerEntry.id } : {}),
          connectionName: a.api.auth.name,
        };
        if (info?.suspended) {
          return {
            ...common,
            needsGrant: true,
            grantState: "needs_setup" as const,
            credentialSource: "none" as const,
            personalSupported: false,
          };
        }
        const namedProvider = findProviderById(a.api.auth.name.toLowerCase());
        const isAws = Boolean(
          providerEntry?.awsOidc || info?.registration?.kind === "aws_oidc" || namedProvider?.awsOidc,
        );
        const hostsValid = a.api.hosts.length > 0 && a.api.hosts.every(isPublicHostname);
        const providerHostsValid =
          !namedProvider || namedProvider.id === "custom" || hostsCover(namedProvider.hosts, a.api.hosts);
        const personal = canUsePersonal && !isAws ? personalByAlias.get(a.id) ?? null : null;
        const personalSupported = Boolean(
          canUsePersonal &&
            !isAws &&
            hostsValid &&
            providerHostsValid &&
            (!personal?.hasSaved || personal.hostsMatch),
        );
        if (personalSupported && personal?.granted && personal.hostsMatch) {
          return {
            ...common,
            auth: "headers" as const,
            tokens: "viewer" as const,
            connected: true,
            grantState: "ready" as const,
            credentialSource: "personal" as const,
            personalSupported: true,
          };
        }
        if (!info || !info.exists) {
          return {
            ...common,
            needsGrant: true,
            grantState: "needs_setup" as const,
            credentialSource: "none" as const,
            personalSupported,
          };
        }
        if (!info.hasGrant) {
          return {
            ...common,
            needsGrant: true,
            grantState: "needs_grant" as const,
            credentialSource: "none" as const,
            personalSupported,
          };
        }
        if (!info.canResolve) {
          return {
            ...common,
            needsGrant: true,
            grantState: info.isUserOAuth ? ("needs_connect" as const) : ("needs_grant" as const),
            credentialSource: "none" as const,
            personalSupported,
          };
        }
        if (info.isUserOAuth && info.registration && info.grantKey) {
          const settings = oauthSettings(info.registration);
          const account = {
            app: info.connectionName,
            grant: info.grantKey,
            ...(info.instance ? { instance: info.instance } : {}),
            scopes: a.api.auth.scopes,
            scopesHandledByProvider: settings.scopesHandledByProvider,
            scopeImplications: settings.scopeImplications,
          };
          const { connected } = await accountOwner(this.deps.env, hydrated).accountStatus(account);
          return {
            ...common,
            auth: "oauth2" as const,
            tokens: "viewer" as const,
            connected,
            grantState: connected ? ("ready" as const) : ("needs_connect" as const),
            credentialSource: connected ? ("org_oauth" as const) : ("none" as const),
            personalSupported,
          };
        }
        return {
          ...common,
          auth: "headers" as const,
          tokens: null,
          connected: null,
          grantState: "ready" as const,
          credentialSource: "org_shared" as const,
          personalSupported,
        };
      }),
    );
  }

  /** Authorize a request to an installed API and say how to send it (credentials included). */
  async planApiCall(
    auth: AuthContext,
    input: { host: string; path: string; method: string; api?: string; forceRefresh?: boolean },
  ): Promise<SharedApiCallPlan> {
    const meta = this.deps.assertOrg(auth);
    const hydrated = this.deps.hydrateAuth(auth);
    await this.deps.ensureQuota(meta, 1);
    for (let attempt = 0; ; attempt++) {
      // Authorize against the installation as it is now (again after a lost refresh race).
      const installed = this.authorizeApiCallSync(hydrated, input);
      if (attempt === 0 && !input.forceRefresh) this.deps.chargeUsageSync(hydrated, "api.call", 1);
      if (installed.api.auth.type === "connection") {
        const consumer = this.consumer(installed);
        const connection = await sharedApi(this.deps.env, hydrated, consumer);
        const plan = await connection.plan({
          ...(input.forceRefresh ? { forceRefresh: true } : {}),
        });
        const current = this.authorizeApiCallSync(this.deps.hydrateAuth(auth), input);
        if (current.id !== consumer.alias || this.deps.pageApis.generation(current.id) !== consumer.generation) denied();
        return plan;
      }
      const step = await this.deps.pageApis.planCall(installed, hydrated);
      if (step.kind === "send") {
        return {
          apiId: step.apiId,
          headers: step.headers,
          query: step.query,
          ...(step.secretValues ? { secretValues: step.secretValues } : {}),
          ...(step.hasSecretQuery !== undefined ? { hasSecretQuery: step.hasSecretQuery } : {}),
        };
      }
      const refreshed = await this.refreshApiConnection(step);
      if (refreshed) return refreshed;
      if (attempt >= 1) {
        throw new FlamingoError("API_NOT_CONNECTED", `Outside API '${step.apiId}' keeps changing; retry.`, {
          retryable: true,
          details: { apiId: step.apiId },
        });
      }
    }
  }

  /** The installed API serving `input.host`, if the caller may send this request to it. */
  private authorizeApiCallSync(
    hydrated: AuthContext,
    input: { host: string; path: string; method: string; api?: string },
  ): InstalledApi {
    const installed =
      input.api === undefined ? this.deps.pageApis.findByHostSync(input.host) : this.deps.pageApis.getSync(input.api);
    if (installed && !installed.api.hosts.includes(input.host)) denied("The selected API does not serve this host.");
    if (!installed) {
      throw new FlamingoError("NOT_FOUND", `No outside API is installed for host '${input.host}'.`, {
        details: { host: input.host },
        hint: `A database owner can install one in ${RESERVED_APIS_COLLECTION} (MCP: apis_manage({ action: 'install' })).`,
      });
    }
    if (!(installed.api.methods as readonly string[]).includes(input.method)) {
      throw new FlamingoError(
        "FORBIDDEN_SCOPE",
        `Outside API '${installed.id}' does not allow ${input.method} requests (allowed: ${installed.api.methods.join(", ")}).`,
      );
    }
    if (!installed.api.paths.some((pattern) => matchApiPath(pattern, input.path))) {
      throw new FlamingoError(
        "FORBIDDEN_SCOPE",
        `Outside API '${installed.id}' does not allow path '${input.path}' (allowed paths: ${installed.api.paths.join(", ")}).`,
      );
    }
    this.assertInvokeAllowedSync(hydrated, installed);
    return installed;
  }

  /**
   * Refresh an OAuth connection, once at a time per connection: concurrent calls share the
   * refresh (providers may accept each refresh token only once). The result is stored and used
   * only if the connection is still the one refreshed; otherwise `null` (a disconnect throws):
   * the caller re-plans against the current installation, never reusing this plan's destination.
   */
  private refreshApiConnection(step: Extract<ApiCallStep, { kind: "refresh" }>): Promise<ApiCallPlan | null> {
    const key = `${step.apiId}\u0000${step.principal}\u0000${step.revision}`;
    let pending = this.apiRefreshes.get(key);
    if (!pending) {
      pending = (async () => {
        const tokens = await refreshTokens(step.client, step.refreshToken);
        const sealed = await this.deps.pageApis.sealConnection(step.apiId, step.principal, tokens);
        const row = this.deps.pageApis.connectionRowSync(step.apiId, step.principal);
        if (row?.ct === step.revision) {
          this.deps.pageApis.writeConnectionSync(step.apiId, step.principal, sealed);
          return bearerPlan(step.apiId, tokens.accessToken);
        }
        if (!row) throw notConnected(step.apiId);
        return null;
      })().finally(() => this.apiRefreshes.delete(key));
      this.apiRefreshes.set(key, pending);
    }
    return pending;
  }

  /** Start connecting an OAuth API: where to send the viewer, and whose connection it becomes. */
  async apiOAuthStart(auth: AuthContext, apiId: string): Promise<ApiOAuthStart> {
    this.deps.assertOrg(auth);
    const hydrated = this.deps.hydrateAuth(auth);
    const installed = this.deps.pageApis.getSync(apiId);
    this.assertInvokeAllowedSync(hydrated, installed);
    return this.deps.pageApis.oauthStart(installed, this.connectionPrincipalSync(hydrated, installed, true));
  }

  /** The OAuth client (with its secret) for exchanging a code for `principal`'s connection. */
  async apiOAuthClient(auth: AuthContext, apiId: string, principal: string): Promise<ApiOAuthClient> {
    this.deps.assertOrg(auth);
    const hydrated = this.deps.hydrateAuth(auth);
    const installed = this.deps.pageApis.getSync(apiId);
    this.assertInvokeAllowedSync(hydrated, installed);
    if (this.connectionPrincipalSync(hydrated, installed, true) !== principal) {
      throw new FlamingoError(
        "FORBIDDEN_SCOPE",
        `This sign-in was started for a different account of outside API '${apiId}'.`,
      );
    }
    return this.deps.pageApis.oauthClient(installed, principal);
  }

  /**
   * Store a connection after the OAuth callback. `binding` is the API's binding the sign-in was
   * authorized for: tokens are encrypted first, then (synchronously, so no edit can interleave)
   * checked against the current installation and written.
   */
  async storeApiConnection(
    auth: AuthContext,
    apiId: string,
    principal: string,
    tokens: ApiTokens,
    binding: string,
  ): Promise<void> {
    this.deps.assertOrg(auth);
    const sealed = await this.deps.pageApis.sealConnection(apiId, principal, tokens);
    const hydrated = this.deps.hydrateAuth(auth);
    const installed = this.deps.pageApis.getSync(apiId);
    this.assertInvokeAllowedSync(hydrated, installed);
    if (this.connectionPrincipalSync(hydrated, installed, true) !== principal) {
      throw new FlamingoError(
        "FORBIDDEN_SCOPE",
        `Cannot store a connection of outside API '${apiId}' for another account.`,
      );
    }
    if (binding !== apiBinding(installed.api)) {
      throw new FlamingoError(
        "UNAUTHENTICATED",
        `Outside API '${apiId}' changed while you were signing in. Connect it again.`,
      );
    }
    this.deps.pageApis.writeConnectionSync(apiId, principal, sealed);
  }

  async disconnectApi(auth: AuthContext, apiId: string): Promise<{ disconnected: true; apiId: string }> {
    this.deps.assertOrg(auth);
    const hydrated = this.deps.hydrateAuth(auth);
    const installed = this.deps.pageApis.getSync(apiId);
    if (installed.api.auth.type === "connection") {
      if (!hydrated.personalSession) denied("Use a signed-in personal session to disconnect this API.");
      const consumer = this.consumer(installed);
      const member = accountOwner(this.deps.env, hydrated);
      const org = this.deps.env.ORG_DO.getByName(doNames.org(hydrated.orgId));
      const [orgGrant, revokedPersonal] = await Promise.all([
        org.resolveConnection(consumer, hydrated),
        canUsePersonalConnection(hydrated)
          ? member
              .revokePersonalConnectionGrant(installed.api.auth.name, consumer.db, consumer.alias)
              .catch(() => false)
          : Promise.resolve(false),
      ]);
      if (revokedPersonal) {
        return { disconnected: true, apiId };
      }
      if (orgGrant) {
        await member.disconnectAccount(orgGrant.name, orgGrant.key);
      } else {
        denied();
      }
    } else {
      this.deps.pageApis.deleteConnectionSync(apiId, this.connectionPrincipalSync(hydrated, installed, true));
    }
    return { disconnected: true, apiId };
  }

  /* ----------------------------- Human-entered secrets ----------------------------- */

  /**
   * Ask a person to type a `$secret` value into a document field through a one-time page, so the
   * value never passes through an agent. Owners only; the document must exist.
   */
  async createSecretRequest(
    auth: AuthContext,
    input: { path: string; field: string; label?: string },
  ): Promise<SecretRequestInfo> {
    this.deps.assertOrg(auth);
    const hydrated = this.deps.rolesStore.assertOwner(auth, "request secrets");
    const docPath = parseDocumentPath(input.path).documentPath;
    const record = this.deps.getRecordSync(docPath);
    if (!record) {
      throw new FlamingoError(
        "NOT_FOUND",
        `Document '${docPath}' not found; create it before requesting a secret for it.`,
      );
    }
    if (!/^[A-Za-z0-9_-]+(\.[A-Za-z0-9_-]+|\[\d+\])*$/.test(input.field)) {
      throw new FlamingoError("INVALID_QUERY", `Invalid field path '${input.field}' (use e.g. auth.clientSecret).`);
    }
    getAtFieldPath({}, input.field); // rejects segments such as __proto__
    const id = createId("secretRequest");
    const now = Date.now();
    const expiresAt = now + SECRET_REQUEST_TTL_MS;
    this.deps.sql.exec(
      `INSERT INTO _secret_requests (id, record_path, field_path, label, requested_by, created_at, expires_at, fulfilled_at, binding)
       VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?)`,
      id,
      docPath,
      input.field,
      this.deps.secretRequestLabel.encodeText(id, input.label ?? null),
      hydrated.uid,
      now,
      expiresAt,
      this.secretRequestBindingSync(record),
    );
    return { id, path: docPath, field: input.field, label: input.label ?? null, expiresAt, fulfilledAt: null };
  }

  async getSecretRequest(auth: AuthContext, id: string): Promise<SecretRequestInfo> {
    this.deps.assertOrg(auth);
    this.deps.rolesStore.assertOwner(auth, "view secret requests");
    return this.secretRequestSync(id);
  }

  async fulfillSecretRequest(auth: AuthContext, id: string, value: string): Promise<SecretRequestInfo> {
    this.deps.assertOrg(auth);
    this.deps.rolesStore.assertOwner(auth, "set secrets");
    const request = this.secretRequestSync(id);
    if (request.fulfilledAt !== null) {
      throw new FlamingoError("INVALID_QUERY", "This secret request has already been used.");
    }
    if (request.expiresAt <= Date.now()) {
      throw new FlamingoError("INVALID_QUERY", "This secret request has expired; ask the agent for a new link.");
    }
    const record = this.deps.getRecordSync(request.path);
    if (!record) throw new FlamingoError("NOT_FOUND", `Document '${request.path}' no longer exists.`);
    const binding = this.secretRequestBindingRowSync(id);
    const next = structuredClone(record.data);
    setAtFieldPath(next, request.field, { $secret: value });
    const fulfilledAt = Date.now();
    await this.deps.updateRecord(auth, request.path, next, {
      ifVersion: record.version,
      // Consume the link in the same transaction that stores the secret, and only for the
      // document (and, for an outside API, the destinations) the link was issued for.
      _inTransaction: (current) => {
        if (this.secretRequestBindingSync(current) !== binding) {
          throw new FlamingoError(
            "INVALID_QUERY",
            `'${request.path}' changed since this link was issued (replaced, or new hosts / OAuth client); ask the agent for a new link.`,
          );
        }
        const claimed = this.deps.sql.exec(
          "UPDATE _secret_requests SET fulfilled_at = ? WHERE id = ? AND fulfilled_at IS NULL AND expires_at > ?",
          fulfilledAt,
          id,
          fulfilledAt,
        ).rowsWritten;
        if (claimed !== 1) throw new FlamingoError("INVALID_QUERY", "This secret request has already been used.");
      },
    });
    return { ...request, fulfilledAt };
  }

  /** What a secret request is bound to: the document's identity, plus an outside API's destinations. */
  private secretRequestBindingSync(record: RecordEnvelope): string {
    const api = record.collection === RESERVED_APIS_COLLECTION ? apiBinding(parsePageApi(record.data)) : "";
    return `${record.createdAt}\u0000${api}`;
  }

  private secretRequestBindingRowSync(id: string): string | null {
    return (
      this.deps.sql
        .exec<{ binding: string | null }>("SELECT binding FROM _secret_requests WHERE id = ?", id)
        .toArray()[0]?.binding ?? null
    );
  }

  private secretRequestSync(id: string): SecretRequestInfo {
    const row = this.deps.sql
      .exec<{
        id: string;
        record_path: string;
        field_path: string;
        label: SqlStorageValue;
        expires_at: number;
        fulfilled_at: number | null;
      }>("SELECT id, record_path, field_path, label, expires_at, fulfilled_at FROM _secret_requests WHERE id = ?", id)
      .toArray()[0];
    if (!row) throw new FlamingoError("NOT_FOUND", `Secret request '${id}' not found.`);
    return {
      id: row.id,
      path: row.record_path,
      field: row.field_path,
      label: this.deps.secretRequestLabel.decodeText(row.id, row.label),
      expiresAt: Number(row.expires_at),
      fulfilledAt: row.fulfilled_at === null ? null : Number(row.fulfilled_at),
    };
  }
}
