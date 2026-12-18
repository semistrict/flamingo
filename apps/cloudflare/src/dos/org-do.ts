import {
  accountUser,
  managementUser,
  ConnectionStore,
  CONNECTION_TABLES,
  connectionKeys,
  denied,
  type Change,
  type ConnectionConsumerInspection,
  type Consumer,
  type DiscoveryCredentialResult,
} from "./connections.ts";
import { OrgSlugStore, SLUG_TABLES_SQL, type ResolvedDatabaseSlug } from "./org-slugs.ts";
import { OrgTeamStore, TEAM_TABLES_SQL, type TeamMemberInput } from "./org-teams.ts";
import type { AuthContext, TeamInput } from "@flamingo/protocol";
import {
  createId,
  monotonicIdFactory,
  databaseCopyAuditDetails,
  DatabaseFolderNameSchema,
  DatabaseNameSchema,
  doNames,
  FLAMINGO_MCP_SCOPES,
  FlamingoError,
  formatApiKey,
  generateSecret,
  isValidSlug,
  normalizeScopes,
  OrgThemeInputSchema,
  USAGE_METRICS,
  type ActorAgentContext,
  type AuditActor,
  type AuditLogQueryInput,
  type AuditLogQueryResponse,
  type DatabaseFolder,
  type DatabaseCopyOrigin,
  type DatabaseMeta,
  type DatabaseTemplateInfo,
  type GrantedResource,
  type InstalledExtensionRecord,
  type OidcProviderConfig,
  type OrgThemeInput,
  type OrgThemeRecord,
  type PrincipalType,
  type QuotaLease,
  type TemplateVisibility,
  type OrgOverview,
  type UsageEvent,
  type UsageMetric,
  type UsageReport,
} from "@flamingo/protocol";
import {
  generateEd25519Keypair,
  sha256Hex,
  timingSafeEqualStrings,
} from "@flamingo/core";
import type { WorkerBindings } from "../env.ts";
import { requireOidcAudience } from "../auth.ts";
import { assetStore } from "../asset-store.ts";
import { isHumanPrincipalId, reportDatabaseActivity } from "../activity.ts";
import { checkBouncerOrgExists, listBouncerOrgMembersAsApp } from "../bouncer.ts";
import { normalizeSubdomainBase } from "../lib/site-url.ts";
import { canonicalWorkloadIssuer, mintWorkloadToken } from "../workload-identity.ts";
import { FlamingoDurableObject } from "./durable-object.ts";
import { preserveFlamingoErrors, setUpDurableObject } from "./entry-points.ts";
import { addMissingColumns, renameTable } from "./sql-schema.ts";
import { AuditLogStore, orgAuditColumns, ORG_AUDIT_SQL } from "./audit-log.ts";

/** Audit entries written in the same millisecond keep their order. */
const createAuditId = monotonicIdFactory("audit");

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

export interface DatabaseSitePreviewState {
  id: string;
  orgId: string;
  name: string;
  hasSite: boolean;
  siteRoute: string | null;
  siteUpdatedAt: string | null;
  siteRevision: string | null;
  sitePreviewKey: string | null;
  /** The data key the preview is stored under (`null`: stored without a customer key). */
  sitePreviewKeyId: string | null;
  sitePreviewVersion: string | null;
  sitePreviewUpdatedAt: string | null;
  expectedPreviewVersion: string | null;
  orgThemeVersion: number;
  orgThemeRecord: OrgThemeRecord | null;
}

type DatabaseCatalogRow = {
  id: string;
  name: string;
  slug?: string | null;
  owner_id: string | null;
  folder_id: string | null;
  created_at: string;
  updated_at: string | null;
  last_edited_by: string | null;
  last_edit_summary: string | null;
  has_site: number | null;
  site_route: string | null;
  site_updated_at: string | null;
  site_revision: string | null;
  site_preview_key: string | null;
  site_preview_key_id: string | null;
  site_preview_version: string | null;
  site_preview_updated_at: string | null;
};

const DATABASE_CATALOG_SELECT =
  "d.id, d.name, s.slug AS slug, d.owner_id, d.folder_id, d.created_at, d.updated_at, d.last_edited_by, d.last_edit_summary, d.has_site, d.site_route, d.site_updated_at, d.site_revision, d.site_preview_key, d.site_preview_key_id, d.site_preview_version, d.site_preview_updated_at";
const DATABASE_CATALOG_FROM =
  "_databases d LEFT JOIN _database_slugs s ON s.database_id = d.id";

function parseStoredActor(raw: string | null): AuditActor | null {
  if (!raw) return null;
  try {
    return JSON.parse(raw) as AuditActor;
  } catch {
    return null;
  }
}

function billingPeriod(now: Date) {
  const periodStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)).toISOString();
  const periodEnd = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1)).toISOString();
  return { periodStart, periodEnd };
}

function computeExpectedPreviewVersion(siteRevision: string | null, orgThemeVersion: number): string | null {
  if (!siteRevision) return null;
  return `member-v1-${siteRevision}-t${orgThemeVersion}`;
}

function rowToDatabaseMeta(
  orgId: string,
  row: DatabaseCatalogRow,
  orgThemeVersion: number,
): DatabaseMeta {
  const hasSite = row.has_site === 1;
  const expectedPreviewVersion = hasSite
    ? computeExpectedPreviewVersion(row.site_revision, orgThemeVersion)
    : null;
  const sitePreviewCached = Boolean(
    hasSite &&
      row.site_preview_key &&
      expectedPreviewVersion &&
      row.site_preview_version === expectedPreviewVersion,
  );
  return {
    id: row.id,
    orgId,
    name: row.name,
    slug: row.slug ?? null,
    ownerId: row.owner_id,
    folderId: row.folder_id,
    createdAt: row.created_at,
    updatedAt: row.updated_at ?? (hasSite ? row.site_updated_at : null) ?? row.created_at,
    lastEditedBy: parseStoredActor(row.last_edited_by),
    lastEditSummary: row.last_edit_summary ?? null,
    hasSite,
    siteRoute: hasSite ? row.site_route : null,
    siteUpdatedAt: hasSite ? row.site_updated_at : null,
    sitePreviewVersion: expectedPreviewVersion,
    sitePreviewCached,
  };
}

const DEFAULT_OPS_LIMIT = 1_000_000;
/** How long a copy (template or clone) may run before a retry treats it as stalled and starts over. */
const COPY_IMPORT_TIMEOUT_MS = 10 * 60 * 1000;
const DEFAULT_STORAGE_LIMIT_BYTES = 10 * 1024 * 1024 * 1024; // 10 GiB
/** Tight bounds enforced while an organization is an unclaimed temporary ("burner") workspace. */
const TEMPORARY_OPS_LIMIT = 10_000;
const TEMPORARY_STORAGE_LIMIT_BYTES = 50 * 1024 * 1024; // 50 MiB
const TEMPORARY_MAX_DATABASES = 5;
const TEMPORARY_CLEANUP_GRACE_MS = 5 * 60 * 1000;
const TEMPORARY_CLEANUP_RETRY_MS = 15 * 60 * 1000;
const CONNECTION_ACCESS_REQUEST_COOLDOWN_MS = 5 * 60 * 1000;

/**
 * Per-Org SQLite Durable Object (`tnt:<orgId>`).
 * Owns database catalog, registered Agents, prefix-routed API keys, OAuth 2.1 tokens,
 * OIDC IdP configs, org-wide quota leasing to DatabaseDOs, and immutable usage ledger.
 */
export class OrgDO extends FlamingoDurableObject {
  private readonly audit: AuditLogStore;
  private readonly teams: OrgTeamStore;
  private readonly slugs: OrgSlugStore;

  constructor(ctx: DurableObjectState, bindings: WorkerBindings) {
    super(ctx, bindings);
    this.teams = new OrgTeamStore(ctx.storage.sql, {
      transaction: (fn) => ctx.storage.transactionSync(fn),
      scheduleRetry: () => this.scheduleAlarm(Date.now() + 30_000),
      syncMember: (uid, teams, revision) => this.env.MEMBER_DO
        .getByName(doNames.member(this.getMetaOrThrow().org_id, uid)).syncTeams(teams, revision),
      revoke: (db, team) => this.env.DATABASE_DO
        .getByName(doNames.database(this.getMetaOrThrow().org_id, db)).revokeDeletedTeam(team),
    });
    this.slugs = new OrgSlugStore(ctx.storage.sql, {
      transaction: (fn) => ctx.storage.transactionSync(fn),
    });
    this.audit = new AuditLogStore(ctx.storage.sql, createAuditId, orgAuditColumns);
    setUpDurableObject(ctx, async () => {
      ctx.storage.sql.exec(CONNECTION_TABLES);
      // One transaction, so the one-time renames and their data rewrite land together.
      this.ctx.storage.transactionSync(() => {
        ctx.storage.sql.exec(TEAM_TABLES_SQL);
        ctx.storage.sql.exec(SLUG_TABLES_SQL);
        // Organizations were first called tenants; storage written then is renamed once.
        const renamedFromTenant = renameTable(this.ctx.storage.sql, "_tenant_meta", "_org_meta", [["tenant_id", "org_id"]]);
        this.ctx.storage.sql.exec(`
          CREATE TABLE IF NOT EXISTS _org_meta (
            org_id TEXT PRIMARY KEY,
            name TEXT NOT NULL,
            plan TEXT NOT NULL DEFAULT 'pro',
            ops_limit INTEGER NOT NULL DEFAULT ${DEFAULT_OPS_LIMIT},
            ops_leased INTEGER NOT NULL DEFAULT 0,
            ops_used INTEGER NOT NULL DEFAULT 0,
            storage_limit_bytes INTEGER NOT NULL DEFAULT ${DEFAULT_STORAGE_LIMIT_BYTES},
            storage_used_bytes INTEGER NOT NULL DEFAULT 0,
            hard_limit INTEGER NOT NULL DEFAULT 1,
            period_start TEXT NOT NULL,
            period_end TEXT NOT NULL,
            billing_webhook_url TEXT,
            temporary INTEGER NOT NULL DEFAULT 0,
            temporary_expires_at INTEGER,
            bouncer_org_id TEXT,
            app_origin TEXT,
            org_slug TEXT,
            created_at TEXT NOT NULL
          );

          CREATE TABLE IF NOT EXISTS _databases (
            id TEXT PRIMARY KEY,
            name TEXT NOT NULL,
            owner_id TEXT,
            folder_id TEXT,
            created_at TEXT NOT NULL,
            updated_at TEXT,
            last_edited_by TEXT,
            last_edit_summary TEXT,
            has_site INTEGER,
            site_route TEXT,
            site_updated_at TEXT,
            site_revision TEXT,
            site_preview_key TEXT,
            site_preview_key_id TEXT,
            site_preview_version TEXT,
            site_preview_updated_at TEXT
          );

          CREATE TABLE IF NOT EXISTS _folders (
            id TEXT PRIMARY KEY,
            name TEXT NOT NULL,
            created_at TEXT NOT NULL
          );

          CREATE TABLE IF NOT EXISTS _templates (
            database_id TEXT PRIMARY KEY,
            title TEXT NOT NULL,
            description TEXT NOT NULL,
            visibility TEXT NOT NULL,
            updated_at TEXT NOT NULL
          );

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

          CREATE TABLE IF NOT EXISTS _usage_events (
            event_id TEXT PRIMARY KEY,
            database_id TEXT,
            principal_id TEXT,
            session_id TEXT,
            metric TEXT NOT NULL,
            units INTEGER NOT NULL,
            ts INTEGER NOT NULL
          );
          CREATE INDEX IF NOT EXISTS idx_usage_events_ts ON _usage_events (ts);
          CREATE INDEX IF NOT EXISTS idx_usage_events_db ON _usage_events (database_id, metric);

          CREATE TABLE IF NOT EXISTS _usage_rollups (
            bucket_hour TEXT NOT NULL,
            database_id TEXT NOT NULL,
            metric TEXT NOT NULL,
            units INTEGER NOT NULL DEFAULT 0,
            PRIMARY KEY (bucket_hour, database_id, metric)
          );

          CREATE TABLE IF NOT EXISTS _org_theme (
            id INTEGER PRIMARY KEY CHECK (id = 1),
            theme_json TEXT,
            version INTEGER NOT NULL DEFAULT 0,
            updated_at TEXT NOT NULL,
            updated_by TEXT
          );

          ${ORG_AUDIT_SQL}

          CREATE TABLE IF NOT EXISTS _org_extensions (
            extension_id TEXT PRIMARY KEY,
            record_json TEXT NOT NULL,
            installed_at TEXT NOT NULL
          );
          CREATE TABLE IF NOT EXISTS _org_default_extensions (
            extension_id TEXT PRIMARY KEY,
            seeded_at TEXT NOT NULL
          );

          CREATE TABLE IF NOT EXISTS _conn_access_requests (
            requester_uid TEXT NOT NULL,
            database_id TEXT NOT NULL,
            api_id TEXT NOT NULL,
            last_requested_at INTEGER NOT NULL,
            PRIMARY KEY (requester_uid, database_id, api_id)
          );
        `);
        // `import_token`: set while a copy fills the database; NULL once it is ready.
        addMissingColumns(this.ctx.storage.sql, [
          ["_connection_grants", "resources_json", "TEXT NOT NULL DEFAULT '[]'"],
          ["_org_meta", "temporary", "INTEGER NOT NULL DEFAULT 0"],
          ["_org_meta", "temporary_expires_at", "INTEGER"],
          ["_org_meta", "bouncer_org_id", "TEXT"],
          ["_org_meta", "app_origin", "TEXT"],
          ["_org_meta", "org_slug", "TEXT"],
          ["_databases", "import_token", "TEXT"],
          ["_databases", "import_started_at", "INTEGER"],
          ["_databases", "folder_id", "TEXT"],
          ["_databases", "updated_at", "TEXT"],
          ["_databases", "last_edited_by", "TEXT"],
          ["_databases", "last_edit_summary", "TEXT"],
          ["_databases", "has_site", "INTEGER"],
          ["_databases", "site_route", "TEXT"],
          ["_databases", "site_updated_at", "TEXT"],
          ["_databases", "site_revision", "TEXT"],
          ["_databases", "site_preview_key", "TEXT"],
          ["_databases", "site_preview_key_id", "TEXT"],
          ["_databases", "site_preview_version", "TEXT"],
          ["_databases", "site_preview_updated_at", "TEXT"],
        ]);
        if (renamedFromTenant) this.migrateTenantNamedDataSync();
        this.slugs.backfillMissingSync();
      });
      if (this.teams.hasPendingSync()) await this.scheduleAlarm(Date.now() + 30_000);
    });
  }

  /**
   * Rewrite values stored under tenant-era names: the `tenant:read` scope held by credentials and
   * the `__tenant__` usage bucket. Runs once, together with the `_tenant_meta` rename.
   */
  private migrateTenantNamedDataSync(): void {
    const sql = this.ctx.storage.sql;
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
    sql.exec("UPDATE _usage_rollups SET database_id = '__org__' WHERE database_id = '__tenant__'");
  }

  private getMetaOrNull() {
    return (
      this.ctx.storage.sql
        .exec<{
          org_id: string;
          name: string;
          plan: string;
          ops_limit: number;
          ops_leased: number;
          ops_used: number;
          storage_limit_bytes: number;
          storage_used_bytes: number;
          hard_limit: number;
          period_start: string;
          period_end: string;
          billing_webhook_url: string | null;
          temporary: number;
          temporary_expires_at: number | null;
          bouncer_org_id: string | null;
          app_origin: string | null;
          org_slug: string | null;
          created_at: string;
        }>("SELECT * FROM _org_meta LIMIT 1")
        .toArray()[0] ?? null
    );
  }

  private getMetaOrThrow() {
    const row = this.getMetaOrNull();
    if (!row) {
      throw new FlamingoError("NOT_FOUND", "Organization has not been initialized.");
    }
    return row;
  }

  /** Called inside the transaction reading or changing the current month's counters. */
  private billingMetaSync() {
    const meta = this.getMetaOrThrow();
    const now = new Date();
    if (now.getTime() < Date.parse(meta.period_end)) return meta;
    const { periodStart, periodEnd } = billingPeriod(now);
    this.ctx.storage.sql.exec(
      "UPDATE _org_meta SET period_start = ?, period_end = ?, ops_used = 0, ops_leased = 0 WHERE org_id = ?",
      periodStart, periodEnd, meta.org_id,
    );
    return { ...meta, period_start: periodStart, period_end: periodEnd, ops_used: 0, ops_leased: 0 };
  }

  private connections?: ConnectionStore;

  private resolveWorkloadIssuer(requestOrigin?: string): string | null {
    return canonicalWorkloadIssuer(this.env, this.getMetaOrNull()?.app_origin, requestOrigin);
  }

  private connectionStore(): ConnectionStore {
    const { org_id } = this.getMetaOrThrow();
    return this.connections ??= new ConnectionStore(
      this.ctx.storage,
      connectionKeys(this.ctx.storage, this.env, org_id),
      {
        orgId: org_id,
        issuer: () => this.resolveWorkloadIssuer(),
        mintToken: (input) => mintWorkloadToken(this.env, input),
      },
    );
  }

  private directory(auth: AuthContext) {
    const { org_id } = this.getMetaOrThrow();
    if (auth.orgId !== org_id) denied();
    return this.connectionStore();
  }

  async getWorkloadIdentityIssuer(requestOrigin?: string): Promise<string | null> {
    return this.resolveWorkloadIssuer(requestOrigin);
  }

  async listConnections(auth: AuthContext, origin?: string) {
    return this.directory(auth).list(auth, this.resolveWorkloadIssuer(origin) ?? undefined);
  }

  async accountGrant(auth: AuthContext, name: string, databaseId: string, alias: string) {
    accountUser(auth);
    if (auth.orgId !== this.getMetaOrThrow().org_id) denied();
    const grant = this.ctx.storage.sql.exec<{ grant_key: string }>(
      "SELECT grant_key FROM _connection_grants WHERE name = ? AND db = ? AND alias = ?", name, databaseId, alias,
    ).toArray()[0];
    if (!grant) denied("No current database grant.");
    return grant.grant_key;
  }

  async pendingConnections(auth: AuthContext, consumers: Consumer[]) {
    managementUser(auth);
    return this.directory(auth).pending(consumers);
  }

  async changeConnection(auth: AuthContext, name: string, revision: string, change: Change, actor?: AuditActor) {
    managementUser(auth);
    if (change.action === "maintainers") {
      if (change.members.length > 32) denied();
      await Promise.all(change.members.map(async (uid) => {
        const member = await this.env.MEMBER_DO.getByName(doNames.member(auth.orgId, uid)).getMember();
        if (member?.principalType !== "user" || member.roles.includes("guest")) {
          denied("Choose existing non-guest human organization members.");
        }
      }));
    }
    await this.directory(auth).change(auth, name, revision, change, () => {
      this.audit.recordSync({
        action: "connection.manage", resourceType: "api", resourceId: name,
        actor: actor ?? { id: auth.uid, type: "user", source: "console" },
        details: { action: change.action,
          ...(change.action === "grant" ? { db: change.consumer.db, alias: change.consumer.alias, automated: change.automated } : {}),
          ...(change.action === "maintainers" ? { members: change.members } : {}),
          ...(change.action === "revoke" ? { grant: change.grant } : {}),
        },
      });
    });
  }

  async canConnect(auth: AuthContext, consumer: Consumer) {
    return this.directory(auth).canConnect(consumer);
  }

  async resolveConnection(consumer: Consumer, auth: AuthContext) {
    return this.directory(auth).resolve(consumer, auth);
  }

  async testConnectionCredential(auth: AuthContext, name: string, revision?: string) {
    return this.directory(auth).testCredential(auth, name, revision);
  }

  async testConnectionClientToken(auth: AuthContext, name: string, revision?: string, forceRefresh = false) {
    return this.directory(auth).testClientToken(auth, name, revision, forceRefresh);
  }

  async testConnectionAwsCredentials(auth: AuthContext, name: string, revision?: string, origin?: string) {
    return this.directory(auth).testAwsCredentials(
      auth,
      name,
      revision,
      this.resolveWorkloadIssuer(origin) ?? undefined,
    );
  }

  async connectionCredential(consumer: Consumer, auth: AuthContext, key: string, revision: string) {
    return this.directory(auth).credential(consumer, auth, key, revision);
  }

  async connectionClientToken(
    consumer: Consumer,
    auth: AuthContext,
    key: string,
    revision: string,
    scopes: readonly string[],
    forceRefresh = false,
  ) {
    return this.directory(auth).clientToken(consumer, auth, key, revision, scopes, forceRefresh);
  }

  async connectionAwsCredentials(consumer: Consumer, auth: AuthContext, key: string, revision: string, origin?: string) {
    return this.directory(auth).awsCredentials(
      consumer,
      auth,
      key,
      revision,
      this.resolveWorkloadIssuer(origin) ?? undefined,
    );
  }

  async clearConnectionGrants(databaseId: string) {
    this.ctx.storage.transactionSync(() => {
      this.ctx.storage.sql.exec("DELETE FROM _connection_grants WHERE db = ?", databaseId);
      this.ctx.storage.sql.exec("DELETE FROM _conn_viewer_resources WHERE database_id = ?", databaseId);
      this.ctx.storage.sql.exec("DELETE FROM _conn_access_requests WHERE database_id = ?", databaseId);
    });
  }

  async inspectConnectionsForConsumers(
    consumers: Consumer[],
    auth: AuthContext,
  ): Promise<ConnectionConsumerInspection[]> {
    return this.directory(auth).inspectConsumers(consumers, auth);
  }

  async setGrantResources(
    auth: AuthContext,
    connectionName: string,
    databaseId: string,
    kind: string | undefined,
    resources: GrantedResource[],
    actor?: AuditActor,
    alias?: string,
  ): Promise<GrantedResource[]> {
    return this.directory(auth).setGrantResources(
      auth,
      connectionName,
      databaseId,
      kind,
      resources,
      () => {
        this.audit.recordSync({
          action: "connection.manage",
          resourceType: "api",
          resourceId: connectionName,
          actor: actor ?? { id: auth.uid, type: "user", source: "api" },
          details: {
            action: "set_resources",
            db: databaseId,
            ...(alias ? { alias } : {}),
            ...(kind ? { kind } : {}),
            resourceCount: resources.length,
          },
        });
      },
      alias,
    );
  }

  async setViewerResources(
    auth: AuthContext,
    connectionName: string,
    databaseId: string,
    principalId: string,
    kind: string | undefined,
    resources: GrantedResource[],
    alias?: string,
  ): Promise<{ viewerResources: GrantedResource[]; resources: GrantedResource[] }> {
    return this.directory(auth).setViewerResources(
      auth,
      connectionName,
      databaseId,
      principalId,
      kind,
      resources,
      alias,
    );
  }

  async approveConnectionGrant(
    auth: AuthContext,
    input: { consumer: Consumer; automated?: boolean; resources?: GrantedResource[] },
    actor?: AuditActor,
  ): Promise<{
    connectionName: string;
    grantKey: string;
    automated: boolean;
    resources: GrantedResource[];
    inspection: ConnectionConsumerInspection;
  }> {
    return this.directory(auth).approveGrant(auth, input, (result) => {
      this.audit.recordSync({
        action: "connection.manage",
        resourceType: "api",
        resourceId: input.consumer.api.auth.type === "connection" ? input.consumer.api.auth.name : input.consumer.alias,
        actor: actor ?? { id: auth.uid, type: "user", source: "api" },
        details: {
          action: "grant",
          db: input.consumer.db,
          alias: input.consumer.alias,
          automated: result.automated,
          ...(input.resources ? { resourceCount: input.resources.length } : {}),
        },
      });
    });
  }

  async connectionDiscoveryCredential(
    auth: AuthContext,
    name: string,
    origin?: string,
  ): Promise<DiscoveryCredentialResult> {
    return this.directory(auth).discoveryCredential(
      auth,
      name,
      this.resolveWorkloadIssuer(origin) ?? undefined,
    );
  }

  async requestConnectionAccess(
    auth: AuthContext,
    input: {
      databaseId: string;
      databaseTitle: string;
      apiId: string;
      connectionName: string;
      providerId?: string | null;
      requesterLabel: string;
      reason?: string | null;
      extraAdminUserIds?: string[];
      origin?: string;
    },
  ): Promise<{ notifiedCount: number; rateLimited?: boolean }> {
    const meta = this.getMetaOrThrow();
    const orgId = meta.org_id;
    if (auth.orgId !== orgId) denied();
    if (
      auth.isGuest ||
      auth.member?.isGuest ||
      auth.member?.roles.includes("guest") ||
      !auth.uid ||
      auth.principalType !== "user" ||
      auth.agent ||
      auth.bindingId ||
      auth.roleSimulation ||
      auth.claims?.act
    ) {
      denied("Sign in as an organization member to request connection access.");
    }
    const requesterUid = auth.uid;
    const nowMs = Date.now();
    const throttled = this.ctx.storage.transactionSync(() => {
      const existing = this.ctx.storage.sql
        .exec<{ last_requested_at: number }>(
          "SELECT last_requested_at FROM _conn_access_requests WHERE requester_uid = ? AND database_id = ? AND api_id = ?",
          requesterUid,
          input.databaseId,
          input.apiId,
        )
        .toArray()[0];
      if (existing && nowMs - existing.last_requested_at < CONNECTION_ACCESS_REQUEST_COOLDOWN_MS) {
        return true;
      }
      this.ctx.storage.sql.exec(
        `INSERT INTO _conn_access_requests (requester_uid, database_id, api_id, last_requested_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(requester_uid, database_id, api_id)
         DO UPDATE SET last_requested_at = excluded.last_requested_at`,
        requesterUid,
        input.databaseId,
        input.apiId,
        nowMs,
      );
      return false;
    });
    if (throttled) {
      return { notifiedCount: 0, rateLimited: true };
    }

    const store = this.connectionStore();
    const recipients = new Set<string>();

    for (const uid of store.maintainersOf(input.connectionName)) {
      if (isHumanPrincipalId(uid)) recipients.add(uid);
    }
    if (input.extraAdminUserIds !== undefined) {
      for (const uid of input.extraAdminUserIds) {
        if (isHumanPrincipalId(uid)) recipients.add(uid);
      }
    } else if (meta.bouncer_org_id) {
      const origin = (input.origin ?? meta.app_origin ?? this.env.PUBLIC_ORIGIN ?? "").trim().replace(/\/+$/, "");
      if (origin) {
        try {
          const { members } = await listBouncerOrgMembersAsApp(this.env, origin, meta.bouncer_org_id);
          for (const member of members) {
            if (member.status === "active" && member.roles.includes("admin") && isHumanPrincipalId(member.flamingoUserId)) {
              recipients.add(member.flamingoUserId);
            }
          }
        } catch {
          // Best-effort: connection maintainers are still notified when Bouncer is unavailable.
        }
      }
    }

    if (recipients.size > 1 && recipients.has(requesterUid)) {
      recipients.delete(requesterUid);
    }

    const dbTitle = input.databaseTitle.trim() || "this database";
    const requesterLabel = input.requesterLabel.trim() || "A team member";
    const targetLabel = input.connectionName || input.providerId || input.apiId;
    const reasonText = input.reason?.trim() || "";
    const title = `${requesterLabel} requested ${targetLabel} access for ${dbTitle}`.slice(0, 160);
    const body = (reasonText || `Review and approve ${targetLabel} for ${dbTitle} in Connections settings.`).slice(0, 1000);
    const actor: AuditActor = {
      id: requesterUid,
      type: "user",
      name: requesterLabel,
      source: "api",
    };

    const recipientList = [...recipients].slice(0, 25);
    const deliveries = await Promise.allSettled(
      recipientList.map((uid) =>
        this.env.MEMBER_DO.getByName(doNames.member(orgId, uid)).appendInboxEvent({
          kind: "connection.manage",
          databaseId: input.databaseId,
          databaseName: dbTitle,
          title,
          body,
          href: "/settings/connections",
          actor,
          details: {
            apiId: input.apiId,
            connectionName: input.connectionName,
            ...(input.providerId ? { providerId: input.providerId } : {}),
          },
          dedupeKey: `conn-request:${input.databaseId}:${input.apiId}:${requesterUid}`,
          markRead: false,
        }),
      ),
    );
    const notifiedCount = deliveries.filter((d) => d.status === "fulfilled").length;

    this.ctx.storage.transactionSync(() => {
      this.audit.recordSync({
        action: "connection.manage",
        resourceType: "api",
        resourceId: input.connectionName || input.apiId,
        actor,
        details: {
          action: "request_access",
          db: input.databaseId,
          alias: input.apiId,
          notifiedCount,
        },
      });
    });

    return { notifiedCount };
  }

  async initOrg(input: {
    orgId: string;
    name: string;
    slug?: string | null;
    plan?: string;
    opsLimit?: number;
    storageLimitBytes?: number;
    hardLimit?: boolean;
    billingWebhookUrl?: string;
    temporary?: boolean;
    temporaryExpiresAt?: number | null;
    bouncerOrgId?: string | null;
    appOrigin?: string | null;
  }): Promise<{ orgId: string; name: string; plan: string; slug?: string | null; temporary?: boolean }> {
    const now = new Date();
    const { periodStart, periodEnd } = billingPeriod(now);
    const isTemporary = input.temporary === true;
    const permanentPlan = input.plan ?? "pro";
    const permanentOpsLimit = input.opsLimit ?? DEFAULT_OPS_LIMIT;
    const permanentStorageLimit = input.storageLimitBytes ?? DEFAULT_STORAGE_LIMIT_BYTES;
    const temporaryExpiresAt =
      isTemporary && typeof input.temporaryExpiresAt === "number" && Number.isFinite(input.temporaryExpiresAt)
        ? Math.floor(input.temporaryExpiresAt)
        : null;
    const normalizedExplicitSlug =
      typeof input.slug === "string" && isValidSlug(input.slug.trim().toLowerCase())
        ? input.slug.trim().toLowerCase()
        : null;

    let scheduleCleanupAt: number | null = null;
    this.ctx.storage.transactionSync(() => {
      const existing = this.getMetaOrNull();
      if (!existing) {
        this.ctx.storage.sql.exec(
          `INSERT INTO _org_meta
           (org_id, name, plan, ops_limit, ops_leased, ops_used, storage_limit_bytes, storage_used_bytes, hard_limit, period_start, period_end, billing_webhook_url, temporary, temporary_expires_at, bouncer_org_id, app_origin, org_slug, created_at)
           VALUES (?, ?, ?, ?, 0, 0, ?, 0, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          input.orgId,
          input.name,
          isTemporary ? "temporary" : permanentPlan,
          isTemporary ? Math.min(permanentOpsLimit, TEMPORARY_OPS_LIMIT) : permanentOpsLimit,
          isTemporary ? Math.min(permanentStorageLimit, TEMPORARY_STORAGE_LIMIT_BYTES) : permanentStorageLimit,
          input.hardLimit === false ? 0 : 1,
          periodStart,
          periodEnd,
          input.billingWebhookUrl ?? null,
          isTemporary ? 1 : 0,
          temporaryExpiresAt,
          input.bouncerOrgId ?? null,
          input.appOrigin ?? null,
          normalizedExplicitSlug,
          now.toISOString(),
        );
        if (isTemporary && temporaryExpiresAt !== null) {
          scheduleCleanupAt = temporaryExpiresAt + TEMPORARY_CLEANUP_GRACE_MS;
        }
        return;
      }

      // Claim promotion: an unclaimed temporary workspace was claimed on Bouncer and now receives a
      // permanent (non-temporary) identity. Promote atomically in-place and lift temporary bounds.
      if (existing.temporary === 1 && !isTemporary) {
        this.ctx.storage.sql.exec(
          `UPDATE _org_meta
           SET temporary = 0,
               temporary_expires_at = NULL,
               plan = ?,
               ops_limit = MAX(ops_limit, ?),
               storage_limit_bytes = MAX(storage_limit_bytes, ?),
               name = ?,
               bouncer_org_id = COALESCE(bouncer_org_id, ?),
               app_origin = COALESCE(app_origin, ?),
               org_slug = COALESCE(?, org_slug)
           WHERE org_id = ?`,
          permanentPlan,
          permanentOpsLimit,
          permanentStorageLimit,
          input.name || existing.name,
          input.bouncerOrgId ?? null,
          input.appOrigin ?? null,
          normalizedExplicitSlug,
          existing.org_id,
        );
        return;
      }

      // Keep temporary metadata / cleanup alarm populated while still unclaimed.
      if (existing.temporary === 1 && isTemporary) {
        const nextExpiresAt = temporaryExpiresAt ?? existing.temporary_expires_at;
        this.ctx.storage.sql.exec(
          `UPDATE _org_meta
           SET temporary_expires_at = ?,
               bouncer_org_id = COALESCE(bouncer_org_id, ?),
               app_origin = COALESCE(app_origin, ?),
               org_slug = COALESCE(?, org_slug)
           WHERE org_id = ?`,
          nextExpiresAt,
          input.bouncerOrgId ?? null,
          input.appOrigin ?? null,
          normalizedExplicitSlug,
          existing.org_id,
        );
        if (nextExpiresAt !== null) {
          scheduleCleanupAt = nextExpiresAt + TEMPORARY_CLEANUP_GRACE_MS;
        }
        return;
      }

      // Permanent org re-init: mirror Bouncer's organization.slug when explicitly provided.
      if (normalizedExplicitSlug && existing.org_slug !== normalizedExplicitSlug) {
        this.ctx.storage.sql.exec(
          "UPDATE _org_meta SET org_slug = ? WHERE org_id = ?",
          normalizedExplicitSlug,
          existing.org_id,
        );
      }
    });

    if (scheduleCleanupAt !== null) {
      await this.scheduleAlarm(scheduleCleanupAt);
    }

    const meta = this.getMetaOrThrow();
    return {
      orgId: meta.org_id,
      name: meta.name,
      plan: meta.plan,
      ...(meta.org_slug ? { slug: meta.org_slug } : {}),
      ...(meta.temporary === 1 ? { temporary: true } : {}),
    };
  }

  private getOrgThemeVersionSync(): number {
    const row = this.ctx.storage.sql
      .exec<{ version: number }>("SELECT version FROM _org_theme WHERE id = 1")
      .toArray()[0];
    return row?.version ?? 0;
  }

  private async backfillMissingSiteInfo(orgId: string, missingDbIds: string[]): Promise<void> {
    if (missingDbIds.length === 0) return;
    await Promise.all(
      missingDbIds.map(async (dbId) => {
        try {
          const summary = await this.env.DATABASE_DO.getByName(
            doNames.database(orgId, dbId),
          ).getSiteSummary();
          this.ctx.storage.sql.exec(
            `UPDATE _databases
             SET has_site = ?, site_route = ?, site_updated_at = ?, site_revision = ?
             WHERE id = ? AND has_site IS NULL`,
            summary.hasSite ? 1 : 0,
            summary.siteRoute,
            summary.siteUpdatedAt,
            summary.siteRevision,
            dbId,
          );
        } catch {
          // Leave has_site NULL if an individual DatabaseDO cannot be reached right now.
        }
      }),
    );
  }

  async createTeam(input: TeamInput) {
    this.getMetaOrThrow();
    return this.teams.create(input);
  }

  async listTeams() { return this.teams.list(); }
  async memberTeams(userId: string) { return this.teams.summaries(userId); }
  async getTeam(teamId: string) { return this.teams.get(teamId); }
  async resolveTeamSlug(slug: string) { return this.teams.resolve(slug); }

  async updateTeam(input: Partial<TeamInput> & { teamId: string }) {
    return this.teams.update(input);
  }

  async deleteTeam(teamId: string) { return this.teams.delete(teamId); }

  async addTeamMember(input: Omit<TeamMemberInput, "role"> & { role?: TeamMemberInput["role"] }) {
    const orgId = this.getMetaOrThrow().org_id;
    const member = await this.env.MEMBER_DO.getByName(doNames.member(orgId, input.userId)).getMember();
    if (member?.principalType !== "user" || member.orgId !== orgId || member.principalId !== input.userId) {
      throw new FlamingoError("NOT_FOUND", "Choose an existing user in this organization.");
    }
    return this.teams.changeMember({ ...input, role: input.role ?? "member" }, "add");
  }

  async setTeamMemberRole(input: TeamMemberInput) {
    return this.teams.changeMember(input, "set_role");
  }

  async removeTeamMember(input: Omit<TeamMemberInput, "role">) {
    await this.teams.changeMember(input, "remove");
    return { removed: true as const, ...input };
  }

  async syncDatabaseTeamRoles(databaseId: string, teamId: string, roles: string[]) {
    this.teams.syncDatabaseRoles(databaseId, teamId, roles);
  }

  async replaceDatabaseGrants(databaseId: string, grants: Array<{ principalId: string; roles: string[] }>) {
    return this.teams.replaceDatabaseGrants(databaseId, grants);
  }

  async syncDatabaseUserGrant(databaseId: string, userId: string, granted: boolean) {
    this.teams.syncUserGrant(databaseId, userId, granted);
  }

  /* ----------------------------- Organization & Database Slugs ----------------------------- */

  /** Last Bouncer-synced organization slug, if any (Bouncer's `organization.slug` is authoritative). */
  async getOrgSlug(): Promise<string | null> {
    return this.getMetaOrNull()?.org_slug ?? null;
  }

  async resolveDatabaseSlug(slug: string): Promise<ResolvedDatabaseSlug | null> {
    if (!this.getMetaOrNull()) return null;
    return this.slugs.resolve(slug);
  }

  async getDatabaseSlug(databaseId: string): Promise<string | null> {
    if (!this.getMetaOrNull()) return null;
    return this.slugs.getForDatabase(databaseId);
  }

  /** Return this org's slug, a single database's slug, and its template record in one DO roundtrip. */
  async getDatabaseSlugContext(databaseId: string): Promise<{
    orgSlug: string | null;
    databaseSlug: string | null;
    template: DatabaseTemplateInfo | null;
  }> {
    const meta = this.getMetaOrNull();
    if (!meta) return { orgSlug: null, databaseSlug: null, template: null };
    return {
      orgSlug: meta.org_slug ?? null,
      databaseSlug: this.slugs.getForDatabase(databaseId),
      template: this.templatesSync(databaseId)[0] ?? null,
    };
  }

  async setDatabaseSlug(
    databaseId: string,
    rawSlug: string,
    opts?: {
      actor?: AuditActor | null;
      auth?: AuthContext | null;
    },
  ): Promise<{ databaseId: string; slug: string; orgSlug: string | null; database: DatabaseMeta }> {
    const meta = this.getMetaOrThrow();
    if (opts?.auth) {
      const caller = opts.auth;
      if (caller.orgId !== meta.org_id) {
        throw new FlamingoError("FORBIDDEN_SCOPE", "Caller does not belong to this organization.");
      }
      if (caller.isGuest || caller.member?.isGuest || caller.member?.roles.includes("guest")) {
        throw new FlamingoError("FORBIDDEN_SCOPE", "Guests cannot change a database's URL slug.");
      }
      const isAdmin = Boolean(caller.member?.roles.includes("admin"));
      if (!isAdmin) {
        const dbRoles: string[] = caller.uid
          ? await this.env.DATABASE_DO.getByName(doNames.database(meta.org_id, databaseId)).getPrincipalRoles(
              caller.uid,
              caller.teams?.map((t) => t.id),
            )
          : [];
        if (!dbRoles.includes("owner")) {
          throw new FlamingoError("FORBIDDEN_SCOPE", "Only a database owner can change this database's URL slug.", {
            details: { databaseId, requiredRole: "owner" },
            hint: "Ask a database owner to grant you the 'owner' role with roles_set.",
          });
        }
      }
    }

    const resolvedActor = opts?.actor ?? this.fallbackActor(opts?.auth?.uid ?? null);
    const nowIso = new Date().toISOString();

    const { database, slug, previousSlug, changed, ownerId } = this.ctx.storage.transactionSync(() => {
      const db = this.ctx.storage.sql
        .exec<DatabaseCatalogRow>(
          `SELECT ${DATABASE_CATALOG_SELECT} FROM ${DATABASE_CATALOG_FROM} WHERE d.id = ?`,
          databaseId,
        )
        .toArray()[0];
      if (!db) {
        throw new FlamingoError("NOT_FOUND", `Database '${databaseId}' not found.`);
      }
      const previous = db.slug ?? null;
      const nextSlug = this.slugs.assignForDatabaseSync(databaseId, db.name, rawSlug, nowIso);
      const didChange = previous !== nextSlug;
      const summary = `Updated URL slug to "${nextSlug}"`;
      if (didChange) {
        this.ctx.storage.sql.exec(
          "UPDATE _databases SET updated_at = ?, last_edited_by = ?, last_edit_summary = ? WHERE id = ?",
          nowIso,
          JSON.stringify(resolvedActor),
          summary,
          db.id,
        );
        this.audit.recordSync({
          action: "database.rename",
          resourceType: "database",
          resourceId: db.id,
          resourceName: db.name,
          actor: resolvedActor,
          details: { field: "slug", previousSlug: previous, slug: nextSlug },
          nowIso,
        });
      }
      return {
        database: rowToDatabaseMeta(
          meta.org_id,
          didChange
            ? {
                ...db,
                slug: nextSlug,
                updated_at: nowIso,
                last_edited_by: JSON.stringify(resolvedActor),
                last_edit_summary: summary,
              }
            : { ...db, slug: nextSlug },
          this.getOrgThemeVersionSync(),
        ),
        slug: nextSlug,
        previousSlug: previous,
        changed: didChange,
        ownerId: db.owner_id,
      };
    });

    if (changed) {
      await Promise.all([
        this.env.DATABASE_DO.getByName(doNames.database(meta.org_id, database.id))
          .recordExternalAudit({
            action: "database.rename",
            resourceType: "database",
            resourceId: database.id,
            resourceName: database.name,
            actor: resolvedActor,
            details: { field: "slug", previousSlug, slug },
            nowIso,
          })
          .catch(() => {}),
        reportDatabaseActivity(this.env, {
          orgId: meta.org_id,
          databaseId: database.id,
          databaseName: database.name,
          kind: "database.rename",
          title: `Updated URL slug for "${database.name}" to "${slug}"`,
          href: `/databases/${encodeURIComponent(database.id)}`,
          actor: resolvedActor,
          recipientUserIds: [ownerId],
          touchOrg: false,
          nowIso,
        }),
      ]);
    }

    return {
      databaseId: database.id,
      slug,
      orgSlug: meta.org_slug ?? null,
      database,
    };
  }

  async getOverview(caller: Pick<AuthContext, "uid" | "member" | "isGuest">): Promise<OrgOverview> {
    if (!caller) throw new FlamingoError("UNAUTHENTICATED", "A caller is required for organization discovery.");
    return this.readOverview(caller);
  }

  /** Only for platform administration after its independent superadmin check. */
  async getInternalOverview(): Promise<OrgOverview> {
    return this.readOverview(null);
  }

  private async readOverview(caller: Pick<AuthContext, "uid" | "member" | "isGuest"> | null): Promise<OrgOverview> {
    const meta = this.ctx.storage.transactionSync(() => this.billingMetaSync());
    let dbRows = this.ctx.storage.sql
      .exec<DatabaseCatalogRow>(
        `SELECT ${DATABASE_CATALOG_SELECT} FROM ${DATABASE_CATALOG_FROM} ORDER BY d.created_at ASC`,
      )
      .toArray();

    const missingSiteIds = dbRows.filter((d) => d.has_site === null).map((d) => d.id);
    if (missingSiteIds.length > 0) {
      await this.backfillMissingSiteInfo(meta.org_id, missingSiteIds);
      dbRows = this.ctx.storage.sql
        .exec<DatabaseCatalogRow>(
          `SELECT ${DATABASE_CATALOG_SELECT} FROM ${DATABASE_CATALOG_FROM} ORDER BY d.created_at ASC`,
        )
        .toArray();
    }

    const guest = caller?.isGuest || caller?.member?.isGuest || caller?.member?.roles.includes("guest");
    if (guest && caller) {
      const visible = this.teams.guestDatabases(caller.uid ?? "", caller.member?.dbGrants ?? []);
      dbRows = dbRows.filter((row) => visible.has(row.id));
    }
    const themeVersion = this.getOrgThemeVersionSync();
    const databases = dbRows.map((d) => rowToDatabaseMeta(meta.org_id, d, themeVersion));

    const folders = this.ctx.storage.sql
      .exec<{ id: string; name: string; created_at: string }>(
        "SELECT id, name, created_at FROM _folders ORDER BY name COLLATE NOCASE ASC, created_at ASC",
      )
      .toArray()
      .map((f) => ({
        id: f.id,
        orgId: meta.org_id,
        name: f.name,
        createdAt: f.created_at,
      }));

    const agents = this.ctx.storage.sql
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

    const oidcProviders = this.ctx.storage.sql
      .exec<{ id: string; config_json: string }>("SELECT id, config_json FROM _oidc_providers")
      .toArray()
      .map((p) => {
        const cfg = JSON.parse(p.config_json) as OidcProviderConfig;
        return { id: p.id, issuer: cfg.issuer };
      });

    return {
      orgId: meta.org_id,
      name: meta.name,
      orgSlug: meta.org_slug ?? null,
      siteSubdomainBase: normalizeSubdomainBase(this.env.SITE_SUBDOMAIN_BASE),
      plan: meta.plan,
      ...(meta.temporary === 1
        ? {
            temporary: true,
            temporaryExpiresAt:
              meta.temporary_expires_at !== null ? new Date(meta.temporary_expires_at).toISOString() : null,
          }
        : {}),
      databases,
      folders: guest ? folders.filter((f) => databases.some((db) => db.folderId === f.id)) : folders,
      agents: guest ? [] : agents,
      oidcProviders: guest ? [] : oidcProviders,
      quota: {
        opsLimit: meta.ops_limit,
        opsUsed: meta.ops_used,
        opsRemaining: Math.max(0, meta.ops_limit - meta.ops_used),
        storageBytesLimit: meta.storage_limit_bytes,
        storageBytesUsed: meta.storage_used_bytes,
        resetsAt: meta.period_end,
      },
    };
  }

  /**
   * Create a new Database within this Org.
   * Initializes the corresponding DatabaseDO via Workers RPC and automatically grants
   * the creating user/principal the database-scoped `owner` role.
   */
  /** Create a database, or return the existing one when `id` is already taken. */
  async createDatabase(input: {
    name: string;
    ownerId: string | null;
    id?: string;
    slug?: string;
    folderId?: string | null;
    actorAgent?: ActorAgentContext | null;
    actor?: AuditActor | null;
  }): Promise<DatabaseMeta> {
    return (await this.provisionDatabase(input)).database;
  }

  /**
   * Like `createDatabase`, but says whether this call created the database (`created: false` =
   * `id` existed). With `importToken` the new database stays closed while a copy (template or clone)
   * fills it (`finishImport`); meanwhile the same `id` is refused rather than reported as ready. A copy
   * that stopped without finishing is reconciled: completed ones open, stalled ones are replaced.
   */
  async provisionDatabase(input: {
    name: string;
    ownerId: string | null;
    id?: string;
    slug?: string;
    folderId?: string | null;
    importToken?: string;
    actorAgent?: ActorAgentContext | null;
    actor?: AuditActor | null;
    copiedFrom?: DatabaseCopyOrigin | null;
  }): Promise<{ database: DatabaseMeta; created: boolean }> {
    const meta = this.getMetaOrThrow();
    const dbId = input.id ?? createId("database");
    const folderId = input.folderId?.trim() || null;
    const now = new Date().toISOString();

    let existing = this.ctx.storage.sql
      .exec<
        DatabaseCatalogRow & {
          import_token: string | null;
          import_started_at: number | null;
        }
      >(
        `SELECT ${DATABASE_CATALOG_SELECT}, d.import_token, d.import_started_at FROM ${DATABASE_CATALOG_FROM} WHERE d.id = ?`,
        dbId,
      )
      .toArray()[0];

    if (existing?.import_token) {
      const token = existing.import_token;
      const destination = this.env.DATABASE_DO.getByName(doNames.database(meta.org_id, dbId));
      const state = await destination.importState(token);
      const stalled = Date.now() - (existing.import_started_at ?? 0) >= COPY_IMPORT_TIMEOUT_MS;
      if (state === "completed") {
        // The copy completed (its database recorded it) but was never marked finished here.
        this.ctx.storage.sql.exec(
          "UPDATE _databases SET import_token = NULL, import_started_at = NULL WHERE id = ? AND import_token = ?",
          dbId,
          token,
        );
        existing = { ...existing, import_token: null };
      } else if (state === "cancelled" || (state === "pending" && stalled && (await destination.cancelImport(token)))) {
        // A cancelled or stalled copy never opened, so nothing anyone saved is lost: start over.
        await this.deleteDatabase({ databaseId: dbId, confirmDatabaseId: dbId });
        existing = undefined;
      } else {
        throw new FlamingoError(
          "VERSION_CONFLICT",
          state === "unknown"
            ? `Database '${dbId}' has an unfinished copy whose state is unknown.`
            : `Database '${dbId}' is still being filled with a copy.`,
          {
            hint:
              state === "unknown"
                ? "Delete the database and copy it again under a new id."
                : "Wait a moment and retry with the same id: you'll get the database once the copy is complete.",
          },
        );
      }
    }
    if (existing) {
      const assignedSlug = this.ctx.storage.transactionSync(() =>
        this.slugs.assignForDatabaseSync(existing!.id, existing!.name),
      );
      if (existing.has_site === null) {
        await this.backfillMissingSiteInfo(meta.org_id, [existing.id]);
        existing =
          this.ctx.storage.sql
            .exec<
              DatabaseCatalogRow & {
                import_token: string | null;
                import_started_at: number | null;
              }
            >(
              `SELECT ${DATABASE_CATALOG_SELECT}, d.import_token, d.import_started_at FROM ${DATABASE_CATALOG_FROM} WHERE d.id = ?`,
              dbId,
            )
            .toArray()[0] ?? existing;
      }
      return {
        database: rowToDatabaseMeta(
          meta.org_id,
          { ...existing, slug: existing.slug ?? assignedSlug },
          this.getOrgThemeVersionSync(),
        ),
        created: false,
      };
    }

    if (meta.temporary === 1) {
      const dbCount =
        this.ctx.storage.sql.exec<{ cnt: number }>("SELECT COUNT(*) AS cnt FROM _databases").toArray()[0]?.cnt ?? 0;
      if (dbCount >= TEMPORARY_MAX_DATABASES) {
        throw new FlamingoError(
          "QUOTA_EXCEEDED",
          `Temporary workspaces can hold at most ${TEMPORARY_MAX_DATABASES} databases.`,
          {
            details: { limit: TEMPORARY_MAX_DATABASES, current: dbCount },
            hint: "Claim your temporary workspace via your Bouncer claim URL to lift temporary limits, or delete an unused database.",
          },
        );
      }
    }

    const folderRow = folderId ? this.assertFolderExistsSync(folderId) : null;
    if (input.slug !== undefined) {
      this.slugs.assertRequestedAvailableSync(input.slug, dbId);
    }
    const resolvedActor = input.actor ?? this.fallbackActor(input.ownerId, input.actorAgent);

    // Initialize DatabaseDO via Workers RPC first (external I/O outside transactionSync)
    const dbStub = this.env.DATABASE_DO.getByName(doNames.database(meta.org_id, dbId));
    await dbStub.initialize({
      orgId: meta.org_id,
      databaseId: dbId,
      name: input.name,
      ownerId: input.ownerId,
      folderId: folderRow?.id ?? null,
      folderName: folderRow?.name ?? null,
      copiedFrom: input.copiedFrom ?? null,
      ...(input.importToken ? { importToken: input.importToken } : {}),
      ...(input.actorAgent ? { actorAgent: input.actorAgent } : {}),
      actor: resolvedActor,
    });

    // Re-check folder existence after async DatabaseDO init (in case folder was deleted concurrently)
    const finalFolderRow = folderId
      ? this.ctx.storage.sql
          .exec<{ id: string; name: string }>("SELECT id, name FROM _folders WHERE id = ?", folderId)
          .toArray()[0]
      : undefined;
    const finalFolderId = finalFolderRow ? finalFolderRow.id : null;

    const createSummary =
      input.copiedFrom?.kind === "clone"
        ? "Cloned database"
        : input.copiedFrom?.kind === "template"
          ? "Created from template"
          : "Created database";

    const assignedSlug = this.ctx.storage.transactionSync(() => {
      this.ctx.storage.sql.exec(
        "INSERT INTO _databases (id, name, owner_id, folder_id, created_at, updated_at, last_edited_by, last_edit_summary, import_token, import_started_at, has_site) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        dbId,
        input.name,
        input.ownerId,
        finalFolderId,
        now,
        now,
        JSON.stringify(resolvedActor),
        createSummary,
        input.importToken ?? null,
        input.importToken ? Date.now() : null,
        input.importToken ? null : 0,
      );
      const slug = this.slugs.assignForDatabaseSync(dbId, input.name, input.slug, now);
      if (input.ownerId) this.teams.syncUserGrant(dbId, input.ownerId, true);
      this.audit.recordSync({
        action: "database.create",
        resourceType: "database",
        resourceId: dbId,
        resourceName: input.name,
        actor: resolvedActor,
        details: {
          ...(finalFolderId ? { folderId: finalFolderId, folderName: finalFolderRow?.name ?? null } : {}),
          ...databaseCopyAuditDetails(input.copiedFrom),
        },
        nowIso: now,
      });
      return slug;
    });

    await reportDatabaseActivity(this.env, {
      orgId: meta.org_id,
      databaseId: dbId,
      databaseName: input.name,
      kind: input.copiedFrom?.kind === "clone" ? "database.clone" : "database.create",
      title: `${createSummary} "${input.name}"`,
      body: finalFolderRow ? `Folder: ${finalFolderRow.name}` : null,
      href: `/databases/${encodeURIComponent(dbId)}`,
      actor: resolvedActor,
      recipientUserIds: [input.ownerId],
      touchOrg: false,
      nowIso: now,
    });

    return {
      database: {
        id: dbId,
        orgId: meta.org_id,
        name: input.name,
        slug: assignedSlug,
        ownerId: input.ownerId,
        folderId: finalFolderId,
        createdAt: now,
        updatedAt: now,
        lastEditedBy: resolvedActor,
        lastEditSummary: createSummary,
        hasSite: false,
        siteRoute: null,
        siteUpdatedAt: null,
        sitePreviewVersion: null,
        sitePreviewCached: false,
      },
      created: true,
    };
  }

  /** Record a database edit timestamp and summary for org-wide "Recently edited" views. */
  async touchDatabaseActivity(input: {
    databaseId: string;
    updatedAt?: string;
    actor?: AuditActor | null;
    summary?: string | null;
  }): Promise<void> {
    if (!this.getMetaOrNull()) return;
    const updatedAt = input.updatedAt ?? new Date().toISOString();
    const actorJson = input.actor ? JSON.stringify(input.actor) : null;
    const summary = input.summary ? input.summary.slice(0, 160) : null;
    this.ctx.storage.sql.exec(
      `UPDATE _databases
       SET updated_at = CASE WHEN updated_at IS NULL OR updated_at < ? THEN ? ELSE updated_at END,
           last_edited_by = COALESCE(?, last_edited_by),
           last_edit_summary = COALESCE(?, last_edit_summary)
       WHERE id = ?`,
      updatedAt,
      updatedAt,
      actorJson,
      summary,
      input.databaseId,
    );
  }

  async getDatabaseMeta(databaseId: string): Promise<DatabaseMeta | null> {
    const meta = this.getMetaOrThrow();
    let row = this.ctx.storage.sql
      .exec<DatabaseCatalogRow>(
        `SELECT ${DATABASE_CATALOG_SELECT} FROM ${DATABASE_CATALOG_FROM} WHERE d.id = ?`,
        databaseId,
      )
      .toArray()[0];
    if (!row) return null;
    if (row.has_site === null) {
      await this.backfillMissingSiteInfo(meta.org_id, [row.id]);
      row = this.ctx.storage.sql
        .exec<DatabaseCatalogRow>(
          `SELECT ${DATABASE_CATALOG_SELECT} FROM ${DATABASE_CATALOG_FROM} WHERE d.id = ?`,
          databaseId,
        )
        .toArray()[0];
      if (!row) return null;
    }
    return rowToDatabaseMeta(meta.org_id, row, this.getOrgThemeVersionSync());
  }

  /** Update a database's cached hosted-site status when its `flamingo:pages` collection changes. */
  async setDatabaseSiteInfo(input: {
    databaseId: string;
    hasSite: boolean;
    siteRoute: string | null;
    siteUpdatedAt: string | null;
    siteRevision: string | null;
  }): Promise<void> {
    this.getMetaOrThrow();
    const existing = this.ctx.storage.sql
      .exec<{ id: string; site_preview_key: string | null }>(
        "SELECT id, site_preview_key FROM _databases WHERE id = ?",
        input.databaseId,
      )
      .toArray()[0];
    if (!existing) return;

    if (!input.hasSite) {
      this.ctx.storage.sql.exec(
        `UPDATE _databases
         SET has_site = 0,
             site_route = NULL,
             site_updated_at = NULL,
             site_revision = NULL,
             site_preview_key = NULL,
             site_preview_key_id = NULL,
             site_preview_version = NULL,
             site_preview_updated_at = NULL
         WHERE id = ?`,
        input.databaseId,
      );
      if (existing.site_preview_key) await this.deleteSitePreviewObject(existing.site_preview_key);
      return;
    }

    this.ctx.storage.sql.exec(
      `UPDATE _databases
       SET has_site = 1,
           site_route = ?,
           site_updated_at = ?,
           site_revision = ?
       WHERE id = ?`,
      input.siteRoute,
      input.siteUpdatedAt,
      input.siteRevision,
      input.databaseId,
    );
  }

  /** Clear cached site metadata so the next read lazily re-syncs from DatabaseDO (e.g. after PITR restore). */
  async resetDatabaseSiteInfo(databaseId: string): Promise<void> {
    this.getMetaOrThrow();
    this.ctx.storage.sql.exec(
      `UPDATE _databases
       SET has_site = NULL,
           site_preview_version = NULL
       WHERE id = ?`,
      databaseId,
    );
  }

  async getDatabaseSitePreviewState(databaseId: string): Promise<DatabaseSitePreviewState | null> {
    const meta = this.getMetaOrThrow();
    let row = this.ctx.storage.sql
      .exec<DatabaseCatalogRow>(
        `SELECT ${DATABASE_CATALOG_SELECT} FROM ${DATABASE_CATALOG_FROM} WHERE d.id = ?`,
        databaseId,
      )
      .toArray()[0];
    if (!row) return null;
    if (row.has_site === null) {
      await this.backfillMissingSiteInfo(meta.org_id, [row.id]);
      row = this.ctx.storage.sql
        .exec<DatabaseCatalogRow>(
          `SELECT ${DATABASE_CATALOG_SELECT} FROM ${DATABASE_CATALOG_FROM} WHERE d.id = ?`,
          databaseId,
        )
        .toArray()[0];
      if (!row) return null;
    }
    const themeState = await this.getOrgThemeState();
    const hasSite = row.has_site === 1;
    const expectedPreviewVersion = hasSite
      ? computeExpectedPreviewVersion(row.site_revision, themeState.version)
      : null;
    return {
      id: row.id,
      orgId: meta.org_id,
      name: row.name,
      hasSite,
      siteRoute: hasSite ? row.site_route : null,
      siteUpdatedAt: hasSite ? row.site_updated_at : null,
      siteRevision: hasSite ? row.site_revision : null,
      // Never expose a legacy thumbnail, even to the stale-on-error fallback.
      sitePreviewKey: hasSite && row.site_preview_version?.startsWith("member-v1-") ? row.site_preview_key : null,
      sitePreviewKeyId: hasSite ? row.site_preview_key_id : null,
      sitePreviewVersion: hasSite ? row.site_preview_version : null,
      sitePreviewUpdatedAt: hasSite ? row.site_preview_updated_at : null,
      expectedPreviewVersion,
      orgThemeVersion: themeState.version,
      orgThemeRecord: themeState.record,
    };
  }

  /**
   * Record a database's freshly stored site preview (`keyId`: the data key it is stored under, or
   * `null`). A previous preview stored under another name (another key) is deleted, and so is this
   * one if the database no longer has a site (nothing would ever name it).
   */
  async setDatabaseSitePreview(input: {
    databaseId: string;
    objectKey: string;
    keyId: string | null;
    previewVersion: string;
    updatedAt?: string;
  }): Promise<void> {
    this.getMetaOrThrow();
    const updatedAt = input.updatedAt ?? new Date().toISOString();
    const previous = this.ctx.storage.sql
      .exec<{ site_preview_key: string | null }>("SELECT site_preview_key FROM _databases WHERE id = ?", input.databaseId)
      .toArray()[0]?.site_preview_key;
    const written = this.ctx.storage.sql.exec(
      `UPDATE _databases
       SET site_preview_key = ?,
           site_preview_key_id = ?,
           site_preview_version = ?,
           site_preview_updated_at = ?
       WHERE id = ? AND has_site = 1`,
      input.objectKey,
      input.keyId,
      input.previewVersion,
      updatedAt,
      input.databaseId,
    ).rowsWritten;
    if (written === 0) await this.deleteSitePreviewObject(input.objectKey);
    else if (previous && previous !== input.objectKey) await this.deleteSitePreviewObject(previous);
  }

  /**
   * Delete a site preview object (best effort: a leftover preview is replaced or deleted later).
   * Only this organization's records name it, and a database rollback does not restore those.
   */
  private async deleteSitePreviewObject(objectKey: string): Promise<void> {
    await assetStore(this.env)
      .delete([objectKey])
      .catch((err: unknown) => console.error("Could not delete a site preview.", err));
  }

  /** Mark a copy complete (only the provisioning that started it can). */
  async finishImport(databaseId: string, importToken: string): Promise<void> {
    this.ctx.storage.sql.exec(
      "UPDATE _databases SET import_token = NULL, import_started_at = NULL WHERE id = ? AND import_token = ?",
      databaseId,
      importToken,
    );
  }

  /**
   * Remove a database whose copy failed: only if it is still that copy here and the
   * database itself agrees to cancel it (if it completed and opened, it is kept).
   */
  async abortImport(databaseId: string, importToken: string): Promise<void> {
    const meta = this.getMetaOrThrow();
    const row = this.ctx.storage.sql
      .exec<{ import_token: string | null }>("SELECT import_token FROM _databases WHERE id = ?", databaseId)
      .toArray()[0];
    if (row?.import_token !== importToken) return;
    const destination = this.env.DATABASE_DO.getByName(doNames.database(meta.org_id, databaseId));
    if (await destination.cancelImport(importToken)) {
      await this.deleteDatabase({ databaseId, confirmDatabaseId: databaseId });
    } else if ((await destination.importState(importToken)) === "completed") {
      await this.finishImport(databaseId, importToken);
    }
  }

  async deleteDatabase(input: {
    databaseId: string;
    confirmDatabaseId: string;
    actor?: AuditActor | null;
  }): Promise<{ deleted: true; databaseId: string }> {
    const meta = this.getMetaOrThrow();
    if (input.databaseId !== input.confirmDatabaseId) {
      throw new FlamingoError(
        "INVALID_QUERY",
        "confirmDatabaseId must exactly match databaseId to delete a database.",
      );
    }
    const existing = this.ctx.storage.sql
      .exec<{
        id: string;
        name: string;
        owner_id: string | null;
        folder_id: string | null;
        site_preview_key: string | null;
      }>(
        "SELECT id, name, owner_id, folder_id, site_preview_key FROM _databases WHERE id = ?",
        input.databaseId,
      )
      .toArray()[0];
    if (!existing) {
      throw new FlamingoError("NOT_FOUND", `Database '${input.databaseId}' not found.`);
    }

    const dbStub = this.env.DATABASE_DO.getByName(
      doNames.database(meta.org_id, input.databaseId),
    );
    const purged = await dbStub.purgeAllData();
    if (existing.site_preview_key) await this.deleteSitePreviewObject(existing.site_preview_key);

    const resolvedDeleteActor = input.actor ?? this.fallbackActor(null);
    const deleteNow = new Date().toISOString();
    this.ctx.storage.transactionSync(() => {
      // Operations still leased to the database come back to the organization (this period's only).
      const currentMeta = this.getMetaOrThrow();
      const returnedOps = Math.max(0, Math.floor(purged.returnedOps ?? 0));
      if (
        returnedOps > 0 &&
        (!purged.quotaResetsAt || purged.quotaResetsAt === currentMeta.period_end)
      ) {
        this.ctx.storage.sql.exec(
          "UPDATE _org_meta SET ops_leased = MAX(ops_used, ops_leased - ?) WHERE org_id = ?",
          returnedOps,
          currentMeta.org_id,
        );
      }
      const prevFolder = existing.folder_id
        ? this.ctx.storage.sql
            .exec<{ name: string }>("SELECT name FROM _folders WHERE id = ?", existing.folder_id)
            .toArray()[0]
        : undefined;
      this.ctx.storage.sql.exec("DELETE FROM _templates WHERE database_id = ?", input.databaseId);
      this.ctx.storage.sql.exec("DELETE FROM _connection_grants WHERE db = ?", input.databaseId);
      this.ctx.storage.sql.exec("DELETE FROM _conn_viewer_resources WHERE database_id = ?", input.databaseId);
      this.ctx.storage.sql.exec("DELETE FROM _conn_access_requests WHERE database_id = ?", input.databaseId);
      this.teams.clearDatabase(input.databaseId);
      this.slugs.deleteDatabaseSync(input.databaseId);
      this.ctx.storage.sql.exec("DELETE FROM _databases WHERE id = ?", input.databaseId);
      this.audit.recordSync({
        action: "database.delete",
        resourceType: "database",
        resourceId: existing.id,
        resourceName: existing.name,
        actor: resolvedDeleteActor,
        details: {
          ...(existing.folder_id
            ? { previousFolderId: existing.folder_id, previousFolderName: prevFolder?.name ?? null }
            : {}),
        },
        nowIso: deleteNow,
      });
    });
    await reportDatabaseActivity(this.env, {
      orgId: meta.org_id,
      databaseId: existing.id,
      databaseName: existing.name,
      kind: "database.delete",
      title: `Deleted database "${existing.name}"`,
      href: "/databases",
      actor: resolvedDeleteActor,
      recipientUserIds: [existing.owner_id],
      touchOrg: false,
      recordMemberEdit: false,
      nowIso: deleteNow,
    });
    return { deleted: true, databaseId: input.databaseId };
  }

  async renameDatabase(input: {
    databaseId: string;
    name: string;
    actor?: AuditActor | null;
  }): Promise<DatabaseMeta> {
    const meta = this.getMetaOrThrow();
    const parsed = DatabaseNameSchema.safeParse(input.name);
    if (!parsed.success) {
      throw new FlamingoError(
        "INVALID_QUERY",
        "Database 'name' must be between 1 and 64 non-whitespace characters.",
      );
    }
    const nextName = parsed.data;
    const resolvedActor = input.actor ?? this.fallbackActor(null);
    const nowIso = new Date().toISOString();

    const { updated, previousName, ownerId, changed } = this.ctx.storage.transactionSync(() => {
      const db = this.ctx.storage.sql
        .exec<DatabaseCatalogRow>(
          `SELECT ${DATABASE_CATALOG_SELECT} FROM ${DATABASE_CATALOG_FROM} WHERE d.id = ?`,
          input.databaseId,
        )
        .toArray()[0];
      if (!db) {
        throw new FlamingoError("NOT_FOUND", `Database '${input.databaseId}' not found.`);
      }
      const didChange = db.name !== nextName;
      const summary = `Renamed to "${nextName}"`;
      if (didChange) {
        this.ctx.storage.sql.exec(
          "UPDATE _databases SET name = ?, updated_at = ?, last_edited_by = ?, last_edit_summary = ? WHERE id = ?",
          nextName,
          nowIso,
          JSON.stringify(resolvedActor),
          summary,
          db.id,
        );
        this.audit.recordSync({
          action: "database.rename",
          resourceType: "database",
          resourceId: db.id,
          resourceName: nextName,
          actor: resolvedActor,
          details: { previousName: db.name, name: nextName },
          nowIso,
        });
      }
      return {
        updated: rowToDatabaseMeta(
          meta.org_id,
          didChange
            ? {
                ...db,
                name: nextName,
                updated_at: nowIso,
                last_edited_by: JSON.stringify(resolvedActor),
                last_edit_summary: summary,
              }
            : db,
          this.getOrgThemeVersionSync(),
        ),
        previousName: db.name,
        ownerId: db.owner_id,
        changed: didChange,
      };
    });

    // Keep DatabaseDO's internal display name and per-DB audit log in sync (outside transactionSync).
    const dbStub = this.env.DATABASE_DO.getByName(doNames.database(meta.org_id, updated.id));
    await dbStub.setName(nextName, resolvedActor);
    if (changed) {
      await reportDatabaseActivity(this.env, {
        orgId: meta.org_id,
        databaseId: updated.id,
        databaseName: nextName,
        kind: "database.rename",
        title: `Renamed "${previousName}" to "${nextName}"`,
        href: `/databases/${encodeURIComponent(updated.id)}`,
        actor: resolvedActor,
        recipientUserIds: [ownerId],
        touchOrg: false,
        nowIso,
      });
    }
    return updated;
  }

  /* ----------------------------- Folders ----------------------------- */

  private parseFolderName(raw: string): string {
    const parsed = DatabaseFolderNameSchema.safeParse(raw);
    if (!parsed.success) {
      throw new FlamingoError(
        "INVALID_QUERY",
        "Folder 'name' must be between 1 and 64 non-whitespace characters.",
      );
    }
    return parsed.data;
  }

  private assertFolderExistsSync(folderId: string): { id: string; name: string; created_at: string } {
    const row = this.ctx.storage.sql
      .exec<{ id: string; name: string; created_at: string }>(
        "SELECT id, name, created_at FROM _folders WHERE id = ?",
        folderId,
      )
      .toArray()[0];
    if (!row) {
      throw new FlamingoError("NOT_FOUND", `Folder '${folderId}' not found.`, {
        hint: "List existing folders with org_inspect or create one with database_manage({ action: 'folder_create' }).",
      });
    }
    return row;
  }

  async getFolder(folderId: string): Promise<DatabaseFolder | null> {
    const meta = this.getMetaOrThrow();
    const row = this.ctx.storage.sql
      .exec<{ id: string; name: string; created_at: string }>(
        "SELECT id, name, created_at FROM _folders WHERE id = ?",
        folderId,
      )
      .toArray()[0];
    if (!row) return null;
    return {
      id: row.id,
      orgId: meta.org_id,
      name: row.name,
      createdAt: row.created_at,
    };
  }

  async listFolders(): Promise<DatabaseFolder[]> {
    const meta = this.getMetaOrThrow();
    return this.ctx.storage.sql
      .exec<{ id: string; name: string; created_at: string }>(
        "SELECT id, name, created_at FROM _folders ORDER BY name COLLATE NOCASE ASC, created_at ASC",
      )
      .toArray()
      .map((f) => ({
        id: f.id,
        orgId: meta.org_id,
        name: f.name,
        createdAt: f.created_at,
      }));
  }

  async createFolder(input: { name: string; actor?: AuditActor | null }): Promise<DatabaseFolder> {
    const meta = this.getMetaOrThrow();
    const name = this.parseFolderName(input.name);
    const now = new Date().toISOString();

    return this.ctx.storage.transactionSync(() => {
      const duplicate = this.ctx.storage.sql
        .exec<{ id: string; name: string }>(
          "SELECT id, name FROM _folders WHERE LOWER(name) = LOWER(?) LIMIT 1",
          name,
        )
        .toArray()[0];
      if (duplicate) {
        throw new FlamingoError("VERSION_CONFLICT", `A folder named '${duplicate.name}' already exists.`, {
          hint: "Choose a different folder name or use the existing folder.",
          details: { existingFolderId: duplicate.id },
        });
      }

      const id = createId("folder");
      this.ctx.storage.sql.exec(
        "INSERT INTO _folders (id, name, created_at) VALUES (?, ?, ?)",
        id,
        name,
        now,
      );
      this.audit.recordSync({
        action: "folder.create",
        resourceType: "folder",
        resourceId: id,
        resourceName: name,
        actor: input.actor ?? this.fallbackActor(null),
        details: { name },
        nowIso: now,
      });
      return {
        id,
        orgId: meta.org_id,
        name,
        createdAt: now,
      };
    });
  }

  async renameFolder(input: {
    folderId: string;
    name: string;
    actor?: AuditActor | null;
  }): Promise<DatabaseFolder> {
    const meta = this.getMetaOrThrow();
    const name = this.parseFolderName(input.name);

    return this.ctx.storage.transactionSync(() => {
      const existing = this.assertFolderExistsSync(input.folderId);
      const duplicate = this.ctx.storage.sql
        .exec<{ id: string; name: string }>(
          "SELECT id, name FROM _folders WHERE LOWER(name) = LOWER(?) AND id != ? LIMIT 1",
          name,
          existing.id,
        )
        .toArray()[0];
      if (duplicate) {
        throw new FlamingoError("VERSION_CONFLICT", `A folder named '${duplicate.name}' already exists.`, {
          hint: "Choose a different folder name.",
          details: { existingFolderId: duplicate.id },
        });
      }

      if (existing.name !== name) {
        this.ctx.storage.sql.exec("UPDATE _folders SET name = ? WHERE id = ?", name, existing.id);
        this.audit.recordSync({
          action: "folder.rename",
          resourceType: "folder",
          resourceId: existing.id,
          resourceName: name,
          actor: input.actor ?? this.fallbackActor(null),
          details: { previousName: existing.name, name },
        });
      }
      return {
        id: existing.id,
        orgId: meta.org_id,
        name,
        createdAt: existing.created_at,
      };
    });
  }

  async deleteFolder(input: {
    folderId: string;
    actor?: AuditActor | null;
  }): Promise<{ deleted: true; folderId: string }> {
    const meta = this.getMetaOrThrow();
    const resolvedActor = input.actor ?? this.fallbackActor(null);
    const { folderId, folderName, affected, nowIso } = this.ctx.storage.transactionSync(() => {
      const existing = this.assertFolderExistsSync(input.folderId);
      const affectedRows = this.ctx.storage.sql
        .exec<{ id: string; name: string }>("SELECT id, name FROM _databases WHERE folder_id = ?", existing.id)
        .toArray();
      const now = new Date().toISOString();
      this.ctx.storage.sql.exec("UPDATE _databases SET folder_id = NULL WHERE folder_id = ?", existing.id);
      this.ctx.storage.sql.exec("DELETE FROM _folders WHERE id = ?", existing.id);
      this.audit.recordSync({
        action: "folder.delete",
        resourceType: "folder",
        resourceId: existing.id,
        resourceName: existing.name,
        actor: resolvedActor,
        details: {
          name: existing.name,
          unfiledCount: affectedRows.length,
          ...(affectedRows.length > 0 ? { unfiledDatabaseIds: affectedRows.map((r) => r.id) } : {}),
        },
        nowIso: now,
      });
      return { folderId: existing.id, folderName: existing.name, affected: affectedRows, nowIso: now };
    });

    if (affected.length > 0) {
      await Promise.all(
        affected.map((db) =>
          this.env.DATABASE_DO.getByName(doNames.database(meta.org_id, db.id))
            .recordExternalAudit({
              action: "database.move",
              resourceType: "database",
              resourceId: db.id,
              resourceName: db.name,
              actor: resolvedActor,
              details: {
                fromFolderId: folderId,
                fromFolderName: folderName,
                toFolderId: null,
                toFolderName: null,
                reason: "folder_deleted",
              },
              nowIso,
            })
            .catch(() => {}),
        ),
      );
    }

    return { deleted: true, folderId };
  }

  async moveDatabase(input: {
    databaseId: string;
    folderId: string | null;
    actor?: AuditActor | null;
  }): Promise<DatabaseMeta> {
    const res = await this.moveDatabases({
      databaseIds: [input.databaseId],
      folderId: input.folderId,
      actor: input.actor,
    });
    return res.moved[0]!;
  }

  async moveDatabases(input: {
    databaseIds: string[];
    folderId: string | null;
    actor?: AuditActor | null;
  }): Promise<{ moved: DatabaseMeta[]; folderId: string | null }> {
    const meta = this.getMetaOrThrow();
    const uniqueIds = [...new Set(input.databaseIds.map((id) => id.trim()).filter(Boolean))];
    if (uniqueIds.length === 0 || uniqueIds.length > 100) {
      throw new FlamingoError("INVALID_QUERY", "Provide between 1 and 100 databaseIds to move.");
    }
    const nextFolderId = input.folderId?.trim() || null;
    const resolvedActor = input.actor ?? this.fallbackActor(null);

    const { moved, mirrorEvents } = this.ctx.storage.transactionSync(() => {
      const targetFolder = nextFolderId ? this.assertFolderExistsSync(nextFolderId) : null;
      const folderNames = new Map(
        this.ctx.storage.sql
          .exec<{ id: string; name: string }>("SELECT id, name FROM _folders")
          .toArray()
          .map((f) => [f.id, f.name]),
      );

      const dbs = uniqueIds.map((id) => {
        const db = this.ctx.storage.sql
          .exec<DatabaseCatalogRow>(
            `SELECT ${DATABASE_CATALOG_SELECT} FROM ${DATABASE_CATALOG_FROM} WHERE d.id = ?`,
            id,
          )
          .toArray()[0];
        if (!db) {
          throw new FlamingoError("NOT_FOUND", `Database '${id}' not found.`);
        }
        return db;
      });

      const themeVersion = this.getOrgThemeVersionSync();
      const nowIso = new Date().toISOString();
      const movedList: DatabaseMeta[] = [];
      const mirrors: Array<{
        databaseId: string;
        databaseName: string;
        ownerId: string | null;
        summary: string;
        details: Record<string, unknown>;
      }> = [];

      for (const db of dbs) {
        const prevFolderId = db.folder_id ?? null;
        if (prevFolderId !== nextFolderId) {
          const destName = targetFolder?.name ?? "Unfiled";
          const moveSummary = `Moved to ${destName}`;
          this.ctx.storage.sql.exec(
            "UPDATE _databases SET folder_id = ?, updated_at = ?, last_edited_by = ?, last_edit_summary = ? WHERE id = ?",
            nextFolderId,
            nowIso,
            JSON.stringify(resolvedActor),
            moveSummary,
            db.id,
          );
          const details = {
            fromFolderId: prevFolderId,
            fromFolderName: prevFolderId ? (folderNames.get(prevFolderId) ?? null) : null,
            toFolderId: nextFolderId,
            toFolderName: targetFolder?.name ?? null,
          };
          this.audit.recordSync({
            action: "database.move",
            resourceType: "database",
            resourceId: db.id,
            resourceName: db.name,
            actor: resolvedActor,
            details,
            nowIso,
          });
          mirrors.push({
            databaseId: db.id,
            databaseName: db.name,
            ownerId: db.owner_id,
            summary: moveSummary,
            details,
          });
        }
        movedList.push(
          rowToDatabaseMeta(
            meta.org_id,
            prevFolderId !== nextFolderId
              ? {
                  ...db,
                  folder_id: nextFolderId,
                  updated_at: nowIso,
                  last_edited_by: JSON.stringify(resolvedActor),
                  last_edit_summary: `Moved to ${targetFolder?.name ?? "Unfiled"}`,
                }
              : db,
            themeVersion,
          ),
        );
      }

      return { moved: movedList, mirrorEvents: { mirrors, nowIso } };
    });

    if (mirrorEvents.mirrors.length > 0) {
      await Promise.all(
        mirrorEvents.mirrors.flatMap((m) => [
          this.env.DATABASE_DO.getByName(doNames.database(meta.org_id, m.databaseId))
            .recordExternalAudit({
              action: "database.move",
              resourceType: "database",
              resourceId: m.databaseId,
              resourceName: m.databaseName,
              actor: resolvedActor,
              details: m.details,
              nowIso: mirrorEvents.nowIso,
            })
            .catch(() => {}),
          reportDatabaseActivity(this.env, {
            orgId: meta.org_id,
            databaseId: m.databaseId,
            databaseName: m.databaseName,
            kind: "database.move",
            title: m.summary,
            href: `/databases/${encodeURIComponent(m.databaseId)}`,
            actor: resolvedActor,
            recipientUserIds: [m.ownerId],
            touchOrg: false,
            nowIso: mirrorEvents.nowIso,
          }),
        ]),
      );
    }

    return { moved, folderId: nextFolderId };
  }

  /* ----------------------------- Audit Log ----------------------------- */

  private fallbackActor(ownerId: string | null, actorAgent?: ActorAgentContext | null): AuditActor {
    return {
      id: ownerId,
      type: ownerId ? "user" : "system",
      ...(actorAgent
        ? { agentId: actorAgent.id, agentName: actorAgent.name, agentKind: actorAgent.kind }
        : {}),
      source: "system",
    };
  }

  async queryAuditLog(input?: AuditLogQueryInput): Promise<AuditLogQueryResponse> {
    const meta = this.getMetaOrThrow();
    return this.audit.querySync({ orgId: meta.org_id }, input);
  }

  /* ----------------------------- Templates ----------------------------- */

  /**
   * Mark one of this organization's databases as a template (or stop it being one with `null`).
   * Without `visibility` an existing template keeps its own and a new one is shared with the org.
   */
  async setDatabaseTemplate(
    databaseId: string,
    template: { title: string; description: string; visibility?: TemplateVisibility } | null,
    actor?: AuditActor | null,
  ): Promise<DatabaseTemplateInfo | null> {
    const meta = this.getMetaOrThrow();
    const resolvedActor = actor ?? this.fallbackActor(null);
    const exists = this.ctx.storage.sql
      .exec<{ id: string; name: string }>("SELECT id, name FROM _databases WHERE id = ?", databaseId)
      .toArray()[0];
    if (!exists) throw new FlamingoError("NOT_FOUND", `Database '${databaseId}' not found.`);
    const now = new Date().toISOString();
    if (!template) {
      this.ctx.storage.transactionSync(() => {
        this.ctx.storage.sql.exec("DELETE FROM _templates WHERE database_id = ?", databaseId);
        this.audit.recordSync({
          action: "database.template.unset",
          resourceType: "database",
          resourceId: exists.id,
          resourceName: exists.name,
          actor: resolvedActor,
          details: {},
          nowIso: now,
        });
      });
      await this.env.DATABASE_DO.getByName(doNames.database(meta.org_id, exists.id))
        .recordExternalAudit({
          action: "database.template.unset",
          resourceType: "database",
          resourceId: exists.id,
          resourceName: exists.name,
          actor: resolvedActor,
          details: {},
          nowIso: now,
        })
        .catch(() => {});
      return null;
    }
    const visibility = template.visibility ?? this.templatesSync(databaseId)[0]?.visibility ?? "org";
    this.ctx.storage.transactionSync(() => {
      this.ctx.storage.sql.exec(
        `INSERT OR REPLACE INTO _templates (database_id, title, description, visibility, updated_at)
         VALUES (?, ?, ?, ?, ?)`,
        databaseId,
        template.title,
        template.description,
        visibility,
        now,
      );
      this.audit.recordSync({
        action: "database.template.set",
        resourceType: "database",
        resourceId: exists.id,
        resourceName: exists.name,
        actor: resolvedActor,
        details: { title: template.title, visibility },
        nowIso: now,
      });
    });
    await this.env.DATABASE_DO.getByName(doNames.database(meta.org_id, exists.id))
      .recordExternalAudit({
        action: "database.template.set",
        resourceType: "database",
        resourceId: exists.id,
        resourceName: exists.name,
        actor: resolvedActor,
        details: { title: template.title, visibility },
        nowIso: now,
      })
      .catch(() => {});
    return this.getDatabaseTemplate(databaseId);
  }

  async getDatabaseTemplate(databaseId: string): Promise<DatabaseTemplateInfo | null> {
    return this.templatesSync(databaseId)[0] ?? null;
  }

  async listTemplates(): Promise<DatabaseTemplateInfo[]> {
    return this.templatesSync(null);
  }

  private templatesSync(databaseId: string | null): DatabaseTemplateInfo[] {
    // An organization that was never initialized simply has no templates (e.g. a stale featured entry).
    const meta = this.ctx.storage.sql
      .exec<{ org_id: string }>("SELECT org_id FROM _org_meta LIMIT 1")
      .toArray()[0];
    if (!meta) return [];
    const rows = this.ctx.storage.sql
      .exec<{ database_id: string; title: string; description: string; visibility: string; updated_at: string }>(
        databaseId === null
          ? "SELECT * FROM _templates ORDER BY title ASC"
          : "SELECT * FROM _templates WHERE database_id = ?",
        ...(databaseId === null ? [] : [databaseId]),
      )
      .toArray();
    return rows.map((r) => ({
      orgId: meta.org_id,
      databaseId: r.database_id,
      title: r.title,
      description: r.description,
      visibility: r.visibility as TemplateVisibility,
      updatedAt: r.updated_at,
    }));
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
    const meta = this.getMetaOrThrow();
    const agentId = createId("agent");
    const clientSecret = generateSecret(24);
    const [secretHash, keypair] = await Promise.all([
      sha256Hex(clientSecret),
      generateEd25519Keypair(),
    ]);
    const now = new Date().toISOString();

    this.ctx.storage.transactionSync(() => {
      this.ctx.storage.sql.exec(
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
      this.audit.recordSync({
        action: "agent.register",
        resourceType: "agent",
        resourceId: agentId,
        resourceName: input.name,
        actor: input.actor ?? this.fallbackActor(null),
        details: { kind: input.kind, scopes: input.scopes },
        nowIso: now,
      });
    });

    // Register first-class MemberDO for this Agent via Workers RPC
    const memberStub = this.env.MEMBER_DO.getByName(doNames.member(meta.org_id, agentId));
    await memberStub.upsertMember({
      orgId: meta.org_id,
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
    const meta = this.getMetaOrThrow();
    const keyId = createId("key");
    const secret = generateSecret(24);
    const secretHash = await sha256Hex(secret);
    const now = new Date().toISOString();

    this.ctx.storage.transactionSync(() => {
      this.ctx.storage.sql.exec(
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
      this.audit.recordSync({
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
      apiKey: formatApiKey(meta.org_id, keyId, secret),
    };
  }

  async verifyApiKey(keyId: string, secret: string): Promise<VerifiedCredential | null> {
    const meta = this.getMetaOrThrow();
    const row = this.ctx.storage.sql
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
      const agt = this.ctx.storage.sql
        .exec<{ kind: string }>("SELECT kind FROM _agents WHERE id = ?", row.principal_id)
        .toArray()[0];
      if (agt) agentKind = agt.kind as "coding" | "runtime";
    }

    return {
      orgId: meta.org_id,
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
    const meta = this.getMetaOrThrow();
    const agent = this.ctx.storage.sql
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
    const token = `flgo_${meta.org_id}_${rawSecret}`;
    const tokenHash = await sha256Hex(token);

    this.ctx.storage.sql.exec(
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
    const meta = this.getMetaOrThrow();
    const ttl = Math.min(Math.max(input.ttlSeconds ?? 3600, 60), 86400);
    const expiresAt = Date.now() + ttl * 1000;
    const token = `flgo_${meta.org_id}_${generateSecret(24)}`;
    const tokenHash = await sha256Hex(token);

    this.ctx.storage.sql.exec(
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
    this.getMetaOrThrow();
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

    this.ctx.storage.sql.exec(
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
    this.getMetaOrThrow();
    if (input.codeChallengeMethod !== "S256" || !input.codeChallenge) {
      throw new FlamingoError(
        "INVALID_QUERY",
        "OAuth 2.1 requires PKCE with code_challenge_method='S256' and non-empty code_challenge.",
      );
    }

    const client = this.ctx.storage.sql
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

    this.ctx.storage.sql.exec(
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
    const meta = this.getMetaOrThrow();
    const codeHash = await sha256Hex(input.code);

    const row = this.ctx.storage.sql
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
    const token = `flgo_${meta.org_id}_${generateSecret(24)}`;
    const tokenHash = await sha256Hex(token);
    const scopes = JSON.parse(row.scopes_json) as string[];
    const now = Date.now();

    this.ctx.storage.transactionSync(() => {
      const check = this.ctx.storage.sql
        .exec<{ used_at: number | null }>(
          "SELECT used_at FROM _oauth_auth_codes WHERE code_hash = ?",
          codeHash,
        )
        .toArray()[0];
      if (!check || check.used_at !== null) {
        throw new FlamingoError("UNAUTHENTICATED", "Authorization code has already been used.");
      }
      this.ctx.storage.sql.exec(
        "UPDATE _oauth_auth_codes SET used_at = ? WHERE code_hash = ?",
        now,
        codeHash,
      );
      this.ctx.storage.sql.exec(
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
    const meta = this.getMetaOrThrow();
    const tokenHash = await sha256Hex(token);
    const row = this.ctx.storage.sql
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
      orgId: meta.org_id,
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
    this.getMetaOrThrow();
    const provider = { ...config, audience: requireOidcAudience(config, "INVALID_QUERY") };
    this.ctx.storage.sql.exec(
      "INSERT OR REPLACE INTO _oidc_providers (id, config_json) VALUES (?, ?)",
      provider.id,
      JSON.stringify(provider),
    );
    return provider;
  }

  async getOidcProviders(): Promise<OidcProviderConfig[]> {
    this.getMetaOrThrow();
    return this.ctx.storage.sql
      .exec<{ config_json: string }>("SELECT config_json FROM _oidc_providers")
      .toArray()
      .map((r) => JSON.parse(r.config_json) as OidcProviderConfig);
  }

  /**
   * Grant an op/storage quota lease to an active DatabaseDO so it can deduct
   * synchronously inside transactionSync() with zero per-request cross-DO latency.
   */
  async requestQuotaLease(input: {
    databaseId: string;
    requestedOps: number;
    requestedStorageBytes?: number;
  }): Promise<QuotaLease> {
    return this.ctx.storage.transactionSync(() => {
      const meta = this.billingMetaSync();
      const remainingOps = Math.max(0, meta.ops_limit - meta.ops_leased);
      const grantedOps =
        meta.hard_limit === 1
          ? Math.min(input.requestedOps, remainingOps)
          : input.requestedOps;

      const remainingStorage = Math.max(0, meta.storage_limit_bytes - meta.storage_used_bytes);
      const requestedStorage = input.requestedStorageBytes ?? 50 * 1024 * 1024;
      const grantedStorageBytes =
        meta.hard_limit === 1 ? Math.min(requestedStorage, remainingStorage) : requestedStorage;

      if (grantedOps > 0) {
        this.ctx.storage.sql.exec(
          "UPDATE _org_meta SET ops_leased = ops_leased + ? WHERE org_id = ?",
          grantedOps,
          meta.org_id,
        );
      }

      const softCapWarning = meta.ops_leased + grantedOps >= meta.ops_limit * 0.8;
      return {
        databaseId: input.databaseId,
        grantedOps,
        grantedStorageBytes,
        hardLimit: meta.hard_limit === 1,
        softCapWarning,
        resetsAt: meta.period_end,
      };
    });
  }

  /** Idempotent ingestion of batched UsageEvents flushed from DatabaseDOs. */
  async ingestUsageBatch(events: UsageEvent[]): Promise<{ ingested: number }> {
    const ingested = this.ctx.storage.transactionSync(() => {
      const meta = this.billingMetaSync();
      let count = 0;
      const start = Date.parse(meta.period_start);
      const end = Date.parse(meta.period_end);
      let opDelta = 0;
      let storageDelta = 0;

      for (const ev of events) {
        const res = this.ctx.storage.sql.exec(
          `INSERT OR IGNORE INTO _usage_events (event_id, database_id, principal_id, session_id, metric, units, ts)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
          ev.eventId,
          ev.databaseId,
          ev.principalId,
          ev.sessionId,
          ev.metric,
          ev.units,
          ev.ts,
        );
        if (res.rowsWritten > 0) {
          count++;
          const hour = new Date(ev.ts).toISOString().slice(0, 13);
          this.ctx.storage.sql.exec(
            `INSERT INTO _usage_rollups (bucket_hour, database_id, metric, units)
             VALUES (?, ?, ?, ?)
             ON CONFLICT(bucket_hour, database_id, metric) DO UPDATE SET units = units + excluded.units`,
            hour,
            ev.databaseId ?? "__org__",
            ev.metric,
            ev.units,
          );
          if (
            ev.metric === "op.read" ||
            ev.metric === "op.write" ||
            ev.metric === "op.delete" ||
            ev.metric === "rt.event" ||
            ev.metric === "mcp.tool_call"
          ) {
            // Late outbox deliveries still belong in the ledger and their original hourly bucket.
            if (ev.ts >= start && ev.ts < end) opDelta += ev.units;
          } else if (ev.metric === "asset.ingress_bytes") {
            storageDelta += ev.units;
          }
        }
      }

      if (opDelta !== 0 || storageDelta !== 0) {
        this.ctx.storage.sql.exec(
          `UPDATE _org_meta
           SET ops_used = ops_used + ?,
               storage_used_bytes = MAX(0, storage_used_bytes + ?)
           WHERE org_id = ?`,
          opDelta,
          storageDelta,
          meta.org_id,
        );
      }
      return count;
    });

    return { ingested };
  }

  async getUsageReport(input?: { databaseId?: string }): Promise<UsageReport> {
    const meta = this.ctx.storage.transactionSync(() => this.billingMetaSync());
    const totals = Object.fromEntries(USAGE_METRICS.map((m) => [m, 0])) as Record<
      UsageMetric,
      number
    >;

    const rows = this.ctx.storage.sql
      .exec<{ metric: string; total: number }>(
        `SELECT metric, SUM(units) as total FROM _usage_rollups
         WHERE bucket_hour >= ? AND bucket_hour < ? ${input?.databaseId ? "AND database_id = ?" : ""}
         GROUP BY metric`,
        meta.period_start.slice(0, 13),
        meta.period_end.slice(0, 13),
        ...(input?.databaseId ? [input.databaseId] : []),
      )
      .toArray();

    for (const r of rows) {
      if (r.metric in totals) {
        totals[r.metric as UsageMetric] = r.total;
      }
    }

    return {
      orgId: meta.org_id,
      databaseId: input?.databaseId,
      periodStart: meta.period_start,
      periodEnd: meta.period_end,
      totals,
      quota: {
        opsLimit: meta.ops_limit,
        opsUsed: meta.ops_used,
        opsRemaining: Math.max(0, meta.ops_limit - meta.ops_used),
        storageBytesLimit: meta.storage_limit_bytes,
        storageBytesUsed: meta.storage_used_bytes,
        resetsAt: meta.period_end,
      },
    };
  }

  /* ----------------------------- Organization Theme ----------------------------- */

  async getOrgThemeState(): Promise<{ record: OrgThemeRecord | null; version: number }> {
    const row = this.ctx.storage.sql
      .exec<{ theme_json: string | null; version: number; updated_at: string; updated_by: string | null }>(
        "SELECT theme_json, version, updated_at, updated_by FROM _org_theme WHERE id = 1",
      )
      .toArray()[0];
    if (!row) return { record: null, version: 0 };
    if (!row.theme_json) return { record: null, version: row.version };
    return {
      record: {
        theme: JSON.parse(row.theme_json) as OrgThemeInput,
        version: row.version,
        updatedAt: row.updated_at,
        updatedBy: row.updated_by,
      },
      version: row.version,
    };
  }

  async getOrgTheme(): Promise<OrgThemeRecord | null> {
    return (await this.getOrgThemeState()).record;
  }

  async setOrgTheme(
    input: OrgThemeInput | null,
    updatedBy: string | null,
    actor?: AuditActor | null,
  ): Promise<{ record: OrgThemeRecord | null; version: number }> {
    const meta = this.getMetaOrThrow();
    let parsed: OrgThemeInput | null = null;
    if (input !== null) {
      const result = OrgThemeInputSchema.safeParse(input);
      if (!result.success) {
        throw new FlamingoError(
          "INVALID_QUERY",
          `Invalid organization theme: ${result.error.issues.map((i) => `${i.path.join(".") || "theme"}: ${i.message}`).join("; ")}`,
        );
      }
      parsed = result.data;
    }
    const now = new Date().toISOString();
    return this.ctx.storage.transactionSync(() => {
      const existing = this.ctx.storage.sql
        .exec<{ version: number }>("SELECT version FROM _org_theme WHERE id = 1")
        .toArray()[0];
      const nextVersion = (existing?.version ?? 0) + 1;
      this.ctx.storage.sql.exec(
        `INSERT INTO _org_theme (id, theme_json, version, updated_at, updated_by)
         VALUES (1, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           theme_json = excluded.theme_json,
           version = excluded.version,
           updated_at = excluded.updated_at,
           updated_by = excluded.updated_by`,
        parsed ? JSON.stringify(parsed) : null,
        nextVersion,
        now,
        updatedBy,
      );
      this.audit.recordSync({
        action: parsed ? "org.theme.set" : "org.theme.reset",
        resourceType: "org",
        resourceId: meta.org_id,
        resourceName: meta.name,
        actor: actor ?? this.fallbackActor(updatedBy),
        details: { version: nextVersion },
        nowIso: now,
      });
      return {
        record: parsed
          ? { theme: parsed, version: nextVersion, updatedAt: now, updatedBy }
          : null,
        version: nextVersion,
      };
    });
  }

  /* ----------------------------- Org-Wide Extensions ----------------------------- */

  async installExtension(record: InstalledExtensionRecord): Promise<InstalledExtensionRecord> {
    const normalized: InstalledExtensionRecord = { ...record, scope: "org" };
    this.ctx.storage.transactionSync(() => {
      this.ctx.storage.sql.exec(
        `INSERT INTO _org_extensions (extension_id, record_json, installed_at)
         VALUES (?, ?, ?)
         ON CONFLICT(extension_id) DO UPDATE SET
           record_json = excluded.record_json,
           installed_at = excluded.installed_at`,
        normalized.id,
        JSON.stringify(normalized),
        normalized.installedAt,
      );
      this.ctx.storage.sql.exec(
        `INSERT OR IGNORE INTO _org_default_extensions (extension_id, seeded_at) VALUES (?, ?)`,
        normalized.id,
        normalized.installedAt,
      );
    });
    return normalized;
  }

  /**
   * Idempotently auto-install a default featured extension once per organization.
   * No-op if the extension was already seeded (including if an org admin later removed it).
   */
  async seedDefaultExtension(record: InstalledExtensionRecord): Promise<{ seeded: boolean }> {
    const normalized: InstalledExtensionRecord = { ...record, scope: "org" };
    return this.ctx.storage.transactionSync(() => {
      const seen = this.ctx.storage.sql
        .exec<{ extension_id: string }>(
          "SELECT extension_id FROM _org_default_extensions WHERE extension_id = ?",
          normalized.id,
        )
        .toArray();
      if (seen.length > 0) return { seeded: false };
      this.ctx.storage.sql.exec(
        `INSERT INTO _org_default_extensions (extension_id, seeded_at) VALUES (?, ?)`,
        normalized.id,
        normalized.installedAt,
      );
      this.ctx.storage.sql.exec(
        `INSERT OR IGNORE INTO _org_extensions (extension_id, record_json, installed_at)
         VALUES (?, ?, ?)`,
        normalized.id,
        JSON.stringify(normalized),
        normalized.installedAt,
      );
      return { seeded: true };
    });
  }

  async removeExtension(extensionId: string): Promise<{ removed: boolean; extensionId: string }> {
    const now = new Date().toISOString();
    return this.ctx.storage.transactionSync(() => {
      // Record as seeded so default auto-seeding never re-installs an explicitly removed extension.
      this.ctx.storage.sql.exec(
        `INSERT OR IGNORE INTO _org_default_extensions (extension_id, seeded_at) VALUES (?, ?)`,
        extensionId,
        now,
      );
      const existing = this.ctx.storage.sql
        .exec<{ extension_id: string }>(
          "SELECT extension_id FROM _org_extensions WHERE extension_id = ?",
          extensionId,
        )
        .toArray();
      if (existing.length === 0) return { removed: false, extensionId };
      this.ctx.storage.sql.exec("DELETE FROM _org_extensions WHERE extension_id = ?", extensionId);
      return { removed: true, extensionId };
    });
  }

  async listExtensions(): Promise<InstalledExtensionRecord[]> {
    return this.ctx.storage.sql
      .exec<{ record_json: string }>(
        "SELECT record_json FROM _org_extensions ORDER BY installed_at ASC",
      )
      .toArray()
      .map((row) => JSON.parse(row.record_json) as InstalledExtensionRecord);
  }

  async listExtensionsWithSeededDefaults(): Promise<{
    extensions: InstalledExtensionRecord[];
    seededDefaults: string[];
  }> {
    const extensions = this.ctx.storage.sql
      .exec<{ record_json: string }>(
        "SELECT record_json FROM _org_extensions ORDER BY installed_at ASC",
      )
      .toArray()
      .map((row) => JSON.parse(row.record_json) as InstalledExtensionRecord);
    const seededDefaults = this.ctx.storage.sql
      .exec<{ extension_id: string }>("SELECT extension_id FROM _org_default_extensions")
      .toArray()
      .map((row) => row.extension_id);
    return { extensions, seededDefaults };
  }

  /** Set the alarm for `at` unless it is already set earlier. */
  private async scheduleAlarm(at: number): Promise<void> {
    const current = await this.ctx.storage.getAlarm();
    if (current === null || at < current) await this.ctx.storage.setAlarm(at);
  }

  /**
   * Check whether an expired temporary organization was claimed on Bouncer; promote it if claimed,
   * purge all of its databases and metadata if Bouncer confirms 404, or return a retry timestamp.
   */
  private async handleTemporaryExpiry(now: number): Promise<number | null> {
    const meta = this.getMetaOrNull();
    if (!meta || meta.temporary !== 1 || meta.temporary_expires_at === null) return null;
    if (now < meta.temporary_expires_at) {
      return meta.temporary_expires_at + TEMPORARY_CLEANUP_GRACE_MS;
    }
    if (!meta.bouncer_org_id || !meta.app_origin || !this.env.BOUNCER_ORIGIN_SEED) {
      // Without a Bouncer org reference + origin key we cannot safely verify claim state.
      return null;
    }

    const status = await checkBouncerOrgExists(this.env, meta.app_origin, meta.bouncer_org_id);
    if (status.status === "exists") {
      // Claimed on Bouncer before expiry: promote in-place and preserve all data!
      this.ctx.storage.sql.exec(
        `UPDATE _org_meta
         SET temporary = 0,
             temporary_expires_at = NULL,
             plan = 'pro',
             ops_limit = MAX(ops_limit, 250000),
             storage_limit_bytes = MAX(storage_limit_bytes, ?),
             name = ?
         WHERE org_id = ? AND temporary = 1`,
        DEFAULT_STORAGE_LIMIT_BYTES,
        status.name || meta.name,
        meta.org_id,
      );
      return null;
    }
    if (status.status === "error") {
      // Transient error talking to Bouncer: never delete data, retry later.
      return Date.now() + TEMPORARY_CLEANUP_RETRY_MS;
    }

    // Bouncer confirmed 404 (unclaimed & expired): purge every database and clear org state.
    const dbRows = this.ctx.storage.sql.exec<{ id: string }>("SELECT id FROM _databases").toArray();
    for (const row of dbRows) {
      try {
        await this.deleteDatabase({ databaseId: row.id, confirmDatabaseId: row.id });
      } catch (err) {
        if (err instanceof FlamingoError && err.code === "NOT_FOUND") continue;
        return Date.now() + TEMPORARY_CLEANUP_GRACE_MS;
      }
    }

    this.ctx.storage.transactionSync(() => {
      // Re-check inside the transaction in case the org was promoted concurrently while purging.
      const current = this.getMetaOrNull();
      if (!current || current.temporary !== 1) return;
      for (const table of [
        "_org_meta",
        "_team_sync_outbox",
        "_team_members",
        "_database_teams",
        "_database_user_grants",
        "_teams",
        "_databases",
        "_folders",
        "_templates",
        "_agents",
        "_api_keys",
        "_oauth_tokens",
        "_oauth_auth_codes",
        "_oauth_clients",
        "_oidc_providers",
        "_org_theme",
        "_org_extensions",
        "_org_default_extensions",
        "_audit_log",
        "_usage_events",
        "_usage_rollups",
      ]) {
        this.ctx.storage.sql.exec(`DELETE FROM ${table}`);
      }
    });
    return null;
  }

  async alarm(): Promise<void> {
    // Prune expired OAuth tokens and single-use PKCE authorization codes.
    const now = Date.now();
    this.ctx.storage.transactionSync(() => {
      if (this.getMetaOrNull()) this.billingMetaSync();
      this.ctx.storage.sql.exec("DELETE FROM _oauth_tokens WHERE expires_at < ?", now);
      this.ctx.storage.sql.exec("DELETE FROM _oauth_auth_codes WHERE expires_at < ?", now);
    });
    await this.teams.flush();
    const nextTemp = await this.handleTemporaryExpiry(now);
    if (nextTemp !== null) await this.scheduleAlarm(Math.max(nextTemp, Date.now()));
  }
}

preserveFlamingoErrors(OrgDO);

async function pkceS256Challenge(verifier: string): Promise<string> {
  const bytes = new TextEncoder().encode(verifier);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  let binary = "";
  for (const b of new Uint8Array(digest)) {
    binary += String.fromCharCode(b);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
