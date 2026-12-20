import {
  FlamingoError,
  ORG_MEMBERS_PRINCIPAL_ID,
  toFlamingoError,
  type AuditActor,
  type AuthContext,
  type DatabaseChangeArea,
  type InboxDetailValue,
  type InboxEventKind,
  type InheritedRoleGrant,
} from "@flamingo/protocol";
import { isDatabaseOwner } from "@flamingo/core";
import type { AuditLogStore } from "./audit-log.ts";
import { bumpAccessResyncSeqSync } from "./live-query/types.ts";

export const INHERITED_ACCESS_GEN_META_KEY = "inherited_access_gen";

export const ROLES_TABLE_SQL = `
  CREATE TABLE IF NOT EXISTS _db_roles (
    principal_id TEXT PRIMARY KEY,
    roles_json TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS _db_inherited_roles (
    source TEXT NOT NULL,
    principal_id TEXT NOT NULL,
    roles_json TEXT NOT NULL,
    folder_id TEXT,
    folder_name TEXT,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (source, principal_id)
  );
`;

export interface DatabaseRolesMeta {
  orgId: string;
  databaseId: string;
  name: string;
}

export interface DatabaseRolesActivityInput {
  kind: InboxEventKind;
  title: string;
  body?: string | null;
  href?: string | null;
  details?: Record<string, InboxDetailValue>;
  forceUnreadForUserIds?: string[];
  nowIso?: string;
}

export interface DatabaseRolesDependencies {
  /** Durable Object SQLite & transaction primitives only (never full ctx or DatabaseDO). */
  sql: SqlStorage;
  transactionSync<T>(fn: () => T): T;
  /** Audit log sub-store. */
  audit: Pick<AuditLogStore, "recordSync">;
  /** Narrow DatabaseDO metadata, auth, org sync, and activity callbacks. */
  getMetaOrThrow(): DatabaseRolesMeta;
  assertOrg(auth: AuthContext): DatabaseRolesMeta;
  hydrateAuth(auth: AuthContext): AuthContext;
  actorFromAuth(auth: AuthContext): AuditActor;
  scheduleRoleSync(runAt: number): void;
  replaceOrgDatabaseGrants(
    orgId: string,
    databaseId: string,
    grants: Array<{ principalId: string; roles: string[] }>,
  ): Promise<string[]>;
  getOrgInheritedRoles(
    orgId: string,
    databaseId: string,
  ): Promise<{ generation: number; grants: InheritedRoleGrant[] }>;
  resolveOrgTeamSlug(orgId: string, slug: string): Promise<string>;
  syncOrgDatabaseTeamRoles(orgId: string, databaseId: string, teamId: string, roles: string[]): Promise<void>;
  syncOrgDatabaseUserGrant(orgId: string, databaseId: string, userId: string, granted: boolean): Promise<void>;
  emitActivity(meta: DatabaseRolesMeta, auth: AuthContext, input: DatabaseRolesActivityInput): Promise<void>;
  broadcastInvalidation?(areas: readonly DatabaseChangeArea[]): void;
}

/** Deduplicate and trim a list of database role names. */
export function normalizeDatabaseRoles(roles: string[]): string[] {
  return [...new Set(roles.map((r) => r.trim()).filter(Boolean))];
}

/** Reject retired role names before committing a database role assignment. */
export function assertAssignableDatabaseRoles(principalId: string, cleanRoles: string[]): void {
  if (cleanRoles.includes("developer")) {
    throw new FlamingoError("INVALID_QUERY", "There is no 'developer' role: owners manage a database.", {
      details: { principalId, roles: cleanRoles },
      hint: "Grant 'owner' to let them manage this database, or a role of your own (such as 'editor') that your Security Rules check.",
    });
  }
}

/**
 * True ONLY for real non-guest, non-temporary organization members (human users or org agents).
 * Guests, anonymous/shared-view visitors, and temporary accounts MUST NEVER inherit `"*"` roles.
 */
export function isEligibleForOrgMemberRoles(
  auth: Pick<AuthContext, "isGuest" | "member" | "temporary"> &
    Partial<Pick<AuthContext, "principalType">>,
): boolean {
  return (
    !auth.isGuest &&
    !auth.member?.isGuest &&
    !auth.member?.roles.includes("guest") &&
    !auth.temporary &&
    (auth.principalType === undefined ||
      auth.principalType === "user" ||
      auth.principalType === "agent") &&
    Boolean(auth.member)
  );
}

/**
 * Database-scoped principal roles (`_db_roles` + `_db_inherited_roles`), owner authorization checks,
 * org role catalog synchronization, and stakeholder user resolution sub-store for `DatabaseDO`.
 */
export class DatabaseRolesStore {
  constructor(private readonly deps: DatabaseRolesDependencies) {}

  /* ----------------------------- Lifecycle & Migrations ----------------------------- */

  /** Seed the initial owner role inside `DatabaseDO.initialize`'s transaction. */
  initializeSync(ownerId: string | null, nowIso: string): void {
    if (!ownerId) return;
    this.deps.sql.exec(
      "INSERT OR REPLACE INTO _db_roles (principal_id, roles_json, updated_at) VALUES (?, ?, ?)",
      ownerId,
      JSON.stringify(["owner"]),
      nowIso,
    );
  }

  /** Clear all database role assignments when purging the database. */
  purgeSync(): void {
    this.deps.sql.exec("DELETE FROM _db_roles");
    this.deps.sql.exec("DELETE FROM _db_inherited_roles");
    this.deps.sql.exec("DELETE FROM _meta WHERE k = ?", INHERITED_ACCESS_GEN_META_KEY);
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
    this.deps.sql.exec(`
      UPDATE _db_inherited_roles SET roles_json = (
        SELECT json_group_array(role) FROM (
          SELECT DISTINCT CASE value WHEN 'developer' THEN 'owner' ELSE value END AS role
          FROM json_each(_db_inherited_roles.roles_json)
        )
      )
      WHERE EXISTS (SELECT 1 FROM json_each(_db_inherited_roles.roles_json) WHERE value = 'developer')
    `);
  }

  /* ----------------------------- Owner Checks & Lookups ----------------------------- */

  assertOwner(auth: AuthContext, action: string): AuthContext {
    const hydrated = this.deps.hydrateAuth(auth);
    if (!isDatabaseOwner(hydrated)) {
      throw new FlamingoError("FORBIDDEN_SCOPE", `Only a database owner can ${action}.`);
    }
    return hydrated;
  }

  rolesForAuth(auth: AuthContext): string[] {
    if (!auth.uid) return [];
    const teams = auth.teams ?? auth.member?.teams;
    return this.getPrincipalRolesSync(
      auth.uid,
      teams?.map((team) => team.id) ?? [],
      isEligibleForOrgMemberRoles(auth),
    );
  }

  private getDirectPrincipalRolesSync(principalId: string): string[] {
    const row = this.deps.sql
      .exec<{ roles_json: string }>("SELECT roles_json FROM _db_roles WHERE principal_id = ?", principalId)
      .toArray()[0];
    return row ? (JSON.parse(row.roles_json) as string[]) : [];
  }

  getPrincipalRolesSync(
    principalId: string,
    teamIds: string[] = [],
    includeOrgMembers = false,
  ): string[] {
    const sql = this.deps.sql;
    const lookupIds = [
      principalId,
      ...teamIds,
      ...(includeOrgMembers ? [ORG_MEMBERS_PRINCIPAL_ID] : []),
    ];
    // One bound JSON array works for callers in any number of teams, with zero extra DO hops.
    const idsJson = JSON.stringify(lookupIds);
    const directRows = sql
      .exec<{ roles_json: string }>(
        `SELECT r.roles_json FROM json_each(?) AS ids JOIN _db_roles r ON r.principal_id = ids.value
         ORDER BY ids.key`,
        idsJson,
      )
      .toArray();
    const inheritedRows = sql
      .exec<{ roles_json: string }>(
        `SELECT r.roles_json FROM json_each(?) AS ids JOIN _db_inherited_roles r ON r.principal_id = ids.value
         ORDER BY ids.key`,
        idsJson,
      )
      .toArray();
    return [
      ...new Set([
        ...directRows.flatMap((row) => JSON.parse(row.roles_json) as string[]),
        ...inheritedRows.flatMap((row) => JSON.parse(row.roles_json) as string[]),
      ]),
    ];
  }

  async getPrincipalRoles(
    principalId: string,
    teamIds?: string[],
    includeOrgMembers?: boolean,
  ): Promise<string[]> {
    return this.getPrincipalRolesSync(principalId, teamIds, includeOrgMembers);
  }

  /* ----------------------------- Inherited Roles Sync ----------------------------- */

  private getStoredInheritedAccessGenSync(): number | null {
    const row = this.deps.sql
      .exec<{ v: string }>("SELECT v FROM _meta WHERE k = ?", INHERITED_ACCESS_GEN_META_KEY)
      .toArray()[0];
    if (!row) return null;
    const parsed = Number(row.v);
    return Number.isFinite(parsed) ? parsed : null;
  }

  /**
   * Atomically replace all locally cached inherited roles (folder + org default). Called by OrgDO
   * or during post-restore / role_sync catalog reconciliation. Ignores stale snapshots whose
   * monotonic `generation` is older than the stored generation unless `opts.force` is set.
   */
  syncInheritedRoles(
    grants: InheritedRoleGrant[],
    generation?: number,
    opts?: { force?: boolean },
  ): void {
    const now = new Date().toISOString();
    const applied = this.deps.transactionSync(() => {
      if (generation !== undefined && !opts?.force) {
        const storedGen = this.getStoredInheritedAccessGenSync();
        if (storedGen !== null && generation < storedGen) {
          return false;
        }
      }
      const prevSignature = JSON.stringify(
        this.listInheritedRolesSync().map((g) => ({
          source: g.source,
          principalId: g.principalId,
          roles: [...g.roles].sort(),
        })),
      );
      const nextEntries: Array<{
        source: InheritedRoleGrant["source"];
        principalId: string;
        cleanRoles: string[];
        folderId: string | null;
        folderName: string | null;
      }> = [];
      for (const grant of grants) {
        const cleanRoles = normalizeDatabaseRoles(grant.roles);
        if (cleanRoles.length === 0) continue;
        assertAssignableDatabaseRoles(grant.principalId, cleanRoles);
        nextEntries.push({
          source: grant.source,
          principalId: grant.principalId,
          cleanRoles,
          folderId: grant.folderId ?? null,
          folderName: grant.folderName ?? null,
        });
      }
      this.deps.sql.exec("DELETE FROM _db_inherited_roles");
      for (const entry of nextEntries) {
        this.deps.sql.exec(
          `INSERT OR REPLACE INTO _db_inherited_roles
           (source, principal_id, roles_json, folder_id, folder_name, updated_at)
           VALUES (?, ?, ?, ?, ?, ?)`,
          entry.source,
          entry.principalId,
          JSON.stringify(entry.cleanRoles),
          entry.folderId,
          entry.folderName,
          now,
        );
      }
      const nextSignature = JSON.stringify(
        this.listInheritedRolesSync().map((g) => ({
          source: g.source,
          principalId: g.principalId,
          roles: [...g.roles].sort(),
        })),
      );
      if (prevSignature !== nextSignature) {
        bumpAccessResyncSeqSync(this.deps.sql);
      }
      if (generation !== undefined) {
        this.deps.sql.exec(
          "INSERT OR REPLACE INTO _meta (k, v) VALUES (?, ?)",
          INHERITED_ACCESS_GEN_META_KEY,
          String(generation),
        );
      }
      return true;
    });
    if (applied) {
      this.deps.broadcastInvalidation?.(["roles", "audit"]);
    }
  }

  listInheritedRolesSync(): InheritedRoleGrant[] {
    return this.deps.sql
      .exec<{
        source: "folder" | "org_default";
        principal_id: string;
        roles_json: string;
        folder_id: string | null;
        folder_name: string | null;
      }>(
        `SELECT source, principal_id, roles_json, folder_id, folder_name
         FROM _db_inherited_roles
         ORDER BY CASE source WHEN 'folder' THEN 0 ELSE 1 END, principal_id ASC`,
      )
      .toArray()
      .map((r) => ({
        source: r.source,
        principalId: r.principal_id,
        roles: JSON.parse(r.roles_json) as string[],
        ...(r.folder_id ? { folderId: r.folder_id } : {}),
        ...(r.folder_name ? { folderName: r.folder_name } : {}),
      }));
  }

  async listInheritedRoles(auth: AuthContext): Promise<InheritedRoleGrant[]> {
    this.deps.assertOrg(auth);
    this.assertOwner(auth, "list database roles");
    return this.listInheritedRolesSync();
  }

  /* ----------------------------- Mutations & Org Sync ----------------------------- */

  /** Only OrgDO calls this, from its durable deletion outbox. Team IDs are never reused. */
  async revokeDeletedTeam(teamId: string): Promise<void> {
    if (!teamId.startsWith("tm_")) throw new FlamingoError("INVALID_QUERY", "Expected a team ID.");
    this.deps.transactionSync(() => {
      const hadDirect = this.deps.sql
        .exec<{ c: number }>("SELECT 1 AS c FROM _db_roles WHERE principal_id = ? LIMIT 1", teamId)
        .toArray().length > 0;
      const hadInherited = this.deps.sql
        .exec<{ c: number }>("SELECT 1 AS c FROM _db_inherited_roles WHERE principal_id = ? LIMIT 1", teamId)
        .toArray().length > 0;
      this.deps.sql.exec("DELETE FROM _db_roles WHERE principal_id = ?", teamId);
      this.deps.sql.exec("DELETE FROM _db_inherited_roles WHERE principal_id = ?", teamId);
      if (hadDirect || hadInherited) {
        bumpAccessResyncSeqSync(this.deps.sql);
      }
    });
    this.deps.broadcastInvalidation?.(["roles", "audit"]);
  }

  async syncRoleCatalog(opts?: { forceInherited?: boolean }): Promise<void> {
    const meta = this.deps.getMetaOrThrow();
    const [deleted, inherited] = await Promise.all([
      this.deps.replaceOrgDatabaseGrants(meta.orgId, meta.databaseId, this.listRolesSync()),
      this.deps.getOrgInheritedRoles(meta.orgId, meta.databaseId),
    ]);
    if (deleted.length) {
      this.deps.transactionSync(() => {
        this.deps.sql.exec(
          "DELETE FROM _db_roles WHERE principal_id IN (SELECT value FROM json_each(?))",
          JSON.stringify(deleted),
        );
        bumpAccessResyncSeqSync(this.deps.sql);
      });
    }
    this.syncInheritedRoles(inherited.grants, inherited.generation, {
      force: opts?.forceInherited,
    });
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
    const cleanRoles = normalizeDatabaseRoles(roles);
    assertAssignableDatabaseRoles(principalId, cleanRoles);
    const now = new Date().toISOString();
    this.deps.transactionSync(() => {
      const previousRoles = this.getDirectPrincipalRolesSync(principalId);
      if (
        !cleanRoles.includes("owner") &&
        previousRoles.includes("owner") &&
        hydrated.principalType !== "service" &&
        !hydrated.member?.roles.includes("admin") &&
        !this.listRolesSync().some(
          (entry) =>
            entry.principalId !== principalId &&
            entry.principalId !== ORG_MEMBERS_PRINCIPAL_ID &&
            entry.roles.includes("owner"),
        )
      ) {
        throw new FlamingoError("FORBIDDEN_SCOPE", "Grant another principal the owner role before removing the last owner.");
      }
      this.deps.sql.exec(
        "INSERT OR REPLACE INTO _db_roles (principal_id, roles_json, updated_at) VALUES (?, ?, ?)",
        principalId,
        JSON.stringify(cleanRoles),
        now,
      );
      const prevSet = new Set(previousRoles);
      const rolesChanged =
        prevSet.size !== cleanRoles.length || cleanRoles.some((r) => !prevSet.has(r));
      if (rolesChanged) {
        bumpAccessResyncSeqSync(this.deps.sql);
      }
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
    this.deps.broadcastInvalidation?.(["roles", "audit"]);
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
      forceUnreadForUserIds: isTeam || principalId === ORG_MEMBERS_PRINCIPAL_ID ? [] : [principalId],
      nowIso: now,
    });
    return { principalId, roles: cleanRoles };
  }

  /* ----------------------------- Role Listing & Stakeholders ----------------------------- */

  async listPrincipalRoles(
    auth: AuthContext,
  ): Promise<Array<{ principalId: string; roles: string[] }>> {
    this.deps.assertOrg(auth);
    this.assertOwner(auth, "list database roles");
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
    const inheritedRows = this.deps.sql
      .exec<{ principal_id: string }>(
        `SELECT DISTINCT principal_id FROM _db_inherited_roles
         WHERE principal_id LIKE 'usr_%' AND principal_id != ? AND json_array_length(roles_json) > 0`,
        ORG_MEMBERS_PRINCIPAL_ID,
      )
      .toArray();
    for (const row of inheritedRows) {
      ids.add(row.principal_id);
    }
    return [...ids].filter((id) => !id.startsWith("tm_") && id !== ORG_MEMBERS_PRINCIPAL_ID);
  }
}
