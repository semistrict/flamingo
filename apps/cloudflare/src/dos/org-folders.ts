import {
  createId,
  DatabaseFolderNameSchema,
  FlamingoError,
  type AuditActor,
  type DatabaseFolder,
  type DatabaseMeta,
} from "@flamingo/protocol";
import type { AuditEntryInput } from "./audit-log.ts";

export const FOLDER_TABLES_SQL = `
  CREATE TABLE IF NOT EXISTS _folders (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    created_at TEXT NOT NULL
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
  fallbackActor(ownerId: string | null): AuditActor;
  getDatabaseMetaSync(databaseId: string): DatabaseMeta | null;
  recordAuditSync(entry: AuditEntryInput): void;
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
      }));
    if (!visibleDatabaseFolderIds) return folders;
    return folders.filter((f) => visibleDatabaseFolderIds.has(f.id));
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
    };
  }

  listFolders(): DatabaseFolder[] {
    return this.listSync(this.deps.getOrgId());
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
      };
    });
  }

  renameFolder(input: {
    folderId: string;
    name: string;
    actor?: AuditActor | null;
  }): DatabaseFolder {
    const orgId = this.deps.getOrgId();
    const name = this.parseFolderName(input.name);

    return this.deps.transaction(() => {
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

      if (existing.name !== name) {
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
      return {
        id: existing.id,
        orgId,
        name,
        createdAt: existing.created_at,
      };
    });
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
      await Promise.all(
        affected.map((db) =>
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
      await Promise.all(
        mirrorEvents.mirrors.flatMap((m) => [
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
      );
    }

    return { moved, folderId: nextFolderId };
  }
}
