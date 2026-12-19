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
const INLINE_INHERITED_ROLE_SYNC_LIMIT = 20;
const INHERITED_ROLE_SYNC_BATCH_LIMIT = 50;
const INHERITED_ROLE_SYNC_BASE_RETRY_MS = 5_000;
const INHERITED_ROLE_SYNC_MAX_RETRY_MS = 5 * 60_000;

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
  CREATE TABLE IF NOT EXISTS _inherited_role_sync_outbox (
    database_id TEXT PRIMARY KEY,
    enqueued_at INTEGER NOT NULL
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
  getInheritedAccessGenSync(): number;
  bumpInheritedAccessGenSync(): number;
  scheduleAlarm(at: number): Promise<void>;
  resolveTeamSlugSync(slug: string): string;
  fallbackActor(ownerId: string | null): AuditActor;
  getDatabaseMetaSync(databaseId: string): DatabaseMeta | null;
  recordAuditSync(entry: AuditEntryInput): void;
  syncDatabaseInheritedRoles(
    orgId: string,
    databaseId: string,
    grants: InheritedRoleGrant[],
    generation: number,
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
  private outboxRetryAttempt = 0;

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

  getInheritedRolesForDatabaseSync(
    databaseId: string,
  ): { generation: number; grants: InheritedRoleGrant[] } {
    const generation = this.deps.getInheritedAccessGenSync();
    const dbRow = this.deps.sql
      .exec<{ folder_id: string | null }>("SELECT folder_id FROM _databases WHERE id = ?", databaseId)
      .toArray()[0];
    if (!dbRow) {
      return { generation, grants: [] };
    }
    const grants = this.getEffectiveInheritedRolesForDatabaseSync(
      dbRow.folder_id ?? null,
      this.deps.getDefaultDbAccessSync(),
    );
    return { generation, grants };
  }

  enqueueInheritedRoleSyncSync(databaseIds: readonly string[], nowMs = Date.now()): number {
    const uniqueIds = [...new Set(databaseIds.filter(Boolean))];
    for (const databaseId of uniqueIds) {
      this.deps.sql.exec(
        `INSERT INTO _inherited_role_sync_outbox (database_id, enqueued_at)
         VALUES (?, ?)
         ON CONFLICT(database_id) DO UPDATE
         SET enqueued_at = MAX(excluded.enqueued_at, _inherited_role_sync_outbox.enqueued_at + 1)`,
        databaseId,
        nowMs,
      );
    }
    return uniqueIds.length;
  }

  enqueueAllDatabasesInheritedRoleSyncSync(nowMs = Date.now()): number {
    const dbRows = this.deps.sql
      .exec<{ id: string }>("SELECT id FROM _databases")
      .toArray();
    return this.enqueueInheritedRoleSyncSync(
      dbRows.map((r) => r.id),
      nowMs,
    );
  }

  hasPendingInheritedRoleSync(): boolean {
    return (
      this.deps.sql
        .exec("SELECT 1 FROM _inherited_role_sync_outbox LIMIT 1")
        .toArray().length > 0
    );
  }

  async dispatchInheritedRoleSync(enqueuedCount: number): Promise<void> {
    if (enqueuedCount <= 0) return;
    if (enqueuedCount > INLINE_INHERITED_ROLE_SYNC_LIMIT) {
      await this.deps.scheduleAlarm(Date.now());
      return;
    }
    await this.drainInheritedRoleSyncOutbox(INLINE_INHERITED_ROLE_SYNC_LIMIT);
  }

  async syncDatabaseNowOrRetry(databaseId: string): Promise<void> {
    const row = this.deps.sql
      .exec<{ database_id: string; enqueued_at: number }>(
        "SELECT database_id, enqueued_at FROM _inherited_role_sync_outbox WHERE database_id = ?",
        databaseId,
      )
      .toArray()[0];
    const orgId = this.deps.getOrgId();
    const { generation, grants } = this.getInheritedRolesForDatabaseSync(databaseId);
    try {
      await this.deps.syncDatabaseInheritedRoles(orgId, databaseId, grants, generation);
      if (row) {
        this.deps.sql.exec(
          "DELETE FROM _inherited_role_sync_outbox WHERE database_id = ? AND enqueued_at = ?",
          row.database_id,
          row.enqueued_at,
        );
      }
    } catch {
      if (!row) {
        this.enqueueInheritedRoleSyncSync([databaseId], Date.now());
      }
      await this.deps.scheduleAlarm(Date.now() + INHERITED_ROLE_SYNC_BASE_RETRY_MS);
    }
  }

  async drainInheritedRoleSyncOutbox(
    batchLimit = INHERITED_ROLE_SYNC_BATCH_LIMIT,
  ): Promise<{ synced: number; failed: number; remaining: boolean }> {
    const pending = this.deps.sql
      .exec<{ database_id: string; enqueued_at: number }>(
        `SELECT database_id, enqueued_at
         FROM _inherited_role_sync_outbox
         ORDER BY enqueued_at ASC, database_id ASC
         LIMIT ?`,
        batchLimit,
      )
      .toArray();
    if (pending.length === 0) {
      this.outboxRetryAttempt = 0;
      return { synced: 0, failed: 0, remaining: false };
    }

    let orgId: string;
    try {
      orgId = this.deps.getOrgId();
    } catch {
      this.deps.sql.exec("DELETE FROM _inherited_role_sync_outbox");
      this.outboxRetryAttempt = 0;
      return { synced: 0, failed: 0, remaining: false };
    }

    let synced = 0;
    let failed = 0;

    for (let i = 0; i < pending.length; i += INHERITED_ROLE_SYNC_CONCURRENCY) {
      const wave = pending.slice(i, i + INHERITED_ROLE_SYNC_CONCURRENCY);
      const results = await Promise.all(
        wave.map(async (row) => {
          const dbRow = this.deps.sql
            .exec<{ folder_id: string | null }>(
              "SELECT folder_id FROM _databases WHERE id = ?",
              row.database_id,
            )
            .toArray()[0];
          if (!dbRow) {
            this.deps.sql.exec(
              "DELETE FROM _inherited_role_sync_outbox WHERE database_id = ? AND enqueued_at = ?",
              row.database_id,
              row.enqueued_at,
            );
            return true;
          }
          const generation = this.deps.getInheritedAccessGenSync();
          const grants = this.getEffectiveInheritedRolesForDatabaseSync(
            dbRow.folder_id ?? null,
            this.deps.getDefaultDbAccessSync(),
          );
          try {
            await this.deps.syncDatabaseInheritedRoles(orgId, row.database_id, grants, generation);
            this.deps.sql.exec(
              "DELETE FROM _inherited_role_sync_outbox WHERE database_id = ? AND enqueued_at = ?",
              row.database_id,
              row.enqueued_at,
            );
            return true;
          } catch {
            return false;
          }
        }),
      );
      for (const ok of results) {
        if (ok) synced += 1;
        else failed += 1;
      }
    }

    const remaining = this.hasPendingInheritedRoleSync();
    if (remaining) {
      if (failed > 0) {
        const delayMs = Math.min(
          INHERITED_ROLE_SYNC_BASE_RETRY_MS * 2 ** Math.min(this.outboxRetryAttempt, 6),
          INHERITED_ROLE_SYNC_MAX_RETRY_MS,
        );
        this.outboxRetryAttempt = Math.min(this.outboxRetryAttempt + 1, 6);
        await this.deps.scheduleAlarm(Date.now() + delayMs);
      } else {
        this.outboxRetryAttempt = 0;
        await this.deps.scheduleAlarm(Date.now());
      }
    } else {
      this.outboxRetryAttempt = 0;
    }

    return { synced, failed, remaining };
  }

  async setFolderRole(input: {
    folderId: string;
    principalId: string;
    roles: string[];
    actor?: AuditActor | null;
  }): Promise<{ folderId: string; principalId: string; roles: string[] }> {
    const principalId = this.normalizeFolderPrincipalId(input.principalId);
    const cleanRoles = normalizeDatabaseRoles(input.roles);
    assertAssignableDatabaseRoles(principalId, cleanRoles);
    const resolvedActor = input.actor ?? this.deps.fallbackActor(null);
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();

    const { folderId, enqueuedCount } = this.deps.transaction(() => {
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
      this.deps.bumpInheritedAccessGenSync();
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
      const count = this.enqueueInheritedRoleSyncSync(
        rows.map((r) => r.id),
        nowMs,
      );
      return { folderId: folder.id, enqueuedCount: count };
    });

    await this.dispatchInheritedRoleSync(enqueuedCount);

    return { folderId, principalId, roles: cleanRoles };
  }

  revokeDeletedTeamSync(teamId: string, nowMs = Date.now()): number {
    if (!teamId.startsWith("tm_")) return 0;
    const rows = this.deps.sql
      .exec<{ folder_id: string }>(
        "SELECT DISTINCT folder_id FROM _folder_roles WHERE principal_id = ?",
        teamId,
      )
      .toArray();
    if (rows.length === 0) return 0;
    this.deps.sql.exec("DELETE FROM _folder_roles WHERE principal_id = ?", teamId);
    this.deps.bumpInheritedAccessGenSync();
    const folderIds = rows.map((r) => r.folder_id);
    const dbRows = this.deps.sql
      .exec<{ id: string }>(
        "SELECT id FROM _databases WHERE folder_id IN (SELECT value FROM json_each(?))",
        JSON.stringify(folderIds),
      )
      .toArray();
    return this.enqueueInheritedRoleSyncSync(
      dbRows.map((r) => r.id),
      nowMs,
    );
  }

  async revokeDeletedTeam(teamId: string): Promise<void> {
    if (!teamId.startsWith("tm_")) return;
    const nowMs = Date.now();
    const enqueuedCount = this.deps.transaction(() => this.revokeDeletedTeamSync(teamId, nowMs));
    await this.dispatchInheritedRoleSync(enqueuedCount);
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
    const nowMs = Date.now();

    const { folder, enqueuedCount } = this.deps.transaction(() => {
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
      let count = 0;
      if (didChange && roleCount > 0) {
        this.deps.bumpInheritedAccessGenSync();
        const affectedIds = this.deps.sql
          .exec<{ id: string }>("SELECT id FROM _databases WHERE folder_id = ?", existing.id)
          .toArray()
          .map((r) => r.id);
        count = this.enqueueInheritedRoleSyncSync(affectedIds, nowMs);
      }
      return {
        folder: {
          id: existing.id,
          orgId,
          name,
          createdAt: existing.created_at,
          roleCount,
        },
        enqueuedCount: count,
      };
    });

    await this.dispatchInheritedRoleSync(enqueuedCount);

    return folder;
  }

  async deleteFolder(input: {
    folderId: string;
    actor?: AuditActor | null;
  }): Promise<{ deleted: true; folderId: string }> {
    const orgId = this.deps.getOrgId();
    const resolvedActor = input.actor ?? this.deps.fallbackActor(null);
    const nowMs = Date.now();
    const { folderId, folderName, affected, nowIso, enqueuedCount } = this.deps.transaction(() => {
      const existing = this.assertExistsSync(input.folderId);
      const affectedRows = this.deps.sql
        .exec<{ id: string; name: string }>("SELECT id, name FROM _databases WHERE folder_id = ?", existing.id)
        .toArray();
      const roleCount = this.getFolderRoleCountSync(existing.id);
      const now = new Date(nowMs).toISOString();
      this.deps.sql.exec("UPDATE _databases SET folder_id = NULL WHERE folder_id = ?", existing.id);
      this.deps.sql.exec("DELETE FROM _folder_roles WHERE folder_id = ?", existing.id);
      this.deps.sql.exec("DELETE FROM _folders WHERE id = ?", existing.id);
      let count = 0;
      if (affectedRows.length > 0 || roleCount > 0) {
        this.deps.bumpInheritedAccessGenSync();
        count = this.enqueueInheritedRoleSyncSync(
          affectedRows.map((r) => r.id),
          nowMs,
        );
      }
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
      return {
        folderId: existing.id,
        folderName: existing.name,
        affected: affectedRows,
        nowIso: now,
        enqueuedCount: count,
      };
    });

    if (affected.length > 0) {
      await Promise.all([
        this.dispatchInheritedRoleSync(enqueuedCount),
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

    const nowMs = Date.now();
    const { moved, mirrorEvents, enqueuedCount } = this.deps.transaction(() => {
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

      const nowIso = new Date(nowMs).toISOString();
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

      let count = 0;
      if (mirrors.length > 0) {
        this.deps.bumpInheritedAccessGenSync();
        count = this.enqueueInheritedRoleSyncSync(
          mirrors.map((m) => m.databaseId),
          nowMs,
        );
      }

      return { moved: movedList, mirrorEvents: { mirrors, nowIso }, enqueuedCount: count };
    });

    if (mirrorEvents.mirrors.length > 0) {
      await Promise.all([
        this.dispatchInheritedRoleSync(enqueuedCount),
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
