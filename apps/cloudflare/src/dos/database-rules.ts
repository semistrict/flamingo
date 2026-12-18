import {
  extensionIdFromPath,
  FlamingoError,
  parseDocumentPath,
  RESERVED_APIS_COLLECTION,
  RESERVED_BINDINGS_COLLECTION,
  RulesTestInputSchema,
  slugifyMentionHandle,
  toFlamingoError,
  type ActiveRulesBundle,
  type ActorAgentContext,
  type AuditActor,
  type AuthContext,
  type DatabaseAgentInfo,
  type DatabaseRulesBundle,
  type InboxDetailValue,
  type InboxEventKind,
  type InstalledExtensionRecord,
  type RecordEnvelope,
  type RulesApplyResult,
  type RulesPlanResult,
  type RulesTestInput,
  type RulesTestResult,
  type SecurityAuditReport,
} from "@flamingo/protocol";
import {
  compileExtensionRules,
  DatabaseRules,
  defaultRulesBundle,
  isDatabaseOwner,
  prepareRulesBundle,
  runSecurityAudit,
  sha256Hex,
  type CompiledRules,
  type PreparedRulesBundle,
} from "@flamingo/core";
import type { AuditLogStore } from "./audit-log.ts";
import { indexSignature } from "./database-indexes.ts";
import type { IndexRebuild } from "./index-rebuild.ts";

export const RULES_AND_ROLES_TABLES_SQL = `
  CREATE TABLE IF NOT EXISTS _db_roles (
    principal_id TEXT PRIMARY KEY,
    roles_json TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS _db_extensions (
    extension_id TEXT PRIMARY KEY,
    record_json TEXT NOT NULL,
    installed_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS _rules (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    bundle_json TEXT NOT NULL,
    version INTEGER NOT NULL DEFAULT 1,
    updated_at TEXT NOT NULL
  );
`;

/** Built-in collections only owners write or delete (what each holds, for messages). */
const OWNER_MANAGED_COLLECTIONS: ReadonlyMap<string, string> = new Map([
  [RESERVED_APIS_COLLECTION, "outside APIs"],
  [RESERVED_BINDINGS_COLLECTION, "bindings"],
]);

/** Stored form of a rules bundle: canonical source text plus index settings. */
export function serializeRulesBundle(bundle: PreparedRulesBundle): string {
  return JSON.stringify({
    rules: bundle.source,
    indexes: bundle.indexes,
    indexedFields: bundle.indexedFields,
    fullTextFields: bundle.fullTextFields,
    vectorFields: bundle.vectorFields,
  });
}

function formatDiagnostic(d: { message: string; line?: number; column?: number }): string {
  return d.line ? `${d.message} (line ${d.line}, column ${d.column})` : d.message;
}

export interface DatabaseRulesMeta {
  orgId: string;
  databaseId: string;
  name: string;
}

export interface DatabaseRulesActivityInput {
  kind: InboxEventKind;
  title: string;
  body?: string | null;
  href?: string | null;
  details?: Record<string, InboxDetailValue>;
  forceUnreadForUserIds?: string[];
  nowIso?: string;
}

export interface DatabaseRulesDependencies {
  /** Durable Object SQLite & transaction primitives only (never full ctx or DatabaseDO). */
  sql: SqlStorage;
  transactionSync<T>(fn: () => T): T;
  /** Database metadata key/value setter (`rules_version`). */
  meta: {
    set(key: string, value: string): void;
  };
  /** Index rebuild & audit log sub-stores. */
  indexRebuild: Pick<IndexRebuild, "resetSync">;
  audit: Pick<AuditLogStore, "recordSync">;
  /** Narrow DatabaseDO metadata, auth, idempotency, record lookup, org sync, and activity callbacks. */
  getMetaSync(): DatabaseRulesMeta | null;
  getMetaOrThrow(): DatabaseRulesMeta;
  assertOrg(auth: AuthContext): DatabaseRulesMeta;
  hydrateAuth(auth: AuthContext): AuthContext;
  actorFromAuth(auth: AuthContext): AuditActor;
  getRecordSync(docPath: string): RecordEnvelope | null;
  listAgentsSync(): DatabaseAgentInfo[];
  checkIdempotencySync<T>(auth: AuthContext, key: string, requestHash: string): T | null;
  saveIdempotencySync(auth: AuthContext, key: string, requestHash: string, response: unknown): void;
  startIndexRebuildSync(): void;
  scheduleRoleSync(runAt: number): void;
  listOrgExtensions(orgId: string): Promise<InstalledExtensionRecord[]>;
  replaceOrgDatabaseGrants(
    orgId: string,
    databaseId: string,
    grants: Array<{ principalId: string; roles: string[] }>,
  ): Promise<string[]>;
  resolveOrgTeamSlug(orgId: string, slug: string): Promise<string>;
  syncOrgDatabaseTeamRoles(orgId: string, databaseId: string, teamId: string, roles: string[]): Promise<void>;
  syncOrgDatabaseUserGrant(orgId: string, databaseId: string, userId: string, granted: boolean): Promise<void>;
  emitActivity(meta: DatabaseRulesMeta, auth: AuthContext, input: DatabaseRulesActivityInput): Promise<void>;
}

/**
 * Security Rules (`_rules`), database-scoped roles (`_db_roles`), installed extensions
 * (`_db_extensions`), rule evaluation helpers, rules plan/apply/test, and security audit
 * sub-store for `DatabaseDO`.
 */
export class DatabaseRulesStore {
  private cachedRules: { version: number; bundle: PreparedRulesBundle } | null = null;
  private cachedExtensionRules = new Map<string, { sha256: string; compiled: CompiledRules }>();
  private orgExtensionsCache: { loadedAt: number; records: InstalledExtensionRecord[] } | null = null;

  constructor(private readonly deps: DatabaseRulesDependencies) {}

  /* ----------------------------- Lifecycle & Migrations ----------------------------- */

  /** Seed initial owner role and default Security Rules inside `DatabaseDO.initialize`'s transaction. */
  initializeSync(ownerId: string | null, nowIso: string): void {
    if (ownerId) {
      this.deps.sql.exec(
        "INSERT OR REPLACE INTO _db_roles (principal_id, roles_json, updated_at) VALUES (?, ?, ?)",
        ownerId,
        JSON.stringify(["owner"]),
        nowIso,
      );
    }
    this.deps.sql.exec(
      "INSERT OR IGNORE INTO _rules (id, bundle_json, version, updated_at) VALUES (1, ?, 1, ?)",
      serializeRulesBundle(defaultRulesBundle()),
      nowIso,
    );
  }

  /** Clear role and rule rows and drop the cached compiled rules when purging the database. */
  purgeSync(): void {
    this.deps.sql.exec(`
      DELETE FROM _db_roles;
      DELETE FROM _rules;
    `);
    this.cachedRules = null;
  }

  /** Drop the in-memory compiled rules cache (e.g. after checkpoint restore or superadmin SQL). */
  invalidateCache(): void {
    this.cachedRules = null;
  }

  /**
   * `owner` is the one database role that manages a database. Earlier versions also had
   * `developer`, which granted exactly the same and came with it: whoever holds it holds `owner`
   * instead. Runs at schema setup, and after a checkpoint restore brings older rows back.
   */
  retireDeveloperRoleSync(): void {
    this.deps.sql.exec(`
      UPDATE _db_roles SET roles_json = (
        SELECT json_group_array(role) FROM (
          SELECT DISTINCT CASE value WHEN 'developer' THEN 'owner' ELSE value END AS role
          FROM json_each(_db_roles.roles_json)
        )
      )
      WHERE EXISTS (SELECT 1 FROM json_each(_db_roles.roles_json) WHERE value = 'developer')
    `);
  }

  /* ----------------------------- Installed Extensions ----------------------------- */

  async installExtension(
    auth: AuthContext,
    record: InstalledExtensionRecord,
  ): Promise<InstalledExtensionRecord> {
    this.deps.assertOrg(auth);
    this.assertOwner(auth, "install database extensions");
    const normalized: InstalledExtensionRecord = { ...record, scope: "database" };
    if (normalized.rules) {
      compileExtensionRules(normalized.id, normalized.rules);
    }
    this.deps.transactionSync(() => {
      this.deps.sql.exec(
        `INSERT INTO _db_extensions (extension_id, record_json, installed_at)
         VALUES (?, ?, ?)
         ON CONFLICT(extension_id) DO UPDATE SET
           record_json = excluded.record_json,
           installed_at = excluded.installed_at`,
        normalized.id,
        JSON.stringify(normalized),
        normalized.installedAt,
      );
      this.deps.audit.recordSync({
        action: "extension.install",
        resourceType: "extension",
        resourceId: normalized.id,
        resourceName: normalized.manifest.name,
        actor: this.deps.actorFromAuth(auth),
        details: { version: normalized.version, sha256: normalized.sha256, scope: "database" },
        nowIso: normalized.installedAt,
      });
    });
    this.cachedExtensionRules.delete(normalized.id);
    const meta = this.deps.getMetaSync();
    if (meta) {
      await this.deps.emitActivity(meta, this.deps.hydrateAuth(auth), {
        kind: "extension.install",
        title: `Installed extension "${normalized.manifest.name}"`,
        details: { extensionId: normalized.id, version: normalized.version },
        nowIso: normalized.installedAt,
      });
    }
    return normalized;
  }

  async removeExtension(
    auth: AuthContext,
    extensionId: string,
  ): Promise<{ removed: boolean; extensionId: string }> {
    this.deps.assertOrg(auth);
    this.assertOwner(auth, "remove database extensions");
    const existing = this.deps.sql
      .exec<{ extension_id: string }>(
        "SELECT extension_id FROM _db_extensions WHERE extension_id = ?",
        extensionId,
      )
      .toArray();
    if (existing.length === 0) return { removed: false, extensionId };
    const now = new Date().toISOString();
    this.deps.transactionSync(() => {
      this.deps.sql.exec("DELETE FROM _db_extensions WHERE extension_id = ?", extensionId);
      this.deps.audit.recordSync({
        action: "extension.remove",
        resourceType: "extension",
        resourceId: extensionId,
        resourceName: extensionId,
        actor: this.deps.actorFromAuth(auth),
        details: { scope: "database" },
        nowIso: now,
      });
    });
    this.cachedExtensionRules.delete(extensionId);
    const meta = this.deps.getMetaSync();
    if (meta) {
      await this.deps.emitActivity(meta, this.deps.hydrateAuth(auth), {
        kind: "extension.remove",
        title: `Removed extension "${extensionId}"`,
        details: { extensionId },
        nowIso: now,
      });
    }
    return { removed: true, extensionId };
  }

  listInstalledExtensionsInternal(): InstalledExtensionRecord[] {
    return this.deps.sql
      .exec<{ record_json: string }>(
        "SELECT record_json FROM _db_extensions ORDER BY installed_at ASC",
      )
      .toArray()
      .map((row) => JSON.parse(row.record_json) as InstalledExtensionRecord);
  }

  async listExtensions(
    auth: AuthContext,
  ): Promise<{ extensions: InstalledExtensionRecord[]; agents: DatabaseAgentInfo[] }> {
    this.deps.assertOrg(auth);
    return {
      extensions: this.listInstalledExtensionsInternal(),
      agents: this.deps.listAgentsSync(),
    };
  }

  async ensureExtensionLoaded(meta: Pick<DatabaseRulesMeta, "orgId">, path: string): Promise<void> {
    const extId = extensionIdFromPath(path);
    if (!extId) return;
    const local = this.deps.sql
      .exec<{ extension_id: string }>(
        "SELECT extension_id FROM _db_extensions WHERE extension_id = ?",
        extId,
      )
      .toArray();
    if (local.length > 0) return;
    const now = Date.now();
    if (!this.orgExtensionsCache || now - this.orgExtensionsCache.loadedAt > 5_000) {
      const records = await this.deps.listOrgExtensions(meta.orgId);
      this.orgExtensionsCache = { loadedAt: now, records };
    }
  }

  private getInstalledExtensionSync(extensionId: string): InstalledExtensionRecord | null {
    const orgMatch = this.orgExtensionsCache?.records.find((e) => e.id === extensionId);
    if (orgMatch) return orgMatch;
    const row = this.deps.sql
      .exec<{ record_json: string }>(
        "SELECT record_json FROM _db_extensions WHERE extension_id = ?",
        extensionId,
      )
      .toArray()[0];
    return row ? (JSON.parse(row.record_json) as InstalledExtensionRecord) : null;
  }

  rulesForPath(path: string): DatabaseRules {
    const extId = extensionIdFromPath(path);
    if (!extId) return this.rules();
    const ext = this.getInstalledExtensionSync(extId);
    if (!ext) {
      // Uninstalled extension namespace: deny all access.
      const empty = compileExtensionRules(extId, "").compiled;
      return new DatabaseRules(empty, { get: (p) => this.deps.getRecordSync(p) }, { bypassOwners: false });
    }
    if (!ext.rules) {
      // Installed extension without custom rules.flg: fall back to DB rules.
      return this.rules();
    }
    const cached = this.cachedExtensionRules.get(extId);
    if (cached && cached.sha256 === ext.sha256) {
      return new DatabaseRules(
        cached.compiled,
        { get: (p) => this.deps.getRecordSync(p) },
        { bypassOwners: false },
      );
    }
    const compiled = compileExtensionRules(extId, ext.rules).compiled;
    this.cachedExtensionRules.set(extId, { sha256: ext.sha256, compiled });
    return new DatabaseRules(compiled, { get: (p) => this.deps.getRecordSync(p) }, { bypassOwners: false });
  }

  /* ----------------------------- Database-Scoped Roles ----------------------------- */

  rolesForAuth(auth: AuthContext): string[] {
    const teams = auth.teams ?? auth.member?.teams;
    return auth.uid ? this.getPrincipalRolesSync(auth.uid, teams?.map((team) => team.id)) : [];
  }

  getPrincipalRolesSync(principalId: string, teamIds: string[] = []): string[] {
    const sql = this.deps.sql;
    if (!teamIds.length) {
      const row = sql.exec<{ roles_json: string }>(
        "SELECT roles_json FROM _db_roles WHERE principal_id = ?", principalId,
      ).toArray()[0];
      return row ? JSON.parse(row.roles_json) as string[] : [];
    }
    // One bound JSON array also works for callers in more teams than SQLite's parameter limit.
    const rows = sql.exec<{ roles_json: string }>(
      `SELECT r.roles_json FROM json_each(?) AS ids JOIN _db_roles r ON r.principal_id = ids.value
       ORDER BY ids.key`, JSON.stringify([principalId, ...teamIds]),
    ).toArray();
    return [...new Set(rows.flatMap((row) => JSON.parse(row.roles_json) as string[]))];
  }

  async getPrincipalRoles(principalId: string, teamIds?: string[]): Promise<string[]> {
    return this.getPrincipalRolesSync(principalId, teamIds);
  }

  /** Only OrgDO calls this, from its durable deletion outbox. Team IDs are never reused. */
  async revokeDeletedTeam(teamId: string): Promise<void> {
    if (!teamId.startsWith("tm_")) throw new FlamingoError("INVALID_QUERY", "Expected a team ID.");
    this.deps.sql.exec("DELETE FROM _db_roles WHERE principal_id = ?", teamId);
  }

  async syncRoleCatalog(): Promise<void> {
    const meta = this.deps.getMetaOrThrow();
    const deleted = await this.deps.replaceOrgDatabaseGrants(meta.orgId, meta.databaseId, this.listRolesSync());
    if (deleted.length) {
      this.deps.sql.exec(
        "DELETE FROM _db_roles WHERE principal_id IN (SELECT value FROM json_each(?))",
        JSON.stringify(deleted),
      );
    }
  }

  async setPrincipalRoles(
    auth: AuthContext,
    principalId: string,
    roles: string[],
  ): Promise<{ principalId: string; roles: string[] }> {
    const meta = this.deps.assertOrg(auth);
    if (principalId.startsWith("team:")) {
      this.assertOwner(auth, "assign database roles");
      principalId = await this.deps.resolveOrgTeamSlug(meta.orgId, principalId.slice(5));
    }
    const hydrated = this.assertOwner(auth, "assign database roles");
    const isTeam = principalId.startsWith("tm_");
    const cleanRoles = [...new Set(roles.map((r) => r.trim()).filter(Boolean))];
    if (cleanRoles.includes("developer")) {
      throw new FlamingoError("INVALID_QUERY", "There is no 'developer' role: owners manage a database.", {
        details: { principalId, roles: cleanRoles },
        hint: "Grant 'owner' to let them manage this database, or a role of your own (such as 'editor') that your Security Rules check.",
      });
    }
    const now = new Date().toISOString();
    this.deps.transactionSync(() => {
      if (
        !cleanRoles.includes("owner") &&
        this.getPrincipalRolesSync(principalId).includes("owner") &&
        hydrated.principalType !== "service" &&
        !hydrated.member?.roles.includes("admin") &&
        !this.listRolesSync().some((entry) => entry.principalId !== principalId && entry.roles.includes("owner"))
      ) {
        throw new FlamingoError("FORBIDDEN_SCOPE", "Grant another principal the owner role before removing the last owner.");
      }
      this.deps.sql.exec(
        "INSERT OR REPLACE INTO _db_roles (principal_id, roles_json, updated_at) VALUES (?, ?, ?)",
        principalId,
        JSON.stringify(cleanRoles),
        now,
      );
      this.deps.audit.recordSync({
        action: "role.set",
        resourceType: "role",
        resourceId: principalId,
        resourceName: principalId,
        actor: this.deps.actorFromAuth(hydrated),
        details: { principalId, roles: cleanRoles },
        nowIso: now,
      });
    });
    try {
      if (isTeam) {
        await this.deps.syncOrgDatabaseTeamRoles(meta.orgId, meta.databaseId, principalId, cleanRoles);
      } else if (principalId.startsWith("usr_")) {
        await this.deps.syncOrgDatabaseUserGrant(meta.orgId, meta.databaseId, principalId, cleanRoles.length > 0);
      }
    } catch (error) {
      const failure = toFlamingoError(error);
      if (isTeam && failure.code === "NOT_FOUND") {
        await this.revokeDeletedTeam(principalId);
        throw failure;
      }
      // The local grant and its audit entry already committed. Repair discovery from current grants.
      this.deps.scheduleRoleSync(Date.now() + 15_000);
    }
    await this.deps.emitActivity(meta, hydrated, {
      kind: "role.set",
      title: cleanRoles.length > 0 ? `Granted ${cleanRoles.join(", ")} role` : "Removed database roles",
      body: `Principal: ${principalId}`,
      href: `/databases/${encodeURIComponent(meta.databaseId)}/internals`,
      details: { principalId, roles: cleanRoles },
      forceUnreadForUserIds: isTeam ? [] : [principalId],
      nowIso: now,
    });
    return { principalId, roles: cleanRoles };
  }

  async listPrincipalRoles(
    auth: AuthContext,
  ): Promise<Array<{ principalId: string; roles: string[] }>> {
    this.deps.assertOrg(auth);
    const hydrated = this.deps.hydrateAuth(auth);
    if (!isDatabaseOwner(hydrated)) {
      throw new FlamingoError(
        "FORBIDDEN_SCOPE",
        "Only a database owner can list database roles.",
      );
    }
    return this.listRolesSync();
  }

  listRolesSync(): Array<{ principalId: string; roles: string[] }> {
    return this.deps.sql
      .exec<{ principal_id: string; roles_json: string }>(
        "SELECT principal_id, roles_json FROM _db_roles ORDER BY principal_id ASC",
      )
      .toArray()
      .map((r) => ({ principalId: r.principal_id, roles: JSON.parse(r.roles_json) as string[] }));
  }

  listRolesWithUpdatedAtSync(): Array<{ principalId: string; roles: string[]; updatedAt: string }> {
    return this.deps.sql
      .exec<{ principal_id: string; roles_json: string; updated_at: string }>(
        "SELECT principal_id, roles_json, updated_at FROM _db_roles ORDER BY principal_id ASC",
      )
      .toArray()
      .map((r) => ({
        principalId: r.principal_id,
        roles: JSON.parse(r.roles_json) as string[],
        updatedAt: r.updated_at,
      }));
  }

  listStakeholderUserIdsSync(auth?: AuthContext): string[] {
    const ids = new Set(auth?.session?.participants ?? []);
    const roleRows = this.deps.sql
      .exec<{ principal_id: string; role_count: number }>(
        "SELECT principal_id, json_array_length(roles_json) AS role_count FROM _db_roles",
      )
      .toArray();
    for (const row of roleRows) {
      // An explicit revocation also overrides an old session participant list.
      if (row.role_count > 0) ids.add(row.principal_id);
      else ids.delete(row.principal_id);
    }
    return [...ids].filter((id) => !id.startsWith("tm_"));
  }

  /* ----------------------------- Rules & Security Audit ----------------------------- */

  loadRulesSync(): { version: number; bundle: PreparedRulesBundle } {
    if (this.cachedRules) return this.cachedRules;
    const row = this.deps.sql
      .exec<{ bundle_json: string; version: number }>(
        "SELECT bundle_json, version FROM _rules WHERE id = 1",
      )
      .toArray()[0];
    if (!row) return { version: 1, bundle: defaultRulesBundle() };
    const prepared = prepareRulesBundle(JSON.parse(row.bundle_json));
    if (!prepared.ok) {
      throw new FlamingoError("INTERNAL_ERROR", "Stored database rules failed to compile.", {
        details: { diagnostics: prepared.diagnostics },
      });
    }
    this.cachedRules = { version: row.version, bundle: prepared.bundle };
    return this.cachedRules;
  }

  /** Serialized canonical rules bundle (for copy/template manifests). */
  loadRulesBundleSync(): DatabaseRulesBundle {
    return JSON.parse(serializeRulesBundle(this.loadRulesSync().bundle)) as DatabaseRulesBundle;
  }

  /** The active rules bound to this database's documents (for `get()` / `exists()`). */
  rules(): DatabaseRules {
    const { bundle } = this.loadRulesSync();
    return new DatabaseRules(bundle.compiled, {
      get: (docPath) => this.deps.getRecordSync(docPath),
    });
  }

  activeRulesBundle(): ActiveRulesBundle {
    const { version, bundle } = this.loadRulesSync();
    return {
      version,
      rules: bundle.source,
      ast: bundle.compiled.ast,
      indexes: bundle.indexes,
      indexedFields: bundle.indexedFields,
      fullTextFields: bundle.fullTextFields,
      vectorFields: bundle.vectorFields,
    };
  }

  /** Only owners remove outside APIs and bindings (other built-in documents follow Security Rules). */
  assertReservedDeleteAllowed(hydrated: AuthContext, collectionPath: string): void {
    const what = OWNER_MANAGED_COLLECTIONS.get(collectionPath);
    if (what) this.assertOwner(hydrated, `remove ${what} (${collectionPath})`);
  }

  assertOwner(auth: AuthContext, action: string): AuthContext {
    const hydrated = this.deps.hydrateAuth(auth);
    if (!isDatabaseOwner(hydrated)) {
      throw new FlamingoError("FORBIDDEN_SCOPE", `Only a database owner can ${action}.`);
    }
    return hydrated;
  }

  /**
   * Ensure a caller replaying an idempotent write still holds readback (or current write)
   * authorization for the cached record envelope so revoked access cannot read back prior results.
   */
  assertIdempotentRecordReplayAllowedSync(
    rules: DatabaseRules,
    auth: AuthContext,
    hit: RecordEnvelope,
    method: "create" | "update",
    current: RecordEnvelope | null,
  ): void {
    const liveResource = current ?? hit;
    if (rules.authorize({ method: "get", path: hit.path, auth, resource: liveResource }).allowed) {
      return;
    }
    const writeAllowed =
      method === "create"
        ? rules.authorize({ method: "create", path: hit.path, auth, resource: null, requestData: hit.data }).allowed
        : rules.authorize({
            method: "update",
            path: hit.path,
            auth,
            resource: liveResource,
            requestData: hit.data,
          }).allowed;
    if (!writeAllowed) {
      rules.assertAllowed({ method: "get", path: hit.path, auth, resource: liveResource });
    }
  }

  async rulesGet(auth: AuthContext): Promise<ActiveRulesBundle> {
    this.deps.assertOrg(auth);
    return this.activeRulesBundle();
  }

  async rulesPlan(auth: AuthContext, bundle: unknown): Promise<RulesPlanResult> {
    this.deps.assertOrg(auth);
    const prepared = prepareRulesBundle(bundle);
    if (!prepared.ok) {
      return { valid: false, diagnostics: prepared.diagnostics, indexCount: 0, indexedFieldCount: 0 };
    }
    return {
      valid: true,
      diagnostics: [],
      indexCount: prepared.bundle.indexes.length,
      indexedFieldCount: prepared.bundle.indexedFields.length,
    };
  }

  async rulesApply(auth: AuthContext, bundle: unknown, opts?: { idempotencyKey?: string }): Promise<RulesApplyResult> {
    this.deps.assertOrg(auth);
    this.assertOwner(auth, "modify database rules");
    return this.installRules(auth, this.prepareRulesOrThrow(bundle), opts);
  }

  /** Compile and install a rules bundle for an already-authorized owner (e.g. copy import). */
  async installRulesBundle(auth: AuthContext, bundle: unknown): Promise<RulesApplyResult> {
    return this.installRules(auth, this.prepareRulesOrThrow(bundle));
  }

  private prepareRulesOrThrow(bundle: unknown): PreparedRulesBundle {
    const prepared = prepareRulesBundle(bundle);
    if (!prepared.ok) {
      throw new FlamingoError(
        "INVALID_RULES",
        `Rules failed to compile: ${prepared.diagnostics.map(formatDiagnostic).join("; ")}`,
        { details: { diagnostics: prepared.diagnostics } },
      );
    }
    return prepared.bundle;
  }

  /**
   * Make `prepared` the active rules, then start re-indexing for its field settings. The caller
   * has checked that `auth` is an owner of this database.
   */
  private async installRules(
    auth: AuthContext,
    prepared: PreparedRulesBundle,
    opts?: { idempotencyKey?: string },
  ): Promise<RulesApplyResult> {
    const serialized = serializeRulesBundle(prepared);
    const reqHash = opts?.idempotencyKey ? await sha256Hex(serialized) : null;
    const now = new Date().toISOString();

    const hydrated = this.deps.hydrateAuth(auth);
    let result: { version: number };
    try {
      result = this.applyRulesBundleSync(
        hydrated,
        prepared,
        serialized,
        now,
        opts?.idempotencyKey ?? null,
        reqHash,
        this.deps.actorFromAuth(hydrated),
      );
    } catch (err) {
      // The transaction rolled back; the in-memory rules must not outlive it.
      this.cachedRules = null;
      throw err;
    }
    // The new rules are in force; rebuilding indexes for new field settings is separate work, so
    // it can never hold a rules change back. Until it completes, queries scan instead.
    this.deps.startIndexRebuildSync();
    const meta = this.deps.getMetaSync();
    if (meta) {
      await this.deps.emitActivity(meta, hydrated, {
        kind: "rules.apply",
        title: `Applied Security Rules v${result.version}`,
        href: `/databases/${encodeURIComponent(meta.databaseId)}/rules`,
        details: { version: result.version },
        nowIso: now,
      });
    }
    return result;
  }

  private applyRulesBundleSync(
    auth: AuthContext,
    next: PreparedRulesBundle,
    serialized: string,
    now: string,
    idempotencyKey: string | null,
    reqHash: string | null,
    actor?: AuditActor | null,
  ): { version: number } {
    return this.deps.transactionSync(() => {
      if (idempotencyKey && reqHash) {
        const hit = this.deps.checkIdempotencySync<{ version: number }>(auth, idempotencyKey, reqHash);
        if (hit) return hit;
      }
      const cur = this.loadRulesSync();
      const nextVersion = cur.version + 1;
      this.deps.sql.exec(
        "INSERT OR REPLACE INTO _rules (id, bundle_json, version, updated_at) VALUES (1, ?, ?, ?)",
        serialized,
        nextVersion,
        now,
      );
      this.deps.meta.set("rules_version", String(nextVersion));
      this.cachedRules = { version: nextVersion, bundle: next };

      // New field settings change what may be indexed: no entry made under the old ones may
      // outlive this transaction (see IndexRebuild), and queries do not use the index until it is
      // rebuilt under the new ones.
      if (indexSignature(cur.bundle) !== indexSignature(next)) {
        this.deps.indexRebuild.resetSync();
      }

      if (actor) {
        const dbMeta = this.deps.getMetaSync();
        this.deps.audit.recordSync({
          action: "rules.apply",
          resourceType: "rules",
          resourceId: dbMeta?.databaseId ?? "rules",
          resourceName: dbMeta?.name ?? null,
          actor,
          details: {
            version: nextVersion,
            indexesCount: next.indexes.length,
            indexedFieldsCount: next.indexedFields.length,
            fullTextFieldsCount: next.fullTextFields.length,
            vectorFieldsCount: next.vectorFields.length,
          },
          nowIso: now,
        });
      }

      const result = { version: nextVersion };
      if (idempotencyKey && reqHash) {
        this.deps.saveIdempotencySync(auth, idempotencyKey, reqHash, result);
      }
      return result;
    });
  }

  /**
   * Simulate a request against the active rules (or a draft `rules` source) with a
   * synthetic caller and document, returning the decision and the evaluated `allow` trace.
   */
  async rulesTest(auth: AuthContext, rawInput: RulesTestInput): Promise<RulesTestResult> {
    const meta = this.deps.assertOrg(auth);
    // Simulations read real documents through get()/exists() for any caller identity, with any
    // draft rules: only those who can already read everything may run them.
    this.assertOwner(auth, "simulate Security Rules");
    const parsed = RulesTestInputSchema.safeParse(rawInput);
    if (!parsed.success) {
      throw new FlamingoError(
        "INVALID_QUERY",
        `Invalid rules_test input: ${parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`,
      );
    }
    const input = parsed.data;
    const docPath = parseDocumentPath(input.path).documentPath;

    let compiled = this.loadRulesSync().bundle.compiled;
    if (input.rules !== undefined) {
      const draft = prepareRulesBundle({ rules: input.rules });
      if (!draft.ok) return { allowed: false, bypass: null, evaluations: [], diagnostics: draft.diagnostics };
      compiled = draft.bundle.compiled;
    }
    const rules = new DatabaseRules(compiled, { get: (p) => this.deps.getRecordSync(p) });

    const simulatedActorAgent: ActorAgentContext | null = (() => {
      const raw = input.auth?.actorAgent;
      if (!raw) return null;
      if (typeof raw === "string") {
        const name = raw.trim();
        const handle = slugifyMentionHandle(name);
        return { id: `mcp_${handle}`, name, handle, kind: "coding" };
      }
      const name = raw.name.trim();
      const handle = slugifyMentionHandle(raw.handle ?? name);
      return { id: raw.id ?? `mcp_${handle}`, name, handle, kind: raw.kind ?? "coding" };
    })();

    const leads = new Set(input.auth?.teamLeads);
    const slugs = new Set([...(input.auth?.teams ?? []), ...leads]);
    const simulated: AuthContext =
      input.auth === undefined
        ? this.deps.hydrateAuth(auth)
        : {
            orgId: meta.orgId,
            principalType: input.auth.principalType,
            uid: input.auth.uid,
            issuer: null,
            member: { id: `mem_${meta.orgId}:${input.auth.uid}`, roles: input.auth.roles, dbGrants: ["*"] },
            dbRoles: input.auth.dbRoles ?? [],
            teams: [...slugs].map((slug) => ({
              id: `simulated:${slug}`, slug, role: leads.has(slug) ? "lead" : "member",
            })),
            isGuest: input.auth.isGuest ?? false,
            agent:
              input.auth.principalType === "agent"
                ? {
                    id: input.auth.uid,
                    kind: simulatedActorAgent?.kind ?? "runtime",
                    scopes: [],
                    ...(simulatedActorAgent
                      ? { name: simulatedActorAgent.name, handle: simulatedActorAgent.handle }
                      : {}),
                  }
                : null,
            actorAgent: simulatedActorAgent,
            session: input.auth.session,
            claims:
              input.auth.displayName && input.auth.claims.name === undefined
                ? { name: input.auth.displayName, ...input.auth.claims }
                : input.auth.claims,
            scopes: [],
          };
    const now = new Date();
    const resource = input.resource
      ? {
          id: parseDocumentPath(docPath).id,
          path: docPath,
          data: input.resource.data,
          ownerId: input.resource.ownerId ?? null,
          sessionId: input.resource.sessionId ?? null,
          version: 1,
          createdAt: now.toISOString(),
          updatedAt: now.toISOString(),
        }
      : null;
    const result = rules.authorize({
      method: input.method,
      path: docPath,
      auth: simulated,
      resource,
      requestData: input.requestData ?? null,
      time: now,
      trace: true,
    });
    return { ...result, diagnostics: [] };
  }

  async securityAudit(auth: AuthContext): Promise<SecurityAuditReport> {
    this.deps.assertOrg(auth);
    return runSecurityAudit(this.loadRulesSync().bundle.source);
  }
}
