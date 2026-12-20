import {
  FlamingoError,
  type AuditActor,
  type DatabaseMeta,
} from "@flamingo/protocol";
import { dispatchInheritedRoleSync, enqueueInheritedRoleSyncSync } from "./inherited-sync.ts";
import {
  assertFolderExistsSync,
  type OrgFoldersDependencies,
  type OrgFoldersRuntimeState,
} from "./types.ts";

export async function moveDatabase(
  deps: OrgFoldersDependencies,
  state: OrgFoldersRuntimeState,
  input: {
    databaseId: string;
    folderId: string | null;
    actor?: AuditActor | null;
  },
): Promise<DatabaseMeta> {
  const res = await moveDatabases(deps, state, {
    databaseIds: [input.databaseId],
    folderId: input.folderId,
    actor: input.actor,
  });
  return res.moved[0]!;
}

export async function moveDatabases(
  deps: OrgFoldersDependencies,
  state: OrgFoldersRuntimeState,
  input: {
    databaseIds: string[];
    folderId: string | null;
    actor?: AuditActor | null;
  },
): Promise<{ moved: DatabaseMeta[]; folderId: string | null }> {
  const orgId = deps.getOrgId();
  const uniqueIds = [...new Set(input.databaseIds.map((id) => id.trim()).filter(Boolean))];
  if (uniqueIds.length === 0 || uniqueIds.length > 100) {
    throw new FlamingoError("INVALID_QUERY", "Provide between 1 and 100 databaseIds to move.");
  }
  const nextFolderId = input.folderId?.trim() || null;
  const resolvedActor = input.actor ?? deps.fallbackActor(null);

  const nowMs = Date.now();
  const { moved, mirrorEvents, enqueuedCount } = deps.transaction(() => {
    const targetFolder = nextFolderId ? assertFolderExistsSync(deps.sql, nextFolderId) : null;
    const folderNames = new Map(
      deps.sql
        .exec<{ id: string; name: string }>("SELECT id, name FROM _folders")
        .toArray()
        .map((f) => [f.id, f.name]),
    );

    const dbs = uniqueIds.map((id) => {
      const db = deps.getDatabaseMetaSync(id);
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
        deps.sql.exec(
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
        deps.recordAuditSync({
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
        movedList.push(deps.getDatabaseMetaSync(db.id)!);
      } else {
        movedList.push(db);
      }
    }

    let count = 0;
    if (mirrors.length > 0) {
      deps.bumpInheritedAccessGenSync();
      count = enqueueInheritedRoleSyncSync(
        deps.sql,
        mirrors.map((m) => m.databaseId),
        nowMs,
      );
    }

    return { moved: movedList, mirrorEvents: { mirrors, nowIso }, enqueuedCount: count };
  });

  if (mirrorEvents.mirrors.length > 0) {
    await Promise.all([
      dispatchInheritedRoleSync(deps, state, enqueuedCount),
      ...mirrorEvents.mirrors.flatMap((m) => [
        deps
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
        deps.reportDatabaseMoveActivity({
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
