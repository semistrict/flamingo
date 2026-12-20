import {
  createId,
  FlamingoError,
  type AuditActor,
  type DatabaseFolder,
} from "@flamingo/protocol";
import { dispatchInheritedRoleSync, enqueueInheritedRoleSyncSync } from "./inherited-sync.ts";
import {
  assertFolderExistsSync,
  findFolderByIdSync,
  getFolderRoleCountSync,
  parseFolderName,
  type OrgFolderRow,
  type OrgFoldersDependencies,
  type OrgFoldersRuntimeState,
} from "./types.ts";

export function listFoldersSync(
  sql: SqlStorage,
  orgId: string,
  visibleDatabaseFolderIds?: ReadonlySet<string | null | undefined> | null,
): DatabaseFolder[] {
  const roleCounts = new Map(
    sql
      .exec<{ folder_id: string; role_count: number }>(
        "SELECT folder_id, COUNT(*) AS role_count FROM _folder_roles GROUP BY folder_id",
      )
      .toArray()
      .map((r) => [r.folder_id, r.role_count]),
  );
  const folders = sql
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

export function getFolder(deps: OrgFoldersDependencies, folderId: string): DatabaseFolder | null {
  const orgId = deps.getOrgId();
  const row = findFolderByIdSync(deps.sql, folderId);
  if (!row) return null;
  return {
    id: row.id,
    orgId,
    name: row.name,
    createdAt: row.created_at,
    roleCount: getFolderRoleCountSync(deps.sql, row.id),
  };
}

export function createFolder(
  deps: OrgFoldersDependencies,
  input: { name: string; actor?: AuditActor | null },
): DatabaseFolder {
  const orgId = deps.getOrgId();
  const name = parseFolderName(input.name);
  const now = new Date().toISOString();

  return deps.transaction(() => {
    const duplicate = deps.sql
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
    deps.sql.exec(
      "INSERT INTO _folders (id, name, created_at) VALUES (?, ?, ?)",
      id,
      name,
      now,
    );
    deps.recordAuditSync({
      action: "folder.create",
      resourceType: "folder",
      resourceId: id,
      resourceName: name,
      actor: input.actor ?? deps.fallbackActor(null),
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

export async function renameFolder(
  deps: OrgFoldersDependencies,
  state: OrgFoldersRuntimeState,
  input: {
    folderId: string;
    name: string;
    actor?: AuditActor | null;
  },
): Promise<DatabaseFolder> {
  const orgId = deps.getOrgId();
  const name = parseFolderName(input.name);
  const nowMs = Date.now();

  const { folder, enqueuedCount } = deps.transaction(() => {
    const existing = assertFolderExistsSync(deps.sql, input.folderId);
    const duplicate = deps.sql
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
      deps.sql.exec("UPDATE _folders SET name = ? WHERE id = ?", name, existing.id);
      deps.recordAuditSync({
        action: "folder.rename",
        resourceType: "folder",
        resourceId: existing.id,
        resourceName: name,
        actor: input.actor ?? deps.fallbackActor(null),
        details: { previousName: existing.name, name },
      });
    }
    const roleCount = getFolderRoleCountSync(deps.sql, existing.id);
    let count = 0;
    if (didChange && roleCount > 0) {
      deps.bumpInheritedAccessGenSync();
      const affectedIds = deps.sql
        .exec<{ id: string }>("SELECT id FROM _databases WHERE folder_id = ?", existing.id)
        .toArray()
        .map((r) => r.id);
      count = enqueueInheritedRoleSyncSync(deps.sql, affectedIds, nowMs);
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

  await dispatchInheritedRoleSync(deps, state, enqueuedCount);

  return folder;
}

export async function deleteFolder(
  deps: OrgFoldersDependencies,
  state: OrgFoldersRuntimeState,
  input: {
    folderId: string;
    actor?: AuditActor | null;
  },
): Promise<{ deleted: true; folderId: string }> {
  const orgId = deps.getOrgId();
  const resolvedActor = input.actor ?? deps.fallbackActor(null);
  const nowMs = Date.now();
  const { folderId, folderName, affected, nowIso, enqueuedCount } = deps.transaction(() => {
    const existing = assertFolderExistsSync(deps.sql, input.folderId);
    const affectedRows = deps.sql
      .exec<{ id: string; name: string }>("SELECT id, name FROM _databases WHERE folder_id = ?", existing.id)
      .toArray();
    const roleCount = getFolderRoleCountSync(deps.sql, existing.id);
    const now = new Date(nowMs).toISOString();
    deps.sql.exec("UPDATE _databases SET folder_id = NULL WHERE folder_id = ?", existing.id);
    deps.sql.exec("DELETE FROM _folder_roles WHERE folder_id = ?", existing.id);
    deps.sql.exec("DELETE FROM _folders WHERE id = ?", existing.id);
    let count = 0;
    if (affectedRows.length > 0 || roleCount > 0) {
      deps.bumpInheritedAccessGenSync();
      count = enqueueInheritedRoleSyncSync(
        deps.sql,
        affectedRows.map((r) => r.id),
        nowMs,
      );
    }
    deps.recordAuditSync({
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
      dispatchInheritedRoleSync(deps, state, enqueuedCount),
      ...affected.map((db) =>
        deps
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
