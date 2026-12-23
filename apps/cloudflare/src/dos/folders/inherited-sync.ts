import {
  ORG_MEMBERS_PRINCIPAL_ID,
  type InheritedRoleGrant,
  type OrgDefaultSiteAccess,
} from "@flamingo/protocol";
import {
  findFolderByIdSync,
  INHERITED_ROLE_SYNC_BASE_RETRY_MS,
  INHERITED_ROLE_SYNC_BATCH_LIMIT,
  INHERITED_ROLE_SYNC_CONCURRENCY,
  INHERITED_ROLE_SYNC_MAX_RETRY_MS,
  INLINE_INHERITED_ROLE_SYNC_LIMIT,
  type OrgFoldersDependencies,
  type OrgFoldersRuntimeState,
} from "./types.ts";

export function getEffectiveInheritedRolesForDatabaseSync(
  sql: SqlStorage,
  folderId: string | null,
  defaultDbAccess: OrgDefaultSiteAccess,
): InheritedRoleGrant[] {
  const grants: InheritedRoleGrant[] = [];
  if (folderId) {
    const folder = findFolderByIdSync(sql, folderId);
    if (folder) {
      const rows = sql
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

export function getInheritedRolesForDatabaseSync(
  deps: OrgFoldersDependencies,
  databaseId: string,
): { generation: number; grants: InheritedRoleGrant[] } {
  const generation = deps.getInheritedAccessGenSync();
  const dbRow = deps.sql
    .exec<{ folder_id: string | null }>("SELECT folder_id FROM _databases WHERE id = ?", databaseId)
    .toArray()[0];
  if (!dbRow) {
    return { generation, grants: [] };
  }
  const grants = getEffectiveInheritedRolesForDatabaseSync(
    deps.sql,
    dbRow.folder_id ?? null,
    deps.getDefaultDbAccessSync(),
  );
  return { generation, grants };
}

export function enqueueInheritedRoleSyncSync(
  sql: SqlStorage,
  databaseIds: readonly string[],
  nowMs = Date.now(),
): number {
  const uniqueIds = [...new Set(databaseIds.filter(Boolean))];
  for (const databaseId of uniqueIds) {
    sql.exec(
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

export function enqueueAllDatabasesInheritedRoleSyncSync(
  sql: SqlStorage,
  nowMs = Date.now(),
): number {
  const dbRows = sql
    .exec<{ id: string }>("SELECT id FROM _databases")
    .toArray();
  return enqueueInheritedRoleSyncSync(
    sql,
    dbRows.map((r) => r.id),
    nowMs,
  );
}

export function hasPendingInheritedRoleSync(sql: SqlStorage): boolean {
  return (
    sql
      .exec("SELECT 1 FROM _inherited_role_sync_outbox LIMIT 1")
      .toArray().length > 0
  );
}

export async function dispatchInheritedRoleSync(
  deps: OrgFoldersDependencies,
  state: OrgFoldersRuntimeState,
  enqueuedCount: number,
): Promise<void> {
  if (enqueuedCount <= 0) return;
  if (enqueuedCount > INLINE_INHERITED_ROLE_SYNC_LIMIT) {
    await deps.scheduleAlarm(Date.now());
    return;
  }
  await drainInheritedRoleSyncOutbox(deps, state, INLINE_INHERITED_ROLE_SYNC_LIMIT);
}

export async function syncDatabaseNowOrRetry(
  deps: OrgFoldersDependencies,
  databaseId: string,
): Promise<void> {
  const row = deps.sql
    .exec<{ database_id: string; enqueued_at: number }>(
      "SELECT database_id, enqueued_at FROM _inherited_role_sync_outbox WHERE database_id = ?",
      databaseId,
    )
    .toArray()[0];
  const orgId = deps.getOrgId();
  const { generation, grants } = getInheritedRolesForDatabaseSync(deps, databaseId);
  try {
    await deps.syncDatabaseInheritedRoles(orgId, databaseId, grants, generation);
    if (row) {
      deps.sql.exec(
        "DELETE FROM _inherited_role_sync_outbox WHERE database_id = ? AND enqueued_at = ?",
        row.database_id,
        row.enqueued_at,
      );
    }
  } catch {
    if (!row) {
      enqueueInheritedRoleSyncSync(deps.sql, [databaseId], Date.now());
    }
    await deps.scheduleAlarm(Date.now() + INHERITED_ROLE_SYNC_BASE_RETRY_MS);
  }
}

export async function drainInheritedRoleSyncOutbox(
  deps: OrgFoldersDependencies,
  state: OrgFoldersRuntimeState,
  batchLimit = INHERITED_ROLE_SYNC_BATCH_LIMIT,
): Promise<{ synced: number; failed: number; remaining: boolean }> {
  const pending = deps.sql
    .exec<{ database_id: string; enqueued_at: number }>(
      `SELECT database_id, enqueued_at
       FROM _inherited_role_sync_outbox
       ORDER BY enqueued_at ASC, database_id ASC
       LIMIT ?`,
      batchLimit,
    )
    .toArray();
  if (pending.length === 0) {
    state.outboxRetryAttempt = 0;
    return { synced: 0, failed: 0, remaining: false };
  }

  let orgId: string;
  try {
    orgId = deps.getOrgId();
  } catch {
    deps.sql.exec("DELETE FROM _inherited_role_sync_outbox");
    state.outboxRetryAttempt = 0;
    return { synced: 0, failed: 0, remaining: false };
  }

  let synced = 0;
  let failed = 0;

  for (let i = 0; i < pending.length; i += INHERITED_ROLE_SYNC_CONCURRENCY) {
    const wave = pending.slice(i, i + INHERITED_ROLE_SYNC_CONCURRENCY);
    const results = await Promise.all(
      wave.map(async (row) => {
        const dbRow = deps.sql
          .exec<{ folder_id: string | null }>(
            "SELECT folder_id FROM _databases WHERE id = ?",
            row.database_id,
          )
          .toArray()[0];
        if (!dbRow) {
          deps.sql.exec(
            "DELETE FROM _inherited_role_sync_outbox WHERE database_id = ? AND enqueued_at = ?",
            row.database_id,
            row.enqueued_at,
          );
          return true;
        }
        const generation = deps.getInheritedAccessGenSync();
        const grants = getEffectiveInheritedRolesForDatabaseSync(
          deps.sql,
          dbRow.folder_id ?? null,
          deps.getDefaultDbAccessSync(),
        );
        try {
          await deps.syncDatabaseInheritedRoles(orgId, row.database_id, grants, generation);
          deps.sql.exec(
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

  const remaining = hasPendingInheritedRoleSync(deps.sql);
  if (remaining) {
    if (failed > 0) {
      const delayMs = Math.min(
        INHERITED_ROLE_SYNC_BASE_RETRY_MS * 2 ** Math.min(state.outboxRetryAttempt, 6),
        INHERITED_ROLE_SYNC_MAX_RETRY_MS,
      );
      state.outboxRetryAttempt = Math.min(state.outboxRetryAttempt + 1, 6);
      await deps.scheduleAlarm(Date.now() + delayMs);
    } else {
      state.outboxRetryAttempt = 0;
      await deps.scheduleAlarm(Date.now());
    }
  } else {
    state.outboxRetryAttempt = 0;
  }

  return { synced, failed, remaining };
}
