import {
  DatabaseFolderNameSchema,
  FlamingoError,
  type AuditActor,
  type DatabaseMeta,
  type InheritedRoleGrant,
  type OrgDefaultDbAccess,
} from "@flamingo/protocol";
import type { AuditEntryInput } from "../audit-log.ts";

export const INHERITED_ROLE_SYNC_CONCURRENCY = 10;
export const INLINE_INHERITED_ROLE_SYNC_LIMIT = 20;
export const INHERITED_ROLE_SYNC_BATCH_LIMIT = 50;
export const INHERITED_ROLE_SYNC_BASE_RETRY_MS = 5_000;
export const INHERITED_ROLE_SYNC_MAX_RETRY_MS = 5 * 60_000;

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

export interface OrgFoldersRuntimeState {
  outboxRetryAttempt: number;
}

export function createOrgFoldersRuntimeState(): OrgFoldersRuntimeState {
  return { outboxRetryAttempt: 0 };
}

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

export function parseFolderName(raw: string): string {
  const parsed = DatabaseFolderNameSchema.safeParse(raw);
  if (!parsed.success) {
    throw new FlamingoError(
      "INVALID_QUERY",
      "Folder 'name' must be between 1 and 64 non-whitespace characters.",
    );
  }
  return parsed.data;
}

export function findFolderByIdSync(sql: SqlStorage, folderId: string): OrgFolderRow | null {
  return (
    sql
      .exec<OrgFolderRow>("SELECT id, name, created_at FROM _folders WHERE id = ?", folderId)
      .toArray()[0] ?? null
  );
}

export function assertFolderExistsSync(sql: SqlStorage, folderId: string): OrgFolderRow {
  const row = findFolderByIdSync(sql, folderId);
  if (!row) {
    throw new FlamingoError("NOT_FOUND", `Folder '${folderId}' not found.`, {
      hint: "List existing folders with org_inspect or create one with database_manage({ action: 'folder_create' }).",
    });
  }
  return row;
}

export function getFolderRoleCountSync(sql: SqlStorage, folderId: string): number {
  return (
    sql
      .exec<{ role_count: number }>(
        "SELECT COUNT(*) AS role_count FROM _folder_roles WHERE folder_id = ?",
        folderId,
      )
      .toArray()[0]?.role_count ?? 0
  );
}
