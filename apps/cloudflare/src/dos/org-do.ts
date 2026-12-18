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
  type MaintainedGrantConsumer,
} from "./connections.ts";
import {
  DATABASE_COLUMN_MIGRATIONS,
  DATABASES_TABLES_SQL,
  OrgDatabasesStore,
} from "./org-databases.ts";
import {
  OrgTemplatesStore,
  SITE_COLUMN_MIGRATIONS,
  TEMPLATES_TABLE_SQL,
  type DatabaseSitePreviewState,
} from "./org-templates.ts";
import { FOLDER_TABLES_SQL, OrgFoldersStore } from "./org-folders.ts";
import { OAUTH_TABLES_SQL, OrgOAuthStore, type VerifiedCredential } from "./org-oauth.ts";
import {
  billingPeriod,
  DEFAULT_OPS_LIMIT,
  DEFAULT_STORAGE_LIMIT_BYTES,
  OrgQuotaStore,
  PROMOTED_TEMPORARY_OPS_LIMIT,
  QUOTA_TABLES_SQL,
  TEMPORARY_OPS_LIMIT,
  TEMPORARY_STORAGE_LIMIT_BYTES,
} from "./org-quota.ts";
import { OrgSlugStore, SLUG_TABLES_SQL, type ResolvedDatabaseSlug } from "./org-slugs.ts";
import { OrgTeamStore, TEAM_TABLES_SQL, type TeamMemberInput } from "./org-teams.ts";
import type { AuthContext, TeamInput } from "@flamingo/protocol";
import {
  monotonicIdFactory,
  doNames,
  FlamingoError,
  isValidSlug,
  OrgThemeInputSchema,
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
  type UsageReport,
} from "@flamingo/protocol";
import type { WorkerBindings } from "../env.ts";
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

export type { DatabaseSitePreviewState, VerifiedCredential };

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
  private readonly folders: OrgFoldersStore;
  private readonly quotas: OrgQuotaStore;
  private readonly oauth: OrgOAuthStore;
  private readonly templates: OrgTemplatesStore;
  private readonly databases: OrgDatabasesStore;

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
    this.slugs = new OrgSlugStore(ctx.storage.sql);
    this.audit = new AuditLogStore(ctx.storage.sql, createAuditId, orgAuditColumns);
    this.folders = new OrgFoldersStore({
      sql: ctx.storage.sql,
      transaction: (fn) => ctx.storage.transactionSync(fn),
      getOrgId: () => this.getMetaOrThrow().org_id,
      fallbackActor: (ownerId) => this.fallbackActor(ownerId),
      getDatabaseMetaSync: (databaseId) => this.databases.getDatabaseMetaSync(databaseId),
      recordAuditSync: (entry) => this.audit.recordSync(entry),
      recordDatabaseExternalAudit: (orgId, databaseId, entry) =>
        this.env.DATABASE_DO.getByName(doNames.database(orgId, databaseId)).recordExternalAudit(entry),
      reportDatabaseMoveActivity: (input) =>
        reportDatabaseActivity(this.env, {
          orgId: input.orgId,
          databaseId: input.databaseId,
          databaseName: input.databaseName,
          kind: "database.move",
          title: input.summary,
          href: `/databases/${encodeURIComponent(input.databaseId)}`,
          actor: input.actor,
          recipientUserIds: [input.ownerId],
          touchOrg: false,
          nowIso: input.nowIso,
        }),
    });
    this.quotas = new OrgQuotaStore({
      sql: ctx.storage.sql,
      transaction: (fn) => ctx.storage.transactionSync(fn),
      getQuotaMetaOrNull: () => this.getMetaOrNull(),
      getQuotaMetaOrThrow: () => this.getMetaOrThrow(),
    });
    this.oauth = new OrgOAuthStore({
      sql: ctx.storage.sql,
      transactionSync: (fn) => ctx.storage.transactionSync(fn),
      getOrgId: () => this.getMetaOrThrow().org_id,
      fallbackActor: (ownerId) => this.fallbackActor(ownerId),
      recordAuditSync: (entry) => this.audit.recordSync(entry),
      upsertAgentMember: (input) =>
        this.env.MEMBER_DO.getByName(doNames.member(input.orgId, input.principalId)).upsertMember(input),
    });
    this.templates = new OrgTemplatesStore({
      sql: ctx.storage.sql,
      transactionSync: (fn) => ctx.storage.transactionSync(fn),
      audit: this.audit,
      getMetaOrNull: () => this.getMetaOrNull(),
      getMetaOrThrow: () => this.getMetaOrThrow(),
      getOrgThemeState: () => this.getOrgThemeState(),
      fallbackActor: (ownerId) => this.fallbackActor(ownerId),
      deleteSitePreviewObject: (objectKey) => this.deleteSitePreviewObject(objectKey),
      getDatabaseSiteSummary: (orgId, databaseId) =>
        this.env.DATABASE_DO.getByName(doNames.database(orgId, databaseId)).getSiteSummary(),
      recordDatabaseExternalAudit: (orgId, databaseId, entry) =>
        this.env.DATABASE_DO.getByName(doNames.database(orgId, databaseId)).recordExternalAudit(entry),
    });
    this.databases = new OrgDatabasesStore({
      sql: ctx.storage.sql,
      transactionSync: (fn) => ctx.storage.transactionSync(fn),
      slugs: this.slugs,
      folders: this.folders,
      teams: this.teams,
      quotas: this.quotas,
      oauth: this.oauth,
      templates: this.templates,
      audit: this.audit,
      getMetaOrNull: () => this.getMetaOrNull(),
      getMetaOrThrow: () => this.getMetaOrThrow(),
      billingMetaSync: () => this.billingMetaSync(),
      getOrgThemeVersionSync: () => this.getOrgThemeVersionSync(),
      siteSubdomainBase: () => normalizeSubdomainBase(this.env.SITE_SUBDOMAIN_BASE),
      fallbackActor: (ownerId, actorAgent) => this.fallbackActor(ownerId, actorAgent),
      clearConnectionGrantsSync: (databaseId) => this.clearConnectionGrantsSync(databaseId),
      deleteSitePreviewObject: (objectKey) => this.deleteSitePreviewObject(objectKey),
      getDatabaseImportState: (orgId, databaseId, token) =>
        this.env.DATABASE_DO.getByName(doNames.database(orgId, databaseId)).importState(token),
      cancelDatabaseImport: (orgId, databaseId, token) =>
        this.env.DATABASE_DO.getByName(doNames.database(orgId, databaseId)).cancelImport(token),
      initializeDatabase: (orgId, databaseId, input) =>
        this.env.DATABASE_DO.getByName(doNames.database(orgId, databaseId)).initialize(input),
      purgeDatabaseData: (orgId, databaseId) =>
        this.env.DATABASE_DO.getByName(doNames.database(orgId, databaseId)).purgeAllData(),
      setDatabaseName: (orgId, databaseId, name, actor) =>
        this.env.DATABASE_DO.getByName(doNames.database(orgId, databaseId)).setName(name, actor),
      recordDatabaseExternalAudit: (orgId, databaseId, entry) =>
        this.env.DATABASE_DO.getByName(doNames.database(orgId, databaseId)).recordExternalAudit(entry),
      reportDatabaseActivity: (input) => reportDatabaseActivity(this.env, input),
    });
    setUpDurableObject(ctx, async () => {
      ctx.storage.sql.exec(CONNECTION_TABLES);
      // One transaction, so the one-time renames and their data rewrite land together.
      this.ctx.storage.transactionSync(() => {
        ctx.storage.sql.exec(TEAM_TABLES_SQL);
        ctx.storage.sql.exec(SLUG_TABLES_SQL);
        ctx.storage.sql.exec(FOLDER_TABLES_SQL);
        ctx.storage.sql.exec(QUOTA_TABLES_SQL);
        ctx.storage.sql.exec(OAUTH_TABLES_SQL);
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

          ${DATABASES_TABLES_SQL}

          ${TEMPLATES_TABLE_SQL}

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
          ...DATABASE_COLUMN_MIGRATIONS,
          ...SITE_COLUMN_MIGRATIONS,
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
    this.oauth.migrateTenantScopesSync();
    this.quotas.migrateTenantRollupBucketSync();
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
    return this.quotas.rolloverIfNeededSync(this.getMetaOrThrow());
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

  private clearConnectionGrantsSync(databaseId: string): void {
    this.ctx.storage.sql.exec("DELETE FROM _connection_grants WHERE db = ?", databaseId);
    this.ctx.storage.sql.exec("DELETE FROM _conn_viewer_resources WHERE database_id = ?", databaseId);
    this.ctx.storage.sql.exec("DELETE FROM _conn_access_requests WHERE database_id = ?", databaseId);
  }

  async clearConnectionGrants(databaseId: string) {
    this.ctx.storage.transactionSync(() => this.clearConnectionGrantsSync(databaseId));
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

  async removeGrantResource(
    auth: AuthContext,
    input: {
      connectionName: string;
      databaseId: string;
      alias?: string;
      kind: string;
      resourceId: string;
    },
    actor?: AuditActor,
  ): Promise<GrantedResource[]> {
    return this.directory(auth).removeGrantResource(auth, input, () => {
      this.audit.recordSync({
        action: "connection.manage",
        resourceType: "api",
        resourceId: input.connectionName,
        actor: actor ?? { id: auth.uid, type: "user", source: "api" },
        details: {
          action: "remove_resource",
          db: input.databaseId,
          ...(input.alias ? { alias: input.alias } : {}),
          kind: input.kind,
          resourceId: input.resourceId,
        },
      });
    });
  }

  async findMaintainedGrantConsumer(
    auth: AuthContext,
    databaseId: string,
    alias: string,
  ): Promise<MaintainedGrantConsumer | null> {
    if (auth.orgId !== this.getMetaOrThrow().org_id) return null;
    return this.connectionStore().findMaintainedGrantConsumer(auth, databaseId, alias);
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

  async removeViewerResource(
    auth: AuthContext,
    input: {
      connectionName: string;
      databaseId: string;
      principalId: string;
      alias?: string;
      kind: string;
      resourceId: string;
    },
  ): Promise<{ viewerResources: GrantedResource[]; resources: GrantedResource[] }> {
    return this.directory(auth).removeViewerResource(auth, input);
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

  /**
   * Delete a site preview object (best effort: a leftover preview is replaced or deleted later).
   * Only this organization's records name it, and a database rollback does not restore those.
   */
  private async deleteSitePreviewObject(objectKey: string): Promise<void> {
    await assetStore(this.env)
      .delete([objectKey])
      .catch((err: unknown) => console.error("Could not delete a site preview.", err));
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
    return this.databases.getDatabaseSlugContext(databaseId);
  }

  async setDatabaseSlug(
    databaseId: string,
    rawSlug: string,
    opts?: {
      actor?: AuditActor | null;
    },
  ): Promise<{ databaseId: string; slug: string; orgSlug: string | null; database: DatabaseMeta }> {
    return this.databases.setDatabaseSlug(databaseId, rawSlug, opts);
  }

  async getOverview(caller: Pick<AuthContext, "uid" | "member" | "isGuest">): Promise<OrgOverview> {
    return this.databases.getOverview(caller);
  }

  /** Only for platform administration after its independent superadmin check. */
  async getInternalOverview(): Promise<OrgOverview> {
    return this.databases.getInternalOverview();
  }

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
    return this.databases.createDatabase(input);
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
    return this.databases.provisionDatabase(input);
  }

  /** Record a database edit timestamp and summary for org-wide "Recently edited" views. */
  async touchDatabaseActivity(input: {
    databaseId: string;
    updatedAt?: string;
    actor?: AuditActor | null;
    summary?: string | null;
  }): Promise<void> {
    return this.databases.touchDatabaseActivity(input);
  }

  async getDatabaseMeta(databaseId: string): Promise<DatabaseMeta | null> {
    return this.databases.getDatabaseMeta(databaseId);
  }

  /** Update a database's cached hosted-site status when its `flamingo:pages` collection changes. */
  async setDatabaseSiteInfo(input: {
    databaseId: string;
    hasSite: boolean;
    siteRoute: string | null;
    siteUpdatedAt: string | null;
    siteRevision: string | null;
  }): Promise<void> {
    return this.templates.setDatabaseSiteInfo(input);
  }

  /** Clear cached site metadata so the next read lazily re-syncs from DatabaseDO (e.g. after PITR restore). */
  async resetDatabaseSiteInfo(databaseId: string): Promise<void> {
    return this.templates.resetDatabaseSiteInfo(databaseId);
  }

  async getDatabaseSitePreviewState(databaseId: string): Promise<DatabaseSitePreviewState | null> {
    return this.templates.getDatabaseSitePreviewState(databaseId);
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
    return this.templates.setDatabaseSitePreview(input);
  }

  /** Mark a copy complete (only the provisioning that started it can). */
  async finishImport(databaseId: string, importToken: string): Promise<void> {
    return this.databases.finishImport(databaseId, importToken);
  }

  /**
   * Remove a database whose copy failed: only if it is still that copy here and the
   * database itself agrees to cancel it (if it completed and opened, it is kept).
   */
  async abortImport(databaseId: string, importToken: string): Promise<void> {
    return this.databases.abortImport(databaseId, importToken);
  }

  async deleteDatabase(input: {
    databaseId: string;
    confirmDatabaseId: string;
    actor?: AuditActor | null;
  }): Promise<{ deleted: true; databaseId: string }> {
    return this.databases.deleteDatabase(input);
  }

  async updateDatabase(input: {
    databaseId: string;
    name?: string;
    slug?: string;
    actor?: AuditActor | null;
  }): Promise<DatabaseMeta> {
    return this.databases.updateDatabase(input);
  }

  async renameDatabase(input: {
    databaseId: string;
    name: string;
    actor?: AuditActor | null;
  }): Promise<DatabaseMeta> {
    return this.databases.renameDatabase(input);
  }

  /* ----------------------------- Folders ----------------------------- */

  async getFolder(folderId: string): Promise<DatabaseFolder | null> {
    return this.folders.getFolder(folderId);
  }

  async listFolders(): Promise<DatabaseFolder[]> {
    return this.folders.listFolders();
  }

  async createFolder(input: { name: string; actor?: AuditActor | null }): Promise<DatabaseFolder> {
    return this.folders.createFolder(input);
  }

  async renameFolder(input: {
    folderId: string;
    name: string;
    actor?: AuditActor | null;
  }): Promise<DatabaseFolder> {
    return this.folders.renameFolder(input);
  }

  async deleteFolder(input: {
    folderId: string;
    actor?: AuditActor | null;
  }): Promise<{ deleted: true; folderId: string }> {
    return this.folders.deleteFolder(input);
  }

  async moveDatabase(input: {
    databaseId: string;
    folderId: string | null;
    actor?: AuditActor | null;
  }): Promise<DatabaseMeta> {
    return this.folders.moveDatabase(input);
  }

  async moveDatabases(input: {
    databaseIds: string[];
    folderId: string | null;
    actor?: AuditActor | null;
  }): Promise<{ moved: DatabaseMeta[]; folderId: string | null }> {
    return this.folders.moveDatabases(input);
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
    return this.templates.setDatabaseTemplate(databaseId, template, actor);
  }

  async getDatabaseTemplate(databaseId: string): Promise<DatabaseTemplateInfo | null> {
    return this.templates.getDatabaseTemplate(databaseId);
  }

  async listTemplates(): Promise<DatabaseTemplateInfo[]> {
    return this.templates.listTemplates();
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
    return this.oauth.registerAgent(input);
  }

  async issueApiKey(input: {
    principalId: string;
    principalType: PrincipalType;
    scopes: string[];
    databaseId?: string;
    actor?: AuditActor | null;
  }): Promise<{ keyId: string; apiKey: string }> {
    return this.oauth.issueApiKey(input);
  }

  async verifyApiKey(keyId: string, secret: string): Promise<VerifiedCredential | null> {
    return this.oauth.verifyApiKey(keyId, secret);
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
    return this.oauth.exchangeAgentClientCredentials(input);
  }

  /** Issue an OAuth 2.1 access token for an authenticated human user (interactive MCP PKCE flow). */
  async issueUserOAuthToken(input: {
    userId: string;
    scopes: string[];
    databaseId?: string;
    sessionId?: string;
    ttlSeconds?: number;
  }): Promise<{ access_token: string; token_type: "Bearer"; expires_in: number; scope: string }> {
    return this.oauth.issueUserOAuthToken(input);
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
    return this.oauth.registerOAuthClient(input);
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
    return this.oauth.createAuthorizationCode(input);
  }

  /** Exchange a single-use PKCE S256 authorization code for an OAuth 2.1 bearer token. */
  async exchangeAuthorizationCode(input: {
    code: string;
    clientId: string;
    redirectUri: string;
    codeVerifier: string;
    ttlSeconds?: number;
  }): Promise<{ access_token: string; token_type: "Bearer"; expires_in: number; scope: string }> {
    return this.oauth.exchangeAuthorizationCode(input);
  }

  async verifyOAuthToken(token: string): Promise<VerifiedCredential | null> {
    return this.oauth.verifyOAuthToken(token);
  }

  async addOidcProvider(config: OidcProviderConfig): Promise<OidcProviderConfig> {
    return this.oauth.addOidcProvider(config);
  }

  async getOidcProviders(): Promise<OidcProviderConfig[]> {
    return this.oauth.getOidcProviders();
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
    return this.quotas.leaseQuota(input);
  }

  /** Idempotent ingestion of batched UsageEvents flushed from DatabaseDOs. */
  async ingestUsageBatch(events: UsageEvent[]): Promise<{ ingested: number }> {
    return this.quotas.reportUsage(events);
  }

  async getUsageReport(input?: { databaseId?: string }): Promise<UsageReport> {
    return this.quotas.getUsageSummary(input);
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
             ops_limit = MAX(ops_limit, ?),
             storage_limit_bytes = MAX(storage_limit_bytes, ?),
             name = ?
         WHERE org_id = ? AND temporary = 1`,
        PROMOTED_TEMPORARY_OPS_LIMIT,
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
      this.quotas.rolloverIfInitializedSync();
      this.oauth.pruneExpiredSync(now);
    });
    await this.teams.flush();
    const nextTemp = await this.handleTemporaryExpiry(now);
    if (nextTemp !== null) await this.scheduleAlarm(Math.max(nextTemp, Date.now()));
  }
}

preserveFlamingoErrors(OrgDO);
