import {
  FlamingoError,
  ORG_MEMBERS_PRINCIPAL_ID,
  type AuditActor,
  type FolderRoleGrant,
} from "@flamingo/protocol";
import { assertAssignableDatabaseRoles, normalizeDatabaseRoles } from "../database-roles.ts";
import { dispatchInheritedRoleSync, enqueueInheritedRoleSyncSync } from "./inherited-sync.ts";
import {
  assertFolderExistsSync,
  type OrgFoldersDependencies,
  type OrgFoldersRuntimeState,
} from "./types.ts";

function normalizeFolderPrincipalId(deps: OrgFoldersDependencies, raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new FlamingoError("INVALID_QUERY", "Folder role 'principalId' must be non-empty.");
  }
  if (trimmed === ORG_MEMBERS_PRINCIPAL_ID) return ORG_MEMBERS_PRINCIPAL_ID;
  if (trimmed.startsWith("team:tm_")) return trimmed.slice(5);
  if (trimmed.startsWith("team:")) {
    return deps.resolveTeamSlugSync(trimmed.slice(5));
  }
  if (trimmed.startsWith("usr_") || trimmed.startsWith("tm_") || trimmed.startsWith("agt_")) {
    return trimmed;
  }
  throw new FlamingoError(
    "INVALID_QUERY",
    `Unsupported principalId '${trimmed}'. Expected usr_*, tm_*, team:<slug>, agt_*, or '*'.`,
  );
}

export function listFolderRoles(sql: SqlStorage, folderId: string): FolderRoleGrant[] {
  assertFolderExistsSync(sql, folderId);
  return sql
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

export async function setFolderRole(
  deps: OrgFoldersDependencies,
  state: OrgFoldersRuntimeState,
  input: {
    folderId: string;
    principalId: string;
    roles: string[];
    actor?: AuditActor | null;
  },
): Promise<{ folderId: string; principalId: string; roles: string[] }> {
  const principalId = normalizeFolderPrincipalId(deps, input.principalId);
  const cleanRoles = normalizeDatabaseRoles(input.roles);
  assertAssignableDatabaseRoles(principalId, cleanRoles);
  const resolvedActor = input.actor ?? deps.fallbackActor(null);
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();

  const { folderId, enqueuedCount } = deps.transaction(() => {
    const folder = assertFolderExistsSync(deps.sql, input.folderId);
    if (cleanRoles.length === 0) {
      deps.sql.exec(
        "DELETE FROM _folder_roles WHERE folder_id = ? AND principal_id = ?",
        folder.id,
        principalId,
      );
    } else {
      deps.sql.exec(
        `INSERT OR REPLACE INTO _folder_roles (folder_id, principal_id, roles_json, updated_at)
         VALUES (?, ?, ?, ?)`,
        folder.id,
        principalId,
        JSON.stringify(cleanRoles),
        nowIso,
      );
    }
    deps.bumpInheritedAccessGenSync();
    deps.recordAuditSync({
      action: "folder.role.set",
      resourceType: "folder",
      resourceId: folder.id,
      resourceName: folder.name,
      actor: resolvedActor,
      details: { folderId: folder.id, folderName: folder.name, principalId, roles: cleanRoles },
      nowIso,
    });
    const rows = deps.sql
      .exec<{ id: string }>("SELECT id FROM _databases WHERE folder_id = ?", folder.id)
      .toArray();
    const count = enqueueInheritedRoleSyncSync(
      deps.sql,
      rows.map((r) => r.id),
      nowMs,
    );
    return { folderId: folder.id, enqueuedCount: count };
  });

  await dispatchInheritedRoleSync(deps, state, enqueuedCount);

  return { folderId, principalId, roles: cleanRoles };
}

export function revokeDeletedTeamSync(
  deps: OrgFoldersDependencies,
  teamId: string,
  nowMs = Date.now(),
): number {
  if (!teamId.startsWith("tm_")) return 0;
  const rows = deps.sql
    .exec<{ folder_id: string }>(
      "SELECT DISTINCT folder_id FROM _folder_roles WHERE principal_id = ?",
      teamId,
    )
    .toArray();
  if (rows.length === 0) return 0;
  deps.sql.exec("DELETE FROM _folder_roles WHERE principal_id = ?", teamId);
  deps.bumpInheritedAccessGenSync();
  const folderIds = rows.map((r) => r.folder_id);
  const dbRows = deps.sql
    .exec<{ id: string }>(
      "SELECT id FROM _databases WHERE folder_id IN (SELECT value FROM json_each(?))",
      JSON.stringify(folderIds),
    )
    .toArray();
  return enqueueInheritedRoleSyncSync(
    deps.sql,
    dbRows.map((r) => r.id),
    nowMs,
  );
}

export async function revokeDeletedTeam(
  deps: OrgFoldersDependencies,
  state: OrgFoldersRuntimeState,
  teamId: string,
): Promise<void> {
  if (!teamId.startsWith("tm_")) return;
  const nowMs = Date.now();
  const enqueuedCount = deps.transaction(() => revokeDeletedTeamSync(deps, teamId, nowMs));
  await dispatchInheritedRoleSync(deps, state, enqueuedCount);
}
