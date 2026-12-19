import {
  createId,
  DatabaseFolderNameSchema,
  FlamingoError,
  ORG_MEMBERS_PRINCIPAL_ID,
  type AuditActor,
  type DatabaseFolder,
  type DatabaseMeta,
  type FolderRoleGrant,
  type InheritedRoleGrant,
  type OrgDefaultDbAccess,
} from "@flamingo/protocol";
import type { AuditEntryInput } from "./audit-log.ts";
import { assertAssignableDatabaseRoles, normalizeDatabaseRoles } from "./database-roles.ts";

const INHERITED_ROLE_SYNC_CONCURRENCY = 10;

export const FOLDER_TABLES_SQL = `
  CREATE TABLE IF NOT EXISTS _folders (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    created_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS _folder_roles (
    folder_id TEXT NOT NULL,
    principal_id TEXT NOT NULL,
    roles_json TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (folder_id, principal_id)
  );
`;

export type OrgFolderRow = {
  id: string;
  name: string;
  created_at: string;
};

export interface OrgFoldersDependencies {
  sql: SqlStorage;
  transaction<T>(fn: () => T): T;
  getOrgId(): string;
  getDefaultDbAccessSync(): OrgDefaultDbAccess;
  resolveTeamSlugSync(slug: string): string;
  fallbackActor(ownerId: string | null): AuditActor;
  getDatabaseMetaSync(databaseId: string): DatabaseMeta | null;
  recordAuditSync(entry: AuditEntryInput): void;
  syncDatabaseInheritedRoles(
    orgId: string,
    databaseId: string,
    grants: InheritedRoleGrant[],
  ): Promise<void>;
  recordDatabaseExternalAudit(orgId: string, databaseId: string, entry: AuditEntryInput): Promise<void>;
  reportDatabaseMoveActivity(input: {
    orgId: string;
    databaseId: string;
    databaseName: string;
    ownerId: string | null;
    summary: string;
    actor: AuditActor;
    nowIso: string;
  }): Promise<void>;
}

/**
 * Org-local database folder store (`_folders`) and database-to-folder move coordinator.
 * Keeps every mutation atomic inside `transactionSync()` and mirrors cross-DO audit/activity
 * notifications only after the SQLite transaction commits.
 */
export class OrgFoldersStore {
  constructor(private readonly deps: OrgFoldersDependencies) {}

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

  findByIdSync(folderId: string): OrgFolderRow | null {
    return (
      this.deps.sql
        .exec<OrgFolderRow>("SELECT id, name, created_at FROM _folders WHERE id = ?", folderId)
        .toArray()[0] ?? null
    );
  }

  assertExistsSync(folderId: string): OrgFolderRow {
    const row = this.findByIdSync(folderId);
    if (!row) {
      throw new FlamingoError("NOT_FOUND", `Folder '${folderId}' not found.`, {
        hint: "List existing folders with org_inspect or create one with database_manage({ action: 'folder_create' }).",
      });
    }
    return row;
  }

  listSync(
    orgId: string,
    visibleDatabaseFolderIds?: ReadonlySet<string | null | undefined> | null,
  ): DatabaseFolder[] {
    const roleCounts = new Map(
      this.deps.sql
        .exec<{ folder_id: string; role_count: number }>(
          "SELECT folder_id, COUNT(*) AS role_count FROM _folder_roles GROUP BY folder_id",
        )
        .toArray()
        .map((r) => [r.folder_id, r.role_count]),
    );
    const folders = this.deps.sql
      .exec<OrgFolderRow>(
        "SELECT id, name, created_at FROM _folders ORDER BY name COLLATE NOCASE ASC, created_at ASC",
      )
      .toArray()
      .map((f) => ({
        id: f.id,
        orgId,
        name: f.name,
        createdAt: f.created_at,
        roleCount: roleCounts.get(f.id) ?? 0,
      }));
    if (!visibleDatabaseFolderIds) return folders;
    return folders.filter((f) => visibleDatabaseFolderIds.has(f.id));
  }

  private getFolderRoleCountSync(folderId: string): number {
    return (
      this.deps.sql
        .exec<{ role_count: number }>(
          "SELECT COUNT(*) AS role_count FROM _folder_roles WHERE folder_id = ?",
          folderId,
        )
        .toArray()[0]?.role_count ?? 0
    );
  }

  getFolder(folderId: string): DatabaseFolder | null {
    const orgId = this.deps.getOrgId();
    const row = this.findByIdSync(folderId);
    if (!row) return null;
    return {
      id: row.id,
      orgId,
      name: row.name,
      createdAt: row.created_at,
      roleCount: this.getFolderRoleCountSync(row.id),
    };
  }

  listFolders(): DatabaseFolder[] {
    return this.listSync(this.deps.getOrgId());
  }

  private normalizeFolderPrincipalId(raw: string): string {
    const trimmed = raw.trim();
    if (!trimmed) {
      throw new FlamingoError("INVALID_QUERY", "Folder role 'principalId' must be non-empty.");
    }
    if (trimmed === ORG_MEMBERS_PRINCIPAL_ID) return ORG_MEMBERS_PRINCIPAL_ID;
    if (trimmed.startsWith("team:tm_")) return trimmed.slice(5);
    if (trimmed.startsWith("team:")) {
      return this.deps.resolveTeamSlugSync(trimmed.slice(5));
    }
    if (trimmed.startsWith("usr_") || trimmed.startsWith("tm_") || trimmed.startsWith("agt_")) {
      return trimmed;
    }
    throw new FlamingoError(
      "INVALID_QUERY",
      `Unsupported principalId '${trimmed}'. Expected usr_*, tm_*, team:<slug>, agt_*, or '*'.`,
    );
  }

  listFolderRoles(folderId: string): FolderRoleGrant[] {
    this.assertExistsSync(folderId);
    return this.deps.sql
      .exec<{ principal_id: string; roles_json: string; updated_at: string }>(
        "SELECT principal_id, roles_json, updated_at FROM _folder_roles WHERE folder_id = ? ORDER BY principal_id ASC",
        folderId,
      )
      .toArray()
      .map((r) => ({
        principalId: r.principal_id,
        roles: JSON.parse(r.roles_json) as string[],
        updatedAt: r.updated_at,
      }));
  }

  getEffectiveInheritedRolesForDatabaseSync(
    folderId: string | null,
    defaultDbAccess: OrgDefaultDbAccess,
  ): InheritedRoleGrant[] {
    const grants: InheritedRoleGrant[] = [];
    if (folderId) {
      const folder = this.findByIdSync(folderId);
      if (folder) {
        const rows = this.deps.sql
          .exec<{ principal_id: string; roles_json: string }>(
            "SELECT principal_id, roles_json FROM _folder_roles WHERE folder_id = ? ORDER BY principal_id ASC",
            folder.id,
          )
          .toArray();
        for (const row of rows) {
          const roles = JSON.parse(row.roles_json) as string[];
          if (roles.length > 0) {
            grants.push({
              principalId: row.principal_id,
              roles,
              source: "folder",
              folderId: folder.id,
              folderName: folder.name,
            });
          }
        }
      }
    }
    if (defaultDbAccess === "viewer" || defaultDbAccess === "editor") {
      grants.push({
        principalId: ORG_MEMBERS_PRINCIPAL_ID,
        roles: [defaultDbAccess],
        source: "org_default",
      });
    }
    return grants;
  }

  private async fanOutInheritedRoles(
    orgId: string,
    targets: Array<{ databaseId: string; grants: InheritedRoleGrant[] }>,
  ): Promise<void> {
    for (let i = 0; i < targets.length; i += INHERITED_ROLE_SYNC_CONCURRENCY) {
      const batch = targets.slice(i, i + INHERITED_ROLE_SYNC_CONCURRENCY);
      await Promise.all(
        batch.map(({ databaseId, grants }) =>
          this.deps.syncDatabaseInheritedRoles(orgId, databaseId, grants).catch(() => {}),
        ),
      );
    }
  }

  async syncAllDatabasesInheritedRoles(): Promise<void> {
    const orgId = this.deps.getOrgId();
    const defaultDbAccess = this.deps.getDefaultDbAccessSync();
    const dbRows = this.deps.sql
      .exec<{ id: string; folder_id: string | null }>("SELECT id, folder_id FROM _databases")
      .toArray();
    if (dbRows.length === 0) return;

    const grantsByFolder = new Map<string | null, InheritedRoleGrant[]>();
    const targets = dbRows.map((db) => {
      const key = db.folder_id ?? null;
      let grants = grantsByFolder.get(key);
      if (!grants) {
        grants = this.getEffectiveInheritedRolesForDatabaseSync(key, defaultDbAccess);
        grantsByFolder.set(key, grants);
      }
      return { databaseId: db.id, grants };
    });
    await this.fanOutInheritedRoles(orgId, targets);
  }

  async setFolderRole(input: {
    folderId: string;
    principalId: string;
    roles: string[];
    actor?: AuditActor | null;
  }): Promise<{ folderId: string; principalId: string; roles: string[] }> {
    const orgId = this.deps.getOrgId();
    const principalId = this.normalizeFolderPrincipalId(input.principalId);
    const cleanRoles = normalizeDatabaseRoles(input.roles);
    assertAssignableDatabaseRoles(principalId, cleanRoles);
    const resolvedActor = input.actor ?? this.deps.fallbackActor(null);
    const nowIso = new Date().toISOString();

    const { folderId, dbIds } = this.deps.transaction(() => {
      const folder = this.assertExistsSync(input.folderId);
      if (cleanRoles.length === 0) {
        this.deps.sql.exec(
          "DELETE FROM _folder_roles WHERE folder_id = ? AND principal_id = ?",
          folder.id,
          principalId,
        );
      } else {
        this.deps.sql.exec(
          `INSERT OR REPLACE INTO _folder_roles (folder_id, principal_id, roles_json, updated_at)
           VALUES (?, ?, ?, ?)`,
          folder.id,
          principalId,
          JSON.stringify(cleanRoles),
          nowIso,
        );
      }
      this.deps.recordAuditSync({
        action: "folder.role.set",
        resourceType: "folder",
        resourceId: folder.id,
        resourceName: folder.name,
        actor: resolvedActor,
        details: { folderId: folder.id, folderName: folder.name, principalId, roles: cleanRoles },
        nowIso,
      });
      const rows = this.deps.sql
        .exec<{ id: string }>("SELECT id FROM _databases WHERE folder_id = ?", folder.id)
        .toArray();
      return { folderId: folder.id, dbIds: rows.map((r) => r.id) };
    });

    if (dbIds.length > 0) {
      const grants = this.getEffectiveInheritedRolesForDatabaseSync(
        folderId,
        this.deps.getDefaultDbAccessSync(),
      );
      await this.fanOutInheritedRoles(
        orgId,
        dbIds.map((databaseId) => ({ databaseId, grants })),
      );
    }

    return { folderId, principalId, roles: cleanRoles };
  }

  async revokeDeletedTeam(teamId: string): Promise<void> {
    if (!teamId.startsWith("tm_")) return;
    const orgId = this.deps.getOrgId();
    const affectedFolderIds = this.deps.transaction(() => {
      const rows = this.deps.sql
        .exec<{ folder_id: string }>(
          "SELECT DISTINCT folder_id FROM _folder_roles WHERE principal_id = ?",
          teamId,
        )
        .toArray();
      if (rows.length > 0) {
        this.deps.sql.exec("DELETE FROM _folder_roles WHERE principal_id = ?", teamId);
      }
      return rows.map((r) => r.folder_id);
    });

    if (affectedFolderIds.length === 0) return;
    const defaultDbAccess = this.deps.getDefaultDbAccessSync();
    const targets: Array<{ databaseId: string; grants: InheritedRoleGrant[] }> = [];
    for (const folderId of affectedFolderIds) {
      const grants = this.getEffectiveInheritedRolesForDatabaseSync(folderId, defaultDbAccess);
      const dbRows = this.deps.sql
        .exec<{ id: string }>("SELECT id FROM _databases WHERE folder_id = ?", folderId)
        .toArray();
      for (const db of dbRows) {
        targets.push({ databaseId: db.id, grants });
      }
    }
    if (targets.length > 0) {
      await this.fanOutInheritedRoles(orgId, targets);
    }
  }

  createFolder(input: { name: string; actor?: AuditActor | null }): DatabaseFolder {
    const orgId = this.deps.getOrgId();
    const name = this.parseFolderName(input.name);
    const now = new Date().toISOString();

    return this.deps.transaction(() => {
      const duplicate = this.deps.sql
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
      this.deps.sql.exec(
        "INSERT INTO _folders (id, name, created_at) VALUES (?, ?, ?)",
        id,
        name,
        now,
      );
      this.deps.recordAuditSync({
        action: "folder.create",
        resourceType: "folder",
        resourceId: id,
        resourceName: name,
        actor: input.actor ?? this.deps.fallbackActor(null),
        details: { name },
        nowIso: now,
      });
      return {
        id,
        orgId,
        name,
        createdAt: now,
        roleCount: 0,
      };
    });
  }

  async renameFolder(input: {
    folderId: string;
    name: string;
    actor?: AuditActor | null;
  }): Promise<DatabaseFolder> {
    const orgId = this.deps.getOrgId();
    const name = this.parseFolderName(input.name);

    const { folder, changed, dbIds } = this.deps.transaction(() => {
      const existing = this.assertExistsSync(input.folderId);
      const duplicate = this.deps.sql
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

      const didChange = existing.name !== name;
      if (didChange) {
        this.deps.sql.exec("UPDATE _folders SET name = ? WHERE id = ?", name, existing.id);
        this.deps.recordAuditSync({
          action: "folder.rename",
          resourceType: "folder",
          resourceId: existing.id,
          resourceName: name,
          actor: input.actor ?? this.deps.fallbackActor(null),
          details: { previousName: existing.name, name },
        });
      }
      const roleCount = this.getFolderRoleCountSync(existing.id);
      const affectedIds =
        didChange && roleCount > 0
          ? this.deps.sql
              .exec<{ id: string }>("SELECT id FROM _databases WHERE folder_id = ?", existing.id)
              .toArray()
              .map((r) => r.id)
          : [];
      return {
        folder: {
          id: existing.id,
          orgId,
          name,
          createdAt: existing.created_at,
          roleCount,
        },
        changed: didChange,
        dbIds: affectedIds,
      };
    });

    if (changed && dbIds.length > 0) {
      const grants = this.getEffectiveInheritedRolesForDatabaseSync(
        folder.id,
        this.deps.getDefaultDbAccessSync(),
      );
      await this.fanOutInheritedRoles(
        orgId,
        dbIds.map((databaseId) => ({ databaseId, grants })),
      );
    }

    return folder;
  }

  async deleteFolder(input: {
    folderId: string;
    actor?: AuditActor | null;
  }): Promise<{ deleted: true; folderId: string }> {
    const orgId = this.deps.getOrgId();
    const resolvedActor = input.actor ?? this.deps.fallbackActor(null);
    const { folderId, folderName, affected, nowIso } = this.deps.transaction(() => {
      const existing = this.assertExistsSync(input.folderId);
      const affectedRows = this.deps.sql
        .exec<{ id: string; name: string }>("SELECT id, name FROM _databases WHERE folder_id = ?", existing.id)
        .toArray();
      const now = new Date().toISOString();
      this.deps.sql.exec("UPDATE _databases SET folder_id = NULL WHERE folder_id = ?", existing.id);
      this.deps.sql.exec("DELETE FROM _folder_roles WHERE folder_id = ?", existing.id);
      this.deps.sql.exec("DELETE FROM _folders WHERE id = ?", existing.id);
      this.deps.recordAuditSync({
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
      const unfiledGrants = this.getEffectiveInheritedRolesForDatabaseSync(
        null,
        this.deps.getDefaultDbAccessSync(),
      );
      await Promise.all([
        this.fanOutInheritedRoles(
          orgId,
          affected.map((db) => ({ databaseId: db.id, grants: unfiledGrants })),
        ),
        ...affected.map((db) =>
          this.deps
            .recordDatabaseExternalAudit(orgId, db.id, {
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
      ]);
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
    const orgId = this.deps.getOrgId();
    const uniqueIds = [...new Set(input.databaseIds.map((id) => id.trim()).filter(Boolean))];
    if (uniqueIds.length === 0 || uniqueIds.length > 100) {
      throw new FlamingoError("INVALID_QUERY", "Provide between 1 and 100 databaseIds to move.");
    }
    const nextFolderId = input.folderId?.trim() || null;
    const resolvedActor = input.actor ?? this.deps.fallbackActor(null);

    const { moved, mirrorEvents } = this.deps.transaction(() => {
      const targetFolder = nextFolderId ? this.assertExistsSync(nextFolderId) : null;
      const folderNames = new Map(
        this.deps.sql
          .exec<{ id: string; name: string }>("SELECT id, name FROM _folders")
          .toArray()
          .map((f) => [f.id, f.name]),
      );

      const dbs = uniqueIds.map((id) => {
        const db = this.deps.getDatabaseMetaSync(id);
        if (!db) {
          throw new FlamingoError("NOT_FOUND", `Database '${id}' not found.`);
        }
        return db;
      });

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
        const prevFolderId = db.folderId ?? null;
        if (prevFolderId !== nextFolderId) {
          const destName = targetFolder?.name ?? "Unfiled";
          const moveSummary = `Moved to ${destName}`;
          this.deps.sql.exec(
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
          this.deps.recordAuditSync({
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
            ownerId: db.ownerId,
            summary: moveSummary,
            details,
          });
          movedList.push(this.deps.getDatabaseMetaSync(db.id)!);
        } else {
          movedList.push(db);
        }
      }

      return { moved: movedList, mirrorEvents: { mirrors, nowIso } };
    });

    if (mirrorEvents.mirrors.length > 0) {
      const movedGrants = this.getEffectiveInheritedRolesForDatabaseSync(
        nextFolderId,
        this.deps.getDefaultDbAccessSync(),
      );
      await Promise.all([
        this.fanOutInheritedRoles(
          orgId,
          mirrorEvents.mirrors.map((m) => ({ databaseId: m.databaseId, grants: movedGrants })),
        ),
        ...mirrorEvents.mirrors.flatMap((m) => [
          this.deps
            .recordDatabaseExternalAudit(orgId, m.databaseId, {
              action: "database.move",
              resourceType: "database",
              resourceId: m.databaseId,
              resourceName: m.databaseName,
              actor: resolvedActor,
              details: m.details,
              nowIso: mirrorEvents.nowIso,
            })
            .catch(() => {}),
          this.deps.reportDatabaseMoveActivity({
            orgId,
            databaseId: m.databaseId,
            databaseName: m.databaseName,
            ownerId: m.ownerId,
            summary: m.summary,
            actor: resolvedActor,
            nowIso: mirrorEvents.nowIso,
          }),
        ]),
      ]);
    }

    return { moved, folderId: nextFolderId };
  }
}
