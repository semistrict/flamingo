import {
  ConnectionStore,
  CONNECTION_TABLES,
  connectionKeys,
  type Change,
  type ConnectionConsumerInspection,
  type Consumer,
  type MaintainedGrantConsumer,
} from "./connections.ts";
import {
  CONN_ACCESS_REQUESTS_TABLE_SQL,
  migrateLegacyConnectionGrantsSync,
  OrgConnectionsFacade,
  type ApproveConnectionGrantResult,
  type RequestConnectionAccessInput,
} from "./org-connections.ts";
import {
  DATABASE_COLUMN_MIGRATIONS,
  DATABASES_TABLES_SQL,
  OrgDatabasesStore,
} from "./org-databases.ts";
import {
  ORG_META_COLUMN_MIGRATIONS,
  ORG_META_TABLE_SQL,
  OrgLifecycleStore,
  type InitOrgInput,
  type InitOrgResult,
  type SetOrgSlugResult,
} from "./org-lifecycle.ts";
import {
  OrgTemplatesStore,
  SITE_COLUMN_MIGRATIONS,
  TEMPLATES_TABLE_SQL,
  type DatabaseSitePreviewState,
} from "./org-templates.ts";
import { ORG_THEME_TABLE_SQL, OrgThemeStore } from "./org-theme.ts";
import { FOLDER_TABLES_SQL, OrgFoldersStore } from "./org-folders.ts";
import { OAUTH_COLUMN_MIGRATIONS, OAUTH_TABLES_SQL, OrgOAuthStore, type VerifiedCredential } from "./org-oauth.ts";
import type { CreateDeviceLoginInput } from "./org-oauth/types.ts";
import { OrgQuotaStore, QUOTA_TABLES_SQL, type QuotaUsageEvent } from "./org-quota.ts";
import { OrgSlugStore, SLUG_TABLES_SQL, type ResolvedDatabaseSlug } from "./org-slugs.ts";
import { OrgTeamStore, TEAM_TABLES_SQL, type TeamMemberInput } from "./org-teams.ts";
import type { AuthContext, TeamInput } from "@flamingo/protocol";
import {
  monotonicIdFactory,
  doNames,
  FlamingoError,
  type ActorAgentContext,
  type AuditActor,
  type AuditLogQueryInput,
  type AuditLogQueryResponse,
  type DeviceLoginTokenResponse,
  type DatabaseFolder,
  type DatabaseCopyOrigin,
  type DatabaseMeta,
  type DatabaseTemplateInfo,
  type FolderRoleGrant,
  type InheritedRoleGrant,
  type OidcProviderConfig,
  type OrgDefaultDbAccess,
  type OrgThemeInput,
  type OrgThemeRecord,
  type PrincipalType,
  type QuotaLease,
  type TemplateVisibility,
  type OrgOverview,
  type UsageReport,
} from "@flamingo/protocol";
import type { WorkerBindings } from "../env.ts";
import { assetStore } from "../asset-store.ts";
import { reportDatabaseActivity } from "../activity.ts";
import { checkBouncerOrgExists, isBouncerConfigured, listBouncerOrgMembersAsApp } from "../bouncer.ts";
import { normalizeSubdomainBase } from "../lib/site-url.ts";
import { canonicalWorkloadIssuer, mintWorkloadToken } from "../workload-identity.ts";
import { FlamingoDurableObject } from "./durable-object.ts";
import { preserveFlamingoErrors, setUpDurableObject } from "./entry-points.ts";
import { addMissingColumns, renameTable } from "./sql-schema.ts";
import { AuditLogStore, orgAuditColumns, ORG_AUDIT_SQL } from "./audit-log.ts";
import {
  OrgEventHub,
  type OrgChangeArea,
  type OrgWatchInput,
  type OrgWatchResult,
} from "./org-events.ts";

/** Audit entries written in the same millisecond keep their order. */
const createAuditId = monotonicIdFactory("audit");

export type {
  DatabaseSitePreviewState,
  OrgChangeArea,
  OrgWatchInput,
  OrgWatchResult,
  VerifiedCredential,
};

/**
 * Per-Org SQLite Durable Object (`tnt:<orgId>`).
 * Owns database catalog, registered Agents, prefix-routed API keys, OAuth 2.1 tokens,
 * OIDC IdP configs, org-wide quota leasing to DatabaseDOs, and immutable usage ledger.
 */
export class OrgDO extends FlamingoDurableObject {
  private readonly events = new OrgEventHub();
  private readonly audit: AuditLogStore;
  private readonly teams: OrgTeamStore;
  private readonly slugs: OrgSlugStore;
  private readonly folders: OrgFoldersStore;
  private readonly quotas: OrgQuotaStore;
  private readonly oauth: OrgOAuthStore;
  private readonly theme: OrgThemeStore;
  private readonly connections: OrgConnectionsFacade;
  private readonly lifecycle: OrgLifecycleStore;
  private readonly templates: OrgTemplatesStore;
  private readonly databases: OrgDatabasesStore;

  constructor(ctx: DurableObjectState, bindings: WorkerBindings) {
    super(ctx, bindings);
    this.lifecycle = new OrgLifecycleStore({
      sql: ctx.storage.sql,
      transactionSync: (fn) => ctx.storage.transactionSync(fn),
      getAlarm: () => ctx.storage.getAlarm(),
      setAlarm: (at) => ctx.storage.setAlarm(at),
      rolloverQuotaIfInitializedSync: () => this.quotas.rolloverIfInitializedSync(),
      pruneExpiredOAuthSync: (now) => this.oauth.pruneExpiredSync(now),
      flushTeams: () => this.teams.flush(),
      flushInheritedRoles: async () => {
        await this.folders.drainInheritedRoleSyncOutbox();
      },
      deleteDatabase: (input) => this.deleteDatabase(input),
      recordAuditSync: (entry) => this.audit.recordSync(entry),
      fallbackActor: (ownerId) => this.fallbackActor(ownerId),
      enqueueAllDatabasesInheritedRoleSyncSync: (nowMs) =>
        this.folders.enqueueAllDatabasesInheritedRoleSyncSync(nowMs),
      dispatchInheritedRoleSync: (enqueuedCount) =>
        this.folders.dispatchInheritedRoleSync(enqueuedCount),
      hasBouncerOriginSeed: () => isBouncerConfigured(this.env),
      checkBouncerOrgExists: (origin, bouncerOrgId) => checkBouncerOrgExists(this.env, origin, bouncerOrgId),
    });
    this.teams = new OrgTeamStore(ctx.storage.sql, {
      transaction: (fn) => ctx.storage.transactionSync(fn),
      scheduleRetry: () => this.lifecycle.scheduleAlarm(Date.now() + 30_000),
      syncMember: (uid, teams, revision) => this.env.MEMBER_DO
        .getByName(doNames.member(this.lifecycle.getMetaOrThrow().org_id, uid)).syncTeams(teams, revision),
      revoke: (db, team) => this.env.DATABASE_DO
        .getByName(doNames.database(this.lifecycle.getMetaOrThrow().org_id, db)).revokeDeletedTeam(team),
      onTeamDeletedSync: (teamId) => {
        this.folders.revokeDeletedTeamSync(teamId);
      },
    });
    this.slugs = new OrgSlugStore(ctx.storage.sql);
    this.audit = new AuditLogStore(ctx.storage.sql, createAuditId, orgAuditColumns);
    this.folders = new OrgFoldersStore({
      sql: ctx.storage.sql,
      transaction: (fn) => ctx.storage.transactionSync(fn),
      getOrgId: () => this.lifecycle.getMetaOrThrow().org_id,
      getDefaultDbAccessSync: () => this.lifecycle.getDefaultDbAccessSync(),
      getInheritedAccessGenSync: () => this.lifecycle.getInheritedAccessGenSync(),
      bumpInheritedAccessGenSync: () => this.lifecycle.bumpInheritedAccessGenSync(),
      scheduleAlarm: (at) => this.lifecycle.scheduleAlarm(at),
      resolveTeamSlugSync: (slug) => this.teams.resolve(slug),
      fallbackActor: (ownerId) => this.fallbackActor(ownerId),
      getDatabaseMetaSync: (databaseId) => this.databases.getDatabaseMetaSync(databaseId),
      recordAuditSync: (entry) => this.audit.recordSync(entry),
      syncDatabaseInheritedRoles: (orgId, databaseId, grants, generation) =>
        this.env.DATABASE_DO.getByName(doNames.database(orgId, databaseId)).syncInheritedRoles(grants, generation),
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
      getQuotaMetaOrNull: () => this.lifecycle.getMetaOrNull(),
      getQuotaMetaOrThrow: () => this.lifecycle.getMetaOrThrow(),
    });
    this.oauth = new OrgOAuthStore({
      sql: ctx.storage.sql,
      transactionSync: (fn) => ctx.storage.transactionSync(fn),
      getOrgId: () => this.lifecycle.getMetaOrThrow().org_id,
      fallbackActor: (ownerId) => this.fallbackActor(ownerId),
      recordAuditSync: (entry) => this.audit.recordSync(entry),
      upsertAgentMember: (input) =>
        this.env.MEMBER_DO.getByName(doNames.member(input.orgId, input.principalId)).upsertMember(input),
    });
    this.theme = new OrgThemeStore({
      sql: ctx.storage.sql,
      transactionSync: (fn) => ctx.storage.transactionSync(fn),
      audit: this.audit,
      getMetaOrThrow: () => this.lifecycle.getMetaOrThrow(),
      fallbackActor: (ownerId) => this.fallbackActor(ownerId),
    });
    this.connections = new OrgConnectionsFacade({
      sql: ctx.storage.sql,
      transactionSync: (fn) => ctx.storage.transactionSync(fn),
      audit: this.audit,
      getMetaOrNull: () => this.lifecycle.getMetaOrNull(),
      getMetaOrThrow: () => this.lifecycle.getMetaOrThrow(),
      createConnectionStore: (orgId, issuer) =>
        new ConnectionStore(ctx.storage, connectionKeys(ctx.storage, this.env, orgId), {
          orgId,
          issuer,
          mintToken: (input) => mintWorkloadToken(this.env, input),
        }),
      resolveWorkloadIssuer: (appOrigin, requestOrigin) => canonicalWorkloadIssuer(this.env, appOrigin, requestOrigin),
      publicOrigin: () => this.env.PUBLIC_ORIGIN,
      getMember: (orgId, uid) => this.env.MEMBER_DO.getByName(doNames.member(orgId, uid)).getMember(),
      listBouncerOrgMembers: (origin, bouncerOrgId) => listBouncerOrgMembersAsApp(this.env, origin, bouncerOrgId),
      appendMemberInboxEvent: (orgId, uid, event) =>
        this.env.MEMBER_DO.getByName(doNames.member(orgId, uid)).appendInboxEvent(event),
    });
    this.templates = new OrgTemplatesStore({
      sql: ctx.storage.sql,
      transactionSync: (fn) => ctx.storage.transactionSync(fn),
      audit: this.audit,
      getMetaOrNull: () => this.lifecycle.getMetaOrNull(),
      getMetaOrThrow: () => this.lifecycle.getMetaOrThrow(),
      getOrgThemeState: () => this.theme.getOrgThemeState(),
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
      getMetaOrNull: () => this.lifecycle.getMetaOrNull(),
      getMetaOrThrow: () => this.lifecycle.getMetaOrThrow(),
      billingMetaSync: () => this.billingMetaSync(),
      getOrgThemeVersionSync: () => this.theme.getOrgThemeVersionSync(),
      getDefaultDbAccessSync: () => this.lifecycle.getDefaultDbAccessSync(),
      getEventCursor: () => this.events.cursor(),
      siteSubdomainBase: () => normalizeSubdomainBase(this.env.SITE_SUBDOMAIN_BASE),
      fallbackActor: (ownerId, actorAgent) => this.fallbackActor(ownerId, actorAgent),
      clearConnectionGrantsSync: (databaseId) => this.connections.clearConnectionGrantsSync(databaseId),
      deleteSitePreviewObject: (objectKey) => this.deleteSitePreviewObject(objectKey),
      getDatabaseImportState: (orgId, databaseId, token) =>
        this.env.DATABASE_DO.getByName(doNames.database(orgId, databaseId)).importState(token),
      cancelDatabaseImport: (orgId, databaseId, token) =>
        this.env.DATABASE_DO.getByName(doNames.database(orgId, databaseId)).cancelImport(token),
      initializeDatabase: (orgId, databaseId, input) =>
        this.env.DATABASE_DO.getByName(doNames.database(orgId, databaseId)).initialize(input),
      syncDatabaseInheritedRoles: (_orgId, databaseId) =>
        this.folders.syncDatabaseNowOrRetry(databaseId),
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
          ${ORG_META_TABLE_SQL}
          ${DATABASES_TABLES_SQL}
          ${TEMPLATES_TABLE_SQL}
          ${ORG_THEME_TABLE_SQL}
          ${ORG_AUDIT_SQL}
          ${CONN_ACCESS_REQUESTS_TABLE_SQL}
        `);
        // `import_token`: set while a copy fills the database; NULL once it is ready.
        addMissingColumns(this.ctx.storage.sql, [
          ...ORG_META_COLUMN_MIGRATIONS,
          ...DATABASE_COLUMN_MIGRATIONS,
          ...SITE_COLUMN_MIGRATIONS,
          ...OAUTH_COLUMN_MIGRATIONS,
        ]);
        migrateLegacyConnectionGrantsSync(this.ctx.storage.sql);
        if (renamedFromTenant) this.migrateTenantNamedDataSync();
        this.slugs.backfillMissingSync();
      });
      if (this.teams.hasPendingSync()) await this.lifecycle.scheduleAlarm(Date.now() + 30_000);
      if (this.folders.hasPendingInheritedRoleSync()) await this.lifecycle.scheduleAlarm(Date.now());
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

  /** Called inside the transaction reading or changing the current month's counters. */
  private billingMetaSync() {
    return this.quotas.rolloverIfNeededSync(this.lifecycle.getMetaOrThrow());
  }

  /** Long-poll watcher for live org-scoped change notifications (zero SQLite reads while idle). */
  async watchOrgChanges(input?: OrgWatchInput): Promise<OrgWatchResult> {
    return this.events.watch(input);
  }

  async getWorkloadIdentityIssuer(requestOrigin?: string): Promise<string | null> {
    return this.connections.getWorkloadIdentityIssuer(requestOrigin);
  }

  async listConnections(auth: AuthContext, origin?: string) {
    return this.connections.listConnections(auth, origin);
  }

  async accountGrant(auth: AuthContext, name: string, databaseId: string, alias: string) {
    return this.connections.accountGrant(auth, name, databaseId, alias);
  }

  async pendingConnections(auth: AuthContext, consumers: Consumer[]) {
    return this.connections.pendingConnections(auth, consumers);
  }

  async changeConnection(auth: AuthContext, name: string, revision: string, change: Change, actor?: AuditActor) {
    const res = await this.connections.changeConnection(auth, name, revision, change, actor);
    this.events.emit(["connections", "audit"]);
    return res;
  }

  async canConnect(auth: AuthContext, consumer: Consumer) {
    return this.connections.canConnect(auth, consumer);
  }

  async resolveConnection(consumer: Consumer, auth: AuthContext) {
    return this.connections.resolveConnection(consumer, auth);
  }

  async testConnectionCredential(auth: AuthContext, name: string, revision?: string) {
    return this.connections.testConnectionCredential(auth, name, revision);
  }

  async testConnectionClientToken(auth: AuthContext, name: string, revision?: string, forceRefresh = false) {
    return this.connections.testConnectionClientToken(auth, name, revision, forceRefresh);
  }

  async testConnectionAwsCredentials(auth: AuthContext, name: string, revision?: string, origin?: string) {
    return this.connections.testConnectionAwsCredentials(auth, name, revision, origin);
  }

  async connectionCredential(consumer: Consumer, auth: AuthContext, key: string, revision: string) {
    return this.connections.connectionCredential(consumer, auth, key, revision);
  }

  async connectionClientToken(
    consumer: Consumer,
    auth: AuthContext,
    key: string,
    revision: string,
    scopes: readonly string[],
    forceRefresh = false,
  ) {
    return this.connections.connectionClientToken(consumer, auth, key, revision, scopes, forceRefresh);
  }

  async connectionAwsCredentials(consumer: Consumer, auth: AuthContext, key: string, revision: string, origin?: string) {
    return this.connections.connectionAwsCredentials(consumer, auth, key, revision, origin);
  }

  async clearConnectionGrants(databaseId: string) {
    const res = await this.connections.clearConnectionGrants(databaseId);
    this.events.emit(["connections", "audit"]);
    return res;
  }

  async inspectConnectionsForConsumers(
    consumers: Consumer[],
    auth: AuthContext,
  ): Promise<ConnectionConsumerInspection[]> {
    return this.connections.inspectConnectionsForConsumers(consumers, auth);
  }

  async findMaintainedGrantConsumer(
    auth: AuthContext,
    databaseId: string,
    alias: string,
  ): Promise<MaintainedGrantConsumer | null> {
    return this.connections.findMaintainedGrantConsumer(auth, databaseId, alias);
  }

  async approveConnectionGrant(
    auth: AuthContext,
    input: { consumer: Consumer; automated?: boolean },
    actor?: AuditActor,
  ): Promise<ApproveConnectionGrantResult> {
    const res = await this.connections.approveConnectionGrant(auth, input, actor);
    this.events.emit(["connections", "audit"]);
    return res;
  }

  async requestConnectionAccess(
    auth: AuthContext,
    input: RequestConnectionAccessInput,
  ): Promise<{ notifiedCount: number; rateLimited?: boolean }> {
    return this.connections.requestConnectionAccess(auth, input);
  }

  async initOrg(input: InitOrgInput): Promise<InitOrgResult> {
    return this.lifecycle.initOrg(input);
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
    this.lifecycle.getMetaOrThrow();
    const team = this.teams.create(input);
    this.events.emit(["teams", "audit"]);
    return team;
  }

  async listTeams() { return this.teams.list(); }
  async memberTeams(userId: string) { return this.teams.summaries(userId); }
  async memberTeamsBatch(userIds: string[]) { return this.teams.memberTeamsBatch(userIds); }
  async getTeam(teamId: string) { return this.teams.get(teamId); }
  async resolveTeamSlug(slug: string) { return this.teams.resolve(slug); }

  async updateTeam(input: Partial<TeamInput> & { teamId: string }) {
    const team = await this.teams.update(input);
    this.events.emit(["teams", "audit"]);
    return team;
  }

  async deleteTeam(teamId: string) {
    let deleted: { deleted: true; teamId: string };
    try {
      deleted = await this.teams.delete(teamId);
    } finally {
      const pendingCount = this.ctx.storage.sql
        .exec<{ c: number }>("SELECT COUNT(*) AS c FROM _inherited_role_sync_outbox")
        .toArray()[0]?.c ?? 0;
      if (pendingCount > 0) {
        await this.folders.dispatchInheritedRoleSync(pendingCount).catch(() => {});
      }
    }
    this.events.emit(["teams", "folders", "audit"]);
    return deleted;
  }

  async addTeamMember(input: Omit<TeamMemberInput, "role"> & { role?: TeamMemberInput["role"] }) {
    const orgId = this.lifecycle.getMetaOrThrow().org_id;
    const member = await this.env.MEMBER_DO.getByName(doNames.member(orgId, input.userId)).getMember();
    if (member?.principalType !== "user" || member.orgId !== orgId || member.principalId !== input.userId) {
      throw new FlamingoError("NOT_FOUND", "Choose an existing user in this organization.");
    }
    const res = await this.teams.changeMember({ ...input, role: input.role ?? "member" }, "add");
    this.events.emit(["teams", "audit"]);
    return res;
  }

  async setTeamMemberRole(input: TeamMemberInput) {
    const res = await this.teams.changeMember(input, "set_role");
    this.events.emit(["teams", "audit"]);
    return res;
  }

  async removeTeamMember(input: Omit<TeamMemberInput, "role">) {
    await this.teams.changeMember(input, "remove");
    this.events.emit(["teams", "audit"]);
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
    return this.lifecycle.getMetaOrNull()?.org_slug ?? null;
  }

  /** Narrowly set or clear this org's cached Bouncer slug without promoting temporary orgs. */
  async setOrgSlug(
    slug: string | null,
    opts?: { onlyIfMissing?: boolean },
  ): Promise<SetOrgSlugResult> {
    const res = this.lifecycle.setOrgSlug(slug, opts);
    if (res.updated) this.events.emit(["databases", "audit"]);
    return res;
  }

  async resolveDatabaseSlug(slug: string): Promise<ResolvedDatabaseSlug | null> {
    if (!this.lifecycle.getMetaOrNull()) return null;
    return this.slugs.resolve(slug);
  }

  async getDatabaseSlug(databaseId: string): Promise<string | null> {
    if (!this.lifecycle.getMetaOrNull()) return null;
    return this.slugs.getForDatabase(databaseId);
  }

  async listDatabaseSlugAliases(databaseId: string): Promise<string[]> {
    if (!this.lifecycle.getMetaOrNull()) return [];
    return this.slugs.listAliasesForDatabase(databaseId);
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
    const res = await this.databases.setDatabaseSlug(databaseId, rawSlug, opts);
    this.events.emit(["databases", "audit"]);
    return res;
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
    const res = await this.databases.provisionDatabase(input);
    if (res.created) this.events.emit(["databases", "audit"]);
    return res;
  }

  /** Record a database edit timestamp and summary for org-wide "Recently edited" views. */
  async touchDatabaseActivity(input: {
    databaseId: string;
    updatedAt?: string;
    actor?: AuditActor | null;
    summary?: string | null;
  }): Promise<void> {
    await this.databases.touchDatabaseActivity(input);
    if (this.lifecycle.getMetaOrNull()) this.events.emit(["databases"]);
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
    await this.templates.setDatabaseSiteInfo(input);
    this.events.emit(["databases"]);
  }

  /** Clear cached site metadata so the next read lazily re-syncs from DatabaseDO (e.g. after PITR restore). */
  async resetDatabaseSiteInfo(databaseId: string): Promise<void> {
    await this.templates.resetDatabaseSiteInfo(databaseId);
    this.events.emit(["databases"]);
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
    await this.templates.setDatabaseSitePreview(input);
    this.events.emit(["databases"]);
  }

  /** Mark a copy complete (only the provisioning that started it can). */
  async finishImport(databaseId: string, importToken: string): Promise<void> {
    await this.databases.finishImport(databaseId, importToken);
    this.events.emit(["databases"]);
  }

  /**
   * Remove a database whose copy failed: only if it is still that copy here and the
   * database itself agrees to cancel it (if it completed and opened, it is kept).
   */
  async abortImport(databaseId: string, importToken: string): Promise<void> {
    await this.databases.abortImport(databaseId, importToken);
    this.events.emit(["databases", "audit"]);
  }

  async deleteDatabase(input: {
    databaseId: string;
    confirmDatabaseId: string;
    actor?: AuditActor | null;
  }): Promise<{ deleted: true; databaseId: string }> {
    const res = await this.databases.deleteDatabase(input);
    this.events.emit(["databases", "audit"]);
    return res;
  }

  async updateDatabase(input: {
    databaseId: string;
    name?: string;
    slug?: string;
    actor?: AuditActor | null;
  }): Promise<DatabaseMeta> {
    const res = await this.databases.updateDatabase(input);
    this.events.emit(["databases", "audit"]);
    return res;
  }

  async renameDatabase(input: {
    databaseId: string;
    name: string;
    actor?: AuditActor | null;
  }): Promise<DatabaseMeta> {
    return this.updateDatabase(input);
  }

  /* ----------------------------- Folders ----------------------------- */

  async getFolder(folderId: string): Promise<DatabaseFolder | null> {
    return this.folders.getFolder(folderId);
  }

  async listFolders(): Promise<DatabaseFolder[]> {
    return this.folders.listFolders();
  }

  async createFolder(input: { name: string; actor?: AuditActor | null }): Promise<DatabaseFolder> {
    const folder = this.folders.createFolder(input);
    this.events.emit(["folders", "audit"]);
    return folder;
  }

  async renameFolder(input: {
    folderId: string;
    name: string;
    actor?: AuditActor | null;
  }): Promise<DatabaseFolder> {
    const folder = await this.folders.renameFolder(input);
    this.events.emit(["folders", "audit"]);
    return folder;
  }

  async deleteFolder(input: {
    folderId: string;
    actor?: AuditActor | null;
  }): Promise<{ deleted: true; folderId: string }> {
    const res = await this.folders.deleteFolder(input);
    this.events.emit(["folders", "databases", "audit"]);
    return res;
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
    const res = await this.folders.moveDatabases(input);
    this.events.emit(["databases", "folders", "audit"]);
    return res;
  }

  async listFolderRoles(folderId: string): Promise<FolderRoleGrant[]> {
    return this.folders.listFolderRoles(folderId);
  }

  async setFolderRole(input: {
    folderId: string;
    principalId: string;
    roles: string[];
    actor?: AuditActor | null;
  }): Promise<{ folderId: string; principalId: string; roles: string[] }> {
    const res = await this.folders.setFolderRole(input);
    this.events.emit(["folders", "audit"]);
    return res;
  }

  async getInheritedRolesForDatabase(
    databaseId: string,
  ): Promise<{ generation: number; grants: InheritedRoleGrant[] }> {
    return this.folders.getInheritedRolesForDatabaseSync(databaseId);
  }

  async getDefaultDbAccess(): Promise<OrgDefaultDbAccess> {
    return this.lifecycle.getDefaultDbAccessSync();
  }

  async setDefaultDbAccess(
    level: OrgDefaultDbAccess,
    actor?: AuditActor | null,
  ): Promise<{ defaultDbAccess: OrgDefaultDbAccess }> {
    const res = await this.lifecycle.setDefaultDbAccess(level, actor);
    this.events.emit(["access", "audit"]);
    return res;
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
    const meta = this.lifecycle.getMetaOrThrow();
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
    const res = await this.templates.setDatabaseTemplate(databaseId, template, actor);
    this.events.emit(["databases", "audit"]);
    return res;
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
    const res = await this.oauth.registerAgent(input);
    this.events.emit(["audit"]);
    return res;
  }

  async issueApiKey(input: {
    principalId: string;
    principalType: PrincipalType;
    scopes: string[];
    databaseId?: string;
    actor?: AuditActor | null;
  }): Promise<{ keyId: string; apiKey: string }> {
    const res = await this.oauth.issueApiKey(input);
    this.events.emit(["audit"]);
    return res;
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

  /** Public OAuth client metadata (name, redirect URIs, scope) for the consent page. */
  async getOAuthClientPublicInfo(clientId: string): Promise<{
    clientId: string;
    clientName: string;
    redirectUris: string[];
    scope: string;
  } | null> {
    return this.oauth.getOAuthClientPublicInfo(clientId);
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

  /** Sign a device in as the user who approved it, and return its first tokens. */
  async createDeviceLogin(input: CreateDeviceLoginInput): Promise<DeviceLoginTokenResponse> {
    const tokens = await this.oauth.createDeviceLogin(input);
    this.events.emit(["audit"]);
    return tokens;
  }

  /** Exchange a device login's refresh token for new tokens; reusing an old one ends the login. */
  async refreshDeviceLogin(refreshToken: string): Promise<DeviceLoginTokenResponse> {
    return this.oauth.refreshDeviceLogin(refreshToken);
  }

  /** Sign a device out, given its refresh token. */
  async revokeDeviceLogin(refreshToken: string): Promise<void> {
    await this.oauth.revokeDeviceLogin(refreshToken);
    this.events.emit(["audit"]);
  }

  async verifyOAuthToken(token: string): Promise<VerifiedCredential | null> {
    return this.oauth.verifyOAuthToken(token);
  }

  async addOidcProvider(config: OidcProviderConfig): Promise<OidcProviderConfig> {
    const res = await this.oauth.addOidcProvider(config);
    this.events.emit(["audit"]);
    return res;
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
    minOps?: number;
    requestedStorageBytes?: number;
    minStorageBytes?: number;
  }): Promise<QuotaLease> {
    return this.quotas.leaseQuota(input);
  }

  /** Idempotent ingestion of batched usage and ops/storage lease-return events flushed from DatabaseDOs. */
  async ingestUsageBatch(events: QuotaUsageEvent[]): Promise<{ ingested: number }> {
    return this.quotas.reportUsage(events);
  }

  async getUsageReport(input?: { databaseId?: string }): Promise<UsageReport> {
    return this.quotas.getUsageSummary(input);
  }

  /* ----------------------------- Organization Theme ----------------------------- */

  async getOrgThemeState(): Promise<{ record: OrgThemeRecord | null; version: number }> {
    return this.theme.getOrgThemeState();
  }

  async getOrgTheme(): Promise<OrgThemeRecord | null> {
    return this.theme.getOrgTheme();
  }

  async setOrgTheme(
    input: OrgThemeInput | null,
    updatedBy: string | null,
    actor?: AuditActor | null,
  ): Promise<{ record: OrgThemeRecord | null; version: number }> {
    const res = await this.theme.setOrgTheme(input, updatedBy, actor);
    this.events.emit(["theme", "audit"]);
    return res;
  }

  async alarm(): Promise<void> {
    return this.lifecycle.alarm();
  }
}

preserveFlamingoErrors(OrgDO);
