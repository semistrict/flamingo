import {
  FlamingoError,
  toFlamingoError,
  type AuditActor,
  type AuthContext,
  type InboxDetailValue,
  type InboxEventKind,
} from "@flamingo/protocol";
import { isDatabaseOwner } from "@flamingo/core";
import type { AuditLogStore } from "./audit-log.ts";

export const ROLES_TABLE_SQL = `
  CREATE TABLE IF NOT EXISTS _db_roles (
    principal_id TEXT PRIMARY KEY,
    roles_json TEXT NOT NULL,
    updated_at TEXT NOT NULL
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
  resolveOrgTeamSlug(orgId: string, slug: string): Promise<string>;
  syncOrgDatabaseTeamRoles(orgId: string, databaseId: string, teamId: string, roles: string[]): Promise<void>;
  syncOrgDatabaseUserGrant(orgId: string, databaseId: string, userId: string, granted: boolean): Promise<void>;
  emitActivity(meta: DatabaseRolesMeta, auth: AuthContext, input: DatabaseRolesActivityInput): Promise<void>;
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
 * Database-scoped principal roles (`_db_roles`), owner authorization checks, org role catalog
 * synchronization, and stakeholder user resolution sub-store for `DatabaseDO`.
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

  /* ----------------------------- Owner Checks & Lookups ----------------------------- */

  assertOwner(auth: AuthContext, action: string): AuthContext {
    const hydrated = this.deps.hydrateAuth(auth);
    if (!isDatabaseOwner(hydrated)) {
      throw new FlamingoError("FORBIDDEN_SCOPE", `Only a database owner can ${action}.`);
    }
    return hydrated;
  }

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

  /* ----------------------------- Mutations & Org Sync ----------------------------- */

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
    const cleanRoles = normalizeDatabaseRoles(roles);
    assertAssignableDatabaseRoles(principalId, cleanRoles);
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
    return [...ids].filter((id) => !id.startsWith("tm_"));
  }
}
